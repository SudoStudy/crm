import test from "node:test";
import assert from "node:assert/strict";
import { chooseMenuKey, looksLikeMenu, looksLikeVoicemail, looksLikeHuman, looksLikeNotASchool, dtmfMulaw } from "../ivr.mjs";

test("phone menus route to administration, the principal or the front desk", () => {
  assert.equal(chooseMenuKey("To reach student services, please press 1. To reach administration, please press 8. Please press 0 at any time to reach the front desk.").digit, "8");
  assert.equal(chooseMenuKey("For student services, please press one. For the principal's office or the administrative assistant, please press eight.").digit, "8");
  assert.equal(chooseMenuKey("For attendance, press 1; for guidance, press 2; and for additional assistance, press 0.").digit, "0");
  assert.equal(chooseMenuKey("For attendance, press 1; for the cafeteria, press 3."), null);
  assert.equal(looksLikeMenu("For attendance, press 1"), true);
  assert.equal(looksLikeMenu("Good morning, front desk"), false);
});

test("real Hong Kong menus: unpunctuated captions, 'press N for X' and bilingual prompts", () => {
  // Nord Anglia: captions drop the full stops, so a label must stop at the next "press".
  const nord = "Press 1 for Press 2 for our Sai Kung Early Years Campus. Press 3 for our Lam Tin Primary Campus Press 4 for our Kwun Tong Secondary Campus. Press 5 for our Hung Hom Sixth Form Campus. Press 6 for finance, or press 7 for human resources.";
  assert.equal(chooseMenuKey(nord).digit, "4");
  // Harrow: an option without "for" in front of it.
  assert.equal(chooseMenuKey("For our admissions office, please Upper School Office, please press two For Lower School Office, please press three.").digit, "2");
  assert.equal(chooseMenuKey("Contacting Yew Chung International School. For English, please press one 歡迎致電香港耀中國際學校廣東話請按二").digit, "1");
  assert.equal(chooseMenuKey("If you know the extension you require, press hash. For Central Admin Department, including admissions enquiries, press one For Senior School, press four.").digit, "4");
  // Diocesan Girls': the caption starts like a voicemail but it is a language menu.
  const dgs = "please leave a message after the 請按1字。Welcome to Diocesan Girls' School. For English, please press 2.";
  assert.equal(looksLikeVoicemail(dgs), true);
  assert.equal(chooseMenuKey(dgs).digit, "2");
});

test("the next menu prompt is not a person; a short greeting is", () => {
  assert.equal(looksLikeHuman("In order to handle your inquiry efficiently, please select the department that you wish to speak to. For our admissions office"), false);
  assert.equal(looksLikeHuman("Hello, Upper School"), true);
  assert.equal(looksLikeHuman("Senior office"), true);
  assert.equal(looksLikeHuman("喂"), true);
  assert.equal(chooseMenuKey("Please press one 致電香港耀中國際學校,廣東話,請按二").digit, "1");
});

test("voicemail greetings are recognised and DTMF tones are 8 kHz mu-law", () => {
  assert.equal(looksLikeVoicemail("You have reached Elisa Mora. I'm unavailable at this time, so please leave me a message"), true);
  assert.equal(looksLikeVoicemail("Good afternoon, Winter Park High School front desk"), false);
  assert.equal(dtmfMulaw("80").length, 2 * 8000 * 0.3);
});

test("key presses are a backend tool call", async () => {
  const { createBackend } = await import("../backend.mjs");
  let sent;
  const answer = createBackend({ backend: "gemini", backendModel: "gemini-test", geminiKey: "k" }, { backend: "facts" }, async (_, options) => {
    sent = JSON.parse(options.body);
    return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ functionCall: { name: "press_keys", args: { digits: "8", reason: "administration" } } }] } }] }) };
  });
  const pressed = [];
  const reply = await answer({ transcript: "recipient: For administration, press 8.", actions: { pressKeys: (d, why) => pressed.push([d, why]) } });
  assert.equal(sent.tools[0].functionDeclarations[0].name, "press_keys");
  assert.deepEqual(pressed, [["8", "administration"]]);
  assert.match(reply, /Stay silent/);
});

test("US menus without an office option fall back to guidance or student affairs, never the directory", () => {
  const alonso = "If you know your party's extension, you may dial it at any time during this message, or press the pound key for our dial by name directory. To report child's absence, press one. For the office of student affairs, press two. To set up an appointment to register a new student or for the guidance office, press three. For the student nutrition manager, press five.";
  assert.equal(chooseMenuKey(alonso).digit, "2");
});

test("Hong Kong calls pick the Cantonese line of a language menu", () => {
  const dgs = "歡迎致電拔萃女書院，廣東話請按1字。Welcome to Diocesan Girls' School, for English, please press 2. 普通話請按3字";
  assert.equal(chooseMenuKey(dgs, { cantonese: true }).digit, "1");
  assert.equal(chooseMenuKey(dgs).digit, "2");
  assert.equal(chooseMenuKey("For English, please press one 歡迎致電香港耀中國際學校廣東話請按二", { cantonese: true }).digit, "2");
  assert.equal(looksLikeMenu("歡迎致電，廣東話請按二"), true);
});

test("French International: other departments, then the international stream", () => {
  assert.equal(chooseMenuKey("For vie scolaire, press 1. For admissions, press 2. For any other department, press 3").digit, "3");
  assert.equal(chooseMenuKey("For French stream, press one, for international stream, press two").digit, "2");
});

test("US calls: menu fragments aren't people, and a business menu is a wrong number", () => {
  assert.equal(looksLikeHuman("for the guidance office."), false);
  assert.equal(looksLikeNotASchool("Welcome to HugeDomains dot com. The leading market for internet domain names. If you're looking to buy an internet domain name, please press one"), true);
  assert.equal(looksLikeNotASchool("Thank you for calling Bayshore High School. For directory of staff, press one. For the clinic, press two."), false);
});
