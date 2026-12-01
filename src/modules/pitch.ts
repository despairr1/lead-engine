import type OpenAI from 'openai';
import { config } from '../config';
import { getLeadsByStatus, isSuppressed, updateLead } from '../db/client';
import { AuditRawSchema, PitchSchema, type AuditRaw, type LeadRow, type Pitch, type SiteFeature } from '../types/lead';
import { FIRST_NAMES } from '../utils/firstNames';
import { isFatalLlmError, llmClient, llmUnavailable } from '../utils/llm';
import { errMsg, logger } from '../utils/logger';
import { aiIdeaFor } from './siteReview';

/**
 * Three ways to open and close, rotated by lead id, so a day's emails do not share one skeleton (owners compare notes,
 * and spam filters fingerprint identical bodies). Each carries its own worked example; the small local model copies
 * the shape of whatever example it sees, so it only ever sees the one for its variant.
 */
export const VARIANTS = [
  {
    opening: 'Begin the first sentence with "I was on <website> this week and noticed"',
    closing: 'Should I go ahead and put it together for you?',
    intro: ["I'm Davis Bint, and I run Bint and Associates, a web design and AI software firm here in Wichita.", "I'm Davis Bint, and I run Bint and Associates, a web design and AI software firm in Wichita, Kansas."],
    input: { business_name: 'Creamcart', niche: 'Bakery', city: 'Wichita', website: 'creamcart.com', greeting: 'Hi Cora,', noticed: 'there is no way to order pickup or delivery from the site, so an order can only be placed by phone during open hours', payoff: 'people could order ahead from their phone at any hour, and the orders would come straight to you', offer: 'I can put together a short demo of pickup ordering on your own website, at no charge', intro: "I'm Davis Bint, and I run Bint and Associates, a web design and AI software firm here in Wichita." },
    subject: 'Ordering ahead at Creamcart',
    body: "Hi Cora,\n\nI was on creamcart.com this week and noticed there is no way to place a pickup order on the site, so every order has to come in by phone while you are open. With ordering on the site, people could order ahead from their phone at any hour, and the orders would come straight to you.\n\nI'm Davis Bint, and I run Bint and Associates, a web design and AI software firm here in Wichita. I can put together a short demo of pickup ordering on your own website, at no charge. Should I go ahead and put it together for you?",
  },
  {
    opening: 'Begin the first sentence with "One thing I noticed on <website>:"',
    closing: 'Just reply yes and you will have it this week.',
    intro: ['My name is Davis Bint. My firm, Bint and Associates, builds websites and AI software for businesses here in Wichita.', 'My name is Davis Bint. My firm, Bint and Associates, is based in Wichita, Kansas and builds websites and AI software for local businesses.'],
    input: { business_name: 'Oakvale Plumbing', niche: 'Plumbing', city: 'Clarinda', website: 'oakvaleplumbing.com', greeting: 'Hello,', noticed: 'there is no way to request a quote on the site, so a visitor after hours has to wait until morning to call', payoff: 'someone who finds you at night could send their details, and the job would be waiting for you in the morning', offer: 'I can put together a short demo of a quote request form that sends straight to your phone, at no charge', intro: 'My name is Davis Bint. My firm, Bint and Associates, is based in Wichita, Kansas and builds websites and AI software for local businesses.' },
    subject: 'Quote requests on your website',
    body: "Hello,\n\nOne thing I noticed on oakvaleplumbing.com: the site has no way to ask for a quote, so someone who finds you after hours has to wait until morning to call. With a short quote form, they could send their details at night and the job would be waiting for you in the morning.\n\nMy name is Davis Bint. My firm, Bint and Associates, is based in Wichita, Kansas and builds websites and AI software for local businesses. I can put together a short demo of a quote request form that sends straight to your phone, at no charge. Just reply yes and you will have it this week.",
  },
  {
    opening: 'Begin the first sentence with "A quick note about <website>:"',
    closing: 'Worth a look? A one-word reply is all I need.',
    intro: ['I run Bint and Associates, a Wichita firm that builds websites and AI software for local businesses.', 'I run Bint and Associates, a firm in Wichita, Kansas that builds websites and AI software for local businesses.'],
    input: { business_name: 'Sharp Edge Barbers', niche: 'Barber shop', city: 'Wichita', website: 'sharpedgebarbers.com', greeting: 'Hello,', noticed: 'the services are listed without prices', payoff: 'people would know what to expect before they call, so the calls you get are ready to book', offer: 'I can mock up a services page with your prices that reads well on a phone, at no charge', intro: 'I run Bint and Associates, a Wichita firm that builds websites and AI software for local businesses.' },
    subject: 'Prices on your services page',
    body: "Hello,\n\nA quick note about sharpedgebarbers.com: the services are all there, but not what any of them cost. With prices on the page, people would know what to expect before they call, so the calls you get are ready to book.\n\nI run Bint and Associates, a Wichita firm that builds websites and AI software for local businesses. I can mock up a services page with your prices that reads well on a phone, at no charge. Worth a look? A one-word reply is all I need.",
  },
] as const;

export const variantFor = (lead: Pick<LeadRow, 'id'>) => VARIANTS[lead.id % VARIANTS.length]!;

/** A business with no website of its own cannot be told "I was on your website": the email starts from the search instead. */
export const NO_SITE_OPENING = 'Begin the first sentence with "I looked up <business_name> on Google this week and"';

export function systemPrompt(v: (typeof VARIANTS)[number], withAiIdea: boolean, opening: string = v.opening): string {
  return `You write short business emails for Davis Bint, founder of Bint and Associates LLC, a web design and AI software firm in Wichita, Kansas. Each email goes to the owner of one local business. It tells them one specific thing Davis noticed, what fixing it would get them, and offers one free, concrete thing. Nothing else.

Voice: a confident local expert who has spotted an easy win for this business and is ready to do the work. Warm and direct. Clear about what they would gain, what you will do and what happens next. No hype, flattery, fear or pressure. A busy owner must be able to read it in fifteen seconds, find nothing to argue with, and want to say yes.

You get JSON about the business. Use only those facts.
- Never invent numbers, customers, results or statistics. Never generalize about what "many customers" or "most people" do.
- Never mention competitors, lost sales or lost revenue.
- Nothing has been made yet. Write "I can put together" or "I can send". Never "I have prepared", "I have a", "we have a" or "we offer".
- Never comment on their food, service, history or reviews. You only know their website.

Write exactly this, as short paragraphs:
1. The exact text in "greeting", then a blank line.
2. The observation. ${opening}. Say what is in "noticed" in one sentence, in your own everyday words: do not copy it word for word, and do not make it sound worse than it is. Never say a visitor cannot read, see or use the site unless "noticed" says the site does not load. Keep any name in quotation marks exactly as given. Write the site the way "website" gives it; when "website" is null write "your website". If "noticed" says they have no website, say you found them on Google and could not find a website for them.
3. In the same paragraph, one sentence on what fixing it would get them, from "payoff", in your own words, starting with "With" or "Once". Keep it a possibility ("could", "would"), never a promise, a number or a claim about other businesses.
4. A blank line, then who you are: the exact text in "intro", unchanged.
5. The offer in "offer", as one sentence, kept as something you can do at no charge.${withAiIdea ? '\n6. One short sentence on "ai_idea": "We also build AI tools for <their kind of business>, such as <the idea in under 20 words>." No hype, no promised results.' : ''}
${withAiIdea ? 7 : 6}. End with exactly this sentence and nothing after it: "${v.closing}" No sign-off and no name; the signature is added for you.

Rules:
- Body ${withAiIdea ? '80 to 125' : '60 to 100'} words. Plain text. No exclamation points, bullets, dashes as punctuation, emoji, links or phone numbers.
- Subject: 3 to 7 words, sentence case, the topic in the owner's own terms ("Ordering ahead at Creamcart", "Quote requests on your website", "Booking online at Sharp Edge Barbers"). Never "website:", "issue", "problem" or "quick question".

Return only JSON: {"subject": string, "body": string}

Example input: ${JSON.stringify({ ...v.input, opening: v.opening, closing: v.closing })}
Example output: ${JSON.stringify({ subject: v.subject, body: v.body })}`;
}

/** What Davis can do about each fixed finding, in his own voice. First match wins. Nothing here is claimed to exist already. */
const OFFERS: [RegExp, string][] = [
  [/tap to call/, 'I can send you the exact change, which takes a developer only a few minutes, at no charge'],
  // The picture proves it, but a first cold email carries no attachment, so the picture is part of the offer.
  [/not set up for phones|wider than the screen/, 'I can send you a screenshot of how it looks on a phone and a short note on how to fix it, at no charge'],
  [/HTTP \d+|Not Secure|security warning/, 'I can send you a screenshot of the warning a visitor sees and a short note on the fix, at no charge'],
  [/failed to load|does not resolve|refuses connections|certificate/, 'I can look into what is stopping it and send you a short note, at no charge'],
  [/no contact form/, 'I can put together a short demo of a simple inquiry form that sends straight to your phone, at no charge'],
  [/after hours/, 'I can put together a short demo of a website assistant that answers common questions and takes messages while you are closed, at no charge'],
  [/book a time online/, 'I can put together a short demo of online booking on your own website, at no charge'],
  [/Google reviews/, 'I can put together a short demo of automatic review requests sent to customers after each visit, at no charge'],
  [/no standalone website/, 'I can put together a one-page website mockup from your Google listing, at no charge'],
  [/as (a PDF file|PDF files)/, 'I can put together a sample of that page as a normal web page that reads well on a phone, at no charge'],
  [/at the very bottom of the home page/, 'I can put together a sample of the top of your home page with your hours, address and a call button on it, at no charge'],
  [/first thing a visitor sees is a picture/, 'I can put together a sample first screen for your site that says what you offer and has a button to reach you, at no charge'],
  // The finding already names the link; the useful next thing is where it should point, which matches "want me to send it?".
  [/^the "[^"]+" link .*leads to an error page/, 'I can send you where that link should point and the change that fixes it, at no charge'],
  [/leads? to an error page/, 'I can send you a short list of the links that are broken and where each one should point, at no charge'],
];

/** What fixing a finding would get them, in their terms. Firm-written, so the email's "why it matters" is never invented. */
const PAYOFFS: [RegExp, string][] = [
  [/tap to call/, 'people looking at your site on a phone could call you with one tap'],
  [/not set up for phones|wider than the screen/, 'everyone who finds you from a phone would see the whole page the way you meant it to look'],
  [/HTTP \d+|Not Secure|security warning/, 'visitors would stop seeing a browser warning before they reach you'],
  [/failed to load|does not resolve|refuses connections|certificate/, 'everyone who searches for you would reach your site'],
  [/no contact form/, 'people could reach you from the site at any hour, and the messages would come straight to you'],
  [/after hours/, 'questions that come in after you close would still get an answer, and you would have the messages in the morning'],
  [/book a time online/, 'customers could book themselves in at any hour, so new appointments come in while you work'],
  [/Google reviews/, 'more of your happy customers would leave a review, which helps people find you on Google'],
  [/no standalone website/, 'people who search for you would find what you offer, your hours and how to reach you in one place of your own'],
  [/leads? to an error page/, 'visitors who tap it would land where they meant to go'],
  [/as (a PDF file|PDF files)/, 'people on a phone could read it without zooming'],
  [/at the very bottom of the home page/, 'someone checking when you are open or how to find you would see it as soon as the page opens'],
  [/first thing a visitor sees is a picture/, 'a visitor would see what you offer and how to reach you the moment the page opens'],
];
const FEATURE_PAYOFFS: Record<SiteFeature, string> = {
  'online ordering': 'people could order ahead from their phone at any hour, and the orders would come straight to you',
  'online menu': 'people deciding where to eat could see your menu on their phone in seconds',
  'online reservations': 'guests could book a table at any hour, even when nobody is free to answer the phone',
  'catering inquiries': 'catering and event requests would arrive with the details filled in, ready for you to quote',
  'gift cards': 'people could buy your gift cards any time, including the week before a holiday',
  'online booking': 'customers could book themselves in at any hour, so new appointments come in while you work',
  'quote requests': 'someone who finds you at night could send their details, and the job would be waiting for you in the morning',
  'emergency contact': 'someone with an urgent problem would see how to reach you right away',
  'service area': 'people in the towns you cover would see right away that you come to them',
  'services and prices': 'people would know what to expect before they call, so the calls you get are ready to book',
  'financing options': 'customers weighing a bigger job would see they can spread the cost',
  'licensing and insurance': 'new customers would see you are licensed and insured before they call',
  'online store': 'people could buy from you any time, not only when you are open',
  'product catalog': 'people could browse what you sell before they visit',
  'delivery options': 'people would know right away whether you deliver to them',
  'intake forms': 'new clients could fill in their details before the first visit',
  'class schedule': 'people could see your classes and sign up from their phone',
  'membership signup': 'people could start a trial or membership the moment they decide',
  'hours and location': 'people would find your hours and directions in one tap',
  'after-hours answers': 'questions that come in after you close would still get an answer, and you would have the messages in the morning',
  'customer reviews': 'new visitors would see what your customers already say about you',
  'photos of work': 'people could see your work before they call',
};

/** The same, for what the AI website review found missing (its flaw text is free-form, so match on the feature). */
const FEATURE_OFFERS: Record<SiteFeature, string> = {
  'online ordering': 'I can put together a short demo of pickup ordering on your own website, at no charge',
  'online menu': 'I can mock up your menu as a web page that reads well on a phone, at no charge',
  'online reservations': 'I can put together a short demo of table reservations on your own website, at no charge',
  'catering inquiries': 'I can put together a short demo of a catering and event request form that sends straight to your phone, at no charge',
  'gift cards': 'I can put together a short demo of online gift card sales for your website, at no charge',
  'online booking': 'I can put together a short demo of online booking on your own website, at no charge',
  'quote requests': 'I can put together a short demo of a quote request form that sends straight to your phone, at no charge',
  'emergency contact': 'I can mock up a clear emergency call button for the top of your mobile site, at no charge',
  'service area': 'I can write a short service area section with the towns you cover, ready to paste in, at no charge',
  'services and prices': 'I can mock up a services page with your prices that reads well on a phone, at no charge',
  'financing options': 'I can mock up a short financing section for your site, at no charge',
  'licensing and insurance': 'I can mock up a short licensed-and-insured section with your credentials, at no charge',
  'online store': 'I can put together a short demo of a simple online store for your products, at no charge',
  'product catalog': 'I can mock up a product page with photos that reads well on a phone, at no charge',
  'delivery options': 'I can write a short delivery section with areas and fees, ready to paste in, at no charge',
  'intake forms': 'I can put together a short demo of an online new-client form that sends straight to your inbox, at no charge',
  'class schedule': 'I can put together a short demo of a class schedule with online signup, at no charge',
  'membership signup': 'I can put together a short demo of online membership and trial signup, at no charge',
  'hours and location': 'I can mock up a clear hours and location section for the top of your homepage, at no charge',
  'after-hours answers': 'I can put together a short demo of a website assistant that answers common questions and takes messages while you are closed, at no charge',
  'customer reviews': 'I can mock up your best Google reviews shown on your homepage, at no charge',
  'photos of work': 'I can mock up a photo gallery page for your recent work, at no charge',
};

function parseAuditRaw(lead: Pick<LeadRow, 'audit_raw_json'>): AuditRaw | null {
  try {
    return lead.audit_raw_json ? AuditRawSchema.parse(JSON.parse(lead.audit_raw_json)) : null;
  } catch {
    return null; // a row audited by an older version; the pitch still works from the flaw text
  }
}

/** The one free thing Davis offers this lead: the first email states it and the follow-up repeats it. */
export function leadOffer(lead: Pick<LeadRow, 'audit_primary_flaw' | 'audit_raw_json'>): string {
  const flaw = lead.audit_primary_flaw ?? '';
  const feature = parseAuditRaw(lead)?.review?.missing.find((m) => m.flaw === flaw)?.feature;
  if (feature) return FEATURE_OFFERS[feature];
  return OFFERS.find(([re]) => re.test(flaw))?.[1] ?? 'I can send you a short written summary of the fix, at no charge';
}

/** What fixing this lead's finding would get them. */
export function leadPayoff(lead: Pick<LeadRow, 'audit_primary_flaw' | 'audit_raw_json'>): string {
  const flaw = lead.audit_primary_flaw ?? '';
  const feature = parseAuditRaw(lead)?.review?.missing.find((m) => m.flaw === flaw)?.feature;
  if (feature) return FEATURE_PAYOFFS[feature];
  return PAYOFFS.find(([re]) => re.test(flaw))?.[1] ?? 'it would be one less thing standing between a visitor and a call to you';
}

/** The AI tool the firm could build for this lead, for the reviewed first email: the review's pick, or the category's. */
export function leadAiIdea(lead: Pick<LeadRow, 'niche' | 'audit_raw_json'>): string {
  const review = parseAuditRaw(lead)?.review;
  return review?.ai_idea ?? aiIdeaFor(lead.niche, review?.has);
}

/** The same for the follow-up, which nobody reviews: only the firm's own wording, never the model's, and never a tool they already have. */
export function followUpIdea(lead: Pick<LeadRow, 'niche' | 'audit_raw_json'>): string {
  return aiIdeaFor(lead.niche, parseAuditRaw(lead)?.review?.has);
}

const PERSONAL_MAIL = /@(gmail|yahoo|ymail|hotmail|outlook|live|msn|aol|icloud|me|att|sbcglobal|cox|comcast)\./;

/**
 * First name for the greeting: the owner found in enrichment; a mailbox that is exactly a common first name (melissa@,
 * wes@); or a personal mailbox that is a first name followed by a surname (bettyvance@yahoo.com). Anything else (tomt@,
 * info@) gets no name: a wrong one reads far worse than none.
 */
export function greetingName(lead: Pick<LeadRow, 'owner_first_name' | 'verified_email' | 'business_name'>): string | null {
  if (lead.owner_first_name) return lead.owner_first_name;
  const email = (lead.verified_email ?? '').toLowerCase();
  const box = email.split('@')[0] ?? '';
  const shop = lead.business_name.toLowerCase().replace(/[^a-z]/g, '');
  const cap = (n: string) => n[0]!.toUpperCase() + n.slice(1);
  if (FIRST_NAMES.has(box)) return shop.includes(box) ? null : cap(box); // "grace@gracebakery.com" is the shop, not a person
  if (!PERSONAL_MAIL.test(email) || !/^[a-z]+$/.test(box)) return null;
  // Longest first name of five letters or more that the mailbox starts with, with at least three letters of surname after it.
  for (let n = box.length - 3; n >= 5; n--) {
    const first = box.slice(0, n);
    if (FIRST_NAMES.has(first) && !shop.includes(first)) return cap(first);
  }
  return null;
}

/** The name an owner calls the business: the listing name without the town, legal ending or tagline tacked on. Null when it is too long to say. */
export function shortBusinessName(lead: Pick<LeadRow, 'business_name' | 'city'>): string | null {
  let name = lead.business_name.split(/\s+[|–—-]\s+|\s*\(/)[0]!.trim();
  name = name.replace(/,?\s+(LLC|L\.L\.C\.|Inc\.?|Co\.?|Corp\.?|Ltd\.?)$/i, '');
  if (lead.city) name = name.replace(new RegExp(`\\s+(of\\s+)?${lead.city.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i'), '');
  name = name.trim();
  return name.length >= 2 && name.split(/\s+/).length <= 4 ? name : null;
}

/** How the email opens: a first name when one is known, else the business by name, else a plain hello. */
export function greetingFor(lead: Pick<LeadRow, 'owner_first_name' | 'verified_email' | 'business_name' | 'city'>): string {
  const first = greetingName(lead);
  if (first) return `Hi ${first},`;
  const shop = shortBusinessName(lead);
  if (!shop) return 'Hello,';
  const words = shop.replace(/^the\s+/i, '').split(/\s+/).slice(0, 2);
  if (words.length > 1 && /^(restaurant|company|co\.?|shop|services?|inc\.?|llc|&|and|of)$/i.test(words.at(-1)!)) words.pop();
  return `Hi ${words.join(' ')} team,`; // "Hi Sparrow team", "Hi Fairmount Coffee team", "Hi Just Right team"
}

const plain = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/** Their domain, when an owner would recognize it as theirs (it carries a word of the business name); else null and the email says "your website". */
export function recognizableDomain(lead: Pick<LeadRow, 'root_domain' | 'business_name'>): string | null {
  if (!lead.root_domain) return null;
  const label = plain(lead.root_domain.split('.')[0] ?? '');
  return plain(lead.business_name).split(/[^a-z0-9]+/).some((w) => w.length >= 4 && label.includes(w)) ? lead.root_domain : null;
}

export const BANNED_WORDS = [
  'delve', 'crucial', 'tapestry', 'revolutionize', 'unleash', 'elevate', 'synergy', 'cutting-edge', 'game-changer',
  'digital age', 'furthermore', 'moreover', 'testament', 'beacon',
  'hope this finds', 'hope this email finds', 'reaching out', 'touch base', 'circle back', 'this problem', 'this issue', 'solution', 'seamless', 'leverage',
  'streamline', 'boost', 'next level', 'lightweight', 'unlock', 'empower', 'passionate', 'excited',
  // Fear and invented generalities: the two things owners said made them delete the email.
  'competitor', 'lost sales', 'lost revenue', 'lost traffic', 'losing', 'significant', 'many customers', 'many visitors', 'many people', 'most customers', 'most people', 'will often', 'frustrat',
  // Tool-speak an owner does not use.
  'mobile layout', 'horizontal scroll', 'viewport', 'insecure files', 'responsive',
  // Claims that something already exists. Nothing is made until they say yes.
  'i have prepared', "i've prepared", 'i have a ', 'we have a', 'we offer', 'already prepared', 'already recorded',
];
// Prefix match on purpose: "elevated", "revolutionizing", "beacons" are just as banned.
const BANNED_RE = new RegExp(`\\b(?:${BANNED_WORDS.map((w) => w.replace(/[-\s]/g, '[-\\s]?')).join('|')})`, 'i');
// A sign-off in the body would double up with the signature block composeEmail adds.
const SIGN_OFF_RE = /\b(best regards|kind regards|warm regards|regards|sincerely|best wishes|all the best|cheers|thank you|thanks),?\s*(\n|$)[\s\S]{0,80}$/i;
const MARKDOWN_RE = /(?:^|\n)\s*(?:[-*•]|\d+\.)\s|\*\*|__|`|(?:^|\n)#|\[[^\]]+\]\([^)]+\)/;
const NOT_X_BUT_Y_RE = /\bit(?:'s|’s| is) not\b[^.?]{0,80}\bit(?:'s|’s| is)\b/i;
const DOMAIN_RE = /\b(?:https?:\/\/|www\.)\S+|\b[a-z0-9][a-z0-9-]*\.(?:com|net|org|co|us|biz|info|io|shop|store|coffee|cafe|restaurant|pizza|app|dev|xyz|online|site|link|ly|me|tv|cc|ai|gg|page|click|top|live)\b/gi;
// The site not loading at all is the only finding that justifies saying a visitor cannot see it.
const SITE_GONE = /failed to load|does not resolve|refuses connections|certificate|error page instead of the homepage/;
const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const PHONE_RE = /\(?\b\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/;
const FOOD_RE = /restaurant|bakery|coffee|cafe|café|bistro|\bbar\b|pizza|food|diner|grill|catering|donut|dessert|ice cream|brewery/i;
const MAX_ATTEMPTS = 4;
const MIN_BODY_WORDS = 40;
const MAX_BODY_WORDS = 120; // the prompt asks for 100; the local model runs a little long
const AI_IDEA_EXTRA_WORDS = 30;

const wordCount = (s: string) => s.split(/\s+/).filter(Boolean).length;

export interface PitchContext {
  greeting?: string;
  closing?: string;
  food?: boolean;
  /** Their own domain: the only web address the body may contain (scraped page text must never smuggle a link into an email). */
  domain?: string | null;
  withAiIdea?: boolean;
  /** The finding the email is about: the body must restate it, not paste it, and must not overstate it. */
  noticed?: string;
  /** The business is in Wichita. False: the email may not say "here in Wichita" (it is "in Wichita, Kansas" to anyone else). */
  local?: boolean;
}

/** Every rule violation in a draft; empty means it can be saved. */
export function validatePitch(p: Pitch, ctx: PitchContext = {}): string[] {
  const problems: string[] = [];
  const all = `${p.subject}\n${p.body}`;
  const banned = BANNED_RE.exec(all);
  if (banned) problems.push(`used the banned phrase "${banned[0].trim()}"`);
  if (all.includes('!')) problems.push('used an exclamation point');
  if (MARKDOWN_RE.test(all)) problems.push('used markdown, bullets or list formatting; write plain sentences only');
  if (/[—–]|\s-\s/.test(p.body)) problems.push('used a dash as punctuation; use a period or comma');
  if (ctx.local === false && /\bhere in (?:Wichita|town|Kansas)\b|\b(?:fellow|another) local business\b/i.test(p.body)) problems.push('said "here in Wichita", but this business is not in Wichita; write "in Wichita, Kansas" as the intro line does');
  if (NOT_X_BUT_Y_RE.test(p.body)) problems.push('used the "it is not X, it is Y" construction');
  if (ctx.food && /\bjobs?\b/i.test(p.body)) problems.push('said "job" to a food business; say orders, reservations or catering');
  if (/\b(another|other) (local )?(restaurant|bakery|coffee shop|business|client|shop)|\b(for|helped) (a|another) (client|customer)\b/i.test(p.body)) problems.push('claimed past work for other businesses; only offer to show or send something');
  if (ctx.greeting && !p.body.startsWith(ctx.greeting)) problems.push(`body must start with exactly "${ctx.greeting}"`);
  if (ctx.noticed && /failed to load/.test(ctx.noticed) && (/\bat all\b|\bis down\b|\bis offline\b/i.test(p.body) || !/\b(for me|when I (tried|checked|visited|opened)|I tried)\b/i.test(p.body)))
    problems.push('overstated the finding: the site timed out once when you tried it; say it did not load when you tried it, never that it is down or did not load at all');
  if (!(ctx.noticed && SITE_GONE.test(ctx.noticed)) && /\b(cannot|can't|unable to|can not) (read|see|view|use|access)\b/i.test(p.body)) problems.push('overstated the finding: do not say a visitor cannot read, see or use the site');
  if (ctx.noticed && ctx.noticed.length >= 60 && squash(p.body).includes(squash(ctx.noticed))) problems.push('copied "noticed" word for word; say it in your own everyday words');
  if (!/Bint and Associates/.test(p.body)) problems.push('body must say who is writing: Davis Bint of Bint and Associates');
  if (ctx.closing ? !p.body.endsWith(ctx.closing) : SIGN_OFF_RE.test(p.body)) problems.push(ctx.closing ? `body must end with exactly "${ctx.closing}" and nothing after it` : 'body must not end with a sign-off or name; the signature is added separately');
  if (/[^\x00-\x7F]/.test(p.body.replace(/[’‘“”é]/g, ''))) problems.push('used an emoji or special symbol; plain text only');
  const foreign = (all.match(DOMAIN_RE) ?? []).filter((d) => d.toLowerCase() !== ctx.domain?.toLowerCase());
  if (foreign.length > 0) problems.push(`contains a web address (${foreign[0]}); the only one allowed is their own website`);
  if (PHONE_RE.test(all)) problems.push('contains a phone number; none is allowed');
  const words = wordCount(p.body);
  const max = MAX_BODY_WORDS + (ctx.withAiIdea ? AI_IDEA_EXTRA_WORDS : 0);
  if (words < MIN_BODY_WORDS || words > max) problems.push(`body is ${words} words; it must be ${MIN_BODY_WORDS} to ${max}`);
  const subjectWords = wordCount(p.subject);
  if (subjectWords < 3 || subjectWords > 8) problems.push(`subject is ${subjectWords} words; it must be 3 to 8`);
  if (/\b(issues?|problems?|quick question)\b|website:/i.test(p.subject)) problems.push('subject must not say "website:", "issue", "problem" or "quick question"');
  if (/failed to load|did not load/.test(ctx.noticed ?? '') && /\b(speed|slow|loading time)\b/i.test(p.subject)) problems.push('the site did not open when you tried it; the subject must not call it slow');
  if (p.subject === p.subject.toLowerCase()) problems.push('subject must be in sentence case, not all lowercase');
  return problems;
}

export function parsePitchJson(content: string): { ok: true; pitch: Pitch } | { ok: false; error: string } {
  const stripped = content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  let json: unknown;
  try {
    json = JSON.parse(stripped);
  } catch (err) {
    return { ok: false, error: `response was not valid JSON (${errMsg(err)})` };
  }
  const parsed = PitchSchema.safeParse(json);
  if (!parsed.success) return { ok: false, error: 'response JSON must be exactly {"subject": string, "body": string}' };
  return {
    ok: true,
    pitch: { subject: parsed.data.subject.trim(), body: parsed.data.body.replace(/\r\n/g, '\n').trim() },
  };
}

class PitchRejectedError extends Error {}

async function generatePitch(client: OpenAI, lead: LeadRow, note = ''): Promise<Pitch> {
  const greeting = greetingFor(lead);
  const v = variantFor(lead);
  const withAiIdea = config.AI_IDEA_IN_FIRST_EMAIL;
  const website = recognizableDomain(lead);
  const noticed = lead.audit_primary_flaw ?? '';
  const timeout = /failed to load within (\d+) seconds/.exec(noticed);
  const noSite = /no standalone website/.test(noticed);
  const page = /instagram\.com/i.test(lead.website_url ?? '') ? 'their Instagram page' : /facebook\.com|fb\.com/i.test(lead.website_url ?? '') ? 'their Facebook page' : 'their Google listing';
  const said = noSite ? `the only page that comes up for them is ${page}; they have no website of their own` : timeout ? `when I tried to open the site, it had still not loaded after ${timeout[1]} seconds` : noticed;
  const opening = noSite ? NO_SITE_OPENING : v.opening;
  const ctx: PitchContext = { greeting, closing: v.closing, food: FOOD_RE.test(lead.niche), domain: website, withAiIdea, noticed, local: lead.city?.toLowerCase() === 'wichita' };
  const payload = {
    business_name: shortBusinessName(lead) ?? lead.business_name,
    niche: lead.niche,
    city: lead.city,
    website,
    greeting,
    noticed: said,
    payoff: leadPayoff(lead),
    offer: leadOffer(lead),
    intro: v.intro[lead.city?.toLowerCase() === 'wichita' ? 0 : 1],
    ...(withAiIdea && { ai_idea: leadAiIdea(lead) }),
    opening,
    closing: v.closing,
  };
  const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    { role: 'system', content: systemPrompt(v, withAiIdea, opening) },
    { role: 'user', content: JSON.stringify(payload) },
  ];
  if (lead.pitch_body && note) {
    messages.push(
      { role: 'assistant', content: JSON.stringify({ subject: lead.pitch_subject, body: lead.pitch_body }) },
      { role: 'user', content: `Davis read this draft and wants this changed: ${note}\nRewrite it with that change, still obeying every rule. Return only the JSON object.` },
    );
  }
  let problems: string[] = [];
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const completion = await client.chat.completions.create({
      model: config.LLM_MODEL,
      messages,
      temperature: 0.5,
      response_format: { type: 'json_object' },
      ...(config.LLM_REASONING_EFFORT && { reasoning_effort: config.LLM_REASONING_EFFORT }),
    });
    const content = completion.choices[0]?.message?.content ?? '';
    const parsed = parsePitchJson(content);
    problems = parsed.ok ? validatePitch(parsed.pitch, ctx) : [parsed.error];
    if (parsed.ok && problems.length === 0) return parsed.pitch;
    logger.warn({ id: lead.id, attempt, problems }, 'draft rejected, regenerating with penalty note');
    messages.push(
      { role: 'assistant', content },
      { role: 'user', content: `Penalty: your last draft broke these rules: ${problems.join('; ')}. Rewrite it from scratch obeying every rule. Return only the JSON object.` },
    );
  }
  throw new PitchRejectedError(`no valid draft after ${MAX_ATTEMPTS} attempts: ${problems.join('; ')}`);
}

/**
 * Writes a new draft for one lead (the GUI's Rewrite button), optionally following Davis's note. The caller has already
 * cleared the approval; the write only lands if the lead is still waiting for review (not sent or skipped meanwhile).
 */
export async function rewritePitch(lead: LeadRow, note = ''): Promise<boolean> {
  try {
    const pitch = await generatePitch(llmClient(), lead, note);
    return updateLead(lead.id, { failure_reason: null, pitch_subject: pitch.subject, pitch_body: pitch.body, approved_at: null }, 'PITCHED');
  } catch (err) {
    throw isFatalLlmError(err) ? llmUnavailable(err) : err;
  }
}

export async function runPitch(): Promise<{ pitched: number; rejected: number }> {
  const leads = getLeadsByStatus('VERIFIED').filter((l) => l.verified_email);
  logger.info({ leads: leads.length, model: config.LLM_MODEL, baseURL: config.LLM_BASE_URL }, 'pitch generation started');
  const client = llmClient();
  let pitched = 0;
  let rejected = 0;
  for (const lead of leads) {
    if (isSuppressed(lead.verified_email)) {
      updateLead(lead.id, { status: 'SKIPPED', failure_reason: 'opted out (unsubscribe)' }, 'VERIFIED');
      continue;
    }
    try {
      const pitch = await generatePitch(client, lead);
      updateLead(lead.id, { status: 'PITCHED', failure_reason: null, pitch_subject: pitch.subject, pitch_body: pitch.body, approved_at: null }, 'VERIFIED');
      pitched++;
      logger.info({ id: lead.id, name: lead.business_name, subject: pitch.subject }, 'pitch saved');
    } catch (err) {
      if (isFatalLlmError(err)) throw llmUnavailable(err);
      rejected++;
      // Stays VERIFIED so the next run tries again.
      updateLead(lead.id, { failure_reason: `pitch: ${errMsg(err)}` }, 'VERIFIED');
      logger.error({ id: lead.id, err: errMsg(err) }, 'pitch generation failed');
    }
  }
  logger.info({ pitched, rejected }, 'pitch generation finished');
  return { pitched, rejected };
}
