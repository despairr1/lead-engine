import dotenv from 'dotenv';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

/** Clone of the private LeadGen-data repo, shared by every device: .env on main, each device's leads on its own branch (see db/sync.ts). */
export const SYNC_DIR = process.env.LEADGEN_SYNC_DIR || path.resolve(import.meta.dirname, '../data/shared');
const sharedEnv = path.join(SYNC_DIR, '.env');

/** Settings the app's Settings screen may change. Everything else in the environment is left alone. */
export const SETTING_KEYS = [
  'FROM_NAME', 'FROM_TITLE', 'FROM_EMAIL', 'COMPANY_WEBSITE', 'COMPANY_PHONE', 'POSTAL_ADDRESS',
  'SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'IMAP_HOST', 'IMAP_PORT', 'IMAP_USER', 'IMAP_PASS',
  'MAX_SENDS_PER_DAY', 'WARM_UP', 'BOOKING_LINK', 'FOLLOW_UPS', 'AI_IDEA_IN_FIRST_EMAIL', 'AUTO_SEND', 'LLM_BASE_URL', 'LLM_MODEL', 'MILLIONVERIFIER_API_KEY',
  'CALLER_VOICE', 'CALLER_NAME', 'CALLER_SPEED', 'CALLER_WAIT_MS', 'CALLER_EMAIL_WAIT_MS', 'CALLER_INTERRUPT_MS', 'CALLER_HEARING', 'CALLER_VARIATION',
] as const;

dotenv.config({ path: fs.existsSync(sharedEnv) ? sharedEnv : '.env', quiet: true });
// A stage the app starts inherits the app's environment, which can be older than the shared file (another device saved a
// setting since). For the settings the app manages, the shared file as it is now wins. Only the shared file: the local .env
// fallback never overrides, so a test that pins its own values (the self-test) cannot be overridden by a developer's .env.
if (fs.existsSync(sharedEnv)) {
  const file = dotenv.parse(fs.readFileSync(sharedEnv));
  for (const key of SETTING_KEYS) if (key in file) process.env[key] = file[key];
}

// `KEY=` lines in .env must behave as unset, not as empty strings.
const env = Object.fromEntries(
  Object.entries(process.env).filter(([, v]) => v !== undefined && v.trim() !== ''),
);

const flag = (byDefault: 'true' | 'false') =>
  z
    .enum(['true', 'false'])
    .default(byDefault)
    .transform((v) => v === 'true');

const EnvSchema = z.object({
  DB_PATH: z.string().default('./data/leads.db'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  HEADLESS: flag('true'),
  LLM_BASE_URL: z.url().default('http://localhost:11434/v1'),
  LLM_MODEL: z.string().default('llama3.1:8b'),
  LLM_API_KEY: z.string().default(env.OPENAI_API_KEY ?? 'ollama'),
  LLM_REASONING_EFFORT: z.enum(['none', 'minimal', 'low', 'medium', 'high']).optional(),
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().int().positive().default(587),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  FROM_NAME: z.string().default('Davis Bint'),
  FROM_TITLE: z.string().default('Founder'),
  COMPANY_WEBSITE: z.string().optional(),
  COMPANY_PHONE: z.string().optional(),
  FROM_EMAIL: z.email().optional(),
  POSTAL_ADDRESS: z.string().optional(),
  MILLIONVERIFIER_API_KEY: z.string().optional(),
  // Sending behavior
  MAX_SENDS_PER_DAY: z.coerce.number().int().min(0).default(0), // 0 = no daily limit (the pacing between emails still applies)
  WARM_UP: flag('false'), // optional: start at 5 a day and add one for each day that sent, for a brand-new sending address
  BOOKING_LINK: z.string().url().optional(), // a scheduling page (Calendly etc.) offered under every first email
  FOLLOW_UPS: z.coerce.number().int().min(0).max(2).default(2),
  AI_IDEA_IN_FIRST_EMAIL: flag('false'), // default: the AI tool idea goes in the first follow-up, not the first email
  // The device that sends on its own (settings are shared, so a yes/no here would make every open device send): while its
  // app is open it checks the inbox hourly and each weekday morning sends what is approved and due.
  AUTO_SEND: z.string().optional(),
  // The AI caller: the voice it speaks in and the first name it gives for itself. Empty = a different one on each call.
  CALLER_VOICE: z.string().max(30).optional(),
  CALLER_NAME: z.string().max(30).regex(/^[A-Za-z][A-Za-z '-]*$/, 'a first name, letters only').optional(),
  // How the AI caller talks and listens (Settings > AI caller voice).
  CALLER_SPEED: z.coerce.number().min(0.8).max(1.3).default(1), // talking pace, 1 = the voice's own
  CALLER_WAIT_MS: z.coerce.number().int().min(200).max(1500).default(500), // quiet before it takes the person to be done
  CALLER_EMAIL_WAIT_MS: z.coerce.number().int().min(0).max(3000).default(900), // extra quiet while an email address is spelled out
  CALLER_INTERRUPT_MS: z.coerce.number().int().min(100).max(1000).default(250), // talking over it this long stops it to listen
  CALLER_HEARING: z.coerce.number().min(0.2).max(0.9).default(0.5), // how sure it must be that a sound is a voice
  CALLER_VARIATION: z.coerce.number().min(0.1).max(0.9).default(0.7), // the voice model's temperature: lower is steadier from line to line, and flatter
  // Inbox (IMAP) for detecting replies, bounces and unsubscribes; user and password default to the SMTP ones.
  IMAP_HOST: z.string().optional(),
  IMAP_PORT: z.coerce.number().int().positive().default(993),
  IMAP_USER: z.string().optional(),
  IMAP_PASS: z.string().optional(),
});

export type AppConfig = z.infer<typeof EnvSchema>;

const parsed = EnvSchema.safeParse(env);
if (!parsed.success) {
  throw new Error(`Invalid environment configuration:\n${z.prettifyError(parsed.error)}`);
}
export const config: AppConfig = parsed.data;

/** The file settings are read from and saved to: the synced one when this device is linked, else the local .env. */
export const ENV_FILE = process.env.LEADGEN_ENV_FILE || (fs.existsSync(sharedEnv) ? sharedEnv : path.resolve('.env'));

export type SettingKey = (typeof SETTING_KEYS)[number];
export const SECRET_KEYS: readonly SettingKey[] = ['SMTP_PASS', 'IMAP_PASS', 'MILLIONVERIFIER_API_KEY'];

/** One KEY=value line that dotenv reads back exactly. Single quotes are literal there; double quotes would expand \n in a password. */
export function envLine(key: string, value: string): string {
  if (/[\r\n]/.test(value)) throw new Error(`${key} cannot contain a line break`);
  if (/^[\w@.:/+-]*$/.test(value)) return `${key}=${value}`;
  if (!value.includes("'")) return `${key}='${value}'`;
  if (value.includes('"') || value.includes('\\')) throw new Error(`${key} cannot contain an apostrophe together with a double quote or a backslash`);
  return `${key}="${value}"`;
}

/**
 * Validates and saves settings to ENV_FILE, then applies them to this process (`config`) and to the stages it starts
 * (they inherit process.env). An empty value clears a setting. Throws, changing nothing, when the result would be invalid.
 */
export function saveSettings(updates: Partial<Record<SettingKey, string>>): void {
  const clean = Object.fromEntries(Object.entries(updates).filter(([k]) => (SETTING_KEYS as readonly string[]).includes(k)).map(([k, v]) => [k, (v ?? '').trim()]));
  const merged = Object.fromEntries(Object.entries({ ...env, ...clean }).filter(([, v]) => v !== undefined && v !== ''));
  const next = EnvSchema.safeParse(merged);
  if (!next.success) throw new Error(z.prettifyError(next.error));
  const lines = fs.existsSync(ENV_FILE) ? fs.readFileSync(ENV_FILE, 'utf8').replace(/\s+$/, '').split(/\r?\n/) : [];
  for (const [key, value] of Object.entries(clean)) {
    const line = envLine(key, value); // throws before anything is written
    const at = lines.findIndex((l) => l.startsWith(`${key}=`));
    if (at === -1) lines.push(line);
    else lines[at] = line;
    // dotenv takes the first of two lines for one key; a stale duplicate further down would shadow nothing but confuse a reader.
    for (let i = lines.length - 1; i > at && at !== -1; i--) if (lines[i]!.startsWith(`${key}=`)) lines.splice(i, 1);
  }
  fs.writeFileSync(ENV_FILE, `${lines.join('\n')}\n`);
  for (const [key, value] of Object.entries(clean)) {
    process.env[key] = value;
    if (value) env[key] = value;
    else delete env[key];
  }
  for (const key of Object.keys(config)) delete (config as Record<string, unknown>)[key];
  Object.assign(config, next.data);
}

/**
 * Re-reads the settings in ENV_FILE after another device changed it (sync pulls main), so a running app does not keep
 * acting on old ones: who sends on its own, the daily cap, the mail account. False, changing nothing, when the file is invalid.
 */
export function reloadSettings(): boolean {
  if (!fs.existsSync(ENV_FILE)) return false;
  const file = dotenv.parse(fs.readFileSync(ENV_FILE, 'utf8'));
  const updates = Object.fromEntries(SETTING_KEYS.map((k) => [k, file[k] ?? '']));
  const merged = Object.fromEntries(Object.entries({ ...env, ...updates }).filter(([, v]) => v !== undefined && v.trim() !== ''));
  const next = EnvSchema.safeParse(merged);
  if (!next.success) return false;
  for (const [key, value] of Object.entries(updates)) {
    if (value.trim()) { process.env[key] = value; env[key] = value; }
    else { delete process.env[key]; delete env[key]; }
  }
  for (const key of Object.keys(config)) delete (config as Record<string, unknown>)[key];
  Object.assign(config, next.data);
  return true;
}
