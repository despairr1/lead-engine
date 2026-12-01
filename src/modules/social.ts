// Where a small business publishes its email address when its website does not: its Facebook page. The page is the one
// its Google listing or its own website links to, read as any visitor without an account sees it. Nothing is searched
// for or guessed, and a page that asks for a log-in is left alone.
import type { BrowserContext } from 'playwright';
import type { LeadRow } from '../types/lead';
import { sleep } from '../utils/logger';
import { extractRootDomain, normalizeBusinessName, notAVendor, phoneDigits } from '../utils/normalizer';
import { cleanEmails } from './audit';

// First path segments that are Facebook's own pages or a site builder's, not a business's.
const NOT_A_PAGE = /^(?:sharer(?:\.php)?|share\.php|tr|plugins|dialog|login(?:\.php)?|l\.php|2008|groups|events|watch|hashtag|policies|help|privacy|business|marketplace|squarespace|wix|godaddy|weebly|wordpress|shopify)$/i;

/** A link to a business's Facebook page in one plain form, or null for share buttons, tracking pixels and the like. */
export function facebookPageUrl(href: string | null | undefined): string | null {
  let u: URL;
  try {
    u = new URL(href ?? '');
  } catch {
    return null;
  }
  if (!/(?:^|\.)(?:facebook|fb)\.com$/i.test(u.hostname)) return null;
  const parts = u.pathname.split('/').filter(Boolean);
  const first = parts[0] ?? '';
  if (first === 'profile.php') {
    const id = u.searchParams.get('id') ?? '';
    return /^\d+$/.test(id) ? `https://www.facebook.com/profile.php?id=${id}` : null;
  }
  if (first === 'share') return parts[1] ? `https://www.facebook.com/share/${parts[1]}/` : null; // a shared link forwards to the page
  if (!first || NOT_A_PAGE.test(first)) return null;
  const keep = /^(?:people|pages|p)$/i.test(first) ? 3 : 1; // /people/<name>/<id>
  return `https://www.facebook.com/${parts.slice(0, keep).join('/')}`;
}

// Words too common in business names to tell one business's page from another's.
const COMMON = /^(?:RESTAURANT|CAFE|COFFEE|BAKERY|KITCHEN|GRILL|PAINTING|PAINTERS|CLEANING|SERVICES?|FITNESS|BOUTIQUE|SALON|SHOP|STORE|HOUSE|HOME|COMPANY|CONSTRUCTION|ROOFING|PLUMBING|HEATING|WICHITA|KANSAS|IOWA)$/;

/**
 * True when a Facebook page is this business's: it shows the same phone number, or its name near the top (one distinctive
 * word of six letters or more, or two shorter ones: "WEST" alone also matches the designer "West Media").
 */
export function samePlace(lead: Pick<LeadRow, 'business_name' | 'phone'>, pageText: string): boolean {
  const phone = phoneDigits(lead.phone);
  if (phone.length === 10 && pageText.replace(/\D/g, '').includes(phone)) return true;
  const top = ` ${normalizeBusinessName(pageText.slice(0, 400))} `;
  const shared = normalizeBusinessName(lead.business_name).split(' ').filter((w) => w.length >= 4 && !COMMON.test(w) && top.includes(` ${w} `));
  return shared.length >= 2 || shared.some((w) => w.length >= 6);
}

/**
 * The page's own contact block ("Intro": what it is, address, phone, email), without the posts under it. An address in a
 * post or a comment may be anyone's. Empty when the page shows no such block (not public, or a layout we do not know).
 */
export function introBlock(pageText: string): string {
  const start = pageText.indexOf('\nIntro\n');
  if (start < 0) return '';
  const end = pageText.indexOf('\nPhotos\n', start);
  return pageText.slice(start, end > 0 ? end : start + 1_200);
}

const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*\.[a-zA-Z]{2,}/g;

/** The addresses a business shows on its Facebook page, and which page that was. Empty when it has no page, shows none, or the page is not public. */
export async function facebookEmails(context: BrowserContext, lead: Pick<LeadRow, 'website_url' | 'business_name' | 'phone'>): Promise<{ emails: string[]; page: string | null }> {
  const none = { emails: [], page: null };
  const listed = facebookPageUrl(lead.website_url); // the Google listing itself points at the page
  if (!listed && !extractRootDomain(lead.website_url)) return none;
  const page = await context.newPage();
  try {
    let links = listed ? [listed] : [];
    if (!listed) {
      await page.goto(lead.website_url!, { waitUntil: 'domcontentloaded' });
      await sleep(1_500);
      const hrefs = await page.$$eval('a[href*="facebook.com"], a[href*="fb.com"]', (as) => as.map((a) => (a as HTMLAnchorElement).href));
      links = [...new Set(hrefs.map(facebookPageUrl).filter((l): l is string => l !== null))].slice(0, 2);
    }
    for (const link of links) {
      await page.goto(link, { waitUntil: 'domcontentloaded' });
      await sleep(2_500);
      if (/\/(?:login|checkpoint)/.test(new URL(page.url()).pathname)) continue; // Facebook wants a log-in: not ours to give
      const text = await page.evaluate(() => document.body.innerText);
      // A link on a website may be its designer's or a template's page, so the page has to look like this business.
      if (!listed && !samePlace(lead, text)) continue;
      const emails = cleanEmails(notAVendor(introBlock(text).match(EMAIL_RE) ?? []));
      if (emails.length > 0) return { emails, page: link };
    }
    return none;
  } finally {
    await page.close().catch(() => undefined);
  }
}
