// Everything the app can do to one lead. Kept apart from the HTTP server so it can be tested without one.
import { z } from 'zod';
import { SEND_IN_PROGRESS, addMessage, blockPhone, isSuppressed, markRead, suppressContact, undoLastCall, updateLead } from '../db/client';
import { leadFit } from '../modules/fit';
import { rewritePitch } from '../modules/pitch';
import { OUTCOMES, type LeadRow, type LeadStatus } from '../types/lead';

export const SKIPPED_IN_REVIEW = 'review: chose not to email them';
const MID_SEND = /stopped mid-send|may have been delivered/;

const draft = { subject: z.string().trim().min(1).max(200), body: z.string().trim().min(1).max(5000) };
/** Each action states the stage the lead must be in, so a stale page (or a second device) cannot do harm. */
export const ActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('approve'), ...draft, confirmRisk: z.boolean().default(false) }),
  z.object({ action: z.literal('rewrite'), note: z.string().trim().max(500).default('') }),
  z.object({ action: z.literal('unapprove') }),
  z.object({ action: z.literal('skip') }),
  z.object({ action: z.literal('restore') }),
  z.object({ action: z.literal('retry') }),
  z.object({ action: z.literal('mark_sent') }),
  z.object({ action: z.literal('not_sent') }),
  z.object({ action: z.literal('outcome'), outcome: z.enum(OUTCOMES).nullable(), note: z.string().trim().max(1000).default('') }),
  z.object({ action: z.literal('optout') }),
  z.object({ action: z.literal('read') }),
  z.object({
    action: z.literal('call'),
    result: z.enum(['no_answer', 'call_back', 'interested', 'meeting', 'not_interested', 'do_not_call']),
    note: z.string().trim().max(1000).default(''),
    email: z.string().trim().toLowerCase().email().optional().or(z.literal('').transform(() => undefined)),
    callbackAt: z.string().datetime().optional().or(z.literal('').transform(() => undefined)),
  }),
  z.object({ action: z.literal('call_undo') }),
  z.object({ action: z.literal('set_email'), email: z.string().trim().toLowerCase().email() }),
]);

const CALL_RESULT = { no_answer: 'No answer', call_back: 'Call back later', interested: 'Interested', meeting: 'Meeting booked', not_interested: 'Not interested', do_not_call: 'Asked not to be called again' } as const;
const CALL_OUTCOME = { interested: 'replied', meeting: 'meeting', not_interested: 'not_interested', do_not_call: 'opted_out' } as const;
export type Action = z.infer<typeof ActionSchema>;

/** The stage a lead belongs in, judged from what is known about it: where "try again" and "restore" put it back. */
export function stageFor(l: LeadRow): LeadStatus {
  if (l.pitch_body && l.verified_email) return 'PITCHED';
  if (l.verified_email) return 'VERIFIED';
  return l.audit_primary_flaw ? 'AUDITED' : 'DISCOVERED';
}

/** The action does not apply to the lead as it is now. The message is written for the operator. */
export class Refused extends Error {}

export function applyAction(lead: LeadRow, a: Action): void | Promise<void> {
  const id = lead.id;
  const must = (ok: boolean, why: string) => {
    if (!ok) throw new Refused(why);
  };
  if (lead.status === 'PITCHED') must(lead.failure_reason !== SEND_IN_PROGRESS, 'This email is being sent right now. Wait a moment.');
  const gone = 'This email is no longer waiting for review (it was sent, skipped or changed on another device).';
  const midSend = lead.status === 'FAILED' && MID_SEND.test(lead.failure_reason ?? '');
  switch (a.action) {
    case 'approve':
      // A guessed, departmental or off-domain address goes out only on an explicit yes: two bounces pause a whole day's sending.
      must(a.confirmRisk || !leadFit(lead).riskyAddress, 'This address may bounce or may not reach the owner. Confirm that you want to queue it anyway.');
      return void must(updateLead(id, { pitch_subject: a.subject, pitch_body: a.body, approved_at: new Date().toISOString(), failure_reason: null }, 'PITCHED'), gone);
    case 'unapprove':
      return void must(updateLead(id, { approved_at: null }, 'PITCHED'), gone);
    case 'rewrite':
      // The approval goes first: while the AI writes (it can take a minute) a send must not pick up the old draft.
      must(updateLead(id, { approved_at: null }, 'PITCHED'), gone);
      return rewritePitch(lead, a.note).then((saved) => must(saved, gone));
    case 'skip':
      must(!midSend, 'This email may already have gone out. Check your Sent folder, then say whether it was sent.');
      return void must(lead.status !== 'SENT' && updateLead(id, { status: 'SKIPPED', failure_reason: SKIPPED_IN_REVIEW, approved_at: null }, lead.status), 'This business has already been emailed.');
    case 'restore':
      must(lead.status === 'SKIPPED', 'Only a skipped business can be put back.');
      must(!MID_SEND.test(lead.failure_reason ?? ''), 'This email may already have gone out, so it cannot go back into review.');
      return void updateLead(id, { status: stageFor(lead), failure_reason: null, approved_at: null }, 'SKIPPED');
    case 'retry':
      must(lead.status === 'FAILED' && !midSend, 'Only a business with a problem can be tried again.');
      return void updateLead(id, { status: stageFor(lead), failure_reason: null, approved_at: null }, 'FAILED');
    case 'mark_sent':
      must(midSend, 'That only applies to an email interrupted while sending.');
      return void updateLead(id, { status: 'SENT', sent_at: lead.sent_at ?? new Date().toISOString(), failure_reason: null, followups_sent: 0 }, 'FAILED');
    case 'not_sent':
      must(midSend, 'That only applies to an email interrupted while sending.');
      return void updateLead(id, { status: 'PITCHED', failure_reason: null, approved_at: null }, 'FAILED');
    case 'read':
      return void markRead(id);
    case 'call_undo':
      return void must(undoLastCall(lead), 'There is no call to take back.');
    case 'set_email':
      // The address an owner gave after the call (or one that was missed on it), so they can be written to from Chats.
      must(lead.status === 'CALL', 'The email address can only be added to a business on the call list.');
      must(!isSuppressed(a.email), 'That address asked not to be emailed.');
      return void updateLead(id, { verified_email: a.email, email_verification_method: 'given_on_call' }, 'CALL');
    case 'call': {
      must(lead.status === 'CALL', 'This business is not on the call list.');
      must(!a.email || !isSuppressed(a.email), 'That address asked not to be emailed.');
      const at = new Date().toISOString();
      addMessage({ message_id: `call-${crypto.randomUUID()}`, dedupe_key: lead.dedupe_key, direction: 'note', at, subject: null, body: `Call: ${CALL_RESULT[a.result]}.${a.callbackAt ? ` Call back ${new Date(a.callbackAt).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}.` : ''}${a.note ? ` ${a.note}` : ''}${a.email ? ` Email: ${a.email}` : ''}` });
      if (a.result === 'do_not_call' && lead.phone) blockPhone(lead.phone); // never called again, from this list or a later search
      const outcome = a.result in CALL_OUTCOME ? CALL_OUTCOME[a.result as keyof typeof CALL_OUTCOME] : null;
      return void updateLead(id, {
        call_attempts: (lead.call_attempts ?? 0) + 1,
        last_called_at: at,
        callback_at: a.result === 'call_back' ? (a.callbackAt ?? null) : null,
        ...(outcome && { outcome, outcome_at: at, outcome_note: a.note || null }),
        ...(a.email && { verified_email: a.email, email_verification_method: 'given_on_call' }),
      }, 'CALL');
    }
    case 'outcome':
      must(lead.status === 'SENT' || lead.status === 'CALL', 'An outcome can only be recorded for a business you have emailed or called.');
      if (a.outcome === 'opted_out' && lead.verified_email) suppressContact(lead.verified_email);
      return void updateLead(id, { outcome: a.outcome, outcome_at: a.outcome ? new Date().toISOString() : null, outcome_note: a.note || null }, lead.status);
    case 'optout':
      must(Boolean(lead.verified_email), 'There is no email address on this business to opt out.');
      return void suppressContact(lead.verified_email!);
  }
}
