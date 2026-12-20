import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createGeminiSocketClass, GEMINI_LIVE_URL } from "../gemini-live.mjs";
import { PcmResampler, decodeMulaw, encodeMulaw } from "../audio-codec.mjs";

class FakeSocket extends EventEmitter {
  static last;
  constructor(url, options) {
    super();
    this.url = url;
    this.options = options;
    this.readyState = 0;
    this.sent = [];
    FakeSocket.last = this;
  }
  open() {
    this.readyState = 1;
    this.emit("open");
  }
  send(bytes) {
    this.sent.push(JSON.parse(bytes));
  }
  close(code = 1000) {
    this.readyState = 3;
    this.emit("close", code);
  }
  terminate() {
    this.close(1006);
  }
  receive(message) {
    this.emit("message", Buffer.from(JSON.stringify(message)));
  }
}
function fixture(local = true) {
  const Socket = createGeminiSocketClass(
    {
      local,
      model: "gemini-3.8-live",
      geminiKey: "test-only-key",
      geminiVoice: "Aoede",
    },
    { voice: "Voice brief", backend: "Product brief" },
    { WebSocketClass: FakeSocket },
  );
  const client = new Socket("ignored");
  const events = [];
  const errors = [];
  client.on("message", (bytes) => events.push(JSON.parse(bytes)));
  client.on("error", (error) => errors.push(error.message));
  FakeSocket.last.open();
  return {
    client,
    events,
    errors,
    provider: FakeSocket.last,
    send: (event) => client.send(JSON.stringify(event)),
  };
}
function pcm(samples) {
  const bytes = Buffer.alloc(samples.length * 2);
  samples.forEach((sample, index) => bytes.writeInt16LE(sample, index * 2));
  return bytes;
}
test("Gemini setup uses header-only authentication and both audio transcripts", () => {
  const f = fixture();
  assert.equal(f.provider.url, GEMINI_LIVE_URL);
  assert.equal(f.provider.options.headers["x-goog-api-key"], "test-only-key");
  assert.equal(f.provider.url.includes("test-only-key"), false);
  f.send({ type: "session.start" });
  const setup = f.provider.sent[0].setup;
  assert.equal(setup.model, "models/gemini-3.8-live");
  assert.equal(
    setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig
      .voiceName,
    "Aoede",
  );
  assert.deepEqual(setup.inputAudioTranscription, {});
  assert.deepEqual(setup.outputAudioTranscription, {});
  assert.match(setup.systemInstruction.parts[0].text, /Product brief/);
  assert.equal(setup.generationConfig.thinkingConfig, undefined);
  f.provider.receive({ setupComplete: {} });
  assert.equal(f.events[0].type, "session.started");
});
test("PCM24 local audio is resampled to PCM16 and Gemini output stays PCM24", () => {
  const f = fixture();
  f.send({
    type: "session.input_audio.append",
    audio: pcm(Array(240).fill(1000)).toString("base64"),
  });
  const audio = f.provider.sent[0].realtimeInput.audio;
  assert.equal(audio.mimeType, "audio/pcm;rate=16000");
  assert.equal(Buffer.from(audio.data, "base64").length, 320);
  const data = pcm([50, 60, 70]).toString("base64");
  f.provider.receive({
    serverContent: {
      modelTurn: {
        parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data } }],
      },
      inputTranscription: { text: "Hello" },
      outputTranscription: { text: "Hi" },
    },
  });
  assert.equal(
    f.events.find((event) => event.type === "session.output_audio.delta").delta,
    data,
  );
  assert.deepEqual(
    f.events
      .filter((event) => event.type.includes("transcript"))
      .map((event) => event.delta),
    ["Hello", "Hi"],
  );
});
test("telephone mu-law is converted in both directions at the correct rates", () => {
  const f = fixture(false);
  f.send({
    type: "session.input_audio.append",
    audio: Buffer.alloc(160, 255).toString("base64"),
  });
  assert.equal(
    Buffer.from(f.provider.sent[0].realtimeInput.audio.data, "base64").length,
    640,
  );
  f.provider.receive({
    serverContent: {
      modelTurn: {
        parts: [
          {
            inlineData: {
              mimeType: "audio/pcm;rate=24000",
              data: pcm(Array(480).fill(0)).toString("base64"),
            },
          },
        ],
      },
    },
  });
  assert.deepEqual(
    Buffer.from(f.events[0].delta, "base64"),
    Buffer.alloc(160, 255),
  );
});
test("tool responses bind to the actual function id and cancelled replies are ignored", () => {
  const f = fixture();
  f.provider.receive({
    toolCall: {
      functionCalls: [
        {
          id: "a",
          name: "get_product_guidance",
          args: { question: "Pricing?" },
        },
      ],
    },
  });
  assert.equal(f.events[0].delegation.id, "a");
  f.send({
    type: "session.commentary.append",
    delegation_id: "a",
    content: "No price supplied",
  });
  assert.deepEqual(f.provider.sent[0].toolResponse.functionResponses[0], {
    id: "a",
    name: "get_product_guidance",
    response: { result: "No price supplied" },
  });
  f.provider.receive({
    toolCall: { functionCalls: [{ id: "b", name: "get_product_guidance" }] },
  });
  f.provider.receive({ toolCallCancellation: { ids: ["b"] } });
  f.send({
    type: "session.commentary.append",
    delegation_id: "b",
    content: "Late",
  });
  assert.equal(f.provider.sent.length, 1);
});
test("interruptions and transport finalization do not claim provider billing acknowledgement", () => {
  const f = fixture();
  f.provider.receive({
    usageMetadata: {
      totalTokenCount: 82,
      promptTokenCount: 20,
      secret: "not retained",
      responseTokensDetails: [{ modality: "AUDIO", tokenCount: 50 }],
    },
    serverContent: { interrupted: true },
  });
  f.send({ type: "session.close" });
  assert.equal(f.events[0].type, "session.audio.interrupted");
  const closed = f.events[1];
  assert.equal(closed.finalization_source, "transport");
  assert.equal(closed.provider_finalized, false);
  assert.equal(closed.usage.totalTokenCount, 82);
  assert.equal(closed.usage.secret, undefined);
  assert.deepEqual(f.errors, []);
});
test("closing while connecting never opens an orphan session", () => {
  const Socket = createGeminiSocketClass(
    { local: true },
    {},
    { WebSocketClass: FakeSocket },
  );
  const client = new Socket("ignored");
  let opens = 0;
  client.on("open", () => opens++);
  client.on("error", () => assert.fail("Intentional close is not an error"));
  client.close();
  FakeSocket.last.open();
  assert.equal(opens, 0);
  assert.equal(FakeSocket.last.readyState, 3);
});
test("resampling output is identical across arbitrary byte boundaries", () => {
  const samples = pcm(
    Array.from({ length: 240 }, (_, i) => Math.round(10000 * Math.sin(i / 10))),
  );
  for (const [inputRate, outputRate] of [
    [24000, 16000],
    [24000, 8000],
    [8000, 16000],
  ]) {
    const full = new PcmResampler(inputRate, outputRate).push(samples);
    const stream = new PcmResampler(inputRate, outputRate);
    const chunks = [];
    for (let i = 0; i < samples.length; i += 7)
      chunks.push(stream.push(samples.subarray(i, i + 7)));
    assert.deepEqual(Buffer.concat(chunks), full);
  }
});
test("mu-law representative samples round trip within quantization precision", () => {
  const input = pcm([-30000, -1000, 0, 1000, 30000]);
  const output = decodeMulaw(encodeMulaw(input));
  for (let i = 0; i < 5; i++)
    assert.ok(
      Math.abs(output.readInt16LE(i * 2) - input.readInt16LE(i * 2)) < 600,
    );
});
