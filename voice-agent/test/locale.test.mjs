import test from "node:test";
import assert from "node:assert/strict";
import { schoolLocale, localeInstructions } from "../locale.mjs";

test("the agent is told the school's country and local time", () => {
  assert.deepEqual(schoolLocale("+16506626222"), { country: "the United States", zone: "America/Los_Angeles" });
  assert.equal(schoolLocale("+18632915330").zone, "America/New_York");
  assert.equal(schoolLocale("+13175357562").zone, "America/New_York");
  assert.equal(schoolLocale("+85228191962").country, "Hong Kong");
  assert.match(localeInstructions("+16506626222", new Date("2026-10-08T17:00:00Z")), /United States.*10:00.*morning/s);
  assert.equal(localeInstructions("+999"), "");
  assert.match(localeInstructions("+85221482052"), /Hong Kong Cantonese/);
  assert.doesNotMatch(localeInstructions("+16506626222"), /Cantonese/);
});
