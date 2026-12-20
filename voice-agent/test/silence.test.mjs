import test from "node:test";
import assert from "node:assert/strict";
import { SilenceMonitor } from "../silence.mjs";
function clock() {
  let time = 0,
    nextId = 1;
  const timers = new Map();
  return {
    now: () => time,
    setTimer: (fn, delay) => {
      const id = nextId++;
      timers.set(id, { fn, at: time + delay });
      return id;
    },
    clearTimer: (id) => timers.delete(id),
    advance: (ms) => {
      const end = time + ms;
      while (true) {
        const due = [...timers]
          .filter(([, task]) => task.at <= end)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        time = due[1].at;
        timers.delete(due[0]);
        due[1].fn();
      }
      time = end;
    },
    count: () => timers.size,
  };
}
function fixture(options = {}) {
  const fake = clock();
  const nudges = [];
  let exhausted = 0;
  const monitor = new SilenceMonitor({
    ...fake,
    onNudge: (n) => nudges.push(n),
    onExhausted: () => exhausted++,
    ...options,
  });
  monitor.start();
  return { monitor, fake, nudges, exhausted: () => exhausted };
}
function speech(samples = 240) {
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++)
    pcm.writeInt16LE(i % 2 ? 2000 : -2000, i * 2);
  return pcm;
}
test("nudges twice at eight-second intervals then stops after a third quiet interval", () => {
  const f = fixture();
  f.fake.advance(7999);
  assert.deepEqual(f.nudges, []);
  f.fake.advance(1);
  assert.deepEqual(f.nudges, [1]);
  f.fake.advance(8000);
  assert.deepEqual(f.nudges, [1, 2]);
  f.fake.advance(8000);
  assert.equal(f.exhausted(), 1);
  assert.equal(f.monitor.active, false);
  f.fake.advance(60000);
  assert.equal(f.exhausted(), 1);
  assert.equal(f.fake.count(), 0);
});
test("speech restarts the quiet interval and resets the nudge count; silent audio does not", () => {
  const f = fixture();
  f.fake.advance(8000);
  f.monitor.recipientAudio(speech());
  f.fake.advance(7000);
  f.monitor.recipientAudio(Buffer.alloc(480));
  f.fake.advance(1000);
  assert.deepEqual(f.nudges, [1, 1]);
  f.fake.advance(4000);
  f.monitor.recipientTranscript("Yes, I am here.");
  f.fake.advance(8000);
  assert.deepEqual(f.nudges, [1, 1, 1]);
});
test("assistant queued audio delays silence until playback ends and eight more seconds pass", () => {
  const f = fixture();
  f.fake.advance(7000);
  f.monitor.assistantAudio(Buffer.alloc(24000 * 2 * 3));
  f.monitor.assistantAudio(Buffer.alloc(24000 * 2 * 2));
  f.fake.advance(12999);
  assert.deepEqual(f.nudges, []);
  f.fake.advance(1);
  assert.deepEqual(f.nudges, [1]);
});
test("mu-law silence is ignored and speech is recognized with telephone playback durations", () => {
  const f = fixture({ inputFormat: "mulaw8" });
  f.fake.advance(7000);
  f.monitor.recipientAudio(Buffer.alloc(160, 255));
  f.fake.advance(1000);
  assert.deepEqual(f.nudges, [1]);
  f.monitor.recipientAudio(Buffer.alloc(160, 140));
  f.monitor.assistantAudio(Buffer.alloc(8000, 255));
  f.fake.advance(8999);
  assert.deepEqual(f.nudges, [1]);
  f.fake.advance(1);
  assert.deepEqual(f.nudges, [1, 1]);
});
test("reception hold suppresses nudges and a returning recipient resumes normal timing", () => {
  const f = fixture();
  f.monitor.recipientTranscript("Please hold, let me transfer you.");
  f.fake.advance(20000);
  assert.deepEqual(f.nudges, []);
  f.monitor.recipientAudio(speech());
  f.fake.advance(20000);
  assert.deepEqual(f.nudges, []);
  f.monitor.recipientTranscript("Hello, this is Arslan.");
  f.fake.advance(7999);
  assert.deepEqual(f.nudges, []);
  f.fake.advance(1);
  assert.deepEqual(f.nudges, [1]);
});
test("hold has a bounded timeout and automated reception menus also suppress", () => {
  const f = fixture({ holdMs: 30000 });
  f.monitor.recipientTranscript("Press one for reception.");
  f.fake.advance(37999);
  assert.deepEqual(f.nudges, []);
  f.fake.advance(1);
  assert.deepEqual(f.nudges, [1]);
});
test("interruptions clear queued assistant playback; stop cancels every callback", () => {
  const f = fixture();
  f.monitor.assistantAudio(Buffer.alloc(24000 * 2 * 30));
  f.fake.advance(2000);
  f.monitor.interrupted();
  f.fake.advance(8000);
  assert.deepEqual(f.nudges, [1]);
  f.monitor.stop();
  f.fake.advance(100000);
  assert.equal(f.exhausted(), 0);
  assert.equal(f.fake.count(), 0);
});
test("restart creates one fresh monitor and supports callback stopping itself", () => {
  const fake = clock();
  let nudges = 0;
  const monitor = new SilenceMonitor({
    ...fake,
    onNudge: () => {
      nudges++;
      monitor.stop();
    },
  });
  monitor.start();
  fake.advance(4000);
  monitor.start();
  assert.equal(fake.count(), 1);
  fake.advance(8000);
  assert.equal(nudges, 1);
  assert.equal(fake.count(), 0);
});

test("refusal and end-of-call statements stop nudges immediately", () => {
  for (const text of [
    "Not interested",
    "Do not call me again",
    "Don’t call me",
    "Stop calling",
    "Goodbye",
    "Wrong number",
    "End this call",
  ]) {
    const f = fixture();
    f.monitor.recipientTranscript(text);
    f.fake.advance(100000);
    assert.deepEqual(f.nudges, []);
    assert.equal(f.exhausted(), 0);
    assert.equal(f.monitor.active, false);
  }
});
