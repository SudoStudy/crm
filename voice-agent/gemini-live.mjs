import { EventEmitter } from "node:events";
import WebSocket from "ws";
import { PcmResampler, decodeMulaw, encodeMulaw } from "./audio-codec.mjs";

export const GEMINI_VOICES = Object.freeze([
  "Zephyr",
  "Puck",
  "Charon",
  "Kore",
  "Fenrir",
  "Leda",
  "Orus",
  "Aoede",
  "Callirrhoe",
  "Autonoe",
  "Enceladus",
  "Iapetus",
  "Umbriel",
  "Algieba",
  "Despina",
  "Erinome",
  "Algenib",
  "Rasalgethi",
  "Laomedeia",
  "Achernar",
  "Alnilam",
  "Schedar",
  "Gacrux",
  "Pulcherrima",
  "Achird",
  "Zubenelgenubi",
  "Vindemiatrix",
  "Sadachbia",
  "Sadaltager",
  "Sulafat",
]);
export const GEMINI_LIVE_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

// Adapt Google's native Live messages to the bridge's shared voice protocol.
// Authentication stays in handshake headers, never a logged WebSocket URL.
export function createGeminiSocketClass(
  config,
  brief,
  { WebSocketClass = WebSocket } = {},
) {
  return class GeminiLiveSocket extends EventEmitter {
    constructor(_url, options = {}) {
      super();
      this.startedAt = Date.now();
      this.requestedClose = false;
      this.started = false;
      this.tools = new Map();
      this.usage = {};
      this.input = new PcmResampler(config.local ? 24000 : 8000, 16000);
      this.output = new PcmResampler(24000, 8000);
      this.socket = new WebSocketClass(GEMINI_LIVE_URL, {
        headers: { "x-goog-api-key": config.geminiKey || config.voiceKey },
        handshakeTimeout: options.handshakeTimeout || 10000,
        maxPayload: 8 * 1024 * 1024,
      });
      this.socket.on("open", () => {
        if (this.requestedClose) return this.socket.close();
        this.emit("open");
      });
      this.socket.on("message", (bytes) => this.receive(bytes));
      this.socket.on("error", () =>
        this.emit("error", new Error("Gemini Live connection failed")),
      );
      this.socket.on("close", (code) => {
        if (!this.requestedClose && code !== 1000)
          this.emit("error", new Error("Gemini Live disconnected"));
        // Google provides no session.closed billing acknowledgement. Preserve that
        // distinction while allowing local recording finalization on transport close.
        this.event({
          type: "session.closed",
          usage: this.usage,
          finalization_source: "transport",
          provider_finalized: false,
        });
        this.emit("close", code);
      });
    }
    get readyState() {
      return this.socket.readyState;
    }
    event(event) {
      this.emit("message", Buffer.from(JSON.stringify(event)));
    }
    write(message) {
      if (this.socket.readyState === WebSocket.OPEN)
        this.socket.send(JSON.stringify(message));
    }
    send(bytes) {
      const event = JSON.parse(bytes.toString());
      if (event.type === "session.start") {
        if (this.started) return;
        this.started = true;
        const voice = config.geminiVoice || "Aoede";
        if (!GEMINI_VOICES.includes(voice))
          throw new Error("Unsupported Gemini Live voice");
        this.write({
          setup: {
            model: `models/${config.model || "gemini-3.8-live"}`,
            generationConfig: {
              responseModalities: ["AUDIO"],
              speechConfig: {
                voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } },
              },
            },
            systemInstruction: {
              parts: [
                {
                  text: `${brief.voice}\n\n${brief.backend}\n\nAnswer product questions directly from these facts; don't call get_product_guidance unless a fact is genuinely missing. Never claim to have sent email, updated CRM, or scheduled a call. Those actions are reviewed after the conversation.`,
                },
              ],
            },
            inputAudioTranscription: {},
            outputAudioTranscription: {},
            realtimeInputConfig: {
              automaticActivityDetection: {
                disabled: false,
                prefixPaddingMs: 40,
                silenceDurationMs: 600,
              },
            },
            tools: [
              {
                functionDeclarations: [
                  {
                    name: "get_product_guidance",
                    description:
                      "Check the supplied SudoStudy context for a factual answer to a product question.",
                    behavior: "BLOCKING",
                    parameters: {
                      type: "OBJECT",
                      properties: {
                        question: { type: "STRING" },
                      },
                      required: ["question"],
                    },
                  },
                ],
              },
            ],
          },
        });
      } else if (event.type === "session.instructions.append") {
        this.write({
          clientContent: {
            turns: [{ role: "user", parts: [{ text: event.content }] }],
            turnComplete: true,
          },
        });
      } else if (event.type === "session.input_audio.append") {
        const input = Buffer.from(event.audio, "base64");
        const pcm = this.input.push(config.local ? input : decodeMulaw(input));
        if (pcm.length)
          this.write({
            realtimeInput: {
              audio: {
                data: pcm.toString("base64"),
                mimeType: "audio/pcm;rate=16000",
              },
            },
          });
      } else if (event.type === "session.commentary.append") {
        const name = this.tools.get(event.delegation_id);
        if (!name) return; // Ignore replies to cancelled function calls.
        this.tools.delete(event.delegation_id);
        this.write({
          toolResponse: {
            functionResponses: [
              {
                id: event.delegation_id,
                name,
                response: { result: event.content },
              },
            ],
          },
        });
      } else if (event.type === "session.close") this.close();
    }
    receive(bytes) {
      let message;
      try {
        message = JSON.parse(bytes.toString());
      } catch {
        this.emit("error", new Error("Invalid Gemini Live event"));
        return;
      }
      if (message.error) {
        this.event({
          type: "error",
          message: "Gemini Live rejected the session",
        });
        return;
      }
      if (message.setupComplete) this.event({ type: "session.started" });
      if (message.usageMetadata) {
        for (const [key, value] of Object.entries(message.usageMetadata)) {
          if (/TokenCount$/.test(key) && Number.isFinite(value))
            this.usage[key] = value;
          if (/TokensDetails$/.test(key) && Array.isArray(value))
            this.usage[key] = value
              .filter((item) => Number.isFinite(item.tokenCount))
              .map((item) => ({
                modality: String(item.modality),
                tokenCount: item.tokenCount,
              }));
        }
      }
      const content = message.serverContent || {};
      if (content.interrupted) {
        this.output = new PcmResampler(24000, 8000);
        this.event({ type: "session.audio.interrupted" });
      }
      for (const [field, type] of [
        ["inputTranscription", "session.input_transcript.delta"],
        ["outputTranscription", "session.output_transcript.delta"],
      ]) {
        if (content[field]?.text)
          this.event({
            type,
            delta: content[field].text,
            start_ms: Date.now() - this.startedAt,
            end_ms: Date.now() - this.startedAt,
          });
      }
      for (const part of content.modelTurn?.parts || []) {
        if (
          !part.inlineData?.mimeType?.startsWith("audio/pcm") ||
          !part.inlineData.data
        )
          continue;
        const pcm = Buffer.from(part.inlineData.data, "base64");
        const audio = config.local ? pcm : encodeMulaw(this.output.push(pcm));
        if (audio.length)
          this.event({
            type: "session.output_audio.delta",
            delta: audio.toString("base64"),
          });
      }
      if (content.turnComplete) this.event({ type: "session.turn.completed" });
      for (const call of message.toolCall?.functionCalls || []) {
        if (call.name !== "get_product_guidance") {
          this.write({
            toolResponse: {
              functionResponses: [
                {
                  id: call.id,
                  name: call.name,
                  response: { error: "Unsupported tool" },
                },
              ],
            },
          });
          continue;
        }
        this.tools.set(call.id, call.name);
        this.event({
          type: "session.delegation.created",
          delegation: { id: call.id, target: "client" },
        });
      }
      for (const id of message.toolCallCancellation?.ids || [])
        this.tools.delete(id);
      if (message.goAway) this.event({ type: "session.expiring" });
    }
    close() {
      this.requestedClose = true;
      this.tools.clear();
      if (this.socket.readyState === WebSocket.CONNECTING)
        this.socket.terminate();
      else if (this.socket.readyState === WebSocket.OPEN)
        this.socket.close(1000);
    }
    terminate() {
      this.requestedClose = true;
      this.tools.clear();
      this.socket.terminate();
    }
  };
}
