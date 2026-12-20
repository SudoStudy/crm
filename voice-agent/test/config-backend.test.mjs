import test from "node:test";
import assert from "node:assert/strict";
import {
  loadConfig,
  loadBrief,
  buildCallOptions,
  buildSession,
} from "../config.mjs";
import { createBackend, Transcript } from "../backend.mjs";

test("preview requires no credentials and Markdown loads concrete SudoStudy context", async () => {
  const config = loadConfig(
    ["--to", "+15551234567", "--preview", "--school", "Test Academy"],
    {},
  );
  const brief = await loadBrief(config);
  assert.match(brief.voice, /Test Academy/);
  assert.match(brief.backend, /Cambridge, Edexcel, AQA and OCR/);
  assert.match(brief.opening, /{{agent_name}} from SudoStudy/);
  assert.doesNotMatch(brief.opening, /recording|recorded|AI assistant/);
  assert.deepEqual(buildSession(config, brief).session.delegation, { type: "client" });
  const responses = buildSession({ ...config, delegation: "responses" }, brief).session.delegation;
  assert.equal(responses.type, "responses");
  assert.equal(responses.responses.tools[0].name, "press_keys");
  assert.deepEqual(buildSession(config, brief).session.audio.format, {
    type: "audio/pcmu",
    rate: 8000,
  });
});
test("dial config fails on missing environment and malformed destination", () => {
  assert.throws(
    () => loadConfig(["--to", "+15551234567"], {}),
    /Missing environment variables/,
  );
  assert.throws(
    () => loadConfig(["--to", "911", "--preview"], {}),
    /international number/,
  );
  assert.throws(
    () =>
      loadConfig(
        ["--to", "+15551234567", "--recover", "CA" + "a".repeat(32)],
        {},
      ),
    /either/,
  );
});
test("recording and callbacks are configured on one outbound call", () => {
  const params = buildCallOptions({
    to: "+15551234567",
    from: "+15557654321",
    publicUrl: "https://voice.example",
    maxSeconds: 360,
  });
  assert.equal(params.record, true);
  assert.equal(params.recordingChannels, "dual");
  assert.deepEqual(params.recordingStatusCallbackEvent, [
    "completed",
    "absent",
  ]);
  assert.equal(params.timeLimit, 360);
  assert.match(params.twiml, /wss:\/\/voice.example\/media/);
  assert.match(params.twiml, /<Hangup/);
});
test("caption fragments preserve exact spaces and speaker timestamps", () => {
  const transcript = new Transcript();
  transcript.append({ type: "session.started", secret: "not-saved" });
  transcript.append({
    type: "session.input_transcript.delta",
    delta: "My email is ",
    start_ms: 100,
    end_ms: 400,
  });
  transcript.append({
    type: "session.input_transcript.delta",
    delta: "alex@example.test.",
    start_ms: 400,
    end_ms: 800,
  });
  transcript.append({
    type: "session.output_transcript.delta",
    delta: "Thank you.",
    start_ms: 800,
    end_ms: 900,
  });
  assert.equal(
    transcript.render(),
    "recipient: My email is alex@example.test.\nassistant: Thank you.",
  );
  assert.equal(transcript.rows.length, 3);
  assert.equal(transcript.rows[0].start_ms, 100);
  assert.ok(!JSON.stringify(transcript.rows).includes("not-saved"));
});
test("Gemini receives Markdown plus conversation and uses header credentials only", async () => {
  let request;
  const answer = createBackend(
    {
      backend: "gemini",
      backendModel: "gemini-3.8-flash",
      geminiKey: "mock-secret",
    },
    { backend: "Teachers review all results." },
    async (url, options) => {
      request = { url, options, body: JSON.parse(options.body) };
      return {
        ok: true,
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [
                  { text: "private reasoning", thought: true },
                  { text: "Teachers can review the feedback." },
                ],
              },
            },
          ],
        }),
      };
    },
  );
  assert.equal(
    await answer({ transcript: "recipient: Are grades final?" }),
    "Teachers can review the feedback.",
  );
  assert.ok(!request.url.includes("mock-secret"));
  assert.equal(request.options.headers["x-goog-api-key"], "mock-secret");
  assert.match(request.body.systemInstruction.parts[0].text, /Teachers review/);
  assert.match(request.body.contents[0].parts[0].text, /Are grades final/);
});
test("backend errors never echo provider error bodies or credentials", async () => {
  const answer = createBackend(
    {
      backend: "gemini",
      backendModel: "gemini-3.8-flash",
      geminiKey: "mock-secret",
    },
    { backend: "Context" },
    async () => ({ ok: false, status: 401, text: async () => "mock-secret" }),
  );
  await assert.rejects(
    answer({ transcript: "hello" }),
    /^Error: Backend request failed \(HTTP 401\)$/,
  );
});
test("OpenAI backend is available without a Gemini key and disables stored Responses", async () => {
  const answer = createBackend(
    { backend: "openai", backendModel: "gpt-6-luna", openaiKey: "mock-secret" },
    { backend: "Context" },
    async (url, options) => {
      assert.equal(url, "https://api.openai.com/v1/responses");
      assert.equal(JSON.parse(options.body).store, false);
      return {
        ok: true,
        json: async () => ({
          output: [
            {
              type: "message",
              content: [{ type: "output_text", text: "Verified answer." }],
            },
          ],
        }),
      };
    },
  );
  assert.equal(await answer({ transcript: "question" }), "Verified answer.");
});

test('three voice engines share test default and production recovery cannot fabricate CRM outcomes', () => {
  for (const provider of ['openai', 'gemini', 'elevenlabs']) {
    const config = loadConfig(['--local', '--voice-engine', provider], { OPENAI_API_KEY: 'test', GEMINI_API_KEY: 'test', ELEVENLABS_API_KEY: 'test', ELEVENLABS_AGENT_ID: 'agent_test' });
    assert.equal(config.voiceProvider, provider);
    assert.equal(config.mode, 'test');
    assert.equal(config.local, true);
  }
  assert.equal(loadConfig(['--local'], { OPENAI_API_KEY:'test', GEMINI_API_KEY:'test' }).voiceProvider, 'openai');
  assert.throws(() => loadConfig(['--local', '--mode', 'production'], {}), /Local mode/);
  assert.throws(() => loadConfig(['--recover', 'CA' + 'a'.repeat(32), '--mode', 'production'], {}), /original production directory/);
});

test('transcript corrections replace only the latest matching assistant utterance', () => {
  const transcript = new Transcript();
  transcript.append({type:'session.output_transcript.delta', delta:'A full answer'});
  transcript.append({type:'session.input_transcript.delta', delta:'A full answer'});
  transcript.append({type:'session.output_transcript.correction', original:'A full answer', corrected:'A full...'});
  assert.deepEqual(transcript.rows.map(row => row.text), ['A full...', 'A full answer']);
  assert.equal(transcript.append({type:'session.output_transcript.correction', original:'not present', corrected:'new'}), null);
});


test('local role-play uses a natural opening and the shared brief bans repeated permission loops', async () => {
  const config = loadConfig(['--local'], {OPENAI_API_KEY:'test',GEMINI_API_KEY:'test'});
  const brief = await loadBrief(config);
  assert.doesNotMatch(brief.opening, /AI assistant|recording|recorded|thirty seconds/i);
  assert.match(brief.voice, /never restart the opening after an interruption/);
  assert.match(brief.voice, /ask "Still there\?" once/);
  assert.match(brief.backend, /fewer than 45 words/);
});


test('phone test opening is restricted to an explicitly approved destination', async () => {
  const args=['--to','+15551234567','--backend','openai'];
  const env={TWILIO_ACCOUNT_SID:'AC'+'a'.repeat(32),TWILIO_AUTH_TOKEN:'mock',TWILIO_FROM_NUMBER:'+15557654321',OPENAI_API_KEY:'mock',PUBLIC_URL:'https://voice.example.test',VOICE_TEST_NUMBERS:''};
  assert.throws(()=>loadConfig(args,env),/Test phone calls require/);
  assert.throws(()=>loadConfig(args,{...env,VOICE_TEST_NUMBERS:'+15550000000'}),/Test phone calls require/);
  const config=loadConfig(args,{...env,VOICE_TEST_NUMBERS:'+15550000000, +15551234567'});
  assert.match((await loadBrief(config)).opening,/{{agent_name}} from SudoStudy/);
  assert.doesNotMatch((await loadBrief(config)).opening,/recording|automated caller/);
  assert.equal(loadConfig([...args,'--preview'],env).preview,true);
});

test("agent name follows voice gender", async () => {
  const { agentNameFor, personalizeBrief } = await import("../config.mjs");
  assert.equal(agentNameFor("openai", "marin", {}), "Amy");
  assert.equal(agentNameFor("openai", "cedar", {}), "Alex");
  assert.equal(agentNameFor("gemini", "Aoede", {}), "Amy");
  assert.equal(agentNameFor("gemini", "Puck", {}), "Alex");
  assert.equal(agentNameFor("elevenlabs", "configured", {}), "Alex");
  assert.equal(agentNameFor("elevenlabs", "configured", { ELEVENLABS_VOICE_GENDER: "female" }), "Amy");
  assert.equal(agentNameFor("openai", "marin", { AGENT_NAME: "Sam" }), "Sam");
  const brief = personalizeBrief({ full: "", voice: "You are {{agent_name}}", backend: "", opening: "Hi, this is {{agent_name}} from SudoStudy." }, "Alex");
  assert.equal(brief.opening, "Hi, this is Alex from SudoStudy.");
  assert.equal(brief.voice, "You are Alex");
});

test("local CRM test sync only targets an approved test record", () => {
  const env = { OPENAI_API_KEY: "x", GEMINI_API_KEY: "x", CRM_URL: "https://crm.example.test", CRM_API_KEY: "k", CRM_API_SECRET: "s", CRM_OWNER: "owner@example.test" };
  assert.throws(() => loadConfig(["--local", "--crm-document", "CRM-LEAD-1"], { ...env, VOICE_CRM_TEST_DOCUMENTS: "" }), /CRM test sync requires/);
  assert.throws(() => loadConfig(["--local", "--crm-document", "CRM-LEAD-1"], { ...env, VOICE_CRM_TEST_DOCUMENTS: "CRM-LEAD-2" }), /CRM test sync requires/);
  const config = loadConfig(["--local", "--crm-document", "CRM-LEAD-1"], { ...env, VOICE_CRM_TEST_DOCUMENTS: "CRM-LEAD-1" });
  assert.equal(config.crmSync, true);
  assert.equal(config.crmDocument, "CRM-LEAD-1");
  assert.equal(loadConfig(["--local"], env).crmSync, undefined);
});

test("production opening never volunteers an AI or recording notice", async () => {
  const config = loadConfig(["--to", "+85228720266", "--preview", "--mode", "production"], {});
  const brief = await loadBrief(config);
  assert.doesNotMatch(brief.opening, /automated|recording|recorded|\bAI\b/i);
  assert.match(brief.opening, /{{agent_name}} from SudoStudy/);
});
