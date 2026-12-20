import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../config.mjs";

const phoneEnv = {
  TWILIO_ACCOUNT_SID: "AC" + "a".repeat(32),
  TWILIO_AUTH_TOKEN: "t",
  TWILIO_FROM_NUMBER: "+15557654321",
  PUBLIC_URL: "https://voice.example.test",
  GEMINI_API_KEY: "g",
  VOICE_TEST_NUMBERS: "+15551234567",
};
const dial = ["--to", "+15551234567"];

test("VOICE_MODEL switches GPT Live with one env change, direct and via the gateway", () => {
  assert.equal(loadConfig(dial, { ...phoneEnv, OPENAI_API_KEY: "sk" }).model, "gpt-live-1.2");
  assert.equal(loadConfig(dial, { ...phoneEnv, OPENAI_API_KEY: "sk", VOICE_MODEL: "gpt-live-1.1" }).model, "gpt-live-1.1");
  assert.equal(loadConfig(["--local"], { AI_GATEWAY_API_KEY: "k", GEMINI_API_KEY: "g", VOICE_MODEL: "gpt-live-1.1" }).model, "openai/gpt-live-1.1");
  assert.equal(loadConfig(["--local", "--voice-engine", "gemini"], { OPENAI_API_KEY: "sk", GEMINI_API_KEY: "g", VOICE_MODEL: "gpt-live-1.1" }).openaiModel, "gpt-live-1.1");
  assert.equal(loadConfig(["--local"], { AI_GATEWAY_API_KEY: "k", GEMINI_API_KEY: "g", VOICE_MODEL: "openai/gpt-live-1.1" }).model, "openai/gpt-live-1.1");
  const sip = loadConfig([...dial, "--transport", "sip"], { ...phoneEnv, OPENAI_API_KEY: "sk", OPENAI_PROJECT_ID: "proj_abc", OPENAI_WEBHOOK_SECRET: "whsec_x", VOICE_MODEL: "gpt-live-1.1" });
  assert.equal(sip.model, "gpt-live-1.1");
  assert.throws(() => loadConfig(["--local"], { OPENAI_API_KEY: "sk", GEMINI_API_KEY: "g", VOICE_MODEL: "gpt live" }), /VOICE_MODEL/);
});

test("phone calls refuse the AI Gateway unless explicitly allowed; local mode keeps it", () => {
  assert.throws(() => loadConfig(dial, { ...phoneEnv, AI_GATEWAY_API_KEY: "k" }), /refuse the Vercel AI Gateway/);
  assert.throws(() => loadConfig(dial, { ...phoneEnv, AI_GATEWAY_API_KEY: "k", OPENAI_API_KEY: "sk", VOICE_VIA_GATEWAY: "1" }), /VOICE_ALLOW_GATEWAY/);
  const allowed = loadConfig(dial, { ...phoneEnv, AI_GATEWAY_API_KEY: "k", VOICE_ALLOW_GATEWAY: "1" });
  assert.equal(allowed.voiceKey, "k");
  assert.match(allowed.voiceUrl, /ai-gateway/);
  const direct = loadConfig(dial, { ...phoneEnv, AI_GATEWAY_API_KEY: "k", OPENAI_API_KEY: "sk" });
  assert.equal(direct.voiceKey, "sk");
  assert.equal(loadConfig(["--local"], { AI_GATEWAY_API_KEY: "k", GEMINI_API_KEY: "g" }).voiceKey, "k");
  assert.doesNotThrow(() => loadConfig([...dial, "--preview"], { AI_GATEWAY_API_KEY: "k" }));
  assert.doesNotThrow(() => loadConfig([...dial, "--voice-engine", "gemini"], { ...phoneEnv, AI_GATEWAY_API_KEY: "k" }));
});

test("the default requested contact is the principal, then the academic lead", () => {
  const config = loadConfig([...dial, "--preview"], {});
  assert.match(config.contact, /^the principal, .*academic lead/);
  assert.equal(loadConfig([...dial, "--preview", "--contact", "Jane"], {}).contact, "Jane");
});
