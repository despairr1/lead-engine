import { Command } from 'commander';
import { z } from 'zod';
import { closeDb, db, mergeLeadsFrom, suppressContact } from './db/client';
import { pushLeads } from './db/sync';
import { AuditArgsSchema, runAudit } from './modules/audit';
import { DiscoverArgsSchema, runDiscovery } from './modules/discovery';
import { EnrichArgsSchema, runEnrichment, type EnrichArgs } from './modules/enrichment';
import { checkInbox } from './modules/inbox';
import { OutreachArgsSchema, runOutreach } from './modules/outreach';
import { runVoiceSetup } from './modules/voice';
import { MockupArgsSchema, runMockups } from './modules/mockup';
import { runPitch } from './modules/pitch';
import { VerifyArgsSchema, runVerify, type VerifyArgs } from './modules/verifier';
import { LEAD_STATUSES } from './types/lead';
import { errMsg, logger } from './utils/logger';

/** Validates commander's raw options with Zod, then runs the handler; failures set a non-zero exit code. */
function handler<S extends z.ZodType>(schema: S, run: (args: z.output<S>) => Promise<unknown>) {
  return async (opts: unknown) => {
    const parsed = schema.safeParse(opts);
    if (!parsed.success) {
      logger.error(`invalid arguments:\n${z.prettifyError(parsed.error)}`);
      process.exitCode = 2;
      return;
    }
    try {
      await run(parsed.data);
    } catch (err) {
      logger.error({ err: errMsg(err) }, 'command failed; progress so far is saved and the next run resumes from it');
      process.exitCode = 1;
    }
  };
}

const PipelineArgsSchema = DiscoverArgsSchema.extend({
  limit: z.coerce.number().int().positive().max(500).default(25),
  concurrency: AuditArgsSchema.shape.concurrency,
  bestGuess: VerifyArgsSchema.shape.bestGuess,
  skipRegistry: EnrichArgsSchema.shape.skipRegistry,
});
const SKIP_REGISTRY_HELP = 'owners from their own website only; skips the Secretary of State sites (no Kansas puzzle)';

const NICHE_HELP = 'business types, comma-separated, e.g. "HVAC,Plumbing,Roofing"';
const LOCATION_HELP = 'towns or a county, comma-separated, e.g. "Clarinda,Shenandoah" or "Page County"';
const STOREFRONT_HELP = 'only businesses with a street address on Google Maps (skips home-based / service-area listings)';
const BEST_GUESS_HELP = 'when port 25 is blocked or the MX cannot be checked, accept the top-ranked guessed address (method best_guess_unverified; expect some bounces)';

const StatsRowSchema = z.object({ state: z.string(), status: z.enum(LEAD_STATUSES), n: z.number().int() });

function printStats(): void {
  const rows = z.array(StatsRowSchema).parse(db.prepare('SELECT state, status, COUNT(*) AS n FROM leads GROUP BY state, status ORDER BY state, status').all());
  if (rows.length === 0) {
    console.log('No leads yet. Start with: npx tsx src/index.ts discover --niche "HVAC" --location "Clarinda" --state "IA" --limit 50');
    return;
  }
  const table: Record<string, Record<string, number>> = {};
  for (const { state, status, n } of rows) {
    table[state] ??= Object.fromEntries([...LEAD_STATUSES, 'TOTAL'].map((s) => [s, 0]));
    table[state][status] = n;
    table[state].TOTAL = (table[state].TOTAL ?? 0) + n;
  }
  const totals = Object.fromEntries([...LEAD_STATUSES, 'TOTAL'].map((s) => [s, Object.values(table).reduce((sum, r) => sum + (r[s] ?? 0), 0)]));
  console.table({ ...table, ALL: totals });
}

const program = new Command()
  .name('leadgen')
  .description('Bint and Associates lead discovery, website audit, owner enrichment and outreach')
  .showHelpAfterError();

program
  .command('discover')
  .description('scrape Google Maps listings into the database')
  .requiredOption('--niche <list>', NICHE_HELP)
  .requiredOption('--location <list>', LOCATION_HELP)
  .requiredOption('--state <string>', 'two-letter state code')
  .option('--limit <number>', 'maximum listings per search', '50')
  .option('--min-reviews <number>', 'skip listings with fewer Google reviews', '0')
  .option('--min-rating <number>', 'skip listings rated below this (0-5)', '0')
  .option('--storefront', STOREFRONT_HELP)
  .option('--calls <mode>', 'put businesses that have a phone number on the call list: "no-website" (only those without a site of their own) or "all"')
  .action(handler(DiscoverArgsSchema, runDiscovery));

program
  .command('audit')
  .description('check every DISCOVERED lead: site problems, missing booking/chat, few reviews')
  .option('--concurrency <number>', 'parallel browser tabs', '2')
  .option('--recheck-skipped', 'also re-check leads skipped earlier as "no pitchable website flaw"')
  .option('--reaudit', 're-check every lead not yet sent, keeping owners and emails; written drafts go back to be rewritten')
  .action(handler(AuditArgsSchema, runAudit));

program
  .command('enrich')
  .description('find owner names for AUDITED leads (website, Iowa/Kansas Secretary of State)')
  .option('--state <string>', 'only enrich leads in this state')
  .option('--skip-registry', SKIP_REGISTRY_HELP)
  .action(handler(EnrichArgsSchema, runEnrichment));

program
  .command('verify')
  .description('build candidate emails and verify them via MX + SMTP RCPT (sends nothing)')
  .option('--best-guess', BEST_GUESS_HELP)
  .action(handler(VerifyArgsSchema, runVerify));

/** Owner lookup and email checks side by side: each owner found gets its email checked while the next owner is looked up. */
async function runContacts(a: EnrichArgs & Partial<VerifyArgs>): Promise<void> {
  const owners = runEnrichment({ state: a.state, skipRegistry: a.skipRegistry });
  const results = await Promise.allSettled([owners, runVerify({ bestGuess: a.bestGuess, recheckNoRoute: a.recheckNoRoute }, owners)]);
  for (const r of results) if (r.status === 'rejected') throw r.reason;
}

program
  .command('contacts')
  .description('find owners and their email addresses at the same time (enrich + verify)')
  .option('--state <string>', 'only look up owners in this state')
  .option('--best-guess', BEST_GUESS_HELP)
  .option('--skip-registry', SKIP_REGISTRY_HELP)
  .option('--recheck-no-route', 'look again (website, then Facebook page) at businesses that went to the call list or were skipped because no address was found; ones already called are left alone')
  .action(handler(EnrichArgsSchema.extend(VerifyArgsSchema.shape), runContacts));

program
  .command('pitch')
  .description('generate plain-text pitches for VERIFIED leads with the configured LLM')
  .action(handler(z.object({}), runPitch));

program
  .command('outreach')
  .description('preview (default) or send PITCHED emails')
  .option('--dry-run', 'print queued emails without sending (default)')
  .option('--send', 'transmit approved emails and due follow-ups over SMTP')
  .option('--max-sends <number>', 'daily send cap (default: MAX_SENDS_PER_DAY, 25)')
  .option('--any-time', 'send outside weekday business hours (8:00 to 17:00)')
  .option('--skip-inbox-check', 'send follow-ups without reading the inbox first (only after checking it yourself for replies)')
  .action(handler(OutreachArgsSchema, runOutreach));

program
  .command('pipeline')
  .description('discover, audit, enrich, verify and pitch, then print the dry-run review')
  .requiredOption('--niche <list>', NICHE_HELP)
  .requiredOption('--location <list>', LOCATION_HELP)
  .requiredOption('--state <string>', 'two-letter state code')
  .option('--limit <number>', 'maximum listings per search', '25')
  .option('--min-reviews <number>', 'skip listings with fewer Google reviews', '0')
  .option('--min-rating <number>', 'skip listings rated below this (0-5)', '0')
  .option('--storefront', STOREFRONT_HELP)
  .option('--concurrency <number>', 'parallel audit tabs', '2')
  .option('--best-guess', BEST_GUESS_HELP)
  .option('--skip-registry', SKIP_REGISTRY_HELP)
  .action(
    handler(PipelineArgsSchema, async (a) => {
      await runDiscovery(a);
      await runAudit({ concurrency: a.concurrency, recheckSkipped: false, reaudit: false });
      await runContacts(a);
      await runPitch();
      await runOutreach({ send: false, maxSends: 25, anyTime: false, skipInboxCheck: false });
    }),
  );

program
  .command('mockups')
  .description('render a sample "what your website could look like" picture for call-list businesses that have no website')
  .option('--redo', 'make the pictures again, also for businesses that already have one')
  .action(handler(MockupArgsSchema, runMockups));

program
  .command('voice-setup')
  .description('download the speech models and built-in voices for the AI caller (about 1.3 GB, once per device)')
  .action(handler(z.object({}), runVoiceSetup));

program
  .command('stats')
  .description('lead counts by state and status')
  .action(handler(z.object({}), async () => printStats()));

program
  .command('suppress')
  .description('record an opt-out: never pitch or email this address or domain again')
  .argument('<emailOrDomain>', 'e.g. owner@example.com or example.com')
  .action(async (target: string) => {
    const count = suppressContact(target);
    logger.info({ target, leads: count }, 'opt-out recorded; this address or domain will never be emailed');
  });

program
  .command('inbox')
  .description('read the sending mailbox and record replies, bounces and unsubscribes for sent emails (changes nothing in the mailbox)')
  .action(handler(z.object({}), async () => logger.info(await checkInbox(), 'inbox checked')));

program
  .command('merge')
  .description('add the leads from another leads.db (another device, a backup); where both have a business, the newer copy wins')
  .argument('<file>', 'e.g. C:\\Users\\davis\\LeadGen-old\\data\\leads.db')
  .action(async (file: string) => {
    logger.info(mergeLeadsFrom(file), 'leads merged');
    await pushLeads(); // merges the shared list in first, so nothing on other devices is lost
  });

try {
  await program.parseAsync();
} finally {
  closeDb();
}
