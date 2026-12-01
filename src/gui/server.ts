// Local GUI: a page on http://127.0.0.1:8790 that shows the leads and runs the CLI stages as child processes.
// Run: npm run gui   (add -- --open to open the browser)
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import OpenAI from 'openai';
import { z } from 'zod';
import { ENV_FILE, SECRET_KEYS, SETTING_KEYS, config, saveSettings, type SettingKey } from '../config';
import { NO_ROUTE_UNTOUCHED_SQL, callStats, closeDb, conversationSummaries, db, fileSession, listSessions, lookUp, restoreSession, sessionLeads, getLead, getLeadsByStatus, getOpenSentLeads, listLeads, messagesFor, type Message } from '../db/client';
import { DEVICE, newerElsewhere, pushLeads, syncLeads } from '../db/sync';
import { NO_FLAW_REASON } from '../modules/audit';
import { DiscoverArgsSchema } from '../modules/discovery';
import { leadFit } from '../modules/fit';
import { composeEmail, composeFollowUp, dailyCap, followUpDue, inSendWindow, sendReply, sendTestEmail, sentToday } from '../modules/outreach';
import { CALLER_NAMES, CallStateSchema, callLines, classify, factSheet, respond } from '../modules/caller';
import { addVoice, listVoices, newEar, notNeeded, persona, removeVoice, speak, spoken, voiceReady, warm } from '../modules/voice';
import { mockupTargets } from '../modules/mockup';
import { greetingName } from '../modules/pitch';
import { llmClient } from '../utils/llm';
import type { LeadRow } from '../types/lead';
import { errMsg, logger } from '../utils/logger';
import { mockupPath, screenshotPath } from '../utils/screens';
import { ActionSchema, Refused, applyAction } from './actions';

const HOST = '127.0.0.1';
const PORT = Number(process.env.LEADGEN_PORT) || 8790; // override only to test beside a running copy
const URL_BASE = `http://${HOST}:${PORT}`;
const ROOT = path.resolve(import.meta.dirname, '../..');
const TSX_CLI = path.join(ROOT, 'node_modules/tsx/dist/cli.mjs');
const PAGE = path.join(import.meta.dirname, 'index.html');
/** The newest change to the app's own code. If it moves after this window started, the window is out of date. */
const codeStamp = () => Math.max(...fs.readdirSync(path.join(ROOT, 'src'), { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => fs.statSync(path.join(f.parentPath, f.name)).mtimeMs));
const STARTED_WITH = codeStamp();
const STALE = 'Lead Engine was updated while it was running and needs to restart. Press "Restart now"; it takes a few seconds.';
const UPDATING = `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="6"><title>Lead Engine</title>
<body style="font:16px system-ui;display:grid;place-items:center;height:100vh;margin:0;color:#334"><p>Lead Engine is updating itself. This page reloads in a few seconds.</p>`;

/**
 * Starts a fresh copy of the app (the code on disk) and closes this one. However the app was started (desktop icon, the
 * AI hub, a terminal), an out-of-date copy would otherwise keep being reopened and could not read an upgraded list.
 * The fresh copy finds this one on the port, asks it to close and takes over (otherCopy).
 */
function restartSelf(): boolean {
  if (job?.running || restarting) return false; // never in the middle of a step
  restarting = true;
  spawn(process.execPath, [...process.execArgv, ...process.argv.slice(1).filter((a) => a !== '--open')], { cwd: ROOT, env: process.env, detached: true, stdio: 'ignore', windowsHide: true }).unref();
  logger.info('Lead Engine was updated; starting the new version');
  return true;
}
let restarting = false;
const MAX_LOG_CHARS = 300_000;
const SYNC_EVERY_MS = 30_000;
const AUTOPILOT_EVERY_MS = 10 * 60_000;
const INBOX_EVERY_MS = 60 * 60_000;
const HEAVY_FIELDS = ['audit_raw_json', 'pitch_body', 'candidate_emails_json', 'scraped_emails_json'] as const;

const search = DiscoverArgsSchema.extend({ limit: z.coerce.number().int().min(1).max(500) });
const RunSchema = z.discriminatedUnion('cmd', [
  search.extend({ cmd: z.literal('discover') }),
  search.extend({ cmd: z.literal('pipeline'), bestGuess: z.boolean().default(false), skipRegistry: z.boolean().default(false) }),
  z.object({ cmd: z.literal('audit'), recheckSkipped: z.boolean().default(false), reaudit: z.boolean().default(false) }),
  z.object({ cmd: z.literal('contacts'), bestGuess: z.boolean().default(false), skipRegistry: z.boolean().default(false), recheckNoRoute: z.boolean().default(false) }),
  z.object({ cmd: z.literal('pitch') }),
  z.object({ cmd: z.literal('outreach'), send: z.literal(true), anyTime: z.boolean().default(false), skipInboxCheck: z.boolean().default(false) }),
  z.object({ cmd: z.literal('inbox') }),
  z.object({ cmd: z.literal('mockups'), redo: z.boolean().default(false) }),
  z.object({ cmd: z.literal('voice-setup') }),
]);
type RunRequest = z.infer<typeof RunSchema>;

const light = (l: LeadRow) => Object.fromEntries(Object.entries(l).filter(([k]) => !(HEAVY_FIELDS as readonly string[]).includes(k)));
/** What the table needs for one lead: its light fields, how good a prospect it is, and what is due. */
type Summary = ReturnType<typeof conversationSummaries>[number];
const row = (l: LeadRow, conv?: Map<string, Summary>) => {
  const c = conv?.get(l.dedupe_key);
  return { ...light(l), ...leadFit(l), contact_name: greetingName(l), follow_up_due: followUpDue(l), unread: c?.unread ?? 0, last_message_at: c?.last_at ?? null };
};

/** One business's conversation, oldest first. Emails sent before conversations were kept are shown from the lead itself. */
function thread(l: LeadRow): Message[] {
  const messages = messagesFor(l.dedupe_key);
  if (l.sent_at && l.pitch_body && !messages.some((m) => m.direction === 'out')) {
    messages.unshift({ message_id: l.smtp_message_id ?? `first-${l.id}`, dedupe_key: l.dedupe_key, direction: 'out', at: l.sent_at, subject: l.pitch_subject, body: composeEmail(l) });
  }
  return messages;
}

/** One turn of a practice call: what the AI caller last said and what the person answered. Nothing is saved or dialed. */
const TurnSchema = z.object({ state: CallStateSchema.nullable().default(null), lastSaid: z.string().max(2000).default(''), heard: z.string().max(600).default(''), voice: z.string().max(30).optional(), name: z.string().max(30).optional(), prepare: z.boolean().default(false) });
/** Where the page gets a caller's line as sound, in the call's voice. Empty without a voice. */
const clips = (say: string, voice: string | null | undefined) => (say && voice && voiceReady() ? [`/api/voice/say?voice=${encodeURIComponent(voice)}&text=${encodeURIComponent(say)}`] : []);
let ear: ReturnType<typeof newEar> | null = null; // the one live conversation this app can listen to at a time
const SessionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('save'), system: z.enum(['email', 'calls']) }),
  z.object({ action: z.literal('clear'), system: z.enum(['email', 'calls']) }),
  z.object({ action: z.literal('restore'), name: z.string().min(1).max(200) }),
]);

const FOUND_BY: Record<string, string> = { smtp_rcpt_250: 'Confirmed by their mail server', api_millionverifier_ok: 'Confirmed by MillionVerifier', mx_plus_onsite_match: 'Listed on their website', onsite_published_mx: 'Listed on their website', facebook_page: 'On their Facebook page, not confirmed', best_guess_unverified: 'A guess, not confirmed', given_on_call: 'Given on a call' };
const STAGE_WORDS: Record<string, string> = { DISCOVERED: 'Found', AUDITED: 'Website checked', ENRICHED: 'Website checked', VERIFIED: 'Email found', PITCHED: 'Email written', SENT: 'Emailed', SKIPPED: 'Skipped', FAILED: 'Problem', CALL: 'Phone calls' };
/** A saved session as a spreadsheet (CSV, which Excel and Google Sheets open): one row per business with everything known about it. */
function sheet(rows: LeadRow[]): string {
  // A cell that starts like a formula is given a leading apostrophe, so a scraped name can never run as one in a spreadsheet.
  const cell = (v: unknown) => { const s = String(v ?? ''); return `"${(/^[=+\-@]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`; };
  const day = (v: string | null) => (v ? new Date(v.includes('T') ? v : `${v.replace(' ', 'T')}Z`).toLocaleString('en-US') : '');
  const cols: [string, (l: LeadRow) => unknown][] = [
    ['Business', (l) => l.business_name], ['Type', (l) => l.niche], ['Address', (l) => l.address], ['City', (l) => l.city], ['State', (l) => l.state], ['Zip', (l) => l.zip],
    ['Phone', (l) => l.phone], ['Website', (l) => l.website_url], ['Google rating', (l) => l.google_rating], ['Google reviews', (l) => l.google_review_count],
    ['Stage', (l) => (l.status === 'PITCHED' && l.approved_at ? 'Approved, not sent' : STAGE_WORDS[l.status])], ['Why skipped or stopped', (l) => l.failure_reason?.replace(/^[a-z]+: /, '')],
    ['Website finding', (l) => l.audit_primary_flaw], ['Owner', (l) => [l.owner_first_name, l.owner_last_name].filter(Boolean).join(' ')], ['Email', (l) => l.verified_email], ['How the email was found', (l) => (l.email_verification_method ? (FOUND_BY[l.email_verification_method] ?? l.email_verification_method) : '')],
    ['Emailed on', (l) => day(l.sent_at)], ['Email subject', (l) => l.pitch_subject], ['Email text', (l) => l.pitch_body], ['Follow-ups sent', (l) => (l.status === 'SENT' ? (l.followups_sent ?? 0) : '')],
    ['What came back', (l) => l.outcome?.replace(/_/g, ' ')], ['Notes', (l) => l.outcome_note], ['Times called', (l) => l.call_attempts || ''], ['Last called', (l) => day(l.last_called_at)], ['Call back at', (l) => day(l.callback_at)],
    ['First seen', (l) => day(l.created_at)], ['Last changed', (l) => day(l.updated_at)], ['Session', (l) => l.session],
  ];
  return `\uFEFF${[cols.map(([h]) => cell(h)).join(','), ...rows.map((l) => cols.map(([, f]) => cell(f(l))).join(','))].join('\r\n')}\r\n`;
}

const ReplySchema = z.object({ text: z.string().trim().min(1).max(5000), subject: z.string().trim().max(200).optional(), attachMockup: z.boolean().default(false) });
/** One lead in full, for the detail panel and the review screen. */
function detail(l: LeadRow) {
  const due = followUpDue(l);
  return {
    ...l,
    ...leadFit(l),
    contact_name: greetingName(l),
    // What follows the body in the email as it will be sent from this device, including the P.S. when the screenshot goes with it.
    signature: composeEmail({ pitch_body: '', dedupe_key: l.dedupe_key, audit_primary_flaw: l.audit_primary_flaw }).trim(),
    has_screenshot: fs.existsSync(screenshotPath(l)),
    has_mockup: fs.existsSync(mockupPath(l)),
    follow_up_due: due,
    follow_up_preview: due ? composeFollowUp(l, due) : null,
  };
}

function toArgv(r: RunRequest): string[] {
  const argv: string[] = [r.cmd];
  if ('niche' in r) {
    argv.push('--niche', r.niche.join(','), '--location', r.location.join(','), '--state', r.state, '--limit', String(r.limit));
    argv.push('--min-reviews', String(r.minReviews), '--min-rating', String(r.minRating));
    if (r.storefront) argv.push('--storefront');
    if (r.cmd === 'discover' && r.calls) argv.push('--calls', r.calls);
  }
  if ('bestGuess' in r && r.bestGuess) argv.push('--best-guess');
  if ('recheckNoRoute' in r && r.recheckNoRoute) argv.push('--recheck-no-route');
  if ('skipRegistry' in r && r.skipRegistry) argv.push('--skip-registry');
  if ('recheckSkipped' in r && r.recheckSkipped) argv.push('--recheck-skipped');
  if ('redo' in r && r.redo) argv.push('--redo');
  if ('reaudit' in r && r.reaudit) argv.push('--reaudit');
  if (r.cmd === 'outreach') {
    argv.push('--send');
    if (r.anyTime) argv.push('--any-time');
    if (r.skipInboxCheck) argv.push('--skip-inbox-check');
  }
  return argv;
}

const count = (sql: string, ...params: unknown[]) => z.number().parse(db.prepare(sql).pluck().get(...params));
const queuedToSend = () => getLeadsByStatus('PITCHED').filter((l) => l.approved_at).length + getOpenSentLeads().filter((l) => followUpDue(l) !== null).length;

/** Why a step was refused, naming the field that is wrong instead of listing every field that might be. */
export function whyNotStarted(err: z.ZodError): string {
  const issue = err.issues[0];
  const field = String(issue?.path[0] ?? '');
  const tooMany = issue?.code === 'too_big';
  const what: Record<string, string> = {
    niche: tooMany ? 'that is more than 40 types of business in one search. Untick a few and run the rest as a second search.' : 'pick at least one type of business.',
    location: tooMany ? 'that is more than 10 towns in one search. Split them into two searches.' : 'fill in a town or a county.',
    state: 'the state has to be its two letters, like IA or KS.',
    limit: 'businesses per search has to be a number from 1 to 500.',
    minReviews: 'the number of Google reviews has to be 0 or more.',
    minRating: 'the rating has to be from 0 to 5.',
  };
  return `That step could not be started: ${what[field] ?? 'something in the form is not filled in the way it expects.'}`;
}

/** How many leads a step has in front of it, so the page can say "12 of 34" instead of showing a log. Null when it cannot be known up front. */
function workload(r: RunRequest): number | null {
  switch (r.cmd) {
    case 'audit':
      if (r.reaudit) return count("SELECT COUNT(*) FROM leads WHERE status IN ('DISCOVERED', 'AUDITED', 'ENRICHED', 'VERIFIED', 'PITCHED')");
      return count("SELECT COUNT(*) FROM leads WHERE status = 'DISCOVERED'") + (r.recheckSkipped ? count("SELECT COUNT(*) FROM leads WHERE status = 'SKIPPED' AND failure_reason = ?", NO_FLAW_REASON) : 0);
    case 'contacts':
      // A second look is counted from its log lines: the businesses it looks at stay where they are unless an address turns up.
      return r.recheckNoRoute ? count(`SELECT COUNT(*) FROM leads WHERE website_url IS NOT NULL AND ${NO_ROUTE_UNTOUCHED_SQL}`) : count("SELECT COUNT(*) FROM leads WHERE status IN ('AUDITED', 'ENRICHED')");
    case 'pitch':
      return count("SELECT COUNT(*) FROM leads WHERE status = 'VERIFIED' AND verified_email IS NOT NULL");
    case 'mockups':
      return mockupTargets(r.redo).length;
    case 'outreach':
      return Math.max(0, Math.min(queuedToSend(), dailyCap(config.MAX_SENDS_PER_DAY) - sentToday()));
    default:
      return null;
  }
}

// One finished lead, as each stage logs it. Counted as the output streams by, so progress survives a truncated log.
const DONE_LINES: Record<string, RegExp> = {
  audit: /\b(audited\b|no standalone website|skipped: chain|lead changed during the check|audit failed)/g,
  pitch: /pitch saved|pitch generation failed/g,
  outreach: /email sent|follow-up sent|send failed|follow-up failed/g,
  contacts: /looked again\b(?! at)/g,
  mockups: /sample picture made|sample picture failed/g,
};
// The one-click job runs four stages; each announces itself in the log.
const PHASES: [RegExp, string][] = [
  [/discovery started/, 'Step 1 of 4: finding businesses on Google Maps'],
  [/audit started/, 'Step 2 of 4: checking their websites'],
  [/enrichment started/, 'Step 3 of 4: finding who to write to'],
  [/pitch generation started/, 'Step 4 of 4: writing the emails'],
];

interface Job {
  cmd: string;
  argv: string[];
  log: string;
  running: boolean;
  exitCode: number | null;
  startedAt: string;
  /** Leads this step set out to handle, and how many are done; null total = not countable (finding businesses). */
  total: number | null;
  done: number;
  /** For the one-click job: which of its stages is running. */
  phase: string | null;
  /** The operator pressed Stop: not a failure. */
  stopped: boolean;
  /** How it ended, in plain words: what was done, why it stopped, or why it did nothing. */
  message: string | null;
}
let job: Job | null = null;
let child: ChildProcess | null = null;

/** What a finished step achieved, read back from the database, so the page can say more than "Done". */
function summary(j: Job): string {
  const since = j.startedAt.slice(0, 19).replace('T', ' '); // SQLite's datetime('now') format, UTC
  const n = (sql: string) => count(sql, since);
  const s = (k: number, one: string, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;
  const found = n('SELECT COUNT(*) FROM leads WHERE created_at >= ?');
  const ready = n("SELECT COUNT(*) FROM leads WHERE status = 'PITCHED' AND approved_at IS NULL AND updated_at >= ?");
  switch (j.cmd) {
    case 'discover':
{
      const toCall = n("SELECT COUNT(*) FROM leads WHERE status = 'CALL' AND created_at >= ?");
      if (j.argv.includes('--calls')) return found ? `Found ${s(found, 'new business', 'new businesses')}: ${toCall} added to the call list.` : 'No new businesses were found. Try other types or towns.';
      return found ? `Found ${s(found, 'new business', 'new businesses')}. Next: check their websites.` : 'No new businesses were found. Try other types or towns.';
    }
    case 'pipeline':
      return `Found ${s(found, 'new business', 'new businesses')}. ${s(ready, 'email is', 'emails are')} ready for your review.`;
    case 'audit': {
      const skipped = n("SELECT COUNT(*) FROM leads WHERE status = 'SKIPPED' AND updated_at >= ?");
      return `Checked ${s(j.done, 'website')}. ${s(skipped, 'has', 'have')} nothing worth an email and ${skipped === 1 ? 'was' : 'were'} skipped.`;
    }
    case 'contacts': {
      const toCalls = n("SELECT COUNT(*) FROM leads WHERE status = 'CALL' AND updated_at >= ?");
      if (j.argv.includes('--recheck-no-route')) {
        const found = n("SELECT COUNT(*) FROM leads WHERE status = 'VERIFIED' AND updated_at >= ?");
        return `Looked again at ${s(j.done, 'business', 'businesses')}. ${found ? `Found an email address for ${found}: ${found === 1 ? 'it is' : 'they are'} now under Email found on the Email outreach page. The rest stay where they were.` : 'No new email addresses; nothing moved.'}`;
      }
      return `Found an email address for ${s(n("SELECT COUNT(*) FROM leads WHERE status = 'VERIFIED' AND updated_at >= ?"), 'business', 'businesses')}.${toCalls ? ` ${s(toCalls, 'has', 'have')} no email address and went to Phone calls.` : ''}`;
    }
    case 'mockups':
      return `Made ${s(j.done, 'sample picture')}.`;
    case 'voice-setup':
      return 'The voice is on this computer now. Open a practice call and press Talk.';
    case 'pitch':
      return `Wrote ${s(ready, 'email')}. ${ready === 1 ? 'It is' : 'They are'} waiting for your review.`;
    case 'outreach':
      return `Sent ${s(j.done, 'email')}.`;
    case 'inbox': {
      const got = (k: string) => Number(new RegExp(`${k}: (\\d+)`).exec(j.log)?.[1] ?? 0);
      return `Inbox checked: ${s(got('replies'), 'reply', 'replies')}, ${s(got('bounces'), 'bounce')}, ${s(got('optOuts'), 'unsubscribe')}.`;
    }
    default:
      return 'Done.';
  }
}

/**
 * Stops a step and everything it started. On Windows a plain kill ends only tsx's launcher and the stage underneath keeps
 * running (and sending), so the whole process tree goes. A send cut off mid-email is parked by its in-progress marker.
 */
function killTree(c: ChildProcess): void {
  if (process.platform === 'win32' && c.pid) spawn('taskkill', ['/pid', String(c.pid), '/T', '/F'], { windowsHide: true }).on('error', () => c.kill());
  else c.kill();
}

function startJob(r: RunRequest): Job {
  const argv = toArgv(r);
  const current: Job = { cmd: r.cmd, argv, log: `> leadgen ${argv.join(' ')}\n`, running: true, exitCode: null, startedAt: new Date().toISOString(), total: workload(r), done: 0, phase: null, stopped: false, message: null };
  job = current;
  // No shell: arguments go to the CLI as-is, so form input can't inject commands.
  const { FORCE_COLOR: _, ...env } = process.env; // plain log text; FORCE_COLOR would override NO_COLOR and warn
  child = spawn(process.execPath, [TSX_CLI, 'src/index.ts', ...argv], { cwd: ROOT, env: { ...env, NO_COLOR: '1' }, windowsHide: true });
  let waitingFrom: number | null = null;
  let beforeWait: string | null = null;
  const append = (chunk: Buffer) => {
    const text = chunk.toString('utf8').replace(/\x1b\[[0-9;]*m/g, '');
    current.done += text.match(DONE_LINES[r.cmd] ?? /$^/g)?.length ?? 0;
    if (r.cmd === 'pipeline') for (const [re, name] of PHASES) if (re.test(text)) current.phase = name;
    // The Kansas registry check opens a browser window and waits for a person; say so where they are looking, not only in the log.
    if (/ACTION NEEDED/.test(text)) { waitingFrom = current.done; beforeWait = current.phase; current.phase = 'Waiting for you: solve the check in the browser window that opened, then click Confirm'; }
    else if (waitingFrom !== null && (current.done > waitingFrom || /puzzle cleared/.test(text))) { current.phase = beforeWait; waitingFrom = null; }
    current.log = (current.log + text).slice(-MAX_LOG_CHARS);
  };
  child.stdout?.on('data', append);
  child.stderr?.on('data', append);
  child.on('error', (err) => append(Buffer.from(`\ncould not start: ${errMsg(err)}\n`)));
  child.on('close', (code) => {
    current.running = false;
    current.exitCode = current.stopped ? 0 : (code ?? 1);
    // The reason a run failed is the last err: "..." the CLI logged; a run that did nothing explains itself in its last warning.
    const errors = [...current.log.matchAll(/^\s+err: "((?:[^"\\]|\\.)*)"/gm)];
    const warnings = [...current.log.matchAll(/WARN[^:\n]*: (.+)$/gm)];
    if (current.stopped) current.message = `Stopped, as you asked. ${current.done ? `${current.done} done; ` : ''}the rest are waiting and it picks up where it left off next time.`;
    else if (current.exitCode !== 0) current.message = (errors.at(-1)?.[1] ?? 'It stopped unexpectedly. Open the details for the full log.').replace(/\\n/g, ' ').replace(/\\"/g, '"');
    else if (current.done === 0 && warnings.length > 0 && r.cmd !== 'discover' && r.cmd !== 'pipeline') current.message = warnings.at(-1)![1]!;
    else current.message = summary(current);
    current.log += `\n[finished, exit code ${code ?? 1}]\n`;
    child = null;
    setupCache = null;
    void sync();
  });
  return current;
}

/** The job as the page sees it; for owner/email lookup, progress is how many leads have left the waiting stages. */
function jobView(j: Job | null) {
  if (!j || j.cmd !== 'contacts' || j.total === null || j.argv.includes('--recheck-no-route')) return j;
  return { ...j, done: Math.max(0, j.total - count("SELECT COUNT(*) FROM leads WHERE status IN ('AUDITED', 'ENRICHED')")) };
}

interface SetupIssue {
  level: 'block' | 'warn';
  /** What it stops: writing (the AI) or sending (mail). */
  stops: 'ai' | 'send' | 'update' | null;
  text: string;
  fix: 'settings' | null;
}
let setupCache: { at: number; issues: SetupIssue[] } | null = null;
const FREE_MAIL = /@(gmail|yahoo|ymail|hotmail|outlook|live|msn|aol|icloud)\./i;

/** Everything that would make a step fail or an email land badly, found before the operator does any work. Cached for a minute. */
async function setupIssues(fresh = false): Promise<SetupIssue[]> {
  if (!fresh && setupCache && Date.now() - setupCache.at < 60_000) return setupCache.issues;
  const issues: SetupIssue[] = [];
  try {
    const models = await new OpenAI({ baseURL: config.LLM_BASE_URL, apiKey: config.LLM_API_KEY, timeout: 4_000, maxRetries: 0 }).models.list();
    if (!models.data.some((m) => m.id === config.LLM_MODEL)) {
      issues.push({ level: 'block', stops: 'ai', fix: 'settings', text: `The AI model "${config.LLM_MODEL}" is not installed on this computer. Choose an installed model in Settings, or ask whoever set this up to install it.` });
    }
  } catch {
    issues.push({ level: 'block', stops: 'ai', fix: null, text: 'The AI is not running on this computer. Open the Ollama app from the Start menu, wait a few seconds, then press "Check again". Until then websites cannot be checked and emails cannot be written.' });
  }
  const missingMail = (['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'FROM_EMAIL'] as const).filter((k) => !config[k]);
  if (missingMail.length > 0) issues.push({ level: 'block', stops: 'send', fix: 'settings', text: 'Your outgoing mail account is not set up yet, so nothing can be sent. You can still find businesses and review emails.' });
  if (!config.POSTAL_ADDRESS) issues.push({ level: 'block', stops: 'send', fix: 'settings', text: 'Your postal address is missing. US law (CAN-SPAM) requires it in every marketing email, so sending is blocked until it is added.' });
  if (!config.COMPANY_WEBSITE && !config.COMPANY_PHONE) issues.push({ level: 'warn', stops: null, fix: 'settings', text: 'Your signature has no website or phone number. An owner is far more likely to answer someone they can look up.' });
  if (config.AUTO_SEND === DEVICE && !config.IMAP_HOST) issues.push({ level: 'warn', stops: null, fix: 'settings', text: 'Automatic sending is on but waits until reply detection is set up, so an unsubscribe or a bounce is always seen before the next email.' });
  if (!config.IMAP_HOST) issues.push({ level: 'warn', stops: null, fix: 'settings', text: 'Replies are not being detected. Add your incoming mail server so replies, bounces and unsubscribes are recorded and follow-ups stop on their own.' });
  if (config.FROM_EMAIL) {
    const domain = config.FROM_EMAIL.slice(config.FROM_EMAIL.indexOf('@') + 1);
    if (FREE_MAIL.test(config.FROM_EMAIL)) {
      issues.push({ level: 'warn', stops: null, fix: 'settings', text: `You are sending from a free address (${domain}). Owners and spam filters trust an address at your own company domain far more.` });
    } else {
      const txt = async (name: string) => (await dns.resolveTxt(name).catch(() => [])).map((r) => r.join(''));
      const [spf, dmarc] = await Promise.all([txt(domain), txt(`_dmarc.${domain}`)]);
      if (!spf.some((r) => r.startsWith('v=spf1'))) issues.push({ level: 'block', stops: 'send', fix: null, text: `${domain} has no SPF record, so Gmail and Outlook are likely to put your emails in spam. Ask whoever manages the domain to add SPF and DKIM for your mail provider.` });
      if (!dmarc.some((r) => r.startsWith('v=DMARC1'))) issues.push({ level: 'warn', stops: null, fix: null, text: `${domain} has no DMARC record. Gmail and Yahoo expect one from anyone sending in volume; ask whoever manages the domain to add it.` });
    }
  }
  setupCache = { at: Date.now(), issues };
  return issues;
}

/** Settings for the Settings screen. Secrets are never sent to the page: only whether one is saved. */
function settingsView() {
  const values = Object.fromEntries(SETTING_KEYS.map((k) => [k, SECRET_KEYS.includes(k) ? '' : String(config[k] ?? '')]));
  return { values, saved: Object.fromEntries(SECRET_KEYS.map((k) => [k, Boolean(config[k])])), file: ENV_FILE, device: DEVICE, sendWindowOpen: inSendWindow(), cap: Number.isFinite(dailyCap(config.MAX_SENDS_PER_DAY)) ? dailyCap(config.MAX_SENDS_PER_DAY) : null, sentToday: sentToday() };
}

const SettingsSchema = z.partialRecord(z.enum(SETTING_KEYS), z.string().max(500));

const REPLIED = ['replied', 'meeting', 'won'];
/** What sent emails led to, grouped three ways, so it is visible which kinds of business and which findings get answers. */
function results() {
  const sent = getLeadsByStatus('SENT');
  const finding = (l: LeadRow) => {
    try {
      const review = (JSON.parse(l.audit_raw_json ?? '{}') as { review?: { missing?: { feature: string; flaw: string }[] } }).review;
      const feature = review?.missing?.find((m) => m.flaw === l.audit_primary_flaw)?.feature;
      if (feature) return `No ${feature}`;
    } catch {
      // an old row: fall through to the wording below
    }
    const f = l.audit_primary_flaw ?? '';
    if (/wider than the screen|not set up for phones/.test(f)) return 'Does not fit a phone screen';
    if (/error page/.test(f) && /link/.test(f)) return 'A broken link';
    if (/failed to load|does not resolve|refuses connections|certificate|error page/.test(f)) return 'Site down or showing an error';
    if (/no https/.test(f)) return 'No secure connection (https)';
    if (/no standalone website/.test(f)) return 'No website of their own';
    return 'Something else';
  };
  const group = (key: (l: LeadRow) => string) => {
    const groups = new Map<string, LeadRow[]>();
    for (const l of sent) groups.set(key(l), [...(groups.get(key(l)) ?? []), l]);
    return [...groups].map(([name, ls]) => ({
      name,
      sent: ls.length,
      replied: ls.filter((l) => REPLIED.includes(l.outcome ?? '')).length,
      meetings: ls.filter((l) => l.outcome === 'meeting' || l.outcome === 'won').length,
      won: ls.filter((l) => l.outcome === 'won').length,
      bounced: ls.filter((l) => l.outcome === 'bounced').length,
      optedOut: ls.filter((l) => l.outcome === 'opted_out').length,
    })).sort((a, b) => b.sent - a.sent);
  };
  return { total: group(() => 'All sent emails')[0] ?? null, byNiche: group((l) => l.niche), byFinding: group(finding), byCity: group((l) => `${l.city}, ${l.state}`) };
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

/** Raw audio from the page: 16-bit samples. */
async function readSamples(req: http.IncomingMessage, maxBytes: number): Promise<Int16Array> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) throw new Error('request too large');
    chunks.push(chunk as Buffer);
  }
  const all = Buffer.concat(chunks);
  return new Int16Array(all.buffer, all.byteOffset, Math.floor(all.length / 2)).slice();
}

async function readJson(req: http.IncomingMessage): Promise<unknown> {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 20_000) throw new Error('request too large');
  }
  return raw ? JSON.parse(raw) : {};
}

const server = http.createServer(async (req, res) => {
  // Only this page may drive the CLI: refuse other Host names (DNS rebinding) and cross-site POSTs.
  const host = req.headers.host ?? '';
  if (host !== `${HOST}:${PORT}` && host !== `localhost:${PORT}`) return send(res, 403, { error: 'forbidden host' });
  if (req.method === 'POST') {
    const origin = req.headers.origin;
    // Audio comes as raw bytes; like JSON, a browser will not let another site send that type here without asking first.
    if (!/^application\/(json|octet-stream)/.test(req.headers['content-type'] ?? '') || (origin && origin !== `http://${host}`)) {
      return send(res, 403, { error: 'forbidden' });
    }
  }
  const url = new URL(req.url ?? '/', URL_BASE);
  const get = req.method === 'GET';
  const post = req.method === 'POST';
  try {
    if (get && ['/', '/calls', '/chats'].includes(url.pathname)) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      // Opened or refreshed while out of date and idle: update first, so the page never loads against old code.
      if ((codeStamp() !== STARTED_WITH || restarting) && (restarting || restartSelf())) return res.end(UPDATING);
      return res.end(fs.readFileSync(PAGE));
    }
    if (get && url.pathname === '/api/leads') {
      const conv = new Map(conversationSummaries().map((c) => [c.dedupe_key, c]));
      return send(res, 200, listLeads().map((l) => row(l, conv)));
    }
    if (get && url.pathname === '/api/conversations') {
      const all = listLeads(true); // a conversation outlives the page it started on
      const byKey = new Map(all.map((l) => [l.dedupe_key, l]));
      const summaries = conversationSummaries();
      const has = new Set(summaries.map((c) => c.dedupe_key));
      // Businesses emailed before conversations were kept still belong here, with their first email.
      const older = all.filter((l) => l.status === 'SENT' && l.sent_at && !has.has(l.dedupe_key))
        .map((l) => ({ dedupe_key: l.dedupe_key, last_at: l.sent_at!, last_in_at: null, last_body: l.pitch_body ?? '', last_direction: 'out', unread: 0, emails: 1 }));
      const view = [...summaries, ...older].sort((a, b) => (a.last_at < b.last_at ? 1 : -1)).flatMap((c) => {
        const l = byKey.get(c.dedupe_key);
        // A conversation is an exchange of emails, or a call that ended in a yes. A lone "no answer" note is not one.
        if (l && c.emails === 0 && !['replied', 'meeting', 'won'].includes(l.outcome ?? '')) return [];
        return l ? [{ ...c, id: l.id, business_name: l.business_name, niche: l.niche, city: l.city, status: l.status, outcome: l.outcome, email: l.verified_email, phone: l.phone }] : [];
      });
      return send(res, 200, view);
    }
    const leadMatch = /^\/api\/leads\/(\d+)(?:\/(screenshot|mockup|action|messages|reply|practice))?$/.exec(url.pathname);
    if (leadMatch) {
      const lead = getLead(Number(leadMatch[1]));
      if (!lead) return send(res, 404, { error: 'That business is no longer in the list.' });
      if (get && !leadMatch[2]) return send(res, 200, detail(lead));
      if (get && leadMatch[2] === 'mockup') {
        const file = mockupPath(lead);
        if (!fs.existsSync(file)) return send(res, 404, { error: 'no sample picture yet' });
        res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-store', ...(url.searchParams.has('save') && { 'content-disposition': `attachment; filename="sample-website-${lead.id}.jpg"` }) });
        return res.end(fs.readFileSync(file));
      }
      if (get && leadMatch[2] === 'messages') return send(res, 200, thread(lead));
      if (post && leadMatch[2] === 'practice') {
        const callee = { ...lead, mockup: fs.existsSync(mockupPath(lead)) }; // the caller only offers a picture that exists
        const t = TurnSchema.safeParse(await readJson(req));
        if (!t.success) return send(res, 400, { error: 'That practice call could not be continued. Start it over.' });
        if (!t.data.state && t.data.prepare) {
          // The call card was opened: pick the caller now and start making its lines, so the call can open after one ring.
          const who = persona(t.data.voice || undefined, t.data.name || undefined);
          if (who.voice && voiceReady()) void warm(who.voice, callLines(callee, who.name));
          return send(res, 200, { voice: who.voice, name: who.name });
        }
        if (!t.data.state) {
          // A new call: the voice and the first name are the ones asked for, else the ones in settings, else picked at random.
          const who = persona(t.data.voice || undefined, t.data.name || undefined);
          const first = respond(callee, null, null, who.name);
          const lines = who.voice && voiceReady() ? callLines(callee, who.name) : [];
          // How many lines still have to be spoken in this voice: all of them the first time it is used, a handful after that.
          const preparing = lines.filter((l) => !spoken(who.voice!, l)).length;
          if (preparing) void warm(who.voice!, lines);
          return send(res, 200, { ...first, voice: who.voice, clips: clips(first.say, who.voice), preparing, facts: factSheet(callee) });
        }
        const heard = await classify(llmClient(), t.data.lastSaid, t.data.heard, t.data.state.step);
        const next = respond(callee, t.data.state, heard);
        return send(res, 200, { ...next, understood: heard.intent, clips: clips(next.say, t.data.voice) });
      }
      if (post && leadMatch[2] === 'reply') {
        const parsed = ReplySchema.safeParse(await readJson(req));
        if (!parsed.success) return send(res, 400, { error: 'Write a message first (up to 5,000 characters).' });
        try {
          await sendReply(lead.id, parsed.data.text, parsed.data.subject, parsed.data.attachMockup);
        } catch (err) {
          return send(res, 409, { error: errMsg(err) });
        } finally {
          dirty = true;
          void sync();
        }
        return send(res, 200, thread(getLead(lead.id)!));
      }
      if (get && leadMatch[2] === 'screenshot') {
        const file = screenshotPath(lead);
        if (!fs.existsSync(file)) return send(res, 404, { error: 'no screenshot' });
        res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-store' });
        return res.end(fs.readFileSync(file));
      }
      if (post && leadMatch[2] === 'action') {
        const parsed = ActionSchema.safeParse(await readJson(req));
        if (!parsed.success) return send(res, 400, { error: 'That did not go through: the subject and the email cannot be empty, and the email can be at most 5,000 characters.' });
        try {
          await applyAction(lead, parsed.data);
        } catch (err) {
          if (err instanceof Refused) return send(res, 409, { error: err.message });
          throw err;
        } finally {
          dirty = true; // changed in this process, which data_version does not report
          void sync();
        }
        return send(res, 200, detail(getLead(lead.id)!));
      }
    }
    if (get && url.pathname === '/api/version') return send(res, 200, { stamp: STARTED_WITH, stale: codeStamp() !== STARTED_WITH, busy: Boolean(job?.running) });
    if (post && url.pathname === '/api/restart') {
      if (!restartSelf() && !restarting) return send(res, 409, { error: 'A step is running. Let it finish, or stop it, then restart.' });
      return send(res, 200, { ok: true });
    }
    if (post && url.pathname === '/api/shutdown') {
      // A newer copy is starting and takes over. Never in the middle of a step (a send must not be cut off).
      if (job?.running) return send(res, 409, { error: 'A step is running.' });
      send(res, 200, { ok: true });
      return void setTimeout(() => void shutdown(), 100);
    }
    if (get && url.pathname === '/api/sessions') {
      const q = url.searchParams.get('q')?.trim();
      return send(res, 200, { sessions: listSessions(), found: q ? lookUp(q).map((l) => ({ ...row(l), session: l.session })) : [] });
    }
    if (get && url.pathname === '/api/sessions/sheet') {
      const name = url.searchParams.get('name') ?? '';
      const rows = sessionLeads(name);
      if (rows.length === 0) return send(res, 404, { error: 'That session is no longer on file.' });
      res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="${name.replace(/[^\w .,()-]+/g, ' ').trim() || 'session'}.csv"`, 'cache-control': 'no-store' });
      return res.end(sheet(rows));
    }
    if (get && url.pathname === '/api/voice') {
      return send(res, 200, { ready: voiceReady(), voices: listVoices(), voice: config.CALLER_VOICE ?? '', name: config.CALLER_NAME ?? '', names: CALLER_NAMES });
    }
    if (get && url.pathname === '/api/voice/say') {
      const voice = url.searchParams.get('voice') ?? '';
      const text = (url.searchParams.get('text') ?? '').trim().slice(0, 1000);
      // Only this page may make the computer speak: another site could otherwise keep the processor busy with an <audio> tag.
      if (!['same-origin', 'none', undefined].includes(req.headers['sec-fetch-site'] as string | undefined)) return send(res, 403, { error: 'forbidden' });
      if (!text || !voiceReady() || !listVoices().some((v) => v.id === voice)) return send(res, 404, { error: 'That voice is not on this computer.' });
      let done = false;
      res.on('close', () => done || notNeeded(voice, text)); // the page moved on before the line was ready
      const wav = await speak(voice, text);
      done = true;
      if (res.destroyed) return;
      res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': wav.length, 'cache-control': 'no-store' });
      return res.end(wav);
    }
    if (post && url.pathname === '/api/voice/add') {
      try {
        const id = addVoice(url.searchParams.get('name') ?? '', await readSamples(req, 8_000_000), Number(url.searchParams.get('rate')), url.searchParams.get('consent') === 'yes');
        return send(res, 200, { id });
      } catch (err) {
        return send(res, 400, { error: errMsg(err) });
      }
    }
    if (post && url.pathname === '/api/voice/remove') {
      const parsed = z.object({ voice: z.string().max(30) }).safeParse(await readJson(req));
      if (!parsed.success) return send(res, 400, { error: 'That did not go through. Reload the page and try again.' });
      removeVoice(parsed.data.voice);
      return send(res, 200, { ok: true });
    }
    if (post && url.pathname === '/api/voice/listen') {
      // The microphone's side of a live practice call, a tenth of a second at a time (16 kHz). Nothing is kept.
      if (!voiceReady()) return send(res, 409, { error: 'The voice is not on this computer yet.' });
      if (!ear || url.searchParams.has('start')) ear = newEar();
      return send(res, 200, await ear.feed(await readSamples(req, 400_000), url.searchParams.has('patient')));
    }
    if (post && url.pathname === '/api/sessions') {
      const parsed = SessionSchema.safeParse(await readJson(req));
      if (!parsed.success) return send(res, 400, { error: 'That did not go through. Reload the page and try again.' });
      if (job?.running) return send(res, 409, { error: 'A step is running. Wait for it to finish, or stop it, then try again.' });
      const a = parsed.data;
      const done = a.action === 'restore' ? { name: a.name, businesses: restoreSession(a.name) } : (() => {
        const stamp = new Date().toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
        const name = `${a.action === 'save' ? '' : 'Cleared '}${a.system === 'calls' ? 'Calls' : 'Emails'} ${stamp}`;
        return { name, businesses: fileSession(name, a.system) };
      })();
      dirty = true;
      void sync();
      return send(res, 200, done);
    }
    if (get && url.pathname === '/api/job') return send(res, 200, jobView(job));
    if (get && url.pathname === '/api/setup') {
      const update: SetupIssue[] = codeStamp() !== STARTED_WITH ? [{ level: 'block', stops: 'update', fix: null, text: STALE }]
        : newerElsewhere() ? [{ level: 'block', stops: 'update', fix: null, text: 'Another of your computers is running a newer Lead Engine. Close this one and open it again from the desktop icon to update it; until then their changes are not coming in.' }] : [];
      return send(res, 200, { issues: [...update, ...(await setupIssues(url.searchParams.has('fresh')))], ...settingsView() });
    }
    if (get && url.pathname === '/api/results') return send(res, 200, { ...results(), calls: callStats() });
    if (post && url.pathname === '/api/settings') {
      const { clear, ...values } = z.object({ clear: z.array(z.enum(SETTING_KEYS)).default([]) }).passthrough().parse(await readJson(req));
      const parsed = SettingsSchema.safeParse(values);
      if (!parsed.success) return send(res, 400, { error: 'Those settings could not be read. Reload the page and try again.' });
      // An empty secret means "keep what is saved": the page never receives secrets, so it cannot send them back.
      // A saved one is only removed when the page asks for it by name ("Remove" beside the key).
      const updates = Object.fromEntries(Object.entries(parsed.data).filter(([k, v]) => !(SECRET_KEYS.includes(k as SettingKey) && v === ''))) as Partial<Record<SettingKey, string>>;
      for (const key of clear) if (SECRET_KEYS.includes(key)) updates[key] = '';
      try {
        saveSettings(updates);
      } catch (err) {
        return send(res, 400, { error: errMsg(err) });
      }
      setupCache = null;
      dirty = true; // the synced settings file changed
      void sync();
      return send(res, 200, { issues: await setupIssues(), ...settingsView() });
    }
    if (post && url.pathname === '/api/test-email') {
      try {
        return send(res, 200, { to: await sendTestEmail() });
      } catch (err) {
        return send(res, 400, { error: errMsg(err) });
      }
    }
    if (post && url.pathname === '/api/run') {
      if (codeStamp() !== STARTED_WITH) return send(res, 409, { error: STALE });
      if (job?.running) return send(res, 409, { error: 'Another step is still running. Wait for it to finish, or stop it first.' });
      const parsed = RunSchema.safeParse(await readJson(req));
      if (!parsed.success) return send(res, 400, { error: whyNotStarted(parsed.error) });
      return send(res, 200, startJob(parsed.data));
    }
    if (post && url.pathname === '/api/stop') {
      if (job?.running) job.stopped = true;
      if (child) killTree(child); // stages save per lead, so the next run resumes where this one stopped
      return send(res, 200, { stopped: Boolean(child) });
    }
    send(res, 404, { error: 'not found' });
  } catch (err) {
    logger.error({ err: errMsg(err), path: url.pathname }, 'request failed');
    send(res, 500, { error: errMsg(err) });
  }
});

const openBrowser = () => {
  if (process.argv.includes('--open')) spawn('explorer.exe', [URL_BASE], { detached: true, stdio: 'ignore' }).unref();
};

/**
 * Another copy already holds the port. If it is this same version, it is simply shown. If it is out of date (a window
 * left running across an update, which can no longer read the list), it is asked to close, or closed, and this one
 * takes its place. Never while it is in the middle of a step.
 */
async function otherCopy(): Promise<'same' | 'busy' | 'replaced' | 'unknown'> {
  const ask = async (p: string, post = false) => {
    try {
      const r = await fetch(`${URL_BASE}${p}`, { signal: AbortSignal.timeout(4000), ...(post && { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }) });
      return { ok: r.ok, body: (await r.json().catch(() => null)) as Record<string, unknown> | null };
    } catch {
      return { ok: false, body: null };
    }
  };
  const version = await ask('/api/version');
  if (version.ok && version.body?.stamp === STARTED_WITH && !version.body.stale) return 'same';
  const setup = await ask('/api/setup');
  if (!setup.ok || !Array.isArray(setup.body?.issues)) return 'unknown'; // something else is using the port
  if ((await ask('/api/job')).body?.running) return 'busy';
  if (!(await ask('/api/shutdown', true)).ok && process.platform === 'win32') {
    // A copy from before it could be asked to close: end the process that holds the port.
    const pid = spawnSync('powershell', ['-NoProfile', '-Command', `(Get-NetTCPConnection -LocalPort ${PORT} -State Listen).OwningProcess`], { encoding: 'utf8', windowsHide: true }).stdout.trim().split(/\s+/)[0];
    if (pid && /^\d+$/.test(pid)) spawnSync('taskkill', ['/pid', pid, '/T', '/F'], { windowsHide: true });
  }
  for (let i = 0; i < 20; i++) {
    if (!(await ask('/api/version')).ok && !(await ask('/api/setup')).ok) return 'replaced';
    await new Promise((r) => setTimeout(r, 500));
  }
  return 'unknown';
}

let tookOver = false;
server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code !== 'EADDRINUSE') throw err;
  void (async () => {
    const other = tookOver ? 'unknown' : await otherCopy();
    if (other === 'replaced') {
      tookOver = true;
      logger.info('an out-of-date copy of Lead Engine was still running; it was closed and this one takes over');
      return void server.listen(PORT, HOST);
    }
    if (other === 'busy') logger.warn('an older copy of Lead Engine is in the middle of a step. Let it finish (or press Stop in it), then open Lead Engine again');
    else if (other === 'unknown') logger.error(`something else is using ${URL_BASE}, so Lead Engine cannot start. Restart the computer if this keeps happening`);
    else logger.info(`Lead Engine is already running at ${URL_BASE}`);
    if (other !== 'unknown') openBrowser();
    process.exit(other === 'unknown' ? 1 : 0);
  })();
});

server.once('listening', () => {
  logger.info(`Lead Engine GUI: ${URL_BASE}  (close this window to stop it)`);
  openBrowser();
  void sync();
  setInterval(sync, SYNC_EVERY_MS);
  setInterval(() => void autopilot().catch((err) => logger.warn({ err: errMsg(err) }, 'automatic sending skipped a round')), AUTOPILOT_EVERY_MS);
});
server.listen(PORT, HOST);

// Same leads on every device: merge other devices' changes in, share this one's (see db/sync.ts).
let syncing = false;
let dirty = false;
async function sync(): Promise<void> {
  if (syncing) return; // a skipped push stays dirty and goes out on the next tick
  syncing = true;
  const push = dirty;
  dirty = false;
  try {
    if (push) dirty = !(await pushLeads()); // a failed upload stays dirty and is retried
    else await syncLeads();
  } finally {
    syncing = false;
  }
}

// Optional (AUTO_SEND): while the app is open, read the inbox hourly and, once each weekday in sending hours, send what the
// operator approved and the follow-ups that are due. Nothing unapproved ever goes out, and every guard in outreach still applies.
let lastInboxCheck = 0;
let lastAutoSendDay = '';
async function autopilot(): Promise<void> {
  if (config.AUTO_SEND !== DEVICE || job?.running) return;
  if (config.IMAP_HOST && Date.now() - lastInboxCheck > INBOX_EVERY_MS && getOpenSentLeads().length > 0) {
    lastInboxCheck = Date.now();
    startJob({ cmd: 'inbox' });
    return;
  }
  const today = new Date().toDateString();
  // Without reply detection nobody would see an unsubscribe or a bounce before the next send: no automatic sending.
  if (!config.IMAP_HOST || lastAutoSendDay === today || !inSendWindow() || queuedToSend() === 0) return;
  if ((await setupIssues()).some((i) => i.stops === 'send')) return;
  lastAutoSendDay = today;
  startJob({ cmd: 'outreach', send: true, anyTime: false, skipInboxCheck: false });
}

const shutdown = async () => {
  if (child) killTree(child);
  await pushLeads();
  closeDb();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGHUP', shutdown); // Windows: the console window was closed
