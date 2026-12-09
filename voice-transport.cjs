"use strict";

const transports = {
  groq: {
    endpoint: "https://api.groq.com/openai/v1/audio/transcriptions",
    kind: "whisper",
    defaultModel: "whisper-large-v3-turbo",
  },
  mistral: {
    endpoint: "https://api.mistral.ai/v1/audio/transcriptions",
    kind: "mistral",
    defaultModel: "voxtral-mini-transcribe-3",
  },
  deepgram: {
    endpoint: "https://api.deepgram.com/v1/listen",
    kind: "deepgram",
    defaultModel: "nova-3",
  },
  elevenlabs: {
    endpoint: "https://api.elevenlabs.io/v1/speech-to-text",
    kind: "elevenlabs",
    defaultModel: "scribe_v2",
  },
};

function audioRequest(providerId, model, bytes, mime, key) {
  const config = Object.hasOwn(transports, providerId) && transports[providerId];
  if (!config) throw new Error("unknown_voice_provider");
  const kind = config.kind;
  const activeModel = model || config.defaultModel;
  const headers = {};

  if (key) {
    if (kind === "elevenlabs") {
      headers["xi-api-key"] = key;
    } else if (kind === "deepgram") {
      headers["Authorization"] = `Token ${key}`;
    } else {
      headers["Authorization"] = `Bearer ${key}`;
    }
  }

  let endpoint = config.endpoint;
  let body;

  if (kind === "deepgram") {
    const url = new URL(endpoint);
    url.search = new URLSearchParams({
      model: activeModel,
      language: "de",
      smart_format: "true",
      mip_opt_out: "true",
    }).toString();
    endpoint = url.href;
    headers["Content-Type"] = mime;
    body = bytes;
  } else {
    body = new FormData();
    const ext = mime.includes("ogg") ? "ogg" : mime.includes("mp4") ? "m4a" : "webm";
    body.set("file", new Blob([bytes], { type: mime }), `recording.${ext}`);

    if (kind === "elevenlabs") {
      body.set("model_id", activeModel);
      body.set("language_code", "de");
      body.set("tag_audio_events", "false");
      body.set("diarize", "false");
    } else {
      body.set("model", activeModel);
      body.set("language", "de");
      if (kind === "whisper") {
        body.set("response_format", "json");
      }
    }
  }

  const parseResponse = (result) => {
    if (!result) return "";
    if (kind === "deepgram") {
      return (
        result?.results?.channels?.[0]?.alternatives?.[0]?.transcript || ""
      );
    }
    return result?.text || "";
  };

  return {
    endpoint,
    options: {
      method: "POST",
      body,
      headers,
      redirect: "error",
    },
    parseResponse,
  };
}

function isTransientNetworkError(error) {
  const code = error?.cause?.code || error?.code;
  return [
    "ECONNRESET",
    "ECONNREFUSED",
    "ETIMEDOUT",
    "EAI_AGAIN",
    "ENETUNREACH",
    "EHOSTUNREACH",
    "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_HEADERS_TIMEOUT",
    "UND_ERR_SOCKET",
  ].includes(code);
}

module.exports = {
  transports,
  audioRequest,
  isTransientNetworkError,
};
