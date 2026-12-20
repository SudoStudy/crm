import Fastify from "fastify";
import formbody from "@fastify/formbody";
import websocket from "@fastify/websocket";
import WebSocket from "ws";
import twilio from "twilio";
import { mkdir, writeFile, rename, access } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import {
  loadConfig,
  loadBrief,
  loadRegion,
  buildSession,
  buildCallOptions,
  help,
  agentNameFor,
  personalizeBrief,
} from "./config.mjs";
import { createElevenLabsSocketClass } from "./elevenlabs-live.mjs";
import { createGeminiSocketClass } from "./gemini-live.mjs";
import { analyzeCall } from "./analysis.mjs";
import { createRunLogger } from "./run-log.mjs";
import { SilenceMonitor } from "./silence.mjs";
import { createBackend, Transcript } from "./backend.mjs";
import { verifyOpenAIWebhook, runIdFromIncoming, legFromIncoming, acceptBody, sipUri, conferenceName, dtmfTwiml, redirectTwiml } from "./sip.mjs";
import { looksLikeMenu, looksLikeHuman, chooseMenuKey, chooseSpokenOption, dtmfMulaw, dtmfWav, looksLikeVoicemail, looksLikeNotASchool, looksLikeNotInService, looksLikeUnreachable, looksLikeClosed } from "./ivr.mjs";
import { localeInstructions, schoolRegion } from "./locale.mjs";

const terminal = new Set([
  "completed",
  "failed",
  "busy",
  "no-answer",
  "canceled",
]);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Transient model errors (429/5xx, truncated JSON) should not turn a real call into a bare review task.
export async function withAnalysisRetry(run, log, attempts = 3) {
  for (let attempt = 1; ; attempt++) {
    try { return await run(); }
    catch (error) {
      log?.write("analysis.retry", { attempt, reason: error.message });
      if (attempt >= attempts) throw error;
      await new Promise(resolve => setTimeout(resolve, 1500 * attempt));
    }
  }
}

export async function createPrototype(config, brief, injections = {}) {
  const client =
    injections.client ?? twilio(config.twilioSid, config.twilioToken);
  const Socket = injections.WebSocketClass ?? (config.voiceProvider === "gemini" ? createGeminiSocketClass(config, brief) : config.voiceProvider === "elevenlabs" ? createElevenLabsSocketClass(config, brief) : WebSocket);
  const fetchImpl = injections.fetchImpl ?? fetch;
  const answer = injections.backend ?? createBackend(config, brief);
  const transcript = new Transcript();
  const directory = path.resolve(config.outputDir, config.runId);
  const log = createRunLogger(directory);
  const audioTotals = { inputBytes: 0, outputBytes: 0, inputChunks: 0, outputChunks: 0 };
  const app = Fastify({ logger: false, bodyLimit: 64 * 1024 });
  await app.register(formbody);
  await app.register(websocket);
  let sid = config.recoverCallSid ?? null;
  let candidateSid = null;
  let phase = sid ? "recovering" : "prepared";
  let callStatus = null;
  let statusSequence = -1;
  let mediaAccepted = false;
  let aiFinalized = false;
  let recordingSid = null;
  let recordingSaved = false;
  let closed = false;
  let fatal = null;
  // What the call itself established (dead number, closed office, voicemail left), for the CRM.
  let systemOutcome = null;
  let bridge = null;
  let relay = null, relayReady = Promise.resolve();
  let usage = null;
  let voiceFinalizationSource = null;
  let mediaSignatureFormat = null;
  let streamFailed = false;
  let crm = null;
  let analysis = null;
  let duration = null, startedAt = null, endedAt = null;
  let settleAI = Promise.resolve();
  let watchdog;
  const receipt = () => ({
    runId: config.runId,
    mode: config.mode || "test",
    to: config.to,
    from: config.from,
    contact: config.contact,
    school: config.school,
    crmDocType: config.crmDocType,
    crmDocument: config.crmDocument,
    crmOwner: config.crmOwner,
    crm,
    callSid: sid,
    status: callStatus,
    phase,
    recordingSid,
    recordingSaved,
    backend: config.backend,
    model: config.model,
    voiceProvider: config.voiceProvider || "openai",
    voiceFinalizationSource,
    mediaSignatureFormat,
    streamFailed,
    usage,
    voiceFinalized: mediaAccepted ? aiFinalized : null,
    createdAt,
    duration, startedAt, endedAt,
    error: fatal,
    systemOutcome,
  });
  const createdAt = new Date().toISOString();
  async function save(name, value) {
    const file = path.join(directory, name);
    const tmp = `${file}.tmp`;
    await writeFile(tmp, value, { mode: 0o600 });
    await rename(tmp, file);
  }
  async function persist() {
    await save("call.json", JSON.stringify(receipt(), null, 2) + "\n");
    await save(
      "transcript.json",
      JSON.stringify(transcript.rows, null, 2) + "\n",
    );
    await save("transcript.txt", transcript.render());
  }
  function authentic(request, media = false) {
    const signature = request.headers["x-twilio-signature"];
    if (typeof signature !== "string") return false;
    const url = config.publicUrl.replace(/\/$/, "") + request.raw.url;
    const params = request.method === "POST" ? (request.body ?? {}) : {};
    // Twilio Voice WSS signatures can include a canonical trailing slash.
    // All variants retain this configured origin/path and require the real HMAC.
    const variants = media ? [url.replace(/^https:/, "wss:"), url.replace(/^https:/, "wss:") + "/", url, url + "/"] : [url];
    for (const candidate of variants) {
      if (!twilio.validateRequest(config.twilioToken, signature, candidate, params)) continue;
      if (media) mediaSignatureFormat = candidate.startsWith("wss:") ? "wss" : "https";
      return true;
    }
    return false;
  }
  function bound(value) {
    if (!/^CA[a-fA-F0-9]{32}$/.test(value ?? "")) return false;
    if (sid) return sid === value;
    if (phase !== "dialing") return false;
    if (candidateSid && candidateSid !== value) return false;
    candidateSid = value;
    return true;
  }
  app.get("/health", async () => ({ ok: true }));
  app.post("/status", async (request, reply) => {
    if (!authentic(request))
      return reply.code(403).send({ error: "Invalid signature" });
    if (!bound(request.body.CallSid))
      return reply.code(409).send({ error: "Unknown call" });
    const sequence = Number(request.body.SequenceNumber);
    if (
      !terminal.has(callStatus) &&
      (!Number.isFinite(sequence) || sequence >= statusSequence)
    ) {
      callStatus = request.body.CallStatus;
      log.write("call.status", { status: callStatus, source: "callback" });
      // Join OpenAI while the school's phone rings, so Amy hears their first "hello".
      if (callStatus === "ringing" || callStatus === "in-progress") void joinOpenAI();
      if (callStatus === "in-progress") answeredAt ??= Date.now();
      if (Number.isFinite(sequence)) statusSequence = sequence;
    }
    return reply.code(204).send();
  });
  app.post("/recording", async (request, reply) => {
    if (!authentic(request))
      return reply.code(403).send({ error: "Invalid signature" });
    if (!bound(request.body.CallSid))
      return reply.code(409).send({ error: "Unknown call" });
    if (
      request.body.RecordingStatus === "completed" &&
      /^RE[a-fA-F0-9]{32}$/.test(request.body.RecordingSid ?? "")
    )
      recordingSid = request.body.RecordingSid;
    return reply.code(204).send();
  });
  app.post("/stream-status", async (request, reply) => {
    if (!authentic(request)) return reply.code(403).send();
    if (!bound(request.body.CallSid)) return reply.code(409).send();
    if (request.body.StreamEvent === "stream-error") {
      streamFailed = true;
      log.write("stream.error", { reason: "Twilio media connection failed" });
      fatal = "Twilio could not connect the voice stream. Check the signed WebSocket endpoint before retrying.";
    }
    return reply.code(204).send();
  });
  if (config.transport === "sip") {
    // The webhook signature covers the exact bytes, so keep JSON bodies raw.
    app.removeContentTypeParser("application/json");
    app.addContentTypeParser("application/json", { parseAs: "string" }, (_, body, done) => done(null, body));
    const AFTER_MENU = "This call has already been through the school's phone menu and a key was pressed, so ignore the rule about waiting to be told to open. Next you may hear another recording, hold music or a live person. Stay completely silent for recordings, hold music and menus. The moment a live person speaks, reply straight away with your opening, as you would to anyone answering the phone.";
    // Same handler whether OpenAI calls this server directly or via the stable relay.
    async function handleOpenAIWebhook(headers, raw) {
      if (!verifyOpenAIWebhook(config.openaiWebhookSecret, headers, raw)) return [401];
      let event;
      try { event = JSON.parse(raw); } catch { return [400]; }
      if (event.type !== "live.transport.incoming") return [200, { ok: true }];
      // Other runs (or other callers) share the project webhook; only claim our own call,
      // and after the first leg only the reconnect we asked for with a key press.
      const leg = legFromIncoming(event);
      if (runIdFromIncoming(event) !== config.runId || leg !== (mediaAccepted ? handoffLeg : 0)) return [200, { ignored: true }];
      const sessionId = String(event.data?.session_id || "");
      if (!/^[A-Za-z0-9_-]{4,128}$/.test(sessionId)) return [400];
      const response = await fetchImpl(`https://api.openai.com/v1/live/sessions/${sessionId}/accept`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.openaiKey}`,
          "Content-Type": "application/json",
          ...(config.openaiProject ? { "OpenAI-Project": config.openaiProject } : {}),
        },
        body: JSON.stringify((() => { const session = buildSession(config, brief).session; return acceptBody(config, leg ? `${session.instructions}\n\n${AFTER_MENU}` : session.instructions, session.delegation); })()),
        signal: AbortSignal.timeout(10000),
      }).catch(() => null);
      if (!response?.ok) {
        let message = null;
        try { message = String((await response?.json())?.error?.message || "").slice(0, 300); } catch {}
        log.write("sip.accept_failed", { status: response?.status ?? null, message });
        fatal ??= "OpenAI did not accept the SIP call.";
        void endCall();
        return [502];
      }
      log.write("sip.accepted", { sessionId, leg });
      if (leg) handoffLeg = null;
      runVoice({ readyState: 1, send() {}, close() {}, on() {} }, { sessionId, leg });
      return [200, { accepted: true }];
    }
    app.post("/openai-webhook", async (request, reply) => {
      const [status, body] = await handleOpenAIWebhook(request.headers, typeof request.body === "string" ? request.body : "");
      return body ? reply.code(status).send(body) : reply.code(status).send();
    });
    if (config.webhookRelay) {
      relay = new (injections.RelaySocketClass ?? WebSocket)(config.webhookRelay, { headers: { Authorization: `Bearer ${config.relayToken}` } });
      relayReady = new Promise((resolve) => {
        relay.once("open", resolve);
        relay.once("error", resolve);
        setTimeout(resolve, 8000).unref?.();
      });
      relay.on("open", () => log.write("relay.connected"));
      relay.on("error", () => log.write("relay.error"));
      relay.on("message", async (data) => {
        try {
          const { headers, body } = JSON.parse(data.toString());
          const [status] = await handleOpenAIWebhook(headers || {}, String(body || ""));
          if (status !== 200) log.write("relay.rejected", { status });
        } catch { log.write("relay.rejected", { status: 400 }); }
      });
    }
  }
  // Conference bridge: once the school answers, dial OpenAI into the same conference.
  const conferencing = config.transport === "sip" && config.sipBridge === "conference";
  const cantonese = String(config.to || "").startsWith("+852");
  const us = schoolRegion(config.to) === "us";
  // Direct bridge: menu state survives the reconnect that follows each key press.
  let sipLeg = 0, handoffLeg = null, carried = null;
  const dtmfToken = randomUUID();
  let openaiJoined = false, openaiParticipant = null, conferenceSid = null, answeredAt = null;
  // While a phone menu plays, mute Amy's line so nothing she says reaches the school.
  let agentMuted = false;
  async function muteAgent(muted) {
    if (!conferencing || !openaiParticipant || agentMuted === muted) return;
    agentMuted = muted;
    try {
      if (!conferenceSid) {
        const [live] = await client.conferences.list({ friendlyName: conferenceName(config), status: "in-progress", limit: 1 });
        conferenceSid = live?.sid || null;
      }
      if (conferenceSid) { await client.conferences(conferenceSid).participants(openaiParticipant).update({ muted }); log.write(muted ? "agent.muted" : "agent.unmuted"); }
    } catch (error) { log.write("agent.mute_failed", { reason: String(error?.message || error).slice(0, 120) }); }
  }
  async function joinOpenAI() {
    if (!conferencing || openaiJoined || !sid) return;
    openaiJoined = true;
    try {
      const participant = await client.conferences(conferenceName(config)).participants.create({
        from: config.from, to: sipUri(config), beep: false, earlyMedia: false, endConferenceOnExit: true,
      });
      openaiParticipant = participant.callSid;
      log.write("conference.openai_joined", { participant: participant.callSid });
    } catch (error) {
      log.write("conference.openai_failed", { reason: String(error?.message || error).slice(0, 160) });
      fatal ??= "Could not add OpenAI to the call conference.";
      void endCall();
    }
  }
  // Keypad tones onto the school's line only (a participant announcement).
  async function playDigitsToSchool(digits) {
    // Creating a participant accepts the conference name; updating one needs its SID.
    if (!conferenceSid) {
      const [live] = await client.conferences.list({ friendlyName: conferenceName(config), status: "in-progress", limit: 1 });
      if (!live?.sid) throw new Error("conference not found");
      conferenceSid = live.sid;
    }
    await client.conferences(conferenceSid).participants(sid).update({
      announceUrl: `${config.publicUrl}/dtmf.wav?digits=${encodeURIComponent(digits)}&token=${dtmfToken}`,
      announceMethod: "GET",
    });
  }
  app.get("/dtmf.wav", async (request, reply) => {
    if (request.query.token !== dtmfToken) return reply.code(403).send();
    const digits = String(request.query.digits || "").replace(/[^0-9*#]/g, "").slice(0, 6);
    log.write("ivr.tones_fetched", { digits, format: "wav" });
    return reply.type("audio/wav").send(dtmfWav(digits));
  });
  app.get("/dtmf", async (request, reply) => {
    if (request.query.token !== dtmfToken) return reply.code(403).send();
    log.write("ivr.tones_fetched", { digits: String(request.query.digits || "").slice(0, 6) });
    return reply.type("text/xml").send(dtmfTwiml(request.query.digits));
  });
  async function endCall() {
    if (!sid || terminal.has(callStatus)) return;
    try {
      const current = await client.calls(sid).fetch();
      if (current.accountSid !== config.twilioSid)
        throw new Error("wrong account");
      if (!terminal.has(current.status))
        await client.calls(sid).update({
          status: ["queued", "initiated", "ringing"].includes(current.status)
            ? "canceled"
            : "completed",
        });
    } catch {
      fatal ??= "Could not confirm call termination; check Twilio call status.";
    }
  }
  app.get(
    "/media",
    {
      websocket: true,
      preValidation: async (request, reply) => {
        if (!authentic(request, true))
          reply.code(403).send({ error: "Invalid signature" });
      },
    },
    (peer) => runVoice(peer, null),
  );
  // One conversation, two transports. Stream: Twilio relays audio through this server.
  // SIP: OpenAI terminates the call audio itself; this server only holds the sideband
  // (transcripts, cues, delegation), so there is no audio on `peer`.
  function runVoice(peer, sip) {
      if (mediaAccepted && !sip?.leg) {
        peer.close();
        return;
      }
      mediaAccepted = true;
      log.write(sip ? "sip.sideband" : "stream.connected", sip ? { sessionId: sip.sessionId } : { signatureFormat: mediaSignatureFormat });
      let streamSid;
      let ai;
      let ready = false;
      let openingSent = false, openingTimer;
      const sendOpening = () => {
        if (openingSent || closing || inMenu || voicemail) return;
        // With an early-joined conference, the fallback opening counts from the answer, not the ringing.
        if (conferencing && sid && !closing && (!answeredAt || Date.now() - answeredAt < (config.answerGraceMs ?? 2500))) {
          openingTimer = setTimeout(sendOpening, 500);
          return;
        }
        openingSent = true;
        clearTimeout(openingTimer);
        log.write("opening.sent");
        send({
          type: "session.instructions.append",
          event_id: randomUUID(),
          delegation_id: null,
          content: `The call is connected and the line is quiet: speak first, right now. Say this opening exactly and in full${cantonese ? ", in natural Hong Kong Cantonese" : ""}: "${brief.opening}" If they start talking over you, stop and let them finish, then carry on naturally. Then pause and listen.`,
        });
      };
      let queue = [];
      let queuedSamples = 0, queuedMs = 0;
      let pace;
      let outgoing = [];
      let audioCarry = Buffer.alloc(0);
      let closeTimer;
      let recipientText = "";
      // Phone menus and voicemail: the system, not the model, presses keys; the model
      // stays silent until a person greets, and leaves one message on voicemail.
      let handingOff = false, menuText = "", menuPresses = 0, menuFallback, menuStartedAt = null, lastPressAt = null, spokeSincePress = true, speakCue, inMenu = false, voicemail = false, assistantText = "", hangupTimer, closedTimer, sayOptionUntil = 0, goodbyeHangup;
      const system = (content) => send({ type: "session.instructions.append", event_id: randomUUID(), delegation_id: null, content });
      if (sip?.leg && carried) {
        // A reconnect after a key press: still in the phone tree until a person speaks.
        ({ menuPresses, lastPressAt, menuStartedAt } = carried);
        inMenu = true; openingSent = true; spokeSincePress = false;
      }
      function pressKeys(digits, why) {
        // Never send tones once a person is on the line (or before any menu was detected).
        if (!inMenu) { log.write("ivr.press_blocked", { digits, why: String(why).slice(0, 60) }); return false; }
        // The model's tool call and the code backstop can race: one press per menu prompt.
        if (lastPressAt && Date.now() - lastPressAt < 4000) { log.write("ivr.press_skipped", { digits, why: String(why).slice(0, 60) }); return true; }
        lastPressAt = Date.now();
        if (sip && conferencing) {
          menuPresses++;
          menuText = "";
          log.write("ivr.pressed", { digits, why: String(why).slice(0, 60), via: "conference" });
          playDigitsToSchool(digits).catch((error) => log.write("ivr.press_failed", { reason: String(error?.message || error).slice(0, 160) }));
          // Waiting for a caption of the person's "hello" costs seconds, and an appended
          // instruction never makes the model speak by itself. So unmute once the tones have
          // played and brief Amy now, during the transfer: she answers the person on her own
          // natural turn. A new menu prompt mutes her again straight away.
          openingSent = true; spokeSincePress = false;
          setTimeout(() => {
            if (closing || voicemail) return;
            void muteAgent(false);
            system("SYSTEM: a key was just pressed. Next you may hear another recording, hold music or a live person. Stay completely silent for recordings, hold music and menus. The moment a live person greets you, reply straight away with your opening, as you would to anyone answering the phone.");
          }, 1500);
          return true;
        }
        if (sip) {
          // Direct bridge: Twilio plays the tones on the school's line and reconnects it to a
          // fresh OpenAI session. Nobody has spoken to Amy yet, so nothing is lost; this
          // session ends when Twilio drops its leg, and that is not the end of the call.
          menuPresses++;
          menuText = "";
          handingOff = true;
          handoffLeg = ++sipLeg;
          carried = { menuPresses, lastPressAt, menuStartedAt };
          log.write("ivr.pressed", { digits, why: String(why).slice(0, 60), via: "redirect", leg: sipLeg });
          client.calls(sid).update({ twiml: redirectTwiml(config, digits, sipLeg) }).then(() => {
            // Retire the old session even if OpenAI never reports it closed, so its timers
            // (dead air, nudges) can't end the call later.
            setTimeout(cleanup, 3000).unref?.();
          }).catch((error) => {
            handingOff = false; handoffLeg = null;
            log.write("ivr.press_failed", { reason: String(error?.message || error).slice(0, 160) });
          });
          return true;
        }
        const tones = dtmfMulaw(digits);
        for (let offset = 0; offset < tones.length; offset += 160) outgoing.push(tones.subarray(offset, offset + 160).toString("base64"));
        menuPresses++;
        menuText = "";
        log.write("ivr.pressed", { digits, why: String(why).slice(0, 60) });
        return true;
      }
      function personAnswered() {
        openingSent = true;
        void muteAgent(false);
        // Amy normally answers on her own; only nudge if she is still silent.
        clearTimeout(speakCue);
        speakCue = setTimeout(() => {
          if (closing || spokeSincePress) return;
          log.write("opening.nudged");
          system("SYSTEM: a real person has answered and is waiting. Greet them now with your opening.");
        }, config.speakCueMs ?? 700);
      }
      function onRecipientText(delta) {
        menuText += delta;
        // Recordings that settle the call before anyone talks to Amy.
        // Only before any menu: "the extension you dialed is not in service" is not the main line.
        if (!assistantText.trim() && !systemOutcome && !inMenu && !menuPresses) {
          if (looksLikeNotInService(menuText)) {
            systemOutcome = { type: "not_in_service", evidence: menuText.slice(-200) };
            log.write("call.not_in_service");
            void endCall();
            return;
          }
          if (looksLikeUnreachable(menuText)) {
            systemOutcome = { type: "unreachable", evidence: menuText.slice(-200) };
            log.write("call.unreachable");
            void endCall();
            return;
          }
          // Decide only once the announcement has finished: "If school is closed due to
          // weather, press 5" is a menu, and its option arrives after "closed".
          clearTimeout(closedTimer);
          if (looksLikeClosed(menuText))
            closedTimer = setTimeout(() => {
              if (closing || systemOutcome || inMenu || menuPresses || assistantText.trim() || looksLikeMenu(menuText) || /\bif\b[^.?!]{0,60}\bclosed\b/i.test(menuText) || /\b(?:hold|connect(?:ing)? you|transfer)/i.test(menuText)) return;
              systemOutcome = { type: "closed", evidence: menuText.slice(-200) };
              log.write("call.office_closed");
              void endCall();
            }, config.menuQuietMs ?? 1500);
        }
        // A greeting during a hold may be a person or the start of a voicemail greeting;
        // the hold only ends once Amy has answered it (see the output transcript handler).
        if (onHold && !inMenu && looksLikeHuman(menuText)) greetedOnHold = true;
        amyTurn = "";
        // They're still talking after Amy's goodbye (not just "bye" back): keep the call open.
        if (goodbyeHangup && !/^\s*(?:ok(?:ay)?|thanks?(?: you)?|bye|goodbye|you too|cheers|[,.!\s])*$/i.test(menuText)) { clearTimeout(goodbyeHangup); goodbyeHangup = null; }
        const choice = looksLikeMenu(menuText) ? chooseMenuKey(menuText, { cantonese, us }) : null;
        // A menu with a usable option beats a voicemail match: captions of bilingual menus
        // sometimes start with "please leave a message".
        if (voicemail && choice && !menuPresses && !assistantText.trim()) {
          voicemail = false;
          log.write("voicemail.was_menu");
        }
        // Only a greeting before anyone has talked to Amy is a voicemail: a receptionist
        // offering to "take a message" mid-conversation is not.
        // After a transfer ("I'll hold") a voicemail greeting can come mid-call: re-arm.
        if (!voicemail && !choice && (!assistantText.trim() || onHold) && looksLikeVoicemail(menuText)) {
          voicemail = true; inMenu = false;
          clearTimeout(openingTimer); openingSent = true;
          silence?.stop();
          log.write("voicemail.detected");
          void muteAgent(false);
          system("SYSTEM: this is a voicemail greeting, not a person. Stay silent until the greeting and beep finish, then leave the single voicemail message described in your instructions, end with 'bye for now', and stop.");
          return;
        }
        if (voicemail) return;
        if (looksLikeMenu(menuText) && looksLikeNotASchool(menuText)) {
          log.write("call.wrong_number");
          fatal ??= "The number reached a business phone menu, not a school: fix the phone number on the CRM record.";
          systemOutcome = { type: "wrong_number", evidence: menuText.slice(-200) };
          void endCall();
          return;
        }
        if (looksLikeMenu(menuText) || ((inMenu || !assistantText.trim()) && chooseSpokenOption(menuText))) {
          if (!inMenu) {
            inMenu = true;
            clearTimeout(openingTimer);
            silence?.stop();
            log.write("ivr.detected");
            void muteAgent(true);
            system("SYSTEM: an automated phone menu is playing. Say nothing out loud and never say tool names or key numbers. When the menu pauses, hand off to your backend so it can press the right key. Speak only when a real person greets you.");
          } else void muteAgent(true);
          menuStartedAt ??= Date.now();
          // A menu that loops with nobody answering is not worth six minutes.
          if (Date.now() - menuStartedAt > (config.menuMaxMs ?? 75000)) { log.write("ivr.gave_up"); systemOutcome ??= { type: "menu_gave_up", evidence: menuText.slice(-200) }; void endCall(); return; }
          // Menus that repeat never go quiet: once the options have played for a while, press.
          if (choice && menuPresses < 3 && Date.now() - (lastPressAt ?? menuStartedAt) > (config.menuEagerMs ?? 15000)) {
            clearTimeout(menuFallback);
            pressKeys(choice.digit, `${choice.label} (repeating menu)`);
            return;
          }
          // Key presses are a tool call (model delegates to press_keys). Backstop: when the
          // menu pauses and no press has arrived, the code picks the option; with no usable
          // option and nothing pressed yet, let Amy speak again (maybe a person is there).
          clearTimeout(menuFallback);
          const pressesBefore = menuPresses;
          menuFallback = setTimeout(() => {
            if (!inMenu || menuPresses !== pressesBefore) return;
            const pick = chooseMenuKey(menuText, { cantonese, us });
            const spoken = !pick && chooseSpokenOption(menuText);
            if (pick && menuPresses < 3) pressKeys(pick.digit, `${pick.label} (backstop)`);
            else if (spoken && menuPresses < 3) {
              // Speech menus ("say 'front office'"): Amy says just the option, then waits again.
              // Waiting on a transfer now, like a hold: a voicemail greeting next must still count.
              menuPresses++; lastPressAt = Date.now(); menuText = ""; spokeSincePress = false; onHold = true; greetedOnHold = false;
              log.write("ivr.spoke", { phrase: spoken.phrase });
              // Stream transport drops Amy's audio during menus: let this one answer through.
              sayOptionUntil = Date.now() + 5000;
              void muteAgent(false);
              system(`SYSTEM: this phone menu takes spoken answers. Say only "${spoken.phrase}", clearly, nothing else, then stay silent until a real person greets you.`);
            }
            else if (!menuPresses) { inMenu = false; menuText = ""; log.write("ivr.timeout"); void muteAgent(false); }
          }, (config.menuQuietMs ?? 1500) + 1500);
        } else if (inMenu && menuPresses && !looksLikeHuman(menuText) && menuText.trim() && !/hold|transfer|connect|please wait/i.test(menuText)) {
          // Speech after a press that is neither a menu nor a recognised greeting (another
          // language, a bare name): if it stops and no menu follows, treat it as a person.
          clearTimeout(menuFallback);
          menuFallback = setTimeout(() => {
            if (!inMenu || looksLikeMenu(menuText)) return;
            inMenu = false; menuText = "";
            if (onHold) greetedOnHold = true;
            log.write("ivr.human", { fallback: true });
            personAnswered();
          }, config.menuQuietMs ?? 1500);
        } else if (inMenu && menuPresses && looksLikeHuman(menuText)) {
          // A person picked up after the menu: greet them normally.
          inMenu = false; menuText = ""; clearTimeout(menuFallback);
          // After a spoken option we were waiting on a transfer: this greeting ends that wait once Amy answers.
          if (onHold) greetedOnHold = true;
          log.write("ivr.human");
          personAnswered();
        }
      }
      let goodbyeTimer;
      let closing = false;
      let settled;
      settleAI = new Promise((resolve) => {
        settled = resolve;
      });
      const abort = new AbortController();
      function send(event) {
        if (ai?.readyState === 1) ai.send(JSON.stringify(event));
      }
      const silence = config.voiceProvider === "elevenlabs" || sip ? null : new SilenceMonitor({
        inputFormat: "mulaw8", holdMs: config.maxSeconds * 1000,
        onNudge: number => { if (ready && !closing) send({ type: "session.instructions.append", delegation_id: null, content: `System silence cue ${number}/2: nobody has replied. If this is cue 1, ask only 'Still there?' If this is cue 2, say 'I'll let you go. Thanks,' and end the conversation. Do not repeat the opening or pitch, and do not invent a recipient reply.` }); },
        onExhausted: () => void endCall(),
      });
      // SIP has no silence monitor: end calls where nobody has said anything for a minute
      // (a menu waiting for input, a ringing extension). Holds get longer.
      let lastHeardAt = Date.now(), onHold = false, greetedOnHold = false, amyTurn = "";
      const deadAir = sip ? setInterval(() => {
        if (closing) return clearInterval(deadAir);
        if (Date.now() - lastHeardAt > (onHold ? config.holdMaxMs ?? 180000 : config.deadAirMs ?? 60000)) {
          clearInterval(deadAir);
          log.write("call.dead_air", { onHold });
          systemOutcome ??= { type: "dead_air", evidence: "" };
          void endCall();
        }
      }, 5000) : null;
      deadAir?.unref?.();
      function fail(detail = "unspecified") {
        if (handingOff) { log.write("voice.handoff_error", { detail }); return cleanup(); }
        silence?.stop();
        fatal ??= "Voice connection failed.";
        log.write("voice.error", { reason: "Voice connection failed", detail });
        abort.abort();
        clearInterval(pace);
        clearTimeout(goodbyeTimer);
        clearTimeout(closeTimer);
        if (ai?.readyState === 0 && ai.terminate) ai.terminate();
        else ai?.close();
        settled();
        peer.close();
        void endCall();
      }
      function cleanup() {
        if (closing) return;
        closing = true;
        silence?.stop();
        abort.abort();
        peer.close();
        clearInterval(pace);
        clearTimeout(goodbyeTimer);
        queue = [];
        outgoing = [];
        audioCarry = Buffer.alloc(0);
        if (ai?.readyState === 1) {
          send({ type: "session.close" });
          closeTimer = setTimeout(() => {
            ai.close();
            settled();
          }, 15000);
          closeTimer.unref?.();
        } else {
          if (ai?.readyState === 0 && ai.terminate) ai.terminate();
          else ai?.close();
          settled();
        }
      }
      bridge = { close: cleanup };

      function connectVoice() {
          ai = new Socket(
            sip ? `https://api.openai.com/v1/live/sessions/${sip.sessionId}/attach`.replace(/^https:/, "wss:") : (config.voiceUrl || "wss://api.openai.com/v1/live/sessions"),
            {
              headers: {
                Authorization: `Bearer ${sip ? config.openaiKey : (config.voiceKey || config.openaiKey)}`,
                ...(sip && config.openaiProject ? { "OpenAI-Project": config.openaiProject } : {}),
                "User-Agent": "sudostudy-voice-agent/1.0",
              },
            },
          );
          ai.on("open", () => {
            if (abort.signal.aborted || closing) {
              ai.close();
              settled();
              return;
            }
            // The SIP session was configured on accept; attaching must not start another.
            if (sip) sessionStarted();
            else send(buildSession(config, brief));
          });
          ai.on("error", fail);
          // Diagnostics: the SIP sideband has gone silent mid-call while the audio carried on.
          // Log when it does, and whether the socket still answers pings.
          let lastEventAt = Date.now(), lastPongAt = Date.now(), quietLogged = false;
          ai.on("message", () => { lastEventAt = Date.now(); quietLogged = false; });
          ai.on("pong", () => { lastPongAt = Date.now(); });
          const sideband = sip ? setInterval(() => {
            if (closing || ai.readyState !== 1) return clearInterval(sideband);
            if (typeof ai.ping === "function") ai.ping();
            if (!quietLogged && Date.now() - lastEventAt > 15000) {
              quietLogged = true;
              log.write("voice.sideband_quiet", { quietMs: Date.now() - lastEventAt, pongAgeMs: Date.now() - lastPongAt });
            }
          }, 5000) : null;
          sideband?.unref?.();
          ai.on("close", (code) => {
            settled();
            clearTimeout(closeTimer);
            if (!abort.signal.aborted) fail(`voice socket closed (${code})`);
          });
          ai.on("message", async (rawAI) => {
            let ev;
            try {
              ev = JSON.parse(rawAI.toString());
            } catch {
              return fail("invalid provider JSON");
            }
            if (abort.signal.aborted && ev.type !== "session.closed") return;
            transcript.append(ev);
            if (ev.type === "session.input_transcript.delta" || ev.type === "session.output_transcript.delta") log.write("transcript.caption", { speaker: ev.type === "session.input_transcript.delta" ? "recipient" : "assistant", characters: ev.delta?.length || 0 });
            if (ev.type === "session.output_transcript.delta") {
              recipientText = "";
              // The model already answered the greeting on its own: don't cue a second opening.
              if (!openingSent && !inMenu) { openingSent = true; clearTimeout(openingTimer); log.write("opening.self_started"); }
              assistantText = (assistantText + (ev.delta || "")).slice(-200);
              // Each of Amy's turns starts a fresh read of what the other side says next.
              if (!inMenu && !voicemail) menuText = "";
              lastHeardAt = Date.now();
              spokeSincePress = true;
              amyTurn += ev.delta || "";
              // Amy said goodbye: hang up once it has played, unless they keep talking.
              if (!voicemail && !inMenu && /\b(?:bye(?:[- ]bye)?(?: for now)?|goodbye|have a (?:great|good|lovely|nice|wonderful) (?:day|afternoon|morning|evening|one|week)|take care)\b[.!,\s]*$/i.test(amyTurn.trim())) {
                clearTimeout(goodbyeHangup);
                // Stream calls queue audio ahead of playback (20 ms per frame): wait until it has played.
                const hangUpAfterPlayback = () => {
                  if (outgoing.length) { goodbyeHangup = setTimeout(hangUpAfterPlayback, outgoing.length * 20 + 500); return; }
                  log.write("call.goodbye_hangup");
                  void endCall();
                };
                goodbyeHangup = setTimeout(hangUpAfterPlayback, config.goodbyeHangupMs ?? 3000);
              }
              if (/\bI'?ll hold\b/i.test(assistantText.slice(-40))) { onHold = true; greetedOnHold = false; }
              // Amy is talking to the person who picked up: a later "not available" is them, not voicemail.
              else if (onHold && greetedOnHold && amyTurn.length > 25 && !voicemail) { onHold = false; greetedOnHold = false; }
              // After the voicemail message, hang up rather than wait on a recording.
              if (voicemail && /bye for now/i.test(assistantText) && !hangupTimer) {
                log.write("voicemail.left");
                systemOutcome ??= { type: "voicemail", evidence: "" };
                hangupTimer = setTimeout(() => void endCall(), 2500);
              }
            }
            if (
              ev.type === "session.input_transcript.delta" &&
              typeof ev.delta === "string"
            ) {
              onRecipientText(ev.delta);
              lastHeardAt = Date.now();
              if (/\b(?:hold on|one moment|a moment|wait|transfer|put you through)\b/i.test((recipientText + ev.delta).slice(-80))) onHold = true;
              if (!openingSent && ready && !inMenu && !voicemail) {
                clearTimeout(openingTimer);
                openingTimer = setTimeout(sendOpening, config.greetingQuietMs ?? 900);
              }
              recipientText += ev.delta;
              silence?.recipientTranscript(recipientText);
              clearTimeout(goodbyeTimer);
              goodbyeTimer = setTimeout(() => {
                // "Not interested" is handled by the brief (one light ask with reception).
                // A clear goodbye or opt-out ends the call, after Amy's short goodbye.
                if (
                  !hangupTimer &&
                  /^(?:please\s+)?(?:do not call(?: me| us)?(?: again)?|don't call(?: me| us)?(?: again)?|stop calling(?: me| us)?|end the call|goodbye|bye(?: bye)?)[.!\s]*$/i.test(
                    recipientText.trim(),
                  )
                ) {
                  system("SYSTEM: they are ending the call. Say one short, polite goodbye (and sorry to bother them if they asked not to be called), nothing else.");
                  hangupTimer = setTimeout(() => void endCall(), 4000);
                }
              }, 250);
            }
            if (ev.type === "session.started") sessionStarted();
            // Responses delegation: the OpenAI backend model calls press_keys; run it and return the result.
            const inner = ev.type === "response.event" ? ev.event : null;
            if (inner?.type === "response.output_item.done" && inner.item?.type === "function_call") {
              let output = { ok: false };
              if (inner.item.name === "press_keys" && menuPresses < 3) {
                let args = {};
                try { args = JSON.parse(inner.item.arguments || "{}"); } catch {}
                const digits = String(args.digits || "").replace(/[^0-9*#]/g, "").slice(0, 6);
                if (digits && pressKeys(digits, args.reason || "menu option")) output = { ok: true, pressed: digits, note: "Stay silent until a real person greets you." };
                else if (digits) output = { ok: false, note: "No phone menu is playing; a person may be on the line. Answer them normally." };
              }
              send({ type: "response.item.create", event_id: randomUUID(), delegation_id: ev.delegation_id, item: { type: "function_call_output", call_id: inner.item.call_id, output: JSON.stringify(output) } });
              send({ type: "response.create", event_id: randomUUID(), delegation_id: ev.delegation_id });
            }
            if (ev.type === "error") {
              const code = String(ev.error?.code || ev.error?.type || ev.code || "unknown").slice(0, 80);
              // The old leg dying mid-redirect (e.g. context_injection_incomplete) is expected.
              if (handingOff) { log.write("voice.handoff_error", { code }); return; }
              // An instruction still being injected when the line drops: if the session is
              // really over, session.closed follows; never hang up the school over it.
              if (code === "context_injection_incomplete") { log.write("voice.warning", { code }); return; }
              return fail(`provider error: ${code}`);
            }
            if (ev.type === "session.closed") {
              // A call with key presses has one session per leg: add their usage up.
              const legUsage = Object.entries(ev.usage ?? {}).filter(([, value]) => typeof value === "number");
              usage = Object.fromEntries(legUsage.map(([key, value]) => [key, value + (usage?.[key] || 0)]));
              voiceFinalizationSource = ev.finalization_source || "provider";
              log.write("voice.closed", { source: voiceFinalizationSource, usage });
              aiFinalized = voiceFinalizationSource === "provider";
              const unexpected = !closing && !handingOff;
              cleanup();
              settled();
              clearTimeout(closeTimer);
              ai.close();
              if (unexpected) void endCall();
            }
            if (ev.type === "session.audio.interrupted") {
              silence?.interrupted();
              log.write("voice.interrupted");
              outgoing = []; audioCarry = Buffer.alloc(0);
              if (peer.readyState === 1) peer.send(JSON.stringify({ event: "clear", streamSid }));
            }
            if (ev.type === "session.output_audio.delta") {
              const audio = ev.delta ?? ev.audio;
              if (typeof audio !== "string" || sip || (inMenu && Date.now() > sayOptionUntil)) return;
              silence?.assistantAudio(audio);
              audioTotals.outputBytes += Buffer.from(audio, "base64").length;
              audioTotals.outputChunks++;
              const bytes = Buffer.concat([
                audioCarry,
                Buffer.from(audio, "base64"),
              ]);
              const completeBytes = bytes.length - (bytes.length % 160);
              for (let offset = 0; offset < completeBytes; offset += 160)
                outgoing.push(
                  bytes.subarray(offset, offset + 160).toString("base64"),
                );
              audioCarry = bytes.subarray(completeBytes);
              // Preserve partial frames across deltas: 160 μ-law bytes represent 20 ms.
              // The model generates speech faster than real time, so a long sentence can
              // queue many seconds ahead of playback; only a runaway backlog is fatal.
              if (outgoing.length * 160 + audioCarry.length > 8000 * 90)
                return fail("outgoing audio backlog over 90s");
            }
            if (
              ev.type === "session.delegation.created" &&
              ev.delegation?.target === "client"
            ) {
              log.write("backend.requested", { backend: config.backend });
              try {
                await sleep(75);
                const response = await answer({
                  actions: inMenu && menuPresses < 3 ? { pressKeys } : {},
                  transcript,
                  delegationId: ev.delegation?.id,
                  signal: abort.signal,
                });
                log.write("backend.completed", { characters: response.length });
                if (!abort.signal.aborted)
                  send({
                    type: "session.commentary.append",
                    event_id: randomUUID(),
                    delegation_id: ev.delegation?.id,
                    content: response,
                  });
              } catch (error) {
                // A slow or failed product lookup must not drop a live call.
                log.write("backend.failed", { reason: String(error?.message || error).slice(0, 120) });
                if (!abort.signal.aborted)
                  send({
                    type: "session.commentary.append",
                    event_id: randomUUID(),
                    delegation_id: ev.delegation?.id,
                    content: "I'm not sure about that one. I'll get the team to confirm it by email.",
                  });
              }
            }
          });
      }
      function sessionStarted() {
              if (ready) return;
              ready = true;
              log.write("voice.started", { model: config.model, provider: config.voiceProvider || "openai", transport: sip ? "sip" : "stream" });
              silence?.start();
              // Schools answer with a greeting ("Good morning, DBIS"). Speaking over it
              // sounds robotic and gets hung up on, so wait for it to finish; if nobody
              // speaks, open after a few seconds of silence.
              openingTimer = setTimeout(sendOpening, config.openingWaitMs ?? 2500);
              for (const audio of queue)
                send({ type: "session.input_audio.append", audio });
              queue = [];
              queuedSamples = 0;
      }
      if (sip) connectVoice();
      peer.on("error", fail);
      peer.on("close", () => {
        cleanup();
        if (!terminal.has(callStatus)) void endCall();
      });
      peer.on("message", (raw) => {
        let event;
        try {
          event = JSON.parse(raw.toString());
        } catch {
          return fail("invalid Twilio stream JSON");
        }
        if (event.event === "start") {
          if (
            streamSid ||
            event.start?.accountSid !== config.twilioSid ||
            !bound(event.start?.callSid)
          )
            return fail("stream identity mismatch");
          if (
            event.start?.mediaFormat?.encoding !== "audio/x-mulaw" ||
            event.start.mediaFormat.sampleRate !== 8000 ||
            event.start.mediaFormat.channels !== 1
          )
            return fail("unexpected stream audio format");
          streamSid = event.start.streamSid;
          log.write("stream.started", { streamSid, encoding: "audio/x-mulaw", rate: 8000 });
          connectVoice();
          pace = setInterval(() => {
            if (outgoing.length && peer.readyState === 1)
              peer.send(
                JSON.stringify({
                  event: "media",
                  streamSid,
                  media: { payload: outgoing.shift() },
                }),
              );
          }, 20);
        } else if (
          event.event === "media" &&
          streamSid &&
          typeof event.media?.payload === "string"
        ) {
          audioTotals.inputBytes += Buffer.from(event.media.payload, "base64").length;
          audioTotals.inputChunks++;
          if (ready) {
            silence?.recipientAudio(event.media.payload);
            send({
              type: "session.input_audio.append",
              audio: event.media.payload,
            });
          } else {
            // The voice session can take a few seconds to start (long instructions,
            // gateway latency). Keep the most recent 5s of the school's audio so their
            // greeting is heard; only give up if the voice never starts.
            queuedSamples += Buffer.from(event.media.payload, "base64").length;
            queue.push(event.media.payload);
            while (queuedSamples > 8000 * 5 && queue.length > 1)
              queuedSamples -= Buffer.from(queue.shift(), "base64").length;
            queuedMs += 20;
            if (queuedMs > (config.voiceStartTimeoutMs ?? 15000)) return fail("voice did not start within 15s of answer");
          }
        } else if (event.event === "stop") cleanup();
      });
  }
  async function download() {
    if (!recordingSid) {
      const list = await client.recordings.list({ callSid: sid, limit: 20 });
      const found = list.find(
        (r) =>
          r.status === "completed" &&
          r.callSid === sid &&
          r.accountSid === config.twilioSid,
      );
      recordingSid = found?.sid ?? null;
    }
    if (!recordingSid) return false;
    const metadata = await client.recordings(recordingSid).fetch();
    if (
      metadata.accountSid !== config.twilioSid ||
      metadata.callSid !== sid ||
      metadata.status !== "completed"
    )
      return false;
    const url = `https://api.twilio.com/2010-04-01/Accounts/${config.twilioSid}/Recordings/${recordingSid}.wav`;
    const response = await fetchImpl(url, {
      headers: {
        Authorization:
          "Basic " +
          Buffer.from(`${config.twilioSid}:${config.twilioToken}`).toString(
            "base64",
          ),
      },
      redirect: "error",
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) return false;
    const bytes = Buffer.from(await response.arrayBuffer());
    if (
      bytes.length < 44 ||
      bytes.subarray(0, 4).toString() !== "RIFF" ||
      bytes.subarray(8, 12).toString() !== "WAVE"
    )
      throw new Error("Invalid recording");
    await save("recording.wav", bytes);
    recordingSaved = true;
    log.write("recording.saved", { recordingSid, bytes: bytes.length, file: "recording.wav" });
    return true;
  }
  async function finalize(waitMs = 120000) {
    const deadline = Date.now() + waitMs;
    let pollFailures = 0;
    while (sid && Date.now() < deadline) {
      try {
        const current = await client.calls(sid).fetch();
        pollFailures = 0;
        if (current.accountSid !== config.twilioSid)
          throw Object.assign(new Error("wrong account"), { fatal: true });
        if (callStatus !== current.status) log.write("call.status", { status: current.status, source: "poll" });
        callStatus = current.status;
        if (current.duration != null && Number.isFinite(Number(current.duration))) duration = Number(current.duration);
        if (current.startTime) startedAt = new Date(current.startTime).toISOString();
        if (current.endTime) endedAt = new Date(current.endTime).toISOString();
        if (terminal.has(callStatus)) {
          if (callStatus !== "completed" || (await download())) break;
        }
      } catch (error) {
        // A network blip must not abandon a live call's results; retry before giving up.
        pollFailures++;
        log.write("call.poll_failed", { attempt: pollFailures });
        if (error?.fatal || pollFailures >= 8) {
          fatal ??=
            "Call or recording retrieval failed; use recovery after checking Twilio.";
          break;
        }
      }
      await sleep(Math.min(2000 * Math.min(pollFailures + 1, 4), Math.max(0, deadline - Date.now())));
    }
    if (callStatus === "completed" && !mediaAccepted && !config.recoverCallSid)
      fatal ??= "Phone call answered, but the voice stream never connected.";
    if (callStatus === "completed" && !recordingSaved)
      fatal ??= "Recording is not ready; use recovery to retrieve it later.";
    if (sid && !terminal.has(callStatus)) {
      await endCall();
      try {
        callStatus = (await client.calls(sid).fetch()).status;
      } catch {
        fatal ??= "Call termination could not be confirmed; check Twilio.";
      }
    }
    bridge?.close();
    let settleTimer;
    await Promise.race([
      settleAI,
      new Promise((resolve) => {
        settleTimer = setTimeout(resolve, 15000);
      }),
    ]);
    clearTimeout(settleTimer);
    phase = terminal.has(callStatus) ? "finished" : "pending";
    await persist();
    if (terminal.has(callStatus)) {
      try {
        analysis = await withAnalysisRetry(() => (injections.analyzeCall || analyzeCall)(config, { transcript, receipt: receipt() }), log);
        await save("analysis.json", JSON.stringify(analysis, null, 2));
        log.write("analysis.completed", { proposedActions: analysis.actions?.length || 0 });
      } catch (error) { analysis = null; log.write("analysis.failed", { reason: error.message }); }
      if (config.mode === "production") {
        try {
          const sync = injections.syncProductionCall || (await import("./crm.mjs")).syncProductionCall;
          log.write("crm.started");
          crm = await sync(config, { receipt: receipt(), transcript, recordingPath: recordingSaved ? path.join(directory, "recording.wav") : null, analysis, directory });
        } catch (error) {
          log.write("crm.pending", { reason: error.message });
          console.error(`\n*** CRM SYNC FAILED for ${config.school || config.to}: ${error.message}\n*** Retry: node sync-crm.mjs ${directory}\n`);
          crm = { status: "pending", error: "CRM synchronization needs retry; recording and transcript are retained locally." };
          await save("crm-pending.json", JSON.stringify({ callSid: sid, crmDocType: config.crmDocType, crmDocument: config.crmDocument, crmOwner: config.crmOwner, recordingSaved }, null, 2));
        }
      }
      await persist();
    }
    log.write("audio.totals", audioTotals);
    log.write("run.finished", { status: callStatus, error: fatal, recordingSaved });
    await log.flush();
    return receipt();
  }
  async function start() {
    await mkdir(config.outputDir, { recursive: true, mode: 0o700 });
    await mkdir(directory, { recursive: false, mode: 0o700 });
    await log.start();
    log.write("run.started", { mode: config.mode || "test", provider: config.voiceProvider || "openai", model: config.model });
    await persist();
    if (config.recoverCallSid) {
      const current = await client.calls(sid).fetch();
      if (current.accountSid !== config.twilioSid)
        throw new Error("Recovery account mismatch.");
      if (!/^\+[1-9]\d{6,14}$/.test(current.to || "") || !/^\+[1-9]\d{6,14}$/.test(current.from || "")) {
        if (config.mode === "production") throw new Error("Recovery requires verified Twilio call endpoints");
      } else { config.to = current.to; config.from = current.from; }
      // Recovery has no original transcript and must not create misleading CRM outcomes.
      if (config.mode === "production") throw new Error("Recover audio in test mode, copy it into the original production directory, then run sync-crm.mjs");
      await persist();
      return { callSid: sid, directory };
    }
    if (config.mode === "production") {
      const check = injections.assertProductionTargetAllowed || (await import("./crm.mjs")).assertProductionTargetAllowed;
      await check(config, { to: config.to });
      log.write("crm.preflight.passed");
    }
    // Hosted: server.mjs owns the port and forwards this call's webhooks to `app`.
    if (config.hosted) await app.ready();
    else await app.listen({ port: config.port, host: config.host });
    phase = "dialing";
    await persist();
    // The OpenAI webhook can arrive within a second of the school ringing: be subscribed first.
    await relayReady;
    try {
      log.write("dial.requested");
      const call = await client.calls.create(buildCallOptions(config));
      sid = call.sid;
      log.write("dial.created", { callSid: sid, status: call.status });
      if (
        !/^CA[a-fA-F0-9]{32}$/.test(sid) ||
        (candidateSid && candidateSid !== sid)
      )
        throw new Error("Call binding mismatch");
      callStatus ??= call.status;
      phase = "active";
      await persist();
      watchdog = setTimeout(
        () => void endCall(),
        (config.maxSeconds + 15) * 1000,
      );
      watchdog.unref?.();
      return { callSid: sid, directory };
    } catch {
      sid ??= candidateSid;
      phase = "unknown";
      log.write("dial.unknown", { reason: "Do not repeat an unknown dial request" });
      fatal =
        "Dial request outcome is unknown. Do not redial; inspect Twilio and recover the existing call.";
      await persist();
      if (sid) await endCall();
      throw new Error(fatal);
    }
  }
  async function close() {
    if (closed) return;
    closed = true;
    clearTimeout(watchdog);
    bridge?.close();
    relay?.close();
    await app.close();
    log.write("run.closed");
    await log.flush();
  }
  return {
    app,
    start,
    finalize,
    endCall,
    close,
    directory,
    transcript,
    receipt,
  };
}

export async function closeAndReview(prototype, config, {reviewRunImpl, print = console.log} = {}) {
  try {
    await prototype.close();
  } finally {
    let exists = false;
    try { await access(prototype.directory); exists = true; } catch {}
    if (exists) {
      try {
        const review = reviewRunImpl || (await import("./review.mjs")).reviewRun;
        await review(prototype.directory, {config});
        print(`Review: ${path.join(prototype.directory, "review.md")}`);
      } catch {
        print("Call artifacts saved; run --analyze against the output directory to build the review.");
      }
    }
  }
}

// Gmail sync needs the operator's own machine (the gws CLI); the hosted service reads the
// emails the CRM already has.
async function syncGmailFirst(config) {
  const { syncSentEmails } = await import("./crm.mjs");
  const emails = await syncSentEmails(config).catch((error) => ({ ok: false, summary: error.message }));
  if (emails?.ok === false) console.error(`\n*** EMAIL SYNC FAILED: ${emails.summary || "unknown error"}. Amy won't mention a prior email on this call. Re-auth gws-work.\n`);
  else console.log(`Email sync: ${emails?.summary || emails?.skipped || "done"}`);
  return emails?.ok !== false;
}

// Everything that makes the generic brief about this call: the school's country and local
// time, what the CRM knows, the colleague's request, and the Cantonese opening.
export async function addCallContext(config, brief, { syncEmails, priorContact } = {}) {
  brief.voice += localeInstructions(config.to);
  if (config.mode === "production") {
    try {
      const { priorContactSummary, priorContactInstructions } = await import("./crm.mjs");
      const emailsKnown = syncEmails ? await syncEmails(config) : true;
      const history = await (priorContact || priorContactSummary)(config);
      if (history.length) brief.voice += priorContactInstructions(history);
      // Follow-up calls lead with the email: an immediate reason sounds legitimate to reception.
      if (emailsKnown && history.some((line) => line.startsWith("We emailed")))
        brief.opening = brief.opening.replace(/from SudoStudy\.\s*/, "from SudoStudy. I'm just following up on an email I sent the school about helping teachers mark exams with AI. ");
      console.log(`Prior contact: ${history.length} line(s)`);
    } catch { console.log("Prior contact: could not read CRM history"); }
  }
  // After the history, because the region decides who to ask for.
  const region = await loadRegion(schoolRegion(config.to), brief.agentName);
  if (region) {
    brief.voice += `\n\n${region.voice}`;
    brief.backend += `\n\n${region.backend}`;
  }
  if (config.notes)
    brief.voice += `\n\nWhat your SudoStudy colleague wants from this call: ${JSON.stringify(config.notes)}. Work towards it, but every rule above still applies, and never invent facts, prices or promises to get there. Don't read it out or say a colleague asked.`;
  // Hong Kong calls are in Cantonese from the first word: the model reads the opening
  // nearly verbatim, so the opening itself must be Cantonese, not an English line to translate.
  if (String(config.to || "").startsWith("+852")) {
    const name = agentNameFor(config.voiceProvider, config.voice);
    const emailed = /following up on an email/.test(brief.opening);
    brief.opening = `喂你好，我係SudoStudy嘅${name}，唔好意思打擾晒。${emailed ? "之前我哋send過email俾學校，講用AI幫老師改exam，想跟進下。" : ""}`;
  }
  return brief;
}

export async function main() {
  let config;
  try {
    config = await loadConfig();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
    return;
  }
  if (config.help) {
    console.log(help);
    return;
  }
  if (config.local) throw new Error("Use local.mjs for microphone mode");
  const brief = personalizeBrief(await loadBrief(config), agentNameFor(config.voiceProvider, config.voice));
  if (config.preview) {
    console.log(
      JSON.stringify(
        {
          preview: true,
          to: config.to,
          from: config.from,
          backend: config.backend,
          model: config.model,
          contextPath: config.contextPath,
          maxSeconds: config.maxSeconds,
        },
        null,
        2,
      ),
    );
    return;
  }
  await addCallContext(config, brief, { syncEmails: syncGmailFirst });
  const prototype = await createPrototype(config, brief);
  console.log(`Run files: ${prototype.directory}`);
  let interrupted = false;
  const interrupt = () => {
    if (!interrupted) {
      interrupted = true;
      void prototype.endCall();
    }
  };
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  try {
    const started = await prototype.start();
    console.log(`Call ${started.callSid}; files: ${started.directory}`);
    const result = await prototype.finalize((config.maxSeconds + 120) * 1000);
    console.log(JSON.stringify(result, null, 2));
  } finally {
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
    await closeAndReview(prototype, config);
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main().catch(() => {
    console.error(
      "Prototype failed. Check the private call receipt; do not retry an unknown dial outcome.",
    );
    process.exitCode = 1;
  });
}
