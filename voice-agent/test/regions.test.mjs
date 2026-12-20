import test from "node:test";
import assert from "node:assert/strict";
import { addCallContext } from "../call.mjs";
import { loadBrief, personalizeBrief } from "../config.mjs";
import { chooseMenuKey } from "../ivr.mjs";
import { localeInstructions, schoolLocale, schoolRegion } from "../locale.mjs";

async function briefFor(to, extra = {}) {
  const config = { to, mode: "test", school: "Alpha", contact: "", contextPath: new URL("../context.md", import.meta.url), voiceProvider: "openai", voice: "coral", ...extra };
  return addCallContext(config, personalizeBrief(await loadBrief(config), "Amy"));
}

test("each number gets its own regional script, and only that one", async () => {
  assert.deepEqual(["+13055550100", "+14165550100", "+442079460123", "+4930123456", "+35312345678", "+85228191962", "+971501234567", "+18765550100", "+999"].map(schoolRegion),
    ["us", "us", "europe", "europe", "europe", null, null, null, null]);
  const [us, europe, asia] = await Promise.all(["+13055550100", "+4930123456", "+97142345678"].map((to) => briefFor(to)));
  assert.match(us.voice, /AICE coordinator/);
  assert.doesNotMatch(us.voice, /IB Diploma coordinator/);
  assert.match(us.backend, /General Paper/);
  assert.match(europe.voice, /not about a student/);
  assert.match(europe.backend, /inside the EU/);
  assert.doesNotMatch(europe.voice + europe.backend, /AICE/);
  assert.doesNotMatch(asia.voice + asia.backend, /AICE|UK or European school/);
  for (const brief of [us, europe, asia]) assert.doesNotMatch(brief.voice + brief.backend + brief.opening, /\{\{|undefined/);
});

test("European and Canadian schools get their own country, time and date", () => {
  assert.deepEqual(schoolLocale("+4930123456"), { country: "Germany", zone: "Europe/Berlin" });
  assert.deepEqual(schoolLocale("+420212345678"), { country: "Czechia", zone: "Europe/Prague" });
  assert.deepEqual(schoolLocale("+16045550100"), { country: "Canada", zone: "America/Vancouver" });
  assert.match(localeInstructions("+4930123456", new Date("2026-12-21T09:00:00Z")), /Germany.*Monday.*21 December.*10:00.*morning/s);
});

test("US menus prefer the Cambridge program, then the front office over administration", () => {
  const us = { us: true };
  assert.equal(chooseMenuKey("For attendance, press 1. For Cambridge, IB, or Val-Tech academies, press 7. For the principal's office, press 3.", us).digit, "7");
  const menu = "For administration, press 2. For the front office, press 0.";
  assert.equal(chooseMenuKey(menu, us).digit, "0");
  assert.equal(chooseMenuKey(menu).digit, "2");
});

test("the regional script has the last word on who to ask for, even after earlier emails", async () => {
  const config = { to: "+13055550100", mode: "production", school: "Alpha", contact: "", contextPath: new URL("../context.md", import.meta.url), voiceProvider: "openai", voice: "coral" };
  const brief = await addCallContext(config, personalizeBrief(await loadBrief(config), "Amy"), { priorContact: async () => ["We emailed office@alpha.edu on 1 Dec: \"Hi\""] });
  assert.ok(brief.voice.indexOf("AICE coordinator, not the principal") > brief.voice.indexOf("We have already emailed this school"));
  assert.match(brief.opening, /following up on an email/);
});

test("the colleague's goal reaches Amy without loosening her rules", async () => {
  const { voice } = await briefFor("+442079460123", { notes: "Agree a demo day" });
  assert.match(voice, /"Agree a demo day".*every rule above still applies/s);
});
