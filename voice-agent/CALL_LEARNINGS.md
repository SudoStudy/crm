# Call learnings

What real and test calls taught us, and where each lesson lives. Read before changing `context.md`.

| Lesson | Source | Where it's handled |
|---|---|---|
| Don't volunteer "automated" or "recorded"; answer truthfully only if asked | Founder, Sep 30 | `context.md` opening + voice instructions |
| Wait for the school's greeting before speaking; one introduction only | HK calls (SIS hang-up), SIP test | `call.mjs` opening cue; opening also in instructions |
| Reception is not the buyer: never pitch, ask how they mark or make offers to reception; every answer ends with "could you put me through?" | HK calls, Oct 8 SIP test | `context.md` reception path |
| Don't lead with "head of science"; ask for whoever handles academics (US: assistant principal / department chair) | Sabeeh US calls, Oct 8 SIP test | `context.md` step 1; country passed by `locale.mjs` |
| The agent must be told the country and local time, or country rules never apply | Oct 8 SIP test (+1 number got the UK ask) | `locale.mjs` (incl. US area-code time zones) |
| Busy/teaching is normal; ask for a good time or a direct email, don't push | HK calls (West Island, KGV) | `context.md` reception path |
| School policy ("no calls to teachers") is not an opt-out; accept and take the email | GSIS call | `outcomes.mjs` opt-out filter; `context.md` |
| General inbox: push back once for a named teacher; always get the giver's name | HK calls | `context.md` |
| Reception "not interested" isn't the decision maker; once, ask for the principal's email | Sabeeh (Zephyrhills got the principal's email) | `context.md` reception step 4 |
| US schools use phone menus; press keys via the `press_keys` tool | Sabeeh (5 of 7 calls) | `ivr.mjs`, `backend.mjs` tool; works over SIP via a Twilio redirect |
| Voicemail: always leave a 30 to 40 second pitch, sales@sudostudy.com and +1 650 662 6222 | Sabeeh voicemails (too long / no context) | `context.md` voicemail |
| Check fit before pitching (Cambridge vs state curriculum) | Sabeeh (Zephyrhills: dual enrollment) | `context.md` pitch |
| Phonetic spelling ("A as in apple") and spoken emails ("dot", "at at") | Sabeeh, HK calls | `outcomes.mjs` `spokenEmailMatches` |
| Never say "sales call", "profit", "major academies" | Sabeeh | `context.md` |
| Scepticism ("AI can't do that"): agree it's fair, free first set lets them judge | Oct 8 SIP test | `context.md` replies |
| Never invent prices; defer to student numbers, $5 per student only if pushed twice | Founder; backend test | `context.md`, `backend.mjs` |
| Don't repeat a line after being cut off | GSIS call | `context.md` |
| Emailed schools: open with "following up on an email I sent the school"; ask reception to forward it or share the principal's email | Oct 8 HK calls (Island School hung up on a bare hello) | `call.mjs` follow-up opening; `crm.mjs` prior-contact instructions |
| Sync sent Gmail onto the lead before every call | Founder, Oct 8 | `crm.mjs` `syncSentEmails` (runs `log_sent_gmail.py`) |
| Phone menus over SIP: superseded, keys now go through a Twilio redirect; still never say the option aloud | Oct 8 KIS call | `call.mjs` `pressKeys`; `context.md` |
| One Twilio polling error must not abandon a call's results | Oct 8 KIS call | `call.mjs` `finalize` retries |
| Menu labels must stop at the next "press": captions drop full stops, and "Press 4 for X" menus parsed to nothing | Oct 8 Nord Anglia | `ivr.mjs` `chooseMenuKey` |
| Repeating menus never go quiet: press once the options have played ~15s; no blind 12s unmute | Oct 8 Nord Anglia, Yew Chung | `call.mjs` `onRecipientText` (`menuEagerMs`) |
| Department words in the next prompt ("admissions office") are not a person; need a greeting or a short reply | Oct 8 Harrow | `ivr.mjs` `looksLikeHuman` |
| A menu with a usable option beats a voicemail match; "leave a message" from a receptionist mid-call is not voicemail | Oct 8 Diocesan Girls', Funful | `call.mjs` voicemail detection |
| End SIP calls after 60s of dead air (3 min on hold) | Oct 8 Yew Chung (6 min silent), KCIS | `call.mjs` dead-air watchdog |
| "Following up on an email" alone confused 3 of 4 receptionists: say what it was about | Oct 8 Harrow, Funful, Discovery Mind, SRIS | `call.mjs` follow-up opening |
| Reception: no "have you got a minute"; reason + ask for the principal in one turn | Oct 8 Harrow (hung up) | `context.md` reception path |
| Don't switch to "it's really a teacher thing" after asking for the principal; ask for the principal's email | Oct 8 Kellett | `context.md` reception path |
| When reception will forward the email: get the principal's name and a callback day | Oct 8 Discovery Mind | `context.md` reception path |
| Check initials-style emails ("J dot Armstrong or one word?"); ask a name only once | Oct 8 Kellett, Discovery Mind | `context.md` |
| Never speak tool names or key numbers ("[press_key] 1" was said aloud) | Oct 8 Yew Chung | `context.md` phone menus |
| Greeting delay after a menu: an appended instruction never makes GPT Live speak, and waiting for the "hello" caption cost ~3s. Unmute and brief Amy right after the key press; re-mute on the next menu; nudge only if she's still silent | Oct 8 Nord Anglia (hung up after 7s silence) | `call.mjs` `pressKeys`, `personAnswered` |
| Never send key tones once a person is on the line | Oct 8 Bayshore (pressed 1 while the secretary was talking) | `call.mjs` `pressKeys` |
| US menus with no office option: guidance or student affairs; never dial-by-name, *, # | Oct 8 Alonso | `ivr.mjs`, `backend.mjs` |
| A principal's secretary is reception; "goes through the district" means ask who at the district | Oct 8 Bayshore | `context.md` |
| "Send us an email" must end with a specific address: principal → academic lead → the speaker's own email → generic inbox last (with an attention-of name) | Oct 9 Nord Anglia (no email taken), Yew Chung (Wayne forwarding, no direct email) | `context.md` reception path |
| "We don't use AI for marking" is a statement, not a no; correct a misheard name once | Oct 9 Nord Anglia | `context.md` |
| Voicemail after a transfer: re-arm detection on hold so Amy waits for the beep and hangs up after "bye for now" | Oct 9 Juanita (spoke over the greeting, lost), Federal Way (3 min dead air after the message) | `call.mjs` voicemail detection |
| A business phone menu means the CRM number is wrong: hang up and flag it | Oct 9 Monarch High (HugeDomains) | `ivr.mjs` `looksLikeNotASchool` |
| "for the guidance office." is a menu fragment, not a person | Oct 9 Cibola (call dropped: "cannot be transferred") | `ivr.mjs` `looksLikeHuman` |
| Principal asked for efficiency numbers and "do schools save money": Amy said "let me check", dodged twice, asked for time twice, never got the email or offered the paper check | Oct 10 Aima (principal, Toronto) | `context.md` facts and follow-up |
| The Twilio conference added ~0.8s to every reply (1.9s vs 1.1s direct). Default is now direct SIP; a key press redirects the school's call to play the tone and reconnect to a fresh OpenAI session | Oct 8 recordings, founder test | `call.mjs` `pressKeys`, `sip.mjs` `redirectTwiml`; `VOICE_SIP_BRIDGE=conference` keeps the old bridge |
| US: ask for the "AICE coordinator"; "Cambridge coordinator" alone got "who?" in 4 calls, and the principal was never reached live | Amara, Dec 2026 (24 calls) | `context-us.md` |
| US: asking for the email once the person was out worked every time it was tried (5 of 5), and was forgotten in 4 calls | Amara, Dec 2026 | `context-us.md` |
| US: district approval came up in 4 calls; get the district contact's email, don't re-pitch | Amara, Dec 2026 | `context-us.md` |
| US: 55 to 90 second pitches lost coordinators; nobody asked how they mark now | Amara, Dec 2026 | `context-us.md` |
| US menus: front office or 0 reached a person in 8 calls, "administration" submenus ended in voicemail | Amara, Dec 2026 | `ivr.mjs` (`us`), `backend.mjs` |
| Europe: "exam checking" made 6 receptions think Nimra was a parent or candidate, or say "Cambridge marks those"; say mocks and homework | Nimra, Dec 2026 (24 calls) | `context-europe.md` |
| Europe: ask for the Cambridge or IB Diploma coordinator; head of maths or science failed 3 of 3 | Nimra, Dec 2026 | `context-europe.md` |
| Europe: direct emails are often refused for privacy; ask who to address it to. Teachers and coordinators gave their own email 4 of 4 | Nimra, Dec 2026 | `context-europe.md` |
| 9 of 24 European calls targeted IB schools and the brief never mentioned IB, which the product covers | Nimra, Dec 2026; prod subjects | `context.md`, `context-europe.md` |
| Amy didn't know the country or local time of European schools, or the date | Dec 2026 | `locale.mjs` |

Open items: emails read out by menus (e.g. Harrow's info@) aren't captured as actions; Sabeeh's manual call logs aren't linked to CRM leads.
