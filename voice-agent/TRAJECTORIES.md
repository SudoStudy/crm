# Call trajectories: coverage map

Every path a call can take, what Amy does today, and the gap. Status: ✅ handled, ⚠️ partial, ❌ missing. The fixes are listed at the end and referenced as F1, F2 and so on. Written on 2026-10-28 from a review of the code, the brief (`context.md`), `CALL_LEARNINGS.md` and a compliance survey (this is research, not legal advice).

## A. Before dialling

| # | Trajectory | Status | Today / gap |
|---|---|---|---|
| A1 | Number is a mobile (a principal's cell, the Ontario 647 number) | ❌ | Nothing checks the line type. Under the US TCPA, an AI voice calling a mobile needs prior express written consent, and Canada's CRTC rules need consent too. → F1 |
| A2 | Outside school hours or local calling hours | ❌ | Local time only goes into the prompt; `start()` dials anyway. Some area codes map to the wrong time zone (907, 808, 726, 850). → F2 |
| A3 | Holiday, half-term or exam week | ❌ | No calendar. → F2 |
| A4 | School opted out (on any of its numbers) | ⚠️ | The block is keyed to one phone number, so the second number or a duplicate lead still dials. → F3 |
| A5 | Called recently, already a customer, or a call to it is already running | ❌ | The pre-call check ignores call logs and lead status. → F3 |
| A6 | UK number | ❌ | Not screened against CTPS/TPS. PECR may treat an AI voice as automated calling, which needs consent. → F4 |
| A7 | HK number | ⚠️ | Cantonese ✅. Not screened against the do-not-call register, and there is no unsubscribe offer. → F4 |
| A8 | Email-sync auth expired, or the email was logged to the wrong lead | ❌ | Fails silently, and Amy may say "following up on my email" to a school that never got one. → F9 |

## B. Connecting

| # | Trajectory | Status | Today / gap |
|---|---|---|---|
| B1 | No answer, busy, or the call fails | ⚠️ | Logged, but there is no redial schedule; adds a "follow up in 3 days" task. → F8 |
| B2 | "Number not in service" message or tone | ⚠️ | Treated as voicemail or silence; the number is never flagged as bad. → F7 |
| B3 | Fax or modem tone | ❌ | Dead air until the watchdog fires. → F7 |
| B4 | Call screening ("state your name and reason") | ❌ | Not in the brief; it could look like voicemail. → F5 |
| B5 | After-hours recording ("office is closed, hours are…") | ⚠️ | Voicemail logic may leave a message; a callback in office hours would be better. → F7 |
| B6 | Voicemail box full, or no beep | ⚠️ | Amy waits for a beep; covered by the watchdog. |
| B7 | Ringing forever | ✅ | Twilio's timeout ends it. |

## C. Phone menus (IVR)

| # | Trajectory | Status | Today / gap |
|---|---|---|---|
| C1 | Single-level menu | ✅ | Segment parser, then press via redirect. |
| C2 | Multi-level menu | ✅ | Leg handoff carries menu state across. |
| C3 | Language menu (HK, US Spanish) | ✅ | Cantonese chosen on +852 calls, English elsewhere. |
| C4 | Dial-by-name directory or "enter the extension" | ⚠️ | Never chosen (by design); Amy waits for the operator fallback. |
| C5 | Speech menu ("say 'front office'") | ❌ | Amy stays silent, so the menu loops and the call gives up. → F6 |
| C6 | Looping menu with no useful option | ✅ | Eager 15s press, then gives up. Not written to the CRM → F7 |
| C7 | "This call may be recorded / press 1 to agree" | ⚠️ | Taken as a menu, so it may press something unexpected. → F6 |
| C8 | Emergency or school-closure announcement | ❌ | Not detected. → F7 |
| C9 | Key press while a person is talking | ⚠️ | Blocked, but the model is told the press worked and goes silent on a live person. → F6 |

## D. Gatekeeper (reception)

| # | Trajectory | Status | Today / gap |
|---|---|---|---|
| D1 | Friendly; puts Amy through | ✅ | |
| D2 | "What's it regarding?" | ✅ | One line, then the ask again. |
| D3 | "Send us an email" | ✅ | Ladder for getting a specific email address. |
| D4 | "Not interested" | ⚠️ | The brief allows one light ask; the code hangs up 250ms later. → F6 |
| D5 | "We don't take sales calls" / "Take us off your list" / "唔好再打嚟" | ❌ | Opt-out detection misses these, so the school gets a **callback task**. → F3 (highest priority) |
| D6 | "Where did you get this number?" | ❌ | Not in the brief. Answer: the school's public website or listing, offer to remove. → F5 |
| D7 | "Are you a robot?" / "Is this recorded?" | ✅ | Truthful yes. See F10 for proactive disclosure. |
| D8 | "Can I talk to a real person?" | ❌ | No human hand-off. Answer: the team will call or email at a set time; get the time. → F5, F11 |
| D9 | Transfer, then hold music | ✅ | 180s hold watchdog. |
| D10 | Transfer into a person's voicemail | ⚠️ | Voicemail is re-armed on hold. Works, but the message doesn't name the person. |
| D11 | A receptionist taking a message is misread as voicemail | ❌ | The hold flag is never reset, so Amy recites the voicemail to a live person. → F6 |
| D12 | Asks for a callback number or website | ⚠️ | The voicemail callback number (+1 650 662 6222) ≠ the caller ID (+1 669 315 6061). → F5 |
| D13 | Student, child or substitute answers | ✅ | Polite end. |
| D14 | Different language (Spanish in the US, Mandarin in HK) | ⚠️ | Not specified. Answer briefly in their language if possible, else apologise and end with a "team will email" line. → F5 |
| D15 | Hostile or angry about AI cold calls | ⚠️ | Covered generally by "first clear no". Add: apologise, offer removal, end. → F5 |
| D16 | Noisy line, speakerphone, several voices | ⚠️ | Model handles it; no explicit "sorry, line's bad" rule. |

## E. Decision maker

| # | Trajectory | Status | Today / gap |
|---|---|---|---|
| E1 | Interested → demo, free check or info | ✅ | Concrete next step, read back. |
| E2 | Pushes on price | ⚠️ | Brief: ~$2/student/month after the second push. **The Oct 26 email quoted $5/student.** One number is needed. → F12 |
| E3 | Data protection questions (GDPR, FERPA/COPPA in the US, PDPO in HK) | ⚠️ | Frankfurt hosting line only. Nothing on FERPA for US schools. → F5 |
| E4 | Procurement, district or RFP | ✅ | District route; ask who handles it. |
| E5 | References, case studies, "who uses it?" | ⚠️ | "Don't name schools". Country lists differ between the brief (UK, PK, HK, UAE, Egypt) and the emails (UK, HK, Singapore, UAE / UK, Malaysia, HK). → F12 |
| E6 | Accuracy claim | ⚠️ | "96%" in the brief. Make sure it is defensible and matches the emails. → F12 |
| E7 | Wants a deep conversation now | ⚠️ | No live transfer or calendar booking. → F11 |
| E8 | Asks something unknown | ✅ | "I'll get the team to confirm by email." |
| E9 | Agrees a demo but no one follows up quickly | ❌ | Becomes a CRM task with no alert, and the follow-up email is fully manual. → F8, F11 |

## F. Technical

| # | Trajectory | Status | Today / gap |
|---|---|---|---|
| F-a | SIP leg drops during a redirect | ✅ | `handingOff` guard; `context_injection_incomplete` is never fatal. |
| F-b | Backend slow or timing out | ⚠️ | Amy may say nothing; no filler, and no fallback to a canned line. |
| F-c | Dead air | ✅ | 60s watchdog (180s on hold). |
| F-d | Voice on the AI Gateway key (customer grading credit) | ❌ | Falls back silently when `OPENAI_API_KEY` is missing. → F9 |
| F-e | CRM sync fails | ⚠️ | Left in `crm-pending.json`, with no alert. → F9 |
| F-f | Per-call cost | ⚠️ | Tokens saved, never converted to dollars. → F9 |

## G. After the call

| # | Trajectory | Status | Today / gap |
|---|---|---|---|
| G1 | System outcomes (wrong number, gave up on the menu, dead air) reach the CRM | ❌ | Written only to the local `call.json`. → F7 |
| G2 | Tasks pile up | ❌ | Every call adds tasks; old ones are never closed. → F8 |
| G3 | Promising lead → human | ⚠️ | Labelled by hand after each batch. → F11 |
| G4 | Voicemail promises "I'll also send a quick email" | ❌ | No task is created. → F8 |

## Fixes

Compliance (do first):
- **F1** Line-type lookup (Twilio Lookup, about $0.005 each) before dialling; skip mobiles unless consent is recorded on the lead.
- **F2** Hard calling window per lead time zone: weekdays 08:30–15:30 local, and never outside 8am–8pm. Fix the area-code map and store a time zone on the lead.
- **F3** Opt-out: trust a model-flagged opt-out with a verified quote, widen the patterns (ring/phone/"call list"/Cantonese), exclude "don't call X, call Y", and block the whole organisation, not just one number. Before dialling, refuse leads called in the last N days and customers.
- **F4** UK: pause AI calls until CTPS screening is in place and the PECR position is settled. HK: screen against the DNC register and add an unsubscribe line.
- **F10** Disclosure (**your decision**, see below): open with "I'm Amy, an AI assistant from SudoStudy; this call is recorded." At minimum, give a recording notice in all-party-consent US states (CA, FL, IL, MD, MA, MT, NV, NH, PA, WA).

Conversation (brief and code):
- **F5** Add these to the brief: call screening, "where did you get my number", "can I speak to a person", other languages, hostile callers, FERPA/COPPA data answers, and the correct callback number.
- **F6** Only offer `press_keys` while a menu is playing, and return whether the press worked. Reset menu text and the hold flag when a person speaks. Handle speech menus and "press 1 to accept recording". On "not interested", acknowledge before hanging up, and auto-end only on an opt-out.
- **F7** Detect intercept, fax, closure and after-hours messages, and pass a structured system outcome into the CRM mapping (bad number, retry in hours).

Pipeline:
- **F8** Redial schedule for busy or no-answer; replace old open tasks; create an email task after voicemail.
- **F9** Fail loudly: if email-sync auth fails, block "following up on my email". Refuse the AI Gateway for calls. Alert on CRM sync failure, and record cost per call in dollars.
- **F11** Instant alert to a human for demo or "real person" outcomes, plus a pre-filled follow-up draft built from the email Amy collected.
- **F12** One source of truth for price, countries and accuracy claims, shared by `context.md` and the email templates.

## Status after the 2026-10-28 fixes

**Out of scope (founder decision, 2026-10-28, cleared with legal):** F1 (mobiles), F2's calling window, F3's pre-dial skips, F4 (UK/HK screening) and F10 (AI and recording disclosure). Amy keeps the current opening. She answers truthfully only if asked. No calls are skipped. The area-code fixes from F2 are done, because the greeting uses them.

**Fixed:**
- **F5:** the brief now covers call screening, "where did you get my number", "can I speak to a person", other languages, angry callers, a bad line, voicemail after a transfer, a receptionist taking a message, and FERPA/COPPA/PDPO data questions. Principal-first ordering is consistent.
- **F6:**
  - `press_keys` is offered only while a menu is playing. A refused press makes the backend answer the person instead (C9).
  - Menu text resets on each of Amy's turns, and the hold flag clears when a person speaks. "Can I take a message?" is not voicemail (D11).
  - Speech menus (C5) and "press 1 to accept recording" (C7) are handled.
  - "Not interested" no longer hangs up (D4). A goodbye or "don't call us" gets Amy's short goodbye before the call ends.
- **F7:** carrier intercepts (B2) and closed-office recordings (B5, C8) end the call. These, a business number, a looping menu, dead air and a voicemail are recorded as `systemOutcome` in `call.json` and mapped into the CRM: dead numbers go to a fix-the-number review, recordings to the right retry, and a voicemail to an email task (G1, G4).
- **F8:** Amy's earlier open tasks are closed when a new call is logged. The generic follow-up task is added only when nothing else was. Retries are due the next school day at 10:00 local time (B1, G2).
- **F9:**
  - Phone calls refuse the AI Gateway key unless `VOICE_ALLOW_GATEWAY=1` is set.
  - An email-sync failure prints a loud warning and turns off the "following up on my email" opening.
  - A CRM sync failure prints the retry command.
  - The cost per call is estimated and written to the CRM.
  - `log_sent_gmail.py` matches organisations exactly and skips ambiguous matches.
- **F11:** a demo, a collected email or a request for a person tags the lead "Needs human" and sets it to Nurture (never a downgrade). It also adds a High task with a ready-to-run `draft_call_followup.py` command, plus a comment.
- **F12:** price set to $5 per student, with unlimited marking, still given only after a second push.
- **The voice model** is set by `VOICE_MODEL` (default `gpt-live-1.2`).

**Still open:**
- Fax tones (B3): the dead-air watchdog covers them.
- A slow backend (F-b): there's no filler line.
- No live transfer to a human (E7).
- Which countries and accuracy figures to claim in emails versus the brief (E5, E6).
- The voicemail callback number (+1 650 662 6222) doesn't match the caller ID (+1 669 315 6061) (D12).
