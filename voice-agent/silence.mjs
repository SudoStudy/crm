import { decodeMulaw } from "./audio-codec.mjs";

const END_REQUEST =
  /\b(?:not interested|do(?:n['’]t| not) call|stop calling|good\s?bye|wrong number|end (?:the |this )?call)\b/i;
const HOLD_REQUEST =
  /\b(?:please hold|hold (?:on|the line|for)|one (?:moment|second)|just a (?:moment|second)|wait (?:a|one) (?:moment|second)|let me (?:check|transfer|connect|put you through)|(?:transfer|connect)(?:ring)? you|(?:press|dial) (?:\d|one|two|three)|your call is (?:important|in a queue))\b/i;
function formatDetails(format) {
  if (format === "pcm24") return { rate: 24000, width: 2 };
  if (format === "mulaw8") return { rate: 8000, width: 1 };
  throw new Error("Unsupported silence monitor audio format");
}
function audioBytes(audio) {
  return Buffer.isBuffer(audio) ? audio : Buffer.from(audio, "base64");
}

// Measures speech activity and tracks queued assistant playback. Silence means
// neither person has spoken and the assistant audio has finished playing.
export class SilenceMonitor {
  constructor({
    inputFormat = "pcm24",
    outputFormat = inputFormat,
    quietMs = 8000,
    maxNudges = 2,
    holdMs = 60000,
    speechRms = 350,
    onNudge = () => {},
    onExhausted = () => {},
    now = Date.now,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
  } = {}) {
    this.inputFormat = inputFormat;
    this.input = formatDetails(inputFormat);
    this.output = formatDetails(outputFormat);
    if (
      !Number.isFinite(quietMs) ||
      quietMs < 1 ||
      !Number.isInteger(maxNudges) ||
      maxNudges < 1 ||
      !Number.isFinite(holdMs) ||
      holdMs < 1 ||
      !Number.isFinite(speechRms) ||
      speechRms < 0
    )
      throw new Error("Invalid silence monitor settings");
    Object.assign(this, {
      quietMs,
      maxNudges,
      holdMs,
      speechRms,
      onNudge,
      onExhausted,
      now,
      setTimer,
      clearTimer,
    });
    this.active = false;
    this.nudges = 0;
    this.playbackUntil = 0;
    this.holdUntil = 0;
    this.lastActivity = 0;
    this.timer = null;
  }
  start() {
    this.stop();
    this.active = true;
    this.nudges = 0;
    this.holdUntil = 0;
    this.playbackUntil = this.now();
    this.lastActivity = this.now();
    this.schedule();
  }
  stop() {
    this.active = false;
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
  }
  schedule() {
    if (!this.active) return;
    if (this.timer !== null) this.clearTimer(this.timer);
    const deadline =
      Math.max(this.lastActivity, this.playbackUntil, this.holdUntil) +
      this.quietMs;
    this.timer = this.setTimer(
      () => {
        this.timer = null;
        if (!this.active) return;
        const remaining =
          Math.max(this.lastActivity, this.playbackUntil, this.holdUntil) +
          this.quietMs -
          this.now();
        if (remaining > 0) return this.schedule();
        if (this.nudges >= this.maxNudges) {
          this.stop();
          this.onExhausted();
          return;
        }
        this.nudges++;
        this.lastActivity = this.now();
        this.schedule();
        this.onNudge(this.nudges);
      },
      Math.max(1, deadline - this.now()),
    );
  }
  recipientAudio(audio) {
    if (!this.active) return;
    const bytes = audioBytes(audio);
    const pcm = this.inputFormat === "mulaw8" ? decodeMulaw(bytes) : bytes;
    const samples = Math.floor(pcm.length / 2);
    if (!samples) return;
    let squared = 0;
    for (let offset = 0; offset + 1 < pcm.length; offset += 2) {
      const sample = pcm.readInt16LE(offset);
      squared += sample * sample;
    }
    if (Math.sqrt(squared / samples) < this.speechRms) return;
    this.nudges = 0;
    this.lastActivity = this.now();
    this.schedule();
  }
  recipientTranscript(text) {
    if (!this.active || typeof text !== "string" || !text.trim()) return;
    if (END_REQUEST.test(text)) {
      this.stop();
      return;
    }
    this.nudges = 0;
    this.lastActivity = this.now();
    this.holdUntil = HOLD_REQUEST.test(text) ? this.now() + this.holdMs : 0;
    this.schedule();
  }
  assistantAudio(audio) {
    if (!this.active) return;
    const bytes = audioBytes(audio);
    const durationMs =
      (bytes.length / this.output.width / this.output.rate) * 1000;
    if (!durationMs) return;
    this.playbackUntil = Math.max(this.now(), this.playbackUntil) + durationMs;
    this.schedule();
  }
  interrupted() {
    if (!this.active) return;
    this.playbackUntil = this.now();
    this.lastActivity = this.now();
    this.schedule();
  }
}
