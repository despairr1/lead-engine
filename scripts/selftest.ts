// Self-check: schema, dedupe, normalizers, audit ranking, the website review gates, pitch rules, device merge,
// and sending end to end against a recording mail server (approval gate, opt-outs, follow-ups, no double sends, reply detection).
// Uses a throwaway DB file. Run: npm run selftest
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leadgen-verify-'));
process.env.DB_PATH = path.join(tmp, 'verify.db');
// Nothing here may read the real settings or reach a real mail server: every setting the tests touch is pinned.
Object.assign(process.env, {
  LEADGEN_SYNC_DIR: tmp, SMTP_HOST: 'smtp.test', SMTP_USER: 'davis@bint.test', SMTP_PASS: 'x', FROM_EMAIL: 'davis@bint.test', FROM_NAME: 'Davis Bint',
  POSTAL_ADDRESS: '1 Test Street, Wichita, KS 67202', WARM_UP: 'false', FOLLOW_UPS: '2', AI_IDEA_IN_FIRST_EMAIL: 'false', IMAP_HOST: '', MAX_SENDS_PER_DAY: '25',
});

// Dynamic imports so DB_PATH is set before config.ts reads the environment.
const { db, insertLead, getLeadsByStatus, updateLead, leadNameExists, closeDb } = await import('../src/db/client');
const n = await import('../src/utils/normalizer');

assert.equal(n.normalizeBusinessName('The Smith & Sons Plumbing, L.L.C.'), 'SMITH SONS PLUMBING');
assert.equal(n.normalizeBusinessName("Bob's Heating Co. Inc."), 'BOBS HEATING');
assert.equal(n.normalizeBusinessName('A-1 Plumbing LLC'), 'A 1 PLUMBING');
assert.equal(n.normalizeBusinessName('An Elite Corporation'), 'ELITE');
assert.equal(n.extractRootDomain('https://www.Example.com/contact?x=1#top'), 'example.com');
assert.equal(n.extractRootDomain('http://shop.acme.co.uk/path'), 'acme.co.uk');
assert.equal(n.extractRootDomain('https://www.facebook.com/joesplumbing'), null);
assert.equal(n.extractRootDomain('https://linktr.ee/joes'), null);
assert.equal(n.extractRootDomain('https://joes.wixsite.com/home'), 'joes.wixsite.com');
assert.equal(n.extractRootDomain('https://www.vagaro.com/fernsociety'), null, 'a booking-platform page is not their own website');
assert.equal(n.extractRootDomain('not a url'), null);
assert.deepEqual(n.parseUsAddress('720 S 12th St, Clarinda, IA 51632'), { city: 'Clarinda', state: 'IA', zip: '51632' });
assert.deepEqual(n.splitPersonName('CULLIGAN, SEAN M'), { first: 'Sean', last: 'Culligan' });
assert.deepEqual(n.splitPersonName('John Q Public Jr'), { first: 'John', last: 'Public' });

const k1 = n.buildDedupeKey(null, 'JOES PLUMBING', '(712) 555-0100');
assert.equal(k1, n.buildDedupeKey(null, 'JOES PLUMBING', '+1 712-555-0100'));
assert.match(k1, /^[0-9a-f]{64}$/);
assert.equal(n.buildDedupeKey('example.com', 'X', null), 'example.com');

assert.equal(db.pragma('journal_mode', { simple: true }), 'wal');

const lead = {
  dedupe_key: 'prairieheating.com', business_name: 'Prairie Heating & Cooling', normalized_name: 'CLARINDA HEATING COOLING',
  niche: 'HVAC', address: '720 S 12th St, Clarinda, IA 51632', city: 'Clarinda', state: 'IA', zip: '51632',
  phone: '(712) 555-0147', website_url: 'https://prairieheating.com/', root_domain: 'prairieheating.com',
  google_rating: 4.5, google_review_count: 30, audit_primary_flaw: null,
};
assert.equal(insertLead(lead), true, 'first insert must succeed');
assert.equal(insertLead({ ...lead, business_name: 'Same domain, different name' }), false, 'duplicate dedupe_key must be ignored');
assert.equal(leadNameExists('CLARINDA HEATING COOLING', 'HVAC', 'IA'), true);

const [row] = getLeadsByStatus('DISCOVERED');
assert.ok(row);
assert.equal(row.status, 'DISCOVERED');
updateLead(row.id, { status: 'AUDITED', audit_primary_flaw: 'site took 6.2 seconds to load', audit_ssl_valid: 1 });
assert.equal(getLeadsByStatus('AUDITED').length, 1);
assert.throws(() => updateLead(row.id, { status: 'BOGUS' as never }), /CHECK constraint/);
assert.throws(() => updateLead(row.id, { ['id' as 'city']: 'x' }), /not updatable/);

const { buildCandidates } = await import('../src/modules/verifier');
assert.deepEqual(
  buildCandidates({ root_domain: 'oakvaleph.com', owner_first_name: 'Jade', owner_last_name: 'Marsh', scraped_emails_json: '["office@oakvaleph.com","jade.h@gmail.com","noreply@oakvaleph.com"]' }),
  ['jade.h@gmail.com', 'jade@oakvaleph.com', 'jade.marsh@oakvaleph.com', 'jmarsh@oakvaleph.com', 'jadem@oakvaleph.com', 'office@oakvaleph.com', 'owner@oakvaleph.com', 'info@oakvaleph.com'],
);
assert.deepEqual(buildCandidates({ root_domain: null, owner_first_name: 'Jade', owner_last_name: null, scraped_emails_json: null }), []);
assert.deepEqual(buildCandidates({ root_domain: null, owner_first_name: null, owner_last_name: null, scraped_emails_json: '["safeguarding@vagaro.com"]' }), [], "a vendor's address is never a candidate");

const { DiscoverArgsSchema, meetsFilters } = await import('../src/modules/discovery');
const d = DiscoverArgsSchema.parse({ niche: 'HVAC, Plumbing,,HVAC', location: 'Page County', state: 'ia', limit: '20' });
assert.equal(DiscoverArgsSchema.parse({ niche: Array.from({ length: 28 }, (_, i) => `type ${i}`).join(','), location: 'Farragut', state: 'IA', limit: 20 }).niche.length, 28, 'every type on the search form can be ticked at once');
assert.deepEqual([d.niche, d.location, d.state, d.minReviews, d.minRating], [['HVAC', 'Plumbing'], ['Page County'], 'IA', 0, 0]);
assert.equal(DiscoverArgsSchema.safeParse({ niche: ' , ', location: 'X', state: 'IA', limit: 5 }).success, false);
const any = { minReviews: 0, minRating: 0, storefront: false };
const shop = { google_rating: 4.0, google_review_count: 10, address: '720 S 12th St, Clarinda, IA 51632' };
assert.equal(meetsFilters({ google_rating: null, google_review_count: 0, address: null }, any), true);
assert.equal(meetsFilters({ ...shop, google_review_count: 9 }, { ...any, minReviews: 10 }), false);
assert.equal(meetsFilters({ ...shop, google_rating: null }, { ...any, minRating: 4 }), false);
assert.equal(meetsFilters(shop, { minReviews: 10, minRating: 4, storefront: true }), true);
assert.equal(meetsFilters({ ...shop, address: 'Clarinda, IA 51632' }, { ...any, storefront: true }), false, 'town only = service-area business');
assert.equal(meetsFilters({ ...shop, address: null }, { ...any, storefront: true }), false);
assert.equal(meetsFilters({ ...shop, address: 'PO Box 12, Clarinda, IA' }, { ...any, storefront: true }), false);
assert.equal(meetsFilters({ ...shop, address: 'Village Plaza, 101B Main St, Red Oak, IA' }, { ...any, storefront: true }), true);
assert.equal(meetsFilters({ ...shop, address: '3195 170th St, Clarinda, IA 51632' }, { ...any, storefront: true }), true, 'numbered rural road');

const { rankFlaws, looksLikeChain, ownAddresses } = await import('../src/modules/audit');
const { notAVendor } = n;
const { AuditRawSchema } = await import('../src/types/lead');
// A healthy, fast site with nothing detected: what the fixed checks say when there is no AI review.
const healthy = AuditRawSchema.parse({
  requestedUrl: 'https://x.com/', finalUrl: 'https://x.com/', redirectedOffsite: null, httpStatus: 200, loadError: null, ttfbMs: 200, loadMs: 1500,
  sslValid: true, mixedContent: false, hasViewport: true, mobileOverflow: false, copyrightYear: 2026, cms: [], chat: [], booking: [],
  hasLeadForm: true, formIssues: [], missingH1: false, internalLinksChecked: 0, brokenLinks: [], contactPagesVisited: [], scrapedEmails: [],
  websiteOwnerName: null, flaws: [],
});
assert.equal(healthy.telLinks, 0, 'old audit rows parse with defaults');
assert.equal(healthy.review, null, 'old audit rows parse without a review');
const opp = rankFlaws({ ...healthy, telLinks: 1 }, { rating: 4.9, reviews: 12 });
assert.match(opp[0]!, /no way to book a time online/);
assert.match(opp[1]!, /no chat or AI assistant/);
assert.match(opp[2]!, /only 12 Google reviews/, 'listed after a real finding, never first');
assert.equal(opp.some((f) => /competitor/.test(f)), false, 'no finding threatens with competitors');
assert.deepEqual(rankFlaws({ ...healthy, telLinks: 1, booking: ['Jobber'], chat: ['Podium'] }, { rating: 3.8, reviews: 90 }), [], 'a low rating is not a reason to write to someone');
assert.match(rankFlaws({ ...healthy, hasLeadForm: false }, { rating: null, reviews: null })[0]!, /no contact form, online booking, or chat/);
assert.equal(rankFlaws({ ...healthy, hasLeadForm: false }, { rating: null, reviews: null }).some((f) => /AI assistant/.test(f)), false, 'no double counting');
assert.deepEqual(rankFlaws({ ...healthy, telLinks: 1, booking: ['Jobber'], chat: ['Podium'] }, { rating: 4.9, reviews: 12 }), [], 'few reviews alone is not a reason to write');
const sound = { ...healthy, telLinks: 1, booking: ['Jobber'], chat: ['Podium'] };
assert.equal(rankFlaws({ ...sound, brokenLinks: [{ url: 'https://x.com/catering-menu', status: 404, text: 'Catering Menu' }] })[0], 'the "Catering Menu" link on your homepage leads to an error page', 'a dead link is named by the words a visitor clicks');
assert.deepEqual(rankFlaws({ ...sound, loadMs: 9000, mixedContent: true }), [], 'one slow load or mixed content is never the reason to write');
assert.equal(rankFlaws({ ...sound, mobileOverflow: true, overflowCause: 'the "Book Now" button', loadMs: 9000 })[0], 'on a phone, the page is wider than the screen, so it slides sideways and part of it is cut off; the "Book Now" button sticks out past the edge');
assert.deepEqual(rankFlaws({ ...healthy, loadError: 'site failed to load within 15 seconds', botBlocked: true }), [], 'a site that answers a plain request is not down');
const complete = { ...healthy, booking: ['Jobber'], chat: ['Podium'], hasMetaDescription: false, copyrightYear: 2019 };
assert.deepEqual(rankFlaws(complete, { rating: 4.8, reviews: 90 }), [], 'minor findings alone are not worth an email');
assert.deepEqual(rankFlaws({ ...complete, phoneShown: false }, { rating: 4.8, reviews: 90 }, { callDriven: true }), [], 'no phone number shown: "not tappable" cannot be claimed');
const plumber = rankFlaws(complete, { rating: 4.8, reviews: 90 }, { callDriven: true });
assert.match(plumber[0]!, /not a tap to call link/, 'for a trade that lives on phone calls it is a real finding');
assert.equal(plumber.length, 3, 'minor findings ride along once there is a major one');
const aiFlaw = 'there is no way to order pickup from the site, so an order can only be placed by phone';
const review = { has: ['online menu'], missing: [{ feature: 'online ordering' as const, flaw: aiFlaw }], detail: null, ai_idea: null, owner: null };
assert.deepEqual(rankFlaws({ ...healthy, telLinks: 1, review }, { rating: 4.8, reviews: 500 }), [aiFlaw], 'AI findings replace the fixed booking/chat lines');
assert.deepEqual(rankFlaws({ ...healthy, telLinks: 1, review: { ...review, missing: [] } }, { rating: 4.8, reviews: 500 }), [], 'a clean AI review does not fall back to the fixed lines');

assert.deepEqual(
  ['Aspen Dental - Wichita, KS W.', 'Rusty Eck Ford', 'Subaru of Wichita', 'Great Clips', 'Just Right Auto Repair', 'Honda Repair Specialists'].map((n) => looksLikeChain(n, 'Auto repair')),
  [true, true, true, true, false, false],
);
assert.equal(looksLikeChain('Ford Plumbing', 'Plumbing'), false, 'a surname is not a dealership');
assert.deepEqual(notAVendor(['safeguarding@vagaro.com', 'help@support.squarespace.com', 'bistro@lemaraisinc.com']), ['bistro@lemaraisinc.com'], "a booking vendor's address is not the business");
assert.deepEqual(rankFlaws({ ...healthy, telLinks: 1, booking: ['Jobber'], chat: ['Podium'], httpStatus: 403 }), [], 'a refusal to a robot is not an error a visitor sees');
assert.match(rankFlaws({ ...healthy, httpStatus: 404 })[0]!, /HTTP 404/);
assert.deepEqual(rankFlaws({ ...healthy, redirectedOffsite: 'parentgroup.com' }), [], 'an address that forwards elsewhere is not a finding');
assert.deepEqual(ownAddresses(['safeguarding@vagaro.com'], 'vagaro.com'), []);
assert.deepEqual(ownAddresses(['Owner@Biz.com', 'hello@webdesigner.io', 'shop@gmail.com', 'support@vendor.com'], 'biz.com'), ['Owner@Biz.com', 'shop@gmail.com'], 'a designer credit or vendor address is not theirs');

const sr = await import('../src/modules/siteReview');
assert.equal(sr.expectedFeatures('HVAC').category, 'home or property service');
assert.equal(sr.expectedFeatures('Hair salon').expected[0], 'online booking');
assert.equal(sr.expectedFeatures('Coffee shop').expected[0], 'online ordering');
assert.equal(sr.expectedFeatures('Jewelry store').category, 'retail');
assert.equal(sr.expectedFeatures('Widget wrangler').category, 'local service business');
assert.deepEqual(sr.toolFeatures(['Toast', 'OpenTable', 'Podium'], 'restaurant').sort(), ['after-hours answers', 'online menu', 'online ordering', 'online reservations']);
assert.deepEqual(sr.toolFeatures(['Square'], 'salon or personal care'), ['online booking']);
assert.deepEqual(sr.toolFeatures(['Square'], 'coffee shop').sort(), ['online menu', 'online ordering']);
const seen = sr.evidenceFeatures(['Order Online', 'Gift Cards', 'Our Menu'], 'Open daily 7am to 3pm. Ask about catering.');
for (const f of ['online ordering', 'gift cards', 'online menu', 'hours and location', 'catering inquiries'] as const) assert.ok(seen.includes(f), `the site's own words prove ${f}`);
assert.equal(sr.evidenceFeatures(['Home', 'About'], 'Family owned since 1990.').length, 0);
const steakhouse = sr.reviewPlan({ niche: 'Restaurant', tools: ['OpenTable'], links: ['Menu'], pages: [{ url: 'x', text: 'We offer takeout.' }], hasForm: false });
const bar = { niche: 'Restaurant', tools: [], links: ['Home', 'Events'], hasForm: false };
assert.equal(sr.reviewPlan({ ...bar, pages: [{ url: 'x', text: 'Craft cocktails and live music since 2011.' }] }).expected.includes('online ordering'), false, 'no sign of takeout: not having online ordering is their choice');
assert.equal(sr.reviewPlan({ ...bar, pages: [{ url: 'x', text: 'Call us for takeout.' }] }).expected.includes('online ordering'), true);
assert.equal(sr.aiIdeaFor('Coffee shop', ['online ordering']).includes('order-ahead'), false, 'never pitch a tool they already have');
assert.match(sr.aiIdeaFor('Coffee shop'), /order-ahead/);
assert.deepEqual(['Jane Smith', 'Mary J. Blige', 'Our Team', 'Wichita Kansas', 'jane smith', 'Zorblat Quux'].map((x) => sr.plausibleOwner(x)), [true, true, false, false, false, false]);
assert.ok(sr.BROKEN_CLAIM_RE.test('the mobile order link returns a page not found error'), 'the model saying a link is broken is a guess; the fixed check asks the server');
const trade = { niche: 'Plumbing', tools: [], links: ['Home', 'Contact Us'], pages: [{ url: 'x', text: 'Call us today.' }] };
assert.equal(sr.reviewPlan({ ...trade, hasForm: false }).proven.includes('quote requests'), false, 'a "Contact us" link is not a quote form');
assert.equal(sr.reviewPlan({ ...trade, hasForm: true }).proven.includes('quote requests'), true, 'a real inquiry form is');
assert.equal(steakhouse.expected.includes('online ordering'), false, 'a sit-down restaurant on OpenTable is not pitched pickup ordering');
for (const guess of ['customers likely have to call', 'the menu is not on the homepage', 'gift cards could be more prominent', 'it relies on a third-party app']) assert.ok(sr.NITPICK_RE.test(guess), guess);
assert.equal(sr.NITPICK_RE.test('there is no way to request a quote on the site, so a visitor after hours has to wait until morning to call'), false);

const pitch = await import('../src/modules/pitch');
const { validatePitch } = pitch;
for (const v of pitch.VARIANTS) {
  const ctx = { greeting: v.input.greeting, closing: v.closing, domain: v.input.website, noticed: v.input.noticed, local: v.input.city === 'Wichita' };
  assert.deepEqual(validatePitch({ subject: v.subject, body: v.body }, ctx), [], `the worked example for "${v.closing}" obeys its own rules`);
  assert.equal(v.body.startsWith('My name is') || /competitor|many customers/i.test(v.body), false);
}
const v0 = pitch.VARIANTS[0];
const good = { subject: v0.subject, body: v0.body };
const ctx0 = { greeting: 'Hi Cora,', closing: v0.closing, domain: 'creamcart.com' };
const broken = (body: string, c: Parameters<typeof validatePitch>[1] = ctx0) => validatePitch({ ...good, body }, c).join(' | ');
// "Here in Wichita" only to a business in Wichita.
assert.match(broken(good.body, { ...ctx0, local: false }), /not in Wichita/);
assert.doesNotMatch(broken(good.body, { ...ctx0, local: true }), /not in Wichita/);
assert.doesNotMatch(broken(good.body.replace('here in Wichita', 'in Wichita, Kansas'), { ...ctx0, local: false }), /not in Wichita/);
assert.match(validatePitch(good, { ...ctx0, greeting: 'Hi Sam,' }).join(' '), /start with exactly "Hi Sam,"/);
assert.match(broken(`${good.body}\n\nBest regards,\nDavis`), /must end with exactly/);
assert.match(broken(good.body.replace('Bint and Associates', 'my firm')), /who is writing/);
assert.match(broken(good.body.replace('on the site, so', 'on the site — so')), /dash/);
assert.match(broken(good.body.replace('I can put together', 'I have prepared')), /banned phrase "I have prepared"/);
assert.match(broken(good.body.replace('while you are open.', 'while you are open, and many customers will often go to a competitor.')), /banned phrase/);
assert.match(broken(good.body.replace('at no charge.', 'at no charge, see bit.ly/demo or evil-site.com.')), /web address/);
assert.match(broken(good.body.replace('at no charge.', 'at no charge. Call (316) 555-0100.')), /phone number/);
assert.match(broken(good.body.replace('place a pickup order', 'get a job done'), { ...ctx0, food: true } as typeof ctx0), /food business/);
assert.match(broken(good.body.replace('at no charge.', 'at no charge. I made this for another local restaurant.')), /past work/);
assert.match(broken(`${good.body.slice(0, -v0.closing.length)}${'word '.repeat(120)}${v0.closing}`), /body is \d+ words/);
assert.match(validatePitch({ ...good, subject: 'Creamcart website: ordering' }, ctx0).join(' '), /must not say/);
assert.match(validatePitch({ ...good, subject: 'ordering ahead at creamcart' }, ctx0).join(' '), /sentence case/);
assert.match(validatePitch({ ...good, subject: 'Hi' }, ctx0).join(' '), /subject is 1 words/);
assert.match(broken(`${good.body} This will elevate your business!`), /banned phrase "elevate".*exclamation/);
const gn = (verified_email: string, business_name = 'Creamcart', owner_first_name: string | null = null) => pitch.greetingName({ verified_email, business_name, owner_first_name });
assert.deepEqual(
  ['cora@creamcart.com', 'wes@quietbean.co', 'info@x.com', 'events@x.com', 'jsmith@x.com', 'rj@x.com', 'creamcart@gmail.com', 'riverstonebakery@yahoo.com', 'steve@x.com', 'tomt@x.com', 'bettyvance@yahoo.com', 'hanksautoinc@hotmail.com'].map((e) => gn(e, e.startsWith('hanks') ? 'Hanks Automotive' : 'Creamcart')),
  ['Cora', 'Wes', null, null, null, null, null, null, 'Steve', null, 'Betty', null],
  'a first name plus a surname in a personal mailbox is a person; initials, roles and the shop itself are not',
);
const greet = (business_name: string, verified_email = 'info@x.com', city = 'Wichita') => pitch.greetingFor({ business_name, verified_email, city, owner_first_name: null });
assert.deepEqual(
  [greet("J.Lee's Bakery Wichita"), greet('The Sparrow'), greet('OKO | Oyster & Grill'), greet('Lark Cakes Sweet Shop Since 1971'), greet('Plumbing Solutions Of Wichita Inc'), greet('SalonQ', 'bettyvance@yahoo.com')],
  ["Hi J.Lee's Bakery team,", 'Hi Sparrow team,', 'Hi OKO team,', 'Hello,', 'Hi Plumbing Solutions team,', 'Hi Betty,'],
  'the business is greeted by the name its owner uses, without the town or a tagline',
);
assert.deepEqual([greet('Vora Restaurant European'), greet('Fairmount Coffee Company'), greet('Just Right Auto Repair')], ['Hi Vora team,', 'Hi Fairmount Coffee team,', 'Hi Just Right team,'], 'two words at most, no trailing descriptor');
assert.match(broken(good.body.replace('there is no way to place a pickup order on the site', 'a visitor cannot use the site')), /overstated/);
assert.match(validatePitch({ subject: v0.subject, body: `Hi Cora,\n\nI was on creamcart.com this week and noticed ${v0.input.noticed}.\n\n${v0.intro[0]} ${v0.input.offer}. ${v0.closing}` }, { ...ctx0, noticed: v0.input.noticed }).join(' '), /word for word/);
assert.equal(gn('grace@gracebakery.com', 'Grace Bakery'), null, 'the shop, not a person');
assert.equal(gn('info@x.com', 'X', 'Jade'), 'Jade');
const dom = (business_name: string, root_domain: string | null) => pitch.recognizableDomain({ business_name, root_domain });
assert.deepEqual(
  [dom('Coffee Daze', 'coffeedazeict.com'), dom('Lottē', 'lotteict.com'), dom('Copper Oven Cafe & Bakery', 's4shops.com'), dom('The Envision Bistro at NICHE', 'nicheks.com'), dom('X', null)],
  ['coffeedazeict.com', 'lotteict.com', null, 'nicheks.com', null],
  'a domain the owner would not recognize as theirs is never named',
);
assert.match(pitch.leadOffer({ audit_primary_flaw: aiFlaw, audit_raw_json: JSON.stringify({ ...healthy, review }) }), /pickup ordering on your own website/);
assert.match(pitch.leadOffer({ audit_primary_flaw: 'on a phone, the page is wider than the screen, so it slides sideways and part of it is cut off', audit_raw_json: null }), /screenshot of how it looks on a phone and a short note on how to fix it/, 'the picture is offered, not attached');
assert.match(pitch.leadOffer({ audit_primary_flaw: 'the "Catering Menu" link on your homepage leads to an error page', audit_raw_json: null }), /where that link should point/, 'one named link: the offer is the fix for that link');
assert.match(pitch.leadOffer({ audit_primary_flaw: '10 links on your homepage lead to an error page, including "Learn More"', audit_raw_json: null }), /where each one should point/, 'several links: the list');
assert.equal(new Set(pitch.VARIANTS.map((v) => v.intro[0])).size, pitch.VARIANTS.length, 'no two structures share an introduction sentence');
const parsed = pitch.parsePitchJson('```json\n{"subject":"Quick Heads Up","body":"Hi there,\\r\\nText."}\n```');
assert.ok(parsed.ok && parsed.pitch.subject === 'Quick Heads Up' && parsed.pitch.body === 'Hi there,\nText.');
assert.equal(pitch.parsePitchJson('{"subject":"x"}').ok, false);

// Merging another device's leads.db: an older schema (fewer columns) works, newer copy wins, new ones are added, SENT is never undone.
const client = await import('../src/db/client');
const { mergeLeadsFrom } = client;
const { default: Database } = await import('better-sqlite3');
const otherFile = path.join(tmp, 'laptop.db');
const other = new Database(otherFile);
other.exec(`CREATE TABLE leads (id INTEGER PRIMARY KEY, dedupe_key TEXT UNIQUE, business_name TEXT, normalized_name TEXT, niche TEXT, city TEXT, state TEXT, status TEXT, outcome TEXT, created_at TEXT, updated_at TEXT);
  INSERT INTO leads VALUES (7, 'prairieheating.com', 'Prairie Heating (laptop)', 'CLARINDA HEATING', 'HVAC', 'Clarinda', 'IA', 'VERIFIED', NULL, '2026-01-01 00:00:00', '2999-01-01 00:00:00');
  INSERT INTO leads VALUES (8, 'laptoponly.com', 'Laptop Only Plumbing', 'LAPTOP ONLY PLUMBING', 'Plumbing', 'Shenandoah', 'IA', 'DISCOVERED', NULL, '2026-01-01 00:00:00', '2026-01-01 00:00:00');
  CREATE TABLE suppressions (value TEXT PRIMARY KEY, reason TEXT NOT NULL, created_at TEXT NOT NULL);
  INSERT INTO suppressions VALUES ('optedout@laptop.com', 'opted out (unsubscribe)', '2026-01-01 00:00:00');`);
assert.throws(() => mergeLeadsFrom(path.join(tmp, 'missing.db')), /no such file/);
assert.equal(updateLead(row.id, { status: 'SENT' }), true);
assert.equal(updateLead(row.id, { status: 'AUDITED' }), false, 'a sent lead never changes status again: a stale stage write is ignored');
assert.equal(updateLead(row.id, { audit_ssl_valid: 0 }, 'PITCHED'), false, 'a write that expects another status is ignored');
assert.deepEqual(mergeLeadsFrom(otherFile), { added: 1, updated: 0, unchanged: 1 }, 'a SENT lead must not be set back');
assert.equal(client.isSuppressed('optedout@laptop.com'), true, 'an opt-out recorded on another device holds here');
other.prepare("UPDATE leads SET status = 'SENT', outcome = 'replied' WHERE id = 7").run();
assert.equal(mergeLeadsFrom(otherFile).updated, 1);
assert.equal(db.prepare('SELECT outcome FROM leads WHERE id = ?').pluck().get(row.id), 'replied', 'an outcome recorded on another device arrives here');
other.prepare("UPDATE leads SET outcome = NULL, updated_at = '2999-01-02 00:00:00' WHERE id = 7").run();
mergeLeadsFrom(otherFile);
assert.equal(db.prepare('SELECT outcome FROM leads WHERE id = ?').pluck().get(row.id), 'replied', 'a newer copy that never heard of the reply does not erase it');
other.prepare("UPDATE leads SET status = 'VERIFIED', outcome = NULL, updated_at = '2999-01-03 00:00:00' WHERE id = 7").run();
other.close();
db.prepare("UPDATE leads SET status = 'AUDITED', outcome = NULL WHERE id = ?").run(row.id);
db.prepare("DELETE FROM leads WHERE dedupe_key = 'laptoponly.com'").run();
assert.deepEqual(mergeLeadsFrom(otherFile), { added: 1, updated: 1, unchanged: 0 });
const merged = db.prepare("SELECT business_name, status, website_url FROM leads WHERE dedupe_key = 'prairieheating.com'").get();
assert.deepEqual(merged, { business_name: 'Prairie Heating (laptop)', status: 'VERIFIED', website_url: 'https://prairieheating.com/' }, 'newer copy wins; columns it lacks are kept');

// Sending, with a mail server that only records. Four drafts: two approved, one not approved, one approved but opted out.
const { runOutreach, followUpDue, composeFollowUp, classifySendError, inSendWindow } = await import('../src/modules/outreach');
type Sent = { to: string; subject: string; text: string; inReplyTo?: string; list?: unknown };
const outbox: Sent[] = [];
let failWith: object | null = null;
const fakeMail = {
  sendMail: async (m: Sent) => {
    if (failWith) throw Object.assign(new Error('connection lost'), failWith);
    outbox.push(m);
    return { messageId: `<${outbox.length}@test>` };
  },
  close() {},
} as unknown as import('nodemailer').Transporter;
const queue = (name: string, email: string, approved: boolean) => {
  insertLead({ ...lead, dedupe_key: `${name}.com`, business_name: name, normalized_name: name.toUpperCase(), root_domain: `${name}.com`, niche: 'Bakery' });
  const id = z.number().parse(db.prepare('SELECT id FROM leads WHERE dedupe_key = ?').pluck().get(`${name}.com`));
  updateLead(id, { status: 'PITCHED', verified_email: email, pitch_subject: `Ordering ahead at ${name}`, pitch_body: v0.body, audit_primary_flaw: aiFlaw, audit_raw_json: JSON.stringify({ ...healthy, review }), approved_at: approved ? new Date().toISOString() : null });
  return id;
};
const { z } = await import('zod');
const [a, b, unapproved, optedOut] = [queue('alpha', 'cora@alpha.com', true), queue('beta', 'owner@beta.com', true), queue('gamma', 'owner@gamma.com', false), queue('delta', 'stop@delta.com', true)];
client.addSuppression('delta.com', 'opted out (unsubscribe)');
const sendNow = { send: true, maxSends: 25, anyTime: true, skipInboxCheck: true };
const fast = { transport: fakeMail, gapMs: () => 0 };
const statusOf = (id: number) => db.prepare('SELECT status FROM leads WHERE id = ?').pluck().get(id);
assert.deepEqual(await runOutreach(sendNow, fast), { sent: 2, followUps: 0, failed: 0 });
assert.deepEqual(outbox.map((m) => m.to).sort(), ['cora@alpha.com', 'owner@beta.com'], 'only approved drafts go out, and never to an address that opted out');
assert.deepEqual([statusOf(a), statusOf(b), statusOf(unapproved), statusOf(optedOut)], ['SENT', 'SENT', 'PITCHED', 'SKIPPED']);
assert.ok(outbox[0]!.list && /1 Test Street/.test(outbox[0]!.text) && /reply "unsubscribe"/.test(outbox[0]!.text), 'every email carries the postal address and both ways to opt out');
assert.deepEqual(await runOutreach(sendNow, fast), { sent: 0, followUps: 0, failed: 0 }, 'a second run sends nothing twice');
assert.equal(client.claimForSend(unapproved), false, 'an unapproved draft cannot be claimed');
updateLead(unapproved, { approved_at: new Date().toISOString() });
assert.equal(client.claimForSend(unapproved), true);
assert.equal(client.claimForSend(unapproved), false, 'two senders cannot both claim one email');
updateLead(unapproved, { failure_reason: null, approved_at: null });

// Follow-ups: due after four days, in the same thread, written by the firm, and never once anything came back.
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
db.prepare('UPDATE leads SET sent_at = ? WHERE id IN (?, ?)').run(daysAgo(5), a, b);
updateLead(b, { outcome: 'replied', outcome_at: new Date().toISOString() });
assert.equal(followUpDue(client.getLead(a)!), 1);
assert.equal(followUpDue(client.getLead(b)!), null, 'no follow-up to someone who replied');
assert.equal(followUpDue({ ...client.getLead(a)!, sent_at: daysAgo(2) }), null);
outbox.length = 0;
assert.deepEqual(await runOutreach(sendNow, fast), { sent: 0, followUps: 1, failed: 0 });
assert.equal(outbox[0]!.subject, 'Re: Ordering ahead at alpha');
assert.equal(outbox[0]!.inReplyTo, client.getLead(a)!.smtp_message_id);
assert.match(outbox[0]!.text, /^Hi Cora,\n\nI wanted to follow up[\s\S]*The offer stands: I can put together a short demo of pickup ordering[\s\S]*We also build AI tools[\s\S]*wrote:\n> Hi Cora,/);
assert.deepEqual(await runOutreach(sendNow, fast), { sent: 0, followUps: 0, failed: 0 }, 'the same follow-up never goes twice');
assert.match(composeFollowUp(client.getLead(a)!, 2), /last note/);
db.prepare('UPDATE leads SET sent_at = ? WHERE id = ?').run(daysAgo(10), a);
assert.equal(followUpDue(client.getLead(a)!), null, 'not the same day as follow-up 1, however overdue');
assert.equal(followUpDue({ ...client.getLead(a)!, last_followup_at: daysAgo(5) }), 2);
assert.equal(followUpDue({ ...client.getLead(a)!, last_followup_at: daysAgo(5), smtp_message_id: null }), null, 'no thread to reply into');

// A connection that dies while the message is being handed over may have delivered it: park it, never retry.
failWith = { code: 'ETIMEDOUT', command: 'DATA' };
outbox.length = 0;
db.prepare('UPDATE leads SET followups_sent = 2 WHERE id = ?').run(a);
updateLead(unapproved, { approved_at: new Date().toISOString() });
assert.deepEqual(await runOutreach(sendNow, fast), { sent: 0, followUps: 0, failed: 1 });
assert.equal(statusOf(unapproved), 'FAILED');
assert.match(String(db.prepare('SELECT failure_reason FROM leads WHERE id = ?').pluck().get(unapproved)), /may have been delivered/);
{
  // An email that may have gone out can only be resolved by saying whether it was sent: never skipped and put back into review.
  const { applyAction: act } = await import('../src/gui/actions');
  assert.throws(() => act(client.getLead(unapproved)!, { action: 'skip' }), /may already have gone out/);
  db.prepare("UPDATE leads SET status = 'SKIPPED' WHERE id = ?").run(unapproved);
  assert.throws(() => act(client.getLead(unapproved)!, { action: 'restore' }), /may already have gone out/);
  db.prepare("UPDATE leads SET status = 'FAILED' WHERE id = ?").run(unapproved);
}
failWith = null;
assert.deepEqual(
  [{ responseCode: 451 }, { responseCode: 550 }, { code: 'ECONNECTION', command: 'CONN' }, { code: 'ETIMEDOUT', command: 'DATA' }, { code: 'ESOCKET' },
    { responseCode: 550, command: 'DATA', response: '550 5.4.5 Daily user sending quota exceeded' }, { responseCode: 550, command: 'MAIL FROM' }].map(classifySendError),
  ['deferred', 'rejected', 'retry', 'ambiguous', 'ambiguous', 'sender', 'sender'],
  'our own provider refusing is not the recipient refusing',
);
assert.deepEqual([new Date(2026, 10, 9, 10), new Date(2026, 10, 9, 18), new Date(2026, 10, 14, 10)].map((d) => inSendWindow(d)), [true, false, false], 'weekdays 8 to 5 only');

// A first cold email never carries an attachment, even when this device has the phone screenshot; the email offers it instead.
const { composeEmail } = await import('../src/modules/outreach');
const { screenshotPath, screenshotDir, leadToken } = await import('../src/utils/screens');
const phone = queue('epsilon', 'owner@epsilon.com', true);
db.prepare('UPDATE leads SET audit_primary_flaw = ? WHERE id = ?').run('on a phone, the page is wider than the screen, so it slides sideways and part of it is cut off', phone);
assert.equal(/P\.S\./.test(composeEmail(client.getLead(phone)!)), false);
fs.mkdirSync(screenshotDir(), { recursive: true });
fs.writeFileSync(screenshotPath(client.getLead(phone)!), 'jpeg');
outbox.length = 0;
assert.deepEqual(await runOutreach(sendNow, fast), { sent: 1, followUps: 0, failed: 0 });
const withShot = outbox[0] as Sent & { attachments?: { filename: string }[]; list: { unsubscribe: { url: string } } };
assert.equal(withShot.attachments, undefined, 'no attachment on first contact');
assert.equal(/P\.S\.|attached/.test(withShot.text), false);
assert.ok(withShot.list.unsubscribe.url.endsWith(`unsubscribe%20${leadToken('epsilon.com')}`), 'the unsubscribe link names the lead');

// Opting out: sent leads keep their history and get the outcome; unsent ones are skipped; the address is refused from then on.
assert.equal(client.suppressContact('cora@alpha.com'), 1);
assert.deepEqual(db.prepare('SELECT status, outcome FROM leads WHERE id = ?').get(a), { status: 'SENT', outcome: 'opted_out' });
assert.equal(client.isSuppressed('CORA@alpha.com'), true);
assert.equal(client.isSuppressed('someone@unrelated.com'), false);

// What comes back to the mailbox. The quoted original contains our own "unsubscribe" footer, which must not count.
const inbox = await import('../src/modules/inbox');
const open = [{ ...client.getLead(b)!, outcome: null }];
const reply = (body: string, from = 'owner@beta.com', subject = 'Re: Ordering ahead at beta') => ({ from, subject, source: `From: ${from}\nSubject: ${subject}\nContent-Type: text/plain; charset=utf-8\n\n${body}` });
const quotedOriginal = '\n\nOn November 5, Davis Bint wrote:\n> If you would prefer not to receive further emails, reply "unsubscribe" and I will not contact you again.';
assert.equal(inbox.classifyInbound(reply(`Yes, please send it over.${quotedOriginal}`), open)?.outcome, 'replied');
assert.equal(inbox.classifyInbound(reply(`Please remove me from your list.${quotedOriginal}`), open)?.outcome, 'opted_out');
assert.equal(inbox.classifyInbound(reply('Delivery to the following recipient failed permanently: owner@beta.com', 'mailer-daemon@googlemail.com', 'Delivery Status Notification (Failure)'), open)?.outcome, 'bounced');
assert.equal(inbox.classifyInbound(reply('I am out of the office until Monday.', 'owner@beta.com', 'Automatic reply: Ordering ahead at beta'), open), null);
assert.equal(inbox.classifyInbound(reply('Your invoice is attached.', 'billing@someoneelse.com', 'Invoice 42'), open), null);
assert.equal(inbox.classifyInbound(reply('Hi, a quick note about beta.com ... owner@beta.com', 'davis@bint.test', 'Ordering ahead at beta'), open), null, 'a copy of our own email is not their reply');
const qp = { from: 'mailer-daemon@googlemail.com', subject: 'Delivery Status Notification (Failure)', source: "From: mailer-daemon@googlemail.com\nContent-Transfer-Encoding: quoted-printable\nContent-Type: text/plain\n\nYour message wasn=27t delivered to owner@beta.=\ncom because the address couldn=27t be found.\n" };
assert.equal(inbox.classifyInbound(qp, open)?.outcome, 'bounced', 'an address split by quoted-printable is still found');
const allSent = client.getLeadsByStatus('SENT');
assert.equal(inbox.classifyInbound(reply('Your message is delayed and will be retried.', 'mailer-daemon@googlemail.com', 'Delivery Status Notification (Delay)'), allSent), null, 'a delay notice is not a dead address');
assert.equal(
  inbox.classifyInbound(reply('Delivery to owner@beta.com failed permanently.\nContent-Type: message/rfc822\n\nSubject: Ordering ahead\n\nYour site was temporarily down and delayed for me.', 'mailer-daemon@googlemail.com', 'Delivery Status Notification (Failure)'), open)?.outcome,
  'bounced',
  'words in the returned original do not make a hard bounce soft',
);
const oneClick = inbox.classifyInbound(reply('', 'owner.personal@gmail.com', `unsubscribe ${leadToken('epsilon.com')}`), allSent);
assert.deepEqual([oneClick?.outcome, oneClick?.lead?.id], ['opted_out', phone], 'an unsubscribe from another address is tied to the lead by its token');
const stranger = inbox.classifyInbound(reply('', 'someone@nowhere.com', 'Unsubscribe'), allSent);
assert.deepEqual([stranger?.lead, stranger?.address], [null, 'someone@nowhere.com'], 'an unsubscribe that matches no lead still suppresses that address');
inbox.recordInbound(stranger!);
assert.equal(client.isSuppressed('someone@nowhere.com'), true);
assert.equal(inbox.typedText('Content-Type: text/plain\nContent-Transfer-Encoding: quoted-printable\n\nSounds good, send=\n it over.\n> quoted'), 'Sounds good, send it over.');

const { leadFit } = await import('../src/modules/fit');
const prospect = client.getLead(b)!;
assert.deepEqual(leadFit({ ...prospect, verified_email: 'cora@beta.com' }).warnings, []);
assert.match(leadFit({ ...prospect, verified_email: 'wholesale@beta.com' }).warnings.join(' '), /wholesale@ mailbox/);
assert.match(leadFit({ ...prospect, verified_email: 'someone@parentgroup.com' }).warnings.join(' '), /not their own website/);
assert.ok(leadFit({ ...prospect, verified_email: 'cora@beta.com' }).score > leadFit({ ...prospect, verified_email: 'wholesale@parentgroup.com', email_verification_method: 'best_guess_unverified' }).score);

// What the app may do to a lead: each action checks the stage, a risky address needs an explicit yes, a sent lead stays sent.
const { applyAction, Refused, stageFor, ActionSchema } = await import('../src/gui/actions');
const guess = queue('zeta', 'owner@zeta.com', false);
db.prepare("UPDATE leads SET email_verification_method = 'best_guess_unverified' WHERE id = ?").run(guess);
const edits = { action: 'approve' as const, subject: 'Ordering ahead at zeta', body: v0.body, confirmRisk: false };
assert.throws(() => applyAction(client.getLead(guess)!, edits), Refused, 'a guessed address is not queued without a yes');
applyAction(client.getLead(guess)!, { ...edits, confirmRisk: true });
assert.ok(client.getLead(guess)!.approved_at);
applyAction(client.getLead(guess)!, { action: 'skip' });
assert.equal(statusOf(guess), 'SKIPPED');
applyAction(client.getLead(guess)!, { action: 'restore' });
assert.deepEqual([statusOf(guess), client.getLead(guess)!.approved_at, stageFor(client.getLead(guess)!)], ['PITCHED', null, 'PITCHED'], 'restored to where it was, and it needs approving again');
assert.throws(() => applyAction(client.getLead(guess)!, { action: 'outcome', outcome: 'replied', note: '' }), Refused);
assert.throws(() => applyAction(client.getLead(b)!, { action: 'skip' }), Refused, 'a sent lead cannot be skipped');
assert.throws(() => applyAction(client.getLead(b)!, { action: 'retry' }), Refused);
updateLead(guess, { approved_at: new Date().toISOString() });
client.claimForSend(guess);
assert.throws(() => applyAction(client.getLead(guess)!, { action: 'unapprove' }), /being sent right now/);

// The call list: every call is a note in the business's conversation; "interested" with an email lets you write to them.
{
  const callee = queue('zeta', 'x@zeta.com', false);
  db.prepare("UPDATE leads SET status = 'CALL', verified_email = NULL, phone = '(316) 555-0100' WHERE id = ?").run(callee);
  const call = (result: string, extra = {}) => applyAction(client.getLead(callee)!, ActionSchema.parse({ action: 'call', result, ...extra }));
  assert.throws(() => applyAction(client.getLead(b)!, ActionSchema.parse({ action: 'call', result: 'no_answer' })), Refused, 'only a business on the call list');
  call('no_answer');
  assert.deepEqual(db.prepare('SELECT status, call_attempts, outcome FROM leads WHERE id = ?').get(callee), { status: 'CALL', call_attempts: 1, outcome: null });
  call('interested', { note: 'Spoke to Ana, wants the mockup', email: 'Ana@Zeta.com' });
  assert.deepEqual(db.prepare('SELECT status, call_attempts, outcome, verified_email, email_verification_method FROM leads WHERE id = ?').get(callee),
    { status: 'CALL', call_attempts: 2, outcome: 'replied', verified_email: 'ana@zeta.com', email_verification_method: 'given_on_call' });
  assert.deepEqual(client.messagesFor('zeta.com').map((m) => m.body), ['Call: No answer.', 'Call: Interested. Spoke to Ana, wants the mockup Email: ana@zeta.com']);
  applyAction(client.getLead(callee)!, { action: 'read' });
  assert.ok(client.getLead(callee)!.last_read_at, 'opening the conversation marks it read');
}

// The AI caller's voice and first name: whatever it is called and sounds like, it says it is an AI first. No speech model is loaded here.
{
  const caller = await import('../src/modules/caller');
  const voice = await import('../src/modules/voice');
  const shop = { business_name: 'Night Owl Cafe', niche: 'Coffee shop', website_url: null, root_domain: null, audit_primary_flaw: null };
  for (const name of caller.CALLER_NAMES) assert.match(caller.respond(shop, null, null, name).say, new RegExp(`^Hi, this is ${name}, an AI assistant calling for Davis Bint of Bint and Associates`));
  const open = caller.respond(shop, null, null, 'Riley');
  assert.match(caller.respond(shop, open.state, { intent: 'who' }).say, /^I am Riley, an AI assistant calling for Davis Bint/);
  assert.match(caller.respond(shop, open.state, { intent: 'robot' }).say, /^Yes, I am an AI assistant/, 'a name never changes the answer to "is this a robot?"');
  assert.equal(caller.respond(shop, open.state, { intent: 'stop' }).state.name, 'Riley', 'the name stays with the call to its end, for the record of it');
  const lines = caller.callLines(shop, 'Riley');
  assert.equal(lines[0], open.say);
  assert.ok(lines.length > 20 && lines.every(Boolean) && new Set(lines).size === lines.length);
  assert.ok(lines.some((l) => l.startsWith('I am sorry to have bothered you')) && lines.some((l) => l.startsWith('Perfect.')), 'the lines spoken ahead of a call include the endings');
  assert.ok(!lines.some((l) => /a at b dot co/.test(l)), 'an email read back is never spoken ahead: it is whatever the person says');
  // Listening back to a clip: digits and punctuation do not matter, a swallowed first word does.
  assert.equal(voice.closeness('His number is 3 1 6, 5 5 5.', 'his number is three one six five five five'), 1);
  assert.ok(voice.heardRight('Is the owner available?', 'Is the owner available'));
  assert.ok(!voice.heardRight('Is the owner available?', 'The owner available?'), 'a clip that lost its first word is made again');
  assert.ok(!voice.heardRight('Yes, I am an AI assistant.', 'Damn any assistants.'));
  // The plainest answers are understood without the model (null: this must not reach it); anything mixed is left to it.
  for (const yes of ['Yes.', 'yeah', 'Yep, speaking.', 'Sure, go ahead.', 'This is she.']) assert.equal((await caller.classify(null as never, 'Is the owner available?', yes)).intent, 'yes', yes);
  for (const no of ['No.', 'No thanks.', "We're not interested."]) assert.equal((await caller.classify(null as never, 'Shall he send it?', no)).intent, 'no', no);
  assert.equal((await caller.classify(null as never, 'Is the owner available?', 'Yes, but who is this?')).intent, 'unclear', 'a mixed answer is the model\'s to label; without one it is unclear, never a yes');
  assert.equal((await caller.classify(null as never, 'Shall he send it?', 'No, and stop calling me.')).intent, 'stop');
  // With no voice on the device there is none to pick; the name is the one in settings, else one of ours.
  assert.equal(voice.voiceReady(), false);
  assert.equal(voice.persona().voice, null);
  assert.ok((caller.CALLER_NAMES as readonly string[]).includes(voice.persona().name));
  assert.equal(voice.persona(undefined, 'Sam').name, 'Sam');
  // A voice is only taken with the speaker's agreement, and only from a real recording.
  assert.throws(() => voice.addVoice('Davis', new Int16Array(24000 * 20).fill(3000), 24000, false), /permission/);
  assert.throws(() => voice.addVoice('Davis', new Int16Array(24000 * 3).fill(3000), 24000, true), /8 to 60 seconds/);
  assert.throws(() => voice.addVoice('Davis', new Int16Array(24000 * 20), 24000, true), /silent/);
  assert.deepEqual(voice.listVoices(), []);
}

// The AI caller: every line is the firm's own; the conversation is a fixed path, so it is tested without any model.
{
  const caller = await import('../src/modules/caller');
  const shop = { business_name: 'Night Owl Cafe | Coffee', niche: 'Coffee shop', website_url: 'https://www.facebook.com/nightowl', root_domain: null, audit_primary_flaw: null };
  const say = (state: Parameters<typeof caller.respond>[1], intent: (typeof caller.INTENTS)[number], text = '') => caller.respond(shop, state, { intent, text });
  const open = caller.respond(shop, null, null);
  assert.match(open.say, /^Hi, this is an AI assistant calling for Davis Bint of Bint and Associates L L C, a web designer in Wichita, Kansas, about a website for Night Owl Cafe\./, 'it says it is an AI, for whom and why, before anything else');
  const offer = say(open.state, 'yes');
  assert.match(offer.say, /^When Davis looked Night Owl Cafe up, he could not find a website of its own, only a Facebook page\. He would like to put together a picture of what a website for Night Owl Cafe could look like.*menu/s, 'no picture made: it is offered, not claimed');
  // Only what the record shows: "here" only to a Wichita business, a picture only when one was made, a finding only when the check found it.
  assert.match(caller.respond({ ...shop, city: 'Wichita' }, null, null).say, /a web designer here in Wichita,/);
  assert.match(caller.respond({ ...shop, city: 'Farragut', state: 'IA' }, null, null).say, /a web designer in Wichita, Kansas,/);
  assert.match(say(open.state, 'yes').say, /would like to put together/);
  assert.match(caller.respond({ ...shop, mockup: true }, open.state, { intent: 'yes' }).say, /He has put together a picture/);
  const site = { business_name: 'Osaka Cuisine', niche: 'Restaurant', website_url: 'https://osakaks.com', root_domain: 'osakaks.com', audit_primary_flaw: 'web server refuses connections, so the site is down', city: 'Wichita' };
  assert.match(caller.respond(site, null, null).say, /about the website for Osaka Cuisine\./);
  assert.match(caller.respond(site, open.state, { intent: 'yes' }).say, /^Davis looked at your website and noticed that it was not loading when he checked it\./);
  assert.match(caller.respond({ ...site, audit_primary_flaw: 'something the caller has no words for' }, open.state, { intent: 'yes' }).say, /^Davis looked at your website and has a couple of ideas/, 'an unknown finding is not named');
  assert.ok(caller.factSheet({ ...shop, city: 'Tabor', state: 'IA' }).some((f) => /not "here"/.test(f)));
  const said = (business_name: string, city = 'Wichita', state = 'KS') => caller.shopName({ business_name, city, state });
  assert.deepEqual(
    [said('ICT POWERHOUSE LLC'), said('BLALOCK SEAFOOD RESTAURANT | Southern'), said('Crispy Donuts Wichita'), said('My Chic Boutique Ottumwa Iowa', 'Ottumwa', 'IA'), said('Farragut Oil Inc', 'Farragut', 'IA'), said('Guatemaltecos Restaurant LLC'), said('Wichita Wagyu'), said('Paranormal.Cafe')],
    ['ICT Powerhouse', 'Blalock Seafood Restaurant', 'Crispy Donuts', 'My Chic Boutique', 'Farragut Oil', 'Guatemaltecos Restaurant', 'Wichita Wagyu', 'Paranormal.Cafe'],
  );
  for (const l of caller.callLines({ ...shop, city: 'Tabor', state: 'IA' })) assert.ok(!/here in Wichita|has put together|free website/.test(l), l);
  assert.equal(offer.state.step, 'offer');
  const askEmail = say(offer.state, 'yes');
  assert.equal(askEmail.state.step, 'email');
  const confirm = say(askEmail.state, 'email', 'sure, it is s a m at gmail dot com');
  assert.deepEqual([confirm.state.step, confirm.state.email], ['confirm', 'sam@gmail.com']);
  assert.match(confirm.say, /I have sam at gmail dot com\. Is that right\?/, 'the address is read back, the way a person would say it, before it is trusted');
  const wrong = say(confirm.state, 'no');
  assert.deepEqual([wrong.state.step, wrong.state.spell], ['email', true], 'a wrong address is asked for again, spelled');
  assert.match(say(wrong.state, 'email', 'sam@gmail.com').say, /I have s a m, at gmail dot com/, 'the second read-back is letter by letter');
  const yes = say(confirm.state, 'yes').state;
  assert.deepEqual([yes.step, yes.result, yes.email], ['done', 'interested', 'sam@gmail.com']);
  // Questions are answered and the open question is asked again, in its short form; the conversation does not move on.
  assert.match(say(offer.state, 'cost').say, /free, with no obligation.*Shall he send it\?/s);
  assert.match(say(offer.state, 'robot').say, /^Yes, I am an AI assistant/);
  assert.equal(say(offer.state, 'robot').state.step, 'offer');
  assert.ok(say(offer.state, 'what').say.length < offer.say.length, 'asked to repeat, it gives the short version');
  // Ways out.
  assert.equal(say(offer.state, 'no').state.result, 'not_interested');
  assert.equal(say(open.state, 'stop').state.result, 'do_not_call');
  assert.match(say(open.state, 'stop').say, /will not call this number again/);
  assert.deepEqual([say(open.state, 'voicemail').say, say(open.state, 'voicemail').state.result], ['', 'no_answer'], 'voicemail: hang up, leave nothing');
  assert.equal(say(open.state, 'busy').state.result, 'call_back', 'a busy owner is let go without another question');
  const later = say(open.state, 'no'); // "is the owner available?" "no"
  assert.equal(later.state.step, 'callback');
  assert.deepEqual([say(later.state, 'unclear', 'after two on weekdays').state.result, say(later.state, 'unclear', 'after two on weekdays').state.note], ['call_back', 'after two on weekdays']);
  const missed = say(open.state, 'unclear');
  assert.equal(missed.state.step, 'owner');
  assert.equal(say(missed.state, 'unclear').state.result, 'call_back', 'two answers it cannot understand hand the call to Davis');
  let loop = offer.state;
  for (let i = 0; i < 20 && loop.step !== 'done'; i++) loop = say(loop, 'who').state;
  assert.equal(loop.result, 'call_back', 'a line that only asks questions cannot hold the call open forever');
  assert.deepEqual(
    ['my email is Sam.Ortiz@Gmail.com.', 'sam at gmail dot com', 'it is j o e underscore b at nightowl dot com', "it's wanderer cafe ict at gmail dot com", 'we are at the corner of main', 'we close at 5.30', 'no thanks'].map(caller.spokenEmail),
    ['sam.ortiz@gmail.com', 'sam@gmail.com', 'joe_b@nightowl.com', 'wanderercafeict@gmail.com', null, null, null],
    'written or spoken, a spelled-out name is joined; ordinary speech is not an address',
  );
  // What the person meant, where the model is not asked at all: a stop request, a voicemail greeting, an address once one was asked for.
  const never = { chat: { completions: { create: () => { throw new Error('the model must not be needed here'); } } } } as never;
  assert.equal((await caller.classify(never, '', 'Stop calling, look me up at donotcall.gov')).intent, 'stop', 'a stop request wins over anything that looks like an address');
  assert.equal((await caller.classify(never, '', 'please take us off your list')).intent, 'stop');
  assert.equal((await caller.classify(never, '', 'You have reached Night Owl. Leave a message after the tone.')).intent, 'voicemail');
  assert.deepEqual(await caller.classify(never, '', 'sam at gmail dot com', 'email'), { intent: 'email', email: 'sam@gmail.com', text: 'sam at gmail dot com' });
  assert.equal((await caller.classify(never, '', 'we are open at noon dot com', 'owner')).intent, 'unclear', 'no address is looked for before one is asked for; a model failure is "unclear", never a yes');
  assert.equal(caller.sayPhone('(316) 555-0100'), '3 1 6, 5 5 5, 0 1 0 0');
  // "Don't call again" from the operator's own buttons: the number is blocked for good.
  const dnc = queue('eta', 'x@eta.com', false);
  db.prepare("UPDATE leads SET status = 'CALL', verified_email = NULL, phone = '(316) 555-0142' WHERE id = ?").run(dnc);
  applyAction(client.getLead(dnc)!, ActionSchema.parse({ action: 'call', result: 'do_not_call' }));
  assert.equal(client.getLead(dnc)!.outcome, 'opted_out');
  assert.ok(client.isPhoneBlocked('+1 316-555-0142') && !client.isPhoneBlocked('(316) 555-0143'), 'matched on the digits, however the number is written');
  const twin = queue('iota', 'x@iota.com', false);
  db.prepare("UPDATE leads SET status = 'CALL', verified_email = NULL, phone = '316.555.0199' WHERE id = ?").run(twin);
  const twin2 = queue('kappa', 'x@kappa.com', false);
  db.prepare("UPDATE leads SET status = 'CALL', verified_email = NULL, phone = '(316) 555-0199' WHERE id = ?").run(twin2);
  applyAction(client.getLead(twin)!, ActionSchema.parse({ action: 'call', result: 'do_not_call' }));
  assert.equal(client.getLead(twin2)!.outcome, 'opted_out', 'another listing on the same number is closed too');
  const redo = queue('lambda', 'x@lambda.com', false);
  db.prepare("UPDATE leads SET status = 'CALL', verified_email = NULL, phone = '(316) 555-0111' WHERE id = ?").run(redo);
  const when = new Date(Date.now() + 86_400_000).toISOString();
  applyAction(client.getLead(redo)!, ActionSchema.parse({ action: 'call', result: 'call_back', callbackAt: when }));
  assert.deepEqual([client.getLead(redo)!.callback_at, client.getLead(redo)!.call_attempts], [when, 1]);
  applyAction(client.getLead(redo)!, ActionSchema.parse({ action: 'call', result: 'not_interested' }));
  applyAction(client.getLead(redo)!, { action: 'call_undo' });
  assert.deepEqual([client.getLead(redo)!.outcome, client.getLead(redo)!.call_attempts, client.messagesFor('lambda.com').length], [null, 1, 1], 'a mis-clicked result is taken back');
  applyAction(client.getLead(redo)!, ActionSchema.parse({ action: 'set_email', email: 'Owner@Lambda.com' }));
  assert.equal(client.getLead(redo)!.verified_email, 'owner@lambda.com', 'an address that comes after the call can be added');
  // A business found for calling goes to the call list, once, and only with a number.
  insertLead({ ...lead, dedupe_key: 'tel-theta', business_name: 'Theta', normalized_name: 'THETA', root_domain: null, phone: '(316) 555-0177' });
  assert.equal(client.addToCallList('tel-theta'), true);
  assert.equal(client.addToCallList('tel-theta'), false);
  assert.equal(statusOf(z.number().parse(db.prepare("SELECT id FROM leads WHERE dedupe_key = 'tel-theta'").pluck().get())), 'CALL');
}

// The settings file: a line must come back from dotenv exactly as it went in.
const { envLine } = await import('../src/config');
const { parse } = await import('dotenv');
for (const v of ['smtp.gmail.com', '1 Main St, Suite #2, Wichita', 'p@ss\\nword"x', "O'Brien & Sons", 'has $dollar and space']) {
  assert.equal(parse(envLine('K', v)).K, v, `"${v}" survives a round trip through the settings file`);
}
assert.throws(() => envLine('K', 'two\nlines'), /line break/);

// Saved sessions: filing the page away hides it from every stage but deletes nothing; emails already sent carry on.
{
  const onPage = client.listLeads().length;
  const openSent = client.getOpenSentLeads().length;
  const drafts = client.getLeadsByStatus('PITCHED').length;
  assert.ok(onPage > 0);
  const onCallList = db.prepare("SELECT COUNT(*) FROM leads WHERE status = 'CALL'").pluck().get() as number;
  assert.ok(onCallList > 0);
  assert.equal(client.fileSession('Session test', 'email'), onPage - onCallList, 'clearing the email page leaves the call list alone');
  assert.equal(client.listLeads().length, onCallList);
  assert.equal(client.fileSession('Session test', 'calls'), onCallList, 'and the call list is cleared from its own page');
  assert.equal(client.listLeads().length, 0, 'the page is empty');
  assert.equal(client.listLeads(true).length, onPage, 'nothing is deleted');
  assert.equal(client.getLeadsByStatus('PITCHED').length, 0, 'a draft that was filed away is not sent');
  assert.equal(client.getOpenSentLeads().length, openSent, 'emails already sent keep their follow-ups');
  assert.equal(client.getLeadsByStatus('SENT').length > 0, true, 'and their replies are still looked for');
  assert.equal(insertLead({ ...lead, dedupe_key: 'alpha.com', business_name: 'alpha again', normalized_name: 'ALPHA AGAIN' }), false, 'a later search cannot bring a filed business back');
  assert.ok(client.lookUp('alpha').some((l) => l.session === 'Session test'), 'it can be looked up: seen before, and where');
  assert.deepEqual(client.listSessions().map((s) => [s.name, s.businesses]), [['Session test', onPage]]);
  assert.equal(client.restoreSession('Session test'), onPage);
  assert.equal(client.getLeadsByStatus('PITCHED').length, drafts, 'putting it back restores the page as it was');
}

// How a site works on a phone: what leads an email, what only rides along, and what is left alone.
{
  const { usabilityFindings, FIRST_SCREEN_FINDING } = await import('../src/modules/usability');
  const { evidenceFeatures } = await import('../src/modules/siteReview');
  const fine = { screenHeight: 800, pageHeight: 4000, words: 400, firstScreenWords: 20, firstScreenActions: ['order now'], topActions: ['order now', 'call'], hoursAt: 0.9, phoneAt: 0.05, addressAt: 0.9, contactLink: true, bodyFontPx: 16, pdfMenus: [], htmlMenu: true, hoursHint: false, firstScreenSeen: false, overlay: false, oldMarkup: [] };
  assert.deepEqual(usabilityFindings(fine, 'restaurant'), { major: [], minor: [] }, 'an ordinary good site has nothing to report');
  // Lakeside Tavern as measured: three menus that are PDFs, nothing else to read a menu from.
  assert.deepEqual(usabilityFindings({ ...fine, pdfMenus: ['LUNCH', 'DINNER', 'DRINK'], htmlMenu: false }, 'restaurant').major, ['the "LUNCH", "DINNER" and "DRINK" menus open as PDF files, which are small and hard to read on a phone']);
  assert.deepEqual(usabilityFindings({ ...fine, pdfMenus: ['Catering Menu'], htmlMenu: true }, 'restaurant').major, [], 'a PDF beside a normal menu page is fine');
  const buried = { ...fine, phoneAt: 0.95, contactLink: false, topActions: ['order now'] };
  assert.match(usabilityFindings(buried, 'coffee shop').major[0]!, /^on a phone, your hours, address and phone number are at the very bottom of the home page, a long scroll down$/);
  assert.deepEqual(usabilityFindings(buried, 'home or property service').major, [], 'only for places people walk into');
  assert.deepEqual(usabilityFindings({ ...buried, contactLink: true }, 'coffee shop').major, [], 'a contact page in the menu answers it');
  assert.deepEqual(usabilityFindings({ ...buried, topActions: ['directions'] }, 'coffee shop').major, [], 'so does a directions button near the top');
  assert.deepEqual(usabilityFindings({ ...buried, pageHeight: 1600 }, 'coffee shop').major, [], 'on a short page nothing is buried');
  assert.deepEqual(usabilityFindings({ ...buried, topActions: ['call now'] }, 'coffee shop').major, []);
  assert.deepEqual(usabilityFindings({ ...buried, hoursHint: true }, 'coffee shop').major, [], '"Open daily 7-3" near the top: the hours are not buried');
  assert.deepEqual(usabilityFindings({ ...fine, firstScreenWords: 0, firstScreenActions: [], firstScreenSeen: true }, 'restaurant'), { major: [], minor: [] }, 'the picture showed words or a button: nothing is said about the first screen');
  assert.deepEqual(rankFlaws({ ...complete, review: { has: ['online ordering'], missing: [], detail: null, ai_idea: null, owner: null }, usability: { ...fine, pdfMenus: ['Menu'], htmlMenu: false } }, { rating: 4.8, reviews: 90 }, { category: 'restaurant' }), [], 'an ordering page is a readable menu');
  assert.deepEqual(usabilityFindings({ ...fine, firstScreenWords: 0, firstScreenActions: [] }, 'restaurant').major, [FIRST_SCREEN_FINDING]);
  assert.deepEqual(usabilityFindings({ ...fine, firstScreenWords: 0, firstScreenActions: [], overlay: true }, 'restaurant').major, [], 'a pop-up over the first screen: nothing is claimed about what is under it');
  assert.deepEqual(usabilityFindings({ ...fine, firstScreenWords: 0 }, 'restaurant'), { major: [], minor: ['the first screen on a phone has no words saying what you offer'] }, 'a picture with a button on it is a style, not a fault');
  assert.deepEqual(usabilityFindings({ ...fine, bodyFontPx: 14 }, 'restaurant').minor, [], '14 pixels is not flagged');
  assert.match(usabilityFindings({ ...fine, bodyFontPx: 11 }, 'restaurant').minor[0]!, /11 pixels/);
  assert.deepEqual(usabilityFindings({ ...fine, oldMarkup: ['<font> tags', 'tables used for layout'] }, 'retail').major, [], 'old code is context for the reviewer, never the reason for an email');
  assert.equal(usabilityFindings({ ...fine, oldMarkup: ['<center> tags'] }, 'retail').major.length, 0, 'one old tag alone does not lead an email');
  // A measured finding reaches the ranking, and only minor ones do not make a lead.
  assert.ok(rankFlaws({ ...complete, usability: { ...fine, pdfMenus: ['Menu'], htmlMenu: false } }, { rating: 4.8, reviews: 90 }, { category: 'restaurant' })[0]!.startsWith('the "Menu" menu opens as a PDF file'));
  assert.deepEqual(rankFlaws({ ...complete, usability: { ...fine, bodyFontPx: 11 } }, { rating: 4.8, reviews: 90 }, { category: 'restaurant' }), []);
  assert.ok(!evidenceFeatures(['Menus'], 'Lakeside Tavern Bar & Grill | All Rights Reserved | Privacy Policy').includes('online reservations'), 'a copyright line is not a reservation');
  assert.ok(evidenceFeatures(['Reserve a table'], '').includes('online reservations'));
}

// Finding an address: which Facebook links count, whose page it is, tidying what was found, and the second look.
{
  const { facebookPageUrl, samePlace, introBlock } = await import('../src/modules/social');
  const fbPage = 'Log In\nRays Bayou Kitchen \nMore\nPosts\nAbout\nPhotos\nIntro\nCajun favorites\nPage · American Restaurant\n(316) 555-0142\nRaysBayouKitchen@gmail.com\nPhotos\nSee all photos\nSend resumes to hr@staffingco.com\n';
  assert.deepEqual(introBlock(fbPage).match(/\S+@\S+/g), ['RaysBayouKitchen@gmail.com'], 'an address in a post under the contact block is not theirs');
  assert.equal(introBlock('Log In\nThis content isn\'t available right now'), '');
  assert.equal(facebookPageUrl('http://www.facebook.com/lilasbakerywichita?ref=ts'), 'https://www.facebook.com/lilasbakerywichita');
  assert.equal(facebookPageUrl('https://m.facebook.com/Elm-Creek-Boutique-100000000000002/'), 'https://www.facebook.com/Elm-Creek-Boutique-100000000000002');
  assert.equal(facebookPageUrl('https://www.facebook.com/profile.php?id=100000000000001&mibextid=x'), 'https://www.facebook.com/profile.php?id=100000000000001');
  assert.equal(facebookPageUrl('https://www.facebook.com/people/Wanderer-Cafe/100000000000001/'), 'https://www.facebook.com/people/Wanderer-Cafe/100000000000001');
  assert.equal(facebookPageUrl('https://www.facebook.com/share/1AbCdEfGhI/?mibextid=wwXIfr'), 'https://www.facebook.com/share/1AbCdEfGhI/');
  for (const not of ['https://www.facebook.com/sharer/sharer.php?u=x', 'https://www.facebook.com/tr?id=1&ev=PageView', 'http://www.facebook.com/2008/fbml', 'http://facebook.com/squarespace', 'https://www.facebook.com/', 'https://notfacebook.com/shop', 'mailto:a@b.com', null]) {
    assert.equal(facebookPageUrl(not), null, `${not} is not a business page`);
  }
  const shop = { business_name: "Ray's Bayou Kitchen", phone: '(316) 555-0142' };
  assert.ok(samePlace(shop, 'Log In Forgot Account? Rays Bayou Kitchen 8.6K followers'), 'its name is at the top of the page');
  assert.ok(samePlace(shop, 'Some Other Name\nCall 316.555.0142'), 'or it shows the same phone number');
  assert.ok(!samePlace(shop, 'Northgate Marketing 2K followers. We build websites for every kitchen.'), "a designer's page is not theirs");
  assert.ok(!samePlace({ business_name: 'The Coffee House', phone: null }, 'Coffee House Design Studio'), 'common words alone do not identify a business');
  assert.ok(!samePlace({ business_name: 'West Side Auto', phone: null }, 'West Media Design 400 followers'), 'one short shared word is not enough');
  assert.ok(samePlace({ business_name: 'West Side Auto', phone: null }, 'West Side Auto Repair 400 followers'));

  const { cleanEmails } = await import('../src/modules/audit');
  assert.deepEqual(cleanEmails(['Admin@TidyHomeClean.com', 'dmin@tidyhomeclean.com', 'info@mysite.com', '%20owner@shop.com', 'ann@shop.com', 'joann@shop.com']), ['admin@tidyhomeclean.com', 'owner@shop.com', 'ann@shop.com', 'joann@shop.com']);
  assert.deepEqual(cleanEmails(['ted@shop.com', 'ed@shop.com']), ['ted@shop.com', 'ed@shop.com'], 'two people, not a cut-off address');
  assert.deepEqual(
    buildCandidates({ root_domain: 'casarosa.com', owner_first_name: null, owner_last_name: null, scraped_emails_json: '["wholesale@casarosa.com","info@casarosa.com"]' }),
    ['info@casarosa.com', 'owner@casarosa.com', 'wholesale@casarosa.com'], 'a department mailbox is the last resort, after the general one',
  );

  const { requeueNoRoute, noRouteUntouched } = await import('../src/db/client');
  for (const [key, set] of [['again-1', "status = 'CALL'"], ['again-2', "status = 'CALL', call_attempts = 1"], ['again-3', "status = 'CALL', failure_reason = 'calls: found for the call list'"], ['again-4', "status = 'SKIPPED'"]] as const) {
    insertLead({ ...lead, dedupe_key: key, business_name: key, normalized_name: key.toUpperCase(), root_domain: null, phone: null });
    db.prepare(`UPDATE leads SET failure_reason = 'verify: domain has no MX records', ${set} WHERE dedupe_key = ?`).run(key);
  }
  const again = noRouteUntouched().filter((l) => l.dedupe_key.startsWith('again-'));
  assert.deepEqual(again.map((l) => l.dedupe_key), ['again-1', 'again-4'], 'only businesses the email side gave up on, and nobody has called');
  const called = db.prepare("SELECT id FROM leads WHERE dedupe_key = 'again-2'").pluck().get() as number;
  assert.equal(requeueNoRoute(called, ['x@gmail.com']), false, 'a business that was called stays on the call list');
  assert.equal(requeueNoRoute(again[0]!.id, ['shop@gmail.com']), true);
  assert.deepEqual(db.prepare("SELECT status, scraped_emails_json FROM leads WHERE dedupe_key = 'again-1'").get(), { status: 'ENRICHED', scraped_emails_json: '["shop@gmail.com"]' });
  assert.equal(db.prepare("SELECT status FROM leads WHERE dedupe_key = 'again-4'").pluck().get(), 'SKIPPED', 'one with no address found is not moved');
  assert.match(composeEmail({ pitch_body: 'Hello.', email_verification_method: 'facebook_page' }), /P\.S\. I am writing to the address listed on your Facebook page\./);
  assert.doesNotMatch(composeEmail({ pitch_body: 'Hello.', email_verification_method: 'mx_plus_onsite_match' }), /Facebook/);
}

closeDb();
fs.rmSync(tmp, { recursive: true, force: true });
// The sample website picture: built from the listing only, and anything scraped is escaped.
{
  const { mockupHtml } = await import('../src/modules/mockup');
  const page = mockupHtml({ business_name: 'Night <Owl> Cafe | Coffee', niche: 'Coffee shop', city: 'Wichita', state: 'KS', address: '1 Main St, Wichita, KS', phone: '(316) 555-0100', google_rating: 4.8, google_review_count: 166 });
  assert.ok(page.includes('Night &lt;Owl&gt; Cafe') && !page.includes('<Owl>'), 'the name is escaped and its tagline dropped');
  assert.match(page, /See the menu.*Call \(316\) 555-0100.*1 Main St, Wichita, KS.*★ 4\.8<\/b> on Google · 166 reviews.*Sample design by Bint and Associates/s);
  assert.match(mockupHtml({ business_name: 'Ace Plumbing', niche: 'Plumbing', city: 'Derby', state: 'KS', address: null, phone: null, google_rating: null, google_review_count: 0 }), /Request a quote.*Derby, KS.*What your customers say about you/s);
}

console.log('selftest: all checks passed');
