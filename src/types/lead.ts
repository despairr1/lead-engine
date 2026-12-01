import { z } from 'zod';
import { UsabilitySchema } from '../modules/usability';

export const LEAD_STATUSES = ['DISCOVERED', 'AUDITED', 'ENRICHED', 'VERIFIED', 'PITCHED', 'SENT', 'SKIPPED', 'FAILED', 'CALL'] as const;
export const LeadStatusSchema = z.enum(LEAD_STATUSES);
export type LeadStatus = z.infer<typeof LeadStatusSchema>;

/** What came of a sent email. Any outcome stops further follow-ups; the first three count as a reply in Results. */
export const OUTCOMES = ['replied', 'meeting', 'won', 'not_interested', 'bounced', 'opted_out'] as const;
export type Outcome = (typeof OUTCOMES)[number];

const int = z.number().int();
const text = z.string();

/** One row of the `leads` table exactly as better-sqlite3 returns it. */
export const LeadRowSchema = z.object({
  id: int,
  dedupe_key: text,
  business_name: text,
  normalized_name: text,
  niche: text,
  address: text.nullable(),
  city: text,
  county: text.nullable(),
  state: text,
  zip: text.nullable(),
  phone: text.nullable(),
  website_url: text.nullable(),
  root_domain: text.nullable(),
  google_rating: z.number().nullable(),
  google_review_count: int.nullable(),
  status: LeadStatusSchema,
  failure_reason: text.nullable(),
  audit_ttfb_ms: int.nullable(),
  audit_load_ms: int.nullable(),
  audit_ssl_valid: int.nullable(),
  audit_has_viewport: int.nullable(),
  audit_copyright_year: int.nullable(),
  audit_cms_detected: text.nullable(),
  audit_chat_widget: text.nullable(),
  audit_booking_tool: text.nullable(),
  audit_broken_links_count: int.nullable(),
  audit_missing_h1: int.nullable(),
  audit_form_issues: text.nullable(),
  audit_primary_flaw: text.nullable(),
  audit_raw_json: text.nullable(),
  sos_entity_number: text.nullable(),
  sos_status: text.nullable(),
  sos_registered_agent: text.nullable(),
  sos_officer_name: text.nullable(),
  owner_first_name: text.nullable(),
  owner_last_name: text.nullable(),
  owner_role: text.nullable(),
  owner_source: text.nullable(),
  scraped_emails_json: text.nullable(),
  candidate_emails_json: text.nullable(),
  verified_email: text.nullable(),
  email_verification_method: text.nullable(),
  pitch_subject: text.nullable(),
  pitch_body: text.nullable(),
  approved_at: text.nullable(), // set when Davis approves the draft in the GUI review; only approved drafts are sent
  sent_at: text.nullable(),
  smtp_message_id: text.nullable(),
  // After the first email: what came of it, and the follow-ups that went out. All null/0 until SENT.
  outcome: z.enum(OUTCOMES).nullable(),
  outcome_note: text.nullable(),
  outcome_at: text.nullable(),
  followups_sent: int.nullable(),
  last_followup_at: text.nullable(),
  last_read_at: text.nullable().default(null), // when the conversation was last opened; newer replies are unread
  call_attempts: int.nullable().default(0), // CALL leads: times called without reaching a decision
  last_called_at: text.nullable().default(null),
  callback_at: text.nullable().default(null), // CALL leads: when they asked to be called back
  session: text.nullable().default(null), // the saved session this lead was filed under; null = on the page
  created_at: text,
  updated_at: text,
});
export type LeadRow = z.infer<typeof LeadRowSchema>;

/** Columns a pipeline stage may change. Identity and timestamps are managed by the DB layer. */
export type LeadPatch = Partial<Omit<LeadRow, 'id' | 'dedupe_key' | 'created_at' | 'updated_at'>>;

/** What discovery inserts for a new Google Maps listing. */
export const NewLeadSchema = z.object({
  dedupe_key: z.string().min(1),
  business_name: z.string().min(1),
  normalized_name: z.string().min(1),
  niche: z.string().min(1),
  address: z.string().nullable(),
  city: z.string().min(1),
  state: z.string().length(2),
  zip: z.string().nullable(),
  phone: z.string().nullable(),
  website_url: z.string().nullable(),
  root_domain: z.string().nullable(),
  google_rating: z.number().min(0).max(5).nullable(),
  google_review_count: z.number().int().min(0),
  audit_primary_flaw: z.string().nullable(),
});
export type NewLead = z.infer<typeof NewLeadSchema>;

/** Shape of audit_raw_json; enrichment reads websiteOwnerName from it. */
export const AuditRawSchema = z.object({
  requestedUrl: z.string(),
  finalUrl: z.string().nullable(),
  redirectedOffsite: z.string().nullable(),
  httpStatus: z.number().int().nullable(),
  loadError: z.string().nullable(),
  ttfbMs: z.number().int().nullable(),
  loadMs: z.number().int().nullable(),
  sslValid: z.boolean(),
  mixedContent: z.boolean(),
  hasViewport: z.boolean(),
  mobileOverflow: z.boolean(),
  copyrightYear: z.number().int().nullable(),
  cms: z.array(z.string()),
  chat: z.array(z.string()),
  booking: z.array(z.string()),
  hasLeadForm: z.boolean(),
  formIssues: z.array(z.string()),
  telLinks: z.number().int().default(0), // defaults: rows audited before these checks existed
  phoneShown: z.boolean().default(true), // a phone number is visible in the page text (else "not tappable" is not a claim we can make)
  hasMetaDescription: z.boolean().default(true),
  missingH1: z.boolean(),
  internalLinksChecked: z.number().int(),
  brokenLinks: z.array(z.object({ url: z.string(), status: z.number().int(), text: z.string().optional() })),
  overflowCause: z.string().nullable().default(null), // what sticks out past the edge of a phone screen, in words
  botBlocked: z.boolean().default(false), // the site answered a plain request but not the audit's browser: nothing can be claimed
  contactPagesVisited: z.array(z.string()),
  scrapedEmails: z.array(z.string()),
  websiteOwnerName: z.string().nullable(),
  pageText: z.string().nullable().default(null), // start of the homepage text, for the AI review and the pitch
  review: z.lazy(() => SiteReviewSchema).nullable().default(null),
  usability: UsabilitySchema.nullable().default(null), // how the home page works on a phone; null when the phone view could not be loaded
  flaws: z.array(z.string()),
});
export type AuditRaw = z.infer<typeof AuditRawSchema>;

/** What a customer expects to be able to do on a local business site; the AI review names which are missing. */
export const SITE_FEATURES = [
  'online ordering', 'online menu', 'online reservations', 'catering inquiries', 'gift cards',
  'online booking', 'quote requests', 'emergency contact', 'service area', 'services and prices', 'financing options', 'licensing and insurance',
  'online store', 'product catalog', 'delivery options',
  'intake forms', 'class schedule', 'membership signup',
  'hours and location', 'after-hours answers', 'customer reviews', 'photos of work',
] as const;
export type SiteFeature = (typeof SITE_FEATURES)[number];

/** LLM website-review output contract. */
export const SiteReviewSchema = z.object({
  has: z.array(z.string()).max(20),
  missing: z.array(z.object({ feature: z.enum(SITE_FEATURES), flaw: z.string().min(20).max(240) })).max(3),
  detail: z.string().max(160).nullable(),
  ai_idea: z.string().max(240).nullable().default(null), // one AI-powered tool this business could use; the pitch mentions it
  owner: z.string().max(60).nullable().default(null), // the owner's name when the site states it plainly
});
export type SiteReview = z.infer<typeof SiteReviewSchema>;

/** LLM pitch output contract. */
export const PitchSchema = z.object({
  subject: z.string().min(1),
  body: z.string().min(1),
});
export type Pitch = z.infer<typeof PitchSchema>;

export const NO_WEBSITE_FLAW = 'no standalone website (only social or directory listing)';
