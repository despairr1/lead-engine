import { promises as dns } from 'node:dns';
import net from 'node:net';
import { z } from 'zod';
import { config } from '../config';
import type { BrowserContext } from 'playwright';
import { NO_ROUTE, getLeadsByStatus, isPhoneBlocked, noRouteUntouched, requeueNoRoute, updateLead } from '../db/client';
import type { LeadRow } from '../types/lead';
import { closePlainBrowser, newPlainContext } from '../utils/browser';
import { errMsg, jitter, logger, sleep, withRetry } from '../utils/logger';
import { notAVendor } from '../utils/normalizer';
import { facebookEmails } from './social';

const HELO_DOMAIN = 'bintassociates.com';
const MAIL_FROM = 'verify@bintassociates.com';
const SMTP_TIMEOUT_MS = 7_000;
const CATCHALL_LOCAL = 'catchall-check-99281x';
// Accepts port-25 connections from anywhere; failing to reach it too means the local ISP filters port 25.
const CONTROL_MX = 'gmail-smtp-in.l.google.com';

const ROLE_LOCALS = new Set([
  'info', 'contact', 'office', 'admin', 'sales', 'support', 'hello', 'service', 'team', 'mail', 'help', 'billing', 'jobs',
  'careers', 'customerservice', 'webmaster', 'owner', 'marketing', 'accounts', 'frontdesk', 'reception', 'inquiries',
  'enquiries', 'booking', 'appointments', 'estimates', 'quotes',
]);
const NO_REPLY = /^(?:no-?reply|do-?not-?reply|donotreply|mailer-daemon|postmaster|abuse)@/i;

const EmailListSchema = z.array(z.string());

const domainOf = (email: string) => email.slice(email.lastIndexOf('@') + 1).toLowerCase();
/** Mailboxes that belong to a department, not to whoever decides about the website. */
export const SIDE_MAILBOX = /^(wholesale|events?|careers|jobs|hr|press|media|billing|accounts?|marketing|catering|orders?|reservations?|support|webmaster|news)$/;
const localOf = (email: string) => email.slice(0, email.indexOf('@')).toLowerCase();
const isSide = (email: string) => SIDE_MAILBOX.test(localOf(email));
const isRole = (email: string) => ROLE_LOCALS.has(localOf(email));
const isValidSyntax = (email: string) => /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(email);

function parseEmailList(json: string | null): string[] {
  if (!json) return [];
  try {
    const parsed = EmailListSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}

/** The addresses the business itself publishes (its website, its Facebook page) that could be written to. */
const published = (lead: Pick<LeadRow, 'scraped_emails_json'>) =>
  parseEmailList(lead.scraped_emails_json)
    .map((e) => e.toLowerCase())
    .filter((e) => isValidSyntax(e) && !NO_REPLY.test(e) && notAVendor([e]).length === 1); // an older audit may have stored a vendor's address

/** Ordered: published personal emails, name permutations, published role emails, owner@/info@, then published department mailboxes (wholesale@, events@). */
export function buildCandidates(lead: Pick<LeadRow, 'root_domain' | 'owner_first_name' | 'owner_last_name' | 'scraped_emails_json'>): string[] {
  const all = published(lead);
  const scraped = all.filter((e) => !isSide(e));
  const domain = lead.root_domain;
  const first = (lead.owner_first_name ?? '').toLowerCase().replace(/[^a-z]/g, '');
  const last = (lead.owner_last_name ?? '').toLowerCase().replace(/[^a-z]/g, '');
  const permutations =
    domain && first
      ? last
        ? [`${first}@${domain}`, `${first}.${last}@${domain}`, `${first[0]}${last}@${domain}`, `${first}${last[0]}@${domain}`]
        : [`${first}@${domain}`]
      : [];
  const fallbacks = domain ? [`owner@${domain}`, `info@${domain}`] : [];
  return [...new Set([...scraped.filter((e) => !isRole(e)), ...permutations, ...scraped.filter(isRole), ...fallbacks, ...all.filter(isSide)])];
}

const mxCache = new Map<string, string[]>();

/** MX hosts sorted by priority (lowest preference value first). Empty when the domain has none. */
export async function resolveMxSorted(domain: string): Promise<string[]> {
  const cached = mxCache.get(domain);
  if (cached) return cached;
  const noRecords = (e: unknown) => ['ENODATA', 'ENOTFOUND', 'ENONAME'].includes((e as NodeJS.ErrnoException).code ?? '');
  let hosts: string[];
  try {
    const records = await withRetry(`MX lookup ${domain}`, () => dns.resolveMx(domain), { attempts: 3, retryIf: (e) => !noRecords(e) });
    // RFC 7505 null MX ("." or "") means the domain accepts no mail.
    hosts = records.filter((r) => r.exchange && r.exchange !== '.').sort((a, b) => a.priority - b.priority).map((r) => r.exchange);
  } catch (err) {
    if (!noRecords(err)) throw err;
    hosts = [];
  }
  mxCache.set(domain, hosts);
  return hosts;
}

interface SmtpReply {
  code: number;
  text: string;
}

/** Minimal line-oriented SMTP client: enough for EHLO / MAIL FROM / RCPT TO / QUIT. Never sends DATA. */
class SmtpSession {
  private buffer = '';
  private lines: string[] = [];
  private readonly queue: SmtpReply[] = [];
  private waiter: { resolve: (r: SmtpReply) => void; reject: (e: Error) => void } | null = null;
  private failure: Error | null = null;

  private constructor(private readonly socket: net.Socket) {
    socket.setEncoding('utf8');
    socket.setTimeout(SMTP_TIMEOUT_MS);
    socket.on('data', (chunk: string) => this.onData(chunk));
    socket.on('timeout', () => this.fail(new Error(`SMTP reply timed out after ${SMTP_TIMEOUT_MS}ms`)));
    socket.on('error', (err) => this.fail(err));
    socket.on('close', () => this.fail(new Error('SMTP connection closed')));
  }

  static connect(host: string): Promise<SmtpSession> {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host, port: 25 });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`connect to ${host}:25 timed out after ${SMTP_TIMEOUT_MS}ms`));
      }, SMTP_TIMEOUT_MS);
      socket.once('error', (err) => {
        clearTimeout(timer);
        socket.destroy();
        reject(err);
      });
      socket.once('connect', () => {
        clearTimeout(timer);
        socket.removeAllListeners('error');
        resolve(new SmtpSession(socket)); // listeners attach in this tick, before any banner bytes arrive
      });
    });
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    for (let idx = this.buffer.indexOf('\n'); idx !== -1; idx = this.buffer.indexOf('\n')) {
      const line = this.buffer.slice(0, idx).replace(/\r$/, '');
      this.buffer = this.buffer.slice(idx + 1);
      this.lines.push(line);
      const final = /^(\d{3})(?: |$)/.exec(line); // "250-..." continues a multi-line reply, "250 ..." ends it
      if (final) {
        const reply = { code: Number(final[1]), text: this.lines.join('\n') };
        this.lines = [];
        if (this.waiter) {
          const w = this.waiter;
          this.waiter = null;
          w.resolve(reply);
        } else this.queue.push(reply);
      }
    }
  }

  private fail(err: Error): void {
    this.failure ??= err;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w.reject(err);
    }
  }

  read(): Promise<SmtpReply> {
    const next = this.queue.shift();
    if (next) return Promise.resolve(next);
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      this.waiter = { resolve, reject };
    });
  }

  command(line: string): Promise<SmtpReply> {
    this.socket.write(`${line}\r\n`);
    return this.read();
  }

  async quit(): Promise<void> {
    try {
      if (!this.failure) await this.command('QUIT');
    } catch {
      // the server may drop the connection right after QUIT; nothing left to clean up but the socket
    } finally {
      this.socket.destroy();
    }
  }
}

type ProbeResult =
  | { kind: 'accepted'; email: string; method: string }
  | { kind: 'catchall' }
  | { kind: 'none' }
  | { kind: 'blocked' }
  | { kind: 'greylisted'; reason: string }
  | { kind: 'unreachable'; reason: string };

let port25: 'unknown' | 'open' | 'blocked' = 'unknown';

async function classifyConnectFailure(err: unknown): Promise<ProbeResult> {
  if (port25 === 'open') return { kind: 'unreachable', reason: errMsg(err) };
  try {
    const control = await SmtpSession.connect(CONTROL_MX);
    await control.quit();
    port25 = 'open';
    return { kind: 'unreachable', reason: errMsg(err) };
  } catch {
    port25 = 'blocked';
    logger.warn(
      config.MILLIONVERIFIER_API_KEY
        ? 'ISP port 25 egress is filtered: verifying through the MillionVerifier API over HTTPS instead'
        : 'ISP port 25 egress is filtered: only emails published on the lead\'s own site can be confirmed (set MILLIONVERIFIER_API_KEY to check the rest)',
    );
    return { kind: 'blocked' };
  }
}

const accepted = (code: number) => code === 250 || code === 251;

/** RCPT-probes candidates on the domain's top MX after a catch-all check. Sends no mail. */
async function probeDomain(mxHost: string, domain: string, candidates: string[]): Promise<ProbeResult> {
  if (port25 === 'blocked') return { kind: 'blocked' };
  let session: SmtpSession;
  try {
    session = await SmtpSession.connect(mxHost);
    port25 = 'open';
  } catch (err) {
    return classifyConnectFailure(err);
  }
  try {
    const banner = await session.read();
    if (banner.code !== 220) return { kind: 'unreachable', reason: `banner ${banner.code}` };
    let hello = await session.command(`EHLO ${HELO_DOMAIN}`);
    if (hello.code >= 500) hello = await session.command(`HELO ${HELO_DOMAIN}`);
    if (hello.code !== 250) return { kind: 'unreachable', reason: `EHLO rejected (${hello.code})` };
    const from = await session.command(`MAIL FROM:<${MAIL_FROM}>`);
    if (from.code >= 400 && from.code < 500) return { kind: 'greylisted', reason: `MAIL FROM deferred (${from.code})` };
    if (from.code !== 250) return { kind: 'unreachable', reason: `MAIL FROM rejected (${from.code})` };

    const gibberish = await session.command(`RCPT TO:<${CATCHALL_LOCAL}@${domain}>`);
    if (accepted(gibberish.code)) return { kind: 'catchall' };
    if (gibberish.code < 500) return { kind: 'greylisted', reason: `catch-all probe deferred (${gibberish.code})` };

    for (const email of candidates) {
      const reply = await session.command(`RCPT TO:<${email}>`);
      logger.debug({ email, code: reply.code }, 'RCPT result');
      if (accepted(reply.code)) return { kind: 'accepted', email, method: 'smtp_rcpt_250' };
    }
    return { kind: 'none' };
  } catch (err) {
    return { kind: 'unreachable', reason: errMsg(err) };
  } finally {
    await session.quit();
  }
}

const MillionVerifierSchema = z.object({ result: z.string(), error: z.string() });

/** Account-level API failure (bad key, no credits, IP blocked): stops the stage instead of deferring every lead. */
export class VerifyApiError extends Error {}

/** Port-25-free fallback: MillionVerifier over HTTPS, same contract as probeDomain. Costs one credit per address checked. */
async function probeViaApi(apiKey: string, candidates: string[]): Promise<ProbeResult> {
  let unknown: string | null = null;
  for (const email of candidates) {
    const url = `https://api.millionverifier.com/api/v3/?${new URLSearchParams({ api: apiKey, email, timeout: '20' })}`;
    const body = await withRetry(`MillionVerifier ${email}`, async () => {
      const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw new Error(`MillionVerifier HTTP ${res.status}`);
      return MillionVerifierSchema.parse(await res.json());
    });
    if (body.error === 'Internal error') return { kind: 'unreachable', reason: 'MillionVerifier internal error' };
    if (body.error) throw new VerifyApiError(`MillionVerifier: ${body.error}`);
    logger.debug({ email, result: body.result }, 'MillionVerifier result');
    if (body.result === 'ok') return { kind: 'accepted', email, method: 'api_millionverifier_ok' };
    if (body.result === 'catch_all') return { kind: 'catchall' };
    if (body.result === 'unknown' || body.result === 'unverified') unknown ??= `MillionVerifier result ${body.result}`;
    // invalid / disposable: try the next candidate
  }
  return unknown ? { kind: 'greylisted', reason: unknown } : { kind: 'none' };
}

export type Verdict =
  | { kind: 'verified'; email: string; method: string }
  | { kind: 'deferred'; reason: string }
  | { kind: 'failed'; reason: string }
  | { kind: 'skipped'; reason: string };

export const VerifyArgsSchema = z.object({
  bestGuess: z.boolean().default(false),
  recheckNoRoute: z.boolean().default(false), // look again at businesses that went to the call list for want of an address
});
export type VerifyArgs = z.infer<typeof VerifyArgsSchema>;

export async function verifyLead(lead: LeadRow, candidates: string[], opts: Pick<VerifyArgs, 'bestGuess'> = { bestGuess: false }): Promise<Verdict> {
  if (candidates.length === 0) return { kind: 'skipped', reason: 'verify: no website domain or on-site email to contact' };
  const domain = lead.root_domain;
  const scraped = new Set(parseEmailList(lead.scraped_emails_json).map((e) => e.toLowerCase()));
  const mx = domain ? await resolveMxSorted(domain) : [];
  const onDomain = candidates.filter((e) => domainOf(e) === domain);
  let probe: ProbeResult | undefined;

  for (const email of candidates) {
    const d = domainOf(email);
    if (d !== domain) {
      // Published on the business's own site under another provider (e.g. gmail): publication + MX is the evidence.
      if ((await resolveMxSorted(d)).length > 0) return { kind: 'verified', email, method: 'onsite_published_mx' };
      continue;
    }
    if (mx.length === 0) continue;
    probe ??= await probeDomain(mx[0]!, d, onDomain);
    if (probe.kind === 'blocked' && config.MILLIONVERIFIER_API_KEY) probe = await probeViaApi(config.MILLIONVERIFIER_API_KEY, onDomain);
    if (probe.kind === 'accepted' && probe.email === email) return { kind: 'verified', email, method: probe.method };
    if (probe.kind === 'catchall') {
      const pick = onDomain.find((e) => scraped.has(e)) ?? onDomain[0]!; // scraped on-site address, else first@domain, else owner@
      return { kind: 'verified', email: pick, method: 'catch_all_domain' };
    }
    if ((probe.kind === 'blocked' || probe.kind === 'unreachable' || probe.kind === 'greylisted') && scraped.has(email)) {
      return { kind: 'verified', email, method: 'mx_plus_onsite_match' };
    }
  }

  if (domain && mx.length === 0) return { kind: 'skipped', reason: 'verify: domain has no MX records' };
  // Opt-in: the domain receives mail but no address could be confirmed, so take the top-ranked guess.
  const uncheckable = probe?.kind === 'blocked' || probe?.kind === 'greylisted' || probe?.kind === 'unreachable';
  if (opts.bestGuess && uncheckable && onDomain[0]) return { kind: 'verified', email: onDomain[0], method: 'best_guess_unverified' };
  if (probe?.kind === 'blocked') return { kind: 'deferred', reason: 'verify: port 25 filtered and no on-site email to match; set MILLIONVERIFIER_API_KEY, use --best-guess, or re-run where port 25 is open' };
  if (probe?.kind === 'greylisted' || probe?.kind === 'unreachable') return { kind: 'deferred', reason: `verify: mail server not checkable right now (${probe.reason})` };
  return { kind: 'skipped', reason: 'verify: mail server rejected every candidate address' };
}

/**
 * Verifies every ENRICHED lead. With `ownersDone` (the running owner lookup) it keeps picking up leads
 * as they become ENRICHED and stops once that lookup has finished and nothing new is left.
 */
export async function runVerify(args: Partial<VerifyArgs> = {}, ownersDone?: Promise<unknown>): Promise<Record<Verdict['kind'], number>> {
  const counts: Record<Verdict['kind'], number> = { verified: 0, deferred: 0, failed: 0, skipped: 0 };
  let visitor = null as BrowserContext | null; // opened for the first business whose website shows no address
  const onFacebook = new Map<number, string[]>();
  /** The addresses on the business's Facebook page; empty when there are none or the page could not be read. */
  const lookOnFacebook = async (lead: LeadRow): Promise<string[]> => {
    try {
      visitor ??= await newPlainContext();
      const found = await facebookEmails(visitor, lead);
      await sleep(jitter(2_000, 4_000)); // one page at a time, unhurried
      if (found.emails.length === 0) return [];
      onFacebook.set(lead.id, found.emails);
      logger.info({ id: lead.id, name: lead.business_name, emails: found.emails, page: found.page }, 'address found on their Facebook page');
      return found.emails;
    } catch (err) {
      const dead = /has been closed|Target closed|browserType\.launch/i.test(errMsg(err));
      logger[dead ? 'warn' : 'debug']({ id: lead.id, name: lead.business_name, err: errMsg(err) }, dead ? 'the browser that reads Facebook pages stopped; starting it again' : 'Facebook page not read');
      await visitor?.close().catch(() => undefined);
      visitor = null;
      if (dead) await closePlainBrowser();
      return [];
    }
  };
  let ownersRunning = Boolean(ownersDone);
  const stop = () => (ownersRunning = false);
  ownersDone?.then(stop, stop);
  const tried = new Set<number>(); // a deferred lead stays ENRICHED; try it once per run
  logger.info({ leads: getLeadsByStatus('ENRICHED').length, bestGuess: Boolean(args.bestGuess), alongsideOwnerLookup: Boolean(ownersDone) }, 'email verification started');
  try {
  if (args.recheckNoRoute) {
    // A second look at businesses that had no address. One stays exactly where it is unless its Facebook page shows one.
    const again = noRouteUntouched().filter((l) => l.website_url);
    logger.info({ leads: again.length }, 'looking again at businesses that had no address');
    let back = 0;
    for (const lead of again) {
      const emails = await lookOnFacebook(lead);
      if (emails.length > 0 && requeueNoRoute(lead.id, emails)) back++;
      logger.info({ id: lead.id, name: lead.business_name, found: emails.length > 0 }, 'looked again');
    }
    logger.info({ looked: again.length, found: back }, 'second look finished');
  }
  for (;;) {
    let lead = getLeadsByStatus('ENRICHED').find((l) => !tried.has(l.id));
    if (!lead) {
      if (!ownersRunning) break;
      await sleep(2_000); // wait for the owner lookup to hand over the next lead
      continue;
    }
    tried.add(lead.id);
    // Their website shows no address: many small businesses put it on their Facebook page instead.
    if (published(lead).length === 0 && lead.website_url) {
      const emails = await lookOnFacebook(lead);
      if (emails.length > 0) {
        lead = { ...lead, scraped_emails_json: JSON.stringify(emails) };
        updateLead(lead.id, { scraped_emails_json: lead.scraped_emails_json }, lead.status);
      }
    }
    const candidates = buildCandidates(lead);
    let verdict: Verdict;
    try {
      verdict = await verifyLead(lead, candidates, { bestGuess: Boolean(args.bestGuess) });
      if (verdict.kind === 'verified' && onFacebook.get(lead.id)?.includes(verdict.email) && /onsite/.test(verdict.method)) verdict = { ...verdict, method: 'facebook_page' };
    } catch (err) {
      if (err instanceof VerifyApiError) throw err;
      verdict = { kind: 'deferred', reason: `verify: ${errMsg(err)}` };
    }
    counts[verdict.kind]++;
    const base = { candidate_emails_json: JSON.stringify(candidates) };
    switch (verdict.kind) {
      case 'verified':
        updateLead(lead.id, { ...base, status: 'VERIFIED', failure_reason: null, verified_email: verdict.email, email_verification_method: verdict.method }, lead.status);
        logger.info({ id: lead.id, name: lead.business_name, email: verdict.email, method: verdict.method }, 'email verified');
        break;
      case 'deferred':
        updateLead(lead.id, { ...base, failure_reason: verdict.reason }, lead.status); // stays ENRICHED for the next run
        logger.warn({ id: lead.id, name: lead.business_name, reason: verdict.reason }, 'verification deferred');
        break;
      case 'failed':
        updateLead(lead.id, { ...base, status: 'FAILED', failure_reason: verdict.reason }, lead.status);
        logger.warn({ id: lead.id, name: lead.business_name, reason: verdict.reason }, 'verification failed');
        break;
      case 'skipped': {
        // No way to email them, but a phone number: they go on the call list (no website is often the best pitch there is).
        const call = Boolean(lead.phone) && NO_ROUTE.test(verdict.reason) && !isPhoneBlocked(lead.phone);
        updateLead(lead.id, { ...base, status: call ? 'CALL' : 'SKIPPED', failure_reason: verdict.reason }, lead.status);
        logger.info({ id: lead.id, name: lead.business_name, reason: verdict.reason }, call ? 'no email route; added to the call list' : 'skipped');
        break;
      }
    }
    if (port25 !== 'blocked') await sleep(jitter(500, 1_500)); // spacing between MX conversations
  }
  } finally {
    await visitor?.close().catch(() => undefined);
    await closePlainBrowser();
  }
  logger.info(counts, 'email verification finished');
  return counts;
}
