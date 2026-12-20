import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createHmac } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createPrototype } from "../call.mjs";
import { verifyOpenAIWebhook, sipUri, runIdFromIncoming } from "../sip.mjs";
import { buildCallOptions, loadConfig } from "../config.mjs";

const secret = "whsec_" + Buffer.from("unit-test-secret").toString("base64");
const sign = (id, ts, body) => "v1," + createHmac("sha256", Buffer.from("unit-test-secret")).update(`${id}.${ts}.${body}`).digest("base64");

test("webhook signatures are verified with the Standard Webhooks scheme", () => {
  const ts = String(Math.floor(Date.now() / 1000)), body = '{"type":"x"}';
  const headers = { "webhook-id": "msg_1", "webhook-timestamp": ts, "webhook-signature": sign("msg_1", ts, body) };
  assert.equal(verifyOpenAIWebhook(secret, headers, body), true);
  assert.equal(verifyOpenAIWebhook(secret, headers, body + " "), false);
  assert.equal(verifyOpenAIWebhook(secret, { ...headers, "webhook-timestamp": String(Number(ts) - 600) }, body), false);
});

test("SIP calls bridge the answered call to OpenAI with a run header", () => {
  const config = { openaiProject: "proj_abc", runId: "run-1", to: "+85212345678", from: "+16695550000", publicUrl: "https://voice.example.test", maxSeconds: 60, transport: "sip" };
  assert.equal(sipUri(config), "sip:proj_abc@sip.api.openai.com;transport=tls;secure=true?X-SudoStudy-Run=run-1");
  // Default: the school is bridged straight to OpenAI (no conference in the audio path).
  const direct = buildCallOptions(config).twiml;
  assert.match(direct, /<Dial><Sip>sip:proj_abc@sip\.api\.openai\.com;transport=tls;secure=true\?X-SudoStudy-Run=run-1<\/Sip><\/Dial>/);
  assert.doesNotMatch(direct, /<Stream|<Conference/);
  const twiml = buildCallOptions({ ...config, sipBridge: "conference" }).twiml;
  assert.match(twiml, /<Dial><Conference [^>]*endConferenceOnExit="true"[^>]*>sudostudy-run-1<\/Conference><\/Dial>/);
  assert.equal(runIdFromIncoming({ data: { sip_headers: [{ name: "X-SudoStudy-Run", value: "run-1" }] } }), "run-1");
  assert.throws(() => loadConfig(["--to", "+15551234567", "--transport", "sip"], { OPENAI_API_KEY: "k", TWILIO_ACCOUNT_SID: "AC" + "a".repeat(32), TWILIO_AUTH_TOKEN: "t", TWILIO_FROM_NUMBER: "+15557654321", PUBLIC_URL: "https://v.example.test", VOICE_TEST_NUMBERS: "+15551234567", GEMINI_API_KEY: "g" }), /SIP requires/);
});

test("the webhook accepts only our run, then drives the conversation over the sideband", async (t) => {
  const outputDir = await mkdtemp(path.join(tmpdir(), "voice-sip-"));
  const fetches = [];
  class Sideband extends EventEmitter {
    static last;
    readyState = 0; sent = [];
    constructor(url, options) { super(); this.url = url; this.options = options; Sideband.last = this; setImmediate(() => { this.readyState = 1; this.emit("open"); }); }
    send(raw) { this.sent.push(JSON.parse(raw)); }
    close() { this.readyState = 3; }
  }
  const config = { outputDir, runId: "run-1", transport: "sip", openaiKey: "sk-test", openaiProject: "proj_abc", openaiWebhookSecret: secret, voice: "marin", model: "gpt-live-1", twilioSid: "AC" + "a".repeat(32), twilioToken: "t", publicUrl: "https://voice.example.test", backend: "openai", port: 0, host: "127.0.0.1", maxSeconds: 30, openingWaitMs: 20 };
  const server = await createPrototype(config, { voice: "Be Amy.", backend: "Facts", opening: "Hi, this is Amy." }, {
    client: {}, backend: async () => "answer", WebSocketClass: Sideband,
    fetchImpl: async (url, options) => { fetches.push({ url, body: JSON.parse(options.body), headers: options.headers }); return { ok: true }; },
  });
  t.after(() => server.app.close());
  const post = (payload) => {
    const body = JSON.stringify(payload), ts = String(Math.floor(Date.now() / 1000));
    return server.app.inject({ method: "POST", url: "/openai-webhook", payload: body, headers: { "content-type": "application/json", "webhook-id": "msg_" + ts, "webhook-timestamp": ts, "webhook-signature": sign("msg_" + ts, ts, body) } });
  };
  const incoming = (run) => ({ type: "live.transport.incoming", data: { type: "sip", session_id: "live_123", sip_headers: [{ name: "X-SudoStudy-Run", value: run }] } });
  assert.equal((await server.app.inject({ method: "POST", url: "/openai-webhook", payload: "{}", headers: { "content-type": "application/json" } })).statusCode, 401);
  assert.deepEqual((await post(incoming("someone-else"))).json(), { ignored: true });
  assert.equal(fetches.length, 0);
  assert.deepEqual((await post(incoming("run-1"))).json(), { accepted: true });
  assert.equal(fetches[0].url, "https://api.openai.com/v1/live/sessions/live_123/accept");
  assert.equal(fetches[0].body.session.model, "gpt-live-1");
  assert.equal(fetches[0].body.session.delegation.type, "client");
  assert.equal(fetches[0].headers["OpenAI-Project"], "proj_abc");
  await new Promise((resolve) => setTimeout(resolve, 60));
  const side = Sideband.last;
  assert.equal(side.url, "wss://api.openai.com/v1/live/sessions/live_123/attach");
  assert.equal(side.sent.some((e) => e.type === "session.start"), false, "attach must not start a second session");
  assert.match(side.sent.find((e) => e.type === "session.instructions.append").content, /Hi, this is Amy\./);
  side.emit("message", JSON.stringify({ type: "session.input_transcript.delta", delta: "Hello, school" }));
  side.emit("message", JSON.stringify({ type: "session.output_audio.delta", delta: Buffer.alloc(8000).toString("base64") }));
  assert.equal(server.transcript.rows[0].text, "Hello, school");
  assert.deepEqual((await post(incoming("run-1"))).json(), { ignored: true }, "a second call for the same run is not accepted");
  side.emit("message", JSON.stringify({ type: "response.event", delegation_id: "del_1", event: { type: "response.output_item.done", item: { type: "function_call", name: "press_keys", call_id: "call_1", arguments: "{\"digits\":\"8\"}" } } }));
  const output = side.sent.find((e) => e.type === "response.item.create");
  assert.equal(output.item.type, "function_call_output");
  assert.equal(output.item.call_id, "call_1");
  assert.equal(output.delegation_id, "del_1");
  assert.ok(side.sent.some((e) => e.type === "response.create" && e.delegation_id === "del_1"));
});

test("conference bridge adds OpenAI when the school answers and plays keypad tones onto the school's line", async (t) => {
  const { dtmfTwiml } = await import("../sip.mjs");
  assert.equal(dtmfTwiml("3"), '<Response><Play digits="w3"/></Response>');
  assert.equal(dtmfTwiml("3<x>"), '<Response><Play digits="w3"/></Response>');
});

test("direct bridge: a key press redirects the school's call to play tones, then accepts only the reconnect leg", async (t) => {
  const outputDir = await mkdtemp(path.join(tmpdir(), "voice-redirect-"));
  const fetches = [], updates = [];
  class Sideband extends EventEmitter {
    static all = [];
    readyState = 0; sent = [];
    constructor(url) { super(); this.url = url; Sideband.all.push(this); setImmediate(() => { this.readyState = 1; this.emit("open"); }); }
    send(raw) { this.sent.push(JSON.parse(raw)); }
    close() { this.readyState = 3; }
  }
  const config = { outputDir, runId: "run-2", transport: "sip", openaiKey: "sk-test", openaiProject: "proj_abc", openaiWebhookSecret: secret, voice: "marin", model: "gpt-live-1", twilioSid: "AC" + "a".repeat(32), twilioToken: "t", publicUrl: "https://voice.example.test", backend: "openai", port: 0, host: "127.0.0.1", maxSeconds: 30, openingWaitMs: 20 };
  const server = await createPrototype(config, { voice: "Be Amy.", backend: "Facts", opening: "Hi, this is Amy." }, {
    client: { calls: () => ({ update: async (body) => { updates.push(body); return {}; } }) }, backend: async () => "answer", WebSocketClass: Sideband,
    fetchImpl: async (url, options) => { fetches.push({ url, body: JSON.parse(options.body) }); return { ok: true }; },
  });
  t.after(() => server.app.close());
  const signed = (payload) => {
    const body = JSON.stringify(payload), ts = String(Math.floor(Date.now() / 1000)), id = "msg_" + Math.random().toString(36).slice(2);
    return server.app.inject({ method: "POST", url: "/openai-webhook", payload: body, headers: { "content-type": "application/json", "webhook-id": id, "webhook-timestamp": ts, "webhook-signature": sign(id, ts, body) } });
  };
  const incoming = (session, leg) => ({ type: "live.transport.incoming", data: { type: "sip", session_id: session, sip_headers: [{ name: "X-SudoStudy-Run", value: "run-2" }, ...(leg ? [{ name: "X-SudoStudy-Leg", value: String(leg) }] : [])] } });
  assert.deepEqual((await signed(incoming("live_a", 0))).json(), { accepted: true });
  await new Promise((resolve) => setTimeout(resolve, 30));
  const first = Sideband.all[0];
  assert.deepEqual((await signed(incoming("live_x", 1))).json(), { ignored: true }, "no reconnect is expected before a key press");
  first.emit("message", JSON.stringify({ type: "session.input_transcript.delta", delta: "For attendance, press 1. For the front office, press 3." }));
  first.emit("message", JSON.stringify({ type: "response.event", delegation_id: "del_1", event: { type: "response.output_item.done", item: { type: "function_call", name: "press_keys", call_id: "call_1", arguments: "{\"digits\":\"3\"}" } } }));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(updates.length, 1);
  assert.match(updates[0].twiml, /^<Response><Play digits="w3"\/><Dial><Sip>sip:proj_abc@sip\.api\.openai\.com;[^<]*X-SudoStudy-Run=run-2&amp;X-SudoStudy-Leg=1<\/Sip><\/Dial><Hangup \/><\/Response>$/);
  // Twilio drops the old leg: its errors and closing are not the end of the call.
  first.emit("message", JSON.stringify({ type: "error", error: { code: "context_injection_incomplete" } }));
  first.emit("message", JSON.stringify({ type: "session.closed", usage: { seconds: 12 } }));
  assert.deepEqual((await signed(incoming("live_b", 1))).json(), { accepted: true });
  assert.match(fetches.at(-1).body.session.instructions, /already been through the school's phone menu/);
  assert.deepEqual((await signed(incoming("live_c", 1))).json(), { ignored: true }, "each leg is accepted once");
});

test("SIP sessions run the configured VOICE_MODEL", async () => {
  const { acceptBody } = await import("../sip.mjs");
  assert.equal(acceptBody({ model: "gpt-live-1.1", voice: "coral" }, "x").session.model, "gpt-live-1.1");
  assert.equal(acceptBody({}, "x").session.model, "gpt-live-1.2");
});
