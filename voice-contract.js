import { Rpc } from "@opencode/plugin/rpc";

const string = { type: "string", maxLength: 4096 };
const object = (properties = {}, required = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: true,
});
const envelope = object(
  {
    ok: { type: "boolean" },
    data: { type: "object", additionalProperties: true },
    error: object({ code: string, message: string }, ["code", "message"]),
  },
  ["ok"]
);

const method = (input = object()) => ({ input, output: envelope });

export const Voice = Rpc.define({
  id: "opencode.voice",
  events: {},
  methods: {
    recovery: method(object({ operation: { enum: ["list","create","append","seal","recover","prepare","readChunk","processing","remoteSource","interrupt","complete","cleanup","export","discard"] },
      take: { type:"string", maxLength:36 }, mime:string, seq:{type:"integer",minimum:0,maximum:2399},
      data:{type:"string",maxLength:349528}, attemptId:{type:"string",maxLength:36},
      reason:{type:"string",maxLength:40}, complete:{type:"boolean"}, confirm:{type:"boolean"},
      confirmPartial:{type:"boolean"}, readToken:{type:"string",maxLength:36} }, ["operation"])),
    selection: method(object()),
    status: method(object()),
    check: method(object({ provider: { enum: ["openai", "groq", "mistral", "deepgram", "elevenlabs", "local", "kist-asr"] }, model: string })),
    configure: method(
      object({
        provider: { enum: ["openai", "groq", "mistral", "deepgram", "elevenlabs", "local", "kist-asr"] },
        model: string,
        endpoint: string,
        hopping: { type: "boolean" },
        hoppingPolicy: { enum: ["configured-v1", "free-only-v1", "free-only-v2"] },
        freeProviders: { type: "array", maxItems: 4, uniqueItems: true, items: { enum: ["groq", "mistral", "deepgram", "elevenlabs"] } },
        shortcut: string,
        autoSend: { type: "boolean" },
        pushToTalk: { type: "boolean" },
        lockKey: string,
        cancelKey: string,
      })
    ),
    saveKey: method(
      object({
        provider: { enum: ["openai", "groq", "mistral", "deepgram", "elevenlabs"] },
        key: string,
      }, ["provider", "key"])
    ),
    deleteKey: method(
      object({
        provider: { enum: ["openai", "groq", "mistral", "deepgram", "elevenlabs"] },
      }, ["provider"])
    ),
    routing: method(
      object({
        primary: string,
        hopping: { type: "boolean" },
        hoppingPolicy: { enum: ["configured-v1", "free-only-v1", "free-only-v2"] },
        confirmFreeProvider: { enum: ["groq", "mistral", "deepgram", "elevenlabs"] },
        freeProviders: { type: "array", maxItems: 4, uniqueItems: true, items: { enum: ["groq", "mistral", "deepgram", "elevenlabs"] } },
        order: { type: "array", items: string },
      })
    ),
    begin: method(object({ target: string })),
    cancel: method(object({ ticket: string }, ["ticket"])),
    outputDucking: method(object({ operation: { enum: ["acquire", "beat", "release"] },
      lease: { type: "string", maxLength: 36 } }, ["operation", "lease"])),
    transcribe: method(
      object(
        {
          ticket: string,
          audio: { type: "string", maxLength: 8388608 },
          mime: { enum: ["audio/webm", "audio/ogg", "audio/mp4"] },
          seconds: { type: "number", minimum: 0, maximum: 600 },
        },
        ["ticket", "audio", "mime"]
      )
    ),
  },
});
