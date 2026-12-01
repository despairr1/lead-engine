import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { config } from '../config';
import { logger } from '../utils/logger';
import { LeadRowSchema, NewLeadSchema, type LeadPatch, type LeadRow, type LeadStatus, type NewLead } from '../types/lead';

function openDatabase(): Database.Database {
  const file = path.resolve(config.DB_PATH);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const conn = new Database(file);
  conn.pragma('journal_mode = WAL');
  conn.pragma('busy_timeout = 5000');
  // Migrations: schema.sql is idempotent (IF NOT EXISTS), so it runs on every start.
  conn.exec(fs.readFileSync(path.join(import.meta.dirname, 'schema.sql'), 'utf8'));
  // Columns added after the first release; CREATE TABLE IF NOT EXISTS does not add them to an existing table.
  const cols = conn.prepare("SELECT name FROM pragma_table_info('leads')").pluck().all();
  const added = { approved_at: 'TEXT', outcome: 'TEXT', outcome_note: 'TEXT', outcome_at: 'TEXT', followups_sent: 'INTEGER DEFAULT 0', last_followup_at: 'TEXT', last_read_at: 'TEXT', call_attempts: 'INTEGER DEFAULT 0', last_called_at: 'TEXT', callback_at: 'TEXT', session: 'TEXT' };
  for (const [name, type] of Object.entries(added)) if (!cols.includes(name)) conn.exec(`ALTER TABLE leads ADD COLUMN ${name} ${type}`);
  // The status CHECK cannot be altered in place: a database from before the call list is rebuilt once with 'CALL' allowed.
  const leadsSql = String(conn.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'leads'").pluck().get());
  if (!leadsSql.includes("'CALL'")) {
    const all = conn.prepare("SELECT name FROM pragma_table_info('leads')").pluck().all().join(', ');
    conn.transaction(() => {
      conn.exec(leadsSql.replace(/^CREATE TABLE\s+(?:IF NOT EXISTS\s+)?"?leads"?/i, 'CREATE TABLE leads_new').replace("'FAILED')", "'FAILED', 'CALL')"));
      conn.exec(`INSERT INTO leads_new (${all}) SELECT ${all} FROM leads; DROP TABLE leads; ALTER TABLE leads_new RENAME TO leads;`);
    })();
    conn.exec(fs.readFileSync(path.join(import.meta.dirname, 'schema.sql'), 'utf8')); // the indexes went with the old table
    logger.info('database updated for the call list');
  }
  // A business with a phone but no way to email it is called, not skipped (businesses with no website are often the best prospects).
  conn.prepare(`UPDATE leads SET status = 'CALL', updated_at = datetime('now') WHERE status = 'SKIPPED' AND phone IS NOT NULL AND (${NO_ROUTE_SQL}) AND ${NOT_BLOCKED_SQL}`).run();
  logger.debug({ file }, 'database ready');
  return conn;
}

/** Verify's reasons for having no email route: a business with a phone goes to the call list instead. */
export const NO_ROUTE = /no website domain or on-site email|has no MX records|rejected every candidate/;
/** The lead's number is not on the do-not-call list (the list keeps the last ten digits as tel:<digits>). */
const DIGITS_SQL = "substr(replace(replace(replace(replace(replace(replace(phone, '(', ''), ')', ''), '-', ''), ' ', ''), '.', ''), '+', ''), -10)";
const NOT_BLOCKED_SQL = `NOT EXISTS (SELECT 1 FROM suppressions WHERE value = 'tel:' || ${DIGITS_SQL})`;
const NO_ROUTE_SQL = ["failure_reason LIKE 'verify: no website domain%'", "failure_reason LIKE 'verify: domain has no MX%'", "failure_reason LIKE 'verify: mail server rejected every%'"].join(' OR ');

/** Bumped whenever the database gains something an older version cannot hold (2: the CALL status and messages). */
export const SCHEMA_VERSION = 3; // 3: saved sessions (an older version would show and email businesses filed away)
export class NewerSnapshot extends Error {}

export const db = openDatabase();
db.pragma(`user_version = ${SCHEMA_VERSION}`);

/** Opening a conversation marks it read. Not through updateLead: reading must not make this device's copy of the row "newer" in a merge. */
export const markRead = (id: number) => void db.prepare('UPDATE leads SET last_read_at = ? WHERE id = ?').run(new Date().toISOString(), id);

/** Takes back the last logged call (a mis-click): its note goes, the count drops, the result is cleared. False when there is none. */
export function undoLastCall(lead: LeadRow): boolean {
  const note = db.prepare("SELECT message_id FROM messages WHERE dedupe_key = ? AND message_id LIKE 'call-%' ORDER BY at DESC, rowid DESC LIMIT 1").pluck().get(lead.dedupe_key);
  if (!note || lead.status !== 'CALL') return false;
  db.prepare('DELETE FROM messages WHERE message_id = ?').run(note);
  const before = db.prepare("SELECT MAX(at) FROM messages WHERE dedupe_key = ? AND message_id LIKE 'call-%'").pluck().get(lead.dedupe_key) as string | null;
  db.prepare("UPDATE leads SET call_attempts = MAX(COALESCE(call_attempts, 0) - 1, 0), last_called_at = ?, outcome = NULL, outcome_at = NULL, outcome_note = NULL, callback_at = NULL, updated_at = datetime('now') WHERE id = ?").run(before, lead.id);
  return true;
}

/** Phone results for the Results screen: how many calls were logged and what came of the businesses called. */
export function callStats(): { calls: number; businesses: number; yes: number; meetings: number; no: number; blocked: number } {
  const n = (sql: string) => z.number().parse(db.prepare(sql).pluck().get());
  const called = "COALESCE(call_attempts, 0) > 0";
  return {
    calls: n("SELECT COUNT(*) FROM messages WHERE message_id LIKE 'call-%'"),
    businesses: n(`SELECT COUNT(*) FROM leads WHERE ${called}`),
    yes: n(`SELECT COUNT(*) FROM leads WHERE ${called} AND outcome IN ('replied', 'meeting', 'won')`),
    meetings: n(`SELECT COUNT(*) FROM leads WHERE ${called} AND outcome IN ('meeting', 'won')`),
    no: n(`SELECT COUNT(*) FROM leads WHERE ${called} AND outcome = 'not_interested'`),
    blocked: n("SELECT COUNT(*) FROM suppressions WHERE value LIKE 'tel:%'"),
  };
}

/** One email or call note in a business's conversation. */
export interface Message {
  message_id: string;
  dedupe_key: string;
  direction: 'in' | 'out' | 'note';
  at: string;
  subject: string | null;
  body: string;
}

/** Records a message once (by Message-ID); false when it was already there. */
export function addMessage(m: Message): boolean {
  return db.prepare('INSERT OR IGNORE INTO messages (message_id, dedupe_key, direction, at, subject, body) VALUES (@message_id, @dedupe_key, @direction, @at, @subject, @body)').run(m).changes === 1;
}

export function messagesFor(dedupeKey: string): Message[] {
  return db.prepare('SELECT * FROM messages WHERE dedupe_key = ? ORDER BY at, rowid').all(dedupeKey) as Message[];
}

/** Per business with any messages: when the last one was, the last thing they wrote, and how many are newer than the last read. */
export function conversationSummaries(): { dedupe_key: string; last_at: string; last_in_at: string | null; last_body: string; last_direction: string; unread: number; emails: number }[] {
  return db.prepare(`
    SELECT m.dedupe_key, MAX(m.at) AS last_at, MAX(CASE WHEN m.direction = 'in' THEN m.at END) AS last_in_at,
      (SELECT body FROM messages x WHERE x.dedupe_key = m.dedupe_key ORDER BY at DESC, rowid DESC LIMIT 1) AS last_body,
      (SELECT direction FROM messages x WHERE x.dedupe_key = m.dedupe_key ORDER BY at DESC, rowid DESC LIMIT 1) AS last_direction,
      SUM(CASE WHEN m.direction = 'in' AND m.at > COALESCE(l.last_read_at, '') THEN 1 ELSE 0 END) AS unread,
      SUM(CASE WHEN m.direction <> 'note' THEN 1 ELSE 0 END) AS emails
    FROM messages m JOIN leads l ON l.dedupe_key = m.dedupe_key GROUP BY m.dedupe_key ORDER BY last_at DESC`).all() as never;
}

const LeadRowsSchema = z.array(LeadRowSchema);
const MUTABLE_COLUMNS = new Set(Object.keys(LeadRowSchema.shape).filter((c) => !['id', 'dedupe_key', 'created_at', 'updated_at'].includes(c)));

const insertStmt = db.prepare(`
  INSERT OR IGNORE INTO leads (dedupe_key, business_name, normalized_name, niche, address, city, state, zip, phone,
    website_url, root_domain, google_rating, google_review_count, audit_primary_flaw)
  VALUES (@dedupe_key, @business_name, @normalized_name, @niche, @address, @city, @state, @zip, @phone,
    @website_url, @root_domain, @google_rating, @google_review_count, @audit_primary_flaw)`);

/** Returns true when inserted, false when dedupe_key already existed. */
export function insertLead(lead: NewLead): boolean {
  return insertStmt.run(NewLeadSchema.parse(lead)).changes === 1;
}

/**
 * A business filed under a saved session is off the page: no stage touches it and no first email goes to it. It stays in
 * the database, so a later search does not bring it back and nobody is written to twice. Emails already sent are the
 * exception: their follow-ups, replies and results carry on.
 */
const ON_PAGE = "(session IS NULL OR status = 'SENT')";

export function getLeadsByStatus(status: LeadStatus, state?: string): LeadRow[] {
  const rows = state
    ? db.prepare(`SELECT * FROM leads WHERE status = ? AND state = ? AND ${ON_PAGE} ORDER BY id`).all(status, state)
    : db.prepare(`SELECT * FROM leads WHERE status = ? AND ${ON_PAGE} ORDER BY id`).all(status);
  return LeadRowsSchema.parse(rows);
}

/** Every lead, most recently changed first (the GUI's table). */
export function listLeads(withSaved = false): LeadRow[] {
  return LeadRowsSchema.parse(db.prepare(`SELECT * FROM leads ${withSaved ? '' : 'WHERE session IS NULL'} ORDER BY updated_at DESC, id DESC`).all());
}

/**
 * Files everything on the page under a session name and so clears the page. Returns how many businesses were filed.
 * A business with a reply you have not opened yet stays on the page: clearing must not hide an unanswered customer.
 */
export function fileSession(name: string, system: 'email' | 'calls'): number {
  // The email side and the call side each clear only their own page.
  return db.prepare(`UPDATE leads SET session = ?, updated_at = datetime('now') WHERE session IS NULL AND status ${system === 'calls' ? '=' : '<>'} 'CALL'
    AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.dedupe_key = leads.dedupe_key AND m.direction = 'in' AND m.at > COALESCE(leads.last_read_at, ''))`).run(name).changes;
}

/** Puts a saved session back on the page. */
export function restoreSession(name: string): number {
  return db.prepare("UPDATE leads SET session = NULL, updated_at = datetime('now') WHERE session = ?").run(name).changes;
}

export function listSessions(): { name: string; businesses: number; sent: number; replied: number; at: string }[] {
  return db.prepare(`SELECT session AS name, COUNT(*) AS businesses, SUM(sent_at IS NOT NULL) AS sent, SUM(outcome IN ('replied', 'meeting', 'won')) AS replied, MAX(updated_at) AS at
    FROM leads WHERE session IS NOT NULL GROUP BY session ORDER BY at DESC`).all() as never;
}

export function sessionLeads(name: string): LeadRow[] {
  return LeadRowsSchema.parse(db.prepare('SELECT * FROM leads WHERE session = ? ORDER BY business_name').all(name));
}

/** Look a business up across everything on file, on the page or in a saved session: by name, phone digits, email or web address. */
export function lookUp(q: string): LeadRow[] {
  const text = `%${q.trim().toLowerCase()}%`;
  const digits = q.replace(/\D/g, '');
  return LeadRowsSchema.parse(db.prepare(`SELECT * FROM leads WHERE lower(business_name) LIKE @text OR lower(COALESCE(verified_email, '')) LIKE @text OR lower(COALESCE(root_domain, '')) LIKE @text
    OR (@digits <> '' AND ${DIGITS_SQL} LIKE '%' || @digits || '%') ORDER BY updated_at DESC LIMIT 50`).all({ text, digits: digits.length >= 4 ? digits : '' }));
}

export function getLead(id: number): LeadRow | undefined {
  const row = db.prepare('SELECT * FROM leads WHERE id = ?').get(id);
  return row === undefined ? undefined : LeadRowSchema.parse(row);
}

/** True when discovery already stored this business (used to skip re-clicking listings on resume). */
export function leadNameExists(normalizedName: string, niche: string, state: string): boolean {
  return db.prepare('SELECT 1 FROM leads WHERE normalized_name = ? AND niche = ? AND state = ? LIMIT 1').get(normalizedName, niche, state) !== undefined;
}

/**
 * Persists a stage result immediately; unknown or immutable keys are rejected.
 * Stages work from lists read minutes or hours earlier, so two guards make a stale write a no-op (returns false):
 * a SENT lead never changes status again (another device or run sent it meanwhile), and `ifStatus` requires the
 * status the caller last saw.
 */
export function updateLead(id: number, patch: LeadPatch, ifStatus?: LeadStatus): boolean {
  const entries = Object.entries(patch).filter(([, v]) => v !== undefined);
  for (const [k] of entries) if (!MUTABLE_COLUMNS.has(k)) throw new Error(`updateLead: column "${k}" is not updatable`);
  if (entries.length === 0) return true;
  const sets = entries.map(([k]) => `${k} = @${k}`).join(', ');
  const guards = [patch.status !== undefined && patch.status !== 'SENT' ? "status <> 'SENT'" : '', ifStatus ? 'status = @ifStatus' : ''].filter(Boolean);
  const info = db
    .prepare(`UPDATE leads SET ${sets}, updated_at = datetime('now') WHERE id = @id${guards.map((g) => ` AND ${g}`).join('')}`)
    .run({ ...Object.fromEntries(entries), id, ...(ifStatus && { ifStatus }) });
  if (info.changes === 1) return true;
  if (db.prepare('SELECT 1 FROM leads WHERE id = ?').get(id) === undefined) throw new Error(`updateLead: lead ${id} not found`);
  logger.debug({ id, patch: Object.keys(patch), ifStatus }, 'stale write ignored: the lead changed since it was read');
  return false;
}

/** Marker a sender puts on a lead while its email is in flight; a leftover one means "may have been sent". */
export const SEND_IN_PROGRESS = 'outreach: send in progress';

/**
 * Atomically claims one approved draft for sending. False when it is no longer approved and waiting (unapproved,
 * skipped, sent by another device, or already claimed by another sender), so each email goes out at most once per database.
 */
export function claimForSend(id: number): boolean {
  return (
    db
      .prepare(`UPDATE leads SET failure_reason = ?, updated_at = datetime('now')
        WHERE id = ? AND status = 'PITCHED' AND approved_at IS NOT NULL AND (failure_reason IS NULL OR failure_reason <> ?)`)
      .run(SEND_IN_PROGRESS, id, SEND_IN_PROGRESS).changes === 1
  );
}

const domainOfEmail = (email: string) => email.slice(email.lastIndexOf('@') + 1);

/** Records an opt-out for an email address or a whole domain. Idempotent; true when it was not already there. */
export function addSuppression(value: string, reason: string): boolean {
  return db.prepare('INSERT OR IGNORE INTO suppressions (value, reason) VALUES (?, ?)').run(value.trim().toLowerCase(), reason).changes === 1;
}

/** A phone number on the do-not-call list is kept by its last ten digits, beside the email opt-outs (so devices share it). */
const phoneKey = (phone: string) => `tel:${phone.replace(/\D/g, '').slice(-10)}`;
/** Never call this number again: on the list for good, and every business on the call list that shares it is closed. */
export function blockPhone(phone: string): void {
  addSuppression(phoneKey(phone), 'asked not to be called');
  db.prepare(`UPDATE leads SET outcome = 'opted_out', outcome_at = ?, callback_at = NULL, updated_at = datetime('now') WHERE status = 'CALL' AND outcome IS NULL AND phone IS NOT NULL AND 'tel:' || ${DIGITS_SQL} = ?`).run(new Date().toISOString(), phoneKey(phone));
}
export const isPhoneBlocked = (phone: string | null) => Boolean(phone) && db.prepare('SELECT 1 FROM suppressions WHERE value = ?').get(phoneKey(phone!)) !== undefined;

/** A business found for calling goes straight to the call list instead of the email pipeline. False when it is not new or has no number. */
export function addToCallList(dedupeKey: string): boolean {
  return db.prepare("UPDATE leads SET status = 'CALL', failure_reason = 'calls: found for the call list', updated_at = datetime('now') WHERE dedupe_key = ? AND status = 'DISCOVERED' AND phone IS NOT NULL AND " + NOT_BLOCKED_SQL).run(dedupeKey).changes === 1;
}

/** True when this address, or its whole domain, has opted out. */
export function isSuppressed(email: string | null): boolean {
  if (!email) return false;
  const e = email.trim().toLowerCase();
  return db.prepare('SELECT 1 FROM suppressions WHERE value IN (?, ?) LIMIT 1').get(e, domainOfEmail(e)) !== undefined;
}

export const OPTED_OUT = 'opted out (unsubscribe)';

/**
 * Honors an opt-out for an email address or a whole domain. It is written to the suppression list (which survives
 * status changes and syncs to every device), unsent leads for it are skipped, and sent ones get the outcome "opted out".
 */
export function suppressContact(emailOrDomain: string, reason = OPTED_OUT): number {
  const v = emailOrDomain.trim().toLowerCase();
  if (!v) return 0;
  addSuppression(v, reason);
  const match = v.includes('@') ? 'lower(verified_email) = @v' : "(root_domain = @v OR lower(verified_email) LIKE '%@' || @v)";
  const unsent = db.prepare(`UPDATE leads SET status = 'SKIPPED', failure_reason = @reason, approved_at = NULL, updated_at = datetime('now') WHERE status NOT IN ('SENT', 'SKIPPED') AND ${match}`).run({ v, reason });
  const sent = db.prepare(`UPDATE leads SET outcome = 'opted_out', outcome_at = @now, updated_at = datetime('now') WHERE status = 'SENT' AND COALESCE(outcome, '') <> 'opted_out' AND ${match}`).run({ v, now: new Date().toISOString() });
  return unsent.changes + sent.changes;
}

/** Call-list businesses the operator has written to from Chats: their replies are looked for in the inbox like any sent email's. */
export function getEmailedCallLeads(): LeadRow[] {
  return LeadRowsSchema.parse(db.prepare("SELECT * FROM leads WHERE status = 'CALL' AND verified_email IS NOT NULL AND smtp_message_id IS NOT NULL ORDER BY id").all());
}

/** SENT leads still open (no outcome yet): what the inbox check and follow-ups work on. */
export function getOpenSentLeads(): LeadRow[] {
  return LeadRowsSchema.parse(db.prepare("SELECT * FROM leads WHERE status = 'SENT' AND outcome IS NULL ORDER BY sent_at").all());
}

/**
 * Businesses that had no address to write to and can be looked at again: only ones the email side handed over (a call
 * search's own finds stay on the call list) and that nobody has called or written to yet.
 */
export const NO_ROUTE_UNTOUCHED_SQL = `status IN ('CALL', 'SKIPPED') AND (${NO_ROUTE_SQL}) AND session IS NULL AND sent_at IS NULL AND outcome IS NULL
  AND COALESCE(call_attempts, 0) = 0 AND callback_at IS NULL AND verified_email IS NULL`;
export function noRouteUntouched(): LeadRow[] {
  return LeadRowsSchema.parse(db.prepare(`SELECT * FROM leads WHERE ${NO_ROUTE_UNTOUCHED_SQL} ORDER BY id`).all());
}
/**
 * An address turned up for one of them: it goes back to have the address checked. The row is only moved if it is still
 * untouched, so a call logged while the look was running wins and the business stays on the call list.
 */
export function requeueNoRoute(id: number, emails: string[]): boolean {
  return db.prepare(`UPDATE leads SET status = 'ENRICHED', failure_reason = NULL, scraped_emails_json = ?, updated_at = datetime('now') WHERE id = ? AND ${NO_ROUTE_UNTOUCHED_SQL}`).run(JSON.stringify(emails), id).changes === 1;
}

/** Sends SKIPPED leads with this exact reason back to DISCOVERED so the audit looks at them again. */
export function requeueSkipped(reason: string): number {
  return db.prepare("UPDATE leads SET status = 'DISCOVERED', failure_reason = NULL, updated_at = datetime('now') WHERE status = 'SKIPPED' AND failure_reason = ?").run(reason).changes;
}

/**
 * Folds the leads of another leads.db (a second device, a backup) into this one: new businesses are added; for one in both,
 * the copy changed last wins, except that a SENT lead is never set back (that would email the business twice).
 */
export function mergeLeadsFrom(file: string): { added: number; updated: number; unchanged: number } {
  if (!fs.existsSync(file)) throw new Error(`no such file: ${file}`); // ATTACH would quietly create an empty database
  if (path.resolve(file) === path.resolve(config.DB_PATH)) throw new Error('that is this device’s own database');
  db.prepare('ATTACH DATABASE ? AS other').run(file);
  try {
    if (Number(db.pragma('other.user_version', { simple: true })) > SCHEMA_VERSION) {
      if (db.prepare("SELECT 1 FROM other.sqlite_master WHERE type = 'table' AND name = 'suppressions'").get()) db.prepare('INSERT OR IGNORE INTO main.suppressions (value, reason, created_at) SELECT value, reason, created_at FROM other.suppressions').run();
      throw new NewerSnapshot('that copy comes from a newer Lead Engine; update this one first');
    }
    // Only columns both files have (an older copy may lack newer ones); names are checked against this schema, so safe to splice.
    const ours = new Set(Object.keys(LeadRowSchema.shape));
    const cols = z.array(z.object({ name: z.string() })).parse(db.prepare("SELECT name FROM pragma_table_info('leads', 'other')").all())
      .map((c) => c.name).filter((c) => c !== 'id' && ours.has(c));
    if (!cols.includes('dedupe_key')) throw new Error(`${file} has no leads table`);
    // A SENT lead never goes back to unsent; otherwise the newer copy wins (so outcomes and follow-ups on SENT leads travel too).
    // A row this device is sending right now keeps its in-progress marker: losing it would let a crash be re-sent.
    const otherWins = `COALESCE(leads.failure_reason, '') <> '${SEND_IN_PROGRESS}' AND ((o.status = 'SENT' AND leads.status <> 'SENT') OR (o.updated_at > leads.updated_at AND NOT (leads.status = 'SENT' AND o.status <> 'SENT')))`;
    const hasSuppressions = db.prepare("SELECT 1 FROM other.sqlite_master WHERE type = 'table' AND name = 'suppressions'").get() !== undefined;
    return db.transaction(() => {
      // Opt-outs are a union: one recorded on any device holds on all of them.
      const hasMessages = db.prepare("SELECT 1 FROM other.sqlite_master WHERE type = 'table' AND name = 'messages'").get() !== undefined;
      if (hasMessages) db.prepare('INSERT OR IGNORE INTO main.messages SELECT message_id, dedupe_key, direction, at, subject, body FROM other.messages').run();
      if (hasSuppressions) db.prepare('INSERT OR IGNORE INTO main.suppressions (value, reason, created_at) SELECT value, reason, created_at FROM other.suppressions').run();
      const total = z.number().parse(db.prepare('SELECT COUNT(*) AS n FROM other.leads').pluck().get());
      // Field by field where "newer row wins" would lose something that happened: a recorded outcome is never blanked by a
      // stale copy, and the follow-up count only goes up. (Clearing an outcome by hand therefore stays on the device that did it.)
      const set = (c: string) =>
        c === 'outcome' || c === 'outcome_at' || c === 'outcome_note' ? `${c} = COALESCE(o.${c}, leads.${c})`
        : c === 'followups_sent' ? `${c} = MAX(COALESCE(o.${c}, 0), COALESCE(leads.${c}, 0))`
        : c === 'last_followup_at' ? `${c} = CASE WHEN COALESCE(o.${c}, '') > COALESCE(leads.${c}, '') THEN o.${c} ELSE leads.${c} END`
        : `${c} = o.${c}`;
      const updated = db.prepare(`UPDATE main.leads SET ${cols.map(set).join(', ')}
        FROM other.leads AS o WHERE o.dedupe_key = leads.dedupe_key AND (${otherWins})`).run().changes;
      // The other copy is older overall but knows something this one does not: take just that.
      // (An older copy may have some of these columns and not others, so each is taken only if it is there.)
      const has = (c: string) => cols.includes(c);
      if (has('outcome')) {
        const extra = [has('outcome_at') ? 'outcome_at = o.outcome_at' : '', has('outcome_note') ? 'outcome_note = COALESCE(leads.outcome_note, o.outcome_note)' : ''].filter(Boolean);
        db.prepare(`UPDATE main.leads SET ${['outcome = o.outcome', ...extra].join(', ')}
          FROM other.leads AS o WHERE o.dedupe_key = leads.dedupe_key AND leads.status = 'SENT' AND leads.outcome IS NULL AND o.outcome IS NOT NULL`).run();
      }
      if (has('followups_sent')) {
        db.prepare(`UPDATE main.leads SET followups_sent = o.followups_sent${has('last_followup_at') ? ', last_followup_at = o.last_followup_at' : ''}
          FROM other.leads AS o WHERE o.dedupe_key = leads.dedupe_key AND leads.status = 'SENT' AND COALESCE(o.followups_sent, 0) > COALESCE(leads.followups_sent, 0)`).run();
      }
      const added = db.prepare(`INSERT INTO main.leads (${cols.join(', ')}) SELECT ${cols.join(', ')} FROM other.leads
        WHERE dedupe_key NOT IN (SELECT dedupe_key FROM main.leads)`).run().changes;
      return { added, updated, unchanged: total - added - updated };
    })();
  } finally {
    db.prepare('DETACH DATABASE other').run();
  }
}

export function closeDb(): void {
  if (db.open) db.close();
}
