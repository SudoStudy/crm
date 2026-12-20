// Hosted Amy: the CRM asks this service to call a school, and it reports back live.
//
//   CRM  --POST /calls-->  this service  --dials-->  Twilio  <--SIP-->  OpenAI
//   CRM  <--update_call--  this service  (status, transcript, outcome)
//
// Call audio never passes through here (Twilio bridges the school straight to OpenAI);
// the service only holds each call's control channel and Twilio/OpenAI webhooks.
import Fastify from "fastify";
import path from "node:path";
import { createHash, timingSafeEqual } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { addCallContext, createPrototype } from "./call.mjs";
import { agentNameFor, loadBrief, loadConfig, personalizeBrief } from "./config.mjs";
import { runIdFromIncoming, verifyOpenAIWebhook } from "./sip.mjs";

const DIALLING = { queued: "Queued", initiated: "Queued", ringing: "Ringing", "in-progress": "In Progress" };
const FINISHED = { completed: "Completed", busy: "Busy", "no-answer": "No Answer", failed: "Failed", canceled: "Canceled" };
const FORWARDED_HEADERS = ["x-twilio-signature", "content-type", "webhook-id", "webhook-timestamp", "webhook-signature"];
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function sameSecret(given, expected) {
  if (!expected) return false;
  const hash = (value) => createHash("sha256").update(String(value || "")).digest();
  return timingSafeEqual(hash(given), hash(expected));
}

/** Latest-wins updates to one CRM AI Call; the final update is retried until it lands. */
export function createReporter({ env, fetchImpl = fetch, retryMs = 2000 }) {
  const url = `${env.CRM_URL.replace(/\/$/, "")}/api/method/crm.integrations.ai_calling.api.update_call`;
  return async function report(name, patch, { attempts = 1 } = {}) {
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const response = await fetchImpl(url, {
        method: "POST",
        headers: { Authorization: `token ${env.FRAPPE_API_KEY}:${env.FRAPPE_API_SECRET}`, "Content-Type": "application/json" },
        body: JSON.stringify({ name, ...patch }),
        signal: AbortSignal.timeout(15000),
      }).catch(() => null);
      if (response?.ok) return true;
      console.error(JSON.stringify({ event: "crm.update_failed", name, status: response?.status ?? null, attempt }));
      if (attempt < attempts) await wait(retryMs * attempt);
    }
    return false;
  };
}

export function callConfig(request, env) {
  const config = loadConfig(
    [
      "--mode", "production", "--transport", "sip", "--voice-engine", "openai",
      "--to", request.to,
      "--crm-type", request.doctype, "--crm-document", request.docname,
      ...(request.school ? [`--school=${request.school}`] : []),
      ...(request.contact ? [`--contact=${request.contact}`] : []),
    ],
    { ...env, CRM_OWNER: request.owner, CRM_TIMEZONE: request.timezone || env.CRM_TIMEZONE },
  );
  config.hosted = true;
  config.notes = String(request.instructions || "").slice(0, 1000);
  // Each call gets its own webhook path, so several can run at once.
  config.publicUrl = `${config.publicUrl}/c/${config.runId}`;
  return config;
}

export async function createServer(env = process.env, injections = {}) {
  for (const key of ["VOICE_SERVICE_SECRET", "PUBLIC_URL", "CRM_URL", "FRAPPE_API_KEY", "FRAPPE_API_SECRET"])
    if (!env[key]?.trim()) throw new Error(`Missing environment variable: ${key}`);
  if (env.VOICE_SERVICE_SECRET.length < 32) throw new Error("VOICE_SERVICE_SECRET must be at least 32 characters");
  const maxCalls = Number(env.MAX_CONCURRENT_CALLS || 3);
  const pollMs = injections.pollMs ?? 1200;
  const report = injections.report || createReporter({ env });
  const build = injections.createPrototype || createPrototype;
  const prepare = injections.prepare || (async (config) =>
    addCallContext(config, personalizeBrief(await loadBrief(config), agentNameFor(config.voiceProvider, config.voice))));
  const calls = new Map(); // CRM AI Call name -> call
  let draining = false;
  let startDrain;
  const drainStarted = new Promise((resolve) => { startDrain = resolve; });

  const app = Fastify({ logger: false, bodyLimit: 256 * 1024 });
  // Webhook signatures cover the exact bytes, so bodies stay raw until checked.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("*", { parseAs: "string" }, (_, body, done) => done(null, body));

  const authorized = (request) => sameSecret(String(request.headers.authorization || "").replace(/^Bearer /, ""), env.VOICE_SERVICE_SECRET);
  const byRun = (runId) => [...calls.values()].find((call) => call.config.runId === runId);
  async function forward(call, request, reply, url) {
    const response = await call.prototype.app.inject({
      method: request.method,
      url,
      headers: Object.fromEntries(FORWARDED_HEADERS.filter((h) => request.headers[h]).map((h) => [h, request.headers[h]])),
      payload: request.method === "POST" ? request.body || "" : undefined,
    });
    if (response.headers["content-type"]) reply.type(response.headers["content-type"]);
    return reply.code(response.statusCode).send(response.rawPayload);
  }

  async function run(call) {
    const { name, config } = call;
    let last = "";
    let stopped = false;
    async function watch() {
      while (!stopped) {
        const receipt = call.prototype.receipt();
        const patch = {
          status: FINISHED[receipt.status] ? "Wrapping Up" : DIALLING[receipt.status] || "Queued",
          call_sid: receipt.callSid,
          transcript: call.prototype.transcript.render(),
        };
        const key = JSON.stringify(patch);
        if (key !== last && (await report(name, patch))) last = key;
        await wait(pollMs);
      }
    }
    let watching = Promise.resolve();
    let final;
    try {
      const brief = await prepare(config);
      call.prototype = await build(config, brief);
      if (call.endRequested) throw new Error("Cancelled before dialling.");
      watching = watch();
      await call.prototype.start();
      if (call.endRequested) await call.prototype.endCall();
      const receipt = await call.prototype.finalize((config.maxSeconds + 120) * 1000);
      let crm = receipt.crm;
      // The sync keeps a checkpoint, so repeating it never duplicates CRM records.
      // Six minutes in all, to outlast a CRM deploy. The first wait is long enough for a write
      // that timed out on our side to land, so the retry finds it instead of repeating it.
      // On shutdown there is time for one last try only.
      for (const seconds of [60, 120, 180]) {
        if (crm?.status !== "pending") break;
        let timer;
        await Promise.race([new Promise((resolve) => { timer = setTimeout(resolve, seconds * (injections.syncRetryMs ?? 1000)); }), drainStarted]);
        clearTimeout(timer);
        const lastTry = draining;
        crm = await (injections.resync || resync)(call, receipt).catch(() => crm);
        if (lastTry) break;
      }
      call.synced = Boolean(crm?.call);
      final = {
        status: FINISHED[receipt.status] || "Failed",
        call_sid: receipt.callSid,
        duration: receipt.duration,
        transcript: call.prototype.transcript.render(),
        call_log: crm?.call || null,
        summary: crm?.outcome?.summary || null,
        tasks: crm?.tasks || [],
        error: call.synced ? null : receipt.error || "The call finished, but saving it to the CRM failed.",
      };
    } catch (error) {
      console.error(JSON.stringify({ event: "call.failed", name, reason: String(error?.message || error).slice(0, 300) }));
      final = { status: call.endRequested ? "Canceled" : "Failed", call_sid: call.prototype?.receipt().callSid, error: String(error?.message || error).slice(0, 500) };
    }
    stopped = true;
    await watching;
    await call.prototype?.close().catch(() => {});
    await report(name, final, { attempts: 10 });
    calls.delete(name);
    console.log(JSON.stringify({ event: "call.finished", name, status: final.status, synced: Boolean(call.synced) }));
    // The CRM holds the recording and transcript now; an unsynced call keeps its files.
    if (call.synced) await rm(call.prototype.directory, { recursive: true, force: true }).catch(() => {});
  }

  app.get("/health", async (request) => ({ ok: true, busy: calls.size > 0, ...(authorized(request) ? { active: calls.size, draining } : {}) }));

  app.post("/calls", async (request, reply) => {
    if (!authorized(request)) return reply.code(401).send({ error: "Invalid service secret" });
    let body;
    try { body = JSON.parse(request.body); } catch { return reply.code(400).send({ error: "Invalid JSON" }); }
    if (!body?.name) return reply.code(400).send({ error: "name is required" });
    const existing = calls.get(body.name);
    if (existing) return reply.code(202).send({ run_id: existing.config.runId });
    if (draining) return reply.code(503).send({ error: "The calling service is restarting. Try again in a few minutes." });
    if (calls.size >= maxCalls) return reply.code(429).send({ error: `Amy is already on ${calls.size} calls. Try again when one finishes.` });
    let config;
    try { config = callConfig(body, env); } catch (error) { return reply.code(400).send({ error: error.message }); }
    const same = [...calls.values()].find((c) => c.config.to === config.to || (c.config.crmDocType === config.crmDocType && c.config.crmDocument === config.crmDocument));
    if (same) return reply.code(409).send({ error: "Amy is already on a call with this school." });
    const call = { name: body.name, config, prototype: null, endRequested: false };
    calls.set(call.name, call);
    call.done = run(call);
    return reply.code(202).send({ run_id: config.runId });
  });

  app.get("/calls/:name", async (request, reply) => {
    if (!authorized(request)) return reply.code(401).send({ error: "Invalid service secret" });
    const call = calls.get(request.params.name);
    return call ? { run_id: call.config.runId } : reply.code(404).send({ error: "Unknown call" });
  });

  app.post("/calls/:name/end", async (request, reply) => {
    if (!authorized(request)) return reply.code(401).send({ error: "Invalid service secret" });
    const call = calls.get(request.params.name);
    if (!call) return reply.code(404).send({ error: "This call is no longer running" });
    call.endRequested = true;
    await call.prototype?.endCall();
    return reply.code(202).send({ ok: true });
  });

  app.post("/openai-webhook", async (request, reply) => {
    const raw = typeof request.body === "string" ? request.body : "";
    if (!verifyOpenAIWebhook(env.OPENAI_WEBHOOK_SECRET, request.headers, raw)) return reply.code(401).send();
    let event;
    try { event = JSON.parse(raw); } catch { return reply.code(400).send(); }
    const call = byRun(runIdFromIncoming(event));
    if (!call?.prototype) return { ignored: true };
    return forward(call, request, reply, "/openai-webhook");
  });

  // Twilio's callbacks for one call; that call checks the signature itself.
  app.route({
    method: ["GET", "POST"],
    url: "/c/:runId/*",
    handler: async (request, reply) => {
      const call = byRun(request.params.runId);
      if (!call?.prototype) return reply.code(404).send();
      return forward(call, request, reply, request.raw.url.slice(`/c/${request.params.runId}`.length));
    },
  });

  return {
    app,
    calls,
    /** Deploys send SIGTERM: take no new calls and let the live ones finish. */
    async drain() {
      draining = true;
      startDrain();
      // Fly kills the machine after five minutes; end long calls early enough to save them.
      const deadline = setTimeout(() => {
        for (const call of calls.values()) {
          call.endRequested = true;
          call.prototype?.endCall().catch(() => {});
        }
      }, injections.drainMs ?? 200000);
      await Promise.allSettled([...calls.values()].map((call) => call.done));
      clearTimeout(deadline);
      await app.close();
    },
  };
}

async function resync(call, receipt) {
  const { syncProductionCall } = await import("./crm.mjs");
  const directory = call.prototype.directory;
  const analysis = await readFile(path.join(directory, "analysis.json"), "utf8").then(JSON.parse).catch(() => null);
  const recordingPath = receipt.recordingSaved ? path.join(directory, "recording.wav") : null;
  return syncProductionCall(call.config, { receipt, transcript: call.prototype.transcript, recordingPath, analysis, directory });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const server = await createServer();
  const port = Number(process.env.PORT || 8080);
  await server.app.listen({ port, host: "0.0.0.0" });
  console.log(JSON.stringify({ event: "listening", port }));
  process.once("SIGTERM", async () => {
    await server.drain();
    process.exit(0);
  });
}
