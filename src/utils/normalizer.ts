import { createHash } from 'node:crypto';

// Periods are stripped before matching, so " L.L.C." and " INC." arrive here as " LLC" and " INC".
const TRAILING_DESIGNATOR = /\s+(?:LLC|INC|CORP|CORPORATION|CO|COMPANY|LTD)$/;

/** Uppercase, strip punctuation, drop a leading article and any trailing corporate designators. */
export function normalizeBusinessName(raw: string): string {
  let s = raw
    .toUpperCase()
    .replace(/['’.]/g, '') // BOB'S -> BOBS, L.L.C. -> LLC
    .replace(/[^A-Z0-9\s]/g, ' ') // & , - / ( ) become word breaks
    .replace(/\s+/g, ' ')
    .trim();
  // Lookahead keeps "A 1 PLUMBING" (from "A-1") intact.
  s = s.replace(/^(?:THE|AN|A)\s+(?=[A-Z])/, '');
  while (TRAILING_DESIGNATOR.test(s)) s = s.replace(TRAILING_DESIGNATOR, '');
  return s;
}

// Booking, ordering and site-builder companies put their own support address on the pages they host for a business.
const VENDOR_MAIL = /@(?:[a-z0-9-]+\.)*(vagaro|wix|wixsite|squarespace|godaddy|toasttab|squareup|square|opentable|resy|doordash|grubhub|ubereats|uber|yelp|facebook|google|shopify|mailchimp|wordpress|weebly|calendly|mindbody|mindbodyonline|booksy|fresha|glossgenius|schedulicity|jobber|housecallpro|servicetitan|clover|chownow|popmenu|getbento|cloudflare|sentry)\.(com|net|io|site|co)$/i;

/** Email addresses minus those of a vendor hosting the page they were found on ("safeguarding@vagaro.com" is not the salon). */
export const notAVendor = (list: string[]) => list.filter((e) => !VENDOR_MAIL.test(e.trim()));

/** Social, review and directory hosts: a link here means the business has no standalone site. */
const DIRECTORY_DOMAINS = new Set([
  'facebook.com', 'fb.com', 'fb.me', 'instagram.com', 'twitter.com', 'x.com', 'linkedin.com', 'tiktok.com',
  'youtube.com', 'pinterest.com', 'yelp.com', 'yellowpages.com', 'bbb.org', 'linktr.ee', 'google.com',
  'g.page', 'goo.gl', 'nextdoor.com', 'angi.com', 'angieslist.com', 'homeadvisor.com', 'thumbtack.com',
  'houzz.com', 'porch.com', 'mapquest.com', 'manta.com', 'superpages.com', 'tripadvisor.com', 'foursquare.com',
  'chamberofcommerce.com', 'alignable.com', 'buildzoom.com', 'bing.com', 'apple.com',
  // Booking, ordering and marketplace pages: the business's page there is the vendor's site, not its own.
  'vagaro.com', 'booksy.com', 'fresha.com', 'styleseat.com', 'schedulicity.com', 'glossgenius.com', 'mindbodyonline.com',
  'toasttab.com', 'opentable.com', 'resy.com', 'doordash.com', 'grubhub.com', 'ubereats.com', 'chownow.com', 'order.online',
  'squareup.com', 'clover.com', 'etsy.com', 'amazon.com', 'ebay.com',
]);

/** Free-builder hosts where each subdomain is a different business, so the full host is the identity. */
const HOSTED_PLATFORMS = new Set([
  'wixsite.com', 'godaddysites.com', 'square.site', 'weebly.com', 'wordpress.com', 'squarespace.com',
  'myshopify.com', 'business.site', 'webflow.io', 'carrd.co', 'mystrikingly.com', 'site123.me', 'jimdosite.com',
]);

// shortcut: hand-picked multi-part suffixes instead of the full Public Suffix List; add a PSL package if non-US leads appear.
const MULTI_PART_SUFFIXES = new Set(['co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'com.au', 'net.au', 'co.nz', 'co.za', 'com.br', 'com.mx', 'co.jp', 'co.in']);

/** Lowercase registrable domain of a URL, or null for invalid URLs and social/directory links. */
export function extractRootDomain(url: string | null | undefined): string | null {
  if (!url) return null;
  let host: string;
  try {
    host = new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`).hostname.toLowerCase();
  } catch {
    return null;
  }
  host = host.replace(/^www\d*\./, '').replace(/\.$/, '');
  if (!host.includes('.') || /^[\d.]+$/.test(host) || host.startsWith('[')) return null;
  const labels = host.split('.');
  const take = MULTI_PART_SUFFIXES.has(labels.slice(-2).join('.')) ? 3 : 2;
  const registrable = labels.slice(-take).join('.');
  if (DIRECTORY_DOMAINS.has(registrable)) return null;
  if (HOSTED_PLATFORMS.has(registrable)) return labels.length > take ? host : null;
  return registrable;
}

/** Digits only; a leading US country code is dropped so "+1 712..." and "(712)..." match. */
export function phoneDigits(phone: string | null | undefined): string {
  const d = (phone ?? '').replace(/\D/g, '');
  return d.length === 11 && d.startsWith('1') ? d.slice(1) : d;
}

/** root_domain when known, otherwise sha256(normalized_name + digits-only phone). */
export function buildDedupeKey(rootDomain: string | null, normalizedName: string, phone: string | null): string {
  return rootDomain ?? createHash('sha256').update(normalizedName + phoneDigits(phone)).digest('hex');
}

/** Parses "123 Main St, Clarinda, IA 51632" (optionally ending ", United States"). */
export function parseUsAddress(address: string | null): { city: string | null; state: string | null; zip: string | null } {
  const m = address
    ? /(?:^|,)\s*([^,]+?),\s*([A-Z]{2})\s+(\d{5})(?:-\d{4})?(?:,\s*(?:USA|United States))?\s*$/.exec(address.trim())
    : null;
  return { city: m?.[1]?.trim() ?? null, state: m?.[2] ?? null, zip: m?.[3] ?? null };
}

/** Splits "LAST, FIRST M" or "First M Last" into title-cased first/last, ignoring titles and suffixes. */
export function splitPersonName(raw: string): { first: string; last: string | null } | null {
  const title = (w: string) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
  const clean = raw.replace(/\s+/g, ' ').trim();
  let parts: string[];
  if (clean.includes(',')) {
    const [last = '', rest = ''] = clean.split(',', 2);
    parts = [...rest.trim().split(' '), last.trim()];
  } else {
    parts = clean.split(' ');
  }
  parts = parts
    .map((p) => p.replace(/[^A-Za-z'-]/g, ''))
    .filter((p) => p.length > 0 && !/^(?:MR|MRS|MS|DR|JR|SR|II|III|IV)$/i.test(p));
  const first = parts[0];
  if (!first || first.length < 2) return null;
  const last = parts.length > 1 ? parts[parts.length - 1]! : null;
  return { first: title(first), last: last ? title(last) : null };
}
