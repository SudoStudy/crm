import { createHmac, timingSafeEqual } from "node:crypto";

// OpenAI webhooks follow the Standard Webhooks scheme: HMAC-SHA256 over
// "<webhook-id>.<webhook-timestamp>.<raw body>" with the base64 secret after "whsec_".
export function verifyOpenAIWebhook(secret, headers, rawBody, now = Date.now()) {
  const id = headers["webhook-id"], timestamp = headers["webhook-timestamp"], signatures = headers["webhook-signature"];
  if (!secret || !id || !timestamp || !signatures || typeof rawBody !== "string") return false;
  if (Math.abs(now / 1000 - Number(timestamp)) > 300) return false;
  const key = Buffer.from(String(secret).replace(/^whsec_/, ""), "base64");
  const expected = createHmac("sha256", key).update(`${id}.${timestamp}.${rawBody}`).digest();
  return String(signatures).split(" ").some((entry) => {
    const [version, value] = entry.split(",");
    if (version !== "v1" || !value) return false;
    const given = Buffer.from(value, "base64");
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

// Twilio passes X- query parameters on a <Sip> URI through as SIP headers, which
// OpenAI echoes in the live.transport.incoming webhook: that is how a run claims its call.
// Each reconnect after a key press is a new "leg" with its own header, so the webhook can
// accept exactly the leg it is waiting for.
export const sipUri = (config, leg = 0) =>
  `sip:${config.openaiProject}@${config.openaiSipHost || "sip.api.openai.com"};transport=tls;secure=true?X-SudoStudy-Run=${encodeURIComponent(config.runId)}${leg ? `&X-SudoStudy-Leg=${leg}` : ""}`;

const sipHeader = (event, name) =>
  (event?.data?.sip_headers || []).find((h) => String(h?.name || "").toLowerCase() === name)?.value ?? null;
export const runIdFromIncoming = (event) => sipHeader(event, "x-sudostudy-run");
export const legFromIncoming = (event) => Number(sipHeader(event, "x-sudostudy-leg") || 0);

const xml = (value) => String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]);
// Direct bridge with keys: Twilio plays the tones on the school's own line (no conference
// in the audio path), then reconnects the school to a fresh OpenAI session.
export const redirectTwiml = (config, digits, leg) =>
  `<Response><Play digits="w${String(digits).replace(/[^0-9*#]/g, "")}"/><Dial><Sip>${xml(sipUri(config, leg))}</Sip></Dial><Hangup /></Response>`;

export function acceptBody(config, instructions, delegation = { type: "client" }) {
  return {
    session: {
      type: "live",
      // SIP is always direct OpenAI, so strip any gateway prefix.
      model: String(config.model || "gpt-live-1.2").replace(/^openai\//, ""),
      instructions,
      audio: { output: { voice: config.voice || "coral" } },
      delegation,
    },
  };
}

// Conference bridge: the school and OpenAI (over SIP) are two participants in a private
// Twilio conference, so Twilio can still play keypad tones onto the school's line.
export const conferenceName = (config) => `sudostudy-${config.runId}`;
export const conferenceTwiml = (config, escapeXml) =>
  `<Response><Dial><Conference startConferenceOnEnter="true" endConferenceOnExit="true" beep="false" waitUrl="">${escapeXml(conferenceName(config))}</Conference></Dial><Hangup /></Response>`;
export const dtmfTwiml = (digits) => `<Response><Play digits="w${String(digits).replace(/[^0-9*#w]/g, "")}"/></Response>`;
