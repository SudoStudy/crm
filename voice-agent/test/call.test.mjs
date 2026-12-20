import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import twilio from "twilio";
import WebSocket from "ws";
import { EventEmitter, once } from "node:events";
import { createPrototype, closeAndReview } from "../call.mjs";

const sid = "CA" + "1".repeat(32);
const account = "AC" + "2".repeat(32);
const rec = "RE" + "3".repeat(32);
const brief = {
  voice: "Test agent",
  backend: "Test",
  opening: "Hello",
  full: "Test",
};
async function fixture(t, overrides = {}) {
  const outputDir = await mkdtemp(path.join(tmpdir(), "voice-test-"));
  const config = {
    outputDir,
    runId: "run",
    recoverCallSid: sid,
    twilioSid: account,
    twilioToken: "unit-test-token",
    publicUrl: "https://voice.example.test",
    backend: "openai",
    model: "gpt-live-1",
    port: 0,
    host: "127.0.0.1",
    maxSeconds: 30,
    greetingQuietMs: 20,
    ...overrides,
  };
  let downloads = 0;
  const calls = () => ({
    fetch: async () => ({
      sid,
      accountSid: account,
      status: overrides.testStatus ?? "completed",
    }),
    update: overrides.testUpdate ?? (async () => ({})),
  });
  calls.create = async () => ({ sid, accountSid: account, status: "queued" });
  const recordings = () => ({
    fetch: async () => ({
      sid: rec,
      accountSid: account,
      callSid: sid,
      status: "completed",
    }),
  });
  recordings.list = async () => [
    { sid: rec, accountSid: account, callSid: sid, status: "completed" },
  ];
  const wav = Buffer.alloc(44);
  wav.write("RIFF");
  wav.write("WAVE", 8);
  const server = await createPrototype(config, brief, {
    client: { calls, recordings },
    backend: overrides.testBackend ?? (async () => "test"),
    WebSocketClass: overrides.testSocket,
    fetchImpl: async (url, options) => {
      downloads++;
      assert.equal(
        url,
        `https://api.twilio.com/2010-04-01/Accounts/${account}/Recordings/${rec}.wav`,
      );
      assert.equal(options.redirect, "error");
      return { ok: true, arrayBuffer: async () => wav };
    },
  });
  t.after(async () => {
    await server.close();
    await rm(outputDir, { recursive: true, force: true });
  });
  return { server, config, calls, recordings, downloads: () => downloads };
}
function signed(config, route, payload) {
  return {
    method: "POST",
    url: route,
    payload: new URLSearchParams(payload).toString(),
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-twilio-signature": twilio.getExpectedTwilioSignature(
        config.twilioToken,
        config.publicUrl + route,
        payload,
      ),
    },
  };
}
test("rejects unsigned callbacks and callbacks for another call", async (t) => {
  const { server, config } = await fixture(t);
  assert.equal(
    (await server.app.inject({ method: "POST", url: "/status", payload: {} }))
      .statusCode,
    403,
  );
  assert.equal(
    (
      await server.app.inject(
        signed(config, "/status", {
          CallSid: "CA" + "4".repeat(32),
          CallStatus: "completed",
        }),
      )
    ).statusCode,
    409,
  );
  assert.equal(
    (
      await server.app.inject(
        signed(config, "/status", { CallSid: sid, CallStatus: "completed" }),
      )
    ).statusCode,
    204,
  );
});
test("recovery downloads validated recording using account URL and saves private artifacts", async (t) => {
  const { server, downloads } = await fixture(t);
  await server.start();
  const result = await server.finalize(100);
  assert.equal(result.recordingSaved, true);
  assert.equal(downloads(), 1);
  assert.equal(
    (await readFile(path.join(server.directory, "recording.wav"))).length,
    44,
  );
  const receipt = await readFile(
    path.join(server.directory, "call.json"),
    "utf8",
  );
  assert.ok(!receipt.includes("unit-test-token"));
  assert.equal(JSON.parse(receipt).callSid, sid);
});
test("does not redial a create request whose outcome is unknown", async (t) => {
  const { server, calls } = await fixture(t, { recoverCallSid: null });
  let attempts = 0;
  calls.create = async () => {
    attempts++;
    throw new Error("network failure with private details");
  };
  await assert.rejects(server.start(), /outcome is unknown/);
  assert.equal(attempts, 1);
  const receipt = JSON.parse(
    await readFile(path.join(server.directory, "call.json"), "utf8"),
  );
  assert.equal(receipt.phase, "unknown");
  assert.ok(!receipt.error.includes("private details"));
});
test("busy calls finish without requesting a recording", async (t) => {
  const { server, calls, downloads } = await fixture(t, { testStatus: "busy" });
  calls.create = async () => assert.fail("Recovery must not dial");
  await server.start();
  const result = await server.finalize(100);
  assert.equal(result.status, "busy");
  assert.equal(result.recordingSaved, false);
  assert.equal(downloads(), 0);
});

test("websocket handshake requires a valid Twilio signature", async (t) => {
  const { server } = await fixture(t);
  const response = await server.app.inject({
    method: "GET",
    url: "/media",
    headers: {
      connection: "Upgrade",
      upgrade: "websocket",
      "sec-websocket-version": "13",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
    },
  });
  assert.equal(response.statusCode, 403);
});
test("signed recording callback cannot redirect recording download", async (t) => {
  const { server, config, downloads } = await fixture(t);
  await server.start();
  const response = await server.app.inject(
    signed(config, "/recording", {
      CallSid: sid,
      RecordingSid: rec,
      RecordingStatus: "completed",
      RecordingUrl: "https://attacker.example/file",
    }),
  );
  assert.equal(response.statusCode, 204);
  await server.finalize(100);
  assert.equal(downloads(), 1);
});

test("bridges both audio directions after session startup and supplies backend commentary", async (t) => {
  let live;
  class MockLive extends EventEmitter {
    readyState = 1;
    sent = [];
    constructor(url, options) {
      super();
      live = this;
      assert.equal(url, "wss://api.openai.com/v1/live/sessions");
      assert.equal(options.headers.Authorization, "Bearer undefined");
      setImmediate(() => this.emit("open"));
    }
    send(value) {
      this.sent.push(JSON.parse(value));
    }
    close() {
      this.readyState = 3;
      this.emit("close");
    }
    event(value) {
      this.emit("message", Buffer.from(JSON.stringify(value)));
    }
  }
  let delegated;
  const { server, config } = await fixture(t, {
    testSocket: MockLive,
    testBackend: async (input) => {
      delegated = input;
      return "We support structured exam practice.";
    },
  });
  await server.app.listen({ host: "127.0.0.1", port: 0 });
  const port = server.app.server.address().port;
  const peer = new WebSocket(`ws://127.0.0.1:${port}/media`, {
    headers: {
      "x-twilio-signature": twilio.getExpectedTwilioSignature(
        config.twilioToken,
        config.publicUrl + "/media",
        {},
      ),
    },
  });
  t.after(() => peer.terminate());
  const received = [];
  peer.on("message", (data) => received.push(JSON.parse(data.toString())));
  await once(peer, "open");
  peer.send(
    JSON.stringify({
      event: "start",
      start: {
        streamSid: "MZtest",
        accountSid: account,
        callSid: sid,
        mediaFormat: {
          encoding: "audio/x-mulaw",
          sampleRate: 8000,
          channels: 1,
        },
      },
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(live.sent[0].type, "session.start");
  const audio = Buffer.alloc(160, 0xff).toString("base64");
  peer.send(JSON.stringify({ event: "media", media: { payload: audio } }));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(
    live.sent.filter((e) => e.type === "session.input_audio.append").length,
    0,
  );
  live.event({ type: "session.started" });
  assert.equal(live.sent.some((e) => e.type === "session.instructions.append"), false);
  live.event({ type: "session.input_transcript.delta", delta: "Good morning, school" });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.match(
    live.sent.find((e) => e.type === "session.instructions.append").content,
    /Hello/,
  );
  assert.equal(
    live.sent.find((e) => e.type === "session.input_audio.append").audio,
    audio,
  );
  live.event({
    type: "session.input_transcript.delta",
    delta: "What does it do?",
    start_ms: 0,
    end_ms: 500,
  });
  const half = Buffer.alloc(80, 0xff).toString("base64");
  live.event({ type: "session.output_audio.delta", delta: half });
  live.event({ type: "session.output_audio.delta", delta: half });
  live.event({
    type: "session.delegation.created",
    delegation: { id: "delegation-test", target: "client" },
  });
  await new Promise((resolve) => setTimeout(resolve, 125));
  assert.equal(received.filter((e) => e.event === "media").length, 1);
  assert.equal(received.find((e) => e.event === "media").media.payload, audio);
  assert.equal(delegated.delegationId, "delegation-test");
  assert.match(delegated.transcript.render(), /What does it do/);
  assert.equal(
    live.sent.find((e) => e.type === "session.commentary.append").content,
    "We support structured exam practice.",
  );
  peer.send(JSON.stringify({ event: "stop" }));
  await new Promise((resolve) => setTimeout(resolve, 10));
  live.event({ type: "session.closed", usage: { output_tokens: 10 } });
});

test("out-of-order status callbacks cannot reopen a completed call", async (t) => {
  const { server, config } = await fixture(t);
  for (const [status, sequence] of [
    ["ringing", "2"],
    ["initiated", "1"],
    ["completed", "3"],
    ["ringing", "4"],
  ]) {
    const response = await server.app.inject(
      signed(config, "/status", {
        CallSid: sid,
        CallStatus: status,
        SequenceNumber: sequence,
      }),
    );
    assert.equal(response.statusCode, 204);
    if (sequence === "1") assert.equal(server.receipt().status, "ringing");
  }
  assert.equal(server.receipt().status, "completed");
});

async function connectMedia(t, server, config) {
  await server.app.listen({ host: "127.0.0.1", port: 0 });
  const port = server.app.server.address().port;
  const peer = new WebSocket(`ws://127.0.0.1:${port}/media`, {
    headers: {
      "x-twilio-signature": twilio.getExpectedTwilioSignature(
        config.twilioToken,
        config.publicUrl + "/media",
        {},
      ),
    },
  });
  t.after(() => peer.terminate());
  await once(peer, "open");
  peer.send(
    JSON.stringify({
      event: "start",
      start: {
        streamSid: "MZtest",
        accountSid: account,
        callSid: sid,
        mediaFormat: {
          encoding: "audio/x-mulaw",
          sampleRate: 8000,
          channels: 1,
        },
      },
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  return peer;
}

test("disconnect while Live connects prevents a late open from starting a session", async (t) => {
  let live;
  class ConnectingLive extends EventEmitter {
    readyState = 0;
    sent = [];
    constructor() {
      super();
      live = this;
    }
    send(data) {
      this.sent.push(JSON.parse(data));
    }
    terminate() {
      this.readyState = 3;
      this.emit("close");
    }
    close() {
      this.readyState = 3;
      this.emit("close");
    }
  }
  const { server, config } = await fixture(t, { testSocket: ConnectingLive });
  const peer = await connectMedia(t, server, config);
  const disconnected = once(peer, "close");
  peer.send(JSON.stringify({ event: "stop" }));
  await disconnected;
  live.readyState = 1;
  live.emit("open");
  assert.equal(live.sent.length, 0);
  assert.equal(live.readyState, 3);
});

test("unsolicited Live session closure disconnects media and terminates the call", async (t) => {
  let live;
  let terminated = 0;
  class ClosingLive extends EventEmitter {
    readyState = 1;
    constructor() {
      super();
      live = this;
      setImmediate(() => this.emit("open"));
    }
    send() {}
    close() {
      this.readyState = 3;
      this.emit("close");
    }
  }
  const { server, config } = await fixture(t, {
    testSocket: ClosingLive,
    testStatus: "in-progress",
    testUpdate: async (options) => {
      assert.equal(options.status, "completed");
      terminated++;
      return {};
    },
  });
  const peer = await connectMedia(t, server, config);
  const disconnected = once(peer, "close");
  live.emit(
    "message",
    Buffer.from(
      JSON.stringify({ type: "session.closed", usage: { output_tokens: 3 } }),
    ),
  );
  await disconnected;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(terminated >= 1);
  assert.equal(server.receipt().voiceFinalized, true);
  assert.equal(server.receipt().error, null);
});

test('production suppression preflight stops before any outbound call is created', async t => {
  const outputDir = await mkdtemp(path.join(tmpdir(), 'voice-preflight-'));
  let dials = 0;
  const calls = () => ({});
  calls.create = async () => { dials++; throw new Error('should not dial'); };
  const server = await createPrototype({mode:'production', outputDir, runId:'blocked', to:'+15551234567', twilioSid:account, twilioToken:'test', port:0, host:'127.0.0.1', maxSeconds:30}, brief, {
    client:{calls}, backend:async () => '',
    assertProductionTargetAllowed:async () => { throw new Error('Suppressed'); },
  });
  t.after(async () => { await server.close(); await rm(outputDir, {recursive:true, force:true}); });
  await assert.rejects(server.start(), /Suppressed/);
  assert.equal(dials, 0);
});

test('Twilio WSS handshake validates canonical trailing slash signatures without trusting proxy headers', async t => {
  for (const scheme of ['wss:', 'https:']) {
    const {server,config}=await fixture(t);
    await server.app.listen({port:0,host:'127.0.0.1'});
    const port=server.app.server.address().port;
    const signedUrl=config.publicUrl.replace('https:',scheme)+'/media/';
    const socket=new WebSocket(`ws://127.0.0.1:${port}/media`, {headers:{'x-twilio-signature':twilio.getExpectedTwilioSignature(config.twilioToken,signedUrl,{}),'x-forwarded-host':'attacker.example'}});
    await once(socket,'open');
    const closed=once(socket,'close');socket.close();await closed;
    assert.equal(server.receipt().mediaSignatureFormat,scheme==='wss:'?'wss':'https');
  }
});

test('signed stream errors are bound to the current call and surfaced in the receipt', async t => {
  const {server,config}=await fixture(t);
  assert.equal((await server.app.inject({method:'POST',url:'/stream-status',payload:{CallSid:sid,StreamEvent:'stream-error'}})).statusCode,403);
  assert.equal((await server.app.inject(signed(config,'/stream-status',{CallSid:'CA'+'4'.repeat(32),StreamEvent:'stream-error'}))).statusCode,409);
  assert.equal((await server.app.inject(signed(config,'/stream-status',{CallSid:sid,StreamEvent:'stream-error'}))).statusCode,204);
  assert.equal(server.receipt().streamFailed,true);
  assert.match(server.receipt().error,/voice stream/);
});

test('completed command flushes a private lifecycle log with recording and audio metadata', async t => {
  const {server}=await fixture(t);
  await server.start();await server.finalize(100);await server.close();
  const rows=(await readFile(path.join(server.directory,'events.jsonl'),'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  assert.ok(rows.some(row=>row.event==='run.started'));
  assert.ok(rows.some(row=>row.event==='recording.saved'));
  assert.ok(rows.some(row=>row.event==='audio.totals'));
  assert.equal(rows.at(-1).event,'run.closed');
  assert.deepEqual(rows.map(row=>row.sequence),rows.map((row,i)=>i+1));
  assert.ok(rows.every(row=>!('authorization'in row)&&!('signature'in row)&&!('token'in row)));
});


test('post-call report includes the final teardown event', async t=>{
 const {server}=await fixture(t);
 await server.start();
 await closeAndReview(server, {}, {print:()=>{}});
 const report=JSON.parse(await readFile(path.join(server.directory,'review.json'),'utf8'));
 assert.ok(report.diagnostics.timeline.some(event=>event.type==='run.closed'));
});


test('artifact-producing failures still get a report after failed teardown', async t=>{
 const directory=await mkdtemp(path.join(tmpdir(),'voice-closeout-'));
 t.after(()=>rm(directory,{recursive:true,force:true}));
 let reviewed=false;
 await assert.rejects(closeAndReview({directory,close:async()=>{throw Error('Synthetic teardown failure');}}, {}, {print:()=>{},reviewRunImpl:async folder=>{assert.equal(folder,directory);reviewed=true;}}),/Synthetic teardown failure/);
 assert.equal(reviewed,true);
});
