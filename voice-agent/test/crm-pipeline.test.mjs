import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  syncProductionCall,
  estimateCallCost,
  nextSchoolDayAt,
  handoffReasons,
  followupCommand,
  syncSentEmails,
} from "../crm.mjs";

const sid = "CA" + "b".repeat(32);
const config = {
  mode: "production",
  crmUrl: "https://crm.example.test",
  crmDocType: "CRM Lead",
  crmDocument: "LEAD-1",
  crmOwner: "rep@example.test",
  crmApiKey: "fake",
  crmApiSecret: "fake",
  from: "+16505550100",
  to: "+16505550101",
  crmTimezone: "America/Los_Angeles",
};
const transcript = (text) => ({ rows: text ? [{ speaker: "recipient", text }] : [], render: () => (text ? `recipient: ${text}` : "") });

function mockClient({ lead = {}, taskStatuses = "Todo\nDone\nCanceled" } = {}) {
  const records = new Map([["CRM Lead Status", [{ name: "1. New" }, { name: "3. Nurture" }]]]);
  const writes = [];
  const tags = [];
  const schemas = {
    "CRM Call Log": {
      fields: [
        ...["id", "from", "to", "reference_doctype", "reference_docname", "notes"].map((fieldname) => ({ fieldname, fieldtype: "Data" })),
        { fieldname: "type", fieldtype: "Select", options: "Incoming\nOutgoing" },
        { fieldname: "status", fieldtype: "Select", options: "Completed\nFailed\nBusy\nNo Answer\nCanceled" },
      ],
    },
    "CRM Task": { fields: [{ fieldname: "status", fieldtype: "Select", options: taskStatuses }] },
    "CRM Lead": {
      fields: [
        ...["phone", "next_step", "next_action_date", "last_activity_at"].map((fieldname) => ({ fieldname, fieldtype: "Data" })),
        { fieldname: "status", fieldtype: "Link", options: "CRM Lead Status" },
      ],
    },
  };
  const filter = (rows, filters) =>
    rows.filter((row) =>
      filters.every(([key, op, value]) =>
        op === "=" ? row[key] === value
          : op === "like" ? String(row[key] || "").includes(value.replaceAll("%", ""))
            : op === "not in" ? !value.includes(row[key]) : true,
      ),
    );
  return {
    writes,
    records,
    tags,
    meta: async (dt) => schemas[dt] || { fields: [] },
    get: async () => ({ name: "LEAD-1", phone: config.to, organization: "Example Academy", ...lead }),
    list: async (dt, filters) => filter(records.get(dt) || [], filters),
    insert: async (dt, values) => {
      writes.push({ dt, values });
      const row = { name: `${dt}-${writes.length}`, ...values };
      records.set(dt, [...(records.get(dt) || []), row]);
      return row;
    },
    update: async (dt, name, values) => {
      writes.push({ dt, name, values });
      const row = (records.get(dt) || []).find((r) => r.name === name);
      if (row) Object.assign(row, values);
      return { name, ...values };
    },
    upload: async ({ filename, doctype, document }) => {
      const row = { name: filename, file_name: filename, file_url: `/private/files/${filename}`, attached_to_doctype: doctype, attached_to_name: document };
      records.set("File", [...(records.get("File") || []), row]);
      return row;
    },
    addTag: async (dt, name, tag) => {
      tags.push({ dt, name, tag });
      return { message: null };
    },
  };
}
async function directory(t) {
  const dir = await mkdtemp(join(tmpdir(), "voice-pipeline-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  await writeFile(join(dir, "recording.wav"), "RIFFtest");
  return dir;
}
const task = (name, description, extra = {}) => ({
  name, description, status: "Todo", assigned_to: config.crmOwner,
  reference_doctype: "CRM Lead", reference_docname: "LEAD-1", ...extra,
});
const emailCall = async (t) => {
  const dir = await directory(t);
  return {
    directory: dir,
    recordingPath: join(dir, "recording.wav"),
    receipt: { callSid: sid, status: "completed", duration: 90, to: config.to, createdAt: "2026-10-28T17:00:00Z" },
    transcript: transcript("Email me please"),
    analysis: { summary: "Email requested", actions: [{ type: "email", evidence: "Email me please" }] },
  };
};

test("a new call closes Amy's earlier open redials, never email/demo tasks, human tasks, hand-offs or its own", async (t) => {
  const client = mockClient();
  client.records.set("CRM Task", [
    task("amy-old", '<a href="#sudostudy-voice:CAold:task-0">x</a><p>Automatic redial.</p>', { title: "Call back" }),
    task("amy-agreed", '<a href="#sudostudy-voice:CAold:task-3">x</a><p>They said: “Call me Friday at 2”</p>', { title: "Call back customer at 2026-10-30 14:00" }),
    task("amy-old-follow-up", "sudostudy-voice:CAold:follow-up", { title: "Follow up with school" }),
    task("amy-email", "sudostudy-voice:CAold:task-2", { title: "Send the email they asked for to a@b.edu" }),
    task("amy-handoff", '<a href="#sudostudy-voice:CAold:handoff">x</a>', { title: "Human follow-up (Promising): X" }),
    task("human", "Ring the principal on Friday"),
    task("other-rep", "sudostudy-voice:CAold:task-0", { assigned_to: "other@example.test" }),
    task("amy-done", "sudostudy-voice:CAold:task-1", { status: "Done" }),
  ]);
  const data = await emailCall(t);
  // The first attempt dies after this call's task exists; the retry must keep that task open.
  const update = client.update;
  let failLead = true;
  client.update = async (dt, name, values) => {
    if (dt === "CRM Lead" && failLead) { failLead = false; throw Error("lead update failed"); }
    return update(dt, name, values);
  };
  await assert.rejects(syncProductionCall(config, data, { client }), /lead update failed/);
  const result = await syncProductionCall(config, data, { client });
  const canceled = client.writes.filter((w) => w.dt === "CRM Task" && w.name && w.values.status === "Canceled").map((w) => w.name);
  assert.deepEqual([...new Set(canceled)].sort(), ["amy-old", "amy-old-follow-up"]);
  assert.equal(result.tasks.length, 1);
  assert.ok(!canceled.includes(result.tasks[0]));
  assert.ok(!client.writes.some((w) => w.values?.title === "Follow up with school"), "no generic follow-up when the call produced a task");
});

test("earlier tasks fall back to Done when the CRM has no Canceled status", async (t) => {
  const client = mockClient({ taskStatuses: "Todo\nDone" });
  client.records.set("CRM Task", [task("amy-old", "sudostudy-voice:CAold:task-0 <p>Automatic redial.</p>", { title: "Call back" })]);
  await syncProductionCall(config, await emailCall(t), { client });
  assert.deepEqual(client.writes.filter((w) => w.name === "amy-old").map((w) => w.values.status), ["Done"]);
});

test("unanswered calls are redialled the next school day at 10:00 the school's time", async (t) => {
  const dir = await directory(t);
  const client = mockClient();
  const hk = { ...config, to: "+85221234567" };
  client.get = async () => ({ name: "LEAD-1", phone: hk.to });
  // Friday 16:00 in Hong Kong: next school day is Monday 2 Nov, 10:00 HKT (02:00Z).
  const receipt = { callSid: sid, status: "no-answer", to: hk.to, createdAt: "2026-10-30T07:59:00Z", endedAt: "2026-10-30T08:00:00Z" };
  const result = await syncProductionCall(hk, { receipt, transcript: transcript(""), analysis: { summary: "No answer", actions: [] }, directory: dir }, { client });
  const redial = client.writes.find((w) => w.dt === "CRM Task" && !w.name);
  assert.equal(redial.values.title, "Call back customer");
  assert.equal(redial.values.due_date, "2026-11-01 18:00:00");
  assert.equal(result.outcome.actions[0].dueAt, "2026-11-02T02:00:00.000Z");
  assert.equal(result.tasks.length, 1);
  assert.equal(client.writes.find((w) => w.dt === "CRM Lead").values.next_action_date, "2026-11-01");
});

test("next school day skips weekends and respects daylight saving", () => {
  assert.equal(nextSchoolDayAt("2026-03-07T15:00:00Z", "America/New_York"), "2026-03-09T14:00:00.000Z");
  assert.equal(nextSchoolDayAt("2026-01-07T15:00:00Z", "America/New_York"), "2026-01-08T15:00:00.000Z");
  assert.equal(nextSchoolDayAt("2026-10-30T23:30:00Z", "Europe/London"), "2026-11-02T10:00:00.000Z");
});

test("a verified email hands the lead to a human: tag, Nurture, High task with draft command, comment", async (t) => {
  const data = await emailCall(t);
  data.transcript = transcript("Yes, send it to jane at example dot edu");
  data.analysis = { summary: "Principal's email collected", actions: [{ type: "email", evidence: "send it to jane at example dot edu", email: "jane@example.edu" }] };
  const client = mockClient({ lead: { status: "1. New", _user_tags: "" } });
  const result = await syncProductionCall(config, data, { client });
  assert.deepEqual(client.tags, [{ dt: "CRM Lead", name: "LEAD-1", tag: "Needs human" }]);
  assert.ok(client.writes.some((w) => w.dt === "CRM Lead" && w.values.status === "3. Nurture"));
  const handoff = client.records.get("CRM Task").find((r) => r.title === "Human follow-up (Promising): Example Academy");
  assert.equal(handoff.priority, "High");
  assert.match(handoff.description, /draft_call_followup\.py --lead LEAD-1 --to jane@example\.edu --print-only/);
  assert.match(handoff.description, /send it to jane at example dot edu/);
  assert.ok(result.tasks.includes(handoff.name));
  assert.ok(client.writes.some((w) => w.dt === "Comment" && /Needs human: gave an email/.test(w.values.content)));
  // A lost checkpoint replays against the CRM markers without a second task or comment.
  const again = { ...data, directory: await directory(t) };
  await writeFile(join(again.directory, "recording.wav"), "RIFFtest");
  await syncProductionCall(config, again, { client });
  assert.equal(client.writes.filter((w) => w.values?.title?.startsWith("Human follow-up")).length, 1);
  assert.equal(client.writes.filter((w) => w.dt === "Comment" && /Needs human/.test(w.values.content)).length, 1);
  assert.ok(!client.writes.some((w) => w.dt === "CRM Task" && w.name === handoff.name && w.values.status === "Canceled"));
});

test("hand-off never downgrades a later stage or a customer, and skips a tag already present", async (t) => {
  for (const status of ["3. Nurture", "5. Negotiation", "Customer"]) {
    const data = await emailCall(t);
    data.transcript = transcript("Book a demo please");
    data.analysis = { summary: "Demo", actions: [{ type: "demo", evidence: "Book a demo please" }] };
    const client = mockClient({ lead: { status, _user_tags: ",Needs human" } });
    await syncProductionCall(config, data, { client });
    assert.ok(!client.writes.some((w) => w.dt === "CRM Lead" && "status" in w.values), status);
    assert.equal(client.tags.length, 0);
    assert.ok(client.writes.some((w) => w.values?.title?.startsWith("Human follow-up")), status);
  }
});

test("hand-off triggers on demos, verified emails, unconfirmed demo/callback times and asks for a person", () => {
  assert.deepEqual(handoffReasons({ actions: [{ type: "demo" }] }), ["asked for a demo"]);
  assert.deepEqual(handoffReasons({ actions: [{ type: "email" }] }), []);
  assert.deepEqual(handoffReasons({ actions: [{ type: "human_review", requestedType: "callback" }] }), ["asked for a callback; time to confirm"]);
  assert.deepEqual(handoffReasons({ actions: [{ type: "human_review", evidence: "Can I talk to a real person?" }] }), ["asked to speak to a real person"]);
  assert.deepEqual(handoffReasons({ actions: [{ type: "callback", evidence: "", details: "No one answered." }] }), []);
  assert.deepEqual(handoffReasons({ suppression: "do_not_contact", actions: [{ type: "demo" }] }), []);
  assert.equal(followupCommand({ crmDocType: "CRM Deal", crmDocument: "DEAL-1" }, "o'neil@x.edu"), "python3 docs/scripts/frappe-crm/draft_call_followup.py --lead DEAL-1 --doctype 'CRM Deal' --to 'o'\\''neil@x.edu' --print-only");
});

test("estimated call cost by destination, duration and recording", async (t) => {
  assert.equal(estimateCallCost({ duration: 90, to: "+85221234567" }), 0.19);
  assert.equal(estimateCallCost({ duration: 60, to: "+16505550101" }), 0.0725);
  assert.equal(estimateCallCost({ duration: 30, to: "+442071234567" }), 0.0575);
  assert.equal(estimateCallCost({ duration: 60, to: "+923001234567" }), 0.1125);
  assert.equal(estimateCallCost({ duration: 60, callSid: "LOCAL" + "a".repeat(32) }), 0.05);
  assert.equal(estimateCallCost({ duration: 0, to: "+16505550101" }), 0);
  assert.equal(estimateCallCost({ status: "no-answer" }), 0);
  const client = mockClient();
  await syncProductionCall(config, await emailCall(t), { client });
  assert.match(client.writes.find((w) => w.dt === "CRM Call Log").values.notes, /call cost est\. \$0\.12/);
  assert.match(client.writes.find((w) => w.dt === "Comment").values.content, /est\. \$0\.12/);
});

test("email sync reports auth failure as ok:false instead of throwing", async () => {
  const client = { get: async () => ({ name: "LEAD-1", email: "office@school.edu", organization: "School" }) };
  const run = (result) => syncSentEmails(config, { client, spawnSyncImpl: () => result });
  const expired = await run({ status: 1, stdout: "", stderr: "gws failed (exit 1): invalid_grant" });
  assert.equal(expired.ok, false);
  assert.match(expired.summary, /auth/);
  assert.equal((await run({ status: 0, stdout: "Using keyring backend: file\nNo credentials provided", stderr: "" })).ok, false);
  assert.deepEqual(await run({ status: 2, stdout: "", stderr: "Traceback\nValueError: substring not found" }), { ok: false, summary: "Gmail sync failed: ValueError: substring not found" });
  assert.equal((await run({ status: null, error: new Error("spawnSync python3 ENOENT") })).ok, false);
  assert.deepEqual(await run({ status: 0, stdout: "LOG x\n\n3 messages · created 1 · already logged 2", stderr: "" }), { ok: true, summary: "3 messages · created 1 · already logged 2" });
  assert.equal((await syncSentEmails(config, { client: { get: async () => { throw Error("HTTP 403"); } } })).ok, false);
  assert.equal((await syncSentEmails(config, { client: { get: async () => ({ name: "LEAD-1" }) } })).ok, true);
});
