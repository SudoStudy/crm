import {
  readFile,
  writeFile,
  rename,
  chmod,
  readdir,
  stat,
} from "node:fs/promises";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { analyzeCall } from "./analysis.mjs";
import { Transcript } from "./backend.mjs";
import { mapCallOutcome } from "./outcomes.mjs";

async function optionalText(filename) {
  try {
    return await readFile(filename, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}
async function atomicPrivate(filename, value) {
  const tmp = `${filename}.${randomUUID()}.tmp`;
  await writeFile(tmp, value, { mode: 0o600, flag: "wx" });
  await chmod(tmp, 0o600);
  await rename(tmp, filename);
}
function safeText(value) {
  return String(value || "")
    .replace(/\b(?:Bearer|token)\s+[^\s"<>]+/gi, "[redacted authentication]")
    .replace(
      /\b(?:api[_-]?key|api[_-]?secret|auth[_-]?token|password)\s*[:=]\s*["']?[^\s"',<>]+/gi,
      "[redacted credential]",
    )
    .slice(0, 2000);
}
function wavDuration(bytes) {
  if (
    bytes.length < 12 ||
    bytes.toString("ascii", 0, 4) !== "RIFF" ||
    bytes.toString("ascii", 8, 12) !== "WAVE"
  )
    return null;
  let rate = null,
    size = null;
  for (let offset = 12; offset + 8 <= bytes.length; ) {
    const kind = bytes.toString("ascii", offset, offset + 4);
    const length = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (start + length > bytes.length) return null;
    if (kind === "fmt " && length >= 16) rate = bytes.readUInt32LE(start + 8);
    if (kind === "data") size = length;
    offset = start + length + (length % 2);
  }
  return rate > 0 && size !== null ? size / rate : null;
}
function numericUsage(value) {
  if (!value || typeof value !== "object") return null;
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "number" && Number.isFinite(item)) result[key] = item;
    else if (item && typeof item === "object" && !Array.isArray(item)) {
      const nested = numericUsage(item);
      if (nested && Object.keys(nested).length) result[key] = nested;
    }
  }
  return result;
}
function validAnalysis(value) {
  return (
    value &&
    typeof value.summary === "string" &&
    Array.isArray(value.actions) &&
    value.actions.length <= 12
  );
}

export async function reviewRun(
  directory,
  { config = {}, analyzeCallImpl = analyzeCall, refresh = false } = {},
) {
  const folder = resolve(directory);
  if (!(await stat(folder)).isDirectory())
    throw new Error("Review target must be a saved run directory.");
  const files = await readdir(folder);
  let receipt = {},
    source = "none";
  const warnings = [];
  for (const name of ["session.json", "call.json"]) {
    const raw = await optionalText(join(folder, name));
    if (raw !== null) {
      try {
        receipt = JSON.parse(raw);
        source = name;
      } catch {
        warnings.push(`${name} is invalid; session details need human review.`);
      }
      break;
    }
  }
  if (source === "none") warnings.push("No session/call receipt was found.");
  const transcript = new Transcript();
  let captionsSource = "none";
  const captionsJson = await optionalText(join(folder, "transcript.json"));
  if (captionsJson !== null) {
    try {
      const parsed = JSON.parse(captionsJson);
      const rows = Array.isArray(parsed) ? parsed : parsed.rows;
      if (!Array.isArray(rows)) throw Error();
      transcript.rows = rows
        .filter(
          (row) =>
            row &&
            ["recipient", "assistant"].includes(row.speaker) &&
            typeof row.text === "string",
        )
        .map((row) => ({
          speaker: row.speaker,
          text: row.text,
          start_ms: Number.isFinite(row.start_ms) ? row.start_ms : null,
          end_ms: Number.isFinite(row.end_ms) ? row.end_ms : null,
        }));
      captionsSource = "transcript.json";
    } catch {
      warnings.push("Caption JSON is invalid; trying the text transcript.");
    }
  }
  const captionText = await optionalText(join(folder, "transcript.txt"));
  if (captionsSource === "none" && captionText !== null) {
    let last = null;
    for (const line of captionText.split("\n")) {
      const match = /^(recipient|assistant):\s?(.*)$/i.exec(line);
      if (match) {
        last = {
          speaker: match[1].toLowerCase(),
          text: match[2],
          start_ms: null,
          end_ms: null,
        };
        transcript.rows.push(last);
      } else if (last) last.text += `\n${line}`;
    }
    captionsSource = "transcript.txt";
  }
  if (!transcript.rows.length)
    warnings.push(
      "No usable captions were saved; listen to the recording before deciding follow-up.",
    );
  let analysis = null,
    analysisStatus = "unavailable";
  const savedAnalysis = await optionalText(join(folder, "analysis.json"));
  if (savedAnalysis !== null && !refresh) {
    try {
      const parsed = JSON.parse(savedAnalysis);
      if (!validAnalysis(parsed)) throw Error();
      analysis = parsed;
      analysisStatus = "saved";
    } catch {
      analysisStatus = "invalid";
      warnings.push(
        "Saved analysis is invalid; no inferred actions were trusted.",
      );
    }
  } else if (refresh && config.geminiKey && transcript.rows.length) {
    try {
      const proposed = await analyzeCallImpl(config, { transcript, receipt });
      if (!validAnalysis(proposed)) throw Error();
      analysis = proposed;
      analysisStatus = "generated";
      await atomicPrivate(
        join(folder, "analysis.json"),
        JSON.stringify(analysis, null, 2) + "\n",
      );
    } catch {
      analysisStatus = "failed";
      warnings.push("Outcome inference failed; human review is required.");
    }
  } else {
    if (refresh && !config.geminiKey)
      throw new Error("Refreshing analysis requires a runtime Gemini API key.");
    warnings.push(
      "No saved analysis is available. Use --refresh with runtime Gemini credentials to infer outcomes, or review manually.",
    );
  }
  const outcome = mapCallOutcome(analysis, { transcript, receipt });
  const recordings = files.filter((name) =>
    /\.(?:wav|webm|mp3|m4a|ogg)$/i.test(name),
  );
  let duration = Number.isFinite(receipt.duration) ? receipt.duration : null;
  if (duration === null) {
    for (const name of recordings.filter((name) => /\.wav$/i.test(name))) {
      try {
        duration = wavDuration(await readFile(join(folder, name)));
      } catch {
        warnings.push("Could not inspect WAV duration.");
      }
      if (duration !== null) break;
    }
  }
  const eventsRaw = await optionalText(join(folder, "events.jsonl"));
  const timeline = [],
    counts = {};
  let invalidEvents = 0;
  if (eventsRaw !== null) {
    for (const line of eventsRaw.split("\n").filter(Boolean)) {
      try {
        const event = JSON.parse(line);
        const type = safeText(event.type || event.event || "unknown");
        counts[type] = (counts[type] || 0) + 1;
        if (
          !/audio\.(?:delta|append)$|input_audio\.append|output_audio\.delta/i.test(
            type,
          )
        ) {
          timeline.push({
            type,
            at: safeText(event.at || event.timestamp || event.ts || event.time),
            message: event.message ? safeText(event.message) : undefined,
          });
        }
      } catch {
        invalidEvents++;
      }
    }
    if (invalidEvents)
      warnings.push(
        `${invalidEvents} diagnostic event lines could not be parsed.`,
      );
  }
  const review = {
    version: 1,
    reviewedAt: new Date().toISOString(),
    directory: folder,
    receipt: source,
    mode: receipt.mode || (receipt.callSid ? "phone" : "unknown"),
    status:
      receipt.status ||
      (receipt.error ? "failed" : receipt.finalized ? "completed" : "ended"),
    provider:
      receipt.voiceProvider ||
      receipt.provider ||
      (String(receipt.model || "").includes("gemini") ? "gemini" : "openai"),
    model: receipt.model || null,
    durationSeconds: duration,
    usage: numericUsage(receipt.usage),
    finalized: receipt.finalized ?? receipt.voiceFinalized ?? null,
    finalizationSource: receipt.finalizationSource || receipt.voiceFinalizationSource || null,
    recordings: recordings.map((name) => ({ name, path: join(folder, name) })),
    captions: {
      source: captionsSource,
      rows: transcript.rows.length,
      text: transcript.render(),
    },
    errors: [
      receipt.error ? safeText(receipt.error) : null,
      ...warnings,
    ].filter(Boolean),
    analysisStatus,
    outcome,
    diagnostics: {
      source: eventsRaw === null ? null : "events.jsonl",
      counts,
      timeline: timeline.slice(-100),
      invalidLines: invalidEvents,
    },
  };
  const md = renderReview(review);
  await atomicPrivate(
    join(folder, "review.json"),
    JSON.stringify(review, null, 2) + "\n",
  );
  await atomicPrivate(join(folder, "review.md"), md);
  return review;
}
function renderReview(review) {
  const lines = [
    "# Voice conversation review",
    "",
    `- Status: ${review.status}`,
    `- Mode: ${review.mode}`,
    `- Voice: ${review.provider}${review.model ? ` (${review.model})` : ""}`,
    `- Duration: ${review.durationSeconds === null ? "Not available" : `${review.durationSeconds.toFixed(1)} seconds`}`,
    `- Provider finalized: ${String(review.finalized)}`,
    `- Outcome analysis: ${review.analysisStatus}`,
    "",
    "## Recordings",
    "",
  ];
  lines.push(
    ...(review.recordings.length
      ? review.recordings.map((file) => `- [${file.name}](<${file.path}>)`)
      : ["No recording files were found."]),
  );
  lines.push("", "## Outcome", "", review.outcome.summary, "");
  if (review.outcome.suppression)
    lines.push(
      `**Outreach blocked: ${review.outcome.suppression}.**`,
      `Recipient evidence: ${review.outcome.evidence}`,
      "",
    );
  for (const action of review.outcome.actions) {
    lines.push(
      `- ${action.type}${action.dueAt ? ` — ${action.dueAt} (${action.timezone})` : ""}: ${action.details || ""}`,
    );
    if (action.evidence) lines.push(`  Recipient evidence: ${action.evidence}`);
  }
  if (!review.outcome.actions.length)
    lines.push("No follow-up action was verified.");
  lines.push(
    "",
    "## Usage",
    "",
    review.usage
      ? "```json\n" + JSON.stringify(review.usage, null, 2) + "\n```"
      : "Exact provider usage was not saved.",
    "",
    "## Errors and limitations",
    "",
  );
  lines.push(
    ...(review.errors.length
      ? review.errors.map((error) => `- ${error}`)
      : ["No saved errors."]),
  );
  lines.push(
    "",
    "## Captions",
    "",
    review.captions.text || "No usable captions were saved.",
    "",
    "## Diagnostic timeline",
    "",
  );
  if (review.diagnostics.source) {
    lines.push("```json", JSON.stringify(review.diagnostics, null, 2), "```");
  } else lines.push("No diagnostic event log was saved.");
  lines.push(
    "",
    "This review stays local. It places no phone call, uploads no recording, creates no CRM task, and sends no email.",
    "",
  );
  return lines.join("\n");
}
async function main() {
  const args = process.argv.slice(2);
  let directory,
    refresh = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--run") directory = args[++i];
    else if (args[i] === "--refresh") refresh = true;
    else
      throw new Error(
        "Use node review.mjs --run <saved-directory> [--refresh]",
      );
  }
  if (!directory)
    throw new Error("Use node review.mjs --run <saved-directory> [--refresh]");
  const report = await reviewRun(directory, {
    refresh,
    config: {
      geminiKey: process.env.GEMINI_API_KEY || process.env.PAID_GEMINI_API_KEY,
      backendModel: process.env.BACKEND_MODEL,
      local: true,
    },
  });
  process.stdout.write(
    `Review saved: ${join(report.directory, "review.md")}\nOutcome analysis: ${report.analysisStatus}\n`,
  );
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
)
  main().catch(() => {
    process.stderr.write(
      "Review could not be completed. Verify the saved run directory and runtime analysis credentials; no phone call or CRM action was attempted.\n",
    );
    process.exitCode = 1;
  });
