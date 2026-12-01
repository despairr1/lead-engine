import dns from 'node:dns/promises';
import nodemailer, { type Transporter } from 'nodemailer';
import { z } from 'zod';
import { config } from '../config';
import { OPTED_OUT, SEND_IN_PROGRESS, addMessage, addSuppression, claimForSend, db, getLead, getLeadsByStatus, getOpenSentLeads, isSuppressed, messagesFor, updateLead, type Message } from '../db/client';
import { DEVICE, newerElsewhere, pullLeads } from '../db/sync';
import type { LeadRow } from '../types/lead';
import { WIN11_CHROME_UA } from '../utils/ua';
import { errMsg, jitter, logger, sleep, withRetry } from '../utils/logger';
import fs from 'node:fs';
import { leadToken, mockupPath } from '../utils/screens';
import { checkInbox } from './inbox';
import { followUpIdea, leadOffer } from './pitch';

export const OutreachArgsSchema = z
  .object({
    dryRun: z.boolean().optional(),
    send: z.boolean().optional(),
    maxSends: z.coerce.number().int().min(0).optional(), // 0 = no daily limit
    anyTime: z.boolean().optional(),
    skipInboxCheck: z.boolean().optional(),
  })
  .refine((o) => !(o.dryRun && o.send), { message: 'choose either --dry-run or --send, not both' })
  .transform((o) => ({ send: o.send === true, maxSends: o.maxSends ?? config.MAX_SENDS_PER_DAY, anyTime: o.anyTime === true, skipInboxCheck: o.skipInboxCheck === true }));
export type OutreachArgs = z.infer<typeof OutreachArgsSchema>;

const SmtpConfigSchema = z.object({
  SMTP_HOST: z.string().min(1),
  SMTP_PORT: z.number().int().positive(),
  SMTP_USER: z.string().min(1),
  SMTP_PASS: z.string().min(1),
  FROM_NAME: z.string().min(1),
  FROM_EMAIL: z.email(),
  POSTAL_ADDRESS: z.string().min(5, 'POSTAL_ADDRESS is required by CAN-SPAM for commercial email'),
});
type Smtp = z.infer<typeof SmtpConfigSchema>;

const MIN_GAP_MS = 45_000;
const MAX_GAP_MS = 110_000;
const WARM_UP_START = 5;
const FOLLOW_UP_AFTER_DAYS = [4, 9]; // days after the first email for follow-up 1 and 2
const FOLLOW_UP_GAP_DAYS = 4; // and never two follow-ups closer together than this, however late the first one went
// Findings where the phone screenshot is the proof, so it goes with the email instead of being offered.
// Findings that say the site is not there at all: checked once more at the moment of sending.
const SITE_GONE = /failed to load|does not resolve|refuses connections|certificate|error page instead of the homepage/;
const REJECTED = 'outreach: refused by their mail server: ';
const BOUNCE_STOP = 2; // this many bounces in one day means the list or the sending address has a problem: stop and look
const DAY_MS = 86_400_000;

const signature = () => [config.FROM_NAME, `${config.FROM_TITLE}, Bint and Associates LLC`, config.COMPANY_WEBSITE, config.COMPANY_PHONE].filter(Boolean).join('\n');
const footer = () =>
  `--\nBint and Associates LLC, ${config.POSTAL_ADDRESS ?? '[postal address not set: add it in Settings before sending]'}\nIf you would prefer not to receive further emails, reply "unsubscribe" and I will not contact you again.`;

type Draft = Pick<LeadRow, 'pitch_body'> & Partial<Pick<LeadRow, 'dedupe_key' | 'audit_primary_flaw' | 'email_verification_method'>>;

/**
 * LLM body, the signature block, then the CAN-SPAM footer (postal address, opt-out). Plain text only, and no attachment:
 * a file from an unknown sender on first contact hurts inbox placement and is not opened. The phone screenshot is offered
 * instead, and the operator attaches it to the reply (the app shows it full size).
 */
export function composeEmail(lead: Draft): string {
  const book = config.BOOKING_LINK ? `\n\nIf a quick call is easier, pick a time that suits you here: ${config.BOOKING_LINK}` : '';
  // An owner who gets this at an address that is not on any website wonders where it came from: say so.
  const source = lead.email_verification_method === 'facebook_page' ? '\n\nP.S. I am writing to the address listed on your Facebook page.' : '';
  return `${lead.pitch_body ?? ''}${book}\n\nBest regards,\n\n${signature()}${source}\n\n${footer()}`;
}

/**
 * The follow-up that is due for a sent lead, or null: 1 after four days, 2 after nine, never once an outcome
 * (reply, bounce, opt-out, anything) is recorded, and never more than FOLLOW_UPS.
 */
export function followUpDue(lead: Pick<LeadRow, 'status' | 'outcome' | 'sent_at' | 'followups_sent' | 'last_followup_at' | 'smtp_message_id'>, now = Date.now()): 1 | 2 | null {
  // No Message-ID (an interrupted send the operator marked as sent) means there is no thread to reply into: never due.
  if (lead.status !== 'SENT' || lead.outcome || !lead.sent_at || !lead.smtp_message_id) return null;
  const done = lead.followups_sent ?? 0;
  if (done >= config.FOLLOW_UPS || done >= FOLLOW_UP_AFTER_DAYS.length) return null;
  const days = (at: string) => (now - Date.parse(at)) / DAY_MS;
  if (lead.last_followup_at && days(lead.last_followup_at) < FOLLOW_UP_GAP_DAYS) return null; // an app left closed for two weeks must not send both the same day
  return days(lead.sent_at) >= FOLLOW_UP_AFTER_DAYS[done]! ? ((done + 1) as 1 | 2) : null;
}

/**
 * A follow-up is written by the firm, not the model: it goes out without a second review, so nothing scraped or
 * generated may appear in it. It repeats the offer, and the first one adds the AI tool the firm builds for that kind of business.
 */
export function composeFollowUp(lead: LeadRow, n: 1 | 2): string {
  const first = lead.pitch_body ?? '';
  const greeting = /^(Hi|Hello)\b[^\n]{0,40},/.exec(first)?.[0] ?? 'Hello,';
  const body =
    n === 1
      ? `I wanted to follow up on my note below about your website. The offer stands: ${leadOffer(lead)}.\n\n` +
        `We also build AI tools for businesses like yours, such as ${followUpIdea(lead)}.\n\n` +
        'If it is not of interest, just say so and I will not write again.'
      : 'This is my last note about your website. If the timing is wrong, no reply is needed and I will not write again. If it would be useful later, the offer stands and you are welcome to reply any time.';
  const sentOn = lead.sent_at ? new Date(lead.sent_at).toLocaleDateString('en-US', { month: 'long', day: 'numeric' }) : 'earlier';
  const quoted = first.split('\n').map((l) => `> ${l}`.trimEnd()).join('\n');
  return `${greeting}\n\n${body}\n\nBest regards,\n\n${signature()}\n\n${footer()}\n\nOn ${sentOn}, ${config.FROM_NAME} wrote:\n${quoted}`;
}

const ready = (l: LeadRow) => Boolean(l.verified_email && l.pitch_subject && l.pitch_body);

function printPreview(leads: LeadRow[]): void {
  const rule = '='.repeat(72);
  if (leads.length === 0) {
    console.log('\nNo PITCHED leads are queued.\n');
    return;
  }
  for (const l of leads) {
    const owner = [l.owner_first_name, l.owner_last_name].filter(Boolean).join(' ') || '(unknown)';
    console.log(rule);
    console.log(`Lead ID:        ${l.id}`);
    console.log(`Business Name:  ${l.business_name} (${l.city}, ${l.state})`);
    console.log(`Owner Name:     ${owner}${l.owner_role ? ` [${l.owner_role}]` : ''}`);
    console.log(`Verified Email: ${l.verified_email} [${l.email_verification_method ?? 'unknown'}]`);
    console.log(`Approved:       ${l.approved_at ? 'yes' : 'no (approve it in the app before it can be sent)'}`);
    console.log(`Primary Flaw:   ${l.audit_primary_flaw}`);
    console.log(`Subject:        ${l.pitch_subject}`);
    console.log('-'.repeat(72));
    console.log(composeEmail(l));
  }
  console.log(rule);
  console.log(`${leads.length} email(s) written. Nothing was sent (dry run). Use --send to transmit the approved ones.\n`);
}

/** This address was already emailed from another lead, or it (or its domain) opted out: never contact it again. */
function alreadyContacted(lead: LeadRow): boolean {
  if (isSuppressed(lead.verified_email)) return true;
  return db.prepare("SELECT 1 FROM leads WHERE id != ? AND lower(verified_email) = lower(?) AND status = 'SENT' LIMIT 1").get(lead.id, lead.verified_email) !== undefined;
}

const count = (sql: string, ...params: unknown[]) => z.number().parse(db.prepare(sql).pluck().get(...params));

function localMidnight(from = new Date()): string {
  const d = new Date(from);
  d.setHours(0, 0, 0, 0);
  return d.toISOString();
}

/** Emails that have gone out today, first emails and follow-ups alike: both count against the daily cap. */
export const sentToday = () => count('SELECT (SELECT COUNT(*) FROM leads WHERE sent_at >= ?) + (SELECT COUNT(*) FROM leads WHERE last_followup_at >= ?)', localMidnight(), localMidnight());

/**
 * Today's limit: the configured cap, or while warming up a new sending address, 5 plus one for each earlier day that actually
 * sent. Counting days that sent, not calendar days, means a two-week pause does not let the cap jump when sending resumes.
 */
export function dailyCap(maxSends: number, now = Date.now()): number {
  const cap = maxSends > 0 ? maxSends : Infinity; // 0 means no limit
  if (!config.WARM_UP) return cap;
  const daysSent = count("SELECT COUNT(DISTINCT date(sent_at, 'localtime')) FROM leads WHERE sent_at IS NOT NULL AND sent_at < ?", localMidnight(new Date(now)));
  return Math.min(cap, WARM_UP_START + daysSent);
}

/** Weekdays 8:00 to 17:00 local time: when a business owner reads email, and when a real person would send it. */
export function inSendWindow(now = new Date()): boolean {
  const day = now.getDay();
  return day >= 1 && day <= 5 && now.getHours() >= 8 && now.getHours() < 17;
}

type SmtpError = { code?: string; responseCode?: number; command?: string };
const BEFORE_DATA = ['CONN', 'EHLO', 'HELO', 'STARTTLS', 'AUTH', 'MAIL FROM', 'RCPT TO'];

/**
 * What a failed send means. Everything hinges on whether the server may already have accepted the message:
 * "retry": it failed before the message was handed over, so trying again cannot double-send;
 * "deferred": the server answered 4xx, a definite "not now"; "rejected": a definite 5xx "no";
 * "ambiguous": the connection died during or after the hand-over, so it may or may not have been delivered.
 */
export function classifySendError(err: unknown): 'retry' | 'deferred' | 'rejected' | 'ambiguous' | 'sender' {
  const e = err as SmtpError & { response?: string };
  // Our own mail provider refusing (daily quota, rate, policy, or anything before the recipient is named): stop, keep the lead.
  if (e.command === 'MAIL FROM' || e.command === 'AUTH' || /quota|limit exceeded|rate limit|too many (messages|emails|recipients)|sending limit|5\.4\.5/i.test(e.response ?? '')) return 'sender';
  if (e.responseCode !== undefined) return e.responseCode >= 400 && e.responseCode < 500 ? 'deferred' : 'rejected';
  if (BEFORE_DATA.includes(e.command ?? '') || ['EDNS', 'ECONNECTION', 'EAUTH', 'ENOTFOUND', 'ECONNREFUSED'].includes(e.code ?? '')) return 'retry';
  return 'ambiguous';
}

function createTransport(s: Smtp): Transporter {
  return nodemailer.createTransport({
    host: s.SMTP_HOST,
    port: s.SMTP_PORT,
    secure: s.SMTP_PORT === 465,
    requireTLS: s.SMTP_PORT !== 465, // never send the password or the mail in the clear
    auth: { user: s.SMTP_USER, pass: s.SMTP_PASS },
  });
}

function smtpSettings(): Smtp {
  const smtp = SmtpConfigSchema.safeParse(config);
  if (!smtp.success) throw new Error(`Mail settings are missing. Open Settings in the app and fill them in:\n${z.prettifyError(smtp.error)}`);
  return smtp.data;
}

const envelope = (s: Smtp, lead: Pick<LeadRow, 'dedupe_key'>) => ({
  from: { name: s.FROM_NAME, address: s.FROM_EMAIL },
  // One-click unsubscribe in mail clients that show it. The token names the lead, because that message is a new one,
  // not a reply, and may come from a different address than the one written to; the inbox check reads it.
  list: { unsubscribe: { url: `mailto:${s.FROM_EMAIL}?subject=unsubscribe%20${leadToken(lead.dedupe_key)}`, comment: 'Unsubscribe' } },
});

/** For a finding that says their site is gone: is that still so, right now? One plain request; anything but a clear answer counts as still broken. */
async function siteAnswers(lead: LeadRow): Promise<boolean> {
  if (!lead.website_url || !SITE_GONE.test(lead.audit_primary_flaw ?? '')) return false;
  return fetch(lead.website_url, { signal: AbortSignal.timeout(12_000), headers: { 'user-agent': WIN11_CHROME_UA } }).then((r) => r.status < 400, () => false);
}

/** Sends one message, retrying only failures that cannot have delivered it. */
const transmit = (transporter: Transporter, label: string, message: Parameters<Transporter['sendMail']>[0]) =>
  withRetry(label, () => transporter.sendMail(message), { attempts: 3, baseDelayMs: 5_000, retryIf: (e) => classifySendError(e) === 'retry' });

export interface OutreachDeps {
  /** Test seam: a nodemailer transport that records instead of sending. */
  transport?: Transporter;
  gapMs?: () => number;
}

export async function runOutreach(args: OutreachArgs, deps: OutreachDeps = {}): Promise<{ sent: number; followUps: number; failed: number }> {
  const none = { sent: 0, followUps: 0, failed: 0 };
  if (!args.send) {
    printPreview(getLeadsByStatus('PITCHED').filter(ready));
    return none;
  }
  const s = smtpSettings();

  // A crash between SMTP acceptance and the DB write leaves this marker; never risk a double email.
  for (const lead of getLeadsByStatus('PITCHED').filter((l) => l.failure_reason === SEND_IN_PROGRESS)) {
    updateLead(lead.id, { status: 'FAILED', failure_reason: 'outreach: run stopped mid-send; check the Sent folder before re-queueing', approved_at: null });
    logger.warn({ id: lead.id, email: lead.verified_email }, 'previous run stopped mid-send; lead parked as FAILED');
  }

  if (config.AUTO_SEND && config.AUTO_SEND !== DEVICE) {
    logger.warn({ sender: config.AUTO_SEND }, `sending is set to happen from the computer "${config.AUTO_SEND}", so this one does not send (two senders would email the same people twice). Send from there, or move it here in Settings`);
    return none;
  }
  if (!args.anyTime && !inSendWindow()) {
    logger.warn('outside sending hours (weekdays 8:00 to 17:00); nothing sent. Send again during those hours, or choose "send anyway"');
    return none;
  }

  // Replies, bounces and unsubscribes must be known before anyone is written to again.
  let inboxChecked = false;
  if (config.IMAP_HOST && !args.skipInboxCheck) {
    try {
      logger.info(await checkInbox(), 'inbox checked for replies, bounces and unsubscribes');
      inboxChecked = true;
    } catch (err) {
      logger.warn({ err: errMsg(err) }, 'could not check the inbox; follow-ups are held back so nobody who replied is chased');
    }
  }
  // Bounces read from the inbox plus first emails the receiving server refused outright: both mean bad addresses.
  const bouncesToday = () =>
    count("SELECT COUNT(*) FROM leads WHERE outcome = 'bounced' AND outcome_at >= ?", localMidnight()) +
    count("SELECT COUNT(*) FROM leads WHERE status = 'FAILED' AND failure_reason LIKE ? AND updated_at >= datetime(?)", `${REJECTED}%`, localMidnight());
  if (bouncesToday() >= BOUNCE_STOP) {
    logger.warn({ bouncesToday }, 'several emails bounced today; sending is paused so the sending address is not flagged. Check the addresses before sending more');
    return none;
  }

  const cap = dailyCap(args.maxSends);
  let budget = cap - sentToday();
  if (budget <= 0) {
    logger.warn({ cap }, 'daily send limit already reached; nothing sent');
    return none;
  }
  // Follow-ups first: they are tied to a date; a new first email can go tomorrow. The whole queue is listed and the
  // budget counts what actually goes out, so one that turns out unsendable never takes a place from one that is.
  const mayFollowUp = inboxChecked || args.skipInboxCheck;
  const followUps = mayFollowUp ? getOpenSentLeads().filter((l) => followUpDue(l) !== null) : [];
  const firsts = getLeadsByStatus('PITCHED').filter((l) => ready(l) && l.approved_at);
  if (followUps.length + firsts.length === 0) {
    logger.warn('nothing to send: no approved emails and no follow-ups due. Approve drafts with "Review emails" in the app');
    return none;
  }
  logger.info({ firstEmails: firsts.length, followUps: followUps.length, cap, budget }, 'outreach started');

  if (!deps.transport) {
    // Gmail and Yahoo refuse or junk mail from a domain that publishes no SPF record; sending without one burns the address.
    const domain = s.FROM_EMAIL.slice(s.FROM_EMAIL.indexOf('@') + 1);
    const txt = await dns.resolveTxt(domain).catch((err: { code?: string }) => (err.code === 'ENODATA' || err.code === 'ENOTFOUND' ? [] : null));
    if (txt === null) logger.warn({ domain }, 'could not look up the SPF record right now; sending anyway');
    else if (!txt.some((r) => r.join('').startsWith('v=spf1'))) {
      logger.error({ domain }, `${domain} publishes no SPF record, so Gmail and Yahoo would refuse or junk these emails; nothing sent. Ask whoever manages the domain to add SPF and DKIM for your mail provider`);
      return none;
    }
  }
  const transporter = deps.transport ?? createTransport(s);
  const gap = deps.gapMs ?? (() => jitter(MIN_GAP_MS, MAX_GAP_MS));
  const result = { ...none };
  const queue = [...followUps.map((l) => ({ id: l.id, followUp: true })), ...firsts.map((l) => ({ id: l.id, followUp: false }))];
  try {
    if (!deps.transport) await withRetry('SMTP login', () => transporter.verify(), { attempts: 3 });
    for (const [i, item] of queue.entries()) {
      await pullLeads(); // another device may have sent, skipped or recorded a reply for this lead since the queue was read
      if (newerElsewhere()) {
        // Its sends and opt-outs cannot be seen from here until this one updates: sending blind risks writing to someone twice.
        logger.error('another of your computers runs a newer Lead Engine, so what it has sent cannot be seen from here; nothing more is sent. Close this app and open it again to update');
        break;
      }
      const outcome = item.followUp ? await sendFollowUp(transporter, s, item.id) : await sendFirst(transporter, s, item.id);
      if (outcome === 'sent') item.followUp ? result.followUps++ : result.sent++;
      if (outcome === 'failed') result.failed++;
      if (outcome === 'sent' && --budget <= 0) break;
      if (outcome === 'failed' && bouncesToday() >= BOUNCE_STOP) {
        logger.warn('several addresses were refused today; sending is paused so the sending address is not flagged. Check the addresses before sending more');
        break;
      }
      if (outcome !== 'skipped' && i < queue.length - 1) {
        const wait = gap();
        logger.info({ seconds: Math.round(wait / 1000) }, 'waiting before next email');
        await sleep(wait);
      }
    }
  } catch (err) {
    if (!(err instanceof SenderRefused)) throw err;
    logger.error({ err: err.message }, 'your mail provider stopped accepting mail (a daily limit or a policy); sending stopped and the rest stay queued for the next run');
  } finally {
    transporter.close();
  }
  logger.info(result, 'outreach finished');
  return result;
}

type SendResult = 'sent' | 'failed' | 'skipped';

/** Our own provider stopped taking mail: the run ends and every lead stays queued for the next one. */
class SenderRefused extends Error {}

/** One approved first email. The claim is atomic and the row is re-read after it, so what goes out is what is approved right now. */
async function sendFirst(transporter: Transporter, s: Smtp, id: number): Promise<SendResult> {
  if (!claimForSend(id)) {
    logger.info({ id }, 'skipped: no longer approved and waiting (changed, sent elsewhere, or taken by another sender)');
    return 'skipped';
  }
  const lead = getLead(id)!;
  if (!ready(lead) || alreadyContacted(lead)) {
    updateLead(id, { status: 'SKIPPED', failure_reason: isSuppressed(lead.verified_email) ? OPTED_OUT : 'outreach: address already emailed from another lead', approved_at: null }, 'PITCHED');
    logger.info({ id, email: lead.verified_email }, 'skipped: already contacted or opted out');
    return 'skipped';
  }
  if (await siteAnswers(lead)) {
    // The email would say their site is down, and it is not (any more). Back to review instead of out the door.
    updateLead(id, { approved_at: null, failure_reason: 'outreach: their site answered when it was re-checked just before sending, so the email was held back' }, 'PITCHED');
    logger.warn({ id, name: lead.business_name }, 'held back: the site answers now, so the finding no longer holds');
    return 'skipped';
  }
  try {
    const text = composeEmail(lead);
    const info = await transmit(transporter, `send to ${lead.verified_email}`, {
      ...envelope(s, lead),
      to: lead.verified_email!,
      subject: lead.pitch_subject!,
      text,
    });
    const at = new Date().toISOString();
    updateLead(id, { status: 'SENT', sent_at: at, smtp_message_id: info.messageId, failure_reason: null, followups_sent: 0 });
    addMessage({ message_id: info.messageId, dedupe_key: lead.dedupe_key, direction: 'out', at, subject: lead.pitch_subject, body: text });
    logger.info({ id, to: lead.verified_email, messageId: info.messageId }, 'email sent');
    return 'sent';
  } catch (err) {
    const kind = classifySendError(err);
    // "deferred"/"retry": definitely not delivered, so it stays approved for the next run. Anything else is parked for a human.
    if (kind === 'deferred' || kind === 'retry' || kind === 'sender') updateLead(id, { failure_reason: `outreach: ${errMsg(err)}` }, 'PITCHED');
    if (kind === 'sender') throw new SenderRefused(errMsg(err));
    else if (kind === 'rejected') updateLead(id, { status: 'FAILED', failure_reason: `${REJECTED}${errMsg(err)}`, approved_at: null }, 'PITCHED');
    else updateLead(id, { status: 'FAILED', failure_reason: `outreach: connection lost while sending, so it may have been delivered; check the Sent folder before re-queueing (${errMsg(err)})`, approved_at: null }, 'PITCHED');
    logger.error({ id, to: lead.verified_email, kind, err: errMsg(err) }, 'send failed');
    return 'failed';
  }
}

/** One follow-up, in the same thread as the first email. Counted before it is sent, so a crash can never send it twice. */
async function sendFollowUp(transporter: Transporter, s: Smtp, id: number): Promise<SendResult> {
  const lead = getLead(id)!;
  const n = followUpDue(lead);
  if (n === null || isSuppressed(lead.verified_email) || !lead.verified_email || !lead.smtp_message_id) return 'skipped';
  const claimed = db
    .prepare("UPDATE leads SET followups_sent = ?, last_followup_at = ?, updated_at = datetime('now') WHERE id = ? AND status = 'SENT' AND outcome IS NULL AND COALESCE(followups_sent, 0) = ?")
    .run(n, new Date().toISOString(), id, n - 1).changes === 1;
  if (!claimed) return 'skipped';
  try {
    const text = composeFollowUp(lead, n);
    const info = await transmit(transporter, `follow-up ${n} to ${lead.verified_email}`, {
      ...envelope(s, lead),
      to: lead.verified_email,
      subject: `Re: ${lead.pitch_subject}`,
      inReplyTo: lead.smtp_message_id,
      references: [lead.smtp_message_id],
      text,
    });
    addMessage({ message_id: info.messageId, dedupe_key: lead.dedupe_key, direction: 'out', at: new Date().toISOString(), subject: `Re: ${lead.pitch_subject}`, body: text });
    logger.info({ id, to: lead.verified_email, followUp: n }, 'follow-up sent');
    return 'sent';
  } catch (err) {
    const kind = classifySendError(err);
    if (kind === 'rejected') {
      // Their server said no for good: the mailbox is gone. Close the lead; trying again every run would only annoy their server.
      addSuppression(lead.verified_email, 'bounced');
      updateLead(id, { outcome: 'bounced', outcome_at: new Date().toISOString(), outcome_note: `Follow-up rejected: ${errMsg(err)}`.slice(0, 300) }, 'SENT');
    } else if (kind !== 'ambiguous') {
      // Certainly not sent, and worth another try: un-count it. An ambiguous one stays counted rather than risk writing twice.
      updateLead(id, { followups_sent: n - 1, last_followup_at: lead.last_followup_at });
    }
    logger.error({ id, to: lead.verified_email, followUp: n, kind, err: errMsg(err) }, 'follow-up failed');
    if (kind === 'sender') throw new SenderRefused(errMsg(err)); // un-counted above; the run stops
    return 'failed';
  }
}

/**
 * A message Davis writes in a business's conversation, sent from his account and threaded under the last one. They are
 * his own words, so no review step; an opted-out address is still refused and the legal footer still goes on.
 * For a business reached by phone this is the first email, and from then on it is a sent conversation.
 */
export async function sendReply(id: number, text: string, subject?: string, attachMockup = false): Promise<Message> {
  const lead = getLead(id);
  if (!lead?.verified_email) throw new Error('There is no email address for this business yet. Add the one they gave you on the call.');
  // Only an existing conversation: a draft that was never approved, or one that may already have gone out, is not sent from here.
  if (lead.status !== 'SENT' && lead.status !== 'CALL') throw new Error('You can write here once the first email has gone out, or after a call.');
  if (isSuppressed(lead.verified_email)) throw new Error('This business asked not to be emailed, so nothing can be sent to them.');
  const s = smtpSettings();
  const thread = messagesFor(lead.dedupe_key).filter((m) => m.direction !== 'note');
  const last = thread.at(-1);
  const topic = ([...thread].reverse().find((m) => m.direction === 'in')?.subject ?? last?.subject ?? lead.pitch_subject ?? '').replace(/^(re:\s*)+/i, '');
  const subj = last || lead.smtp_message_id ? `Re: ${topic}` : subject?.trim() || 'Following up on our call';
  const references = [...new Set([lead.smtp_message_id, ...thread.map((m) => m.message_id)].filter((x): x is string => Boolean(x) && x!.includes('@')))];
  const body = `${text.trim()}\n\nBest regards,\n\n${signature()}\n\n${footer()}`;
  const picture = attachMockup && fs.existsSync(mockupPath(lead)) ? mockupPath(lead) : null;
  const transporter = createTransport(s);
  try {
    const info = await transmit(transporter, `reply to ${lead.verified_email}`, {
      ...envelope(s, lead),
      to: lead.verified_email,
      subject: subj,
      text: body,
      ...(references.length > 0 && { inReplyTo: references.at(-1), references }),
      // The sample website picture: only when asked for, and only in a conversation (they agreed to see it on the call).
      ...(picture && { attachments: [{ filename: 'sample-website.jpg', path: picture }] }),
    });
    const msg: Message = { message_id: info.messageId, dedupe_key: lead.dedupe_key, direction: 'out', at: new Date().toISOString(), subject: subj, body: picture ? body.replace('\n\nBest regards,', '\n\n[Attached: the sample website picture]\n\nBest regards,') : body };
    addMessage(msg);
    if (lead.status === 'CALL') updateLead(id, { sent_at: lead.sent_at ?? msg.at, smtp_message_id: lead.smtp_message_id ?? info.messageId, pitch_subject: lead.pitch_subject ?? subj, outcome: lead.outcome ?? 'replied', outcome_at: lead.outcome_at ?? msg.at }, 'CALL');
    return msg;
  } finally {
    transporter.close();
  }
}

/** Sends one plain test message to the sender's own address, to prove the mail settings before any business is written to. */
export async function sendTestEmail(): Promise<string> {
  const s = smtpSettings();
  const transporter = createTransport(s);
  try {
    const sample = getLeadsByStatus('PITCHED').find(ready);
    const text = sample
      ? composeEmail(sample)
      : composeEmail({ pitch_body: 'Hello,\n\nThis is a test from Lead Engine. Your mail settings work, and this is how the signature and footer will look.' });
    await transporter.sendMail({ ...envelope(s, { dedupe_key: 'test' }), to: s.FROM_EMAIL, subject: `Lead Engine test: ${sample?.pitch_subject ?? 'mail settings work'}`, text });
    return s.FROM_EMAIL;
  } finally {
    transporter.close();
  }
}
