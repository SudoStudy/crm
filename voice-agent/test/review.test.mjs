import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, stat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reviewRun } from "../review.mjs";
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "voice-review-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(
    join(directory, "session.json"),
    JSON.stringify({
      mode: "local",
      voiceProvider: "gemini",
      model: "gemini-test",
      finalized: true,
      usage: {
        audio_seconds: 10,
        token: "fake-secret",
        nested: { input_tokens: 20 },
      },
    }),
  );
  await writeFile(
    join(directory, "transcript.json"),
    JSON.stringify([
      { speaker: "assistant", text: "Can I email you?" },
      { speaker: "recipient", text: "Email me please" },
    ]),
  );
  return directory;
}
function tinyWav() {
  const bytes = Buffer.alloc(48);
  bytes.write("RIFF", 0);
  bytes.writeUInt32LE(40, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(2, 24);
  bytes.writeUInt32LE(4, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(4, 40);
  return bytes;
}
test("saved analysis reviews locally without any API credentials or inference request", async (t) => {
  const directory = await fixture(t);
  await writeFile(
    join(directory, "analysis.json"),
    JSON.stringify({
      summary: "Email requested",
      actions: [{ type: "email", evidence: "Email me please" }],
    }),
  );
  await writeFile(join(directory, "recording.wav"), tinyWav());
  const report = await reviewRun(directory, {
    analyzeCallImpl: async () => {
      throw Error("No API allowed");
    },
  });
  assert.equal(report.analysisStatus, "saved");
  assert.equal(report.outcome.actions[0].type, "email");
  assert.equal(report.durationSeconds, 1);
  assert.equal(report.provider, "gemini");
  assert.equal(report.recordings[0].path, join(directory, "recording.wav"));
  assert.equal(report.usage.token, undefined);
  assert.match(
    await readFile(join(directory, "review.md"), "utf8"),
    /This review stays local/,
  );
  assert.equal(
    (await stat(join(directory, "review.json"))).mode & 0o777,
    0o600,
  );
  assert.equal((await stat(join(directory, "review.md"))).mode & 0o777, 0o600);
});
test("missing analysis and no key creates a human review without calling any provider", async (t) => {
  const directory = await fixture(t);
  const report = await reviewRun(directory, {
    analyzeCallImpl: async () => {
      throw Error("No API allowed");
    },
  });
  assert.equal(report.analysisStatus, "unavailable");
  assert.equal(report.outcome.actions[0].type, "human_review");
});
test("missing analysis can be regenerated and saved privately with injected analyzer", async (t) => {
  const directory = await fixture(t);
  let requests = 0;
  const report = await reviewRun(directory, {
    config: { geminiKey: "synthetic-test-key" },
    refresh: true,
    analyzeCallImpl: async (config, { transcript }) => {
      requests++;
      assert.match(transcript.render(), /Email me please/);
      return {
        summary: "Requested email",
        actions: [{ type: "email", evidence: "Email me please" }],
      };
    },
  });
  assert.equal(requests, 1);
  assert.equal(report.analysisStatus, "generated");
  assert.equal(
    JSON.parse(await readFile(join(directory, "analysis.json"), "utf8"))
      .summary,
    "Requested email",
  );
  assert.equal(
    (await stat(join(directory, "analysis.json"))).mode & 0o777,
    0o600,
  );
});
test("inference errors remain distinct from a verified no-follow-up outcome", async (t) => {
  const directory = await fixture(t);
  const report = await reviewRun(directory, {
    config: { geminiKey: "synthetic-test-key" },
    refresh: true,
    analyzeCallImpl: async () => {
      throw Error("Authorization: Bearer never-print-this");
    },
  });
  assert.equal(report.analysisStatus, "failed");
  assert.equal(report.outcome.actions[0].type, "human_review");
  assert.ok(report.errors.some((e) => /inference failed/i.test(e)));
  assert.doesNotMatch(JSON.stringify(report), /never-print-this/);
});
test("bad saved analysis remains a review limitation and does not trigger a surprise API request", async (t) => {
  const directory = await fixture(t);
  await writeFile(join(directory, "analysis.json"), "{broken");
  const report = await reviewRun(directory, {
    config: { geminiKey: "synthetic-test-key" },
    analyzeCallImpl: async () => {
      throw Error("unexpected API");
    },
  });
  assert.equal(report.analysisStatus, "invalid");
  assert.equal(report.outcome.actions[0].type, "human_review");
});
test("refresh requires a runtime key and does not overwrite a saved analysis without it", async (t) => {
  const directory = await fixture(t);
  const original = JSON.stringify({ summary: "Saved", actions: [] });
  await writeFile(join(directory, "analysis.json"), original);
  await assert.rejects(
    reviewRun(directory, { refresh: true }),
    /runtime Gemini API key/,
  );
  assert.equal(
    await readFile(join(directory, "analysis.json"), "utf8"),
    original,
  );
});
test("text captions and safe diagnostic digest support older phone receipts", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "voice-review-old-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(
    join(directory, "call.json"),
    JSON.stringify({
      callSid: "CAfake",
      status: "failed",
      createdAt: "2026-09-29T12:00:00Z",
      error: "Provider failed",
    }),
  );
  await writeFile(
    join(directory, "transcript.txt"),
    "assistant: Hello\nrecipient: We have exams today.\nDo not call me.",
  );
  await writeFile(
    join(directory, "events.jsonl"),
    [
      '{"type":"session.output_audio.delta","delta":"AUDIO"}',
      '{"type":"session.closed","at":"2026-09-29T12:01:00Z"}',
      '{"type":"error","message":"api_key=never-print-this"}',
      "broken",
    ].join("\n"),
  );
  const report = await reviewRun(directory);
  assert.equal(report.captions.source, "transcript.txt");
  assert.equal(report.mode, "phone");
  assert.equal(report.outcome.suppression, "do_not_contact");
  assert.equal(report.diagnostics.counts["session.output_audio.delta"], 1);
  assert.equal(report.diagnostics.timeline.length, 2);
  assert.equal(report.diagnostics.invalidLines, 1);
  assert.doesNotMatch(JSON.stringify(report), /never-print-this|AUDIO/);
});
test("assistant-only inferred evidence cannot create email follow-up during review", async (t) => {
  const directory = await fixture(t);
  await writeFile(
    join(directory, "analysis.json"),
    JSON.stringify({
      summary: "Email",
      actions: [{ type: "email", evidence: "Can I email you?" }],
    }),
  );
  const report = await reviewRun(directory);
  assert.equal(report.outcome.actions[0].type, "human_review");
});
test('phone provider finalization and diagnostic logger timestamps survive review',async t=>{
 const directory=await fixture(t);
 await rm(join(directory,'session.json'));
 await writeFile(join(directory,'call.json'),JSON.stringify({voiceFinalizationSource:'transport',voiceFinalized:false,status:'completed'}));
 await writeFile(join(directory,'events.jsonl'),JSON.stringify({event:'run.finished',time:'2026-09-29T12:01:00Z'})+'\n');
 const report=await reviewRun(directory);
 assert.equal(report.finalizationSource,'transport');
 assert.equal(report.diagnostics.timeline[0].at,'2026-09-29T12:01:00Z');
});


test('missing saved analysis never sends captions merely because a runtime key exists',async t=>{
 const directory=await fixture(t);let calls=0;
 const report=await reviewRun(directory,{config:{geminiKey:'synthetic-test-key'},analyzeCallImpl:async()=>{calls++;throw Error('Unexpected paid request');}});
 assert.equal(calls,0);assert.equal(report.analysisStatus,'unavailable');
});
