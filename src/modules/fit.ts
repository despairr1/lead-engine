// How good a prospect a lead is (0-100), and what the reviewer should know before approving its email.
// The score orders the review queue so the daily sends go to the best leads; the warnings appear beside the draft.
import type { LeadRow } from '../types/lead';
import { greetingName } from './pitch';
import { SIDE_MAILBOX } from './verifier';

const FREE_MAIL = /@(gmail|yahoo|ymail|hotmail|outlook|live|msn|aol|icloud|me|att|sbcglobal|cox|comcast|protonmail|proton)\.(com|net|me)$/;
const MINOR_FINDING = /tap to call|copyright|search description/;
// Findings that say the site itself is broken. One automated visit can be wrong about that (a block, an outage, a slow minute).
const SITE_DOWN = /failed to load|does not resolve|refuses connections|certificate|HTTP \d+|seconds to (fully )?load|start responding/;

export interface Fit {
  score: number;
  warnings: string[];
  /** The address may not reach the owner, or may bounce: queuing it takes an explicit yes from the reviewer. */
  riskyAddress: boolean;
}

export function leadFit(lead: LeadRow): Fit {
  let score = 50;
  let riskyAddress = false;
  const warnings: string[] = [];
  const email = lead.verified_email?.toLowerCase() ?? null;
  if (email) {
    const [box = '', domain = ''] = email.split('@');
    if (greetingName(lead)) score += 15;
    if (lead.root_domain && (domain === lead.root_domain || domain.endsWith(`.${lead.root_domain}`))) score += 10;
    else if (!FREE_MAIL.test(email)) {
      score -= 10;
      riskyAddress = true;
      warnings.push(`The address is on ${domain}, not their own website${lead.root_domain ? ` (${lead.root_domain})` : ''}. It may belong to a parent company or someone else.`);
    }
    if (SIDE_MAILBOX.test(box)) {
      score -= 15;
      riskyAddress = true;
      warnings.push(`This is their ${box}@ mailbox, which may not reach the owner.`);
    }
    const method = lead.email_verification_method;
    if (method === 'smtp_rcpt_250' || method === 'api_millionverifier_ok') score += 5;
    if (method === 'catch_all_domain') {
      score -= 5;
      warnings.push('Their mail server accepts any address, so this one could not be confirmed and may bounce.');
    }
    if (method === 'facebook_page') {
      score -= 5;
      warnings.push('This address is from their Facebook page and could not be confirmed. Pages are often years old, so it may bounce.');
      // A mailbox that shares no word with the business name is probably someone's private address.
      const words = lead.business_name.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4);
      if (FREE_MAIL.test(email) && !words.some((w) => box.includes(w))) warnings.push(`"${box}" does not look like the business's name, so this may be a personal address.`);
    }
    if (method === 'best_guess_unverified') {
      score -= 15;
      riskyAddress = true;
      warnings.push('This address is a guess that could not be checked and may bounce.');
    }
  }
  const reviews = lead.google_review_count ?? 0;
  if (reviews >= 20 && reviews <= 800) score += 10; // an established independent business
  else if (reviews > 1500) score -= 10; // a large operation, usually with an agency or a head office already
  else if (reviews < 5) score -= 5;
  if (lead.google_rating !== null && lead.google_rating > 0 && lead.google_rating < 4) score -= 10;
  if (lead.audit_primary_flaw && !MINOR_FINDING.test(lead.audit_primary_flaw)) score += 10;
  if (lead.audit_primary_flaw && SITE_DOWN.test(lead.audit_primary_flaw)) warnings.push('This finding is from one automated visit. Open their site yourself before approving: an outage, a slow minute or a security block can look the same.');
  return { score: Math.max(0, Math.min(100, score)), warnings, riskyAddress };
}
