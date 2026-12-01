import * as cheerio from 'cheerio';
import type { CheerioAPI } from 'cheerio';
import type { Browser, BrowserContext, Page } from 'playwright';
import { z } from 'zod';
import { getLeadsByStatus, updateLead } from '../db/client';
import { AuditRawSchema, type LeadRow } from '../types/lead';
import { NAME_SHIM, NAV_TIMEOUT_MS, WIN11_CHROME_UA, chromium, closeQuietly, launchBrowser, newDesktopContext } from '../utils/browser';
import { errMsg, jitter, logger, sleep, withRetry } from '../utils/logger';
import { normalizeBusinessName, splitPersonName } from '../utils/normalizer';

export const EnrichArgsSchema = z.object({
  state: z
    .string()
    .trim()
    .length(2)
    .transform((s) => s.toUpperCase())
    .optional(),
  skipRegistry: z.boolean().default(false), // owners from the business's own website only; never opens the Secretary of State sites
});
export type EnrichArgs = z.infer<typeof EnrichArgsSchema>;

export interface SosRecord {
  entityNumber: string;
  legalName: string;
  status: string;
  registeredAgent: string | null;
  principalOffice: string | null;
  officers: { name: string; title: string | null }[];
  latestReport: string | null;
}

interface OwnerPick {
  name: string;
  role: string;
  source: 'website' | 'sos_registered_agent' | 'sos_officer';
}

const COMMERCIAL_AGENTS = [
  'CORPORATION SERVICE', 'CT CORPORATION', 'REGISTERED AGENTS INC', 'NORTHWEST REGISTERED', 'LEGALZOOM', 'INCFILE',
  'BIZEF', 'ZENBUSINESS', 'CSC', 'COGENCY', 'INCORP', 'NATIONAL REGISTERED', 'UNITED STATES CORPORATION',
];
const BUSINESS_WORDS =
  /\b(?:LLC|L L C|INC|INCORPORATED|CORP|CORPORATION|CO|COMPANY|LTD|LLP|PLLC|PC|P C|BANK|TRUST|GROUP|SERVICES?|ASSOCIATES|PARTNERS|LAW|FIRM|AGENCY|AGENTS?|CPA|ACCOUNTING|HOLDINGS|ENTERPRISES|ATTORNEYS?|OFFICE)\b/;
const OWNER_TITLES = /OWNER|PRESIDENT|CEO|CHIEF EXECUTIVE|PRINCIPAL|MEMBER|MANAGER|PROPRIETOR|PARTNER/i;
const SEARCH_STOP_WORDS = new Set(['THE', 'AN', 'A', 'LLC', 'INC', 'CORP', 'CO', 'AND', 'OF']);

export const isCommercialAgent = (name: string): boolean => COMMERCIAL_AGENTS.some((c) => name.toUpperCase().includes(c));

export const looksLikePerson = (name: string): boolean => {
  const n = name.toUpperCase().replace(/[^A-Z\s,]/g, ' ').replace(/\s+/g, ' ').trim();
  const words = n.replace(/,/g, ' ').split(' ').filter(Boolean);
  return words.length >= 2 && words.length <= 5 && !BUSINESS_WORDS.test(n);
};

/** First two or three distinctive words of the normalized name, never articles or designators. */
export function sosSearchTerm(normalizedName: string): string {
  const words = normalizedName.split(' ').filter((w) => w && !SEARCH_STOP_WORDS.has(w));
  // SOS search is "begins with" on the literal filed name; two words survives "&" and "AND" differences better than three.
  return words.slice(0, words.length > 3 ? 3 : 2).join(' ');
}

/** Share of the lead's name tokens present in a registry name (1 = every token matches). */
function nameScore(leadNormalized: string, registryName: string): number {
  const leadTokens = leadNormalized.split(' ').filter((w) => !SEARCH_STOP_WORDS.has(w));
  const reg = new Set(normalizeBusinessName(registryName).split(' '));
  if (leadTokens.length === 0) return 0;
  return leadTokens.filter((t) => reg.has(t)).length / leadTokens.length;
}

const MIN_NAME_SCORE = 0.75;

// ---------- cheerio table helpers ----------

const cellText = (t: string) => t.replace(/ /g, ' ').replace(/\s+/g, ' ').trim();

/** Tables paired with the nearest preceding h2/h3 heading, in document order. */
function sectionTables($: CheerioAPI): { heading: string; table: ReturnType<CheerioAPI> }[] {
  const out: { heading: string; table: ReturnType<CheerioAPI> }[] = [];
  let heading = '';
  $('h1, h2, h3, table').each((_, el) => {
    if (el.tagName === 'table') out.push({ heading, table: $(el) });
    else heading = cellText($(el).text());
  });
  return out;
}

/** Header row + data rows -> records keyed by header text. */
function gridRows($: CheerioAPI, table: ReturnType<CheerioAPI>): Record<string, string>[] {
  const rows = table.find('tr').toArray();
  const headers = $(rows[0]).find('th').toArray().map((th) => cellText($(th).text()));
  return rows.slice(1).flatMap((tr) => {
    const tds = $(tr).find('td').toArray();
    if (tds.length === 0) return [];
    return [Object.fromEntries(headers.map((h, i) => [h, cellText($(tds[i]).text())]))];
  });
}

/** Alternating header rows and value rows (Iowa summary layout) -> one flat record. */
function stackedRecord($: CheerioAPI, table: ReturnType<CheerioAPI>): Record<string, string> {
  const record: Record<string, string> = {};
  let headers: string[] = [];
  table.find('tr').each((_, tr) => {
    const ths = $(tr).find('th').toArray();
    if (ths.length > 0) {
      headers = ths.map((th) => cellText($(th).text()));
      return;
    }
    $(tr)
      .find('td')
      .each((i, td) => {
        const key = headers[i];
        if (key) record[key] = cellText($(td).text());
      });
  });
  return record;
}

const parseUsDate = (d: string): number => {
  const m = /(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(d);
  return m ? new Date(Number(m[3]), Number(m[1]) - 1, Number(m[2])).getTime() : 0;
};

// ---------- Iowa (no login, no puzzle CAPTCHA; invisible reCAPTCHA v3 runs on submit) ----------

const IA_SEARCH_URL = 'https://sos.iowa.gov/search/business/search.aspx';

async function iowaLookup(page: Page, lead: LeadRow): Promise<SosRecord | null> {
  const term = sosSearchTerm(lead.normalized_name);
  if (!term) return null;

  await page.goto(IA_SEARCH_URL, { waitUntil: 'domcontentloaded' });
  await page.locator('#searchName').check();
  await page.locator('#txtName').fill(term);
  await page.locator('button[name="btnNumber"]').click(); // the page's single submit button; its callback posts the ASP.NET form
  const onResults = await page
    .waitForURL(/results\.aspx/i, { timeout: 30_000 })
    .then(() => true)
    .catch(() => false);
  if (!onResults) {
    if (/no (?:records|results|matches)/i.test(await page.locator('body').innerText())) return null;
    throw new Error('Iowa SOS did not return a results page (the form post may have been rejected)');
  }

  let $ = cheerio.load(await page.content());
  const resultsTable = $('table').filter((_, t) => /Business No/i.test($(t).find('th').first().text())).first();
  const candidates = resultsTable
    .find('tr')
    .toArray()
    .flatMap((tr) => {
      const tds = $(tr).find('td');
      const href = tds.eq(0).find('a').attr('href');
      if (tds.length < 5 || !href) return [];
      const name = cellText(tds.eq(1).text());
      const legalName = cellText(tds.eq(4).text());
      return [{
        number: cellText(tds.eq(0).text()), href, name, legalName,
        status: cellText(tds.eq(2).text()), type: cellText(tds.eq(3).text()),
        score: Math.max(nameScore(lead.normalized_name, name), nameScore(lead.normalized_name, legalName)),
      }];
    })
    .filter((r) => /^active$/i.test(r.status) && r.score >= MIN_NAME_SCORE)
    .sort((a, b) => b.score - a.score || Number(b.type === 'Legal') - Number(a.type === 'Legal'));
  const best = candidates[0];
  logger.debug({ term, matches: candidates.length, best: best?.name }, 'Iowa SOS results parsed');
  if (!best) return null;

  await page.goto(new URL(best.href, page.url()).href, { waitUntil: 'domcontentloaded' });
  $ = cheerio.load(await page.content());
  const sections = sectionTables($);
  const summary = sections[0] ? stackedRecord($, sections[0].table) : {};
  const section = (re: RegExp) => sections.find((s) => re.test(s.heading));
  const agentSection = section(/Registered Agent or Reserving Party/i);
  const officeSection = section(/Principal Office/i);
  const agent = agentSection ? stackedRecord($, agentSection.table) : {};
  const office = officeSection ? stackedRecord($, officeSection.table) : {};
  const tabHref = (label: string) => $('a').filter((_, a) => cellText($(a).text()) === label).first().attr('href');

  const officers: SosRecord['officers'] = [];
  const officersHref = tabHref('Officers');
  if (officersHref) {
    await page.goto(new URL(officersHref, page.url()).href, { waitUntil: 'domcontentloaded' });
    const $o = cheerio.load(await page.content());
    const table = $o('table').filter((_, t) => /Name/i.test($o(t).find('th').first().text())).first();
    for (const row of gridRows($o, table)) {
      if (row.Name) officers.push({ name: row.Name, title: row.Type || null });
    }
  }

  let latestReport: string | null = null;
  const filingsHref = tabHref('Filings');
  if (filingsHref) {
    await page.goto(new URL(filingsHref, page.url()).href, { waitUntil: 'domcontentloaded' });
    const $f = cheerio.load(await page.content());
    const table = $f('table').filter((_, t) => /Cert/i.test($f(t).find('th').first().text())).first();
    const reports = gridRows($f, table)
      .filter((r) => /BIENNIAL|ANNUAL/i.test(r.Type ?? ''))
      .sort((a, b) => parseUsDate(b['Filing Date'] ?? '') - parseUsDate(a['Filing Date'] ?? ''));
    if (reports[0]) latestReport = `${reports[0].Type} ${reports[0]['Filing Date']}`;
  }

  const officeLine = [office.Address, office['Address 2'], office['City, State, Zip']].filter(Boolean).join(', ');
  return {
    entityNumber: summary['Business No.'] ?? best.number,
    legalName: summary['Legal Name'] ?? best.legalName,
    status: summary.Status ?? best.status,
    registeredAgent: agent['Full Name'] || null,
    principalOffice: officeLine || null,
    officers,
    latestReport,
  };
}

// ---------- Kansas (AWS WAF "confirm you are human" puzzle before the form) ----------

const KS_SEARCH_URL = 'https://www.sos.ks.gov/eforms/BusinessEntity/Search.aspx';
const KS_PROFILE_DIR = './.browser-session-ks';
const OPERATOR_WAIT_MS = 10 * 60_000;

class KansasSession {
  private context: BrowserContext | null = null;
  private headed = false;

  private async launch(headless: boolean): Promise<Page> {
    await closeQuietly(this.context, 'Kansas browser');
    this.context = await chromium.launchPersistentContext(KS_PROFILE_DIR, {
      headless,
      userAgent: WIN11_CHROME_UA,
      viewport: { width: 1366, height: 900 },
    });
    await this.context.addInitScript(NAME_SHIM);
    this.context.setDefaultTimeout(NAV_TIMEOUT_MS);
    this.headed = !headless;
    return this.context.pages()[0] ?? (await this.context.newPage());
  }

  private static async hasCaptcha(page: Page): Promise<boolean> {
    if ((await page.locator('#captcha-container, #amzn-captcha-verify-button').count()) > 0) return true;
    return /confirm you are human|human verification/i.test(await page.title());
  }

  /** Opens the search page, switching to a visible window and waiting for the operator if the puzzle appears. */
  async searchPage(): Promise<Page> {
    let page = this.context ? (this.context.pages()[0] ?? (await this.context.newPage())) : await this.launch(true);
    await page.goto(KS_SEARCH_URL, { waitUntil: 'domcontentloaded' });
    if (!(await KansasSession.hasCaptcha(page))) return page;
    if (!this.headed) {
      logger.info('Kansas SOS puzzle detected; reopening the persistent session in a visible window');
      page = await this.launch(false);
      await page.goto(KS_SEARCH_URL, { waitUntil: 'domcontentloaded' });
      if (!(await KansasSession.hasCaptcha(page))) return page;
    }
    const deadline = Date.now() + OPERATOR_WAIT_MS;
    let lastBell = 0;
    while (await KansasSession.hasCaptcha(page)) {
      if (Date.now() > deadline) throw new Error('timed out waiting for the operator to solve the Kansas SOS puzzle');
      if (Date.now() - lastBell > 30_000) {
        process.stdout.write('\x07');
        logger.warn('ACTION NEEDED: solve the Kansas SOS puzzle in the browser window and click Confirm. The run resumes automatically.');
        lastBell = Date.now();
      }
      await sleep(2_000);
    }
    await page.waitForLoadState('domcontentloaded');
    logger.info('Kansas SOS puzzle cleared; reusing this session for remaining Kansas lookups');
    return page;
  }

  async close(): Promise<void> {
    await closeQuietly(this.context, 'Kansas browser');
    this.context = null;
  }
}

/** Value printed after a label in page text ("Resident Agent: JOHN DOE" or label and value on separate lines). */
function valueAfterLabel(text: string, label: RegExp): string | null {
  const m = new RegExp(`(?:${label.source})\\s*:?[ \\t]*\\n?[ \\t]*([^\\n]+)`, 'i').exec(text);
  return m?.[1] ? cellText(m[1]) : null;
}

// shortcut: Kansas selectors are label-based guesses because the WAF puzzle blocks unattended inspection; confirm them on the first supervised KS run.
async function kansasLookup(session: KansasSession, lead: LeadRow): Promise<SosRecord | null> {
  const term = sosSearchTerm(lead.normalized_name);
  if (!term) return null;
  const page = await session.searchPage();

  const nameInput = page.getByLabel(/business (?:entity )?name|entity name/i).first();
  const input = (await nameInput.count()) > 0 ? nameInput : page.locator('input[type="text"][id*="Name" i]').first();
  await input.fill(term);
  const button = page.getByRole('button', { name: /^\s*search\s*$/i }).first();
  await ((await button.count()) > 0 ? button : page.locator('input[type="submit"][value*="Search" i]').first()).click();
  await page.waitForLoadState('domcontentloaded');
  await sleep(1_500);

  const $ = cheerio.load(await page.content());
  const rows = $('table')
    .toArray()
    .flatMap((t) => (/name/i.test($(t).find('th').text()) ? gridRows($, $(t)) : []));
  const links = new Map<string, string>();
  $('table a[href]').each((_, a) => {
    links.set(cellText($(a).closest('tr').text()), $(a).attr('href') ?? '');
  });
  const scored = rows
    .map((r) => {
      const name = Object.entries(r).find(([k]) => /name/i.test(k))?.[1] ?? '';
      const status = Object.entries(r).find(([k]) => /status/i.test(k))?.[1] ?? '';
      const rowText = cellText(Object.values(r).join(' '));
      const href = [...links.entries()].find(([text]) => text.includes(name))?.[1];
      return { name, status, rowText, href, score: nameScore(lead.normalized_name, name) };
    })
    .filter((r) => r.href && r.score >= MIN_NAME_SCORE && !/inactive|forfeit|dissolved|withdrawn/i.test(r.status))
    .sort((a, b) => b.score - a.score);
  const best = scored[0];
  if (!best?.href) return null;

  await page.goto(new URL(best.href, page.url()).href, { waitUntil: 'domcontentloaded' });
  const text = await page.locator('body').innerText();
  const officerRe = /\b(President|Vice President|Secretary|Treasurer|Director|Member|Manager|Owner|Officer|Partner)\b[:\s]+([A-Z][A-Za-z.'-]+(?:\s+[A-Z][A-Za-z.'-]+){1,3})/g;
  const officers = Array.from(text.matchAll(officerRe), (m) => ({ name: cellText(m[2] ?? ''), title: m[1] ?? null })).filter((o) => looksLikePerson(o.name));

  return {
    entityNumber: valueAfterLabel(text, /Business Entity ID(?: Number)?/) ?? '',
    legalName: valueAfterLabel(text, /Business (?:Entity )?Name/) ?? best.name,
    status: valueAfterLabel(text, /Current Status|Status/) ?? best.status,
    registeredAgent: valueAfterLabel(text, /Resident Agent(?: Name)?|Registered Agent(?: Name)?/),
    principalOffice: valueAfterLabel(text, /Principal Office(?: Address)?/),
    officers,
    latestReport: valueAfterLabel(text, /Last Annual Report(?: Filed)?|Annual Report(?: Filed)?/),
  };
}

// ---------- owner selection ----------

function websiteOwner(lead: LeadRow): string | null {
  if (!lead.audit_raw_json) return null;
  try {
    const parsed = AuditRawSchema.pick({ websiteOwnerName: true }).safeParse(JSON.parse(lead.audit_raw_json));
    return parsed.success ? parsed.data.websiteOwnerName : null;
  } catch {
    return null;
  }
}

/** Human registered agent, else best officer; commercial agents are never used as the owner. */
export function pickSosOwner(sos: SosRecord): OwnerPick | null {
  const agent = sos.registeredAgent;
  if (agent && !isCommercialAgent(agent) && looksLikePerson(agent)) {
    return { name: agent, role: 'Registered Agent', source: 'sos_registered_agent' };
  }
  const people = sos.officers.filter((o) => looksLikePerson(o.name) && !isCommercialAgent(o.name));
  const officer = people.find((o) => OWNER_TITLES.test(o.title ?? '')) ?? people[0];
  return officer ? { name: officer.name, role: officer.title ?? 'Officer', source: 'sos_officer' } : null;
}

function persist(lead: LeadRow, owner: OwnerPick | null, sos: SosRecord | null): void {
  const split = owner ? splitPersonName(owner.name) : null;
  updateLead(lead.id, {
    status: 'ENRICHED',
    failure_reason: null,
    sos_entity_number: sos?.entityNumber || null,
    sos_status: sos ? [sos.status, sos.latestReport && `last report: ${sos.latestReport}`].filter(Boolean).join('; ') : null,
    sos_registered_agent: sos?.registeredAgent ?? null,
    sos_officer_name: sos?.officers[0]?.name ?? null,
    owner_first_name: split?.first ?? null,
    owner_last_name: split?.last ?? null,
    owner_role: split ? owner!.role : null,
    owner_source: split ? owner!.source : null,
  }, lead.status); // skipped, sent or changed in the app while the lookup ran: leave it as the operator left it
  logger.info(
    { id: lead.id, name: lead.business_name, owner: split ? `${split.first} ${split.last ?? ''}`.trim() : null, source: split ? owner!.source : null },
    'enriched',
  );
}

export async function runEnrichment(args: EnrichArgs): Promise<{ enriched: number; deferred: number }> {
  const leads = getLeadsByStatus('AUDITED', args.state);
  logger.info({ leads: leads.length, state: args.state ?? 'all' }, 'enrichment started');
  let browser: Browser | null = null;
  let iowaPage: Page | null = null;
  const kansas = new KansasSession();
  let enriched = 0;
  let deferred = 0;
  try {
    for (const lead of leads) {
      try {
        const fromSite = websiteOwner(lead);
        if (fromSite) {
          persist(lead, { name: fromSite, role: 'Owner (named on website)', source: 'website' }, null);
          enriched++;
          continue;
        }
        if (args.skipRegistry) {
          persist(lead, null, null); // no owner name: verify falls back to emails on their site and office@/info@/owner@
          enriched++;
          continue;
        }
        let sos: SosRecord | null = null;
        if (lead.state === 'IA') {
          if (!iowaPage) {
            browser = await launchBrowser();
            iowaPage = await (await newDesktopContext(browser)).newPage();
          }
          const page = iowaPage;
          sos = await withRetry(`Iowa SOS lookup "${lead.business_name}"`, () => iowaLookup(page, lead), { attempts: 2, baseDelayMs: 3_000 });
        } else if (lead.state === 'KS') {
          sos = await withRetry(`Kansas SOS lookup "${lead.business_name}"`, () => kansasLookup(kansas, lead), { attempts: 2, baseDelayMs: 3_000 });
        }
        if (lead.state === 'IA' || lead.state === 'KS') {
          if (!sos) logger.info({ id: lead.id, name: lead.business_name }, 'no confident Secretary of State match');
          await sleep(jitter(1_500, 3_500)); // stay gentle with state servers
        }
        persist(lead, sos ? pickSosOwner(sos) : null, sos);
        enriched++;
      } catch (err) {
        // Lookup errors are usually transient: keep the lead AUDITED so the next run retries it.
        deferred++;
        updateLead(lead.id, { failure_reason: `enrich: ${errMsg(err)}` }, lead.status);
        logger.error({ id: lead.id, name: lead.business_name, err: errMsg(err) }, 'enrichment failed; will retry next run');
      }
    }
  } finally {
    await kansas.close();
    await closeQuietly(browser, 'browser');
  }
  logger.info({ enriched, deferred }, 'enrichment finished');
  return { enriched, deferred };
}
