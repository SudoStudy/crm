import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mapCallOutcome, verifiedDueDate } from "../outcomes.mjs";
import {
  createCrmClient,
  assertProductionTargetAllowed,
  syncProductionCall,
} from "../crm.mjs";
const sid = "CA" + "a".repeat(32);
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
const transcript = (text) => ({
  rows: [{ speaker: "recipient", text }],
  render: () => `recipient: ${text}`,
});
const dateAction = {
  type: "callback",
  evidence: "Call on 2026-10-04 at 15:00 Eastern. Yes, confirmed.",
  dueAt: "2026-10-04T19:00:00Z",
  timezone: "America/New_York",
  dateEvidence: "2026-10-04 at 15:00",
  timezoneEvidence: "Eastern",
  confirmationEvidence: "Yes, confirmed.",
};
test("recipient evidence controls actions; assistant cannot invent outreach tasks", () => {
  const result = mapCallOutcome(
    { summary: "Finished", actions: [{ type: "email", evidence: "Email me" }] },
    {
      transcript: {
        rows: [
          { speaker: "assistant", text: "Email me" },
          { speaker: "recipient", text: "No thanks" },
        ],
      },
    },
  );
  assert.equal(result.actions[0].type, "human_review");
});
test("DNC overrides callback and email and is detected even when analysis is unavailable", () => {
  const text = "Call tomorrow. Email me. Don't call me again.";
  const result = mapCallOutcome(
    {
      actions: [
        { type: "callback", evidence: "Call tomorrow." },
        { type: "email", evidence: "Email me." },
      ],
    },
    { transcript: transcript(text) },
  );
  assert.equal(result.suppression, "do_not_contact");
  assert.deepEqual(result.actions, []);
});
test("temporary scheduling restriction does not become a permanent opt out", () => {
  const result = mapCallOutcome(
    {
      summary: "Later",
      actions: [
        { type: "callback", evidence: "Don't call today, call tomorrow." },
      ],
    },
    { transcript: transcript("Don't call today, call tomorrow.") },
  );
  assert.equal(result.suppression, null);
  assert.equal(result.actions[0].type, "human_review");
});
test("exact confirmed callback is scheduled; unconfirmed dates and DST overlaps need review", () => {
  const text = dateAction.evidence;
  assert.equal(verifiedDueDate(dateAction, text), "2026-10-04T19:00:00.000Z");
  assert.equal(
    verifiedDueDate({ ...dateAction, confirmationEvidence: "I agree" }, text),
    null,
  );
  const dst = {
    ...dateAction,
    evidence: "2026-11-01 at 01:30 Eastern. Yes, confirmed.",
    dateEvidence: "2026-11-01 at 01:30",
    dueAt: "2026-11-01T05:30:00Z",
  };
  assert.equal(verifiedDueDate(dst, dst.evidence), null);
  assert.equal(
    verifiedDueDate({ ...dateAction, dateEvidence: "2026-10-04" }, text),
    null,
  );
  assert.equal(
    mapCallOutcome({ actions: [dateAction] }, { transcript: transcript(text) })
      .actions[0].type,
    "callback",
  );
});
test("wrong number suppresses outreach and leaves a correction review task", () => {
  const result = mapCallOutcome(
    {},
    { transcript: transcript("You have the wrong number.") },
  );
  assert.equal(result.suppression, "wrong_number");
  assert.equal(result.actions[0].type, "human_review");
});
test("email requests create draft-only tasks and never invent an address", () => {
  const result = mapCallOutcome(
    {
      actions: [
        {
          type: "email",
          evidence: "Email me please",
          email: "invented@example.test",
        },
      ],
    },
    { transcript: transcript("Email me please") },
  );
  assert.equal(result.actions[0].email, undefined);
  assert.match(result.actions[0].details, /do not send/);
});
test("test mode performs no CRM requests or writes", async () => {
  let requests = 0;
  const fetchImpl = async () => {
    requests++;
    throw Error("unexpected");
  };
  assert.deepEqual(
    await syncProductionCall({ mode: "test" }, {}, { fetchImpl }),
    { skipped: "test", writes: 0 },
  );
  assert.equal(
    (await assertProductionTargetAllowed({ mode: "test" }, {}, { fetchImpl }))
      .allowed,
    true,
  );
  assert.equal(requests, 0);
});
test("production requires confirmed HTTPS origin and does not expose provider error bodies", async () => {
  assert.throws(
    () => createCrmClient({ ...config, crmUrl: "http://bad" }),
    /HTTPS/,
  );
  const client = createCrmClient(config, async () => ({
    ok: false,
    status: 403,
    json: async () => ({ secret: "never show" }),
  }));
  await assert.rejects(
    client.get("CRM Lead", "x"),
    (error) =>
      error.message.includes("403") && !error.message.includes("never show"),
  );
});
function mockClient({ suppressed = false, unknownTask = false } = {}) {
  const records = new Map();
  const writes = [];
  const schemas = {
    "CRM Call Log": {
      fields: [
        { fieldname: "id", fieldtype: "Data" },
        ...["from", "to", "reference_doctype", "reference_docname"].map(
          (fieldname) => ({ fieldname, fieldtype: "Data" }),
        ),
        {
          fieldname: "type",
          fieldtype: "Select",
          options: "Incoming\nOutgoing",
        },
        {
          fieldname: "status",
          fieldtype: "Select",
          options: "Completed\nFailed\nBusy\nNo Answer\nCanceled",
        },
        { fieldname: "recording_url", fieldtype: "Small Text" },
      ],
    },
    "CRM Task": {
      fields: [
        {
          fieldname: "status",
          fieldtype: "Select",
          options: "Todo\nDone\nCanceled",
        },
      ],
    },
    "CRM Lead": {
      fields: [
        "phone",
        "next_step",
        "next_action_date",
        "last_activity_at",
      ].map((fieldname) => ({ fieldname, fieldtype: "Data" })),
    },
  };
  function filter(rows, filters) {
    return rows.filter((row) =>
      filters.every(([key, op, value]) =>
        op === "="
          ? row[key] === value
          : op === "like"
            ? String(row[key] || "").includes(value.replaceAll("%", ""))
            : op === "not in"
              ? !value.includes(row[key])
              : true,
      ),
    );
  }
  return {
    writes,
    records,
    meta: async (dt) => schemas[dt] || { fields: [] },
    get: async () => ({ name: "LEAD-1", phone: "+1 (650) 555-0101" }),
    list: async (dt, filters) => {
      if (
        suppressed &&
        dt === "Comment" &&
        filters.some((f) => String(f[2]).includes("suppression"))
      )
        return [{ name: "suppression", content: "marker" }];
      return filter(records.get(dt) || [], filters);
    },
    insert: async (dt, values) => {
      writes.push({ dt, values });
      if (unknownTask && dt === "CRM Task")
        throw Object.assign(Error("unknown"), { unknownOutcome: true });
      const row = { name: `${dt}-${writes.length}`, ...values };
      records.set(dt, [...(records.get(dt) || []), row]);
      return row;
    },
    update: async (dt, name, values) => {
      writes.push({ dt, name, values });
      return { name, ...values };
    },
    upload: async ({ filename, doctype, document }) => {
      const row = {
        name: filename,
        file_name: filename,
        file_url: `/private/files/${filename}`,
        attached_to_doctype: doctype,
        attached_to_name: document,
      };
      records.set("File", [...(records.get("File") || []), row]);
      writes.push({ dt: "File", row });
      return row;
    },
  };
}
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "voice-crm-"));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const recordingPath = join(directory, "recording.wav");
  await writeFile(recordingPath, "RIFFtest");
  return {
    directory,
    recordingPath,
    receipt: {
      callSid: sid,
      status: "completed",
      createdAt: "2026-09-29T12:00:00Z",
    },
    transcript: transcript("Email me please"),
    analysis: {
      summary: "Email requested",
      actions: [{ type: "email", evidence: "Email me please" }],
    },
  };
}
test("production attaches private files and native call/task/timeline records; retry does not duplicate", async (t) => {
  const data = await fixture(t);
  const client = mockClient();
  const first = await syncProductionCall(config, data, { client });
  assert.equal(first.tasks.length, 1, "the requested task replaces the standing follow-up");
  assert.ok(!client.writes.some((v) => v.dt === "CRM Task" && v.values?.title === "Follow up with school"));
  assert.match(first.recording, /private\/files/);
  const creates = client.writes.filter((v) => !v.name).length;
  await syncProductionCall(config, data, { client });
  assert.equal(client.writes.filter((v) => !v.name).length, creates);
  assert.equal(
    client.writes.find((v) => v.dt === "CRM Call Log").values.type,
    "Outgoing",
  );
  assert.match(
    client.writes.find((v) => v.dt === "CRM Task").values.description,
    /do not send/,
  );
});
test("DNC preflight blocks a dial and DNC synchronization creates no outreach task", async (t) => {
  await assert.rejects(
    assertProductionTargetAllowed(
      config,
      {},
      { client: mockClient({ suppressed: true }) },
    ),
    /blocked/,
  );
  const data = await fixture(t);
  data.transcript = transcript("Don't call me again");
  data.analysis = { actions: [{ type: "email", evidence: "Email me please" }] };
  const client = mockClient();
  const result = await syncProductionCall(config, data, { client });
  assert.equal(result.suppressed, true);
  assert.equal(result.tasks.length, 0);
  assert.ok(
    client.writes.some(
      (v) => v.dt === "Comment" && v.values.content.includes("DO NOT CONTACT"),
    ),
  );
});
test("unknown POST result is durably held and never blindly repeated", async (t) => {
  const data = await fixture(t);
  const client = mockClient({ unknownTask: true });
  await assert.rejects(syncProductionCall(config, data, { client }), /unknown/);
  const count = client.writes.filter((v) => v.dt === "CRM Task").length;
  await assert.rejects(
    syncProductionCall(config, data, { client }),
    /unknown prior write/,
  );
  assert.equal(client.writes.filter((v) => v.dt === "CRM Task").length, count);
  const saved = JSON.parse(
    await readFile(join(data.directory, "crm-sync.json"), "utf8"),
  );
  assert.equal(saved.steps["task-0"].state, "unknown");
});
test("the hosted service writes a record a healthy CRM confirms is missing", async (t) => {
  const data = await fixture(t);
  const client = mockClient();
  const insert = client.insert;
  let down = true;
  client.insert = async (dt, values) => {
    if (dt === "CRM Call Log" && down) {
      down = false;
      throw Object.assign(Error("HTTP 503"), { unknownOutcome: true });
    }
    return insert(dt, values);
  };
  const hosted = { ...config, hosted: true };
  await assert.rejects(syncProductionCall(hosted, data, { client }), /503/);
  const result = await syncProductionCall(hosted, data, { client });
  assert.ok(result.call);
  assert.equal(client.writes.filter((v) => v.dt === "CRM Call Log" && !v.name).length, 1);
});
test("written forms of a saved number match the number dialled", async () => {
  for (const phone of ["+44 (0)20 7946 0123", "+44 20 7946 0123 ext 12"]) {
    const client = mockClient();
    client.get = async () => ({ name: "LEAD-1", phone });
    await assertProductionTargetAllowed({ ...config, to: "+442079460123" }, {}, { client });
  }
});
test("native metadata rejects absent required fields and unsupported select values", async () => {
  const client = createCrmClient(config, async (url, options) => ({
    ok: true,
    json: async () =>
      url.includes("getdoctype")
        ? {
            docs: [
              {
                name: "CRM Task",
                fields: [
                  { fieldname: "title", fieldtype: "Data", reqd: 1 },
                  {
                    fieldname: "status",
                    fieldtype: "Select",
                    options: "Todo\nDone",
                  },
                ],
              },
            ],
          }
        : { data: { name: "x" } },
  }));
  await assert.rejects(
    client.insert("CRM Task", { status: "Todo" }),
    /title is required/,
  );
  await assert.rejects(
    client.insert("CRM Task", { title: "x", status: "Open" }),
    /does not accept/,
  );
});
test("production preflight requires the chosen CRM contact phone and catches suppression on another accessible lead", async () => {
  const client = mockClient();
  await assert.rejects(
    assertProductionTargetAllowed(config, { to: "+16505559999" }, { client }),
    /must match/,
  );
  const absent = { ...client, get: async () => ({ name: "LEAD-1" }) };
  await assert.rejects(
    assertProductionTargetAllowed(config, {}, { client: absent }),
    /must match/,
  );
  let global = false;
  const cross = {
    ...client,
    list: async (dt, filters) => {
      global = !filters.some((f) => f[0] === "reference_name");
      return [{ name: "suppression-other-lead" }];
    },
  };
  await assert.rejects(
    assertProductionTargetAllowed(config, {}, { client: cross }),
    /blocked/,
  );
  assert.equal(global, true);
});
test("native operational fields preserve opt out and clear the pending action date", async (t) => {
  const data = await fixture(t);
  data.transcript = transcript("Don't call me again.");
  const client = mockClient();
  await syncProductionCall(config, data, { client });
  const update = client.writes.find(
    (v) => v.dt === "CRM Lead" && v.name === "LEAD-1",
  );
  assert.match(update.values.next_step, /DO NOT CONTACT/);
  assert.equal(update.values.next_action_date, "");
  assert.equal(update.values.last_activity_at, "2026-09-29 05:00:00");
});
test("opt out cancels every outstanding agent task, whoever holds it, and no human ones", async (t) => {
  const data = await fixture(t);
  data.transcript = transcript("Don't call me again.");
  const client = mockClient();
  client.records.set("CRM Task", [
    {
      name: "agent-pending",
      reference_doctype: "CRM Lead",
      reference_docname: "LEAD-1",
      assigned_to: config.crmOwner,
      description: "sudostudy-voice:old:task-0",
      status: "Todo",
    },
    {
      name: "human-pending",
      reference_doctype: "CRM Lead",
      reference_docname: "LEAD-1",
      assigned_to: config.crmOwner,
      description: "Human-created callback",
      status: "Todo",
    },
    {
      name: "other-rep",
      reference_doctype: "CRM Lead",
      reference_docname: "LEAD-1",
      assigned_to: "other@example.test",
      description: "sudostudy-voice:old:task-0",
      status: "Todo",
    },
  ]);
  await syncProductionCall(config, data, { client });
  const canceled = client.writes.filter(
    (v) => v.dt === "CRM Task" && v.name && v.values.status === "Canceled",
  );
  assert.deepEqual(
    canceled.map((v) => v.name),
    ["agent-pending", "other-rep"],
  );
});
test("a committed POST with a lost response is reconciled by marker without another create", async (t) => {
  const data = await fixture(t);
  const client = mockClient();
  const insert = client.insert;
  client.insert = async (dt, values) => {
    const record = await insert(dt, values);
    if (dt === "CRM Task")
      throw Object.assign(Error("response lost"), { unknownOutcome: true });
    return record;
  };
  const result = await syncProductionCall(config, data, { client });
  assert.equal(result.tasks.length, 1);
  // The task is created once despite the lost response.
  assert.equal(
    client.writes.filter((v) => v.dt === "CRM Task" && !v.name).length,
    1,
  );
});
test("opt out survives an attachment failure and blocks the next dial", async (t) => {
  const data = await fixture(t);
  data.transcript = transcript("Don't call me again.");
  const client = mockClient();
  client.upload = async () => {
    throw Error("upload failed");
  };
  await assert.rejects(
    syncProductionCall(config, data, { client }),
    /upload failed/,
  );
  await assert.rejects(
    assertProductionTargetAllowed(config, {}, { client }),
    /blocked/,
  );
});
test("an unrelated temporal clause cannot disable permanent opt out", () => {
  for (const text of [
    "We have exams today. Do not call me.",
    "Today is busy; don't call me again.",
    "Don't call today, and do not call me again.",
  ]) {
    assert.equal(
      mapCallOutcome({}, { transcript: transcript(text) }).suppression,
      "do_not_contact",
      text,
    );
  }
  assert.equal(
    mapCallOutcome(
      { summary: "Later" },
      { transcript: transcript("Don't call me today, call tomorrow.") },
    ).suppression,
    null,
  );
});
test("completed CRM synchronization retries perform zero remote requests or writes", async (t) => {
  const data = await fixture(t);
  const client = mockClient();
  const first = await syncProductionCall(config, data, { client });
  const count = client.writes.length;
  for (const method of ["get", "meta", "list", "insert", "update", "upload"])
    client[method] = async () => {
      throw Error("retry unexpectedly accessed CRM");
    };
  assert.deepEqual(await syncProductionCall(config, data, { client }), first);
  assert.equal(client.writes.length, count);
});
test("an older unfinished call cannot replace a newer next step or activity timestamp", async (t) => {
  const data = await fixture(t);
  const client = mockClient();
  client.get = async () => ({
    name: "LEAD-1",
    phone: config.to,
    last_activity_at: "2026-09-30 10:00:00",
    next_step: "Newer callback",
  });
  await syncProductionCall(config, data, { client });
  assert.equal(client.writes.filter((v) => v.dt === "CRM Lead").length, 0);
});
test("explicit recording recovery repairs only the native call attachment", async (t) => {
  const data = await fixture(t);
  const client = mockClient();
  const missing = { ...data, recordingPath: undefined };
  await syncProductionCall(config, missing, { client });
  const before = client.writes.length;
  client.get = async () => {
    throw Error("must not replay target outcomes");
  };
  const recovered = await syncProductionCall(config, data, { client });
  assert.match(recovered.recording, /private\/files/);
  const recoveryWrites = client.writes.slice(before);
  assert.deepEqual(
    recoveryWrites.map((v) => v.dt),
    ["File", "CRM Call Log"],
  );
  assert.equal(recoveryWrites[1].values.recording_url, recovered.recording);
});

test("spoken email addresses are matched against the recipient's words", async () => {
  const { spokenEmailMatches } = await import("../outcomes.mjs");
  assert.equal(spokenEmailMatches("Uh, Arslan Arshad dot thirty one at gmail dot com", "ArslanArshad.31@gmail.com"), true);
  assert.equal(spokenEmailMatches("jane underscore doe at school dot org dot uk", "jane_doe@school.org.uk"), true);
  assert.equal(spokenEmailMatches("Arslan Arshad dot thirty two at gmail dot com", "ArslanArshad.31@gmail.com"), false);
  assert.equal(spokenEmailMatches("I'd rather not say", "someone@gmail.com"), false);
});

test("stitched phone quotes and repeated spoken words still verify an email action", async () => {
  const { mapCallOutcome, spokenEmailMatches } = await import("../outcomes.mjs");
  const transcript = "recipient: Yes. Okay, please send it to DBIS\nassistant: Okay. Got it. DBIS.\nrecipient: At\nassistant: DBIS.\nrecipient: Yeah, DBIS at, at dbis dot\nassistant: Okay.\nrecipient: edu dot hk";
  assert.equal(spokenEmailMatches("Yeah, DBIS at, at dbis dot edu dot hk", "dbis@dbis.edu.hk"), true);
  const outcome = mapCallOutcome({ summary: "s", actions: [{ type: "email", evidence: "please send it to DBIS At DBIS. Yeah, DBIS at, at dbis dot edu dot hk", details: "d", email: "dbis@dbis.edu.hk" }] }, { transcript, receipt: { status: "completed" } });
  assert.equal(outcome.actions[0].type, "email");
  assert.equal(outcome.actions[0].email, "dbis@dbis.edu.hk");
  const invented = mapCallOutcome({ summary: "s", actions: [{ type: "demo", evidence: "Book me a demo on Friday at ten", details: "d" }] }, { transcript, receipt: { status: "completed" } });
  assert.notEqual(invented.actions[0]?.type, "demo");
});

test("unanswered and seconds-long calls become call-back tasks", async () => {
  const { mapCallOutcome } = await import("../outcomes.mjs");
  assert.equal(mapCallOutcome({ summary: "s", actions: [] }, { transcript: "", receipt: { status: "no-answer" } }).actions[0].type, "callback");
  assert.equal(mapCallOutcome({ summary: "s", actions: [] }, { transcript: "recipient: Hello\nassistant: Hi", receipt: { status: "completed", duration: 11 } }).actions[0].type, "callback");
  assert.equal(mapCallOutcome({ summary: "s", actions: [] }, { transcript: "recipient: Hello\nassistant: Hi", receipt: { status: "completed", duration: 120 } }).actions[0].type, "callback");
});

test("phone call logs play Twilio's MP3; local sessions keep the uploaded file", async () => {
  const { playerRecordingUrl } = await import("../crm.mjs");
  const file = { file_url: "/private/files/x-recording.wav" };
  const sid = "AC" + "a".repeat(32), re = "RE" + "b".repeat(32);
  assert.equal(playerRecordingUrl({ twilioSid: sid }, { recordingSid: re }, file), `https://api.twilio.com/2010-04-01/Accounts/${sid}/Recordings/${re}.mp3`);
  assert.equal(playerRecordingUrl({ twilioSid: sid }, {}, file), file.file_url);
});

test("a school's policy about not calling teachers is not an opt-out", async () => {
  const { mapCallOutcome } = await import("../outcomes.mjs");
  const policy = mapCallOutcome({ summary: "s", actions: [{ type: "email", evidence: "email to our general email address", details: "d", email: "info@gsis.edu.hk" }] }, { transcript: "recipient: according to our policy, we don't call the teachers. We usually email the teachers. So email to our general email address, info at gsis dot edu dot hk", receipt: { status: "completed", duration: 100 } });
  assert.equal(policy.suppression, null);
  assert.equal(policy.actions[0].type, "email");
  assert.equal(mapCallOutcome({ summary: "s", actions: [] }, { transcript: "recipient: Please don't call us again.", receipt: { status: "completed", duration: 30 } }).suppression, "do_not_contact");
});

test("phonetically spelled emails are recognised", async () => {
  const { spokenEmailMatches } = await import("../outcomes.mjs");
  assert.equal(spokenEmailMatches("it's A as in apple, M as in Mary, C as in cat, C as in cat, O as in orange, Y as in yellow, at pasco dot k12 dot fl dot us", "amccoy@pasco.k12.fl.us"), true);
});
