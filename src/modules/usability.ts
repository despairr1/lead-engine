// How easy a site is to use on a phone, measured on the page itself: no model, so every finding is something that can be
// pointed at. `collectUsability` runs inside the phone-sized page; `usabilityFindings` turns what it measured into
// findings worded for an owner. A major finding can lead an email; a minor one only rides along.
import { z } from 'zod';

export const UsabilitySchema = z.object({
  screenHeight: z.number(),
  pageHeight: z.number(),
  words: z.number().int(),
  /** Words visible on the first screen, outside the header and navigation. */
  firstScreenWords: z.number().int(),
  /** What can be tapped on the first screen as it loads (a button or link with words on it, a phone number); a folded menu icon is not one. */
  firstScreenActions: z.array(z.string()),
  /** Something to tap in the first two screens (or in the navigation, open or folded) that calls, orders, books, shows the menu or gives directions. */
  topActions: z.array(z.string()),
  /** How far down the page each first appears, 0 (top) to 1 (bottom); null when it is not on the page. */
  hoursAt: z.number().nullable(),
  phoneAt: z.number().nullable(),
  addressAt: z.number().nullable(),
  /** The navigation links to a contact, hours or location page. */
  contactLink: z.boolean(),
  /** The size most of the reading text is set in, in CSS pixels; null when the page has no paragraphs to measure. */
  bodyFontPx: z.number().nullable(),
  /** Labels of menu or price-list links that open a PDF, and whether any menu or price link opens a normal page instead. */
  pdfMenus: z.array(z.string()),
  htmlMenu: z.boolean(),
  /** The words "open" or "hours" appear in the first two screens: opening times are probably given there in a form the pattern does not know. */
  hoursHint: z.boolean().default(false),
  /** The phone screenshot was looked at and shows words or a button on the first screen: nothing is said about that screen. */
  firstScreenSeen: z.boolean().default(false),
  /** A pop-up or banner covers a good part of the first screen, so what is under it cannot be judged. */
  overlay: z.boolean().default(false),
  /** Markup nobody has written since the 2000s: <font>, <center>, <marquee>, tables used for layout, Flash. */
  oldMarkup: z.array(z.string()),
});
export type Usability = z.infer<typeof UsabilitySchema>;

/** Runs inside the page (serialized by Playwright): browser globals only. */
export function collectUsability(): Usability {
  const screenHeight = window.innerHeight;
  const pageHeight = Math.max(document.documentElement.scrollHeight, document.body.scrollHeight, 1);
  const visible = (el: Element) => {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.05;
  };
  const top = (el: Element) => el.getBoundingClientRect().top + window.scrollY;
  // Really on the first screen: not clipped away, not under something else. The page is at the top, as it loads.
  const onFirstScreen = (el: Element) => {
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = Math.max(r.top, 0) + Math.min(6, r.height / 2); // its top edge counts: a paragraph that starts on the first screen is read there
    if (!visible(el) || r.bottom <= 0 || y >= screenHeight || x < 0 || x >= window.innerWidth) return false;
    const at = document.elementFromPoint(x, y);
    return at !== null && (at === el || el.contains(at) || at.contains(el));
  };
  const inChrome = (el: Element) => el.closest('header, nav, [role="navigation"], [role="banner"]') !== null;

  // Text, node by node, with where it sits on the page.
  const texts: { text: string; y: number; chrome: boolean; px: number; first: boolean }[] = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const text = (n.textContent ?? '').replace(/\s+/g, ' ').trim();
    const el = n.parentElement;
    if (text.length < 2 || !el || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(el.tagName) || !visible(el)) continue;
    texts.push({ text, y: top(el), chrome: inChrome(el), px: parseFloat(getComputedStyle(el).fontSize), first: onFirstScreen(el) });
  }
  const count = (s: string) => s.split(/\s+/).filter((w) => /[a-z0-9]/i.test(w)).length;
  const firstAt = (re: RegExp) => {
    const hit = texts.find((t) => re.test(t.text));
    return hit ? Math.min(1, Math.max(0, hit.y / pageHeight)) : null;
  };
  const telAt = (() => {
    const a = Array.from(document.querySelectorAll('a[href^="tel:"]')).find(visible);
    return a ? Math.min(1, top(a) / pageHeight) : null;
  })();
  const phoneText = firstAt(/\(?\b\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/);

  // The size most of the reading text is set in: the size carrying the most characters among longer runs of text.
  const bySize = new Map<number, number>();
  for (const t of texts) if (!t.chrome && t.text.length >= 40) bySize.set(Math.round(t.px), (bySize.get(Math.round(t.px)) ?? 0) + t.text.length);
  const bodyFontPx = [...bySize.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;

  const ACTION = /\b(order|book|reserv\w*|quote|estimate|schedul\w*|appointments?|menus?|call|directions|shop|contact|join|sign ?up|buy|donate|get started|pricing|services)\b/i;
  const label = (el: Element) => ((el.textContent ?? '').replace(/\s+/g, ' ').trim() || el.getAttribute('aria-label') || '').slice(0, 30);
  const actions = new Set<string>();
  const firstActions = new Set<string>();
  for (const el of Array.from(document.querySelectorAll<HTMLElement>('a[href], button, [role="button"]'))) {
    const href = el.getAttribute('href') ?? '';
    const what = /^tel:/i.test(href) ? 'call' : /google\.[a-z.]+\/maps|maps\.apple|goo\.gl\/maps|maps\.app/i.test(href) ? 'directions' : ACTION.test(label(el)) ? label(el).toLowerCase() : null;
    // On the first screen anything with words on it that can be tapped counts, whatever it says.
    const words = (el.textContent ?? '').trim().length >= 3 && !/(open|close|toggle|show|hide).*(menu|nav)/i.test(label(el)); // an icon that unfolds the navigation has no words of its own
    if (onFirstScreen(el) && (/^(call|directions)$/.test(what ?? '') || words)) firstActions.add(what ?? label(el).toLowerCase());
    if (!what) continue;
    // Counted when it can be seen in the first two screens, or sits in the navigation even while that is folded away.
    if (inChrome(el) || (visible(el) && top(el) < screenHeight * 2)) actions.add(what);
  }

  const anchors = Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href]'));
  const MENUISH = /menu|lunch|dinner|brunch|breakfast|drinks?\b|wine list|price|services|catalog/i;
  const isPdf = (a: HTMLAnchorElement) => /\.pdf(?:$|[?#])/i.test(a.href);
  const menuLinks = anchors.filter((a) => MENUISH.test(label(a)) || (isPdf(a) && MENUISH.test(decodeURIComponent(a.pathname))));
  const pdfMenus = Array.from(new Set(menuLinks.filter(isPdf).map((a) => label(a)).filter((l) => l.length >= 2)));
  // The menu can be read without the PDF: a menu page, a list of prices on this page, or an ordering widget.
  const here = location.href.split('#')[0];
  const htmlMenu =
    menuLinks.some((a) => !isPdf(a) && /^https?:/.test(a.href) && a.href.split('#')[0] !== here) || // a link to a section of this page proves nothing: the section may hold only the PDF buttons
    texts.filter((t) => /\$\s?\d/.test(t.text)).length >= 5 ||
    document.querySelector('iframe[src*="menu" i], iframe[src*="order" i], iframe[src*="toast" i], iframe[src*="square" i]') !== null;

  // Something fixed over the middle of the screen (a coupon pop-up, a cookie wall) hides whatever the page opens with.
  const overlay = (() => {
    for (let el = document.elementFromPoint(window.innerWidth / 2, screenHeight / 2); el && el !== document.body; el = el.parentElement) {
      const r = el.getBoundingClientRect();
      if (/fixed|sticky/.test(getComputedStyle(el).position) && r.width * r.height > window.innerWidth * screenHeight * 0.25) return true;
    }
    return false;
  })();
  const q = (s: string) => document.querySelectorAll(s).length;
  const oldMarkup = [q('font') > 0 && '<font> tags', q('center') > 0 && '<center> tags', q('marquee') > 0 && 'scrolling marquee text', q('table table') > 0 && 'tables used for layout', q('object[type*="flash" i], object[classid], embed[type*="flash" i]') > 0 && 'Flash'].filter((x): x is string => Boolean(x));

  return {
    screenHeight,
    pageHeight,
    words: count(texts.map((t) => t.text).join(' ')),
    firstScreenWords: count(texts.filter((t) => t.first).map((t) => t.text).join(' ')),
    firstScreenActions: Array.from(firstActions).slice(0, 12),
    topActions: Array.from(actions).slice(0, 12),
    hoursAt: firstAt(/\b\d{1,2}(:\d\d)?\s?(a\.?m\.?|p\.?m\.?)\s?(-|–|—|to|until)\s?\d{1,2}(:\d\d)?\s?(a\.?m\.?|p\.?m\.?)/i),
    phoneAt: telAt !== null && phoneText !== null ? Math.min(telAt, phoneText) : telAt ?? phoneText,
    addressAt: firstAt(/\b\d{2,5}\s+(?:[NSEW]\.?\s+)?[A-Za-z0-9]+(?:\s[A-Za-z]+){0,3}\s(?:st|street|ave|avenue|rd|road|dr|drive|blvd|boulevard|hwy|highway|ln|lane|way|pkwy|parkway|ct|court|pl|place)\b/i),
    contactLink: anchors.some((a) => /\b(contact|hours|locations?|visit|find us|get in touch)\b/i.test(label(a)) && (inChrome(a) || (visible(a) && top(a) < screenHeight * 2))),
    bodyFontPx,
    pdfMenus: pdfMenus.slice(0, 6),
    htmlMenu,
    hoursHint: texts.some((t) => t.y < screenHeight * 2 && /\b(open|hours)\b/i.test(t.text)),
    firstScreenSeen: false,
    overlay,
    oldMarkup,
  };
}

/** A list in words: "Lunch", "Dinner" and "Drink". */
const quoted = (labels: string[]) => {
  const q = labels.slice(0, 3).map((l) => `"${l}"`);
  return q.length <= 1 ? q.join('') : `${q.slice(0, -1).join(', ')} and ${q.at(-1)}`;
};

/** Kinds of business people look up for when they are open and where they are. */
const WALK_IN = /restaurant|bakery|coffee|salon|fitness|retail|florist|pet service/;
const BOTTOM = 0.8;
/** The one finding a picture can contradict, so the audit shows the screenshot to the vision model before keeping it. */
export const FIRST_SCREEN_FINDING = 'on a phone, the first thing a visitor sees is a picture with no words and no button to call, order or see what you offer';

/** What the measurements add up to, most important first. `category` is the review's business category. */
export function usabilityFindings(u: Usability, category: string): { major: string[]; minor: string[] } {
  const major: string[] = [];
  const minor: string[] = [];
  const long = u.pageHeight > u.screenHeight * 3; // on a short page nothing is far from the top

  if (u.pdfMenus.length > 0 && !u.htmlMenu) {
    const what = /restaurant|bakery|coffee/.test(category) ? (u.pdfMenus.length > 1 ? 'menus open' : 'menu opens') : u.pdfMenus.length > 1 ? 'links open' : 'link opens';
    major.push(`the ${quoted(u.pdfMenus)} ${what} as ${u.pdfMenus.length > 1 ? 'PDF files, which are' : 'a PDF file, which is'} small and hard to read on a phone`);
  }

  // Where to find them and when they are open, for a place people walk into. A linked contact page answers it too.
  const facts = [u.hoursAt, u.phoneAt, u.addressAt];
  const shown = facts.filter((f): f is number => f !== null);
  if (WALK_IN.test(category) && long && !u.contactLink && shown.length >= 2 && shown.every((f) => f >= BOTTOM) && !u.hoursHint && !u.topActions.some((a) => /\bcall\b|directions/.test(a))) {
    const names = [u.hoursAt !== null && 'hours', u.addressAt !== null && 'address', u.phoneAt !== null && 'phone number'].filter((x): x is string => Boolean(x));
    major.push(`on a phone, your ${names.length === 3 ? 'hours, address and phone number' : names.join(' and ')} ${names.length === 1 ? 'is' : 'are'} at the very bottom of the home page, a long scroll down`);
  }

  // A first screen with nothing to read and nothing to tap. Either alone is a style choice; together a visitor has to scroll to learn anything.
  if (u.overlay || u.firstScreenSeen) {
    // nothing is said about a first screen that could not be seen
  } else if (u.firstScreenActions.length === 0 && u.firstScreenWords < 5) major.push(FIRST_SCREEN_FINDING);
  else if (u.firstScreenActions.length === 0) minor.push('on a phone, the first screen has no button to call, get directions or see what you offer');
  else if (u.firstScreenWords < 5) minor.push('the first screen on a phone has no words saying what you offer');

  if (u.bodyFontPx !== null && u.bodyFontPx < 14) minor.push(`most of the text is set at ${u.bodyFontPx} pixels, which is small to read on a phone`);
  // For the reviewer only: an owner does not know what a <font> tag is, and "your site is old" is not a finding.
  if (u.oldMarkup.length > 0) minor.push(`the page is built with ${u.oldMarkup.join(' and ')}, which browsers stopped supporting years ago`);
  return { major, minor };
}
