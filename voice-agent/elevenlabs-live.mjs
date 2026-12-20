import { EventEmitter } from "node:events";
import WebSocket from "ws";
import { PcmResampler, decodeMulaw, encodeMulaw } from "./audio-codec.mjs";

const SIGNED_URL_ENDPOINT =
  "https://api.elevenlabs.io/v1/convai/conversation/get-signed-url";
export function parseElevenLabsAudioFormat(format) {
  if (format === "ulaw_8000") return { rate: 8000, mulaw: true };
  const match = /^pcm_(8000|16000|22050|24000|44100|48000)$/.exec(format || "");
  if (!match) throw new Error("Unsupported ElevenLabs audio format");
  return { rate: Number(match[1]), mulaw: false };
}

// ElevenLabs hosts the conversational agent. Its Security settings must permit
// prompt/first-message overrides; client events must include audio/transcripts.
// Only the optional get_product_guidance client tool is executed by this bridge.
export function createElevenLabsSocketClass(
  config,
  brief,
  { fetchImpl = fetch, WebSocketClass = WebSocket } = {},
) {
  return class ElevenLabsLiveSocket extends EventEmitter {
    constructor(_url, options = {}) {
      super();
      this.state = WebSocket.CONNECTING;
      this.socket = null;
      this.finished = false;
      this.requestedClose = false;
      this.started = false;
      this.metadata = false;
      this.tools = new Set();
      this.startedAt = Date.now();
      this.abort = new AbortController();
      this.connect(options).catch(() => {
        if (!this.requestedClose)
          this.emit("error", new Error("ElevenLabs voice connection failed"));
        this.finish(1006);
      });
    }
    get readyState() {
      return this.socket?.readyState ?? this.state;
    }
    async connect(options) {
      if (!config.elevenlabsKey || !config.elevenlabsAgentId)
        throw new Error("ElevenLabs configuration missing");
      const endpoint = new URL(SIGNED_URL_ENDPOINT);
      endpoint.searchParams.set("agent_id", config.elevenlabsAgentId);
      const response = await fetchImpl(endpoint.href, {
        headers: { "xi-api-key": config.elevenlabsKey },
        redirect: "error",
        signal: AbortSignal.any([
          this.abort.signal,
          AbortSignal.timeout(10000),
        ]),
      });
      if (this.requestedClose) return;
      if (!response.ok) throw new Error("ElevenLabs authorization failed");
      const body = await response.json();
      if (this.requestedClose) return;
      const signed = new URL(body.signed_url);
      if (
        signed.protocol !== "wss:" ||
        signed.hostname !== "api.elevenlabs.io" ||
        signed.port ||
        signed.pathname !== "/v1/convai/conversation" ||
        signed.username ||
        signed.password ||
        signed.hash
      )
        throw new Error("Unexpected ElevenLabs endpoint");
      // Signed URL exists only inside the receiving socket. Never emit or save it.
      this.socket = new WebSocketClass(signed.href, {
        handshakeTimeout: options.handshakeTimeout || 10000,
        maxPayload: 8 * 1024 * 1024,
      });
      this.socket.on("open", () => {
        if (this.requestedClose) return this.socket.close();
        this.state = WebSocket.OPEN;
        this.emit("open");
      });
      this.socket.on("message", (bytes) => {
        try {
          this.receive(bytes);
        } catch {
          this.emit("error", new Error("Invalid ElevenLabs voice event"));
        }
      });
      this.socket.on("error", () => {
        if (!this.requestedClose)
          this.emit("error", new Error("ElevenLabs voice connection failed"));
      });
      this.socket.on("close", (code) => {
        if (!this.requestedClose && code !== 1000)
          this.emit("error", new Error("ElevenLabs voice disconnected"));
        this.finish(code);
      });
    }
    event(event) {
      this.emit("message", Buffer.from(JSON.stringify(event)));
    }
    write(event) {
      if (this.socket?.readyState === WebSocket.OPEN)
        this.socket.send(JSON.stringify(event));
    }
    send(bytes) {
      const event = JSON.parse(bytes.toString());
      if (event.type === "session.start") {
        if (this.started) return;
        this.started = true;
        const agent = {
          prompt: {
            prompt: `${brief.voice}\n\n${brief.backend}\n\nThis is ${config.local ? "a local recorded role-play" : "a recorded phone conversation"} with ${config.contact} at ${config.school}. Never claim external emails, callbacks, CRM updates, or appointments have been executed. Product guidance is available through get_product_guidance if configured.`,
          },
          first_message: brief.opening,
          language: "en",
        };
        const override = { agent };
        if (config.elevenlabsVoiceId)
          override.tts = { voice_id: config.elevenlabsVoiceId };
        this.write({
          type: "conversation_initiation_client_data",
          conversation_config_override: override,
        });
      } else if (event.type === "session.instructions.append") {
        // Initial first_message already starts the agent; another user_message
        // would interrupt it and produce a second opening.
        if (event.delegation_id != null)
          this.write({ type: "contextual_update", text: event.content });
      } else if (event.type === "session.input_audio.append" && this.metadata) {
        const bytes = Buffer.from(event.audio, "base64");
        const pcm = this.inputResampler.push(
          config.local ? bytes : decodeMulaw(bytes),
        );
        const audio = this.inputFormat.mulaw ? encodeMulaw(pcm) : pcm;
        if (audio.length)
          this.write({ user_audio_chunk: audio.toString("base64") });
      } else if (event.type === "session.commentary.append") {
        if (!this.tools.delete(event.delegation_id)) return;
        this.write({
          type: "client_tool_result",
          tool_call_id: event.delegation_id,
          result: event.content,
          is_error: false,
        });
      } else if (event.type === "session.close") this.close();
    }
    receive(bytes) {
      let message;
      try {
        message = JSON.parse(bytes.toString());
      } catch {
        this.emit("error", new Error("Invalid ElevenLabs voice event"));
        return;
      }
      if (message.type === "conversation_initiation_metadata") {
        try {
          const metadata = message.conversation_initiation_metadata_event;
          this.inputFormat = parseElevenLabsAudioFormat(
            metadata.user_input_audio_format,
          );
          this.outputFormat = parseElevenLabsAudioFormat(
            metadata.agent_output_audio_format,
          );
          this.inputResampler = new PcmResampler(
            config.local ? 24000 : 8000,
            this.inputFormat.rate,
          );
          this.outputResampler = new PcmResampler(
            this.outputFormat.rate,
            config.local ? 24000 : 8000,
          );
          this.conversationId = /^conv_[a-zA-Z0-9_-]+$/.test(
            metadata.conversation_id || "",
          )
            ? metadata.conversation_id
            : undefined;
          this.metadata = true;
          this.event({
            type: "session.started",
            conversation_id: this.conversationId,
          });
        } catch {
          this.emit(
            "error",
            new Error("Unsupported ElevenLabs audio configuration"),
          );
          this.close();
        }
      } else if (message.type === "audio" && this.metadata) {
        const bytes = Buffer.from(message.audio_event.audio_base_64, "base64");
        const pcm = this.outputResampler.push(
          this.outputFormat.mulaw ? decodeMulaw(bytes) : bytes,
        );
        const audio = config.local ? pcm : encodeMulaw(pcm);
        if (audio.length)
          this.event({
            type: "session.output_audio.delta",
            delta: audio.toString("base64"),
          });
      } else if (
        message.type === "user_transcript" ||
        message.type === "agent_response"
      ) {
        const recipient = message.type === "user_transcript";
        const source = recipient
          ? message.user_transcription_event
          : message.agent_response_event;
        const text = recipient
          ? source?.user_transcript
          : source?.agent_response;
        if (text)
          this.event({
            type: recipient
              ? "session.input_transcript.delta"
              : "session.output_transcript.delta",
            delta: text,
            event_id: source.event_id,
            start_ms: Date.now() - this.startedAt,
            end_ms: Date.now() - this.startedAt,
          });
      } else if (message.type === "agent_response_correction") {
        const correction = message.agent_response_correction_event;
        if (
          typeof correction?.original_agent_response === "string" &&
          typeof correction?.corrected_agent_response === "string"
        )
          this.event({
            type: "session.output_transcript.correction",
            original: correction.original_agent_response,
            corrected: correction.corrected_agent_response,
          });
      } else if (message.type === "interruption") {
        if (this.outputFormat)
          this.outputResampler = new PcmResampler(
            this.outputFormat.rate,
            config.local ? 24000 : 8000,
          );
        this.tools.clear();
        this.event({ type: "session.audio.interrupted" });
      } else if (message.type === "ping") {
        this.write({ type: "pong", event_id: message.ping_event.event_id });
      } else if (message.type === "client_tool_call") {
        const tool = message.client_tool_call;
        if (
          tool.tool_name === "get_product_guidance" &&
          tool.expects_response !== false
        ) {
          this.tools.add(tool.tool_call_id);
          this.event({
            type: "session.delegation.created",
            delegation: { id: tool.tool_call_id, target: "client" },
          });
        } else if (tool.expects_response !== false)
          this.write({
            type: "client_tool_result",
            tool_call_id: tool.tool_call_id,
            result: "This client tool is unavailable",
            is_error: true,
          });
      } else if (message.type === "agent_response_complete")
        this.event({ type: "session.turn.completed" });
      else if (message.type === "client_error" || message.type === "error")
        this.event({
          type: "error",
          message: "ElevenLabs rejected the voice session",
        });
    }
    finish(code = 1000) {
      if (this.finished) return;
      this.finished = true;
      this.state = WebSocket.CLOSED;
      this.abort.abort();
      this.tools.clear();
      this.event({
        type: "session.closed",
        usage: {},
        conversation_id: this.conversationId,
        finalization_source: "transport",
        provider_finalized: false,
      });
      this.emit("close", code);
    }
    close() {
      if (this.requestedClose) return;
      this.requestedClose = true;
      this.abort.abort();
      this.tools.clear();
      if (!this.socket) this.finish();
      else if (this.socket.readyState === WebSocket.CONNECTING)
        this.socket.terminate();
      else if (this.socket.readyState === WebSocket.OPEN)
        this.socket.close(1000);
      else if (this.socket.readyState === WebSocket.CLOSED) this.finish();
    }
    terminate() {
      this.requestedClose = true;
      this.abort.abort();
      if (this.socket) this.socket.terminate();
      else this.finish();
    }
  };
}
