import fs from 'node:fs';
import OpenAI from 'openai';
import type { Browser, BrowserContext, Page, Response } from 'playwright';
import { z } from 'zod';
import { SEND_IN_PROGRESS, getLeadsByStatus, requeueSkipped, updateLead } from '../db/client';
import { NO_WEBSITE_FLAW, type AuditRaw, type LeadRow, type LeadStatus } from '../types/lead';
import { NAV_TIMEOUT_MS, WIN11_CHROME_UA, closePlainBrowser, closeQuietly, launchBrowser, newDesktopContext, newPhoneContext } from '../utils/browser';
import { isFatalLlmError, llmClient, llmUnavailable, requireLlm } from '../utils/llm';
import { errMsg, logger, sleep, withRetry } from '../utils/logger';
import { extractRootDomain, notAVendor } from '../utils/normalizer';
import { screenshotDir, screenshotPath } from '../utils/screens';
import { CALL_DRIVEN, expectedFeatures, firstScreenShowsSomething, plausibleOwner, reviewSite } from './siteReview';
import { FIRST_SCREEN_FINDING, UsabilitySchema, collectUsability, usabilityFindings, type Usability } from './usability';

export const AuditArgsSchema = z.object({
  concurrency: z.coerce.number().int().min(1).max(8).default(2),
  recheckSkipped: z.boolean().default(false),
  reaudit: z.boolean().default(false),
});
export type AuditArgs = z.infer<typeof AuditArgsSchema>;

const SETTLE_MS = 2_500;
const MAX_LINKS_CHECKED = 15;
const MAX_CONTACT_PAGES = 3;
const MAX_KEY_PAGES = 2; // menu, ordering, services, booking pages: what the AI review needs to see (keyRe in collectPageMetrics)
const PAGE_TEXT_CHARS = 3_500;
// Statuses a re-audit refreshes without losing the owner and email work already done; SENT is never touched.
const REAUDIT_STATUSES: LeadStatus[] = ['DISCOVERED', 'AUDITED', 'ENRICHED', 'VERIFIED', 'PITCHED'];
const SLOW_LOAD_MS = 6_000; // one measurement from one connection: only a clearly slow page is called slow
const OVERFLOW_PX = 24; // a few stray pixels are invisible; this much sideways scroll is not
const SLOW_TTFB_MS = 1_800;
const STALE_COPYRIGHT_YEAR = 2023;
const FEW_REVIEWS = 25;
const LEAD_DEADLINE_MS = 180_000; // one site may not hold a worker longer than this (a page stuck in a script loop would otherwise hang the run)
export const NO_FLAW_REASON = 'audit: no pitchable website flaw found';
export const CHAIN_REASON = 'audit: looks like a chain, franchise or dealership, not a prospect for a local firm';
export const BLOCKED_REASON = 'audit: their site refuses automated checks, so nothing can be claimed about it';
export const REDIRECT_REASON = 'audit: their web address forwards to another site, so their own site could not be checked';
// What a site answers to a robot, not to a visitor: bot protection, rate limits, maintenance pages. Never a finding.
const BOT_BLOCK = [401, 403, 429, 503];

const CHAIN_BRANDS =
  /\b(aspen dental|heartland dental|comfort dental|western dental|great clips|supercuts|sport clips|fantastic sams|cost cutters|jiffy lube|midas|meineke|firestone|goodyear|pep boys|valvoline|take 5|discount tire|big o tires|safelite|starbucks|dunkin|scooter's|panera|mcdonald|subway|chick-fil-a|olive garden|applebee|chili's|ihop|denny's|domino's|pizza hut|papa john|little caesars|roto-rooter|mr\.? rooter|one hour heating|service experts|terminix|orkin|trugreen|molly maid|merry maids|servpro|orangetheory|planet fitness|anytime fitness|petsmart|petco|banfield|walmart|target|home depot|lowe's|h&r block|state farm|allstate)\b/i;
const CAR_MAKES = /\b(ford|chevrolet|chevy|toyota|honda|subaru|nissan|hyundai|kia|dodge|jeep|chrysler|ram|bmw|mercedes|lexus|acura|infiniti|cadillac|buick|gmc|volkswagen|mazda|volvo|audi)\b/i;

/** National chains, franchises and car dealerships: they have a head office that owns the website, so a local firm's email goes nowhere. */
export function looksLikeChain(name: string, niche: string): boolean {
  if (CHAIN_BRANDS.test(name)) return true;
  if (/ - [^-]*(,\s*[A-Z]{2}\b|\b(north|south|east|west|downtown)\b)/i.test(name)) return true; // "Aspen Dental - Wichita, KS W.": a branch listing
  return /auto|car\b|tire/i.test(niche) && CAR_MAKES.test(name) && !/\b(repair|specialists?|independent|service center)\b/i.test(name);
}

type SignatureCategory = 'chat' | 'booking' | 'cms' | 'formEmbed';
interface Signature {
  category: SignatureCategory;
  name: string;
  patterns: string[]; // lowercase substrings of script/link/anchor/iframe URLs or meta generator
  globals: string[]; // window properties the vendor script defines
}

const sig = (category: SignatureCategory, name: string, patterns: string[], globals: string[] = []): Signature => ({ category, name, patterns, globals });

const SIGNATURES: Signature[] = [
  sig('chat', 'Intercom', ['widget.intercom.io', 'js.intercomcdn.com'], ['Intercom']),
  sig('chat', 'Drift', ['js.driftt.com', 'drift.com/'], ['drift']),
  sig('chat', 'Tawk.to', ['embed.tawk.to'], ['Tawk_API']),
  sig('chat', 'LiveChat', ['cdn.livechatinc.com'], ['LiveChatWidget']),
  sig('chat', 'Zendesk', ['static.zdassets.com', 'zopim.com'], ['zE']),
  sig('chat', 'HubSpot', ['js.usemessages.com'], ['HubSpotConversations']),
  sig('chat', 'Crisp', ['client.crisp.chat'], ['$crisp']),
  sig('chat', 'Podium', ['connect.podium.com', 'podium.com/widget'], ['PodiumWebChat']),
  sig('chat', 'Broadly', ['chat.broadly.com']),
  sig('chat', 'Birdeye', ['birdeye.com/embed', 'widgets.birdeye.com'], ['BirdeyeWidget']),
  sig('booking', 'Calendly', ['calendly.com'], ['Calendly']),
  sig('booking', 'Acuity', ['acuityscheduling.com']),
  sig('booking', 'ServiceTitan', ['servicetitan.com', 'st-scheduler']),
  sig('booking', 'Housecall Pro', ['housecallpro.com']),
  sig('booking', 'Jobber', ['getjobber.com']),
  sig('booking', 'Toast', ['toasttab.com']),
  sig('booking', 'Square', ['squareup.com', 'square.site']),
  sig('booking', 'OpenTable', ['opentable.com']),
  sig('booking', 'Resy', ['resy.com']),
  sig('booking', 'Tock', ['exploretock.com']),
  sig('booking', 'Yelp Reservations', ['yelp.com/reservations']),
  sig('booking', 'ChowNow', ['chownow.com']),
  sig('booking', 'Clover', ['clover.com']),
  sig('booking', 'Popmenu', ['popmenu.com']),
  sig('booking', 'BentoBox', ['getbento.com']),
  sig('booking', 'DoorDash', ['doordash.com']),
  sig('booking', 'Grubhub', ['grubhub.com']),
  sig('booking', 'Uber Eats', ['ubereats.com']),
  sig('booking', 'Slice', ['slicelife.com']),
  sig('booking', 'Vagaro', ['vagaro.com']),
  sig('booking', 'Booksy', ['booksy.com']),
  sig('booking', 'Fresha', ['fresha.com']),
  sig('booking', 'GlossGenius', ['glossgenius.com']),
  sig('booking', 'Schedulicity', ['schedulicity.com']),
  sig('booking', 'Mindbody', ['mindbodyonline.com', 'healcode.com']),
  sig('cms', 'Wix', ['static.wixstatic.com', 'parastorage.com', 'wix.com'], ['wixBiSession']),
  sig('cms', 'Squarespace', ['static1.squarespace.com', 'squarespace.com']),
  sig('cms', 'GoDaddy Website Builder', ['img1.wsimg.com', 'go daddy website builder', 'godaddysites.com']),
  sig('cms', 'Weebly', ['weebly.com', 'editmysite.com']),
  sig('cms', 'WordPress', ['/wp-content/', '/wp-includes/', 'wordpress']),
  sig('cms', 'Joomla', ['joomla', '/media/jui/', '/components/com_']),
  sig('formEmbed', 'JotForm', ['jotform.com']),
  sig('formEmbed', 'Google Forms', ['docs.google.com/forms', 'forms.gle']),
  sig('formEmbed', 'HubSpot Forms', ['js.hsforms.net', 'forms.hsforms.com']),
  sig('formEmbed', 'Typeform', ['typeform.com']),
  sig('formEmbed', 'Wufoo', ['wufoo.com']),
  sig('formEmbed', 'Cognito Forms', ['cognitoforms.com']),
];

const PageMetricsSchema = z.object({
  ttfbMs: z.number().int().nullable(),
  loadMs: z.number().int().nullable(),
  hasViewport: z.boolean(),
  copyrightYear: z.number().int().nullable(),
  chat: z.array(z.string()),
  booking: z.array(z.string()),
  cms: z.array(z.string()),
  formEmbeds: z.array(z.string()),
  formCount: z.number().int(),
  leadFormCount: z.number().int(),
  formsWithoutSubmit: z.number().int(),
  mailtoCount: z.number().int(),
  telCount: z.number().int(),
  hasMetaDescription: z.boolean(),
  missingH1: z.boolean(),
  internalLinks: z.array(z.string()),
  linkTexts: z.record(z.string(), z.string()), // url -> the words a visitor clicks
  contactLinks: z.array(z.string()),
  keyLinks: z.array(z.string()),
  linkLabels: z.array(z.string()),
  text: z.string(),
  phoneShown: z.boolean(),
  emails: z.array(z.string()), // from mailto links: the site means them to be written to
  textEmails: z.array(z.string()), // merely mentioned in the page text: may be a designer credit or a vendor
  htmlEmails: z.array(z.string()), // anywhere in the page's code (a hidden block, a script): only the lead's own domain is trusted
  ownerNames: z.array(z.string()),
});
type PageMetrics = z.infer<typeof PageMetricsSchema>;

/** Runs inside the page (serialized by Playwright), so it may only use browser globals and its argument. */
function collectPageMetrics(sigs: Signature[]) {
  const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
  const anchors = Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href]'));
  const generator = document.querySelector<HTMLMetaElement>('meta[name="generator" i]')?.content ?? '';
  const hay = [
    ...Array.from(document.querySelectorAll<HTMLScriptElement>('script[src]'), (s) => s.src),
    ...Array.from(document.querySelectorAll<HTMLLinkElement>('link[href]'), (l) => l.href),
    ...Array.from(document.querySelectorAll<HTMLIFrameElement>('iframe[src]'), (f) => f.src),
    ...anchors.map((a) => a.href),
    generator,
  ]
    .join(' ')
    .toLowerCase();
  const win = window as unknown as Record<string, unknown>;
  const detect = (category: string) =>
    sigs
      .filter((s) => s.category === category && (s.patterns.some((p) => hay.includes(p)) || s.globals.some((g) => win[g] !== undefined)))
      .map((s) => s.name);

  // Their own "Book online" / "Schedule service" button, or an unlisted chat vendor: count it, so we never pitch what they have.
  const ctaRe = /\b(?:book|schedule)\b.{0,25}\b(?:online|now|service|appointment|visit|estimate|today)\b|\brequest (?:an )?appointment\b/i;
  const bookingCta = Array.from(document.querySelectorAll('a, button')).some((el) => {
    const t = el.textContent ?? '';
    return t.length < 60 && ctaRe.test(t);
  });
  const chat = detect('chat');
  if (chat.length === 0 && /\/\/[^/\s]*chat[^/\s]*\//.test(hay)) chat.push('chat widget');

  const copyrightRe = /(?:©|&copy;|copyright)\s*(?:19\d\d|20[0-2]\d)\s*-?\s*(20[0-2]\d)?/gi;
  const latestYear = (t: string): number | null => {
    let best: number | null = null;
    for (const m of t.matchAll(copyrightRe)) for (const y of m[0].match(/(?:19|20)\d\d/g) ?? []) best = Math.max(best ?? 0, Number(y));
    return best;
  };
  const bodyText = document.body?.innerText ?? '';
  const footer = document.querySelector<HTMLElement>('footer, [role="contentinfo"], #footer, .footer');
  const copyrightYear = (footer ? latestYear(footer.innerText) : null) ?? latestYear(bodyText);

  const host = location.hostname.replace(/^www\./, '');
  const here = location.href.split('#')[0];
  const internal: { url: string; text: string }[] = [];
  for (const a of anchors) {
    try {
      const u = new URL(a.href);
      const url = u.href.split('#')[0] ?? u.href;
      if ((u.protocol === 'http:' || u.protocol === 'https:') && u.hostname.replace(/^www\./, '') === host && url !== here) {
        internal.push({ url, text: a.textContent ?? '' });
      }
    } catch {
      // malformed href: not a link a visitor can follow either
    }
  }
  const uniqueUrls = (list: { url: string }[]) => Array.from(new Set(list.map((l) => l.url)));
  const contactRe = /about|team|staff|contact|leadership|owner/i;
  const keyRe = /menu|order|reserv|book|cater|schedul|appointment|service|pricing|price|shop|product|gift|quote|estimate|class|gallery|portfolio|financ|member|join|form/i;
  const labels = Array.from(document.querySelectorAll('a, button'), (el) => (el.textContent ?? '').replace(/\s+/g, ' ').trim()).filter((t) => t.length >= 2 && t.length <= 40);

  const forms = Array.from(document.forms);
  const mailtos = anchors.filter((a) => a.protocol === 'mailto:');
  const emailsFromMailto = mailtos.map((a) => {
    const addr = a.href.slice('mailto:'.length).split('?')[0] ?? '';
    try {
      return decodeURIComponent(addr);
    } catch {
      return addr;
    }
  });
  const ownerRe = /(?:[Oo]wner|[Ff]ounder|[Pp]resident|[Pp]rincipal|[Mm]anaged by|[Ss]tarted by)[:\s-]+([A-Z][a-z]+\s+[A-Z][a-z]+)/g;

  return {
    ttfbMs: nav && nav.responseStart > 0 ? Math.max(0, Math.round(nav.responseStart - nav.requestStart)) : null,
    loadMs: nav && nav.loadEventEnd > 0 ? Math.round(nav.loadEventEnd - nav.startTime) : null,
    hasViewport: document.querySelector('meta[name="viewport" i]') !== null,
    copyrightYear,
    chat,
    booking: [...detect('booking'), ...(bookingCta ? ['booking button'] : [])],
    cms: detect('cms'),
    formEmbeds: detect('formEmbed'),
    formCount: forms.length,
    leadFormCount: forms.filter((f) => f.querySelector('input[type="email"], input[type="tel"], textarea, input[name*="email" i], input[name*="phone" i]')).length,
    formsWithoutSubmit: forms.filter((f) => !f.querySelector('button:not([type]), button[type="submit"], input[type="submit"], input[type="image"]')).length,
    mailtoCount: mailtos.length,
    telCount: anchors.filter((a) => a.protocol === 'tel:').length,
    hasMetaDescription: Boolean(document.querySelector<HTMLMetaElement>('meta[name="description" i]')?.content.trim()),
    missingH1: document.querySelector('h1') === null,
    internalLinks: uniqueUrls(internal),
    linkTexts: Object.fromEntries(internal.map((l) => [l.url, l.text.replace(/\s+/g, ' ').trim().slice(0, 40)]).filter(([, t]) => t)),
    contactLinks: uniqueUrls(internal.filter((l) => contactRe.test(l.url) || contactRe.test(l.text))),
    keyLinks: uniqueUrls(internal.filter((l) => (keyRe.test(l.url) || keyRe.test(l.text)) && !contactRe.test(l.url))),
    linkLabels: Array.from(new Set(labels)).slice(0, 80),
    text: bodyText.replace(/\s+/g, ' ').trim().slice(0, 3500),
    phoneShown: /\(?\b\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/.test(bodyText),
    emails: emailsFromMailto,
    textEmails: bodyText.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) ?? [],
    htmlEmails: Array.from(new Set(document.documentElement.innerHTML.replace(/\\u[0-9a-f]{4}|&#?\w+;/gi, ' ').match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) ?? [])).slice(0, 40),
    ownerNames: Array.from(bodyText.matchAll(ownerRe), (m) => m[1] ?? '').filter((n) => n.length > 0),
  };
}

/**
 * Runs inside the page: names what sticks out past the right edge of a phone screen, in words an owner recognizes
 * ('the "Book Now" button', 'an image', 'the menu bar at the top'), or null when nothing describable does.
 */
function describeOverflow(limit: number): string | null {
  let widest: Element | null = null;
  let right = limit;
  for (const el of Array.from(document.body.querySelectorAll('*'))) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0 || r.right <= right) continue;
    const s = getComputedStyle(el);
    if (s.visibility === 'hidden' || s.display === 'none' || s.position === 'fixed') continue;
    widest = el;
    right = r.right;
  }
  if (!widest) return null;
  // The innermost element that reaches that edge is the thing itself, not the section it sits in.
  for (;;) {
    const inner: Element | undefined = Array.from(widest.children).find((c) => c.getBoundingClientRect().width > 0 && Math.abs(c.getBoundingClientRect().right - right) < 2);
    if (!inner) break;
    widest = inner;
  }
  const tag = widest.tagName.toLowerCase();
  const text = (widest.textContent ?? '').replace(/\s+/g, ' ').trim();
  if (tag === 'img' || tag === 'picture' || tag === 'svg') return 'an image';
  if (tag === 'table' || widest.closest('table')) return 'a table';
  if (tag === 'iframe') return 'an embedded frame';
  if (tag === 'video') return 'a video';
  if ((tag === 'a' || tag === 'button') && text.length > 0 && text.length <= 30) return `the "${text}" button`;
  if (widest.closest('nav, header')) return 'the menu bar at the top';
  return text.length > 0 && text.length <= 40 ? `the text "${text}"` : null;
}

const JUNK_EMAIL = /sentry|wixpress|example\.com|\.(?:png|jpe?g|gif|svg|webp|bmp|ico|css|js)$/i;
const PLACEHOLDER_EMAIL = /^(?:your|name|email|user|someone|first|firstname)(?:\.?last(?:name)?)?@|@(?:domain|email|yourdomain|yoursite|mysite|website|company)\.com$/i;

export function cleanEmails(list: string[]): string[] {
  const out = list
    .map((e) => e.trim().toLowerCase().replace(/^mailto:/, '').replace(/^(?:%[0-9a-f]{2})+/, '')) // "%20info@..." from a link with a stray space
    .filter((e) => /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(e) && !JUNK_EMAIL.test(e) && !PLACEHOLDER_EMAIL.test(e));
  // "dmin@shop.com" beside "admin@shop.com" is the same address with its first letter cut off by the page's styling.
  // Only for shared mailboxes: "ed@" beside "ted@" is two people.
  return [...new Set(out)].filter((e, _, all) => !all.some((o) => o.length === e.length + 1 && o.endsWith(e) && /^(?:admin|info|contact|office|hello|sales|support)@/.test(o)));
}

/** Addresses found anywhere in a page's code that are on the lead's own domain: theirs wherever they appear. */
const onOwnDomain = (list: string[], root: string | null) => (root ? list.filter((e) => e.toLowerCase().endsWith(`@${root}`)) : []);

const FREE_MAIL = /@(gmail|yahoo|ymail|hotmail|outlook|live|msn|aol|icloud|me|att|sbcglobal|cox|comcast|protonmail|proton)\.(com|net|me)$/;

/**
 * Addresses merely mentioned in page text that are plausibly the business's own: on its domain, or a personal mailbox
 * (many small shops list a gmail address). Anything else is usually a web designer's credit or a vendor's support line.
 */
export function ownAddresses(list: string[], root: string | null): string[] {
  return list.filter((e) => {
    const a = e.trim().toLowerCase();
    return notAVendor([a]).length === 1 && (FREE_MAIL.test(a) || (root !== null && (a.endsWith(`@${root}`) || a.endsWith(`.${root}`))));
  });
}

/** A link as the owner would recognize it: its path on their site. */
function linkPath(url: string): string {
  try {
    const u = new URL(url);
    return decodeURIComponent(u.pathname).slice(0, 60) || '/';
  } catch {
    return url.slice(0, 60);
  }
}

// Capitalized phrases the owner regex catches that are not people.
const NOT_A_NAME = /^(?:The|Our|And|Since|With|For|Of|In|At|Your|This|Family|Local|Licensed|Owned|Operated|Insured|Call|Contact|Free)\b/;

async function evaluateMetrics(page: Page): Promise<PageMetrics> {
  return PageMetricsSchema.parse(await page.evaluate(collectPageMetrics, SIGNATURES));
}

function describeNavError(message: string): string {
  if (/ERR_CERT|ERR_SSL|SSL_PROTOCOL/i.test(message)) return 'ssl certificate is broken, so browsers show a security warning before the site opens';
  if (/ERR_NAME_NOT_RESOLVED/i.test(message)) return 'website domain does not resolve, so the site is offline';
  if (/ERR_CONNECTION_REFUSED|ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED|ERR_EMPTY_RESPONSE|ERR_ADDRESS_UNREACHABLE/i.test(message)) {
    return 'web server refuses connections, so the site is down';
  }
  if (/timeout|ERR_TIMED_OUT/i.test(message)) return `site failed to load within ${NAV_TIMEOUT_MS / 1000} seconds`;
  return `site failed to load (${message.split('\n')[0]?.slice(0, 80)})`;
}

const isTransientNavError = (message: string) => /timeout|ERR_TIMED_OUT|ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED|ERR_EMPTY_RESPONSE/i.test(message);

async function checkLinks(context: BrowserContext, urls: string[], texts: Record<string, string>): Promise<AuditRaw['brokenLinks']> {
  const opts = { timeout: 8_000, failOnStatusCode: false, maxRedirects: 5 };
  const results = await Promise.all(
    urls.map(async (url) => {
      try {
        let res = await context.request.head(url, opts);
        if (res.status() === 405 || res.status() === 501) res = await context.request.get(url, opts);
        return { url, status: res.status(), text: texts[url] };
      } catch (err) {
        logger.debug({ url, err: errMsg(err) }, 'link check request failed');
        return null;
      }
    }),
  );
  // 404 and 410 only: a 5xx or a refusal to a robot says nothing certain about what a visitor gets.
  return results.flatMap((r) => (r !== null && (r.status === 404 || r.status === 410) ? [r] : []));
}

function emptyRaw(url: string): AuditRaw {
  return {
    requestedUrl: url, finalUrl: null, redirectedOffsite: null, httpStatus: null, loadError: null, ttfbMs: null, loadMs: null, sslValid: false,
    mixedContent: false, hasViewport: false, mobileOverflow: false, copyrightYear: null, cms: [], chat: [], booking: [],
    hasLeadForm: false, formIssues: [], telLinks: 0, phoneShown: false, hasMetaDescription: true, missingH1: false, internalLinksChecked: 0, brokenLinks: [], overflowCause: null, botBlocked: false, contactPagesVisited: [],
    scrapedEmails: [], websiteOwnerName: null, pageText: null, review: null, usability: null, flaws: [],
  };
}

/**
 * Strict priority waterfall: the first entry is the single hook the pitch will use.
 * Major findings are things the owner can check in ten seconds and that a second look confirms: the site is down or
 * returns an error page, it has no https, it does not fit a phone, a named link is dead, or the AI review found a core
 * feature missing (without a review, the fixed booking/chat checks). Minor findings are listed only beside a major one
 * and are never the reason to write: a single slow load, mixed content, few Google reviews, a phone number that cannot
 * be tapped (outside call-driven trades), a stale footer year, no search description.
 */
export function rankFlaws(
  r: AuditRaw,
  google: { rating: number | null; reviews: number | null } = { rating: null, reviews: null },
  opts: { callDriven?: boolean; category?: string } = {},
): string[] {
  // An address that forwards elsewhere is usually deliberate (a rebrand, a parent company's site): not a finding, and nothing here was measured.
  if (r.redirectedOffsite) return [];
  if (r.botBlocked) return [];
  const p1: string[] = [];
  if (r.loadError) p1.push(r.loadError);
  else if (r.httpStatus !== null && r.httpStatus >= 400 && !BOT_BLOCK.includes(r.httpStatus)) p1.push(`site returns an HTTP ${r.httpStatus} error page instead of the homepage`);
  else if (r.finalUrl && !r.finalUrl.startsWith('https://')) p1.push('site has no https, so browsers label it Not Secure');
  if (r.loadError) return p1; // nothing else about this business's site could be measured

  const flaws = [...p1];
  if (!r.hasViewport) flaws.push('the site is not set up for phones, so a phone shows a tiny zoomed-out desktop page');
  else if (r.mobileOverflow) flaws.push(`on a phone, the page is wider than the screen, so it slides sideways and part of it is cut off${r.overflowCause ? `; ${r.overflowCause} sticks out past the edge` : ''}`);
  // With a review, the AI's findings are the whole verdict on missing features; the fixed booking/chat lines are only a stand-in without one.
  const reviewed = r.review !== null;
  const ai = r.review?.missing.map((m) => m.flaw) ?? [];
  const noContactAtAll = !reviewed && !r.hasLeadForm && r.booking.length === 0 && r.chat.length === 0;
  if (ai.length > 0) flaws.push(...ai);
  else if (noContactAtAll) flaws.push('site has no contact form, online booking, or chat, so visitors can only call during business hours');
  // Name the link by the words a visitor clicks: a finding the owner can check in ten seconds is worth more than a count.
  const dead = r.brokenLinks.map((b) => (b.text ? `"${b.text}"` : `the one to ${linkPath(b.url)}`));
  if (dead.length === 1) flaws.push(`the ${dead[0]!.replace(/^the one/, 'link')}${r.brokenLinks[0]!.text ? ' link' : ''} on your homepage leads to an error page`);
  else if (dead.length > 1) flaws.push(`${dead.length} links on your homepage lead to an error page, including ${dead[0]}`);
  // How the page works on a phone, measured on the phone view. A page not set up for phones at all is already the finding.
  const use = r.usability && r.hasViewport ? usabilityFindings(r.usability, opts.category ?? '') : { major: [], minor: [] };
  // An ordering service on the site is a menu that reads fine on a phone, whatever else is a PDF.
  flaws.push(...use.major.filter((f) => !(/as (a PDF file|PDF files)/.test(f) && r.review?.has.includes('online ordering'))));
  // Only a claim we can stand behind: a number is shown, and no page we opened makes it tappable.
  const tapToCall = r.telLinks === 0 && r.phoneShown ? 'the phone number on the site is not a tap to call link, so a visitor on a phone has to dial it by hand' : null;
  if (tapToCall && opts.callDriven) flaws.push(tapToCall);
  if (!reviewed && !noContactAtAll && r.booking.length === 0) flaws.push('there is no way to book a time online, so a booking waits on a phone call or a reply to a form');
  if (!reviewed && !noContactAtAll && r.chat.length === 0) flaws.push('nothing on the site answers questions after hours (no chat or AI assistant), so a visitor at night or on a weekend has to wait until you open');
  if (flaws.length === 0) return [];

  // One visit from one connection proves little about speed, and browsers mostly hide mixed content now: context for the reviewer only.
  if (r.loadMs !== null && r.loadMs > SLOW_LOAD_MS) flaws.push(`the homepage took ${(r.loadMs / 1000).toFixed(1)} seconds to fully load when it was checked`);
  else if (r.ttfbMs !== null && r.ttfbMs > SLOW_TTFB_MS) flaws.push(`server took ${(r.ttfbMs / 1000).toFixed(1)} seconds to start responding when it was checked`);
  if (r.mixedContent) flaws.push('some files on the secure pages load over an insecure connection');
  // Not about their website, and not something an owner enjoys hearing from a stranger.
  if (google.reviews !== null && google.reviews < FEW_REVIEWS) flaws.push(`only ${google.reviews} Google reviews are showing for the business`);
  if (tapToCall && !opts.callDriven) flaws.push(tapToCall);
  flaws.push(...use.minor);
  if (r.copyrightYear !== null && r.copyrightYear <= STALE_COPYRIGHT_YEAR) flaws.push(`footer copyright still says ${r.copyrightYear}`);
  if (!r.hasMetaDescription) flaws.push('homepage has no search description, so Google shows random page text under the business name');
  return flaws;
}

type Google = NonNullable<Parameters<typeof rankFlaws>[1]>;

/** Loads the page the way a phone does and reports whether it is set up for phones and whether it is wider than the screen. Saves the screenshot. */
export async function phoneView(url: string, shot: string): Promise<{ hasViewport: boolean; overflow: boolean; cause: string | null; telLinks: number; usability: Usability | null }> {
  const context = await newPhoneContext();
  try {
    const page = await context.newPage();
    const response = await page.goto(url, { waitUntil: 'load' });
    if (!response || response.status() >= 400) throw new Error(`phone load answered ${response?.status() ?? 'nothing'}`);
    await sleep(1500);
    // A phone zooms out to fit a page that is too wide, so the page is measured against the screen, not the window.
    const seen = await page.evaluate((px) => ({ hasViewport: document.querySelector('meta[name="viewport" i]') !== null, overflow: document.documentElement.scrollWidth > screen.width + px, limit: screen.width + px, telLinks: document.querySelectorAll('a[href^="tel:" i]').length }), OVERFLOW_PX);
    const cause = seen.hasViewport && seen.overflow ? await page.evaluate(describeOverflow, seen.limit).catch(() => null) : null;
    await page.screenshot({ path: shot, type: 'jpeg', quality: 60 }).catch(() => {});
    // Measured after the screenshot, with the page still at the top as it loaded. A page that cannot be measured claims nothing.
    const usability = await page.evaluate(collectUsability).then((u) => UsabilitySchema.parse(u), () => null);
    return { hasViewport: seen.hasViewport, overflow: seen.overflow, cause, telLinks: seen.telLinks, usability };
  } finally {
    await closeQuietly(context, 'phone context');
  }
}

async function auditSite(browser: Browser, ai: OpenAI, lead: LeadRow, url: string, google: Google): Promise<AuditRaw> {
  const raw = emptyRaw(url);
  const category = expectedFeatures(lead.niche).category;
  const rank = () => rankFlaws(raw, google, { callDriven: CALL_DRIVEN.test(category), category });
  const siteRoot = extractRootDomain(url);
  const context = await newDesktopContext(browser);
  // Closing the context makes every pending page call reject, which is the only way to stop a page stuck in a script loop.
  let timedOut = false;
  const deadline = setTimeout(() => {
    timedOut = true;
    void closeQuietly(context, 'audit context (deadline)');
  }, LEAD_DEADLINE_MS);
  const stillInTime = () => {
    if (timedOut) throw new Error(`site took longer than ${LEAD_DEADLINE_MS / 60_000} minutes to check`);
  };
  try {
    const page = await context.newPage();
    const insecureSubresources = new Set<string>();
    page.on('response', (res: Response) => {
      if (!res.request().isNavigationRequest() && res.url().startsWith('http://')) insecureSubresources.add(res.url());
    });
    let mixedConsole = false;
    page.on('console', (msg) => {
      if (msg.text().includes('Mixed Content')) mixedConsole = true;
    });

    const started = Date.now();
    let response: Response | null = null;
    try {
      response = await withRetry(
        `load ${url}`,
        () => page.goto(url, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS }),
        { attempts: 2, baseDelayMs: 2_000, retryIf: (e) => isTransientNavError(errMsg(e)) },
      );
    } catch (err) {
      stillInTime();
      // Believe "the site is down" only if a plain request fails too; a site that answers one but not the browser is blocking the browser.
      const answers = await fetch(url, { signal: AbortSignal.timeout(12_000), headers: { 'user-agent': WIN11_CHROME_UA } }).then((r) => r.status < 500, () => false);
      if (answers) raw.botBlocked = true;
      else raw.loadError = describeNavError(errMsg(err));
      raw.flaws = rank();
      return raw;
    }

    raw.httpStatus = response?.status() ?? null;
    await sleep(SETTLE_MS);
    const remaining = NAV_TIMEOUT_MS - (Date.now() - started);
    if (remaining > 0) await page.waitForLoadState('load', { timeout: remaining }).catch(() => undefined);
    raw.finalUrl = page.url();
    // A lapsed or hijacked domain often 302s to a parking or spam site.
    const finalRoot = extractRootDomain(raw.finalUrl);
    if (finalRoot && finalRoot !== siteRoot) {
      raw.redirectedOffsite = finalRoot;
      raw.flaws = rank(); // stop here: emails and names on someone else's site are not this lead's
      return raw;
    }

    const home = await evaluateMetrics(page);
    raw.ttfbMs = home.ttfbMs;
    // A page whose load event never fired gets its wall-clock time as a lower bound.
    raw.loadMs = home.loadMs ?? Date.now() - started;
    raw.mixedContent = raw.finalUrl.startsWith('https://') && (insecureSubresources.size > 0 || mixedConsole);
    raw.sslValid = raw.finalUrl.startsWith('https://') && !raw.mixedContent;
    raw.hasViewport = home.hasViewport;
    raw.copyrightYear = home.copyrightYear;
    raw.cms = home.cms;
    raw.chat = home.chat;
    raw.booking = home.booking;
    raw.missingH1 = home.missingH1;
    raw.telLinks = home.telCount;
    raw.phoneShown = home.phoneShown;
    raw.hasMetaDescription = home.hasMetaDescription;

    // Only links with words on them: a dead link nobody can see or click is not something a visitor runs into.
    const linksToCheck = home.internalLinks.filter((u) => home.linkTexts[u] && !/_wp_link_placeholder/.test(u)).slice(0, MAX_LINKS_CHECKED);
    raw.internalLinksChecked = linksToCheck.length;
    raw.brokenLinks = await checkLinks(context, linksToCheck, home.linkTexts);

    // How it looks on a phone is judged on a page loaded as a phone. When that load fails, nothing is claimed about phones.
    const phone = await phoneView(raw.finalUrl, screenshotPath(lead)).catch((err) => { logger.debug({ id: lead.id, err: errMsg(err) }, 'phone view not checked'); return null; });
    raw.hasViewport = phone?.hasViewport ?? true;
    raw.mobileOverflow = phone?.overflow ?? false;
    raw.overflowCause = phone?.cause ?? null;
    // Tap-to-call is a claim about phones too: a site may add the link only in its phone layout, and an unchecked phone view claims nothing.
    raw.telLinks += phone?.telLinks ?? 1;
    raw.usability = phone?.usability ?? null;
    // "Nothing to read or tap on the first screen" is measured from the page's code; the picture gets the last word.
    if (raw.usability && usabilityFindings(raw.usability, '').major.includes(FIRST_SCREEN_FINDING)) {
      const shot = await fs.promises.readFile(screenshotPath(lead)).catch(() => null);
      if (!shot || (await firstScreenShowsSomething(ai, shot))) {
        raw.usability.firstScreenSeen = true;
        logger.debug({ id: lead.id }, 'first-screen finding dropped: the screenshot shows words or a button');
      }
    }

    let leadForms = home.leadFormCount + home.formEmbeds.length;
    const emails = [...notAVendor(home.emails), ...ownAddresses(home.textEmails, siteRoot), ...onOwnDomain(home.htmlEmails, siteRoot)];
    const owners = [...home.ownerNames];
    const pages = [{ url: raw.finalUrl, text: home.text }];
    const labels = new Set(home.linkLabels);
    const contactPages = home.contactLinks.slice(0, MAX_CONTACT_PAGES);
    const keyPages = home.keyLinks.filter((l) => !contactPages.includes(l)).slice(0, MAX_KEY_PAGES);
    for (const link of [...contactPages, ...keyPages]) {
      try {
        await page.goto(link, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
        if (extractRootDomain(page.url()) !== siteRoot) continue; // the link left their site: nothing there is this lead's
        await sleep(1_500);
        const sub = await evaluateMetrics(page);
        raw.contactPagesVisited.push(link);
        leadForms += sub.leadFormCount + sub.formEmbeds.length;
        raw.telLinks += sub.telCount;
        raw.phoneShown ||= sub.phoneShown;
        emails.push(...notAVendor(sub.emails), ...ownAddresses(sub.textEmails, siteRoot), ...onOwnDomain(sub.htmlEmails, siteRoot));
        owners.push(...sub.ownerNames);
        raw.chat = [...new Set([...raw.chat, ...sub.chat])];
        raw.booking = [...new Set([...raw.booking, ...sub.booking])];
        pages.push({ url: link, text: sub.text.slice(0, PAGE_TEXT_CHARS / 2) });
        for (const l of sub.linkLabels) labels.add(l);
      } catch (err) {
        logger.debug({ link, err: errMsg(err) }, 'contact/about/menu page could not be scraped');
      }
    }
    stillInTime();
    raw.hasLeadForm = leadForms > 0;
    raw.pageText = home.text.slice(0, 2_000) || null;
    raw.review = await reviewSite(ai, {
      business: lead.business_name,
      niche: lead.niche,
      city: lead.city,
      google,
      tools: [...new Set([...raw.booking, ...raw.chat, ...raw.cms])],
      links: [...labels].slice(0, 120),
      pages,
      hasForm: raw.hasLeadForm,
    });

    if (home.formCount === 0) raw.formIssues.push('homepage has zero forms');
    if (home.formsWithoutSubmit > 0) raw.formIssues.push(`${home.formsWithoutSubmit} form(s) without a submit button`);
    if (home.mailtoCount > 0 && !raw.hasLeadForm) raw.formIssues.push('uses mailto links instead of a lead capture form');
    if (!raw.hasLeadForm) raw.formIssues.push('no lead capture form on homepage or contact pages');
    raw.scrapedEmails = cleanEmails(emails);
    // A name the page states next to "Owner"/"Founder" wins; else one the review read off the About page, if it looks like a real name.
    raw.websiteOwnerName = owners.find((n) => !NOT_A_NAME.test(n)) ?? (plausibleOwner(raw.review?.owner) ? raw.review!.owner : null);
    raw.flaws = rank();
    return raw;
  } catch (err) {
    stillInTime();
    throw err;
  } finally {
    clearTimeout(deadline);
    if (!timedOut) await closeQuietly(context, 'audit context');
  }
}

async function auditLead(browser: Browser, ai: OpenAI, lead: LeadRow): Promise<void> {
  // An email that was in flight when a send stopped may have gone out. Re-checking would wipe that marker and queue a second one.
  if (lead.failure_reason === SEND_IN_PROGRESS) return logger.warn({ id: lead.id, name: lead.business_name }, 'left alone: its email was being sent when a run stopped');
  const past = lead.status !== 'DISCOVERED'; // a re-audit: keep the owner and email work, only refresh the website findings
  if (looksLikeChain(lead.business_name, lead.niche)) {
    updateLead(lead.id, { status: 'SKIPPED', failure_reason: CHAIN_REASON, approved_at: null }, lead.status);
    logger.info({ id: lead.id, name: lead.business_name }, 'skipped: chain, franchise or dealership');
    return;
  }
  // An address accepted by an older version that belongs to a vendor is dropped, and the lead looks for a contact again.
  const wrongAddress = Boolean(lead.verified_email) && notAVendor([lead.verified_email!]).length === 0;
  const redo = past && (lead.status === 'PITCHED' || wrongAddress); // whatever was written is about an old finding or to a wrong address
  const cleared = { ...(redo && { pitch_subject: null, pitch_body: null, approved_at: null }), ...(wrongAddress && { verified_email: null, email_verification_method: null }) };
  if (!lead.website_url || !extractRootDomain(lead.website_url)) {
    // No site of their own (a social, directory or booking-platform page). root_domain is cleared so nothing is guessed at that host.
    const status: LeadStatus = !past || wrongAddress ? 'AUDITED' : lead.status === 'PITCHED' ? 'VERIFIED' : lead.status;
    updateLead(lead.id, { status, audit_primary_flaw: NO_WEBSITE_FLAW, root_domain: null, scraped_emails_json: '[]', failure_reason: null, ...cleared }, lead.status);
    logger.info({ id: lead.id, name: lead.business_name }, 'no standalone website');
    return;
  }
  const raw = await withRetry(
    `audit ${lead.website_url}`,
    () => auditSite(browser, ai, lead, lead.website_url!, { rating: lead.google_rating, reviews: lead.google_review_count }),
    { attempts: 2, retryIf: (e) => !(e instanceof OpenAI.APIError) && !/longer than/.test(errMsg(e)) }, // the SDK already retried the AI; a hung site stays hung
  );
  const blocked = raw.botBlocked || BOT_BLOCK.includes(raw.httpStatus ?? 0);
  if (blocked) raw.flaws = []; // whatever was measured was the block page, not their site
  const primary = raw.flaws[0] ?? null;
  // A re-audited draft is about the old finding, so it goes back to be written again (and approved again).
  const status: LeadStatus = !primary ? 'SKIPPED' : !past || wrongAddress ? 'AUDITED' : lead.status === 'PITCHED' ? 'VERIFIED' : lead.status;
  // ifStatus: the list was read at the start of the run; a lead sent, skipped or reviewed since then is left alone.
  const saved = updateLead(lead.id, {
    status,
    failure_reason: primary ? null : blocked ? BLOCKED_REASON : raw.redirectedOffsite ? REDIRECT_REASON : NO_FLAW_REASON,
    ...cleared,
    audit_ttfb_ms: raw.ttfbMs,
    audit_load_ms: raw.loadMs,
    audit_ssl_valid: raw.sslValid ? 1 : 0,
    audit_has_viewport: raw.hasViewport ? 1 : 0,
    audit_copyright_year: raw.copyrightYear,
    audit_cms_detected: raw.cms.join(', ') || null,
    audit_chat_widget: raw.chat.join(', ') || null,
    audit_booking_tool: raw.booking.join(', ') || null,
    audit_broken_links_count: raw.brokenLinks.length,
    audit_missing_h1: raw.missingH1 ? 1 : 0,
    audit_form_issues: raw.formIssues.join('; ') || null,
    audit_primary_flaw: primary,
    audit_raw_json: JSON.stringify(raw),
    scraped_emails_json: JSON.stringify(raw.scrapedEmails),
  }, lead.status);
  if (!saved) return logger.info({ id: lead.id, name: lead.business_name }, 'lead changed during the check; result discarded');
  logger.info({ id: lead.id, name: lead.business_name, flaw: primary, missing: raw.review?.missing.map((m) => m.feature), emails: raw.scrapedEmails.length }, primary ? 'audited' : 'audited, nothing to pitch (skipped)');
}

export async function runAudit(args: AuditArgs): Promise<{ audited: number; failed: number }> {
  if (args.recheckSkipped) logger.info({ leads: requeueSkipped(NO_FLAW_REASON) }, 'skipped leads sent back for another check');
  const leads = args.reaudit ? REAUDIT_STATUSES.flatMap((s) => getLeadsByStatus(s)) : getLeadsByStatus('DISCOVERED');
  logger.info({ leads: leads.length, concurrency: args.concurrency, reaudit: args.reaudit }, 'audit started');
  if (leads.length === 0) return { audited: 0, failed: 0 };

  await requireLlm();
  fs.mkdirSync(screenshotDir(), { recursive: true });
  const ai = llmClient();
  const browser = await launchBrowser();
  let next = 0;
  let audited = 0;
  let failed = 0;
  try {
    const worker = async () => {
      while (next < leads.length) {
        const lead = leads[next++]!;
        try {
          await auditLead(browser, ai, lead);
          audited++;
        } catch (err) {
          // A dead browser or a stopped AI would fail every remaining lead; stop so they keep their status for the next run.
          if (!browser.isConnected()) throw new Error(`browser disconnected during audit: ${errMsg(err)}`);
          if (isFatalLlmError(err)) throw llmUnavailable(err);
          failed++;
          // Only a first check that hit a definite site error is parked. A re-check, or an AI hiccup, keeps the lead where it was.
          const transient = lead.status !== 'DISCOVERED' || err instanceof OpenAI.APIError;
          updateLead(lead.id, transient ? { failure_reason: `audit: ${errMsg(err)}` } : { status: 'FAILED', failure_reason: `audit: ${errMsg(err)}` }, lead.status);
          logger.error({ id: lead.id, err: errMsg(err) }, 'audit failed');
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(args.concurrency, leads.length) }, worker));
  } finally {
    await closeQuietly(browser, 'browser');
    await closePlainBrowser();
  }
  logger.info({ audited, failed }, 'audit finished');
  return { audited, failed };
}
