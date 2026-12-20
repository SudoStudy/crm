import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  createElevenLabsSocketClass,
  parseElevenLabsAudioFormat,
} from "../elevenlabs-live.mjs";
class FakeSocket extends EventEmitter {
  static sockets = [];
  constructor(url) {
    super();
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    FakeSocket.sockets.push(this);
  }
  open() {
    this.readyState = 1;
    this.emit("open");
  }
  send(bytes) {
    this.sent.push(JSON.parse(bytes));
  }
  receive(message) {
    this.emit("message", Buffer.from(JSON.stringify(message)));
  }
  close(code = 1000) {
    this.readyState = 3;
    this.emit("close", code);
  }
  terminate() {
    this.close(1006);
  }
}
const signedUrl =
  "wss://api.elevenlabs.io/v1/convai/conversation?agent_id=agent_example&conversation_signature=test-secret";
const flush = () => new Promise((resolve) => setImmediate(resolve));
async function fixture({ local = true, fetchImpl, overrides = {} } = {}) {
  const requests = [];
  const Socket = createElevenLabsSocketClass(
    {
      local,
      elevenlabsKey: "test-key",
      elevenlabsAgentId: "agent_example",
      contact: "Arslan",
      school: "LGS",
      ...overrides,
    },
    {
      voice: "Voice brief",
      backend: "Product facts",
      opening: "Hello from SudoStudy.",
    },
    {
      WebSocketClass: FakeSocket,
      fetchImpl:
        fetchImpl ||
        (async (...args) => {
          requests.push(args);
          return { ok: true, json: async () => ({ signed_url: signedUrl }) };
        }),
    },
  );
  const client = new Socket("ignored");
  const events = [];
  const errors = [];
  client.on("message", (bytes) => events.push(JSON.parse(bytes)));
  client.on("error", (error) => errors.push(error.message));
  await flush();
  const provider = client.socket;
  provider?.open();
  return {
    client,
    events,
    errors,
    provider,
    requests,
    send: (event) => client.send(JSON.stringify(event)),
  };
}
function metadata(provider, input = "pcm_16000", output = "pcm_16000") {
  provider.receive({
    type: "conversation_initiation_metadata",
    conversation_initiation_metadata_event: {
      conversation_id: "conv_test",
      user_input_audio_format: input,
      agent_output_audio_format: output,
    },
  });
}
test("signed URL authentication stays server-side and initiation overrides the factual context", async () => {
  const f = await fixture({
    overrides: { elevenlabsVoiceId: "existing_voice" },
  });
  assert.equal(f.requests[0][1].headers["xi-api-key"], "test-key");
  assert.equal(f.requests[0][0].includes("test-key"), false);
  assert.equal(f.provider.url, signedUrl);
  f.send({ type: "session.start" });
  const start = f.provider.sent[0];
  assert.equal(start.type, "conversation_initiation_client_data");
  assert.equal(
    start.conversation_config_override.agent.first_message,
    "Hello from SudoStudy.",
  );
  assert.match(
    start.conversation_config_override.agent.prompt.prompt,
    /Product facts/,
  );
  assert.equal(
    start.conversation_config_override.tts.voice_id,
    "existing_voice",
  );
  metadata(f.provider);
  f.send({
    type: "session.instructions.append",
    delegation_id: null,
    content: "Begin again",
  });
  assert.equal(f.provider.sent.length, 1);
  assert.equal(f.events[0].type, "session.started");
  assert.equal(JSON.stringify(f.events).includes("test-secret"), false);
});
test("local PCM24 audio matches negotiated PCM16 and provider PCM16 becomes PCM24", async () => {
  const f = await fixture();
  metadata(f.provider);
  f.send({
    type: "session.input_audio.append",
    audio: Buffer.alloc(480).toString("base64"),
  });
  assert.equal(
    Buffer.from(f.provider.sent[0].user_audio_chunk, "base64").length,
    320,
  );
  f.provider.receive({
    type: "audio",
    audio_event: { audio_base_64: Buffer.alloc(320).toString("base64") },
  });
  assert.equal(Buffer.from(f.events[1].delta, "base64").length, 480);
});
test("phone mu-law negotiation preserves silence and format", async () => {
  const f = await fixture({ local: false });
  metadata(f.provider, "ulaw_8000", "ulaw_8000");
  const silence = Buffer.alloc(160, 255);
  f.send({
    type: "session.input_audio.append",
    audio: silence.toString("base64"),
  });
  assert.deepEqual(
    Buffer.from(f.provider.sent[0].user_audio_chunk, "base64"),
    silence,
  );
  f.provider.receive({
    type: "audio",
    audio_event: { audio_base_64: silence.toString("base64") },
  });
  assert.deepEqual(Buffer.from(f.events[1].delta, "base64"), silence);
});
test("transcripts, ping, interruption and approved client tool use normalized bridge events", async () => {
  const f = await fixture();
  metadata(f.provider);
  f.provider.receive({
    type: "user_transcript",
    user_transcription_event: { user_transcript: "How much?", event_id: 1 },
  });
  f.provider.receive({
    type: "agent_response",
    agent_response_event: { agent_response: "Let me check.", event_id: 2 },
  });
  assert.deepEqual(
    f.events.slice(1).map((event) => event.delta),
    ["How much?", "Let me check."],
  );
  f.provider.receive({ type: "ping", ping_event: { event_id: 3 } });
  assert.deepEqual(f.provider.sent[0], { type: "pong", event_id: 3 });
  f.provider.receive({
    type: "client_tool_call",
    client_tool_call: {
      tool_name: "get_product_guidance",
      tool_call_id: "t1",
      expects_response: true,
    },
  });
  assert.equal(f.events.at(-1).delegation.id, "t1");
  f.send({
    type: "session.commentary.append",
    delegation_id: "t1",
    content: "Ask which exam board.",
  });
  assert.deepEqual(f.provider.sent.at(-1), {
    type: "client_tool_result",
    tool_call_id: "t1",
    result: "Ask which exam board.",
    is_error: false,
  });
  f.provider.receive({
    type: "client_tool_call",
    client_tool_call: { tool_name: "get_product_guidance", tool_call_id: "t2" },
  });
  f.provider.receive({ type: "interruption" });
  const count = f.provider.sent.length;
  f.send({
    type: "session.commentary.append",
    delegation_id: "t2",
    content: "Late",
  });
  assert.equal(f.provider.sent.length, count);
  assert.equal(f.events.at(-1).type, "session.audio.interrupted");
  f.provider.receive({
    type: "client_tool_call",
    client_tool_call: { tool_name: "send_email", tool_call_id: "external" },
  });
  assert.equal(f.provider.sent.at(-1).is_error, true);
});
test("close persists only conversation id, no fabricated usage or signed credential", async () => {
  const f = await fixture();
  metadata(f.provider);
  f.send({ type: "session.close" });
  const closed = f.events.at(-1);
  assert.equal(closed.type, "session.closed");
  assert.equal(closed.conversation_id, "conv_test");
  assert.equal(closed.provider_finalized, false);
  assert.equal(closed.finalization_source, "transport");
  assert.deepEqual(closed.usage, {});
  assert.equal(JSON.stringify(f.events).includes("test-secret"), false);
});
test("close during signed URL retrieval never creates an orphan socket", async () => {
  let resolveFetch;
  const pending = new Promise((resolve) => {
    resolveFetch = resolve;
  });
  const f = await fixture({ fetchImpl: () => pending });
  const socketCount = FakeSocket.sockets.length;
  f.client.close();
  resolveFetch({ ok: true, json: async () => ({ signed_url: signedUrl }) });
  await flush();
  assert.equal(FakeSocket.sockets.length, socketCount);
  assert.equal(f.client.readyState, 3);
  assert.deepEqual(f.errors, []);
  assert.equal(
    f.events.filter((event) => event.type === "session.closed").length,
    1,
  );
});
test("secret-bearing network errors are replaced and signed URLs reject other origins", async () => {
  const f = await fixture({
    fetchImpl: async () => {
      throw new Error("test-key test-secret");
    },
  });
  assert.deepEqual(f.errors, ["ElevenLabs voice connection failed"]);
  const other = await fixture({
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        signed_url: "wss://untrusted.example/steal?key=test-key",
      }),
    }),
  });
  assert.equal(other.provider, null);
  assert.deepEqual(other.errors, ["ElevenLabs voice connection failed"]);
});
test("compressed formats fail explicitly before accepting audio", async () => {
  assert.throws(
    () => parseElevenLabsAudioFormat("mp3_44100_128"),
    /Unsupported/,
  );
  const f = await fixture();
  metadata(f.provider, "pcm_16000", "mp3_44100_128");
  assert.deepEqual(f.errors, ["Unsupported ElevenLabs audio configuration"]);
  assert.equal(
    f.events.some((event) => event.type === "session.started"),
    false,
  );
});

test("interrupted agent transcript corrections preserve what was actually spoken", async () => {
  const f = await fixture();
  f.provider.receive({
    type: "agent_response_correction",
    agent_response_correction_event: {
      original_agent_response: "The entire speech",
      corrected_agent_response: "The entire",
    },
  });
  assert.deepEqual(f.events[0], {
    type: "session.output_transcript.correction",
    original: "The entire speech",
    corrected: "The entire",
  });
});
