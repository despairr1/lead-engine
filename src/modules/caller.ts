// The AI caller's side of a phone conversation with a business on the call list.
//
// Everything it says is written by the firm, below. The local model is used for one thing only: deciding what the
// person on the line meant (yes, no, a question...). So a live call can never say something invented, which matters
// because nobody reviews a phone call before it is heard. A request to stop being called never depends on the model.
//
// This file is the conversation only: text in, text out. Speech (hearing and talking) and the phone line sit on top of it.
// Before anything dials, the dial path must enforce (none of it exists yet): business landlines only unless the owner
// agreed in writing, business hours, the do-not-call list, a cap on attempts, and a transcription notice if text is kept.
import type OpenAI from 'openai';
import { z } from 'zod';
import { config } from '../config';
import type { LeadRow } from '../types/lead';

export const INTENTS = ['yes', 'no', 'stop', 'email', 'who', 'cost', 'what', 'robot', 'not_owner', 'busy', 'voicemail', 'unclear'] as const;
export type Intent = (typeof INTENTS)[number];
/** How a finished call is recorded: the same results the operator's own call buttons use. */
export type CallResult = 'interested' | 'call_back' | 'not_interested' | 'do_not_call' | 'no_answer';

export const CallStateSchema = z.object({
  step: z.enum(['owner', 'offer', 'email', 'confirm', 'callback', 'done']),
  misses: z.number().int().min(0).default(0),
  turns: z.number().int().min(0).default(0),
  spell: z.boolean().default(false), // the last read-back was wrong: read the next one letter by letter
  email: z.string().optional(),
  name: z.string().max(30).optional(), // the first name the AI gives for itself on this call
  result: z.enum(['interested', 'call_back', 'not_interested', 'do_not_call', 'no_answer']).optional(),
  note: z.string().optional(),
});
export type CallState = z.infer<typeof CallStateSchema>;
type Heard = { intent: Intent; email?: string; text?: string };

/** What the caller is told about the business: its record, plus whether a sample picture for it has been made on this computer. */
type Callee = Pick<LeadRow, 'business_name' | 'niche' | 'website_url' | 'root_domain' | 'audit_primary_flaw'> & Partial<Pick<LeadRow, 'city' | 'state'>> & { mockup?: boolean };

/** First names the AI caller may give for itself. Made up, and always followed by "an AI assistant": a name, never a claim to be a person. */
export const CALLER_NAMES = ['Riley', 'Jordan', 'Casey', 'Morgan', 'Taylor', 'Avery', 'Quinn', 'Jamie', 'Reese', 'Skyler'] as const;

const MAX_TURNS = 12; // an auto-attendant or a chatty line must not hold the call open forever
const FOOD = /restaurant|bakery|coffee|cafe|café|bistro|\bbar\b|pizza|food|diner|grill|donut|dessert/i;
const STATE_NAMES: Record<string, string> = { IA: 'Iowa', KS: 'Kansas', NE: 'Nebraska', MO: 'Missouri', OK: 'Oklahoma', CO: 'Colorado' };
/**
 * The business's name as a person would say it: no "| Italian" tail, no LLC or Inc, no town or state tacked on the end
 * ("Crispy Donuts Wichita"), and a name in capitals said as words ("BLALOCK SEAFOOD" -> "Blalock Seafood"; short ones like ICT stay).
 */
export function shopName(l: Pick<Callee, 'business_name' | 'city' | 'state'>): string {
  let name = l.business_name.split(/\s+[|–—-]\s+|\s*\(/)[0]!.trim();
  const tails = [/[,\s]+(?:LLC|L\.L\.C\.?|Inc\.?|Co\.|Corp\.?|Ltd\.?)$/i];
  if (l.state) tails.push(new RegExp(`\\s+(?:${l.state}|${STATE_NAMES[l.state] ?? l.state})$`, 'i'));
  if (l.city) tails.push(new RegExp(`\\s+${l.city.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i'));
  for (let again = true; again; ) {
    again = false;
    for (const re of tails) {
      const cut = name.replace(re, '').trim();
      if (cut !== name && cut.split(/\s+/).length >= 2) { name = cut; again = true; }
    }
  }
  return name.replace(/\b[A-Z][A-Z'’]{3,}\b/g, (w) => w[0] + w.slice(1).toLowerCase());
}

/** A phone number the way it is said aloud: digit by digit in groups ("3 1 6, 5 5 5, 0 1 0 0"), or a voice reads it as one huge number. */
export function sayPhone(phone: string): string {
  const d = phone.replace(/\D/g, '').slice(-10);
  return d.length === 10 ? [d.slice(0, 3), d.slice(3, 6), d.slice(6)].map((g) => g.split('').join(' ')).join(', ') : phone;
}
/** Every artificial-voice call has to give a number to call back; it rides on the closing line. Empty until one is set. */
const reachHim = () => (config.COMPANY_PHONE ? ` His number is ${sayPhone(config.COMPANY_PHONE)}.` : '');

// What the website check found, in words the caller may say. Only these; a finding not listed is not named at all.
const FINDINGS: [RegExp, string][] = [
  [/site is down|refuses connections|does not resolve|offline|did not load|HTTP error|returns an error/i, 'it was not loading when he checked it'],
  [/not set up for phones|wider than the screen|scroll sideways/i, 'it does not fit a phone screen properly'],
  [/no https|Not Secure/i, 'browsers show it as Not Secure'],
  [/not a tap to call/i, 'on a phone, the number on it cannot be tapped to call'],
  [/no contact form, online booking, or chat/i, 'it has no way to send you a message or book online, so people can only reach you by phone during business hours'],
  [/cannot book a time online/i, 'customers cannot book a time on it'],
  [/leads to an error page|dead link|broken link/i, 'one of its links leads to an error page'],
  [/as (a PDF file|PDF files)/i, 'your menu only opens as a PDF file, which is hard to read on a phone'],
];

/**
 * Everything the caller may say about the business, worked out from its record and nothing else. Every line about the
 * business comes from here, so it can never say something the app has not checked (a picture that was not made, a
 * website it does not have, "here in Wichita" to a business in Iowa).
 */
export function brief(l: Callee) {
  const host = (() => { try { return new URL(l.website_url ?? '').hostname.replace(/^www\./, ''); } catch { return ''; } })();
  return {
    name: shopName(l),
    local: /^wichita$/i.test((l.city ?? '').trim()),
    site: l.root_domain ? ('own' as const) : /instagram/i.test(host) ? ('instagram' as const) : /facebook/i.test(host) ? ('facebook' as const) : ('none' as const),
    host: l.root_domain ?? host,
    finding: l.root_domain ? (FINDINGS.find(([re]) => re.test(l.audit_primary_flaw ?? ''))?.[1] ?? null) : null,
    mockup: Boolean(l.mockup),
    offering: FOOD.test(l.niche) ? 'menu' : 'services',
  };
}
const from = (l: Callee) => (brief(l).local ? 'here in Wichita' : 'in Wichita, Kansas');

/** The facts above in plain words, for the operator to read beside a practice call. */
export function factSheet(l: Callee): string[] {
  const b = brief(l);
  return [
    `${b.name}, ${l.niche}${l.city ? `, ${l.city}${l.state ? `, ${l.state}` : ''}` : ''}.`,
    b.local ? 'It says Davis is a web designer "here in Wichita".' : 'It says Davis is a web designer "in Wichita, Kansas" (not "here": the business is elsewhere).',
    b.site === 'own' ? `Website: their own (${b.host}).` : b.site === 'none' ? 'Website: none found; it says Davis could not find one, only a Google listing.' : `Website: none of their own, only ${b.site === 'facebook' ? 'a Facebook' : 'an Instagram'} page.`,
    b.site === 'own' ? (b.finding ? `What it says about the site: ${b.finding}.` : 'What it says about the site: nothing specific (no confirmed finding it can name), only that Davis has ideas.') : b.mockup ? 'Sample picture: made, so it says Davis has put one together.' : 'Sample picture: not made yet, so it says Davis would like to put one together.',
    'It never names prices, never quotes anything from their website or reviews, and never says anything not on this list.',
  ];
}

/** Why the call, in the firm's words, from the facts in `brief` only. */
function reason(l: Callee, short = false): string {
  const b = brief(l);
  if (b.site !== 'own') {
    const send = b.mockup ? 'and would like to send it to you' : 'and send it to you';
    const picture = `${b.mockup ? 'has put together' : 'would like to put together'} a picture of what a website for ${b.name} could look like`;
    if (short) return `Davis ${picture}, ${send}. No cost and no obligation.`;
    const only = b.site === 'none' ? 'a Google listing' : b.site === 'facebook' ? 'a Facebook page' : 'an Instagram page';
    return `When Davis looked ${b.name} up, he could not find a website of its own, only ${only}. He ${picture}, with your ${b.offering}, your hours and a way to reach you, ${send}. No cost and no obligation.`;
  }
  if (short) return 'Davis would like to show you what he would change on your website, free of charge.';
  return `${b.finding ? `Davis looked at your website and noticed that ${b.finding}.` : 'Davis looked at your website and has a couple of ideas to make it work better.'} He would like to show you what he would change, free of charge and with no obligation.`;
}

// The question that is open at each step: in full the first time, short when it has to be asked again after an answer.
const ASK = {
  owner: ['Is the owner or a manager available?', 'Is the owner available?'],
  offer: ['Would it be all right if he sent it to you?', 'Shall he send it?'],
  email: ['What is the best email address to send it to?', 'What email should he use?'],
  callback: ['When would be a good time for Davis to call?', 'When should he call?'],
} as const;

const KNOWN_MAIL = /^(gmail|yahoo|hotmail|outlook|icloud|aol|live|msn)$/;
/** An email address letter by letter, for when the plain read-back was wrong. A well-known provider stays a word. */
export function spellEmail(email: string): string {
  const [box = '', domain = ''] = email.split('@');
  const letters = (s: string) => s.split('').map((c) => (c === '.' ? 'dot' : c === '_' ? 'underscore' : c === '-' ? 'dash' : c)).join(' ');
  const [host = '', ...rest] = domain.split('.');
  return `${letters(box)}, at ${KNOWN_MAIL.test(host) ? host : letters(host)} dot ${rest.join(' dot ')}`;
}
/** The same address the way a person would say it: "sam at gmail dot com". */
const sayEmail = (email: string) => email.replace('@', ' at ').replace(/\./g, ' dot ').replace(/_/g, ' underscore ').replace(/-/g, ' dash ');

/**
 * An email address out of speech: written normally, or spoken ("sam at gmail dot com", "s a m at gmail dot com").
 * Null when there is none. The ending must be letters, so "we close at 5.30" is not an address.
 */
export function spokenEmail(text: string): string | null {
  const direct = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/i.exec(text);
  if (direct) return direct[0].toLowerCase();
  const t = text.toLowerCase().replace(/[,;!?]/g, ' ').replace(/\b(underscore)\b/g, '_').replace(/\b(dash|hyphen)\b/g, '-');
  const m = /^(.*)\s+at\s+([a-z0-9-]+(?:\s*(?:\.|\bdot\b)\s*[a-z0-9-]+)*\s*(?:\.|\bdot\b)\s*[a-z]{2,})\b/.exec(t);
  if (!m) return null;
  // The name is what follows the lead-in ("it's", "my email is", "send it to"), joined: "wanderer cafe ict" is one mailbox,
  // and so is a spelled-out "s a m". Without a lead-in, at most the last four words. The read-back catches a wrong guess.
  const said = m[1]!.replace(/\bdot\b/g, '.').replace(/^.*\b(?:it's|its|it is|that's|is|to|be)\s+/, '');
  const parts = said.split(/\s+/).filter(Boolean);
  const box = parts.every((p) => p.length === 1) ? parts : parts.slice(-4); // a spelled-out name can be any length
  const domain = m[2]!.replace(/\s*(?:\.|\bdot\b)\s*/g, '.');
  const email = `${box.join('')}@${domain}`;
  return /^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(email) ? email : null;
}

const done = (say: string, result: CallResult, extra: Partial<CallState> = {}) => ({ say, state: { step: 'done' as const, misses: 0, turns: 0, spell: false, result, ...extra } });

/**
 * The caller's next line. `state` null starts the call. Pure: the same inputs always give the same line.
 * It says it is an AI, for whom, and why, before anything else, on every call, whatever name or voice it uses
 * (`name` is the first name it gives for itself, set when the call starts). An empty line means: hang up.
 */
export function respond(lead: Callee, state: CallState | null, heard: Heard | null, name?: string): { say: string; state: CallState } {
  if (!state || !heard) {
    return {
      say: `Hi, this is ${name ? `${name}, ` : ''}an AI assistant calling for Davis Bint of Bint and Associates L L C, a web designer ${from(lead)}, about ${brief(lead).site === 'own' ? 'the website' : 'a website'} for ${shopName(lead)}. ${ASK.owner[0]}`,
      state: { step: 'owner', misses: 0, turns: 0, spell: false, ...(name && { name }) },
    };
  }
  if (state.step === 'done') return { say: '', state };
  const end = (say: string, result: CallResult, extra: Partial<CallState> = {}) => done(say, result, { ...(state.name && { name: state.name }), ...extra });
  const turns = state.turns + 1;
  const readBack = (email: string, spell: boolean) => `I have ${spell ? spellEmail(email) : sayEmail(email)}. Is that right?`;
  const again = state.step === 'confirm' ? readBack(state.email ?? '', state.spell) : ASK[state.step][1];
  const stay = (say: string, patch: Partial<CallState> = {}) => ({ say, state: { ...state, misses: 0, turns, ...patch } });
  const callBack = (lead_in: string, owner = false) => stay(`${lead_in} ${owner ? 'When would be a good time for Davis to reach the owner?' : ASK.callback[0]}`, { step: 'callback' });

  if (turns > MAX_TURNS && heard.intent !== 'stop') return end(`I have taken enough of your time. Davis will follow up himself.${reachHim()} Thank you, and goodbye.`, 'call_back', { note: 'The call ran long without an answer.' });

  switch (heard.intent) {
    case 'stop':
      return end('I am sorry to have bothered you. We will not call this number again. Goodbye.', 'do_not_call');
    case 'voicemail':
      // No message is left: a voicemail from an AI voice is its own legal question, and a hang-up costs nothing.
      return end('', 'no_answer', { note: 'Voicemail. No message left.' });
    case 'busy':
      return end(`Sorry to catch you at a bad time. Davis will try you another day.${reachHim()} Goodbye.`, 'call_back', { note: 'Busy when called.' });
    case 'robot':
      return stay(`Yes, I am an AI assistant. Davis Bint is a real person who runs Bint and Associates, a web design firm in Wichita. ${again}`);
    case 'who':
      return stay(`I am ${state.name ? `${state.name}, ` : ''}an AI assistant calling for Davis Bint. He runs Bint and Associates, a web design firm in Wichita.${reachHim()} ${again}`);
    case 'cost':
      return stay(`It is free, with no obligation. If you like it, Davis will go over pricing with you himself. ${again}`);
    case 'what':
      return stay(`${reason(lead, true)} ${state.step === 'owner' ? ASK.owner[1] : ASK.offer[1]}`);
    case 'not_owner':
      return callBack('No problem.', true);
    case 'unclear':
      if (state.step === 'callback') break; // any answer to "when?" is the note
      return state.misses >= 1
        ? end(`I am sorry, I am having trouble hearing you. Davis will follow up himself.${reachHim()} Thank you, and goodbye.`, 'call_back', { note: 'The AI could not understand the answer.' })
        : { say: `Sorry, I did not catch that. ${again}`, state: { ...state, misses: state.misses + 1, turns } };
    default:
  }

  const email = heard.email ?? (heard.intent === 'email' && heard.text ? (spokenEmail(heard.text) ?? undefined) : undefined);
  switch (state.step) {
    case 'owner':
      if (heard.intent === 'no') return callBack('No problem.', true);
      return stay(`${reason(lead)} ${ASK.offer[0]}`, { step: 'offer' });
    case 'offer':
      if (heard.intent === 'no') return end('Understood. Thank you for your time, and have a great day.', 'not_interested');
      if (email) return stay(`Thank you. ${readBack(email, false)}`, { step: 'confirm', email });
      return stay(`Great. ${ASK.email[0]}`, { step: 'email' });
    case 'email':
      if (email) return stay(`Thank you. ${readBack(email, state.spell)}`, { step: 'confirm', email });
      if (heard.intent === 'no') return callBack('No problem. Davis can call you himself instead.');
      return stay('Go ahead, what is the address?');
    case 'confirm':
      if (email && email !== state.email) return stay(`Thank you. ${readBack(email, state.spell)}`, { email });
      if (heard.intent === 'no') return stay('Sorry about that. Could you spell it for me, slowly?', { step: 'email', email: undefined, spell: true });
      return end(`Perfect. Davis will send it to you this week.${reachHim()} Thank you for your time, and have a great day.`, 'interested', { email: state.email });
    case 'callback':
      return end(`Thank you. I will let Davis know.${reachHim()} Have a great day.`, 'call_back', { note: heard.text?.slice(0, 300) });
  }
  return { say: '', state };
}

/**
 * Every line the caller can say to this business that does not depend on the person's words (so everything but an
 * email read back): what a voice can speak ahead of the call, so that answers play without a wait.
 */
export function callLines(lead: Callee, name?: string): string[] {
  const first = respond(lead, null, null, name);
  const lines = new Set([first.say]);
  for (const step of ['owner', 'offer', 'email', 'callback'] as const) {
    for (const misses of [0, 1]) for (const intent of INTENTS) if (intent !== 'email') lines.add(respond(lead, { ...first.state, step, misses }, { intent }).say);
  }
  for (const intent of ['yes', 'no'] as const) lines.add(respond(lead, { ...first.state, step: 'confirm', email: 'a@b.co' }, { intent }).say);
  lines.add(respond(lead, { ...first.state, turns: MAX_TURNS }, { intent: 'yes' }).say);
  lines.delete('');
  return [...lines];
}

// Decided without the model, before anything else: nobody who says this may be called again because a model mislabelled it.
const STOP_RE = /\b(stop calling|do(?: not|n't|nt) (?:ever )?call|never call|quit calling|no more calls|take (?:me|us|this number|my number) off|remove (?:me|us|this number|my number)|off (?:your|the) (?:call(?:ing)? )?list|lose (?:this|my) number|do not call list)\b/i;
const VOICEMAIL_RE = /\b(leave (?:a|your) (?:message|name)|after the (?:tone|beep)|at the (?:tone|beep)|is not available|can(?:not|'t) (?:take|come to) (?:your call|the phone)|voice ?mail|mailbox (?:is|of)|press \d|para español)\b/i;

// The plainest answers, when they are the whole of what was said, need no model: on a live call that is most answers, and
// it takes more than half a second off the reply. Anything longer or mixed ("yes, but who is this?") goes to the model.
const PLAIN_YES = /^(?:(?:yes|yeah|yep|yup|sure|okay|ok|correct|right|speaking|go ahead|please do|that is right|that's right|this is (?:he|she|him|her))[\s,.!]*){1,3}$/i;
const PLAIN_NO = /^(?:(?:no|nope|nah|no thanks|no thank you|not interested|we are not interested|we're not interested)[\s,.!]*){1,3}$/i;

const CLASSIFY = `You label what a person said on a phone call. An assistant called a small business and just said the ASSISTANT line; the person answered with the PERSON line. Reply with JSON only: {"intent": one of the labels below}.

Labels:
- "yes": agrees, confirms, says they are the owner or manager, or says to go ahead or send it.
- "no": declines, says not interested, or says the thing just asked is wrong.
- "stop": asks not to be called again, to be removed from the list, or is angry about being called.
- "who": asks who is calling or what company this is.
- "cost": asks about price, cost or whether it is free.
- "what": asks what this is about or what is being offered, or asks to hear it again.
- "robot": asks whether this is a robot, a recording, an AI or a real person.
- "not_owner": says the owner or manager is not there, or that they are not the right person.
- "busy": says they are busy, it is a bad time, or asks to be called back later.
- "voicemail": it is an answering machine, a voicemail greeting or a phone menu.
- "unclear": none of the above, silence, or it makes no sense.`;

/**
 * What the person meant. Stop requests and voicemail greetings are matched as plain text first, so they never depend on
 * the model. An email address is only looked for once one has been asked for (or when it is written with an @), so
 * ordinary speech ("we close at 5.30") is not taken for one. A model failure counts as "unclear", never as a yes.
 */
export async function classify(client: OpenAI, lastSaid: string, heard: string, step: CallState['step'] = 'owner'): Promise<Heard & { text: string }> {
  const text = heard.trim().slice(0, 600);
  if (!text) return { intent: 'unclear', text };
  if (STOP_RE.test(text)) return { intent: 'stop', text };
  if (VOICEMAIL_RE.test(text)) return { intent: 'voicemail', text };
  const email = text.includes('@') || step === 'email' || step === 'confirm' ? spokenEmail(text) : null;
  if (email) return { intent: 'email', email, text };
  if (PLAIN_YES.test(text)) return { intent: 'yes', text };
  if (PLAIN_NO.test(text)) return { intent: 'no', text };
  try {
    const completion = await client.chat.completions.create({
      model: config.LLM_MODEL,
      messages: [{ role: 'system', content: CLASSIFY }, { role: 'user', content: `ASSISTANT: ${lastSaid}\nPERSON: ${text}` }],
      temperature: 0,
      response_format: { type: 'json_object' },
      ...(config.LLM_REASONING_EFFORT && { reasoning_effort: config.LLM_REASONING_EFFORT }),
    });
    const intent = z.object({ intent: z.enum(INTENTS) }).safeParse(JSON.parse(completion.choices[0]?.message?.content ?? '{}'));
    // "email" is never taken from the model: an address is only what the text itself contains.
    return { intent: intent.success && intent.data.intent !== 'email' ? intent.data.intent : 'unclear', text };
  } catch {
    return { intent: 'unclear', text };
  }
}
