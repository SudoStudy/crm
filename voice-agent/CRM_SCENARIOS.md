# Call outcomes and Frappe CRM integration

Local sessions and phone calls in the default `test` mode save recordings, transcripts and outcome analysis locally. They perform **zero CRM requests**. An explicitly selected `production` phone call checks the chosen CRM Lead/Deal before dialing, then synchronizes the completed interaction. Existing `next_step`, `next_action_date` and `last_activity_at` fields are updated from the outcome when the call is at least as recent as the target's recorded activity; an opt-out clears the next action date and makes the stop-contacting instruction explicit. The parent task verified the existing CRM identity and merged metadata read-only. No CRM records have been changed while developing these APIs.

## Required production configuration

`CRM_URL` must be the confirmed HTTPS origin of your Frappe CRM site. The user confirmed `https://sudostudy.z.frappe.cloud`; read-only verification confirmed the existing API identity, native schema and site timezone. The ignored local profile stores this site as the current machine’s default; runtime secrets remain in the environment.

Runtime secrets: `CRM_API_KEY` + `CRM_API_SECRET` (parent configuration can accept the existing `FRAPPE_API_KEY` + `FRAPPE_API_SECRET` aliases). Keep these in the approved local secret store and inject at execution time; do not put their resolved values in this repository. Use the assigned rep's API identity and normal Lead/Deal permissions. The implementation never falls back to an administrator when a permission check fails.

Per-call target: `crmDocType` (`CRM Lead` or `CRM Deal`), `crmDocument` (existing document name), and `crmOwner` (rep's Frappe User email). `crmTimezone` should match the CRM site's **System Settings → Time Zone**, expressed as an IANA zone such as `America/Los_Angeles`. Without that setting, the task retains the confirmed UTC time in its description but leaves the native due date empty for human scheduling. No guessed timezone is written into Frappe's timezone-naive Datetime field.

## Scenario map

| Recipient or call result                                                          | CRM activity and next step                                                                                                                                                                                                                                                                                                        |
| --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Completed conversation, no next step                                              | Native outbound CRM Call Log; private recording and transcript; Lead/Deal timeline Comment with summary. No invented follow-up.                                                                                                                                                                                                   |
| “Call me on 2026-10-04 at 15:00 Eastern”, followed by explicit confirmation       | Callback CRM Task assigned to the rep, with native due date converted into the configured CRM site timezone. Confirmation and quoted request retained in task.                                                                                                                                                                    |
| “Call later”, “tomorrow afternoon”, missing timezone/date, unconfirmed suggestion | High-priority human review task to confirm callback details. No invented appointment.                                                                                                                                                                                                                                             |
| “Send me an email”                                                                | Assigned **draft requested email** task, with verified recipient address if explicitly spoken. No email is sent.                                                                                                                                                                                                                  |
| “Book a demo”                                                                     | Demo follow-up task only when date/time/timezone are explicitly confirmed; otherwise human review to agree the details. No external calendar booking.                                                                                                                                                                             |
| Multiple agreed requests                                                          | Separate callback/email/demo tasks, each with the corresponding recipient quote.                                                                                                                                                                                                                                                  |
| “Don't call today; call tomorrow”                                                 | Human review for timing. A temporary scheduling restriction directly qualifying the opt-out phrase is not a permanent opt-out. An unrelated temporal statement such as “We have exams today. Do not call me.” still suppresses contact.                                                                                           |
| “Don't call me again”, “Stop contacting me”, remove/unsubscribe request           | Durable do-not-contact Comment marker for the target and number; set a native/custom do-not-contact Check field when available; cancel outstanding tasks generated by this voice agent and assigned to this rep. Create no follow-up outreach tasks. All later production calls to that target/number are blocked before dialing. |
| Wrong number                                                                      | Number-specific suppression Comment and correction review task. Future dialing is blocked until a human corrects the target and resolves the marker.                                                                                                                                                                              |
| Busy/no answer/canceled/failed                                                    | Native CRM Call Log with accurate telephony status. Transcript attached even when empty. No recording is invented, and no automatic redial is scheduled. Missing/uncertain analysis produces a review task.                                                                                                                       |
| Completed call but recording retrieval failed                                     | Keep the call/transcript and create a recovery review task; rerun synchronization after recording recovery.                                                                                                                                                                                                                       |
| CRM HTTP 403                                                                      | Stop CRM synchronization and retain local artifacts. No credential/role escalation or attribution to an administrator.                                                                                                                                                                                                            |
| POST/upload timeout or unreadable response                                        | Search by durable call SID/step marker. If a committed result cannot be found, retain an `unknown` state in `crm-sync.json`; no blind write retry. Human reconciliation is needed if the outcome stays unknown.                                                                                                                   |
| Retry after confirmed success                                                     | Return the completed local receipt with zero CRM requests or writes. Explicit recovery of a previously missing recording repairs only its private attachment and native Call Log recording URL. Local `crm-sync.json` records completed steps.                                                                                    |

An opt-out wins over earlier callback/email requests in the same conversation. The agent does not automatically cancel unrelated, human-created tasks. The suppression timeline entry tells the rep to review any other scheduled outreach manually. It does not modify CRM schema, claim to disable external mail campaigns, or silently change Lead/Deal sales status.

## APIs prepared

`createCrmClient(config, fetchImpl)` uses the ordinary Frappe REST API with runtime token authentication. It reads merged DocType metadata through `frappe.desk.form.load.getdoctype` before writing, validates required fields/Select options, inserts native `CRM Call Log` / `CRM Task` / `Comment` records, and uploads recordings/transcripts using `upload_file` with `is_private=1`. Private files are attached to the native Call Log; the Lead/Deal timeline links both. The Call Log's `recording_url` is set when that field exists.

`assertProductionTargetAllowed(config, {to})` is the pre-dial gate. It checks target access, requires the destination to match the Lead/Deal phone or mobile number, checks any native/custom do-not-call flag and searches durable number-specific suppression markers within the API identity's normal readable records (including another accessible Lead/Deal with the same number). Test mode returns immediately without opening the CRM client.

`mapCallOutcome(analysis, {transcript, receipt})` validates each action against **recipient** transcript evidence. Assistant claims cannot create tasks. Structured analysis is data, never instructions to run CRM commands. Explicit opt-out phrases are detected even when model analysis fails. Scheduling is deliberately strict in this prototype: evidence must include the explicit ISO date, 24-hour time and timezone, plus confirmation. Natural-language dates are retained in a review task. DST overlaps, gaps and inconsistent offsets are never silently scheduled.

`syncProductionCall(config, {receipt, transcript, recordingPath, analysis, directory})` returns native Call Log/file/task references and stores a private local `crm-sync.json`. It uses an exclusive local synchronization lock, pre-POST lookups and per-step durable markers. A Twilio SID is required. Different CRM targets cannot reuse the same local receipt. No duplicate call is ever placed by synchronization.

The analysis shape is:

```js
{
  summary: "A factual conversation summary",
  actions: [{
    type: "callback", // email, demo, human_review, do_not_contact, wrong_number
    evidence: "Exact recipient quote",
    details: "Requested next step",
    dueAt: "2026-10-04T19:00:00Z", // only when explicitly confirmed
    timezone: "America/New_York",
    dateEvidence: "2026-10-04 at 15:00",
    timezoneEvidence: "Eastern",
    confirmationEvidence: "Yes, confirmed.",
    email: "recipient@example.com" // only for an explicitly spoken address
  }]
}
```

## Deployment checks still needed

Read-only verification identified API user `arslan@sudostudy.com`, native Incoming/Outgoing call types, native task Todo/Canceled states, existing Lead/Deal next-step/activity fields and CRM site timezone `America/Los_Angeles`. No native DNC Check field exists, so the suppression Comment is the durable gate. Confirm the intended CRM origin and target document, verify private recording player permissions, then exercise one explicitly authorized synthetic production call against a test Lead/Deal. No production call or CRM write has been exercised against the live site.

## Primary references

- [Frappe REST API](https://docs.frappe.io/framework/user/en/api/rest): document REST operations, token authentication and file upload.
- [Official CRM Call Log schema](https://github.com/frappe/crm/blob/develop/crm/fcrm/doctype/crm_call_log/crm_call_log.json): native `id`, numbers, Outgoing type, recording URL and reference links.
- [Official CRM Task schema](https://github.com/frappe/crm/blob/develop/crm/fcrm/doctype/crm_task/crm_task.json): assigned User, due Datetime, reference links and Todo/Canceled states.
- [Official Frappe merged metadata loader](https://github.com/frappe/frappe/blob/develop/frappe/desk/form/load.py): `getdoctype` returns merged form metadata.
- Repository runbook: `docs/business/sales/run/frappe-crm.md`, including the locally customized Call Log notes field.
