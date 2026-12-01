import type { Page } from 'playwright';
import { z } from 'zod';
import { addToCallList, insertLead, isPhoneBlocked, leadNameExists } from '../db/client';
import { NO_WEBSITE_FLAW } from '../types/lead';
import { closeQuietly, launchBrowser, newDesktopContext } from '../utils/browser';
import { errMsg, jitter, logger, sleep, withRetry } from '../utils/logger';
import { buildDedupeKey, extractRootDomain, normalizeBusinessName, parseUsAddress } from '../utils/normalizer';

/** "HVAC, Plumbing" -> ["HVAC", "Plumbing"]; every type is searched in every location. */
const commaList = (max: number) =>
  z
    .string()
    .transform((s) => [...new Set(s.split(',').map((x) => x.trim()).filter(Boolean))])
    .pipe(z.array(z.string()).min(1).max(max));

export const DiscoverArgsSchema = z.object({
  niche: commaList(40), // the search form offers 28 and takes more typed in: every one of them may be ticked at once
  location: commaList(10), // towns or a county ("Page County"); Google Maps understands both
  state: z
    .string()
    .trim()
    .length(2)
    .transform((s) => s.toUpperCase()),
  limit: z.coerce.number().int().positive().max(500), // per search
  minReviews: z.coerce.number().int().min(0).default(0),
  minRating: z.coerce.number().min(0).max(5).default(0),
  storefront: z.boolean().default(false),
  // Finding businesses to phone: those with a number go to the call list, either only the ones with no website of their own or all of them.
  calls: z.enum(['no-website', 'all']).optional(),
});
export type DiscoverArgs = z.infer<typeof DiscoverArgsSchema>;
type Search = Omit<DiscoverArgs, 'niche' | 'location'> & { niche: string; location: string };

export interface DiscoveryResult {
  found: number;
  inserted: number;
  duplicates: number;
  alreadyKnown: number;
  filtered: number;
  failed: number;
}

/** A street address ("120 Main St, ..."). Service-area businesses hide theirs on Maps or show only the town. */
export const hasStreetAddress = (address: string | null) => (address ?? '').split(',').some((part) => /^\s*\d+[a-z]?\s+\S/i.test(part));

/** Listings below the review/rating floor, or without a street address when storefront is on, are not stored. A missing rating fails any floor above 0. */
export function meetsFilters(
  lead: { google_rating: number | null; google_review_count: number; address: string | null },
  f: { minReviews: number; minRating: number; storefront: boolean },
): boolean {
  return (
    lead.google_review_count >= f.minReviews &&
    (f.minRating === 0 || (lead.google_rating ?? 0) >= f.minRating) &&
    (!f.storefront || hasStreetAddress(lead.address))
  );
}

// Selectors verified against live Google Maps (Nov 2026).
const CARD = 'div[role="feed"] a.hfpxzc[href*="/maps/place/"]';
const END_OF_LIST = /reached the end of the list/i;
const MAX_STAGNANT_SCROLLS = 8;

const ListingSchema = z.object({
  address: z.string().nullable(),
  phone: z.string().nullable(),
  website: z.string().nullable(),
  rating: z.string().nullable(),
  reviews: z.string().nullable(),
});
type Listing = z.infer<typeof ListingSchema>;

export async function runDiscovery(args: DiscoverArgs): Promise<DiscoveryResult> {
  const result: DiscoveryResult = { found: 0, inserted: 0, duplicates: 0, alreadyKnown: 0, filtered: 0, failed: 0 };
  const total = args.niche.length * args.location.length;
  logger.info({ types: args.niche, area: args.location, searches: total, perSearch: args.limit }, 'discovery started');

  const browser = await launchBrowser();
  try {
    let n = 0;
    for (const location of args.location) {
      for (const niche of args.niche) {
        logger.info(`search ${++n} of ${total}: ${niche} in ${location}, ${args.state}`);
        // Fresh tab per search: a reused one keeps the last place panel, and listing clicks then miss.
        const context = await newDesktopContext(browser);
        try {
          await searchOnce(await context.newPage(), { ...args, niche, location }, result);
        } catch (err) {
          result.failed++; // one bad search shouldn't stop the rest
          logger.error({ niche, location, err: errMsg(err) }, 'search failed; moving to the next one');
        } finally {
          await closeQuietly(context, 'search tab');
        }
      }
    }
  } finally {
    await closeQuietly(browser, 'browser');
  }
  logger.info(result, 'discovery finished');
  return result;
}

/** Whether a listing belongs on the call list: a real number (toll-free ones reach a call centre or a booking service), not blocked, and no website of its own when only those are wanted. */
function callTarget(lead: { phone?: string | null; root_domain?: string | null }, mode: 'no-website' | 'all'): boolean {
  if (!lead.phone || isPhoneBlocked(lead.phone)) return false;
  if (/^\(?8(00|33|44|55|66|77|88)\)?/.test(lead.phone.replace(/^\+?1[\s.-]?/, ''))) return false;
  return mode === 'all' || !lead.root_domain;
}

async function searchOnce(page: Page, s: Search, result: DiscoveryResult): Promise<void> {
  await openSearch(page, `${s.niche} in ${s.location}, ${s.state}`);
  const singlePlace = (await page.locator('div[role="feed"]').count()) === 0;
  const names = singlePlace ? await currentPlaceName(page) : await scrollFeed(page, s.limit);
  result.found += names.length;
  logger.info({ cards: names.length }, 'listing cards collected');

  for (const [i, name] of names.entries()) {
    if (!name) continue;
    const normalized = normalizeBusinessName(name) || name.toUpperCase();
    if (leadNameExists(normalized, s.niche, s.state)) {
      result.alreadyKnown++;
      logger.info({ name }, 'already in database from an earlier run, not re-opening');
      continue;
    }
    try {
      const listing = await withRetry(`listing "${name}"`, async () => {
        if (!singlePlace) await page.locator(CARD).nth(i).click();
        return readListing(page, name);
      }, { attempts: 2 });
      const lead = toNewLead(name, normalized, listing, s);
      if (!meetsFilters(lead, s)) {
        result.filtered++;
        logger.info({ name, rating: lead.google_rating, reviews: lead.google_review_count, address: lead.address }, 'does not meet your filters (reviews, rating or storefront), not saved');
      } else if (s.calls && !callTarget(lead, s.calls)) {
        // A search for the call list only ever adds to the call list: anything else is left for an email search to find.
        result.filtered++;
        logger.info({ name, website: listing.website, phone: lead.phone }, 'not one to call (has a website, or no usable number), not saved');
      } else if (insertLead(lead)) {
        result.inserted++;
        const toCall = Boolean(s.calls) && addToCallList(lead.dedupe_key);
        logger.info({ name, website: listing.website, phone: lead.phone }, toCall ? 'inserted new lead on the call list' : 'inserted new lead');
      } else {
        result.duplicates++;
        logger.info({ name }, 'duplicate skipped (dedupe_key exists)');
      }
    } catch (err) {
      result.failed++;
      logger.error({ name, err: errMsg(err) }, 'failed to read listing');
    }
    await sleep(jitter(800, 1600));
  }
}

async function openSearch(page: Page, query: string): Promise<void> {
  await withRetry('open Google Maps search', async () => {
    await page.goto('https://www.google.com/maps?hl=en', { waitUntil: 'domcontentloaded' });
    if (page.url().includes('consent.google.')) {
      // EU-style consent wall: pick the privacy-preserving option.
      await page.getByRole('button', { name: /reject all/i }).first().click();
      await page.waitForURL(/google\.[a-z.]+\/maps/, { timeout: 15_000 });
    }
    const box = page.locator('input[name="q"]').first();
    await box.waitFor({ state: 'visible' });
    await box.fill(query);
    await box.press('Enter');
    // A list of results renders a feed; an exact single match opens the place panel directly.
    await Promise.any([
      page.locator('div[role="feed"]').waitFor({ timeout: 20_000 }),
      page.locator('div[role="main"] h1').first().waitFor({ timeout: 20_000 }),
    ]).catch(() => {
      throw new Error('Google Maps showed neither a results feed nor a place panel');
    });
  });
}

async function currentPlaceName(page: Page): Promise<string[]> {
  const name = (await page.locator('div[role="main"] h1').first().textContent())?.trim();
  return name ? [name] : [];
}

async function scrollFeed(page: Page, limit: number): Promise<string[]> {
  const feed = page.locator('div[role="feed"]');
  let lastCount = -1;
  let stagnant = 0;
  for (;;) {
    const count = await page.locator(CARD).count();
    if (count >= limit) break;
    if ((await feed.getByText(END_OF_LIST).count()) > 0) {
      logger.info({ count }, 'reached the end of the Google Maps list');
      break;
    }
    stagnant = count === lastCount ? stagnant + 1 : 0;
    if (stagnant >= MAX_STAGNANT_SCROLLS) {
      logger.warn({ count }, 'feed stopped growing; continuing with the cards loaded so far');
      break;
    }
    lastCount = count;
    await feed.evaluate((el) => el.scrollBy(0, el.clientHeight));
    await sleep(jitter(1500, 2800));
  }
  // Unfiltered so index i still matches page.locator(CARD).nth(i); blank labels are skipped by the caller.
  const labels = await page.locator(CARD).evaluateAll((els) => els.map((e) => (e.getAttribute('aria-label') ?? '').trim()));
  return labels.slice(0, limit);
}

async function readListing(page: Page, name: string): Promise<Listing> {
  await page.waitForFunction(
    (n) => Array.from(document.querySelectorAll('div[role="main"] h1')).some((h) => (h.textContent ?? '').replace(/\s+/g, ' ').trim() === n),
    name.replace(/\s+/g, ' '),
    { timeout: 12_000 },
  );
  await sleep(700); // address/phone/site action buttons render just after the title
  const raw = await page.evaluate((n) => {
    const h1 = Array.from(document.querySelectorAll('div[role="main"] h1')).find((h) => (h.textContent ?? '').replace(/\s+/g, ' ').trim() === n);
    const panel: ParentNode = h1?.closest('div[role="main"]') ?? document;
    const attr = (sel: string, a: string) => panel.querySelector(sel)?.getAttribute(a)?.trim() ?? null;
    const phoneLabel = attr('button[data-item-id^="phone:tel:"]', 'aria-label');
    return {
      address: attr('button[data-item-id="address"]', 'aria-label')?.replace(/^Address:\s*/i, '') ?? null,
      phone: phoneLabel?.replace(/^Phone:\s*/i, '') ?? attr('button[data-item-id^="phone:tel:"]', 'data-item-id')?.replace('phone:tel:', '') ?? null,
      website: (panel.querySelector('a[data-item-id="authority"]') as HTMLAnchorElement | null)?.href ?? null,
      rating: attr('span[role="img"][aria-label*="star" i]', 'aria-label') ?? panel.querySelector('div.F7nice span[aria-hidden="true"]')?.textContent ?? null,
      reviews: attr('div.F7nice span[aria-label*="review" i]', 'aria-label') ?? attr('span[aria-label*="review" i]', 'aria-label'),
    };
  }, name.replace(/\s+/g, ' '));
  return ListingSchema.parse(raw);
}

function unwrapGoogleRedirect(href: string | null): string | null {
  if (!href) return null;
  try {
    const u = new URL(href);
    return /(^|\.)google\.[a-z.]+$/.test(u.hostname) && u.pathname === '/url' ? (u.searchParams.get('q') ?? href) : href;
  } catch {
    return null;
  }
}

function toNewLead(name: string, normalized: string, listing: Listing, args: Search) {
  const website = unwrapGoogleRedirect(listing.website);
  const root = extractRootDomain(website);
  const addr = parseUsAddress(listing.address);
  const rating = listing.rating ? Number.parseFloat(listing.rating.replace(',', '.')) : Number.NaN;
  const reviews = listing.reviews ? Number.parseInt(listing.reviews.replace(/[^\d]/g, ''), 10) : Number.NaN;
  return {
    dedupe_key: buildDedupeKey(root, normalized, listing.phone),
    business_name: name,
    normalized_name: normalized,
    niche: args.niche,
    address: listing.address,
    city: addr.city ?? args.location,
    state: addr.state ?? args.state,
    zip: addr.zip,
    phone: listing.phone,
    website_url: website,
    root_domain: root,
    google_rating: Number.isFinite(rating) ? rating : null,
    google_review_count: Number.isFinite(reviews) ? reviews : 0,
    audit_primary_flaw: root ? null : NO_WEBSITE_FLAW,
  };
}
