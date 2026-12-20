import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtemp, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { createReporter, createServer } from "../server.mjs";

const secret = "s".repeat(40);
const webhookKey = Buffer.from("webhook-test-key-000000000000000").toString("base64");
const env = {
  VOICE_SERVICE_SECRET: secret, PUBLIC_URL: "https://voice.example.com", CRM_URL: "https://crm.example.com",
  FRAPPE_API_KEY: "k", FRAPPE_API_SECRET: "s", OPENAI_API_KEY: "sk-test", OPENAI_PROJECT_ID: "proj_abc",
  OPENAI_WEBHOOK_SECRET: `whsec_${webhookKey}`, GEMINI_API_KEY: "g", TWILIO_ACCOUNT_SID: `AC${"a".repeat(32)}`,
  TWILIO_AUTH_TOKEN: "t", TWILIO_FROM_NUMBER: "+16695550100",
};
const request = { name: "call-1", to: "+442079460123", doctype: "CRM Lead", docname: "LEAD-1", owner: "rep@example.com", instructions: "Ask about mocks" };
const auth = { authorization: `Bearer ${secret}`, "content-type": "application/json" };

async function harness({ maxCalls, crm = { status: "synced", call: "CA1", outcome: { summary: "Spoke to reception" }, tasks: ["T1"] }, resync, startError, drainMs, syncRetryMs = 0.1 } = {}) {
  const reports = [], prototypes = [], seen = [];
  const directory = await mkdtemp(path.join(tmpdir(), "voice-"));
  const server = await createServer({ ...env, ...(maxCalls ? { MAX_CONCURRENT_CALLS: String(maxCalls) } : {}) }, {
    pollMs: 5, syncRetryMs, drainMs, resync,
    report: async (name, patch, options) => { reports.push({ name, ...patch, final: Boolean(options) }); return true; },
    prepare: async () => ({ voice: "", backend: "", opening: "Hi" }),
    createPrototype: async (config) => {
      let finish;
      const done = new Promise((resolve) => { finish = resolve; });
      const state = { callSid: "CA1", status: "ringing", duration: 0 };
      const app = Fastify();
      app.removeAllContentTypeParsers();
      app.addContentTypeParser("*", { parseAs: "string" }, (_, body, next) => next(null, body));
      app.post("/*", async (r) => { seen.push({ url: r.raw.url, body: r.body, signature: r.headers["x-twilio-signature"] }); return "ok"; });
      const prototype = {
        app, directory, config, state, finish, ended: 0,
        transcript: { render: () => "AMY: Hi" },
        start: async () => { if (startError) throw new Error(startError); },
        receipt: () => ({ ...state }),
        finalize: async () => { await done; return { ...state, status: "completed", duration: 42, crm }; },
        endCall: async () => { prototype.ended++; finish(); },
        close: async () => app.close(),
      };
      prototypes.push(prototype);
      return prototype;
    },
  });
  const post = (url, payload, headers = auth) => server.app.inject({ method: "POST", url, headers, payload: typeof payload === "string" ? payload : JSON.stringify(payload) });
  const until = async (check) => { for (let i = 0; i < 400 && !check(); i++) await new Promise((r) => setTimeout(r, 5)); assert.ok(check(), "condition not reached"); };
  return { server, reports, prototypes, seen, post, until, directory };
}

test("starting a call needs the service secret and a valid number", async () => {
  const { server, post } = await harness();
  assert.equal((await post("/calls", request, { "content-type": "application/json" })).statusCode, 401);
  assert.equal((await post("/calls", request, { ...auth, authorization: "Bearer wrong" })).statusCode, 401);
  assert.equal((await post("/calls", "{")).statusCode, 400);
  assert.equal((await post("/calls", { ...request, to: "12345" })).statusCode, 400);
  assert.deepEqual((await server.app.inject({ url: "/health" })).json(), { ok: true, busy: false });
  assert.equal((await server.app.inject({ url: "/health", headers: auth })).json().active, 0);
  await server.app.close();
});

test("reports progress then the saved outcome, and clears local files once the CRM has them", async () => {
  const { server, reports, prototypes, post, until, directory } = await harness();
  const started = await post("/calls", request);
  assert.equal(started.statusCode, 202);
  // The CRM retrying the same request must not dial twice.
  assert.equal((await post("/calls", request)).json().run_id, started.json().run_id);
  await until(() => reports.some((r) => r.status === "Ringing"));
  assert.equal(prototypes.length, 1);
  assert.equal(prototypes[0].config.notes, "Ask about mocks");
  assert.equal(prototypes[0].config.crmOwner, "rep@example.com");
  assert.equal(prototypes[0].config.publicUrl, `https://voice.example.com/c/${started.json().run_id}`);
  prototypes[0].state.status = "in-progress";
  await until(() => reports.some((r) => r.status === "In Progress"));
  prototypes[0].finish();
  await until(() => server.calls.size === 0);
  const last = reports.at(-1);
  assert.deepEqual([last.status, last.duration, last.call_log, last.summary, last.error, last.final], ["Completed", 42, "CA1", "Spoke to reception", null, true]);
  await until(() => true);
  await new Promise((r) => setTimeout(r, 20));
  await assert.rejects(access(directory));
  await server.app.close();
});

test("a failed CRM save is retried, and files are kept if it never succeeds", async () => {
  let tries = 0;
  const { server, reports, prototypes, post, until, directory } = await harness({ crm: { status: "pending" }, resync: async () => { tries++; return { status: "pending" }; } });
  await post("/calls", request);
  await until(() => prototypes.length === 1);
  prototypes[0].finish();
  await until(() => server.calls.size === 0);
  assert.equal(tries, 3);
  assert.match(reports.at(-1).error, /saving it to the CRM failed/);
  await access(directory);
  await server.app.close();
});

test("a call that can't be placed is reported as failed with the reason", async () => {
  const { server, reports, post, until } = await harness({ startError: "Number is on the do-not-contact list" });
  await post("/calls", request);
  await until(() => server.calls.size === 0);
  assert.equal(reports.at(-1).status, "Failed");
  assert.match(reports.at(-1).error, /do-not-contact/);
  await server.app.close();
});

test("limits simultaneous calls, ends calls, and waits for live ones on shutdown", async () => {
  const { server, prototypes, post, until } = await harness({ maxCalls: 1 });
  await post("/calls", request);
  assert.equal((await post("/calls", { ...request, name: "call-2" })).statusCode, 429);
  assert.equal((await post("/calls/nope/end", "")).statusCode, 404);
  await until(() => prototypes.length === 1);
  const drained = server.drain();
  assert.equal((await post("/calls", { ...request, name: "call-3" })).statusCode, 503);
  assert.equal((await post("/calls/call-1/end", "")).statusCode, 202);
  await drained;
  assert.ok(prototypes[0].ended >= 1);
  assert.equal(server.calls.size, 0);
});

test("never rings the same school twice at once, and can be asked about a call", async () => {
  const { server, prototypes, post, until } = await harness();
  await post("/calls", { ...request, contact: "- Jane" });
  assert.equal((await post("/calls", { ...request, name: "call-2" })).statusCode, 409);
  assert.equal((await post("/calls", { ...request, name: "call-3", docname: "LEAD-2" })).statusCode, 409);
  const ask = async (name) => (await server.app.inject({ url: `/calls/${name}`, headers: auth })).statusCode;
  assert.deepEqual([await ask("call-1"), await ask("call-2")], [200, 404]);
  await until(() => prototypes.length === 1);
  prototypes[0].finish();
  await until(() => server.calls.size === 0);
  await server.app.close();
});

test("shutdown ends a call that would outlive the machine", async () => {
  const { server, prototypes, reports, post, until } = await harness({ drainMs: 20 });
  await post("/calls", request);
  await until(() => prototypes.length === 1);
  await server.drain();
  assert.equal(prototypes[0].ended, 1);
  assert.equal(reports.at(-1).status, "Completed");
});

test("shutdown cuts the CRM retries short but still tries once more and reports", async () => {
  let tries = 0;
  const { server, prototypes, reports, post, until } = await harness({ syncRetryMs: 60000, crm: { status: "pending" }, resync: async () => { tries++; return { status: "pending" }; } });
  await post("/calls", request);
  await until(() => prototypes.length === 1);
  prototypes[0].finish();
  await server.drain();
  assert.equal(tries, 1);
  assert.equal(reports.at(-1).final, true);
});

test("webhooks reach only the call they belong to, byte for byte", async () => {
  const { server, prototypes, seen, post, until } = await harness();
  const runId = (await post("/calls", request)).json().run_id;
  await until(() => prototypes.length === 1);
  const form = { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": "sig" };
  assert.equal((await post(`/c/${runId}/status?x=1`, "CallStatus=ringing&A=%2B1", form)).statusCode, 200);
  assert.deepEqual(seen[0], { url: "/status?x=1", body: "CallStatus=ringing&A=%2B1", signature: "sig" });
  assert.equal((await post("/c/other/status", "a=1", form)).statusCode, 404);
  assert.equal((await post("/openai-webhook", "{}", { "content-type": "application/json" })).statusCode, 401);
  const sign = (body) => {
    const id = "wh_1", at = String(Math.floor(Date.now() / 1000));
    const mac = createHmac("sha256", Buffer.from(webhookKey, "base64")).update(`${id}.${at}.${body}`).digest("base64");
    return { "content-type": "application/json", "webhook-id": id, "webhook-timestamp": at, "webhook-signature": `v1,${mac}` };
  };
  const unrelated = JSON.stringify({ type: "live.transport.incoming", data: { session_id: "live_1", sip_headers: [] } });
  assert.deepEqual((await post("/openai-webhook", unrelated, sign(unrelated))).json(), { ignored: true });
  prototypes[0].finish();
  await until(() => server.calls.size === 0);
  await server.app.close();
});

test("the final report is retried until the CRM accepts it", async () => {
  let calls = 0;
  const report = createReporter({ env, retryMs: 1, fetchImpl: async (url, init) => {
    calls++;
    assert.equal(url, "https://crm.example.com/api/method/crm.integrations.ai_calling.api.update_call");
    assert.equal(JSON.parse(init.body).name, "call-1");
    return { ok: calls === 3, status: 502 };
  } });
  assert.equal(await report("call-1", { status: "Completed" }, { attempts: 5 }), true);
  assert.equal(calls, 3);
});
