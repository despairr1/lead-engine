# Lead Engine

An AI sales-prospecting pipeline for a small agency that sells websites and AI automation to local businesses. It finds
businesses, reviews their websites, works out who to write to, drafts a short plain-text email with an LLM, and only
sends what a person has approved. It also includes an on-device AI voice caller for practice calls.

Built by [Davis Bint](https://www.linkedin.com/in/davis-bint-293a5a138) for Bint & Associates, LLC. TypeScript, Node.js 22+, SQLite,
Playwright, any OpenAI-compatible LLM (a local model by default).

## What it does

| Stage | What happens |
|---|---|
| Discover | Searches Google Maps for each business type in each town and stores the listings. |
| Audit | Opens each website in a real browser, measures how it works on a phone, and has an LLM review it against a short list of features that kind of business needs. A vision model can only remove a finding, never add one. |
| Enrich and verify | Finds the owner and the best address to write to (website, public registries, Facebook page) and checks the mailbox exists. |
| Pitch | Drafts a 3-paragraph plain-text email from one concrete finding. The output is validated: no links, no phone numbers, sentence-case subject, the business's own words. |
| Review | Every first email waits for a person to approve, rewrite or skip it in the local web app. |
| Outreach | Sends approved emails over SMTP on weekday business hours with a warm-up limit, follows up twice, and stops on any reply, bounce or opt-out. |
| Inbox | Reads the mailbox (IMAP, read-only) and records replies, bounces and unsubscribes. |

## Design choices worth looking at

- **The model suggests, code decides.** LLM output is parsed against Zod schemas; a model error is never read as a "yes";
  a finding is only reported when the page itself shows evidence for it.
- **Scraped text is untrusted.** It can reach the review and pitch models, so the validator blocks anything that could carry
  injected instructions into an email, and no generated text is ever sent without human review.
- **Failures never lose work.** Transient problems (registry lookups, greylisting, LLM errors) set a failure reason and the
  next run retries; only real outcomes change a lead's status.
- **Compliance is built in.** Every email carries a postal address and opt-out (CAN-SPAM); opt-outs are permanent and synced.
  The voice caller always says it is an AI first, answers "is this a robot?" with yes, and its dialing rules follow TCPA
  consent requirements (no phone line is connected in this version).
- **Voice runs on the device.** Speech-to-text (Parakeet), text-to-speech (Kokoro), and voice activity detection (Silero)
  through sherpa-onnx, with every generated clip transcribed back and regenerated if a word was dropped.

## Run it

```bash
npm install
cp .env.example .env            # LLM endpoint, SMTP account, postal address
npx tsx src/index.ts pipeline --niche "Plumbing" --location "Shenandoah" --state "IA" --limit 25
npm run gui                     # local web app on http://127.0.0.1:8790
npm run selftest                # the rule and pipeline tests
```

`CLAUDE.md` is the full engineering notes: every command, stage and rule.

## Notes

- All names, emails and businesses in the tests are fictional.
- It automates a browser to read public listings and websites. Check the terms of any site you point it at, and use it at
  a pace a person would.
