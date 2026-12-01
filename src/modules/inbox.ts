// Reads the sending mailbox (IMAP, read-only) and records what came back for each sent email: a reply, a bounce or an
// unsubscribe. Any of the three closes the lead to further follow-ups; an unsubscribe also goes on the suppression list.
// shortcut: classification reads headers and the plain-text part with regexes, not a full MIME parser; add mailparser if replies in unusual encodings are missed.
import { ImapFlow } from 'imapflow';
import { config } from '../config';
import { addMessage, addSuppression, db, getEmailedCallLeads, getLeadsByStatus, suppressContact, updateLead } from '../db/client';
import type { LeadRow } from '../types/lead';
import { leadToken } from '../utils/screens';

export interface InboundMessage {
  from: string;
  subject: string;
  /** The whole raw message: headers and body. */
  source: string;
}

export interface Inbound {
  /** The sent lead the message is about; null for an unsubscribe from an address we cannot tie to one. */
  lead: LeadRow | null;
  outcome: 'replied' | 'bounced' | 'opted_out';
  note: string;
  /** The address to suppress when no lead matched. */
  address?: string;
}

const BOUNCE_FROM = /mailer-daemon|postmaster|mail delivery (sub)?system/i;
const BOUNCE_SUBJECT = /undeliver|delivery status notification|delivery (has )?fail|returned mail|failure notice|could not be delivered|address not found|message not delivered/i;
// A delivery report that says "still trying" or "mailbox full" is not a dead address.
const SOFT_BOUNCE = /^Action:\s*delayed|^Status:\s*4\.\d|\(delay\)|delayed|will (be )?retr(y|ied)|temporar|mailbox (is )?full|over quota|quota exceeded/im;
const AUTO_REPLY = /^(auto(matic)?[- ]?reply|automatic response|out of (the )?office|away from|on vacation)/i;
const OPT_OUT = /\b(unsubscribe|remove me|take me off|stop (emailing|contacting|sending)|do not (email|contact)|don't (email|contact)|no more emails)\b/i;

/** The text a person typed: the plain-text part, decoded, without the quoted original (our own footer says "unsubscribe"). */
export function typedText(source: string, keepLines = false): string {
  const s = source.replace(/\r\n/g, '\n');
  const part = /Content-Type:\s*text\/plain[^\n]*\n(?:[^\n]+\n)*?\n([\s\S]*?)(?=\n--[^\n]+\n|\n--[^\n]+--|$)/i.exec(s);
  const headers = part ? s.slice(Math.max(0, part.index - 400), part.index + part[0].length - (part[1]?.length ?? 0)) : s.slice(0, s.indexOf('\n\n'));
  let body = part ? (part[1] ?? '') : s.slice(s.indexOf('\n\n') + 2);
  if (/Content-Transfer-Encoding:\s*base64/i.test(headers)) body = Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8');
  else if (/Content-Transfer-Encoding:\s*quoted-printable/i.test(headers)) body = body.replace(/=\n/g, '').replace(/=([0-9A-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
  const cut = body.search(/^(On .{5,120} wrote:|-{2,} ?Original Message|From: .+|_{5,})\s*$/m);
  return (cut === -1 ? body : body.slice(0, cut))
    .split('\n')
    .filter((l) => !l.startsWith('>'))
    .join('\n')
    .replace(keepLines ? /[ \t]+/g : /\s+/g, ' ')
    .replace(/\n[ \n]*\n/g, '\n\n')
    .trim();
}

/**
 * The whole message as plain text for matching: base64 parts decoded, quoted-printable undone. Delivery reports wrap long
 * lines with "=" breaks that split an address in two ("someone@gmail.=" / "com"), so the raw text would miss the lead.
 */
export function readable(source: string): string {
  const s = source
    .replace(/\r\n/g, '\n')
    .replace(/(Content-Transfer-Encoding:\s*base64[^\n]*\n(?:[^\n]+\n)*\n)([A-Za-z0-9+/=\n]+)/gi, (_, head: string, body: string) => head + Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8'));
  return s.replace(/=\n/g, '').replace(/=([0-9A-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
}

/**
 * Which sent lead a message is about and what it means; null for mail that is about none of them, for auto-replies and
 * for delivery reports that are not final. `sent` is every sent lead: an unsubscribe counts even after the lead is closed.
 */
export function classifyInbound(m: InboundMessage, sent: LeadRow[]): Inbound | null {
  const decoded = readable(m.source);
  const lower = decoded.toLowerCase();
  const from = m.from.trim().toLowerCase();
  const subject = m.subject.trim();
  const headerEnd = m.source.search(/\r?\n\r?\n/);
  const headers = headerEnd === -1 ? m.source : m.source.slice(0, headerEnd);
  // Our own mail: copies of what we sent (some providers keep them in the inbox), a test email, or a Bcc to self. It quotes
  // the lead's address and Message-ID, so without this it reads as their reply and hides a real bounce behind it.
  const own = [config.FROM_EMAIL, config.SMTP_USER, config.IMAP_USER].filter(Boolean).map((a) => a!.toLowerCase());
  if (own.some((a) => from === a || from.endsWith(`<${a}>`))) return null;
  const bounce = BOUNCE_FROM.test(m.from) || BOUNCE_SUBJECT.test(subject);
  // Out-of-office and other machine replies say nothing about the lead. Bounces carry the same header, so they are let through.
  if (AUTO_REPLY.test(subject) || (!bounce && /^Auto-Submitted:\s*auto-(replied|generated)/im.test(headers))) return null;

  // The one-click unsubscribe is a new message, often from another address: the token in its subject names the lead.
  const token = /\bunsubscribe\s+([0-9a-f]{12})\b/i.exec(subject)?.[1]?.toLowerCase();
  const byToken = token ? sent.find((l) => leadToken(l.dedupe_key) === token) : undefined;
  if (byToken) return { lead: byToken, outcome: 'opted_out', note: 'Unsubscribed with the link in their mail program.' };

  const open = sent.filter((l) => !l.outcome);
  if (bounce) {
    // Only the report itself: the returned original (our own email) may well say "temporarily" or "delayed".
    const report = decoded.split(/^Content-Type:\s*(?:message\/rfc822|text\/rfc822-headers)|^-{2,}\s*(?:original message|below this line)/im)[0]!;
    if (SOFT_BOUNCE.test(report) || SOFT_BOUNCE.test(subject)) return null;
    const lead = open.find((l) => (l.smtp_message_id && lower.includes(l.smtp_message_id.toLowerCase())) || (l.verified_email && lower.includes(l.verified_email.toLowerCase())));
    return lead ? { lead, outcome: 'bounced', note: subject.slice(0, 200) } : null;
  }
  const text = typedText(m.source);
  const optsOut = /^unsubscribe\b/i.test(subject) || OPT_OUT.test(text.slice(0, 400));
  const lead = sent.find((l) => l.verified_email?.toLowerCase() === from) ?? sent.find((l) => l.smtp_message_id && lower.includes(l.smtp_message_id.toLowerCase()));
  if (!lead) {
    // An opt-out we cannot tie to a lead (forwarded mailbox, no token) is still honored: that address is never written to.
    // Suppressing a stranger who wrote "remove me" costs nothing; missing a real one would.
    // Only a short personal message or an "unsubscribe" subject, though: a newsletter's footer also says "unsubscribe".
    return optsOut && from && (/^unsubscribe\b/i.test(subject) || text.length < 400) ? { lead: null, outcome: 'opted_out', note: text.slice(0, 300), address: from } : null;
  }
  if (optsOut) return { lead, outcome: 'opted_out', note: text.slice(0, 300) };
  // Every message from them belongs in their conversation, even after an outcome; recordInbound never downgrades the outcome.
  return { lead, outcome: 'replied', note: text.slice(0, 300) };
}

/** Records one classified message. A lead is closed by the first thing that comes back, except that an unsubscribe always wins. */
export function recordInbound(c: Inbound): boolean {
  if (!c.lead) return Boolean(c.address) && addSuppression(c.address!, 'opted out (unsubscribe)'); // false when already on the list
  // A reply from a business that was filed away in a saved session brings it back onto the page.
  if (c.outcome === 'replied' && c.lead.session) updateLead(c.lead.id, { session: null }, 'SENT');
  // A later reply in an ongoing conversation is just another message: it never turns "meeting booked" back into "replied".
  if (c.outcome === 'replied' && c.lead.outcome) return true;
  const patch = { outcome: c.outcome, outcome_at: new Date().toISOString(), outcome_note: c.note || null };
  if (c.outcome === 'opted_out') suppressContact(c.lead.verified_email!); // sets the outcome on every lead with that address
  if (c.outcome === 'bounced') addSuppression(c.lead.verified_email!, 'bounced'); // a dead mailbox must not be tried again from another lead
  updateLead(c.lead.id, patch, 'SENT');
  return true;
}

/** Checks the inbox since the oldest still-open sent email. Throws when the mailbox cannot be read, so callers hold follow-ups back. */
export async function checkInbox(): Promise<{ checked: number; replies: number; bounces: number; optOuts: number }> {
  const result = { checked: 0, replies: 0, bounces: 0, optOuts: 0 };
  // Everyone who has been written to: sent emails, and call-list businesses emailed from Chats after a call.
  const written = () => [...getLeadsByStatus('SENT'), ...getEmailedCallLeads()];
  let sent = written();
  // Read back to the oldest email still waiting for an answer or still in a live conversation, so every new message lands in its thread.
  // A live conversation is read from its last recorded turn, not from the first email, and never further back than
  // 60 days: otherwise one old reply would make every check re-read the whole mailbox since then.
  const anchors = sent.flatMap((l) => (!l.outcome && l.sent_at ? [l.sent_at] : (l.outcome === 'replied' || l.outcome === 'meeting') && l.outcome_at ? [l.outcome_at] : []));
  if (anchors.length === 0) return result;
  const oldestOpen = Math.max(Math.min(...anchors.map((a) => Date.parse(a))), Date.now() - 60 * 86_400_000);
  const user = config.IMAP_USER ?? config.SMTP_USER;
  const pass = config.IMAP_PASS ?? config.SMTP_PASS;
  if (!config.IMAP_HOST || !user || !pass) throw new Error('Inbox settings are missing. Open Settings in the app and fill in the incoming mail server.');
  const client = new ImapFlow({ host: config.IMAP_HOST, port: config.IMAP_PORT, secure: config.IMAP_PORT === 993, auth: { user, pass }, logger: false });
  await client.connect();
  try {
    const lock = await client.getMailboxLock('INBOX', { readOnly: true }); // never marks anything read, never moves or deletes
    try {
      for await (const msg of client.fetch({ since: new Date(oldestOpen - 86_400_000) }, { envelope: true, source: { start: 0, maxLength: 60_000 } })) {
        result.checked++;
        const source = msg.source?.toString('utf8') ?? '';
        const c = classifyInbound({ from: msg.envelope?.from?.[0]?.address ?? '', subject: msg.envelope?.subject ?? '', source }, sent);
        if (!c) continue;
        // Stored in the conversation and recorded together, or not at all: a stop between the two would otherwise leave a
        // message that later checks skip, with its unsubscribe or bounce never recorded.
        const fresh = db.transaction(() => {
          if (c.lead) {
            // Into the business's conversation, once: a message already there was counted on an earlier check.
            const body = c.outcome === 'replied' ? typedText(source, true) || '(no text)' : c.outcome === 'bounced' ? `The email bounced: ${msg.envelope?.subject ?? ''}` : 'They asked not to be emailed again.';
            if (!addMessage({ message_id: msg.envelope?.messageId ?? `in-${msg.uid}`, dedupe_key: c.lead.dedupe_key, direction: c.outcome === 'replied' ? 'in' : 'note', at: new Date(msg.envelope?.date ?? Date.now()).toISOString(), subject: msg.envelope?.subject ?? null, body })) return false;
          }
          return recordInbound(c);
        })();
        if (!fresh) continue;
        if (c.outcome === 'replied') result.replies++;
        else if (c.outcome === 'bounced') result.bounces++;
        else result.optOuts++;
        sent = written(); // outcomes just changed; the next message must see them
      }
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => undefined);
  }
  return result;
}
