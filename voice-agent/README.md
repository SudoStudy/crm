# Voice agent (Amy)

Calls schools for the CRM. A rep presses **AI call** on a lead or deal; the CRM asks this
service to place the call, shows the conversation live, and receives the recording,
transcript, summary and follow-up tasks.

## Change what Amy says

| File | Used for |
|---|---|
| `context.md` | Every call |
| `context-us.md` | Added for the US and Canada |
| `context-europe.md` | Added for the UK and Europe |
| `CALL_LEARNINGS.md` | What real calls taught us; read it first, add to it after |

## Start a call from a script

```
POST https://sudostudy.z.frappe.cloud/api/method/crm.integrations.ai_calling.api.start_call
Authorization: token <api key>:<api secret>
{"doctype": "CRM Lead", "docname": "CRM-LEAD-2026-00001", "instructions": "optional goal"}
```

Only numbers saved on the record, with a country code, can be called. `get_call` returns progress.

## Set up

1. `fly apps create sudostudy-voice-agent`, then set these secrets: `VOICE_SERVICE_SECRET`
   (32+ random characters), `OPENAI_API_KEY`, `OPENAI_PROJECT_ID`, `OPENAI_WEBHOOK_SECRET`,
   `GEMINI_API_KEY`, `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER`,
   `FRAPPE_API_KEY`, `FRAPPE_API_SECRET`.
2. Point the OpenAI project's webhook (`live.transport.incoming`) at
   `https://sudostudy-voice-agent.fly.dev/openai-webhook`.
3. In GitHub, add the `VOICE_AGENT_FLY_TOKEN` secret and set the variable `VOICE_AGENT_DEPLOY=true`.
4. In the CRM: Settings > Telephony > AI Calling. Add the URL and the same service secret.

Run exactly one machine: a call's state lives in memory. Deploys wait up to five minutes for
live calls to finish.

Tests: `npm test` (no network, no paid calls).
