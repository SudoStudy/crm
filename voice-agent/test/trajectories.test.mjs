import test from "node:test";
import assert from "node:assert/strict";
import { chooseMenuKey, chooseSpokenOption, looksLikeVoicemail, looksLikeNotInService, looksLikeClosed } from "../ivr.mjs";
import { mapCallOutcome } from "../outcomes.mjs";
import { createBackend } from "../backend.mjs";

const transcript = (text) => ({ rows: [{ speaker: "recipient", text }] });

test("a receptionist taking a message is a person, not voicemail", () => {
  assert.equal(looksLikeVoicemail("One moment. Sorry, Mr Lee is not available right now, can I take a message?"), false);
  assert.equal(looksLikeVoicemail("Hi, you've reached Mr Lee. I'm not available, please leave a message after the tone."), true);
});

test("speech menus: say the best option, but not a person's 'I'd say'", () => {
  assert.equal(chooseSpokenOption("Please say 'front office', 'attendance' or 'nurse'.").phrase, "front office");
  assert.equal(chooseSpokenOption("Say attendance, say principal, or say cafeteria.").phrase, "principal");
  assert.equal(chooseSpokenOption("I'd say the principal's office is your best bet."), null);
});

test("a recording consent prompt is pressed only when nothing better is offered", () => {
  assert.equal(chooseMenuKey("This call may be recorded. To accept, press 1.").digit, "1");
  assert.equal(chooseMenuKey("To continue, press 1. For the principal's office, press 4.").digit, "4");
});

test("carrier intercepts and closed-office recordings", () => {
  assert.equal(looksLikeNotInService("We're sorry, the number you have dialed is not in service. Please check the number and dial again."), true);
  assert.equal(looksLikeNotInService("你所撥打的號碼未有登記"), true);
  assert.equal(looksLikeNotInService("Good morning, Lincoln High, how can I help?"), false);
  assert.equal(looksLikeClosed("Thank you for calling. The school office is now closed. Our office hours are 7:30 to 3:30."), true);
  assert.equal(looksLikeClosed("Our office hours are 7:30 to 3:30. For attendance, press 1."), false);
});

test("system outcomes reach the CRM: dead numbers are fixed, recordings get the right retry", () => {
  const dead = mapCallOutcome({}, { transcript: transcript("The number you have dialed is not in service."), receipt: { systemOutcome: { type: "not_in_service", evidence: "not in service" } } });
  assert.equal(dead.suppression, "wrong_number");
  assert.match(dead.actions[0].details, /not in service/);
  const closed = mapCallOutcome({}, { transcript: transcript("The office is now closed."), receipt: { status: "completed", duration: 12, systemOutcome: { type: "closed" } } });
  assert.equal(closed.actions[0].type, "callback");
  assert.match(closed.actions[0].details, /school hours/);
  const voicemail = mapCallOutcome({}, { transcript: transcript("Please leave a message after the tone."), receipt: { status: "completed", duration: 45, systemOutcome: { type: "voicemail" } } });
  assert.ok(voicemail.actions.some((a) => a.type === "email" && /voicemail/.test(a.details)));
});

test("'don't call the main line, call this number' is a redirect, not an opt-out", () => {
  const result = mapCallOutcome({}, { transcript: transcript("Don't call the main line, call 555 0100 instead."), receipt: { status: "completed", duration: 30 } });
  assert.equal(result.suppression, null);
});

test("a press refused because a person is talking gets a spoken answer instead", async () => {
  let calls = 0;
  const answer = createBackend({ backend: "gemini", backendModel: "g", geminiKey: "k" }, { backend: "facts" }, async () => {
    calls++;
    const parts = calls === 1 ? [{ functionCall: { name: "press_keys", args: { digits: "1" } } }] : [{ text: "Sure, it's Amy from SudoStudy." }];
    return { ok: true, json: async () => ({ candidates: [{ content: { parts } }] }) };
  });
  const reply = await answer({ transcript: "recipient: Hello, who is this?", actions: { pressKeys: () => false } });
  assert.equal(calls, 2);
  assert.equal(reply, "Sure, it's Amy from SudoStudy.");
});

test("an opt-out that mentions 'use' later is still an opt-out", () => {
  const result = mapCallOutcome({}, { transcript: transcript("Don't call this number again, we don't use your service."), receipt: { status: "completed", duration: 30 } });
  assert.equal(result.suppression, "do_not_contact");
  assert.equal(mapCallOutcome({}, { transcript: transcript("Don't call the main line, just call her direct line."), receipt: { status: "completed", duration: 30 } }).suppression, null);
});

test("temporary carrier failures are retried, not treated as dead numbers", async () => {
  const { looksLikeUnreachable } = await import("../ivr.mjs");
  const message = "The number you are trying to call is currently not reachable. Please try again later.";
  assert.equal(looksLikeNotInService(message), false);
  assert.equal(looksLikeUnreachable(message), true);
  const result = mapCallOutcome({}, { transcript: transcript(message), receipt: { status: "completed", duration: 8, systemOutcome: { type: "unreachable" } } });
  assert.equal(result.suppression, null);
  assert.equal(result.actions[0].type, "callback");
});

test("a voicemail greeting is never a carrier failure", async () => {
  const { looksLikeUnreachable } = await import("../ivr.mjs");
  const greeting = "Hi, this is Mrs Patel. I am currently unavailable. Please leave a message after the tone.";
  assert.equal(looksLikeUnreachable(greeting), false);
  assert.equal(looksLikeNotInService(greeting), false);
  assert.equal(looksLikeVoicemail(greeting), true);
});

test("speech menus with one shared 'say' and future closure notices", () => {
  assert.equal(chooseSpokenOption("Please say 'attendance', 'front office', or 'principal'.").phrase, "principal");
  assert.equal(chooseSpokenOption("Please say attendance or front office.").phrase, "front office");
  assert.equal(looksLikeClosed("The school will be closed next Monday for staff training. Please hold while we connect you to reception."), false);
  assert.equal(looksLikeClosed("The school is closed on Friday for staff training."), false);
  assert.equal(looksLikeClosed("The school office is currently closed."), true);
});
