"use strict";

const { Plugin, Command, Contract, SettingsPage, Style, Ipc } = require("@opencode/plugin/gui");
const { Schema } = require("effect");
const { Rpc } = require("@opencode/plugin/rpc");
const { createSignal, createEffect, onMount, onCleanup, createComponent, mergeProps } = require("solid-js");
const { Dynamic } = require("solid-js/web");

// 1. INLINED RPC CONTRACT
const stringSchema = { type: "string", maxLength: 4096 };
const objSchema = (properties = {}, required = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: true,
});
const envelopeSchema = objSchema(
  {
    ok: { type: "boolean" },
    data: { type: "object", additionalProperties: true },
    error: objSchema({ code: stringSchema, message: stringSchema }, ["code", "message"]),
  },
  ["ok"]
);
const rpcMethod = (input = objSchema()) => ({ input, output: envelopeSchema });

const string=stringSchema, object=objSchema, method=rpcMethod;
const Voice = Rpc.define({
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


const VoiceDesktopRecovery = Ipc.define({ id: "opencode-voice.recovery-v2", methods: {
  operation: { input: Schema.Struct({
    operation: Schema.Literals(["create", "append", "seal", "resume", "prepare", "processing", "interrupt", "complete"]),
    document: Schema.String, previousDocument: Schema.optional(Schema.String),
    mime: Schema.optional(Schema.String), take: Schema.optional(Schema.String),
    seq: Schema.optional(Schema.Number), data: Schema.optional(Schema.String),
    complete: Schema.optional(Schema.Boolean), reason: Schema.optional(Schema.String),
    confirmPartial: Schema.optional(Schema.Boolean), attemptId: Schema.optional(Schema.String),
  }), output: Schema.Unknown },
} });

// 2. INLINED RECORDER ENGINE
"use strict";
const VOICE_LIMIT_KEY = "opencode.voice.maxRecordingSeconds";
const VOICE_LEASE_ROTATE_MS = 420000;
const VOICE_LEASE_GIVE_UP_MS = 540000;
const DUCK_WAIT_CAP_MS = 400;
const VOICE_START_WAIT_MS = 8000;
const VOICE_BACKGROUND_BUFFER_MS = 30000;
function voiceRecordingLimitSeconds(stored) {
  const n = Number(stored);
  if (!Number.isInteger(n) || n < 0 || n > 7200) return 0;
  return n;
}
function readVoiceRecordingLimit() {
  try { return voiceRecordingLimitSeconds(globalThis.localStorage?.getItem(VOICE_LIMIT_KEY)); }
  catch { return 0; }
}
function writeVoiceRecordingLimit(seconds) {
  const n = voiceRecordingLimitSeconds(seconds);
  try { globalThis.localStorage?.setItem(VOICE_LIMIT_KEY, String(n)); } catch {}
  return n;
}
function voiceAudioSendable(own, saved) {
  return !!own && own.canSend === true && own.failed !== true && own.normalStop === true &&
    !!saved && saved.bytes === own.bytes && saved.chunks === own.seq && saved.bytes > 0;
}
function createVoiceBackgroundBuffer() {
  let pending = false;
  return (own, create) => {
    if (pending) return Promise.resolve(false);
    pending = true;
    return Promise.resolve().then(create).then(take => {
      if (!take?.id || take.mime !== own.mime) return false;
      own.id = take.id;
      if (own.retry) own.retry.id = take.id;
      return true;
    }, () => false).finally(() => { pending = false; });
  };
}
// Acquire the replacement before releasing the old lease. Releasing last restores volume.
async function voiceReplaceLease(held, ops, nextId) {
  await ops.acquire(nextId);
  if (ops.cancelled()) {
    await ops.release(nextId);
    return false;
  }
  const previous = held.id;
  held.ids.push(nextId);
  held.id = nextId;
  held.since = ops.now();
  held.released.add(previous);
  held.ids = held.ids.filter((id) => id !== previous);
  try { await ops.release(previous); } catch { /* Old hard end still expires; the new lease holds ducking. */ }
  return true;
}
async function voiceRotateHeldLease(held, ops, nextId) {
  await ops.beat(held.id);
  return voiceReplaceLease(held, ops, nextId);
}
function voiceRecordingTimerMs(stored) {
  const seconds = voiceRecordingLimitSeconds(stored);
  return seconds > 0 ? seconds * 1000 : 0;
}
// keep = stop and transcribe audio already accepted. The overflowing chunk itself
// cannot enter the 6 MB / 2400 / 256 KB contract, so it is not appended and not discarded as the take.
function voiceAdmitChunk(own, chunk, maxBytes) {
  if (!chunk?.size || own?.finishing || own?.failed) return "ignore";
  const limit = Math.min(maxBytes || 6291456, 6291456);
  if (own.bytes + chunk.size > limit || own.seq >= 2400 || chunk.size > 256 * 1024) return "keep";
  return "append";
}
const VOICE_RETRY_KEY = "opencode-voice.retry-v2";
const VOICE_PENDING_RETRY_KEY = "opencode-voice.retry-pending-v2";
const VOICE_LOCAL_RETRY_DEADLINE = Number.MAX_SAFE_INTEGER;
const VOICE_RETRY_MS = 30 * 60 * 1000;
const VOICE_TAKE_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
function verifiedVoiceRetry(saved) {
  return Number.isInteger(saved?.bytes) && saved.bytes > 0 && saved.bytes <= 6291456 &&
    Number.isInteger(saved.chunks) && saved.chunks > 0 && saved.chunks <= 2400 &&
    Number.isSafeInteger(saved.retryExpiresAt) && typeof saved.complete === "boolean" &&
    ["saved", "interrupted"].includes(saved.state)
    ? { bytes: saved.bytes, chunks: saved.chunks, expiresAt: saved.retryExpiresAt, complete: saved.complete } : null;
}
function readVoiceRetry(key = VOICE_RETRY_KEY) {
  try {
    const item = JSON.parse(globalThis.sessionStorage.getItem(key));
    if (!item || !VOICE_TAKE_ID.test(item.id || "") ||
        typeof item.key !== "string" || !item.key || item.key === "active-composer" ||
        !Number.isSafeInteger(item.expiresAt) || item.expiresAt <= Date.now()) return null;
    const target = { key: item.key, stableChat: true };
    if (item.document && VOICE_TAKE_ID.test(item.document)) return {
      id: item.id, target, aborted: true, released: true, native: true,
      document: item.document, expiresAt: item.expiresAt, restore: true,
      error: typeof item.error === "string" ? item.error.slice(0, 400) : null,
    };
    if (
        !Number.isInteger(item.bytes) || item.bytes < 1 || item.bytes > 6291456 ||
        !Number.isInteger(item.chunks) || item.chunks < 1 || item.chunks > 2400 ||
        typeof item.complete !== "boolean") return null;
    return { id: item.id, target,
      aborted: true, released: true, saved: { bytes: item.bytes, chunks: item.chunks,
        complete: item.complete, expiresAt: item.expiresAt } };
  } catch { return null; }
}
function persistVoiceRetry(item, pending) {
  writeVoiceRetry(VOICE_RETRY_KEY, item);
  writeVoiceRetry(VOICE_PENDING_RETRY_KEY, pending);
}
function writeVoiceRetry(key, item) {
  // An unsealed local reference carries no audio and is always revalidated on reload.
  if (item?.target?.stableChat && item.target.kind !== "question") {
    globalThis.sessionStorage.setItem(key, JSON.stringify({
      id: item.id, key: item.target.key,
      ...(item.native ? { document: item.document, expiresAt: item.saved?.expiresAt ?? item.expiresAt, error: item.error } : item.saved),
    }));
  } else {
    globalThis.sessionStorage.removeItem(key);
  }
}
function createRecorder(env) {
  let generation = 0;
  let phase = "idle";
  let target = null;
  let stream = null;
  let recorder = null;
  let ticket = null;
  let timer = null;
  let controller = null;
  let disposed = false;
  let stopRequested = false;
  let currentTake = null;
  // One window-local retry reference, no audio/text. Survives a GUI generation change.
  const retryState = env.retryState || { current: null };
  const rechecked = new WeakSet();
  const retryListener = () => {
    recheckLocalSeal();
    try { env.onRetryChange?.(); } catch {}
  };
  retryState.notify = retryListener;
  function retryChanged() {
    function reference(item) {
      const expiresAt = item?.saved?.expiresAt ?? (item?.native ? item.expiresAt : 0);
      return item?.id && expiresAt > now() && !item.insertionStarted && !item.dismissed ? item : null;
    }
    try { env.persistRetry?.(reference(retryState.current), reference(retryState.pending)); } catch {}
    try { retryState.notify?.(); } catch {}
  }
  function trackRetry(own, previous = null) {
    own.retry = { id: own.id || null, target: { ...own.target }, aborted: false,
      settling: true, released: true, insertionStarted: false,
      native: own.native === true, document: env.documentId,
      expiresAt: own.native ? VOICE_LOCAL_RETRY_DEADLINE : now() + VOICE_RETRY_MS,
      saved: previous?.id === own.id ? previous.saved : null };
    if (own.browserCapture) return; // A saved take cannot recreate a browser field lease.
    if (own.native && !own.recovered) retryState.pending = own.retry;
    else retryState.current = own.retry;
    retryChanged();
  }
  function getRetry() {
    const item = retryState.current;
    if (disposed || !item?.aborted || !item.target ||
        ["preparing", "recording", "saving", "transcribing"].includes(phase)) return null;
    let current;
    try {
      const original = item.target;
      current = original.stableChat ? env.getTarget() : original;
      if (!current || current.key !== original.key || env.isTargetCurrent?.(current) !== true) return null;
    } catch { return null; }
    if (item.insertionStarted) return { status: "review" };
    if (item.settling || item.bufferPending || item.restoring || item.rechecking || item.released === null) return { status: "pending" };
    if (!item.released || !item.id || !(item.saved?.expiresAt > now())) return item.native ? { status: "unavailable" } : null;
    return { status: "ready", id: item.id, complete: item.saved.complete, target: current };
  }
  function recheckLocalSeal() {
    const item = retryState.current;
    if (disposed || !env.localRecovery || !env.documentId || !item?.sealInput ||
        item.document !== env.documentId || !item.aborted || item.settling || item.bufferPending ||
        item.dismissed || item.insertionStarted || item.saved || item.rechecking || rechecked.has(item)) return;
    // A replacement GUI can confirm the same stopped take through its fresh IPC.
    // This is an idempotent local seal; the broker still checks owner and order.
    rechecked.add(item);
    item.rechecking = true;
    void Promise.resolve().then(() => env.localRecovery("seal", item.sealInput)).then(saved => {
      if (retryState.current === item && !item.dismissed && !item.insertionStarted && saved?.id === item.id) {
        item.saved = verifiedVoiceRetry(saved);
      }
    }).catch(() => {}).finally(() => {
      item.rechecking = false;
      retryChanged();
    });
  }
  async function restoreRetry() {
    if (!env.localRecovery) return;
    const pending = retryState.pending;
    if (pending?.restore && await restore(pending) && retryState.pending === pending) retryState.current = pending;
    if (pending?.restore === false && retryState.pending === pending) retryState.pending = null;
    if (retryState.current?.restore) await restore(retryState.current);
    retryChanged();

    async function restore(item) {
      if (item.restoring) return false;
      item.restoring = true;
      try {
        const saved = await env.localRecovery("resume", { take: item.id, previousDocument: item.document });
        if (saved?.id !== item.id) throw new Error("recovery_source_changed");
        item.saved = verifiedVoiceRetry(saved);
        item.document = env.documentId;
        item.restore = false;
        return !!item.saved;
      } catch {
        item.saved = null;
        return false;
      } finally { item.restoring = false; }
    }
  }
  // Explicit UI exit, not deletion. Late continuations may finish saving but
  // cannot restore this window's dismissed retry reference or deliver text.
  function canDismissRecovery() {
    return !disposed && (!!getRetry() || !!(currentTake?.recovered && liveTake(currentTake) &&
      ["saving", "transcribing"].includes(phase)));
  }
  function dismissRecovery() {
    if (!canDismissRecovery()) return false;
    retryState.current = null;
    discard("Wiederherstellung beendet.", "idle", "cancelled");
    return true;
  }
  async function retryLast() {
    const item = getRetry();
    if (disposed || item?.status !== "ready") return false;
    await reprocess(item.id, !item.complete, item.target);
    return true;
  }

  const now = env.now || Date.now;
  const startupNow = env.startupNow || (() => performance.now());
  const timeout = env.setTimeout || setTimeout;
  const clearTimeoutFn = env.clearTimeout || clearTimeout;

  const publish = (nextPhase, message, recovered = false, browser = false) => {
    phase = nextPhase;
    if (!disposed && env.onState) {
      env.onState({ phase, message, recovered, ...(browser && { browser }) });
    }
  };

  const isLive = (gen) => !disposed && gen === generation;

  let stopIssuedAt = null;
  let startDiagnostic = null;
  function startupNumbers(value, names) {
    const result = {};
    for (const name of names) {
      const n = value?.[name];
      if (typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 120000) result[name] = Math.round(n);
    }
    return result;
  }
  let outputLease = null;
  let outputRestore = Promise.resolve(true);
  function boundCall(promise, ms) {
    return new Promise((resolve, reject) => {
      const id = timeout(() => reject(new Error("output_reply_timeout")), ms);
      Promise.resolve(promise).then(
        value => { clearTimeoutFn(id); resolve(value); },
        error => { clearTimeoutFn(id); reject(error); }
      );
    });
  }
  function releaseOutput() {
    const own = outputLease;
    if (!own) return outputRestore;
    outputLease = null;
    clearTimeoutFn(own.timer);
    const ids = [...(own.ids || [own.id])];
    outputRestore = Promise.resolve().then(async () => {
      for (const id of ids) {
        if (!id || own.released?.has(id)) continue;
        own.released.add(id);
        try { await boundCall(env.audioOutput("release", id), 1500); } catch { /* Lautstärke darf das Mikrofon nicht sperren. */ }
      }
      return true;
    }, () => false);
    return outputRestore;
  }
  function keepRecording(message, reason) {
    const own = currentTake;
    if (!own?.started || own.finishing || !liveTake(own)) return;
    if (reason !== "user_limit") own.reason ||= reason;
    own.limitNote ||= message;
    if (!own.stopping) stop();
  }
  function startOutputPulse(own, gen) {
    const freshId = () => env.newLeaseId ? env.newLeaseId() : globalThis.crypto.randomUUID();
    const opsFor = () => ({
      beat: (leaseId) => env.audioOutput("beat", leaseId),
      acquire: (leaseId) => env.audioOutput("acquire", leaseId),
      release: (leaseId) => env.audioOutput("release", leaseId),
      cancelled: () => !isLive(gen) || outputLease !== own,
      now,
    });
    const continuePulse = () => {
      if (isLive(gen) && outputLease === own) own.timer = timeout(pulse, 1000);
    };
    const pulse = async () => {
      if (!isLive(gen) || outputLease !== own || !own.ready) return;
      try {
        const age = now() - own.since;
        if (age >= VOICE_LEASE_GIVE_UP_MS) {
          keepRecording("Systemton-Schutz läuft aus. Vorhandene Aufnahme wird erkannt.", "output_expired");
          return;
        }
        if (age >= VOICE_LEASE_ROTATE_MS) {
          const rotated = await voiceRotateHeldLease(own, opsFor(), freshId());
          if (!isLive(gen) || outputLease !== own || rotated === false) return;
        }
        await env.audioOutput("beat", own.id);
        own.lastBeat = now();
        continuePulse();
      } catch {
        if (!isLive(gen) || outputLease !== own) return;
        try {
          const recovered = await voiceReplaceLease(own, opsFor(), freshId());
          if (!isLive(gen) || outputLease !== own || recovered === false) return;
          own.lastBeat = now();
          continuePulse();
        } catch {
          if (isLive(gen)) keepRecording("Systemton-Schutz verloren. Vorhandene Aufnahme wird erkannt.", "output_lost");
        }
      }
    };
    own.timer = timeout(pulse, 1000);
  }
  async function acquireOutput(gen, startup) {
    if (typeof env.audioOutput !== "function") return true;
    const id = env.newLeaseId ? env.newLeaseId() : globalThis.crypto.randomUUID();
    const own = { id, gen, timer: null, since: now(), ids: [id], released: new Set(), lastBeat: now(), ready: false };
    outputLease = own;
    // Mute and pause run in the worker. A stuck worker must not hold the microphone or the speech service.
    const attempt = boundCall(env.audioOutput("acquire", id), 12000).then(
      (result) => {
        if (!isLive(gen) || outputLease !== own) {
          void boundCall(env.audioOutput("release", id), 1500).catch(() => {});
          return false;
        }
        own.ready = true;
        Object.assign(startup, startupNumbers(result?.timing, ["duckHandlerMs"]));
        startOutputPulse(own, gen);
        return true;
      },
      () => {
        if (outputLease === own && !own.ready) {
          outputLease = null;
          clearTimeoutFn(own.timer);
          void boundCall(env.audioOutput("release", id), 1500).catch(() => {});
        }
        return false;
      }
    );
    const quick = await Promise.race([
      attempt,
      new Promise((resolve) => timeout(() => resolve("slow"), DUCK_WAIT_CAP_MS)),
    ]);
    if (quick === "slow") startup.duckWaitCapped = 1;
    return isLive(gen);
  }

  function release() {
    clearTimeoutFn(timer);
    timer = null;
    if (stream) {
      try {
        stream.getTracks().forEach((track) => track.stop());
      } catch {}
      stream = null;
    }
    return releaseOutput();
  }

  function discard(message = "Diktat abgebrochen.", nextPhase = "idle", reason = "cancelled") {
    const startTiming = startDiagnostic && phase === "preparing" ? {
      ...startDiagnostic.startup,
      ...(startDiagnostic.beginCompleteAt === null ? {} : { postBeginMs: Math.max(0, startupNow() - startDiagnostic.beginCompleteAt) }),
      [nextPhase === "error" ? "startFailed" : "startCancelled"]: 1,
      startStage: startDiagnostic.stage,
      startWaitMs: Math.max(0, now() - startDiagnostic.since),
      stageWaitMs: Math.max(0, now() - startDiagnostic.stageAt),
    } : undefined;
    if (startTiming) startDiagnostic.cancelTiming = startTiming;
    const own = currentTake;
    if (own) {
      revokeBrowserTarget(own);
      own.canSend = false; own.reason = reason; own.stopping = true;
      if (own.retry) {
        own.retry.aborted ||= nextPhase === "error" || disposed;
        if (nextPhase === "idle" && !disposed) own.retry.dismissed = true;
        own.retry.released = null;
        if (nextPhase === "error") own.retry.error = String(message).slice(0, 400);
      }
    }
    generation += 1;
    if (controller) {
      controller.abort();
      controller = null;
    }
    const stoppingRecorder = recorder;
    if (own?.started && stoppingRecorder && !own.finishing) waitForStop(own);
    if (stoppingRecorder && stoppingRecorder.state !== "inactive") {
      try { stoppingRecorder.stop(); } catch {}
    }
    if (own && !own.started && !own.recovered) void finishTake(own);
    recorder = null;
    const restoring = release();
    if (own?.retry) Promise.resolve(restoring).then(confirmed => {
      own.retry.released = confirmed === true; retryChanged();
    }, () => { own.retry.released = false; retryChanged(); });
    if (ticket && env.cancel) {
      env.cancel(ticket, startTiming).catch(() => {});
    }
    ticket = null;
    target = null;
    publish(nextPhase, message);
    retryChanged();
  }

  const liveTake = (own) => currentTake === own && isLive(own.gen);
  const originalTarget = own => {
    if (own.browserCapture) {
      return !!own.browserLease && !own.browserCapture.signal.aborted &&
        env.getBrowserPort() === own.browserPort && env.isTargetCurrent?.(own.target) === true;
    }
    return !(own.strictTarget || own.recovered || own.partial) ||
      (own.target?.key === own.requestedTarget && env.isTargetCurrent?.(own.target) === true);
  };
  function revokeBrowserTarget(own) {
    if (!own.browserCapture) return;
    own.browserCapture.abort();
    const lease = own.browserLease;
    own.browserLease = null;
    try { lease?.revoke(); } catch {}
  }
  const changed = () => { try { env.onRecoveryChange?.(); } catch {} };
  const warning = (message) => { try { env.onRecoveryWarning?.(message); } catch {} };
  function closeTicket(own, timing) {
    if (!own.ticket || own.ticketClosed || !env.cancel) return;
    own.ticketClosed = true;
    Promise.resolve(env.cancel(own.ticket, timing)).catch(() => {});
  }
  const startBackgroundBuffer = createVoiceBackgroundBuffer();
  const recovery = (own, operation, input) => (own.native ? env.localRecovery : env.recovery)(operation, input);
  function sealReason(own) {
    const reason = own.reason || (own.normalStop ? "stopped" : "interrupted");
    return own.bytes > 0 && !own.retry.dismissed ? `retry_${reason}` : reason;
  }
  function rememberSaved(own, saved) {
    const found = saved?.id === own.id ? verifiedVoiceRetry(saved) : null;
    own.retry.saved = found && found.bytes <= own.bytes && found.chunks <= own.seq && found.expiresAt > now() ? found : null;
  }
  function rememberLocalCommit(own, order) {
    if (order <= (retryState.acceptedOrder || 0) || !Number.isSafeInteger(order)) return;
    retryState.acceptedOrder = order;
    retryState.current = own.browserCapture ? null : own.retry;
    if (retryState.pending === own.retry) retryState.pending = null;
    retryChanged();
  }
  function checkpointOrdinaryTake(own) {
    // Recognition uses in-memory audio without waiting for the local seal.
    own.retry.bufferPending = true;
    const sealed = Promise.all([own.chain, own.backgroundBuffer]).then(() => {
      if (!own.id) return null;
      const input = {
        take: own.id,
        complete: own.normalStop === true && !own.writeFailed && !own.failed && !own.reason && own.acked === own.bytes,
        reason: sealReason(own),
      };
      if (own.native && own.acked > 0) own.retry.sealInput = input;
      return recovery(own, "seal", input);
    }).catch(() => null).then(saved => {
      rememberSaved(own, saved);
      if (own.native && own.retry.saved) rememberLocalCommit(own, saved.order);
      if (own.native && own.bytes > 0 && !own.acked && !own.retry.saved && currentTake === own && !disposed) {
        warning("Speichern dieser Aufnahme nicht bestätigt. Der letzte gesicherte Ton bleibt erhalten.");
      }
      own.retry.bufferPending = false;
      if (retryState.pending === own.retry && (saved || !own.id)) retryState.pending = null;
      retryChanged();
      return saved;
    });
    return () => {
      if (own.native || own.browserCapture) return;
      void sealed.then(async saved => {
        if (saved?.bytes !== own.bytes || saved.chunks !== own.seq) return;
        const attempt = await recovery(own, "processing", { take: own.id });
        if (!attempt?.attemptId) return;
        try { await recovery(own, "complete", { take: own.id, attemptId: attempt.attemptId }); }
        catch { await recovery(own, "interrupt", { take: own.id, attemptId: attempt.attemptId }); }
      }).catch(() => {});
    };
  }
  function finishTake(own, _restored = true, timing = {}, finishAt = now()) {
    if (!own.id && !own.backgroundBuffer) return Promise.resolve(); // A blocking create has its own continuation.
    if (own.finishing) return own.finishing;
    own.finishing = (async () => {
      own.partial = !!own.reason && own.reason !== "user_limit";
      if (liveTake(own) && own.canSend) publish("saving", own.limitNote || "Aufnahme wird abgeschlossen …");
      if (liveTake(own) && !own.strictTarget && !own.recovered && own.started && own.ticket && own.chunks.length &&
          voiceAudioSendable(own, { bytes: own.bytes, chunks: own.chunks.length })) {
        const afterInsert = checkpointOrdinaryTake(own);
        const BlobClass = env.Blob || globalThis.Blob;
        const blob = new BlobClass(own.chunks, { type: own.mime });
        if (blob.size === own.bytes) await sendTake(own, blob, timing, finishAt, afterInsert);
        else discard("Keine vollständige Aufnahme bestätigt.", "error", "empty_take");
        return;
      }
      if (own.backgroundBuffer) {
        // Empty or cancelled take: close its own eventual buffer, never send it.
        checkpointOrdinaryTake(own);
        if (liveTake(own) && own.canSend) discard(own.limitNote || "Keine Aufnahme erfasst.", "error", own.reason || "empty_take");
        return;
      }
      await boundCall(own.chain, 2000).catch(() => {});
      let saved = null;
      try {
        saved = await boundCall(env.recovery("seal", { take: own.id,
          complete: own.normalStop === true && !own.writeFailed && !own.failed && !own.reason && own.acked === own.bytes,
          reason: sealReason(own) }), 2000);
      } catch { saved = null; }
      rememberSaved(own, saved);
      retryChanged();
      const local = own.normalStop === true && own.canSend === true && own.bytes > 0 && own.chunks.length > 0
        ? { bytes: own.bytes, chunks: own.seq, complete: true, local: true }
        : null;
      if (!voiceAudioSendable(own, saved)) saved = local;
      changed();
      if (!liveTake(own) || !own.canSend) return;
      // Volume restore and a late save must not cut a released recording off from transcription.
      if (!voiceAudioSendable(own, saved) && !saved?.local) {
        discard(own.limitNote || "Aufnahme unterbrochen.", "error", own.reason || "incomplete");
        return;
      }
      const BlobClass = env.Blob || globalThis.Blob;
      const blob = new BlobClass(own.chunks, { type: own.mime });
      if (!blob.size || blob.size !== own.bytes) {
        discard("Keine vollständige Aufnahme bestätigt.", "error", "empty_take");
        return;
      }
      await sendTake(own, blob, timing, finishAt);
    })().finally(() => {
      revokeBrowserTarget(own);
      own.chunks = [];
      if (own.retry) own.retry.settling = false;
      changed(); retryChanged();
    });
    return own.finishing;
  }
  async function sendTake(own, blob, timing = {}, finishAt = now(), afterInsert = null) {
    if (!liveTake(own) || !own.canSend) return;
    try {
      if (own.partial && !own.browserCapture) env.onRecoveryStart?.();
      publish("transcribing", "Sprache wird erkannt …");
      let attempt = null;
      if (!afterInsert) {
        try {
          const claim = recovery(own, "processing", { take: own.id });
          attempt = await boundCall(claim, own.native ? 6000 : 2000).catch(error => {
            // A late successful claim is ours to release, never to send.
            void Promise.resolve(claim).then(late => late?.attemptId ?
              recovery(own, "interrupt", { take: own.id, attemptId: late.attemptId }) : null).catch(() => {});
            throw error;
          });
        } catch { attempt = null; }
      }
      if (attempt?.attemptId) {
        own.attemptId = attempt.attemptId;
        own.processingOwned = true;
      }
      if (!liveTake(own) || !own.canSend) return;
      if ((own.strictTarget || own.recovered) && !own.processingOwned) throw new Error("Lokale Aufnahme konnte nicht zur Erkennung freigegeben werden.");
      const encodeAt = now();
      const audioBase64 = await env.toBase64(blob);
      timing.encodeMs = Math.max(0, now() - encodeAt);
      if (!liveTake(own) || !own.canSend) return;
      own.controller = new AbortController();
      controller = own.controller;
      const rpcAt = now();
      timing.beforeRpcMs = Math.max(0, rpcAt - finishAt);
      if (!originalTarget(own)) throw new Error("Ursprüngliches Diktatziel nicht mehr aktiv. Kein Serverversand.");
      const request = env.transcribe({ ticket: own.ticket, audio: audioBase64, mime: own.mime,
        ...(own.strictTarget && own.attemptId ? { take: own.id, attemptId: own.attemptId, target: own.target.key } : {}),
        seconds: Math.min(600, Math.max(0.5, (now() - own.startTime) / 1000)), clientTiming: { ...timing } }, own.controller.signal);
      const result = own.strictTarget ? await request : await boundCall(request, 60_000).catch(error => {
        if (error.message !== "output_reply_timeout") throw error;
        own.controller.abort();
        throw new Error("Spracherkennung hat nach 60 Sekunden nicht geantwortet.");
      });
      if (!liveTake(own) || !own.canSend) return;
      timing.rpcMs = Math.max(0, now() - rpcAt);
      if (!originalTarget(own)) throw new Error("Ursprüngliches Diktatziel geändert. Text nicht eingefügt.");
      const rawText = result?.text;
      if (typeof rawText !== "string" || !rawText.trim()) throw new Error(result?.error || "Kein verständlicher Text erkannt.");
      const insertAt = now();
      const attemptId = own.attemptId;
      const isCurrent = () => liveTake(own) && own.canSend && own.attemptId === attemptId && originalTarget(own);
      if (!isCurrent()) return;
      // An ambiguous insertion must never become a one-click duplicate.
      if (own.retry) { own.retry.insertionStarted = true; retryChanged(); }
      const inserted = await env.onTranscript(own.browserCapture ? rawText : rawText.trim(), own.target, {
        recovered: own.recovered === true || own.partial, strictTarget: own.strictTarget === true, isCurrent,
        ...(own.browserCapture && { insertBrowser: text => {
          if (!isCurrent() || own.browserInsertAttempted) return false;
          own.browserInsertAttempted = true;
          return own.browserLease.insert(text);
        } }),
      });
      timing.insertMs = Math.max(0, now() - insertAt);
      if (!isCurrent()) {
        warning("Einfügung nach Abbruch nicht eindeutig bestätigt. Aufnahme bleibt erhalten; vor Wiederverarbeitung Text prüfen.");
        if (liveTake(own) && (own.browserCapture || own.strictTarget || own.recovered || own.partial)) {
          discard("Diktatziel nicht mehr eindeutig. Vorhandenen Text prüfen.", "error", "target_changed");
        }
        return;
      }
      if (inserted !== true) throw new Error(own.browserCapture
        ? "Einfügen im ursprünglichen Browserfeld nicht bestätigt." : "Texteinfügung nicht bestätigt.");
      revokeBrowserTarget(own);
      if (own.strictTarget) await env.accepted?.(own.ticket).catch(() => warning("Text eingefügt; Serverquittung offen. Kein erneutes Einfügen oder Senden."));
      // A metadata error after insertion must never cause automatic duplicate processing.
      if (afterInsert) afterInsert();
      else if (own.processingOwned && !own.browserCapture) await recovery(own, "complete", { take: own.id, attemptId }).catch(() => warning("Text eingefügt; Pufferbereinigung nicht bestätigt. Vor erneutem Verarbeiten Text prüfen."));
      if (!liveTake(own) || !own.canSend) return;
      ticket = null; target = null; controller = null;
      if (retryState.current === own.retry) retryState.current = null;
      retryChanged();
      publish("done", own.browserCapture ? "Diktat im Browserfeld eingefügt." : own.limitNote
        ? `${own.limitNote} Text eingefügt.`
        : own.recovered ? "Gesicherte Aufnahme eingefügt · AutoSend bleibt aus." : `Diktat eingefügt (${result.provider || "Sprachdienst"}).`,
         own.recovered === true || own.partial, !!own.browserCapture);
    } catch (err) {
      if (liveTake(own)) discard(err.message || "Verarbeitung fehlgeschlagen.", "error", "transcribe_failed");
    } finally {
      revokeBrowserTarget(own);
      if (own.processingOwned) await recovery(own, "interrupt", { take: own.id, attemptId: own.attemptId }).catch(() => {});
      own.processingOwned = false;
      timing.totalClientMs = Math.max(0, now() - finishAt);
      closeTicket(own, timing); changed();
    }
  }

  async function start(destination) {
    if (disposed || ["preparing", "recording", "saving", "transcribing"].includes(phase)) {
      return;
    }
    stopRequested = false;
    stopIssuedAt = null;
    const startIssuedAt = now();
    const startDeadlineAt = Date.now() + VOICE_START_WAIT_MS;
    const startup = {};
    const diagnostic = { startup, since: startIssuedAt, stageAt: startIssuedAt, stage: 1, beginCompleteAt: null };
    startDiagnostic = diagnostic;

    try {
      target = destination === "browser"
        ? { kind: "browser", key: "browser-dictation", sessionKey: env.getBrowserSessionKey() }
        : env.getTarget();
    } catch (err) {
      publish("error", `OpenCode-Eingabefeld nicht erreichbar: ${err.message || err.name || "Unbekannter Fehler"}`);
      return;
    }
    if (!target) {
      publish("error", "Bitte zuerst einen Chat mit Texteingabefeld öffnen.");
      return;
    }

    const currentGen = ++generation;
    const own = { gen: currentGen, target, requestedTarget: target.key, ticket: null, id: null, canSend: true, reason: null, startup,
      chain: Promise.resolve(), chunks: [], bytes: 0, seq: 0, acked: 0, failed: false, writeFailed: false,
      started: false, stopping: false, normalStop: false, startTime: now(), stopAt: null };
    if (destination === "browser") own.browserCapture = new AbortController();
    currentTake = own;
    publish("preparing", "Mikrofon startet …");
    const startTimeout = timeout(() => {
      if (!isLive(currentGen) || phase !== "preparing") return;
      const step = ({ 0: "Browserfeld", 1: "OpenCode", 2: "Systemton", 3: "Mikrofonzugriff", 4: "Aufnahmestart", 5: "Kurzpuffer" })[diagnostic.stage];
      discard(`Mikrofonstart abgebrochen: ${step} antwortet nicht rechtzeitig. Keine Aufnahme gesendet.`, "error", "start_timeout");
    }, VOICE_START_WAIT_MS);

    try {
      if (own.browserCapture) {
        diagnostic.stage = 0;
        diagnostic.stageAt = now();
        own.browserPort = env.getBrowserPort();
        if (!own.browserPort || !target.sessionKey) throw new Error("Browser-Diktat ist hier nicht verfügbar.");
        own.browserLease = await own.browserPort.capture(own.browserCapture.signal);
        if (!liveTake(own)) { revokeBrowserTarget(own); return; }
        if (!own.browserLease) throw new Error("Kein beschreibbares Browserfeld für dieses Diktat gebunden.");
        if (!originalTarget(own)) throw new Error("Browserfeld vor Aufnahmestart gewechselt.");
        diagnostic.stage = 1;
        diagnostic.stageAt = now();
      }
      const beginAt = now();
      const attempt = await env.begin(target.key, startup);
      diagnostic.beginCompleteAt = startupNow();
      startup.beginMs = Math.max(0, now() - beginAt);
      Object.assign(startup, startupNumbers(attempt?.startTiming,
        ["beginHandlerMs", "beginConfigMs", "beginActiveMs", "beginResolveMs"]));
      if (!isLive(currentGen)) {
        if (attempt?.ticket) await env.cancel(attempt.ticket, { ...startup, ...diagnostic.cancelTiming });
        return;
      }
      ticket = attempt.ticket;
      own.ticket = attempt.ticket;
      own.strictTarget = attempt.strictTarget === true;
      own.native = !own.strictTarget && env.localRecoveryRequired === true;
      trackRetry(own);
      if (!originalTarget(own)) throw new Error("Diktatziel während Start geändert. Kein Mikrofonstart.");

      const mediaDevices = env.mediaDevices || globalThis.navigator?.mediaDevices;
      const MediaRecorderClass = env.MediaRecorder || globalThis.MediaRecorder;

      if (!mediaDevices?.getUserMedia || !MediaRecorderClass) {
        throw new Error("Mikrofonaufnahme wird von dieser Umgebung nicht unterstützt.");
      }

      const preferredMimes = [
        "audio/webm;codecs=opus",
        "audio/webm",
        "audio/ogg;codecs=opus",
        "audio/mp4",
      ];
      const mimeType = preferredMimes.find((mime) =>
        MediaRecorderClass.isTypeSupported ? MediaRecorderClass.isTypeSupported(mime) : true
      ) || "audio/webm";

      if (typeof env.recovery !== "function") throw new Error("Aufnahmesicherung fehlt; Aufnahme nicht gestartet.");
      own.mime = mimeType.split(";")[0];
      const recoveryAt = now();
      if (own.native || (env.backgroundBuffer === true && !own.strictTarget && typeof env.createBuffer === "function")) {
        const deadline = Date.now() + VOICE_BACKGROUND_BUFFER_MS;
        own.backgroundBuffer = startBackgroundBuffer(own, async () => {
          try {
            return await (own.native ? recovery(own, "create", { mime: own.mime }) :
              boundCall(env.createBuffer(own.mime, deadline), VOICE_BACKGROUND_BUFFER_MS));
          }
          finally { startup.recoveryCreateMs = Math.max(0, now() - recoveryAt); }
        }).then(created => { if (created) retryChanged(); return created; });
      } else {
        diagnostic.stage = 5; diagnostic.stageAt = recoveryAt;
        let take;
        try {
          take = await (env.createBuffer ? env.createBuffer(own.mime, startDeadlineAt) : env.recovery("create", { mime: own.mime }));
        } finally { startup.recoveryCreateMs = Math.max(0, now() - recoveryAt); }
        if (!take?.id || take.mime !== own.mime) throw new Error("Aufnahmesicherung nicht bestätigt.");
        own.id = take.id;
        own.retry.id = take.id;
        if (!isLive(currentGen)) { await finishTake(own); return; }
      }

      // Before getUserMedia: the returned stream can already acoustically capture.
      const duckAt = now();
      diagnostic.stage = 2; diagnostic.stageAt = duckAt;
      if (!await acquireOutput(currentGen, startup)) return;
      if (own.browserCapture && !originalTarget(own)) throw new Error("Browserfeld vor Aufnahmestart gewechselt.");
      startup.duckAcquireMs = Math.max(0, now() - duckAt);
      const mediaAt = now();
      diagnostic.stage = 3; diagnostic.stageAt = mediaAt;
      const acquiredStream = await mediaDevices.getUserMedia({ audio: true, video: false });
      startup.mediaOpenMs = Math.max(0, now() - mediaAt);
      if (!isLive(currentGen)) {
        acquiredStream.getTracks().forEach((track) => track.stop());
        return;
      }
      stream = acquiredStream;
      if (own.browserCapture && !originalTarget(own)) throw new Error("Browserfeld vor Aufnahmestart gewechselt.");

      const mediaRec = new MediaRecorderClass(stream, { mimeType, audioBitsPerSecond: 64000 });
      recorder = mediaRec;
      if ((mediaRec.mimeType || mimeType).split(";")[0] !== own.mime) throw new Error("Aufnahmeformat geändert.");
      own.startTime = now();
      const maxBytes = Math.min(attempt.maxBytes || 6291456, 6291456);

      mediaRec.ondataavailable = (event) => {
        // Final data belongs to THIS take, even after cancel/dispose or a newer generation.
        if (!event.data?.size || own.finishing || own.failed) return;
        const chunk = event.data;
        if (voiceAdmitChunk(own, chunk, maxBytes) === "keep") {
          if (liveTake(own)) keepRecording("Aufnahmegrenze erreicht. Vorhandene Aufnahme wird erkannt.", "take_limit");
          return;
        }
        const seq = own.seq++;
        own.bytes += chunk.size; own.chunks.push(chunk);
        own.chain = own.chain.then(async () => {
          if (own.writeFailed) return;
          if (own.backgroundBuffer && !await own.backgroundBuffer) return;
          const data = await env.toBase64(chunk);
          const request = recovery(own, "append", { take: own.id, seq, data });
          const ack = own.native ? await request : await boundCall(request, 6000);
          if (ack.bytes !== own.acked + chunk.size || ack.chunks !== seq + 1) throw new Error("checkpoint_unconfirmed");
          own.acked = ack.bytes;
          if (own.native && seq === 0) rememberLocalCommit(own, ack.order);
        }).catch(() => {
          own.writeFailed = true;
          if (own.backgroundBuffer) return; // The bounded recording in memory remains usable.
          own.reason = own.reason || "persistence_failed";
          if (liveTake(own) && !own.stopping && !own.finishing) keepRecording("Speicherfehler. Vorhandene Aufnahme wird erkannt.", "persistence_failed");
        });
      };

      mediaRec.onerror = () => {
        if (isLive(currentGen)) keepRecording("Mikrofonaufnahme fehlgeschlagen. Vorhandene Aufnahme wird erkannt.", "recorder_error");
      };

      mediaRec.onstop = () => finishStopped(own, !own.stopping ? "recorder_ended" : undefined);

      for (const track of acquiredStream.getAudioTracks?.() || acquiredStream.getTracks())
        track.addEventListener?.("ended", () => {
          if (liveTake(own) && !own.stopping) keepRecording("Mikrofon getrennt. Vorhandene Aufnahme wird erkannt.", "device_lost");
        });

      const recorderAt = now();
      diagnostic.stage = 4; diagnostic.stageAt = recorderAt;
      mediaRec.start(500);
      own.started = true;
      startup.recorderStartMs = Math.max(0, now() - recorderAt);
      startup.postBeginMs = Math.max(0, startupNow() - diagnostic.beginCompleteAt);
      startup.startToRecordingMs = Math.max(0, now() - startIssuedAt);
      publish("recording", "Mikrofon nimmt auf · erneut drücken zum Beenden.");

      if (stopRequested) {
        stopRequested = false;
        timeout(() => {
          if (isLive(currentGen) && mediaRec.state === "recording") {
            stop();
          }
        }, 200);
      }

      const limitMs = voiceRecordingTimerMs(readVoiceRecordingLimit());
      if (limitMs > 0) {
        timer = timeout(() => {
          if (isLive(currentGen) && mediaRec.state === "recording") {
            keepRecording("Eingestellte Aufnahmezeit erreicht. Vorhandene Aufnahme wird erkannt.", "user_limit");
          }
        }, limitMs);
      }
    } catch (err) {
      if (isLive(currentGen)) {
        discard(
          err.name === "NotAllowedError"
            ? "Mikrofonzugriff wurde vom System/Browser verweigert."
            : err.message || "Mikrofon konnte nicht geöffnet werden.",
          "error", "start_failed"
        );
      }
    } finally { clearTimeoutFn(startTimeout); }
  }

  function finishStopped(own, reason) {
    if (own.finishing) return own.finishing;
    const eventAt = now();
    const finishAt = own.stopAt ?? eventAt;
    clearTimeoutFn(own.finishTimer);
    own.finishTimer = null;
    if (own.canSend) {
      own.normalStop = true; // An inactive recorder can still have usable audio.
      own.stopping = true;
      if (reason) {
        own.reason ||= reason;
        own.limitNote ||= "Aufnahme unerwartet beendet. Vorhandener Ton wird erkannt.";
      }
    }
    // Never release a newer take's tracks, timer, lease, ticket or target.
    if (liveTake(own)) { recorder = null; release(); }
    return finishTake(own, true, { ...own.startup, stopEventMs: Math.max(0, eventAt - finishAt), restoreMs: 0 }, finishAt);
  }
  function waitForStop(own) {
    clearTimeoutFn(own.finishTimer);
    own.finishTimer = timeout(() => { void finishStopped(own, "recorder_stop_missing"); }, 800);
  }
  function stop() {
    if (phase === "preparing") {
      stopRequested = true;
      return;
    }
    const own = currentTake;
    if (phase === "recording" && own?.started && recorder) {
      if (stopIssuedAt === null) stopIssuedAt = now();
      own.stopAt = stopIssuedAt;
      own.normalStop = true;
      own.stopping = true;
      const stoppingRecorder = recorder;
      if (stoppingRecorder.state === "inactive") own.reason ||= "recorder_ended";
      publish("saving", "Aufnahme wird beendet …");
      releaseOutput();
      waitForStop(own);
      try {
        if (stoppingRecorder.state !== "inactive") stoppingRecorder.stop();
      } catch {
        void finishStopped(own, "recorder_stop_failed");
      }
    }
  }

  async function reprocess(id, confirmPartial, recoveredTarget) {
    if (disposed || ["preparing", "recording", "saving", "transcribing"].includes(phase)) throw new Error("recorder_busy");
    if (recoveredTarget?.kind === "browser" || env.isTargetCurrent?.(recoveredTarget) !== true) return;
    const own = { gen: ++generation, target: recoveredTarget, requestedTarget: recoveredTarget.key, ticket: null, id, canSend: true,
      native: retryState.current?.native === true,
      recovered: true, started: false, chunks: [], startTime: now(), chain: Promise.resolve() };
    const previousRetry = retryState.current;
    trackRetry(own, previousRetry);
    currentTake = own; target = recoveredTarget; ticket = null; controller = null;
    env.onRecoveryStart?.(); // Suppress any pending AutoSend BEFORE awaiting or inserting.
    publish("saving", "Gesicherte Aufnahme wird lokal geprüft …");
    try {
      const meta = await recovery(own, "prepare", { take: id, ...(own.native ? {} : { confirm: true }), confirmPartial });
      const expected = own.retry.saved;
      if (meta.id !== id || meta.bytes !== expected.bytes || meta.chunks !== expected.chunks ||
          meta.complete !== expected.complete) throw new Error("recovery_source_changed");
      own.mime = meta.mime;
      if (own.native) own.chunks.push(env.fromBase64(meta.audio));
      for (let seq = 0; !own.native && seq < meta.chunks; seq++) {
        if (!liveTake(own)) return;
        const part = await env.recovery("readChunk", { take: id, seq, readToken: meta.readToken });
        if (!liveTake(own)) return;
        own.chunks.push(env.fromBase64(part.data));
      }
      if (!liveTake(own)) return;
      if (!originalTarget(own)) throw new Error("target_changed");
      const request = env.begin(own.target.key, {});
      const attempt = await boundCall(request, VOICE_START_WAIT_MS).catch(error => {
        void Promise.resolve(request).then(late => late?.ticket ? env.cancel(late.ticket) : null).catch(() => {});
        throw error;
      });
      own.ticket = attempt.ticket;
      own.strictTarget = attempt.strictTarget === true;
      if (own.native && own.strictTarget) throw new Error("recovery_provider_changed");
      if (!liveTake(own)) { closeTicket(own); return; }
      ticket = own.ticket;
      const BlobClass = env.Blob || globalThis.Blob;
      const blob = new BlobClass(own.chunks, { type: own.mime });
      if (blob.size !== meta.bytes) throw new Error("recovery_size_mismatch");
      await sendTake(own, blob);
    } catch {
      if (liveTake(own)) discard("Wiederverarbeitung nicht bestätigt. Gesicherte Aufnahme bleibt erhalten.", "error", "reprocess_failed");
    } finally {
      closeTicket(own); own.chunks = [];
      own.retry.settling = false;
      changed(); retryChanged();
    }
  }

  return {
    start,
    stop,
    toggleBrowser() {
      if (currentTake?.browserCapture && phase === "recording") stop();
      else if (currentTake?.browserCapture && phase === "preparing") discard();
      else return start("browser");
    },
    isBrowserActive: () => !!currentTake?.browserCapture &&
      ["preparing", "recording", "saving", "transcribing"].includes(phase),
    getRetry,
    restoreRetry,
    retryLast,
    canDismissRecovery,
    dismissRecovery,
    cancel: discard,
    toggle() {
      if (phase === "recording" || phase === "preparing") {
        stop();
      } else {
        start();
      }
    },
    browserPortChanged(port) {
      if (target?.kind === "browser" && currentTake.browserPort && currentTake.browserPort !== port) {
        discard("Ursprüngliches Browserfeld nicht mehr verfügbar.", "error", "target_changed");
      }
    },
    targetChanged(newKey) {
      if (target?.kind === "browser") {
        if (target.sessionKey !== newKey) {
          discard("Ursprüngliches Browserfeld nicht mehr verfügbar.", "error", "target_changed");
        }
        return;
      }
      if ((currentTake?.strictTarget || currentTake?.recovered || currentTake?.partial) &&
          target && (target.kind === "question" ? target.sessionKey : target.key) !== newKey) {
        discard("Diktatziel geändert. Serverauftrag abgebrochen.", "error", "target_changed");
        return;
      }
      if (newKey && target) {
        target.key = newKey;
      }
    },
    dispose() {
      disposed = true;
      discard("Beendet.");
      if (retryState.notify === retryListener) retryState.notify = null;
    },
    getPhase: () => phase,
  };
}

// 3. SOLID COMPONENT HELPER
function el(component, props = {}) {
  return createComponent(Dynamic, mergeProps({ component }, props));
}

// Helper: Match keyboard shortcuts robustly (supporting modifier-only combinations as well)
function matchesShortcut(e, shortcutStr) {
  if (!shortcutStr) return false;
  const parts = shortcutStr.toLowerCase().split("+").map((s) => s.trim());
  
  const needsCtrl = parts.some((p) => ["ctrl", "control", "strg"].includes(p));
  const needsShift = parts.some((p) => ["shift", "umschalt"].includes(p));
  const needsAlt = parts.some((p) => p === "alt");
  const needsMeta = parts.some((p) => ["meta", "cmd", "command"].includes(p));

  const hasCtrl = e.ctrlKey || ["ControlLeft", "ControlRight"].includes(e.code);
  const hasShift = e.shiftKey || ["ShiftLeft", "ShiftRight"].includes(e.code);
  const hasAlt = e.altKey || ["AltLeft", "AltRight"].includes(e.code);
  const hasMeta = e.metaKey || ["MetaLeft", "MetaRight"].includes(e.code);

  if (needsCtrl !== hasCtrl) return false;
  if (needsShift !== hasShift) return false;
  if (needsAlt !== hasAlt) return false;
  if (needsMeta !== hasMeta) return false;

  const keyPart = parts.find((p) => !["ctrl", "control", "strg", "shift", "umschalt", "alt", "meta", "cmd", "command"].includes(p));
  
  // If the shortcut is pure modifier keys (e.g. Strg + Shift)
  if (!keyPart) {
    return true;
  }

  const pressedKey = (e.key || "").toLowerCase();
  const pressedCode = (e.code || "").toLowerCase();

  if (["pfeiltasten", "pfeil", "arrow", "arrows"].includes(keyPart)) {
    return ["arrowright", "arrowleft", "arrowup", "arrowdown"].includes(pressedKey);
  }

  if (keyPart === "space" && (pressedKey === " " || pressedKey === "space" || pressedCode === "space")) {
    return true;
  }

  return (
    pressedKey === keyPart ||
    pressedCode === `key${keyPart}` ||
    pressedCode === `digit${keyPart}` ||
    pressedCode === keyPart
  );
}

function formatShortcutReadable(shortcutStr) {
  if (!shortcutStr) return "Nicht festgelegt";
  return shortcutStr
    .toLowerCase()
    .split("+")
    .map((part) => {
      part = part.trim();
      if (["ctrl", "control", "strg"].includes(part)) return "Strg";
      if (["shift", "umschalt"].includes(part)) return "Umschalt";
      if (part === "alt") return "Alt";
      if (["cmd", "meta"].includes(part)) return "Cmd";
      if (["arrowup", "pfeiloben", "pfeil-oben"].includes(part)) return "Pfeiltaste Oben";
      if (["arrowdown", "pfeilunten", "pfeil-unten"].includes(part)) return "Pfeiltaste Unten";
      if (["arrowleft", "pfeillinks", "pfeil-links"].includes(part)) return "Pfeiltaste Links";
      if (["arrowright", "pfeilrechts", "pfeil-rechts"].includes(part)) return "Pfeiltaste Rechts";
      if (["pfeiltasten", "arrow", "arrows"].includes(part)) return "Beliebige Pfeiltaste";
      if (part === "intlbackslash") return "< > (neben Umschalt)";
      if (part === "space") return "Leertaste";
      if (part === "enter") return "Eingabe (Enter)";
      if (part === "tab") return "Tab";
      if (part === "backspace") return "Rücktaste";
      if (part === "capslock") return "Feststelltaste";
      if (part === "escape" || part === "esc") return "Esc";
      if (part === "insert") return "Einfg";
      if (part === "delete") return "Entf";
      if (part === "home") return "Pos 1";
      if (part === "end") return "Ende";
      if (part === "pageup") return "Bild Auf";
      if (part === "pagedown") return "Bild Ab";
      return part.toUpperCase();
    })
    .join(" + ");
}

// Shared verbatim by server validation and GUI action matching. No audio or I/O.
const VOICE_MODIFIERS = { ctrl: "ctrl", control: "ctrl", strg: "ctrl", shift: "shift", umschalt: "shift", alt: "alt", meta: "meta", cmd: "meta", command: "meta" };
function voiceBindingParts(value) {
  return String(value || "").toLowerCase().split("+").map(s => s.trim()).filter(Boolean).map(s => VOICE_MODIFIERS[s] || s);
}
function voiceBindingKey(value) {
  return voiceBindingParts(value).find(s => !VOICE_MODIFIERS[s]) || "";
}
function voiceKeyMatches(e, key) {
  const pressed = String(e.key || "").toLowerCase(), code = String(e.code || "").toLowerCase();
  if (["pfeiltasten", "pfeil", "arrow", "arrows"].includes(key)) return /^arrow(up|down|left|right)$/.test(pressed);
  if (key === "space") return pressed === " " || code === "space";
  if (key === "intlbackslash") return code === "intlbackslash" || (!code && ["<", ">"].includes(pressed));
  return !!key && (pressed === key || code === key || code === `key${key}` || code === `digit${key}`);
}
function matchesVoiceAction(e, binding, settings = {}) {
  const parts = voiceBindingParts(binding), key = voiceBindingKey(binding);
  if (!key || e.isComposing || !voiceKeyMatches(e, key)) return false;
  const inherited = settings.pushToTalk ? voiceBindingParts(settings.shortcut).filter(s => VOICE_MODIFIERS[s]) : [];
  // Preserve the old ISO stop key with Ctrl/Shift held, but never swallow Alt/Meta accidentally.
  if (parts.length === 1 && key === "intlbackslash") inherited.push("ctrl", "shift");
  for (const mod of ["ctrl", "shift", "alt", "meta"]) {
    const required = parts.includes(mod), held = !!e[`${mod}Key`];
    if (required && !held || held && !required && !inherited.includes(mod)) return false;
  }
  return true;
}
function voiceBindingIssue(settings) {
  const labels = { shortcut: "Diktat-Taste", lockKey: "Einrast-Taste", cancelKey: "Abbrechen-Taste" };
  for (const name of Object.keys(labels)) {
    const value = settings[name], parts = voiceBindingParts(value);
    if (typeof value !== "string" || value.length > 160 || /(^\+|\+$|\+\+)/.test(value) || new Set(parts).size !== parts.length || parts.filter(s => !VOICE_MODIFIERS[s]).length > 1) return `${labels[name]}: ungültige Tastenbelegung.`;
    if (name !== "shortcut" && parts.length && !voiceBindingKey(value)) return `${labels[name]}: bitte eine Taste, bei Bedarf mit Zusatztasten, wählen.`;
  }
  // Compare actual event intersections, including PTT modifiers and the old arrow group.
  const candidates = [settings.shortcut, settings.lockKey, settings.cancelKey].map(voiceBindingKey).filter(Boolean);
  candidates.push("arrowup", "arrowdown", "arrowleft", "arrowright");
  for (const key of candidates) for (let mask = 0; mask < 16; mask++) {
    const e = { key, code: key, ctrlKey: !!(mask & 1), shiftKey: !!(mask & 2), altKey: !!(mask & 4), metaKey: !!(mask & 8) };
    const lock = matchesVoiceAction(e, settings.lockKey, settings), cancel = matchesVoiceAction(e, settings.cancelKey, settings);
    if (lock && cancel) return "Einrast- und Abbrechen-Taste müssen verschieden sein.";
    const startParts = voiceBindingParts(settings.shortcut);
    const start = voiceBindingKey(settings.shortcut) && voiceKeyMatches(e, voiceBindingKey(settings.shortcut)) && ["ctrl", "shift", "alt", "meta"].every(mod => startParts.includes(mod) === e[`${mod}Key`]);
    if (start && (lock || cancel)) return "Diktat-Taste und Aktionstasten müssen verschieden sein.";
  }
  return "";
}

function voiceMenuCheck(service, model, endpoint, local, now = Date.now()) {
  const check = local || (service?.id !== "local" ? service?.connection : null);
  if (!check || check.model !== model || (check.endpoint !== undefined && check.endpoint !== endpoint)) return null;
  if (check.state === "checking" || check.state === "unverified") return check;
  const time = Date.parse(check.checkedAt || "");
  if (!Number.isFinite(time)) return null;
  if (now - time > 120000 || time > now + 5000) return { state: "stale", model, checkedAt: check.checkedAt, message: "Letzte Prüfung ist nicht mehr aktuell." };
  return check;
}
function voiceMenuCheckLabel(check) {
  const time = Date.parse(check?.checkedAt || "");
  return Number.isFinite(time) ? "Letzte Prüfung: " + new Date(time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "";
}
function voiceMenuCheckMatches(job, revision, provider, model, endpoint) {
  return job.revision === revision && job.provider === provider && job.model === model && job.endpoint === endpoint;
}

function serviceIndicator(service, verification) {
  if (!service) return { tone: "is-error", label: "Kein Dienst gewählt" };
  if (verification?.state === "checking") return { tone: "is-warning", label: "Verbindung wird getestet …" };
  if (verification?.state === "stale") return { tone: "is-warning", label: "Prüfung veraltet" };
  if (verification?.state === "failed") {
    if (verification.code === "key_missing") return { tone: "is-missing", label: "Kein API-Schlüssel" };
    if (verification.code === "model_unavailable") return { tone: "is-warning", label: "API erreichbar · Modell fehlt" };
    return { tone: "is-error", label: verification.httpStatus ? `Fehler (HTTP ${verification.httpStatus})` : "Fehler" };
  }
  if (verification?.state === "access_ok") {
    return { tone: "is-ok", label: "API-Zugang geprüft ✓" };
  }
  if (service.keyState === "unknown") return { tone: "is-warning", label: "Schlüsselstatus unbekannt" };
  if (!service.keyPresent) return { tone: "is-missing", label: "Kein API-Schlüssel" };
  return { tone: "is-warning", label: "Ungeprüft" };
}

function providerConfig(service, model, endpoint) {
  if (!service?.id || !service.models?.length) throw new Error("Kein gültiger Diktierdienst ausgewählt.");
  const selected = service.models.find((entry) => entry.id === model) || service.models[0];
  return { provider: service.id, model: selected.id, endpoint: service.id === "local" ? endpoint || service.endpoint || "" : "" };
}

async function useVoiceProvider(call, service, model, endpoint) {
  const selection = providerConfig(service, model, endpoint);
  await call("configure", selection);
  const actual = await call("selection");
  if (actual?.provider !== selection.provider || actual?.model !== selection.model) {
    throw new Error("Anbieterwechsel wurde nicht bestätigt. Bitte nicht diktieren, bevor Anbieter und Modell übereinstimmen.");
  }
  return { ...actual, configured: service.id === "local" || service.keyPresent === true };
}

function voiceDockNotice(current, lastError) {
  if (["preparing", "recording", "saving", "transcribing"].includes(current.phase)) return null;
  const error = current.phase === "error" ? current.message : lastError;
  return error ? { tone: "error", text: "Spracheingabe: " + String(error).slice(0, 1200) } : null;
}

const voiceErrorEpisodes = new WeakMap();
function reportVoiceState(ctx, setState, next) {
  setState(next);
  if (next.phase !== "error") voiceErrorEpisodes.delete(ctx);
  if (next.phase === "error") {
    const signature = JSON.stringify([next.title || "Spracheingabe fehlgeschlagen", next.message]);
    if (voiceErrorEpisodes.get(ctx) === signature) return;
    voiceErrorEpisodes.set(ctx, signature);
    ctx.toast.show({
      variant: "error",
      title: next.title || "Spracheingabe fehlgeschlagen",
      description: next.message,
      persistent: false,
    });
  }
}

// The selected stop key ends recording, retaining text without auto-send.
const AUTO_SEND_DELAY_MS = 500;
function isAutoSendCancelKey(e, settings) {
  return matchesVoiceAction(e, settings?.cancelKey ?? "intlbackslash", settings);
}
function createAutoSendController() {
  let timer = null;
  let suppressed = false;
  function cancel() {
    if (timer === null) return false;
    clearTimeout(timer);
    timer = null;
    return true;
  }
  return {
    isPending: () => timer !== null,
    isSuppressed: () => suppressed,
    begin() { cancel(); suppressed = false; },
    suppress() { suppressed = true; cancel(); },
    schedule(fn, delay) {
      cancel();
      if (suppressed) return false;
      timer = setTimeout(() => { timer = null; fn(); }, delay);
      return true;
    },
    cancel,
  };
}

function createVoiceStatusLoader({ read, apply, failed, timeoutMs = 5000,
  set = setTimeout, clear = clearTimeout }) {
  let active = null;
  function invalidate() {
    const job = active;
    if (!job) return;
    active = null;
    job.controller.abort();
    clear(job.timer);
    job.finish(null);
  }
  function load() {
    if (active) return active.promise;
    const controller = new AbortController();
    const job = { controller, timer: null, finish: null, promise: null };
    job.promise = new Promise(resolve => { job.finish = resolve; });
    active = job;
    const finish = (data, error) => {
      if (active !== job) return;
      active = null;
      clear(job.timer);
      try {
        if (error) failed(error);
        else apply(data);
      } finally { job.finish(error ? null : data); }
    };
    job.timer = set(() => {
      const error = new Error("Status nach fünf Sekunden nicht verfügbar. Menü bleibt bedienbar; keine Aussage über Aufnahme oder Guthaben.");
      finish(null, error);
      controller.abort();
    }, timeoutMs);
    Promise.resolve().then(() => {
      if (active !== job) return null;
      return read(controller.signal);
    }).then(data => finish(data, null), error => finish(null, error));
    return job.promise;
  }
  return { load, invalidate };
}

const FREE_VOICE_SERVICES = ["groq", "mistral", "deepgram", "elevenlabs"];

// 4. MAIN PLUGIN SETUP
function setup(ctx) {
  const browserDictation = ctx.app.platform === "desktop" ? ctx.use(Contract.define("browser.dictation")) : null;
  const browserPort = () => {
    const live = browserDictation?.();
    return live?.status === "active" ? live.value : undefined;
  };
  const windowsDesktop = ctx.app.platform === "desktop";
  let recoveryBridge = null;
  try { if (windowsDesktop) recoveryBridge = ctx.main(VoiceDesktopRecovery); } catch {}
  const documentId = recoveryBridge ? (globalThis.__opencodeVoiceDocumentId ||= globalThis.crypto.randomUUID()) : null;
  async function localRecovery(operation, input) {
    // Let local, idempotent finalization span a background service restart.
    // A lost owner reply may also mean the old IPC invocation was cancelled;
    // the broker independently enforces the same owner on every attempt.
    const waits = operation === "seal" || operation === "resume" ? [300, 600, 2500, 5500]
      : operation === "append" ? [300, 600] : [];
    for (let attempt = 0; attempt <= waits.length; attempt++) {
      const controller = new AbortController();
      let timer;
      try {
        const request = recoveryBridge.operation({ operation, document: documentId, ...input }, { signal: controller.signal });
        return await Promise.race([request, new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error("recovery_reply_timeout"));
            controller.abort();
          }, operation === "create" ? VOICE_BACKGROUND_BUFFER_MS : operation === "prepare" ? 22_000 : 5_000);
        })]);
      } catch (error) {
        if (attempt === waits.length || error?.message?.includes("recovery_take_superseded")) {
          throw new Error("Lokale Diktatsicherung antwortet nicht.");
        }
      } finally { clearTimeout(timer); }
      await new Promise(resolve => setTimeout(resolve, waits[attempt]));
    }
  }
  const [voiceState, setVoiceState] = createSignal({
    phase: "idle",
    message: "Mikrofon bereit.",
  });
  const [configSnapshot, setConfigSnapshot] = createSignal(null);
  const [noticeDismissed, setNoticeDismissed] = createSignal(false);
  const [serviceChecks, setServiceChecks] = createSignal({});
  let lastStatusError = null;
  let lastHoppingProvider = "";
  let activeDialog = null;
  let pttLocked = false;
  const autoSendGate = createAutoSendController();
  let autoSendCancelKeyHeld = null; // Physical triggering key; independent of modifier-release order.
  let finishWithoutSendingRequested = false;

  async function rpcCall(method, input = {}, signal) {
    if (["configure", "saveKey", "deleteKey", "routing"].includes(method)) {
      statusLoader.invalidate();
      checkRevision++;
      setServiceChecks({});
      setConfigSnapshot(previous => previous ? ({ ...previous, services: previous.services?.map(service => ({ ...service, connection: null })) }) : previous);
    }
    let res;
    try {
      res = await ctx.client.rpc(Voice)[method](input, signal ? { signal } : undefined);
    } catch (err) {
      throw new Error(`Sprachdienst-Fehler bei ${method}: ${err.message || err}`);
    }
    if (!res || !res.ok) {
      throw new Error(res?.error?.message || `Aufruf von ${method} fehlgeschlagen.`);
    }
    if (method === "transcribe" && res.data?.text?.trim() && res.data.provider) {
      const provider = res.data.provider;
      lastHoppingProvider = res.data.hopping ? provider : "";
    }
    return res.data;
  }

  function recorderBusy() {
    return ["preparing", "recording", "saving", "transcribing"].includes(recorder.getPhase());
  }
  const statusLoader = createVoiceStatusLoader({
    read: signal => rpcCall("status", {}, signal),
    apply: data => { setConfigSnapshot(data); lastStatusError = null; },
    failed: error => { lastStatusError = error.message || "OpenCode-Sprachstatus nicht erreichbar."; },
  });
  onCleanup(() => statusLoader.invalidate());
  function fetchStatus() { return statusLoader.load(); }

  let questionTargetSequence = 0;
  let pendingQuestionTarget = null;
  let isMouseDownPtt = false;
  function visibleVoiceElement(node) {
    return !!node && node.isConnected !== false && !node.closest('[inert], [aria-hidden="true"]') &&
      (node.offsetParent !== null || node.getBoundingClientRect().width > 0);
  }
  function findQuestionDock() {
    if (typeof document === "undefined") return null;
    return Array.from(document.querySelectorAll('[data-component="session-question-dock"]'))
      .find(visibleVoiceElement) || null;
  }
  function findQuestionInput(dock = findQuestionDock()) {
    if (!dock) return null;
    return Array.from(dock.querySelectorAll('input.question-custom-field, textarea.question-custom-field, .question-custom-field input, .question-custom-field textarea'))
      .find((node) => visibleVoiceElement(node) && !node.disabled && !node.readOnly) || null;
  }
  function questionMarker(dock) {
    return dock?.querySelector('[data-slot="question-text"]')?.textContent || "";
  }
  function captureQuestionTarget(dock) {
    const input = findQuestionInput(dock);
    if (!input) throw new Error('Bitte die Frage aufklappen und „Eigene Antwort“ öffnen.');
    return { kind: "question", key: "voice-question-" + (++questionTargetSequence),
      input, dock, marker: questionMarker(dock), sessionKey: ctx.sessions.current()?.key || ctx.sessions.current()?.id || "active-composer" };
  }
  function retainQuestionDictation(text) {
    autoSendGate.suppress();
    activeDialog = ctx.dialogs.open((dlg) => {
      onCleanup(() => { activeDialog = null; });
      return el(ctx.ui.Dialog, { title: "Diktat erhalten", size: "normal", children: [
        el("p", { children: "Das Antwortfenster wurde geändert. Dein Text bleibt hier zur Übernahme erhalten." }),
        el("textarea", { value: text, rows: 6, "aria-label": "Erhaltenes Diktat", style: { width: "100%" } }),
        el(ctx.ui.Button, { children: "Schließen", onClick: () => dlg.close() }),
      ] });
    });
    return false;
  }
  function insertQuestionDictation(text, target) {
    const currentSessionKey = ctx.sessions.current()?.key || ctx.sessions.current()?.id || "active-composer";
    const input = target.input;
    if (findQuestionDock() !== target.dock || findQuestionInput(target.dock) !== input ||
        questionMarker(target.dock) !== target.marker || currentSessionKey !== target.sessionKey)
      return retainQuestionDictation(text);
    const value = input.value || "";
    const start = input.selectionStart ?? value.length;
    const end = input.selectionEnd ?? start;
    const before = value.slice(0, start);
    const prefix = before && !/\s$/.test(before) ? " " : "";
    const addition = prefix + text;
    const next = before + addition + value.slice(end);
    input.focus();
    // Use the native setter, then the host's existing Solid input handler.
    const proto = input.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) setter.call(input, next); else input.value = next;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.setSelectionRange?.(start + addition.length, start + addition.length);
    input.focus();
    if (input.value !== next || input.isConnected === false) return false;
    if (configSnapshot()?.autoSend) {
      pendingQuestionTarget = target;
      const scheduled = autoSendGate.schedule(() => {
        try {
          const currentSession = ctx.sessions.current()?.key || ctx.sessions.current()?.id || "active-composer";
          if (!configSnapshot()?.autoSend || activeDialog || findQuestionDock() !== target.dock ||
              findQuestionInput(target.dock) !== input || questionMarker(target.dock) !== target.marker ||
              currentSession !== target.sessionKey || input.value !== next) return;
          if (!target.dock.querySelector('[data-slot="question-custom-toggle"][aria-checked="true"]')) return;
          const buttons = Array.from(target.dock.querySelectorAll('[data-slot="question-footer-actions"] button[aria-keyshortcuts*="Control+Enter"]'))
            .filter((node) => visibleVoiceElement(node) && !node.disabled && node.getAttribute("aria-disabled") !== "true");
          // One native step only: Next for this field, or Submit for the last field.
          if (buttons.length === 1) buttons[0].click();
        } finally {
          pendingQuestionTarget = null;
          if (voiceState().phase === "done") setVoiceState({ phase: "done", message: "Diktat eingefügt." });
          syncDockUI();
        }
      }, AUTO_SEND_DELAY_MS);
      if (!scheduled) pendingQuestionTarget = null;
    }
    return true;
  }
  function focusComposer() {
    const question = findQuestionDock();
    if (question) { findQuestionInput(question)?.focus(); return; }
    try {
      const screen = ctx.screen.current();
      if (screen?.composer?.focus) {
        screen.composer.focus();
        return;
      }
    } catch {}

    if (typeof document !== "undefined") {
      try {
        const editors = Array.from(document.querySelectorAll(
          'form[data-component="composer"] [data-component="composer-editor"], [data-component="composer-editor"], form[data-component="composer"] [contenteditable], textarea'
        ));
        const activeEditor = editors.find((el) => el.offsetParent !== null || el.getBoundingClientRect().width > 0) || editors[0];
        if (activeEditor) {
          activeEditor.focus();
        }
      } catch {}
    }
  }

  let settingsWritePending = false;
  let checkRevision = 0;
  function SetupDialogContent(props = {}) {
    const [selectedProvider, setSelectedProvider] = createSignal("");
    const [selectedModel, setSelectedModel] = createSignal("");
    const [enteredKey, setEnteredKey] = createSignal("");
    const [localEndpoint, setLocalEndpoint] = createSignal("http://127.0.0.1:8000/v1/audio/transcriptions");
    const [statusMsg, setStatusMsg] = createSignal("");
    const [menuLoadError, setMenuLoadError] = createSignal("");
    const [isBusy, setIsBusy] = createSignal(false);
    const [shortcutInput, setShortcutInput] = createSignal(configSnapshot()?.shortcut || "ctrl+shift+d");
    const [lockKeyInput, setLockKeyInput] = createSignal(configSnapshot()?.lockKey ?? "");
    const [cancelKeyInput, setCancelKeyInput] = createSignal(configSnapshot()?.cancelKey ?? "intlbackslash");
    const [pushToTalkEnabled, setPushToTalkEnabled] = createSignal(!!configSnapshot()?.pushToTalk);
    const [recordingLimit, setRecordingLimit] = createSignal(String(readVoiceRecordingLimit()));
    const [hoppingEnabled, setHoppingEnabled] = createSignal(configSnapshot()?.hopping ?? true);
    let routingTouched = false;
    const [recordingTarget, setRecordingTarget] = createSignal(null); // 'shortcut' | 'lockKey' | 'cancelKey' | null
    const [pendingModifiers, setPendingModifiers] = createSignal("");
    let providerTouched = false;
    const [checkBusy, setCheckBusy] = createSignal(false);
    let checkController;
    let menuClosed = false;
    async function settingsCall(method, input, controller = new AbortController()) {
      const mutation = ["configure", "saveKey", "deleteKey", "routing"].includes(method);
      if (mutation && settingsWritePending) throw new Error("Vorherige Änderung noch unbestätigt. Kein erneutes Speichern gestartet; bitte auf Rückgabe warten.");
      if (mutation) settingsWritePending = true;
      let timer;
      const pending = Promise.resolve().then(() => rpcCall(method, input, controller.signal));
      pending.then(() => { if (mutation) settingsWritePending = false; }, () => { if (mutation) settingsWritePending = false; });
      try {
        return await Promise.race([pending, new Promise((resolve, reject) => {
          timer = setTimeout(() => {
            if (!mutation) controller.abort();
            reject(new Error(mutation
              ? "Änderung nach fünf Sekunden noch nicht bestätigt. Sie kann bereits gespeichert sein; kein automatischer Neuversuch."
              : "Anzeige oder Zugangstest nach fünf Sekunden ohne Antwort beendet. Menü bleibt bedienbar."));
          }, 5000);
        })]);
      } finally { clearTimeout(timer); }
    }

    async function saveBinding(target, combo) {
      if (isBusy()) return;
      const value = combo.trim().toLowerCase();
      providerTouched = true;
      const proposed = { shortcut: shortcutInput(), lockKey: lockKeyInput(), cancelKey: cancelKeyInput(), pushToTalk: pushToTalkEnabled(), [target]: value };
      const issue = voiceBindingIssue(proposed);
      if (issue) { setStatusMsg(issue); return; }
      setIsBusy(true);
      try {
        await settingsCall("configure", { [target]: value });
        if (target === "shortcut") setShortcutInput(value);
        else if (target === "lockKey") setLockKeyInput(value);
        else setCancelKeyInput(value);
        await fetchStatus();
        setStatusMsg("✓ Taste gespeichert: " + formatShortcutReadable(value));
      } catch (err) {
        setStatusMsg("Fehler: " + err.message);
      } finally { setIsBusy(false); }
    }

    createEffect(() => {
      const target = recordingTarget();
      if (!target || typeof window === "undefined") return;

      function onKeyDown(e) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation?.();
        if (e.repeat || e.isComposing) return;

        if (e.key === "Escape") {
          setRecordingTarget(null);
          setPendingModifiers("");
          setStatusMsg("Tastenaufnahme abgebrochen.");
          return;
        }

        const isModifierKey = ["Control", "Shift", "Alt", "Meta"].includes(e.key);
        const mods = [];
        if (e.ctrlKey || e.key === "Control") mods.push("ctrl");
        if (e.altKey || e.key === "Alt") mods.push("alt");
        if (e.shiftKey || e.key === "Shift") mods.push("shift");
        if (e.metaKey || e.key === "Meta") mods.push("meta");

        if (isModifierKey) {
          setPendingModifiers(mods.join("+"));
          return;
        }

        let keyName = (e.key || "").toLowerCase();
        const code = e.code || "";
        if (code === "Space" || keyName === " ") keyName = "space";
        else if (code.startsWith("Arrow") || keyName.startsWith("arrow")) keyName = keyName.toLowerCase();
        else if (code.startsWith("Key")) keyName = code.slice(3).toLowerCase();
        else if (code.startsWith("Digit")) keyName = code.slice(5);
        else if (code) keyName = code.toLowerCase();
        if (!keyName || keyName.includes("+")) return;

        const parts = [...mods];
        if (!parts.includes(keyName)) {
          parts.push(keyName);
        }
        const finalCombo = parts.join("+");

        setRecordingTarget(null);
        setPendingModifiers("");

        void saveBinding(target, finalCombo);
      }

      function onKeyUp(e) {
        const isModifierKey = ["Control", "Shift", "Alt", "Meta"].includes(e.key);
        if (!isModifierKey) return;

        const pending = pendingModifiers();
        if (pending && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) {
          void saveBinding(target, pending);
          setRecordingTarget(null);
          setPendingModifiers("");
        }
      }

      window.addEventListener("keydown", onKeyDown, true);
      window.addEventListener("keyup", onKeyUp, true);

      onCleanup(() => {
        window.removeEventListener("keydown", onKeyDown, true);
        window.removeEventListener("keyup", onKeyUp, true);
      });
    });

    const menuServices = () => configSnapshot()?.services?.filter(s => FREE_VOICE_SERVICES.includes(s.id)) || [];
    const currentService = () => menuServices().find(s => s.id === selectedProvider());
    const [checkNow, setCheckNow] = createSignal(Date.now());
    const freshnessTimer = setInterval(() => setCheckNow(Date.now()), 15000);
    onCleanup(() => {
      menuClosed = true;
      clearInterval(freshnessTimer);
      checkRevision++;
      checkController?.abort();
    });
    function invalidateMenuCheck() {
      checkRevision++;
      checkController?.abort();
      checkController = null;
      setCheckBusy(false);
      const service = currentService();
      if (service) setServiceChecks(previous => ({ ...previous, [service.id]: { state: "unverified", model: selectedModel(), endpoint: localEndpoint() } }));
    }
    const currentCheck = () => voiceMenuCheck(currentService(), selectedModel(), localEndpoint(), serviceChecks()[currentService()?.id], checkNow());
    const currentIndicator = () => serviceIndicator(currentService(), currentCheck());
    const accessDetails = () => currentCheck()?.message || (!currentService() && menuLoadError()) || "";

    async function checkConnection() {
      const service = currentService();
      if (menuClosed || !service || !selectedModel()) return;
      checkController?.abort();
      const controller = new AbortController();
      checkController = controller;
      const job = { revision: ++checkRevision, provider: service.id, model: selectedModel(), endpoint: localEndpoint() };
      const show = result => {
        if (menuClosed || !voiceMenuCheckMatches(job, checkRevision, currentService()?.id, selectedModel(), localEndpoint())) return;
        setCheckNow(Date.now());
        setServiceChecks(previous => ({ ...previous, [service.id]: { ...result, model: job.model, endpoint: job.endpoint } }));
      };
      setCheckBusy(true);
      show({ state: "checking" });
      try {
        const result = await settingsCall("check", { provider: service.id, model: job.model }, controller);
        show({ ...result, checkedAt: result.checkedAt || new Date().toISOString() });
      } catch (error) {
        show({ state: "failed", checkedAt: new Date().toISOString(), message: error.message });
      } finally {
        if (!menuClosed && checkController === controller) {
          checkController = null;
          setCheckBusy(false);
        }
      }
    }

    async function selectProvider(id) {
      if (isBusy()) return;
      providerTouched = true;
      if (!recorderBusy()) setVoiceState({ phase: "idle", message: "Mikrofon bereit." });
      setSelectedProvider(id);
      invalidateMenuCheck();
      setEnteredKey("");
      const s = currentService();
      if (s) {
        const active = configSnapshot()?.provider === s.id;
        const model = s.id === "groq" && !active ? "whisper-large-v3-turbo" : s.currentModel;
        setSelectedModel(providerConfig(s, model).model);
      }
      if (!s?.keyPresent) {
        setStatusMsg("Auswahl noch nicht aktiv. Schlüssel eintragen und speichern, um diesen Anbieter zu verwenden.");
        void checkConnection();
        return;
      }
      setIsBusy(true);
      try {
        const actual = await useVoiceProvider(settingsCall, s, selectedModel(), localEndpoint());
        setConfigSnapshot(previous => ({ ...previous, ...actual }));
        setSelectedModel(actual.model);
        setStatusMsg(`${s.name} · ${actual.model}: Auswahl gespeichert.`);
      } catch (err) {
        setStatusMsg(`Anbieterwechsel fehlgeschlagen: ${err.message}`);
      } finally {
        setIsBusy(false);
        void checkConnection();
      }
    }

    onMount(async () => {
      setStatusMsg("Einstellungen werden im Hintergrund geladen …");
      const data = await fetchStatus();
      if (menuClosed || providerTouched) return;
      if (data) {
        const active = data.provider;
        const s = menuServices().find(x => x.id === active);
        setSelectedProvider(s?.id || "");
        if (s && !providerTouched) {
          setSelectedModel(providerConfig(s, s.currentModel, s.endpoint).model);
          if (s.endpoint) setLocalEndpoint(s.endpoint);
        }
        setShortcutInput(data.shortcut || "ctrl+shift+d");
        setLockKeyInput(data.lockKey ?? "");
        setCancelKeyInput(data.cancelKey ?? "intlbackslash");
        setPushToTalkEnabled(!!data.pushToTalk);
        setHoppingEnabled(!!data.hopping);
        setStatusMsg("");
        if (!s) setMenuLoadError("Der bisherige Dienst steht nicht mehr zur Auswahl. Deine gespeicherte Auswahl bleibt erhalten, bis du aktiv wechselst.");
        void checkConnection();
      } else {
        setStatusMsg("");
        setMenuLoadError(lastStatusError || "Status nicht verfügbar. Bitte später erneut öffnen.");
      }
    });

    async function handleSaveKey() {
      providerTouched = true;
      const s = currentService();
      if (!s) return;
      const keyVal = enteredKey().trim();
      if (!keyVal) return;

      if (!recorderBusy()) setVoiceState({ phase: "idle", message: "Mikrofon bereit." });
      setIsBusy(true);
      try {
        await settingsCall("saveKey", { provider: s.id, key: keyVal });
        setEnteredKey("");
        // Legacy saveKey changes provider but retains its previous model. Repair the
        // complete pair through the existing configure RPC before reporting success.
        const actual = await useVoiceProvider(settingsCall, s, selectedModel(), localEndpoint());
        setConfigSnapshot(previous => ({ ...previous, ...actual }));
        setSelectedProvider(actual.provider);
        setSelectedModel(actual.model);
        setConfigSnapshot(previous => ({ ...previous, services: previous.services?.map(service => service.id === s.id ? { ...service, keyPresent: true, keyState: "present", connection: null } : service) }));
        await fetchStatus();
        setStatusMsg(`Schlüssel gespeichert · ${s.name}.`);
      } catch (err) {
        setStatusMsg(`Fehler: ${err.message}`);
      } finally {
        setIsBusy(false);
        void checkConnection();
      }
    }

    async function handleDeleteKey() {
      providerTouched = true;
      const s = currentService();
      if (!s) return;
      if (!recorderBusy()) setVoiceState({ phase: "idle", message: "Mikrofon bereit." });
      setIsBusy(true);
      try {
        await settingsCall("deleteKey", { provider: s.id });
        setEnteredKey("");
        await fetchStatus();
        setStatusMsg(`Schlüssel für ${s.name} entfernt.`);
      } catch (err) {
        setStatusMsg(`Fehler: ${err.message}`);
      } finally {
        setIsBusy(false);
        void checkConnection();
      }
    }

    async function handleApplyAll() {
      providerTouched = true;
      const s = currentService();
      setIsBusy(true);
      try {
        await settingsCall("configure", {
          ...(s && configSnapshot()?.provider === s.id ? providerConfig(s, selectedModel(), localEndpoint()) : {}),
          shortcut: shortcutInput().trim().toLowerCase() || "ctrl+shift+d",
          lockKey: lockKeyInput().trim().toLowerCase(),
          cancelKey: cancelKeyInput().trim().toLowerCase(),
          pushToTalk: pushToTalkEnabled(),
          ...(routingTouched ? { hopping: hoppingEnabled(), hoppingPolicy: "free-only-v2" } : {}),
        });
        setRecordingLimit(String(writeVoiceRecordingLimit(recordingLimit())));
        const actual = await fetchStatus();
        if (!actual) return;
        setStatusMsg(actual.hopping
          ? "Einstellungen übernommen. Automatisches Ausweichen ist an."
          : "Einstellungen übernommen.");
        setTimeout(() => {
          if (props.onDone) props.onDone();
        }, 400);
      } catch (err) {
        setStatusMsg(`Fehler: ${err.message}`);
      } finally {
        setIsBusy(false);
      }
    }

    async function confirmFreeAccount(service, confirmed) {
      if (isBusy()) return;
      const ids = (configSnapshot()?.freeProviders || []).filter(id => id !== service.id);
      if (confirmed) ids.push(service.id);
      setIsBusy(true);
      try {
        await settingsCall("routing", { hoppingPolicy: "free-only-v2", freeProviders: ids,
          ...(confirmed ? { confirmFreeProvider: service.id } : {}) });
        await fetchStatus();
        setStatusMsg(confirmed ? "Gratis-Konto für diesen Schlüssel bestätigt." : "Gratis-Bestätigung entfernt.");
      } catch (error) {
        setStatusMsg(error.message);
      } finally {
        setIsBusy(false);
        void checkConnection();
      }
    }

    function bindingRow(label, target, value) {
      return el("div", { class: "voice-clean-row", children: [
        el("label", { children: label + ":" }),
        el("div", { class: "voice-keybind-wrapper", children: [
          el("button", {
            type: "button",
            "aria-label": label + " ändern",
            get disabled() { return isBusy(); },
            get class() { return "voice-keybind-btn " + (recordingTarget() === target ? "is-recording" : ""); },
            onClick: () => { setRecordingTarget(recordingTarget() === target ? null : target); setPendingModifiers(""); },
            children: [
              el("span", { class: "voice-keybind-label", get children() {
                if (recordingTarget() === target) return pendingModifiers() ? formatShortcutReadable(pendingModifiers()) + " + Taste drücken …" : "Taste drücken … (Esc = Abbrechen)";
                return formatShortcutReadable(value());
              } }),
              el("span", { class: "voice-keybind-hint", get children() { return recordingTarget() === target ? "Tastenauswahl aktiv" : "Klick = Ändern"; } }),
            ],
          }),
          target !== "shortcut" ? el("button", {
            type: "button", class: "voice-clear-key", children: "✕", title: label + " entfernen", "aria-label": label + " entfernen", get disabled() { return isBusy() || !value(); },
            onClick: () => { setRecordingTarget(null); setPendingModifiers(""); void saveBinding(target, ""); },
          }) : null,
        ] }),
      ] });
    }

    function optionRow(title, description, checked, onChange) {
      return el("div", { class: "voice-option-row", children: [
        el("div", { class: "voice-option-copy", children: [
          el("span", { class: "voice-option-title", children: title }),
          el("p", { class: "voice-option-description", children: description }),
        ] }),
        el("div", { class: "voice-option-control", children: el(ctx.ui.Switch, {
          label: title, hideLabel: true, get checked() { return checked(); }, onChange: value => { providerTouched = true; onChange(value); },
        }) }),
      ] });
    }

    return el("div", {
      class: "opencode-voice-clean-panel",
      children: [
        el("div", {
          class: "voice-status-banner voice-banner-header",
          children: [
            el("span", { role: "status",
              get class() { return `voice-status-pill ${currentIndicator().tone}`; },
              get title() { return [accessDetails(), voiceMenuCheckLabel(currentCheck())].filter(Boolean).join(" · "); },
              get children() { return currentService() ? currentIndicator().label : menuLoadError() || "Sprachdienst wählen"; },
            }),
            el("button", {
              type: "button",
              children: "Verbindung testen",
              class: "voice-action-button",
              title: "Prüft den API-Zugang ohne Audio.",
              get disabled() { return !currentService() || !selectedModel() || checkBusy() || isBusy(); },
              onClick: checkConnection,
            }),
          ],
        }),

        el("div", { class: "voice-service-column", children: [
        el("section", { class: "voice-settings-section", "aria-label": "Sprachdienst", children: [
        el("h3", { class: "voice-settings-heading", children: "Sprachdienst" }),
        // 1. Dienst-Auswahl (Klares Dropdown)
        el("div", {
          class: "voice-clean-row",
          children: [
            el("label", { children: "Dienst wählen:" }),
            el("select", {
              class: "voice-select-box",
              get disabled() { return isBusy(); },
              get value() { return selectedProvider(); },
              onChange: (e) => selectProvider(e.currentTarget.value),
              get children() {
                return [el("option", { value: "", disabled: true, get selected() { return !selectedProvider(); }, children: "Dienst wählen" }), ...menuServices().map((s) =>
                  el("option", {
                    value: s.id,
                    get selected() { return selectedProvider() === s.id; },
                    children: s.name,
                  })
                )];
              },
            }),
          ],
        }),

        el("div", {
          class: "voice-clean-row",
          children: [
            el("label", { children: "Sprachmodell:" }),
            el("select", {
              class: "voice-select-box",
              get disabled() { return isBusy(); },
              get value() { return selectedModel(); },
              onChange: (e) => { providerTouched = true; setSelectedModel(e.currentTarget.value); void checkConnection(); },
              get children() {
                return (currentService()?.models || []).map((model) => el("option", {
                  value: model.id,
                  get selected() { return selectedModel() === model.id; },
                  children: model.name,
                }));
              },
            }),
          ],
        }),

        // 2. Key Input oder Adresse
        el("div", {
          get children() {
            const s = currentService();
            if (!s) return [];
            return [
              el("div", {
                class: "voice-clean-row",
                children: [
                  el("label", { children: "API-Schlüssel:" }),
                  el("div", {
                    class: "voice-key-input-group",
                    children: [
                      el(ctx.ui.TextInput, {
                        type: "password",
                        placeholder: s.keyStoredHere ? "Schlüssel gespeichert" : s.keyPresent ? "Schlüssel aus OpenCode oder Umgebung" : "API-Schlüssel einfügen",
                        get value() { return enteredKey(); },
                        onInput: value => { providerTouched = true; setEnteredKey(value); },
                        onSubmit: handleSaveKey,
                      }),
                      s.setupURL
                        ? el(ctx.ui.Button, {
                            children: "↗",
                            variant: "ghost",
                            title: `Schlüssel bei ${s.name} erstellen (öffnet Anmeldeseite im Browser)`,
                            onClick: () => ctx.system.openExternal(s.setupURL),
                          })
                        : null,
                      el(ctx.ui.Button, {
                        children: "Speichern",
                        variant: "neutral",
                        get disabled() { return !enteredKey().trim() || isBusy(); },
                        onClick: handleSaveKey,
                      }),
                      s.keyStoredHere
                        ? el(ctx.ui.Button, {
                            children: "✕",
                            variant: "ghost",
                            title: `Schlüssel für ${s.name} entfernen`,
                            get disabled() { return isBusy(); },
                            onClick: handleDeleteKey,
                          })
                        : null,
                    ],
                  }),
                ],
              }),
            ];
          },
        }),


        el("div", { class: "voice-hopping-settings", children: [
            optionRow("Automatisch ausweichen", "Bei eindeutiger Ablehnung den nächsten bestätigten Gratis-Dienst verwenden.", hoppingEnabled, value => {
              routingTouched = true;
              setHoppingEnabled(value);
            }),
            el("div", { get children() {
              const service = currentService();
              if (!service?.keyPresent) return null;
              return el("label", { class: "voice-binding-note", children: [
                el("input", { type: "checkbox",
                  get disabled() { return isBusy(); },
                  get checked() { return !!currentService()?.hoppingApproved; },
                  onChange: event => {
                    const checked = event.currentTarget.checked;
                    event.currentTarget.checked = !!currentService()?.hoppingApproved;
                    void confirmFreeAccount(service, checked);
                  },
                }),
                " Dieses Konto ist kostenlos und rechnet bei erreichtem Limit nicht automatisch ab.",
              ] });
            } }),
        ] }),

        ] }),
        el("div", { class: "voice-settings-actions", children: [
        el("p", {
          class: "voice-clean-status",
          get children() { return statusMsg(); },
        }),

        // Anwenden-Button
        el("div", {
          class: "voice-clean-footer",
          children: [
            el("button", {
              type: "button",
              children: "Einstellungen anwenden",
              class: "voice-action-button",
              get disabled() { return isBusy(); },
              onClick: handleApplyAll,
            }),
          ],
        }),
        ] }),
        ] }),
        el("section", { class: "voice-settings-section", "aria-label": "Tasten & Verhalten", children: [
        el("h3", { class: "voice-settings-heading", children: "Tasten & Verhalten" }),
        bindingRow("Diktat-Taste", "shortcut", shortcutInput),
        bindingRow("Einrast-Taste", "lockKey", lockKeyInput),
        bindingRow("Unterbrechen-Taste", "cancelKey", cancelKeyInput),
        optionRow("Push-to-Talk", "Halten zum Sprechen.", pushToTalkEnabled, setPushToTalkEnabled),
        el("div", { class: "voice-clean-row", children: [
          el("label", { children: "Maximale Aufnahmedauer (Sekunden):" }),
          el("input", {
            class: "voice-select-box",
            type: "number",
            min: "0",
            max: "7200",
            step: "1",
            inputmode: "numeric",
            "aria-label": "Maximale Aufnahmedauer in Sekunden, 0 ohne eigene Zeitgrenze",
            get disabled() { return isBusy(); },
            get value() { return recordingLimit(); },
            onInput: (e) => setRecordingLimit(e.currentTarget.value),
          }),
        ] }),
        el("p", { class: "voice-binding-note", children: "0 = kein eigenes Zeitlimit." }),

        ] }),
      ],
    });
  }

  function openSettingsDialog() {
    if (activeDialog) return;
    activeDialog = ctx.dialogs.open((dlg) => {
      onCleanup(() => {
        activeDialog = null;
      });
      return el(ctx.ui.Dialog, {
        title: "Spracheingabe / Diktat",
        size: "x-large",
        children: el(SetupDialogContent, { onDone: () => dlg.close() }),
      });
    });
  }

  // References belong to this window; only established chats cross a full reload.
  const retryState = globalThis.__opencodeVoiceRetryV2 || (globalThis.__opencodeVoiceRetryV2 = {
    current: readVoiceRetry(), pending: readVoiceRetry(VOICE_PENDING_RETRY_KEY),
  });
  // Create recorder instance
  const recorder = createRecorder({
    retryState,
    persistRetry: persistVoiceRetry,
    documentId,
    localRecovery,
    localRecoveryRequired: windowsDesktop,
    getBrowserPort: browserPort,
    getBrowserSessionKey: () => {
      const session = ctx.sessions.current();
      return session?.key || session?.id;
    },
    onRetryChange: () => {
      const dock = document.getElementById("opencode-voice-side-dock");
      if (dock) { syncVoiceNotice(dock, voiceState()); syncDockRetry(dock); }
    },
    onRecoveryWarning: message => {
      retryState.storageWarning = message;
      setNoticeDismissed(false);
    },
    getTarget: () => {
      const question = findQuestionDock();
      if (question) return captureQuestionTarget(question);
      const session = ctx.sessions.current();
      const key = session?.key || session?.id;
      const anchor = ctx.screen.current()?.composer || (typeof document !== "undefined" ?
        Array.from(document.querySelectorAll('[data-component="composer-editor"], textarea')).find(visibleVoiceElement) : null);
      if (key) return { key, anchor, stableChat: true };

      // In a new chat or draft, ctx.sessions.current() is undefined
      const hasScreenComposer = !!ctx.screen.current()?.composer;
      const hasDomComposer = typeof document !== "undefined" && !!(
        document.querySelector('[data-component="composer-editor"]') ||
        document.querySelector('form[data-component="composer"]') ||
        document.querySelector('[data-slot="new-session-composer"]') ||
        document.querySelector('textarea')
      );

      if (hasScreenComposer || hasDomComposer) {
        return { key: "active-composer", anchor };
      }
      return null;
    },
    isTargetCurrent: target => {
      const key = ctx.sessions.current()?.key || ctx.sessions.current()?.id || "active-composer";
      if (target.kind === "browser") return key === target.sessionKey;
      if (target.kind === "question") return key === target.sessionKey && findQuestionDock() === target.dock &&
        findQuestionInput(target.dock) === target.input && questionMarker(target.dock) === target.marker;
      if (findQuestionDock() || key !== target.key || !target.anchor) return false;
      const anchor = ctx.screen.current()?.composer || (typeof document !== "undefined" ?
        Array.from(document.querySelectorAll('[data-component="composer-editor"], textarea')).find(visibleVoiceElement) : null);
      return anchor === target.anchor && target.anchor.isConnected !== false;
    },
    begin: async (target, timing) => {
      // Same authoritative RPC and settings update, independently timed with a monotone clock.
      const rpcAt = performance.now();
      let attempt;
      try {
        attempt = await rpcCall("begin", { target });
      } finally {
        timing.beginOnlyRpcMs = timing.beginRpcMs = Math.max(0, performance.now() - rpcAt);
      }
      if (!attempt?.settings?.configured) {
        if (attempt?.ticket) await rpcCall("cancel", { ticket: attempt.ticket });
        throw new Error("Voice-Startversion nicht vollständig aktiv. Bitte noch nicht diktieren.");
      }
      const snapshotAt = performance.now();
      try { setConfigSnapshot((previous) => ({ ...previous, ...attempt.settings })); }
      finally { timing.beginSnapshotMs = Math.max(0, performance.now() - snapshotAt); }
      return attempt;
    },
    cancel: (ticket, timing) => rpcCall("cancel", timing ? { ticket, timing } : { ticket }),
    backgroundBuffer: windowsDesktop,
    createBuffer: mime => rpcCall("recovery", { operation: "create", mime }),
    recovery: (operation, input = {}) => rpcCall("recovery", { operation, ...input }),
    fromBase64: data => Uint8Array.from(atob(data), ch => ch.charCodeAt(0)),
    onRecoveryStart: () => { autoSendGate.suppress(); pendingQuestionTarget = null; },
    audioOutput: (operation, lease) => rpcCall("outputDucking", { operation, lease }),
    onOutputWarning: () => ctx.toast.show({ variant: "error", title: "Systemton prüfen",
      description: "Ausgabe wurde manuell geändert oder Wiederherstellung ist nicht bestätigt. Keine automatische Überschreibung." }),
    transcribe: (input, signal) => rpcCall("transcribe", input, signal),
    toBase64: (blob) =>
      new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error("Audio-Kodierung fehlgeschlagen."));
        reader.onload = () => resolve(String(reader.result).split(",", 2)[1]);
        reader.readAsDataURL(blob);
      }),
    onState: (next) => {
      if (next.phase === "preparing") {
        setNoticeDismissed(false);
        retryState.storageWarning = null;
        autoSendGate.begin();
        pendingQuestionTarget = null;
        finishWithoutSendingRequested = false;
      }
      if (["idle", "done", "error"].includes(next.phase)) finishWithoutSendingRequested = false;
      if (["idle", "preparing", "done"].includes(next.phase)) retryState.lastError = null;
      if (next.phase === "recording" && finishWithoutSendingRequested) {
        finishWithoutSendingRequested = false;
        pttLocked = false;
        // Let start() finish setting up before calling the normal text-preserving stop.
        Promise.resolve().then(() => {
          if (voiceState().phase === "recording" && autoSendGate.isSuppressed()) recorder.stop();
        });
      }
      if (next.phase === "error") {
        if (voiceState().phase !== "error" || voiceState().message !== next.message) setNoticeDismissed(false);
        retryState.lastError = String(next.message || "Unbekannter Aufnahmefehler").slice(0, 1200);
        autoSendGate.cancel();
      }
      if (next.phase === "done" && !next.browser && !next.recovered && autoSendGate.isSuppressed()) {
        reportVoiceState(ctx, setVoiceState, { ...next, message: "AutoSend für dieses Diktat aus · Text kann bearbeitet werden." });
        return;
      }
      if (next.phase === "done" && !next.browser && autoSendGate.isPending()) {
        reportVoiceState(ctx, setVoiceState, { ...next, message: `${next.message} Wird gleich gesendet · ${cancelKeyHint("bricht Senden ab")}.` });
        return;
      }
      reportVoiceState(ctx, setVoiceState, next);
      // Immediate own-control feedback, independent of the reactive render queue.
      syncDockUI();
    },
    onTranscript: async (text, target, options = {}) => {
      if (options.isCurrent && !options.isCurrent()) return false;
      if (target?.kind === "browser") return options.insertBrowser?.(text) ?? false;
      if (options.recovered) { autoSendGate.suppress(); pendingQuestionTarget = null; }
      if (target?.kind === "question") return insertQuestionDictation(text, target);
      if (findQuestionDock()) return retainQuestionDictation(text);
      const screen = ctx.screen.current();
      const composer = screen?.composer;
      let inserted = false;

      // 1. Try official OpenCode API first (works when a session is already established)
      if (composer && typeof composer.insert === "function") {
        try {
          const existing = composer.text ? composer.text() : "";
          let toInsert = text;
          if (existing && existing.trim().length > 0 && !existing.endsWith(" ") && !existing.endsWith("\n")) {
            toInsert = " " + text;
          }
          await composer.insert(toInsert);
          if (options.isCurrent && !options.isCurrent()) return false;
          const after = typeof composer.text === "function" ? composer.text() : null;
          if (typeof after !== "string" || after === existing || !after.includes(text)) return false;
          if (typeof composer.focus === "function") composer.focus();
          inserted = true;
        } catch (e) {
          return false; // Unknown API insertion outcome: do not insert a second time through DOM.
        }
      }

      // 2. Direct DOM fallback for New Chat / Draft / contenteditable:
      // OpenCode Desktop's composer uses [data-component="composer-editor"] (contenteditable div)
      if (!inserted && typeof document !== "undefined") {
        const editors = Array.from(document.querySelectorAll(
          'form[data-component="composer"] [data-component="composer-editor"], [data-component="composer-editor"], form[data-component="composer"] [contenteditable]'
        ));
        const editor = editors.find((el) => el.offsetParent !== null || el.getBoundingClientRect().width > 0) || editors[0];

        if (editor) {
          editor.focus();

          const existingText = editor.textContent || "";
          let toInsert = text;
          if (existingText && existingText.trim().length > 0 && !existingText.endsWith(" ") && !existingText.endsWith("\n")) {
            toInsert = " " + text;
          }

          // Ensure selection / cursor is inside editor
          const sel = window.getSelection();
          if (!sel || !sel.rangeCount || !editor.contains(sel.anchorNode)) {
            const range = document.createRange();
            range.selectNodeContents(editor);
            range.collapse(false);
            sel?.removeAllRanges();
            sel?.addRange(range);
          }

          let insertedWithExec = false;
          try {
            insertedWithExec = document.execCommand("insertText", false, toInsert);
          } catch (e) {}

          if (!insertedWithExec) {
            const currentSel = window.getSelection();
            const range = (currentSel && currentSel.rangeCount && editor.contains(currentSel.anchorNode))
              ? currentSel.getRangeAt(0)
              : null;
            const textNode = document.createTextNode(toInsert);
            if (range) {
              range.deleteContents();
              range.insertNode(textNode);
              range.setStartAfter(textNode);
              range.collapse(true);
              currentSel.removeAllRanges();
              currentSel.addRange(range);
            } else {
              editor.appendChild(textNode);
            }
          }

          // Dispatch input events so OpenCode / Solid controller processes the new text
          try {
            editor.dispatchEvent(new InputEvent("input", { bubbles: true, cancelable: true, inputType: "insertText", data: toInsert }));
          } catch (e) {
            editor.dispatchEvent(new Event("input", { bubbles: true }));
          }
          editor.dispatchEvent(new Event("change", { bubbles: true }));
          editor.focus();
          if (editor.isConnected === false || editor.textContent === existingText || !editor.textContent?.includes(text)) return false;
          inserted = true;
        }

        // 3. Last fallback for textarea (TUI / Web or fallback environments)
        if (!inserted) {
          const textareas = Array.from(document.querySelectorAll(
            'form[data-component="composer"] textarea, textarea[data-component="composer"], textarea'
          ));
          const textarea = textareas.find((el) => el.offsetParent !== null || el.getBoundingClientRect().width > 0) || textareas[0];
          if (textarea) {
            const start = textarea.selectionStart ?? textarea.value.length;
            const end = textarea.selectionEnd ?? textarea.value.length;
            const val = textarea.value || "";
            let prefix = (val.length > 0 && !val.endsWith(" ") && !val.endsWith("\n")) ? " " : "";
            textarea.value = val.slice(0, start) + prefix + text + val.slice(end);
            textarea.dispatchEvent(new Event("input", { bubbles: true }));
            textarea.focus();
            if (textarea.isConnected === false || textarea.value === val || !textarea.value.includes(text)) return false;
            inserted = true;
          }
        }
      }

      if (!inserted) return false;

      // A suppressed dictation is inserted above, but never auto-sent.
      if (!options.recovered && configSnapshot()?.autoSend && typeof document !== "undefined") {
        autoSendGate.schedule(() => {
          try {
            if (options.strictTarget && options.isCurrent && !options.isCurrent()) return;
            if (findQuestionDock()) return;
            const forms = Array.from(document.querySelectorAll('form[data-component="composer"]'));
            const activeForm = forms.find((f) => f.offsetParent !== null || f.getBoundingClientRect().width > 0) || forms[forms.length - 1];
            if (activeForm) {
              if (typeof activeForm.requestSubmit === "function") {
                activeForm.requestSubmit();
              } else {
                activeForm.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
              }
            }
          } finally {
            // Pending is now false; invalidate the old hourglass even in the same chat.
            if (voiceState().phase === "done") setVoiceState({ phase: "done", message: "Diktat eingefügt." });
            syncDockUI();
          }
        }, AUTO_SEND_DELAY_MS);
      }
      return true;
    },
  });
  if (recoveryBridge) {
    void recorder.restoreRetry();
  }

  createEffect(() => {
    const session = ctx.sessions.current();
    const key = session?.key || session?.id || "active-composer";
    autoSendGate.cancel();
    recorder.targetChanged(key);
    setTimeout(() => mountVoiceDock(), 50);
  });
  createEffect(() => recorder.browserPortChanged(browserPort()));

  onCleanup(() => {
    autoSendGate.cancel();
    autoSendCancelKeyHeld = false;
    pendingQuestionTarget = null;
    finishWithoutSendingRequested = false;
    recorder.dispose();
  });


  async function toggleDictation() {
    const current = voiceState();
    if (recorder.isBrowserActive()) {
      if (current.phase === "recording") recorder.stop();
      return;
    }
    focusComposer();
    if (current.phase === "recording") {
      pttLocked = false;
      recorder.stop();
    } else if (current.phase === "idle" || current.phase === "done" || current.phase === "error") {
      pttLocked = false;
      const st = await fetchStatus();
      if (!st) return;
      if (!st?.configured) {
        openSettingsDialog();
        return;
      }
      await recorder.start();
      focusComposer();
    }
  }

  // Global window keydown & keyup listeners
  function onWindowKeydown(e) {
    // 1. If settings dialog is open, NEVER trigger recording!
    if (activeDialog) return;

    // 2. Only trigger when OpenCode window actually has focus
    if (typeof document !== "undefined" && !document.hasFocus()) return;

    // Only the configured action key is consumed during dictation/pending send.
    const currentVoice = voiceState();
    const heldCancel = autoSendCancelKeyHeld && autoSendCancelKeyHeld === (e.code || e.key);
    if ((heldCancel || isAutoSendCancelKey(e, configSnapshot())) &&
        (autoSendCancelKeyHeld || autoSendGate.isPending() ||
         ["preparing", "recording", "saving", "transcribing"].includes(currentVoice.phase))) {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation?.();
      autoSendCancelKeyHeld = e.code || e.key;
      autoSendGate.suppress();
      pendingQuestionTarget = null;
      setVoiceState({ ...currentVoice, message: "Diktat bleibt ungesendet · Text wird erhalten." });
      if (currentVoice.phase === "preparing") {
        finishWithoutSendingRequested = true;
      } else if (currentVoice.phase === "recording" && !e.repeat) {
        pttLocked = false;
        recorder.stop();
      }
      syncDockUI();
      return;
    }

    // Dynamic Lock key handling while recording
    if (voiceState().phase === "recording") {
      const isLockMatch = !e.isComposing && matchesVoiceAction(e, configSnapshot()?.lockKey ?? "", configSnapshot());

      if (isLockMatch) {
        e.preventDefault();
        e.stopPropagation();
        pttLocked = true;
        setVoiceState({
          phase: "recording",
          message: "🔒 Dauerhaft (eingerastet) · Stopp mit Klick/Shortcut.",
        });
        syncDockUI();
        return;
      }
    }

    const isPtt = !!configSnapshot()?.pushToTalk;
    const shortcut = configSnapshot()?.shortcut || "ctrl+shift+d";
    if (!e.isComposing && matchesShortcut(e, shortcut)) {
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return;
      if (isPtt) {
        if (voiceState().phase === "idle" || voiceState().phase === "done" || voiceState().phase === "error") {
          pttLocked = false;
          focusComposer();
          recorder.start();
        } else if (voiceState().phase === "recording" && pttLocked) {
          pttLocked = false;
          recorder.stop();
        }
      } else {
        if (!e.repeat) {
          toggleDictation();
        }
      }
    }
  }

  function onWindowKeyup(e) {
    if (autoSendCancelKeyHeld && autoSendCancelKeyHeld === (e.code || e.key)) {
      autoSendCancelKeyHeld = null;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation?.();
      return;
    }
    if (activeDialog) return;
    const isPtt = !!configSnapshot()?.pushToTalk;
    if (!isPtt || pttLocked) return;

    const shortcut = configSnapshot()?.shortcut || "ctrl+shift+d";
    const parts = shortcut.toLowerCase().split("+").map((s) => s.trim());
    const releasedKey = (e.key || "").toLowerCase();
    const releasedCode = (e.code || "").toLowerCase();

    const matchesReleased =
      (parts.some((p) => ["ctrl", "control", "strg"].includes(p)) && ["control", "controlleft", "controlright"].includes(releasedKey)) ||
      (parts.some((p) => ["shift", "umschalt"].includes(p)) && ["shift", "shiftleft", "shiftright"].includes(releasedKey)) ||
      (parts.some((p) => p === "alt") && ["alt", "altleft", "altright"].includes(releasedKey)) ||
      parts.includes(releasedKey) ||
      parts.some((p) => releasedCode.endsWith(p));

    if (matchesReleased) {
      recorder.stop();
    }
  }

  if (typeof window !== "undefined") {
    const clearHeldCancel = () => { autoSendCancelKeyHeld = null; };
    window.addEventListener("blur", clearHeldCancel);
    window.addEventListener("keydown", onWindowKeydown, true);
    window.addEventListener("keyup", onWindowKeyup, true);
    onCleanup(() => {
      window.removeEventListener("blur", clearHeldCancel);
      window.removeEventListener("keydown", onWindowKeydown, true);
      window.removeEventListener("keyup", onWindowKeyup, true);
    });
  }

  // DOM MOUNT: Dedicated Voice Dock mounted directly beside form[data-component="composer"]
  // Local composer-anchored notice: never depends on the browser-covered toast corner.
  function syncVoiceNotice(dock, current) {
    const box = dock.querySelector(".voice-dock-notice");
    const text = dock.querySelector(".voice-dock-notice-text");
    if (!box || !text) return;
    const retry = recorder.getRetry();
    const lastError = retryState.lastError || retryState.storageWarning || (retry && retryState.current?.error);
    let view = voiceDockNotice(current, lastError);
    if (retry && retry.status !== "review") {
      const message = {
        ready: retry.complete ? "Aufnahme lokal gesichert. Mit ↻ erneut erkennen." : "Teilaufnahme lokal gesichert. Mit ↻ erneut erkennen.",
        pending: "Lokale Aufnahme wird geprüft …",
        unavailable: "Keine wiederholbare Sicherung bestätigt.",
      }[retry.status];
      view = { text: `${view?.text || "Diktat unterbrochen."} ${message}`, tone: view?.tone || "error" };
    }
    const hidden = !view || noticeDismissed();
    if (box.hidden !== hidden) box.hidden = hidden;
    if (view) {
      if (text.textContent !== view.text) text.textContent = view.text;
      if (box.dataset.tone !== view.tone) box.dataset.tone = view.tone;
      const width = Math.max(0, Math.min(480, (dock.parentElement?.clientWidth || 0) - 16));
      const value = width + "px";
      if (box.style.width !== value) box.style.width = value;
    }
  }

  function cancelKeyHint(action) {
    const key = configSnapshot()?.cancelKey ?? "intlbackslash";
    return key ? formatShortcutReadable(key) + " " + action : "Abbrechen-Taste nicht festgelegt";
  }

  function syncDockRetry(dock) {
    const button = dock?.querySelector(".voice-dock-retry-btn");
    if (!button) return;
    const retry = recorder.getRetry();
    button.hidden = retry?.status !== "ready";
    if (button.hidden) return;
    button.title = retry.complete ? "Letzte Aufnahme erneut erkennen" : "Gespeicherten Teil erneut erkennen";
    button.setAttribute("aria-label", button.title);
  }

  function syncDockUI() {
    const dock = document.getElementById("opencode-voice-side-dock");
    if (!dock) return;

    const micBtn = dock.querySelector(".voice-dock-mic-btn");
    const micIcon = dock.querySelector(".voice-dock-mic-icon");
    const autoSendBtn = dock.querySelector(".voice-dock-autosend-btn");
    const cancelBtn = dock.querySelector(".voice-dock-cancel-btn");
    if (!micBtn || !micIcon || !cancelBtn) return;

    if (autoSendBtn) {
      const on = !!configSnapshot()?.autoSend;
      autoSendBtn.classList.toggle("is-active", on);
      autoSendBtn.textContent = on ? "☑" : "☐";
      autoSendBtn.title = `Automatisches Senden: ${on ? "an" : "aus"} · ${cancelKeyHint("= Aufnahme beenden, Text behalten")}`;
    }

    const current = voiceState();
    cancelBtn.title = "Diktat abbrechen";
    syncVoiceNotice(dock, current);
    syncDockRetry(dock);
    micBtn.setAttribute("aria-label", "Diktat");
    micBtn.classList.toggle("is-preparing", current.phase === "preparing");
    micBtn.setAttribute("aria-busy", String(["preparing", "saving", "transcribing"].includes(current.phase)));
    if (current.phase === "preparing") {
      micBtn.classList.remove("is-recording", "is-transcribing");
      micBtn.title = "Mikrofon startet … noch nicht aufnahmebereit · Loslassen bricht den Start ab";
      micIcon.textContent = "◌";
      cancelBtn.removeAttribute("disabled");
      cancelBtn.classList.add("is-active");
    } else if (current.phase === "recording") {
      micBtn.classList.add("is-recording");
      micBtn.classList.remove("is-transcribing");
      if (pttLocked) {
        micBtn.title = `🔒 Dauerhaftes Diktat · Klick/Hotkey zum Beenden · ${cancelKeyHint("= Stopp ohne Senden")}`;
        micIcon.textContent = "🔒";
      } else {
        micBtn.title = `● Aufnahme läuft · Einrasten: ${formatShortcutReadable(configSnapshot()?.lockKey ?? "")} · Loslassen = Stopp · ${cancelKeyHint("= Stopp mit Text")}`;
        micIcon.textContent = "●";
      }
      cancelBtn.removeAttribute("disabled");
      cancelBtn.classList.add("is-active");
    } else if (current.phase === "error" && !noticeDismissed()) {
      micBtn.classList.remove("is-recording", "is-transcribing");
      micBtn.title = `Spracheingabe fehlgeschlagen: ${current.message}`;
      micIcon.textContent = "⚠";
      cancelBtn.setAttribute("disabled", "true");
      cancelBtn.classList.remove("is-active");
    } else if (["saving", "transcribing"].includes(current.phase)) {
      micBtn.classList.remove("is-recording");
      micBtn.classList.add("is-transcribing");
      micBtn.title = current.phase === "saving"
        ? `${current.message} · ${cancelKeyHint("= AutoSend für dieses Diktat aus")}`
        : `Deutsch wird erkannt · ${cancelKeyHint("= AutoSend für dieses Diktat aus")}`;
      micIcon.textContent = "⏳";
      cancelBtn.removeAttribute("disabled");
      cancelBtn.classList.add("is-active");
    } else if (autoSendGate.isPending()) {
      micBtn.classList.remove("is-recording", "is-transcribing");
      micBtn.title = `Wird gleich gesendet · ${cancelKeyHint("bricht Senden ab")}`;
      micIcon.textContent = "⏳";
      cancelBtn.setAttribute("disabled", "true");
      cancelBtn.classList.remove("is-active");
    } else {
      micBtn.classList.remove("is-recording", "is-transcribing");
      micBtn.title = `Diktat starten (${formatShortcutReadable(configSnapshot()?.shortcut || "ctrl+shift+d")})${lastHoppingProvider ? " · Letztes Diktat per Hopping: " + lastHoppingProvider : ""}`;
      micIcon.textContent = "🎙";
      cancelBtn.setAttribute("disabled", "true");
      cancelBtn.classList.remove("is-active");
    }
  }

  createEffect(() => {
    voiceState();
    configSnapshot();
    noticeDismissed();
    syncDockUI();
  });

  function findActiveComposerForm() {
    if (typeof document === "undefined") return null;
    const forms = Array.from(document.querySelectorAll('form[data-component="composer"]'));
    if (!forms.length) return null;
    const visible = forms.find((f) => f.offsetParent !== null || f.getBoundingClientRect().width > 0);
    return visible || forms[forms.length - 1];
  }

  function onDockMouseUp() {
    if (!isMouseDownPtt) return;
    isMouseDownPtt = false;
    if (configSnapshot()?.pushToTalk && !pttLocked) recorder.stop();
  }
  if (typeof window !== "undefined") {
    window.addEventListener("mouseup", onDockMouseUp);
    onCleanup(() => window.removeEventListener("mouseup", onDockMouseUp));
  }
  function mountVoiceDock() {
    if (typeof document === "undefined") return;

    const question = findQuestionDock();
    const composerForm = question ? null : findActiveComposerForm();
    const parent = question ? (question.querySelector('[data-slot="question-footer-actions"]') || question) : composerForm?.parentElement;
    if (!parent) return;
    const context = question ? "question" : "composer";
    const existing = document.getElementById("opencode-voice-side-dock");
    if (question && autoSendGate.isPending() && !pendingQuestionTarget) autoSendGate.cancel();
    if (existing) {
      if (existing.parentElement === parent && existing.dataset.voiceContext === context) {
        syncVoiceNotice(existing, voiceState());
        syncDockRetry(existing);
        return;
      }
      parent.appendChild(existing);
      existing.dataset.voiceContext = context;
      syncDockUI();
      return;
    }
    const dock = document.createElement("div");
    dock.dataset.voiceContext = context;
    dock.id = "opencode-voice-side-dock";
    dock.className = "opencode-voice-side-dock";

    dock.innerHTML = `
      <div class="voice-dock-notice" hidden>
        <span class="voice-dock-notice-text" role="status" aria-live="polite" aria-atomic="true"></span>
        <button type="button" class="voice-dock-notice-close" title="Meldung schließen" aria-label="Meldung schließen">✕</button>
      </div>
      <button type="button" class="voice-dock-mic-btn" title="Diktat starten (Klick oder Shortcut)" aria-label="Diktat">
        <span class="voice-dock-mic-icon">🎙</span>
      </button>
      <div class="voice-dock-sub-col">
        <button type="button" class="voice-dock-btn voice-dock-retry-btn" aria-label="Letzte Aufnahme erneut erkennen" hidden>↻</button>
        <button type="button" class="voice-dock-btn voice-dock-settings-btn" title="Diktat-Einstellungen" aria-label="Diktat-Einstellungen">
          ⚙
        </button>
        <button type="button" class="voice-dock-btn voice-dock-autosend-btn" title="Automatisches Senden" aria-label="Automatisches Senden">☐</button>
        <button type="button" class="voice-dock-btn voice-dock-cancel-btn" title="Diktat abbrechen" aria-label="Abbrechen" disabled>
          ✕
        </button>
      </div>
    `;

    parent.appendChild(dock);

    const micBtn = dock.querySelector(".voice-dock-mic-btn");
    const settingsBtn = dock.querySelector(".voice-dock-settings-btn");
    const autoSendBtn = dock.querySelector(".voice-dock-autosend-btn");
    const cancelBtn = dock.querySelector(".voice-dock-cancel-btn");

    dock.querySelector(".voice-dock-retry-btn").addEventListener("click", () => { void recorder.retryLast(); });
    const noticeClose = dock.querySelector(".voice-dock-notice-close");
    noticeClose.addEventListener("mousedown", event => event.preventDefault());
    noticeClose.addEventListener("click", () => {
      setNoticeDismissed(true);
      syncDockUI();
    });

    micBtn.addEventListener("mousedown", (e) => {
      const isPtt = !!configSnapshot()?.pushToTalk;
      if (isPtt && !recorder.isBrowserActive()) {
        e.preventDefault();
        isMouseDownPtt = true;
        focusComposer();
        recorder.start();
      }
    });

    micBtn.addEventListener("click", (e) => {
      e.preventDefault();
      const isPtt = !!configSnapshot()?.pushToTalk;
      if (!isPtt) {
        toggleDictation();
      }
    });

    settingsBtn.addEventListener("click", (e) => {
      e.preventDefault();
      openSettingsDialog();
    });

    cancelBtn.addEventListener("click", (e) => {
      e.preventDefault();
      recorder.cancel();
    });

    if (autoSendBtn) {
      autoSendBtn.addEventListener("click", async (e) => {
        e.preventDefault();
        const next = !configSnapshot()?.autoSend;
        try {
          await rpcCall("configure", { autoSend: next });
          await fetchStatus();
          const phase = voiceState().phase === "error" ? "idle" : voiceState().phase;
          setVoiceState({ phase, message: next ? "Automatisches Senden: an." : "Automatisches Senden: aus." });
          syncDockUI();
        } catch (err) {
          setVoiceState({ phase: "error", message: `Automatisches Senden konnte nicht geändert werden: ${err.message}` });
          syncDockUI();
        }
      });
    }

    syncDockUI();
  }

  // BEGIN VOICE RESOURCE DOCK SCHEDULER
  function createVoiceDockScheduler(run, ownsTarget, set = setTimeout, clear = clearTimeout) {
    let pending = null;
    let disposed = false;
    let epoch = 0;
  
    function request() {
      if (disposed || pending !== null) return;
      const ownEpoch = ++epoch;
      pending = set(() => {
        if (disposed || ownEpoch !== epoch) return;
        pending = null;
        run();
      }, 0);
    }
  
    function notify(records) {
      if (disposed) return;
      // Only our own child-list updates are irrelevant. All external structure,
      // all visibility attributes and unknown records remain conservatively live.
      let relevant = !records || records.length === 0;
      for (const record of records || []) {
        try {
          if (record?.type !== "childList" || !record.target || !ownsTarget(record.target)) relevant = true;
        } catch { relevant = true; }
        if (relevant) break;
      }
      if (relevant) request();
    }
  
    function dispose() {
      if (disposed) return;
      disposed = true;
      epoch++;
      if (pending !== null) clear(pending);
      pending = null;
    }
  
    return { request, notify, dispose };
  }
  // END VOICE RESOURCE DOCK SCHEDULER

  if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", () => mountVoiceDock(), { once: true });
    } else {
      mountVoiceDock();
    }

    const dockScheduler = createVoiceDockScheduler(mountVoiceDock, (target) => {
      const ownDock = document.getElementById("opencode-voice-side-dock");
      return !!ownDock && (target === ownDock || ownDock.contains(target));
    });
    let observer = null;
    try {
      observer = new MutationObserver((records) => {
        dockScheduler.notify(records);
      });
      observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-hidden", "inert"] });
    } catch {}

    const checkTimer = setInterval(() => {
      dockScheduler.request();
    }, 500);

    onCleanup(() => {
      dockScheduler.dispose();
      if (observer) observer.disconnect();
      clearInterval(checkTimer);
      const existing = document.querySelectorAll("#opencode-voice-side-dock");
      existing.forEach((el) => el.remove());
    });
  }

  // Keep fallback command
  ctx.add(Command, {
    id: "toggle-dictation",
    title: "Diktat: Aufnahme starten / beenden",
    description: "Deutsch sprechen und direkt an Cursor-Position einfügen",
    section: "prompt",
    bind: "mod+shift+d",
    run: () => void toggleDictation(),
  });
  ctx.add(Command, () => browserPort() ? {
    id: "toggle-browser-dictation",
    title: "Diktat ins Browserfeld: starten / beenden",
    description: "In das gebundene Browserfeld diktieren, ohne den Text abzusenden",
    section: "prompt",
    run: () => { if (!activeDialog) void recorder.toggleBrowser(); },
  } : undefined);

  // Settings Page under OpenCode Settings
  ctx.add(SettingsPage, {
    id: "opencode-voice-settings",
    title: "Spracheingabe",
    icon: "waveform",
    render: () => el(SetupDialogContent),
  });

  // Comprehensive custom styles for the right-side voice dock and settings
  ctx.add(
    Style,
    `
    /* Flex-layout for Composer container: dock sits to the right, full vertical height of box */
    div:has(> form[data-component="composer"]) {
      display: flex !important;
      flex-direction: row !important;
      align-items: stretch !important;
      gap: 8px !important;
      position: relative !important;
    }

    div:has(> form[data-component="composer"]) > form[data-component="composer"] {
      flex: 1 1 auto !important;
      min-width: 0 !important;
    }

    .opencode-voice-side-dock {
      position: relative;
      flex: 0 0 auto !important;
      display: flex !important;
      flex-direction: row !important;
      align-items: stretch !important;
      gap: 5px !important;
      height: auto !important;
      align-self: stretch !important;
      z-index: 80 !important;
    }

    .voice-dock-notice {
      display: flex;
      align-items: flex-start;
      gap: 8px;
      position: absolute;
      inset-inline-end: 0;
      bottom: calc(100% + 8px);
      max-height: min(30vh, 12rem);
      overflow: auto;
      box-sizing: border-box;
      padding: 10px 12px;
      border: 1px solid #d97706;
      border-radius: 10px;
      background: var(--v2-background-bg-base, #1e1e24);
      color: var(--v2-text-text-base, #ffffff);
      box-shadow: 0 3px 12px rgba(0, 0, 0, 0.3);
      font-size: 13px;
      line-height: 1.4;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      user-select: text;
    }
    .voice-dock-notice[hidden] { display: none !important; }
    .voice-dock-notice-text { flex: 1; min-width: 0; }
    .voice-dock-notice-close {
      flex: none;
      min-width: 24px;
      min-height: 24px;
      color: inherit;
      border: 0;
      border-radius: 4px;
      background: transparent;
      cursor: pointer;
    }
    .voice-dock-notice[data-tone="error"] { border-color: #ef4444; }
    .opencode-voice-side-dock[data-voice-context="question"] {
      height: 38px !important;
      align-self: center !important;
      margin-inline-start: 8px;
      order: 10;
      z-index: auto !important;
    }
    .opencode-voice-side-dock[data-voice-context="question"] .voice-dock-settings-btn,
    .opencode-voice-side-dock[data-voice-context="question"] .voice-dock-autosend-btn { display: none !important; }
    .opencode-voice-side-dock[data-voice-context="question"] .voice-dock-sub-col { width: 28px !important; }
    .opencode-voice-side-dock[data-voice-context="question"] .voice-dock-cancel-btn { width: 28px !important; }

    .voice-dock-mic-btn.is-preparing {
      background: rgba(234, 179, 8, 0.16) !important;
      color: #eab308 !important;
    }
    /* Tall, narrow microphone button (matching height of the box) */
    .voice-dock-mic-btn {
      width: 38px !important;
      height: 100% !important;
      min-height: 40px !important;
      border-radius: 12px !important;
      border: 1px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.18)) !important;
      background: var(--v2-background-bg-base, #1e1e24) !important;
      color: var(--v2-text-text-base, #ffffff) !important;
      display: flex !important;
      align-items: center !important;
      justify-content: center !important;
      cursor: pointer !important;
      transition: all 0.16s ease-in-out !important;
      box-shadow: 0 2px 6px rgba(0, 0, 0, 0.18) !important;
      user-select: none !important;
      padding: 0 !important;
    }

    .voice-dock-mic-icon {
      font-size: 18px !important;
      line-height: 1 !important;
    }

    .voice-dock-retry-btn[hidden] { display: none !important; }
    .voice-dock-retry-btn {
      color: #60a5fa !important;
      border-color: #60a5fa !important;
    }
    .voice-dock-mic-btn:hover {
      filter: brightness(1.2) !important;
      border-color: var(--v2-text-text-base, rgba(255, 255, 255, 0.45)) !important;
      transform: translateY(-1px) !important;
    }

    .voice-dock-mic-btn:active {
      transform: translateY(0) scale(0.97) !important;
    }

    .voice-dock-mic-btn.is-recording {
      background: rgba(239, 68, 68, 0.22) !important;
      border-color: #ef4444 !important;
      color: #ef4444 !important;
      animation: voice-pulse 1.2s infinite ease-in-out !important;
    }

    @keyframes voice-pulse {
      0% { box-shadow: 0 0 0 0 rgba(239, 68, 68, 0.45); }
      50% { box-shadow: 0 0 12px 2px rgba(239, 68, 68, 0.5); }
      100% { box-shadow: 0 0 0 0 rgba(239, 68, 68, 0); }
    }

    /* Sub-column with Settings and Cancel buttons - matching 38px width */
    .voice-dock-sub-col {
      display: flex !important;
      flex-direction: column !important;
      justify-content: space-between !important;
      gap: 4px !important;
      width: 38px !important;
      height: 100% !important;
    }

    .voice-dock-btn {
      width: 38px !important;
      flex: 1 1 0 !important;
      min-height: 18px !important;
      border-radius: 8px !important;
      border: 1px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.18)) !important;
      background: var(--v2-background-bg-base, #1e1e24) !important;
      color: var(--v2-text-text-base, #ffffff) !important;
      display: flex !important;
      align-items: center !important;
      justify-content: center !important;
      font-size: 13px !important;
      cursor: pointer !important;
      transition: all 0.15s ease !important;
      user-select: none !important;
      box-shadow: 0 1px 3px rgba(0, 0, 0, 0.15) !important;
      padding: 0 !important;
    }

    .voice-dock-btn:hover:not(:disabled) {
      filter: brightness(1.22) !important;
      border-color: var(--v2-text-text-base, rgba(255, 255, 255, 0.45)) !important;
    }

    .voice-dock-btn:disabled {
      opacity: 0.28 !important;
      cursor: default !important;
    }

    .voice-dock-cancel-btn.is-active {
      color: #ef4444 !important;
      border-color: rgba(239, 68, 68, 0.5) !important;
      opacity: 1 !important;
    }

    .voice-dock-autosend-btn {
      flex: 0 0 auto !important;
      min-height: 22px !important;
    }

    .voice-dock-autosend-btn.is-active {
      color: #22c55e !important;
      border-color: rgba(34, 197, 94, 0.55) !important;
      background: rgba(34, 197, 94, 0.12) !important;
    }

    /* Clean Settings Dialog Styles */
    .opencode-voice-clean-panel {
      padding: 16px 20px;
      display: flex;
      flex-direction: column;
      gap: 12px;
      max-width: 500px;
      margin: 0 auto;
    }
    .voice-status-banner {
      display: flex;
      flex-direction: column;
      gap: 4px;
      padding: 10px 14px;
      background: var(--v2-background-bg-muted, rgba(255, 255, 255, 0.06));
      border-radius: 8px;
      border: 1px solid rgba(255, 255, 255, 0.12);
    }
    .voice-banner-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: 14px;
    }
    .voice-banner-quota {
      font-size: 12px;
      opacity: 0.75;
    }
    .voice-status-pill {
      font-size: 11px;
      font-weight: 600;
      padding: 2px 8px;
      border-radius: 12px;
    }
    .voice-status-pill.is-ok {
      background: rgba(34, 197, 94, 0.18);
      color: #22c55e;
      border: 1px solid rgba(34, 197, 94, 0.3);
    }
    .voice-status-pill.is-warning {
      background: rgba(245, 158, 11, 0.16);
      color: #fbbf24;
      border: 1px solid rgba(245, 158, 11, 0.55);
    }
    .voice-status-pill.is-error, .voice-error-message {
      color: #f87171;
    }
    .voice-status-pill.is-error {
      background: rgba(239, 68, 68, 0.16);
      border: 1px solid rgba(239, 68, 68, 0.55);
    }
    .voice-banner-note {
      color: #fbbf24;
      font-size: 12px;
      margin: 4px 0 0;
      line-height: 1.35;
    }
    .voice-banner-note.is-error {
      color: #f87171;
    }
    .voice-status-pill.is-missing {
      background: rgba(239, 68, 68, 0.18);
      color: #ef4444;
      border: 1px solid rgba(239, 68, 68, 0.3);
    }
    .voice-clean-row {
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .voice-clean-row label {
      width: 110px;
      flex-shrink: 0;
      font-size: 13px;
      font-weight: 500;
      opacity: 0.85;
    }
    .voice-clean-row > *:not(label) {
      flex: 1 1 auto;
    }
    .voice-key-input-group {
      display: flex !important;
      align-items: center !important;
      gap: 6px !important;
      flex: 1 1 auto !important;
    }
    .voice-key-input-group > div:first-child,
    .voice-key-input-group > *:first-child {
      flex: 1 1 auto !important;
    }
    .voice-key-input-group button {
      flex: 0 0 auto !important;
    }
    .voice-select-box {
      height: 32px;
      border-radius: 6px;
      padding: 0 10px;
      background: var(--v2-background-bg-base, #1e1e24);
      color: var(--v2-text-text-base, #ffffff);
      border: 1px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.2));
      font-size: 13px;
      cursor: pointer;
    }
    input.voice-select-box { cursor: text; width: 120px; }
    .voice-clean-toggles {
      display: flex;
      flex-direction: column;
      gap: 10px;
      padding: 12px 14px;
      background: var(--v2-background-bg-muted, rgba(255, 255, 255, 0.05));
      border-radius: 8px;
      border: 1px solid rgba(255, 255, 255, 0.1);
      margin-top: 4px;
    }
    .voice-clean-status {
      font-size: 13px;
      font-weight: 500;
      margin: 2px 0 0 0;
      min-height: 18px;
    }
    .voice-keybind-wrapper {
      display: flex !important;
      align-items: center !important;
      gap: 8px !important;
      flex: 1 1 auto !important;
    }
    .voice-keybind-btn {
      flex: 1 1 auto !important;
      height: 36px !important;
      padding: 0 12px !important;
      border-radius: 6px !important;
      border: 1px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.2)) !important;
      background: var(--v2-background-bg-base, #1e1e24) !important;
      color: var(--v2-text-text-base, #ffffff) !important;
      display: flex !important;
      align-items: center !important;
      justify-content: space-between !important;
      cursor: pointer !important;
      transition: all 0.16s ease-in-out !important;
      user-select: none !important;
    }
    .voice-keybind-btn:hover {
      border-color: rgba(99, 102, 241, 0.6) !important;
      background: rgba(255, 255, 255, 0.08) !important;
    }
    .voice-keybind-btn.is-recording {
      border-color: #ef4444 !important;
      background: rgba(239, 68, 68, 0.18) !important;
      color: #ff8888 !important;
      box-shadow: 0 0 8px rgba(239, 68, 68, 0.4) !important;
      animation: voice-pulse 1.2s infinite ease-in-out !important;
    }
    .voice-keybind-badge {
      font-size: 14px !important;
      margin-right: 6px !important;
      opacity: 0.8 !important;
    }
    .voice-keybind-label {
      font-weight: 600 !important;
      font-size: 13px !important;
      letter-spacing: 0.3px !important;
      flex: 1 1 auto !important;
      text-align: left !important;
    }
    .voice-keybind-hint {
      font-size: 11px !important;
      opacity: 0.55 !important;
      margin-left: 8px !important;
    }
    .voice-clean-footer {
      display: flex;
      justify-content: flex-end;
      margin-top: 6px;
    }
    /* Compact settings: real layout, no clipped controls or hidden scrollbars. */
    .opencode-voice-clean-panel {
      box-sizing: border-box;
      width: 100%;
      max-width: 1080px;
      container-type: inline-size;
      padding: 8px 16px 12px;
      display: grid;
      grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
      align-items: start;
      gap: 8px 12px;
    }
    .opencode-voice-clean-panel > .voice-status-banner { grid-column: 1 / -1; }
    .voice-service-column { min-width: 0; display: grid; gap: 8px; }
    .voice-service-column > .voice-settings-actions { margin-top: 8px; }
    .opencode-voice-clean-panel button.voice-action-button {
      border: 1px solid var(--v2-border-border-base, currentColor);
      border-radius: 6px;
      padding: 5px 10px;
      font: inherit;
      color: inherit;
      background: var(--v2-background-bg-muted, transparent);
      cursor: pointer;
    }
    .opencode-voice-clean-panel button.voice-action-button:hover:not(:disabled) {
      background: var(--v2-background-bg-hover, rgba(127, 127, 127, .18));
    }
    .opencode-voice-clean-panel button.voice-action-button:focus-visible { outline: 2px solid currentColor; }
    .opencode-voice-clean-panel button.voice-action-button:disabled { opacity: .55; cursor: default; }
    .opencode-voice-clean-panel .voice-status-banner { padding: 5px 8px; flex-direction: row; }
    .voice-settings-section {
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 6px;
      padding: 9px;
      border: 1px solid var(--v2-border-border-muted, rgba(255,255,255,.14));
      border-radius: 10px;
      background: var(--v2-background-bg-muted, rgba(255,255,255,.03));
    }
    .voice-settings-heading {
      margin: 0;
      font-size: 12px;
      font-weight: 650;
      letter-spacing: .02em;
      color: var(--v2-text-text-base, inherit);
    }
    .opencode-voice-clean-panel .voice-clean-row {
      min-width: 0;
      flex-direction: column;
      align-items: stretch;
      gap: 4px;
    }
    .opencode-voice-clean-panel .voice-clean-row > label { width: auto; font-size: 12px; }
    .opencode-voice-clean-panel .voice-clean-row > :not(label) { min-width: 0; }
    .opencode-voice-clean-panel .voice-select-box { width: 100%; min-width: 0; }
    .opencode-voice-clean-panel .voice-key-input-group { flex-wrap: wrap; }
    .opencode-voice-clean-panel .voice-key-input-group > :first-child {
      min-width: 140px;
      width: 100%;
      flex-basis: 100% !important;
    }
    .opencode-voice-clean-panel .voice-keybind-wrapper { flex-wrap: wrap; gap: 4px !important; }
    .opencode-voice-clean-panel .voice-keybind-btn {
      flex: 1 1 140px !important;
      width: auto;
      min-width: 0;
      height: auto !important;
      min-height: 32px;
      padding: 5px 8px !important;
      gap: 4px;
    }
    .opencode-voice-clean-panel .voice-keybind-label { overflow-wrap: anywhere; font-size: 12px !important; }
    .opencode-voice-clean-panel .voice-keybind-hint { margin-left: 0 !important; font-size: 10px !important; }
    .opencode-voice-clean-panel .voice-clean-toggles {
      padding: 8px 0 0;
      margin: 0;
      border: 0;
      border-top: 1px solid var(--v2-border-border-muted, rgba(255,255,255,.14));
      border-radius: 0;
      background: transparent;
      gap: 7px;
      font-size: 12px;
    }
    .voice-settings-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
    .opencode-voice-clean-panel .voice-clean-status { margin: 0; min-height: 0; overflow-wrap: anywhere; }
    .opencode-voice-clean-panel .voice-clean-status:empty { display: none; }
    .opencode-voice-clean-panel .voice-clean-footer { margin: 0; order: -1; flex-shrink: 0; }
    .opencode-voice-clean-panel .voice-banner-header { flex-wrap: wrap; }
    .opencode-voice-clean-panel .voice-banner-header strong,
    .opencode-voice-clean-panel .voice-banner-note { overflow-wrap: anywhere; }
    /* Text lives outside the native Switch label, so its fixed control height cannot overlap rows. */
    .opencode-voice-clean-panel .voice-option-row {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      align-items: start;
      gap: 8px;
      min-width: 0;
    }
    .opencode-voice-clean-panel .voice-option-copy { min-width: 0; }
    .opencode-voice-clean-panel .voice-option-title,
    .opencode-voice-clean-panel .voice-option-description {
      display: block;
      margin: 0;
      white-space: normal;
      overflow-wrap: anywhere;
      line-height: 1.45;
    }
    .opencode-voice-clean-panel .voice-option-title { font-weight: 600; }
    .opencode-voice-clean-panel .voice-option-description { opacity: .72; }
    .opencode-voice-clean-panel .voice-option-control { min-width: 0; justify-self: end; }
    .opencode-voice-clean-panel .voice-clean-toggles { display: grid; grid-template-columns: minmax(0, 1fr); }
    .opencode-voice-clean-panel .voice-settings-options {
      grid-column: 1 / -1;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      column-gap: 12px;
    }
    @media (max-width: 520px) {
      .opencode-voice-clean-panel .voice-settings-options { grid-template-columns: minmax(0, 1fr); }
    }
    .opencode-voice-clean-panel .voice-keybind-btn {
      flex-basis: 9rem !important;
      flex-wrap: wrap;
      width: auto;
      max-width: 100%;
      line-height: 1.4;
    }
    .opencode-voice-clean-panel .voice-clear-key {
      flex: 0 0 auto;
      min-width: 32px;
      min-height: 32px;
      padding: 4px;
      border: 1px solid var(--v2-border-border-muted, rgba(255,255,255,.14));
      border-radius: 6px;
      background: transparent;
      color: inherit;
      cursor: pointer;
    }
    .opencode-voice-clean-panel .voice-clear-key:disabled { opacity: .4; cursor: default; }
    .opencode-voice-clean-panel .voice-keybind-label { min-width: 0; white-space: normal; flex-basis: 55% !important; }
    .opencode-voice-clean-panel .voice-keybind-hint { white-space: normal; }
    .opencode-voice-clean-panel .voice-settings-actions { flex-wrap: wrap; }

    .opencode-voice-clean-panel .voice-binding-note { margin: 0; white-space: normal; overflow-wrap: anywhere; line-height: 1.45; font-size: 12px; }
    @media (max-height: 700px) and (min-width: 521px) {
      .opencode-voice-clean-panel { gap: 8px 12px; padding-top: 4px; }
      .opencode-voice-clean-panel .voice-settings-section { padding: 9px; gap: 6px; }
      .opencode-voice-clean-panel .voice-clean-toggles { gap: 5px; padding-top: 6px; }
    }
    @media (max-width: 520px) {
      .opencode-voice-clean-panel { grid-template-columns: minmax(0, 1fr); padding: 6px 10px 10px; gap: 8px; }
      .voice-settings-section { padding: 10px; gap: 8px; }
      .voice-settings-actions { flex-wrap: wrap; }
    }
    @media (max-height: 560px) and (min-width: 521px) {
      .opencode-voice-clean-panel { row-gap: 4px; padding-bottom: 8px; }
      .opencode-voice-clean-panel .voice-settings-section { gap: 4px; }
    }


    /* Window-fit delta: use available width, never clip controls. */
    .opencode-voice-clean-panel { padding: 4px 10px 8px; gap: 8px 12px; }
    .opencode-voice-clean-panel .voice-settings-section { padding: 9px; gap: 7px; }
    .opencode-voice-clean-panel .voice-clean-row {
      display: grid; grid-template-columns: 100px minmax(0, 1fr);
      align-items: center; gap: 8px; margin: 0;
    }
    .opencode-voice-clean-panel .voice-clean-row > label { margin: 0; }
    .opencode-voice-clean-panel .voice-key-input-group { gap: 4px; }
    .opencode-voice-clean-panel .voice-key-input-group > :first-child {
      min-width: 100px; width: auto; flex: 1 1 100px !important;
    }
    .opencode-voice-clean-panel .voice-keybind-wrapper { flex-wrap: nowrap; }
    .opencode-voice-clean-panel .voice-keybind-btn { flex: 1 1 auto !important; padding: 4px 6px !important; }
    .opencode-voice-clean-panel .voice-keybind-label { flex-basis: auto !important; }
    .opencode-voice-clean-panel .voice-keybind-hint { margin-left: auto !important; }
    .opencode-voice-clean-panel .voice-hopping-settings {
      display: grid; gap: 5px; border-top: 1px solid var(--v2-border-border-muted, rgba(255,255,255,.14)); padding-top: 7px;
    }
    .opencode-voice-clean-panel .voice-hopping-status { overflow-wrap: anywhere; line-height: 1.35; }
    .opencode-voice-clean-panel .voice-hopping-settings summary { cursor: pointer; font-size: 12px; }
    .opencode-voice-clean-panel .voice-settings-options { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    @container (max-width: 680px) {
      .opencode-voice-clean-panel .voice-clean-row { grid-template-columns: minmax(0, 1fr); gap: 3px; }
      .opencode-voice-clean-panel .voice-keybind-wrapper { flex-wrap: wrap; }
    }
    @media (max-width: 520px) {
      .opencode-voice-clean-panel .voice-settings-options { grid-template-columns: minmax(0, 1fr); }
    }

    `
  );

  // Initial status check
  fetchStatus();
}











function desktopRecoveryStore(RecoveryStore, options) {
  const fs = require("node:fs/promises"), path = require("node:path");
  return new class extends RecoveryStore {
    async manifests() {
      await this.guard();
      const entries = [];
      for (const id of (await fs.readdir(this.root)).filter(name => VOICE_TAKE_ID.test(name))) {
        const directory = this.dir(id), file = path.join(directory, "metadata.json");
        try {
          const stat = await fs.lstat(directory);
          if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
          const manifest = await this.capacityManifest(id, await fs.lstat(file));
          if (Number.isSafeInteger(manifest?.desktopOrder) && manifest.desktopOrder > 0) entries.push(manifest);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
      }
      return entries;
    }
    async commit(manifest) {
      // Creation is serialized by RecoveryStore. Persist ordering in the same
      // manifest that acknowledges blocks, without a separate crash-prone pointer.
      if (manifest.version === 0) {
        this.desktopOrder ??= (await this.manifests()).reduce((latest, item) => Math.max(latest, item.desktopOrder), 0);
        manifest.desktopOrder = ++this.desktopOrder;
      }
      return super.commit(manifest);
    }
    summary(manifest) {
      const summary = super.summary(manifest);
      if (summary.retryExpiresAt) summary.retryExpiresAt = VOICE_LOCAL_RETRY_DEADLINE;
      return { ...summary, order: manifest.desktopOrder };
    }
    async pruneSuperseded(active = new Set()) {
      const entries = await this.manifests();
      const latest = entries.reduce((rank, item) => item.bytes > 0 ? Math.max(rank, item.desktopOrder) : rank, 0);
      for (const item of entries) {
        if (active.has(item.id) || (item.bytes > 0 && item.desktopOrder >= latest)) continue;
        // The store rechecks the exact version, writer, and file inventory.
        await this.retireBuffer(item.id, item.version).catch(() => {});
      }
    }
  }(options);
}

function desktopRecoveryBroker(store, now = Date.now) {
  const takes = new Map(), opening = new Set();
  let latest = 0;
  function enqueue(entry, run) {
    const result = entry.queue.then(run);
    entry.queue = result.catch(() => {});
    return result;
  }
  async function seal(entry, complete, reason) {
    const manifest = await store.read(entry.id);
    if (manifest.state === "recording") return store.seal(entry.id, complete, reason);
    return store.summary(manifest);
  }
  async function interrupt(entry) {
    if (!entry.attempt) return;
    await store.interrupt(entry.id, entry.attempt);
    entry.attempt = null;
  }
  async function close(entry) {
    await interrupt(entry);
    await seal(entry, false, "retry_interrupted");
    takes.delete(entry.id);
  }
  async function operation(input, window, signal) {
    const { document, previousDocument } = input;
    const live = () => window && !window.isDestroyed() && !signal?.aborted;
    if (!live() || !VOICE_TAKE_ID.test(document)) throw new Error("recovery_owner_lost");
    if (input.operation === "create") {
      if (takes.size + opening.size >= 64 || opening.has(window)) throw new Error("recovery_storage_quota");
      opening.add(window);
      try {
        const take = await store.create(input.mime);
        const entry = { id: take.id, order: take.order, window, document, updated: now(), queue: Promise.resolve(), attempt: null };
        if (!live()) {
          await seal(entry, false, "cancelled");
          throw new Error("recovery_owner_lost");
        }
        takes.set(take.id, entry);
        return take;
      } finally { opening.delete(window); }
    }
    const entry = takes.get(input.take);
    if (!entry || entry.window !== window) throw new Error("recovery_owner_lost");
    return enqueue(entry, async () => {
      if (!live() || takes.get(entry.id) !== entry) throw new Error("recovery_owner_lost");
      if (input.operation === "resume") {
        // The new renderer can close only the recording identified by its previous
        // document in this same window. Old queued append calls are then fenced.
        if (previousDocument === document ||
            (entry.document !== previousDocument && (entry.document !== document || entry.previousDocument !== previousDocument))) {
          throw new Error("recovery_owner_lost");
        }
        await interrupt(entry);
        const saved = await seal(entry, false, "retry_interrupted");
        if (saved.bytes && entry.order !== latest) throw new Error("recovery_take_superseded");
        entry.previousDocument = previousDocument;
        entry.document = document;
        entry.updated = saved.updatedAt;
        return saved;
      }
      if (entry.document !== document) throw new Error("recovery_owner_lost");
      switch (input.operation) {
        case "append": {
          if (entry.order < latest) throw new Error("recovery_take_superseded");
          const saved = await store.append(entry.id, input.seq, input.data);
          latest = Math.max(latest, entry.order);
          if (entry.order !== latest) throw new Error("recovery_take_superseded");
          entry.updated = now();
          return saved;
        }
        case "seal": {
          const saved = await seal(entry, input.complete, input.reason);
          if (saved.bytes && entry.order !== latest) throw new Error("recovery_take_superseded");
          entry.updated = saved.updatedAt;
          return saved;
        }
        case "prepare": {
          if (entry.order !== latest) throw new Error("recovery_take_superseded");
          const manifest = await store.read(entry.id);
          const summary = store.summary(manifest);
          if (!verifiedVoiceRetry(summary) || summary.retryExpiresAt <= now()) throw new Error("recovery_take_not_ready");
          const verified = await store.load(entry.id, input.confirmPartial);
          if (verified.version !== manifest.version || entry.order !== latest) throw new Error("recovery_source_changed");
          return { ...summary, audio: verified.audio };
        }
        case "processing": {
          if (entry.order !== latest) throw new Error("recovery_take_superseded");
          const claim = await store.processing(entry.id);
          entry.attempt = claim.attemptId;
          if (!live() || entry.order !== latest) { await interrupt(entry); throw new Error("recovery_owner_lost"); }
          return claim;
        }
        case "interrupt":
          if (entry.attempt === input.attemptId) await interrupt(entry);
          return null;
        case "complete":
          if (!entry.attempt || entry.attempt !== input.attemptId) throw new Error("recovery_attempt_stale");
          await interrupt(entry);
          return null;
        default: throw new Error("recovery_invalid_operation");
      }
    });
  }
  return {
    operation,
    closeWindow(window) {
      for (const entry of takes.values()) if (entry.window === window) void enqueue(entry, () => close(entry)).catch(() => {});
    },
    async prune() {
      for (const entry of takes.values()) {
        if (entry.order === latest) continue;
        await enqueue(entry, async () => {
          if (entry.order === latest || takes.get(entry.id) !== entry) return;
          try {
            const m = await store.read(entry.id);
            if (m.state !== "recording" || now() - entry.updated >= VOICE_RETRY_MS) await close(entry);
          } catch {
            if (entry.order !== latest) takes.delete(entry.id);
          }
        }).catch(() => {});
      }
      return store.pruneSuperseded(new Set(takes.keys()));
    },
  };
}

// Windows recovery modules from the adjacent package files.
function bundledRecoveryStore() {
  const modules = Object.create(null);
  modules["./voice-recovery-key.cjs"] = function(module, require) {
"use strict";
const fs = require("node:fs/promises");
const { randomBytes } = require("node:crypto");
const { spawn } = require("node:child_process");
const path = require("node:path");

// Windows DPAPI protects only the random AES key. Audio never goes through a shell.
function dpapi(bytes, protect) {
  if (process.platform !== "win32") return Promise.reject(new Error("recovery_windows_required"));
  const method = protect ? "Protect" : "Unprotect";
  const script = "Add-Type -AssemblyName System.Security;try{$b=[Convert]::FromBase64String([Console]::In.ReadToEnd());$r=[Security.Cryptography.ProtectedData]::" + method + "($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);[Console]::Write([Convert]::ToBase64String($r))}catch{exit 2}";
  return new Promise((resolve,reject) => {
    const child=spawn(path.join(process.env.SystemRoot || "C:\\Windows","System32/WindowsPowerShell/v1.0/powershell.exe"),
      ["-NoProfile","-NonInteractive","-Command",script],{windowsHide:true,stdio:["pipe","pipe","pipe"]});
    let result="";const timer=setTimeout(()=>{child.kill();reject(new Error("recovery_key_timeout"));},10000);
    child.stdout.on("data",b=>{result+=b.toString();if(result.length>8192)child.kill();});
    child.stderr.on("data",()=>{});child.stdin.on("error",()=>{});
    child.on("error",()=>{clearTimeout(timer);reject(new Error("recovery_key_unavailable"));});
    child.on("close",code=>{clearTimeout(timer);if(code===0&&/^[A-Za-z0-9+/]+=*$/.test(result))resolve(Buffer.from(result,"base64"));else reject(new Error("recovery_key_unavailable"));});
    child.stdin.end(bytes.toString("base64"));
  });
}
function privateKey(root) {
  let cached;
  return () => cached || (cached=(async()=>{
    const file=path.join(root,"key.dpapi");let sealed;
    try { const stat=await fs.lstat(file);if(stat.isSymbolicLink()||stat.size>8192)throw new Error("recovery_key_unsafe");sealed=await fs.readFile(file); }
    catch(e) {
      if(e.code!=="ENOENT")throw new Error("recovery_key_unavailable");
      if((await fs.readdir(root)).some(name=>/^[0-9a-f-]{36}$/.test(name)))throw new Error("recovery_key_missing_for_existing_takes");
      const raw=randomBytes(32);sealed=await dpapi(raw,true);raw.fill(0);
      try { const h=await fs.open(file,"wx",0o600);try{await h.writeFile(sealed);await h.sync();}finally{await h.close();} }
      catch(err){if(err.code!=="EEXIST")throw err;sealed=await fs.readFile(file);}
    }
    const key=await dpapi(sealed,false);
    if(key.length!==32)throw new Error("recovery_key_invalid");
    return {key,sealed};
  })().catch(e=>{cached=null;throw e;}));
}
module.exports={privateKey};
  };
  modules["./voice-recovery-owner.cjs"] = function(module, require) {
"use strict";
const {execFile,spawn}=require('node:child_process');
const path=require('node:path');

// A PID is not a process incarnation. CIM permits creation-time observation for
// protected processes too, without reading memory, handles or command lines.
// Compare at millisecond precision (old Get-Process records may have finer ticks).
// Missing/denied/changed observations stay unknown; never infer exit from age.
const OBSERVER=String.raw`
function Get-VoiceIdentity([int]$ProcessIdValue,[string]$ExpectedStart){
 try{
  $p=@(Get-CimInstance Win32_Process -Filter "ProcessId = $ProcessIdValue" -ErrorAction Stop)
  if($p.Count -eq 0){return @{alive=$false}}
  if($p.Count -ne 1 -or $null -eq $p[0].CreationDate){throw 'unknown'}
  $ticks=$p[0].CreationDate.ToUniversalTime().Ticks
  if($ticks -le 0){throw 'unknown'}
  $start=([long]($ticks-($ticks % 10000))).ToString()
  if($ExpectedStart){
   if($ExpectedStart -notmatch '^[1-9][0-9]{0,17}$'){throw 'unknown'}
   $old=[long]::Parse($ExpectedStart)
   $old=$old-($old % 10000)
   if($old -ne [long]::Parse($start)){
    # A second stable creation-time observation is required to retire an old
    # incarnation. An observation race or denied query is never an exit proof.
    $again=@(Get-CimInstance Win32_Process -Filter "ProcessId = $ProcessIdValue" -ErrorAction Stop)
    if($again.Count -ne 1 -or $null -eq $again[0].CreationDate){throw 'unknown'}
    $next=$again[0].CreationDate.ToUniversalTime().Ticks
    if(($next-($next % 10000)) -ne [long]::Parse($start)){throw 'unknown'}
    return @{alive=$false;reused=$true;observedStart=$start}
   }
  }
  return @{alive=$true;start=$start}
 }catch{return @{alive=$true;start=$null}}
}
`;
function processIdentity(pid,expectedStart){
  if(!Number.isSafeInteger(pid)||pid<=0||expectedStart!==undefined&&!/^[1-9][0-9]{0,17}$/.test(String(expectedStart)))return Promise.resolve({alive:true,start:null});
  const script="$ErrorActionPreference='Stop';"+OBSERVER+`\nGet-VoiceIdentity ${pid} '${expectedStart??''}' | ConvertTo-Json -Compress`;
  const exe=path.join(process.env.SystemRoot||'C:\\Windows','System32/WindowsPowerShell/v1.0/powershell.exe');
  return new Promise(resolve=>execFile(exe,['-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,timeout:10000,maxBuffer:4096},(error,stdout)=>{
    try{if(error)throw error;const value=JSON.parse(stdout);if(value.alive===false)return resolve({alive:false,...(value.reused===true?{reused:true,observedStart:value.observedStart}:{})});if(value.alive===true&&/^\d+$/.test(value.start))return resolve({alive:true,start:value.start});}catch{}
    resolve({alive:true,start:null});
  }));
}
function windowsOwner(root,owner){
  const quote=s=>"'"+s.replace(/'/g,"''")+"'";
  const script=`$ErrorActionPreference='Stop';$h=$null\n${OBSERVER}
try{
 $file=Join-Path ${quote(root)} 'backend.lock';$fresh=$false
 try{$h=[IO.File]::Open($file,'CreateNew','ReadWrite','None');$fresh=$true}catch [IO.IOException]{$h=[IO.File]::Open($file,'Open','ReadWrite','None')}
 if(!$fresh){if($h.Length -lt 2 -or $h.Length -gt 8192){throw 'unknown'};$b=New-Object byte[] ([int]$h.Length);if($h.Read($b,0,$b.Length) -ne $b.Length){throw 'read'};$old=[Text.Encoding]::UTF8.GetString($b)|ConvertFrom-Json;if($old.pid -lt 1 -or $old.processStart -notmatch '^[1-9][0-9]{0,17}$' -or $old.backend -notmatch '^[0-9a-f-]{36}$'){throw 'unknown'};$prior=Get-VoiceIdentity $old.pid $old.processStart;if($prior.alive -ne $false){throw 'living_or_unknown_owner'}}
 $bytes=[Text.Encoding]::UTF8.GetBytes(${quote(JSON.stringify(owner))});$h.Position=0;$h.Write($bytes,0,$bytes.Length);$h.SetLength($bytes.Length);$h.Flush($true)
 [Console]::WriteLine('ready');[Console]::Out.Flush()
 while($null -ne [Console]::ReadLine()){[Console]::WriteLine('ok');[Console]::Out.Flush()}
}catch{[Console]::WriteLine('blocked');[Console]::Out.Flush();exit 2}finally{if($h){$h.Dispose()}}`;
  return new Promise((resolve,reject)=>{
    const exe=path.join(process.env.SystemRoot||'C:\\Windows','System32/WindowsPowerShell/v1.0/powershell.exe');
    const child=spawn(exe,['-NoProfile','-NonInteractive','-Command',script],{windowsHide:true,stdio:['pipe','pipe','pipe']});
    let held=false,settled=false,buffer='',pending=null;
    const timer=setTimeout(()=>{child.kill();reject(Error('recovery_owner_timeout'));},15000);
    const lost=()=>{held=false;clearTimeout(timer);if(pending){clearTimeout(pending.timer);pending.reject(Error('recovery_owner_lost'));pending=null;}if(!settled){settled=true;reject(Error('recovery_writer_busy'));}};
    child.on('error',lost);child.on('close',lost);child.stdin.on('error',lost);child.stderr.on('data',()=>{});
    child.stdout.on('data',data=>{buffer+=data.toString();if(buffer.length>4096){child.kill();return;}let i;
      while((i=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,i).trim();buffer=buffer.slice(i+1);
        if(!settled){settled=true;clearTimeout(timer);if(line!=='ready'){child.kill();reject(Error('recovery_writer_busy'));return;}held=true;resolve({held:()=>held,guard:()=>{
          if(!held||pending)return Promise.reject(Error('recovery_owner_lost'));
          return new Promise((yes,no)=>{pending={resolve:yes,reject:no,timer:setTimeout(()=>{held=false;child.kill();},2000)};child.stdin.write('guard\n');});
        },close:()=>new Promise(done=>{held=false;child.once('close',done);child.stdin.end();})});}
        else if(pending){const p=pending;pending=null;clearTimeout(p.timer);if(line==='ok')p.resolve();else{held=false;p.reject(Error('recovery_owner_lost'));}}
      }
    });
  });
}
module.exports={processIdentity,windowsOwner};
  };
  modules["./voice-recovery.cjs"] = function(module, require) {
"use strict";
const fs=require("node:fs/promises");
const path=require("node:path");
const crypto=require("node:crypto");
const {execFile}=require("node:child_process");
const {privateKey}=require("./voice-recovery-key.cjs");
const {processIdentity,windowsOwner}=require("./voice-recovery-owner.cjs");
try{globalThis.__voiceRecoveryDiag||(globalThis.__voiceRecoveryDiag={token:crypto.randomUUID(),loads:0,creates:0,hits:0});globalThis.__voiceRecoveryDiag.loads++;}catch{}
const ID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MIME=new Set(["audio/webm","audio/ogg","audio/mp4"]);
const hash=b=>crypto.createHash("sha256").update(b).digest("hex");
const MAX_TAKE=6*1024*1024,MAX_CHUNK=256*1024,MAX_TOTAL=256*1024*1024,MAX_TAKES=1000;
const MAX_METADATA=1024*1024,MAX_CIPHER_TAKE=MAX_TAKE+28*2400;
const BUFFER_TTL_MS=30*60*1000;
function retryableTake(m){
  return m.bytes>0&&/^retry_[a-z_]{1,34}$/.test(m.reason||"");
}
const CAPACITY_CLOSED=new Set(["saved","interrupted","processing","processed","cleanup_pending","deleting","discarded"]);
const fail=code=>{throw new Error(code);};
async function safeDir(p,create=false){if(create)await fs.mkdir(p,{recursive:true,mode:0o700});const s=await fs.lstat(p);if(!s.isDirectory()||s.isSymbolicLink())fail("recovery_path_unsafe");}
async function durable(file,bytes){const h=await fs.open(file,"wx",0o600);try{await h.writeFile(bytes);await h.sync();}finally{await h.close();}}
function ffprobe(bytes){
  const { existsSync } = require("node:fs");
  const exe = (process.env.PATH || "").split(path.delimiter)
    .map(entry => entry.replace(/^"|"$/g, ""))
    .filter(entry => path.isAbsolute(entry) && !entry.startsWith("\\\\"))
    .map(entry => path.join(entry, "ffprobe.exe"))
    .find(candidate => existsSync(candidate));
  if (!exe) return Promise.reject(new Error("recovery_ffprobe_missing"));
  return new Promise((resolve,reject)=>{const child=execFile(exe,["-v","error","-count_packets","-select_streams","a:0","-show_entries","format=format_name,duration:stream=codec_type,codec_name,nb_read_packets","-of","json","-i","pipe:0"],{windowsHide:true,timeout:15000,maxBuffer:16384},(error,stdout)=>{
    if(error)return reject(new Error("recovery_format_unverified"));
    try{const d=JSON.parse(stdout),s=d.streams?.[0];if(s?.codec_type!=="audio"||!(Number(s.nb_read_packets)>0))throw 0;resolve({usable:true,codec:s.codec_name,packets:Number(s.nb_read_packets),format:d.format?.format_name});}catch{reject(new Error("recovery_format_unverified"));}
  });child.stdin.on("error",()=>{});child.stdin.end(bytes);});
}
class RecoveryStore {
  constructor({root,downloads,keyProvider,probe=ffprobe,now=Date.now,identity=processIdentity,ownerProvider=windowsOwner,replaceMetadata=fs.rename,freeBytes=async root=>{const s=await fs.statfs(root);return s.bavail*s.bsize;},io=fs}={}){
    this.root=root;this.downloads=downloads;this.keyProvider=keyProvider||privateKey(root);
    this.probe=probe;this.now=now;this.identity=identity;this.io=io;this.queues=new Map();
    this.backend=crypto.randomUUID();this.ownIdentity=null;
    this.replaceMetadata=replaceMetadata;
    this.freeBytes=freeBytes;this.createQueue=Promise.resolve();
    this.ownerProvider=ownerProvider;this.lease=null;this.leasePromise=null;this.guardQueue=Promise.resolve();this.closed=false;this.leaseState=null;this.leaseError=null;this.leaseAttempts=0;
  }
  async guard(){
    if(this.closed)fail("recovery_store_closed");
    if(this.leaseState==="BLOCKED"&&this.leaseError)throw this.leaseError;
    if(!this.leasePromise){
      if(this.leaseState==="TEMPORARILY_UNAVAILABLE"&&(this.leaseAttempts||0)>=2)fail("recovery_owner_timeout");
      this.leaseState="ACQUIRING";this.leaseAttempts=(this.leaseAttempts||0)+1;
      const attempt=(async()=>{await safeDir(this.root,true);return this.lease=await this.ownerProvider(this.root,await this.owner());})();
      this.leasePromise=attempt;
      attempt.then(()=>{if(this.leasePromise===attempt){this.leaseState="HELD";this.leaseError=null;this.leaseAttempts=0;}},e=>{
        if(this.leasePromise===attempt){this.leasePromise=null;this.leaseError=e;
          this.leaseState=(e&&e.message==="recovery_owner_timeout"&&this.leaseAttempts<2)?"TEMPORARILY_UNAVAILABLE":"BLOCKED";}});
    }
    await this.leasePromise;
    const next=this.guardQueue.catch(()=>{}).then(()=>{if(this.closed||!this.lease.held())fail("recovery_owner_lost");return this.lease.guard();});this.guardQueue=next;await next;
  }
  async close(){this.closed=true;if(this.leasePromise)try{await this.leasePromise;}catch{}await this.lease?.close();}
  async owner(){
    const identity=await (this.ownIdentity||(this.ownIdentity=this.identity(process.pid)));
    if(identity.alive!==true||!/^\d+$/.test(identity.start))fail("recovery_owner_unknown");
    return {pid:process.pid,processStart:identity.start,backend:this.backend};
  }
  async ownership(m){
    const own=await this.owner();
    if(m.pid===own.pid&&m.processStart===own.processStart&&m.backend===own.backend)return "own";
    if(!/^[1-9][0-9]{0,17}$/.test(String(m.processStart||"")))fail("recovery_writer_busy");
    const previous=await this.identity(m.pid,m.processStart);
    // Only proven exit of the recorded incarnation permits adoption; unknown stays fenced.
    if(previous.alive!==false)fail("recovery_writer_busy");
    return "dead";
  }
  dir(id){if(!ID.test(id||""))fail("recovery_invalid_take");return path.join(this.root,id);}
  async init(){await this.guard();return this.keyProvider();}
  async locked(id,fn){
    await this.guard();const dir=this.dir(id);await safeDir(dir);const lock=path.join(dir,"writer.lock");
    const run=async()=>{
      let h;
      const own=await this.owner();
      try{h=await fs.open(lock,"wx",0o600);}
      catch(e){
        if(e.code!=="EEXIST")throw e;
        let owner;try{owner=JSON.parse(await fs.readFile(lock,"utf8"));}catch{fail("recovery_writer_busy");}
        if(!Number.isSafeInteger(owner.pid)||!/^[1-9][0-9]{0,17}$/.test(String(owner.processStart||""))||(await this.identity(owner.pid,owner.processStart)).alive!==false)fail("recovery_writer_busy");
        // Only a demonstrably dead process's exact lock. Unknown owner stays fenced.
        await fs.unlink(lock);h=await fs.open(lock,"wx",0o600);
      }
      try{await h.writeFile(JSON.stringify(own));await h.sync();return await fn();}finally{await h.close();await fs.unlink(lock);}
    };
    const prior=this.queues.get(id)||Promise.resolve();const next=prior.catch(()=>{}).then(run);this.queues.set(id,next);
    try{return await next;}finally{if(this.queues.get(id)===next)this.queues.delete(id);}
  }
  async read(id){
    await this.guard();const dir=this.dir(id);await safeDir(dir);
    // Atomic local metadata replacement; durable immutable chunks remain the recovery source.
    const file=path.join(dir,"metadata.json");
    let m;try{const s=await fs.lstat(file);if(s.isSymbolicLink()||s.size>1024*1024)throw 0;m=JSON.parse(await fs.readFile(file,"utf8"));}catch{fail("recovery_manifest_corrupt");}
    if(m.id!==id||m.schema!==1||!Array.isArray(m.chunks)||m.chunks.length>2400||!Number.isInteger(m.version)||!MIME.has(m.mime))fail("recovery_manifest_corrupt");
    if(!Number.isSafeInteger(m.bytes)||m.bytes<0||m.bytes>MAX_TAKE||m.chunks.some((c,i)=>c.file!==`c${String(i).padStart(6,"0")}.bin`||!Number.isInteger(c.bytes)||c.bytes<=0||c.bytes>MAX_CHUNK||!(/^[a-f0-9]{64}$/).test(c.hash))||m.chunks.reduce((n,c)=>n+c.bytes,0)!==m.bytes)fail("recovery_manifest_corrupt");
    await this.ownership(m);
    return m;
  }
  async commit(m){m={...m,version:m.version+1,updatedAt:this.now()};const dir=this.dir(m.id),temp=path.join(dir,"metadata-"+crypto.randomUUID()+".pending");try{const serialized=JSON.stringify(m);if(Buffer.byteLength(serialized)>MAX_METADATA)fail("recovery_manifest_limit");await durable(temp,serialized);await this.replaceMetadata(temp,path.join(dir,"metadata.json"));return m;}catch(e){await fs.unlink(temp).catch(()=>{});throw e;}}
  summary(m){let state=m.state;
    if(["recording","processing"].includes(state)){
      if(this.now()-m.updatedAt>(state==="recording"?20000:90000))state=state+"_unconfirmed";
    }
    return {id:m.id,state,
    chunks:m.chunks.length,bytes:m.bytes,mime:m.mime,updatedAt:m.updatedAt,complete:m.complete===true,reason:m.reason||null,
    ...(["saved","interrupted"].includes(state)&&retryableTake(m)?{retryExpiresAt:m.updatedAt+BUFFER_TTL_MS}:{})};}
  // A rescue buffer, not an archive. Never retire live/unknown active writers.
  async retireBuffer(id,version){
    let removed=false;
    await this.locked(id,async()=>{
      let m=await this.read(id);
      if(m.version!==version)return;
      if(["recording","processing"].includes(m.state)&&(await this.ownership(m))!=="dead")return;
      if(!["recording","processing","saved","interrupted","processed","cleanup_pending","deleting","discarded"].includes(m.state))return;
      const dir=this.dir(id),allowed=new Set(["metadata.json","writer.lock",...m.chunks.map(c=>c.file)]);
      if((await fs.readdir(dir)).some(name=>!allowed.has(name)))fail("recovery_cleanup_unknown_file");
      // Fence the take before unlinking. No decrypt, export, provider or resend.
      m.state="deleting";m=await this.commit(m);
      for(const c of m.chunks){
        const file=path.join(dir,c.file);
        try{const st=await fs.lstat(file);if(!st.isFile()||st.isSymbolicLink())fail("recovery_path_unsafe");await this.io.unlink(file);}catch(e){if(e.code!=="ENOENT")throw e;}
      }
      await this.io.unlink(path.join(dir,"metadata.json"));removed=true;
    });
    if(removed)await fs.rmdir(this.dir(id));
    return removed;
  }
  async pruneBuffer(){
    await this.guard();
    const now=this.now(),closed=new Set(["saved","interrupted","processed","cleanup_pending","deleting","discarded"]),entries=[];
    for(const id of (await fs.readdir(this.root)).filter(n=>ID.test(n))){
      try{
        const dir=this.dir(id);await safeDir(dir);
        // Metadata-only scan. Actual retirement revalidates owner, version and lock.
        const m=await this.capacityManifest(id,await fs.lstat(path.join(dir,"metadata.json")));
        if(m&&Number.isFinite(m.updatedAt)&&m.updatedAt<=now)entries.push(m);
      }catch{ /* Unknown entries stay protected and visible. */ }
    }
    const interruptedWindowMs=10_000;
    const pending=entries.filter(m=>m.state==="interrupted"&&!retryableTake(m)&&m.bytes>0&&now-m.updatedAt<interruptedWindowMs).sort((a,b)=>b.updatedAt-a.updatedAt||a.id.localeCompare(b.id));
    const keep=pending[0]?.id;
    let removed=0,blocked=0;
    for(const m of entries){
      const active=["recording","processing"].includes(m.state);
      const expired=now-m.updatedAt>=BUFFER_TTL_MS;
      // A freshly sealed take can still be on its way to processing in another window.
      const retireLegacyInterrupt=m.state==="interrupted"&&!retryableTake(m)&&
        (m.bytes===0||now-m.updatedAt>=interruptedWindowMs||m.id!==keep);
      const retireClosed=expired||m.state==="discarded"||m.state==="processed"||m.state==="deleting"||m.state==="cleanup_pending"||retireLegacyInterrupt;
      if(!(closed.has(m.state)&&retireClosed||active&&expired))continue;
      try{if(await this.retireBuffer(m.id,m.version))removed++;}catch{blocked++;}
    }
    return {removed,blocked};
  }
  async list(){
    await this.pruneBufferOnce();
    await this.guard();
    try{await safeDir(this.root);}catch(e){if(e.code==="ENOENT")return [];throw e;}
    const names=(await fs.readdir(this.root)).filter(n=>ID.test(n));
    if(names.length>MAX_TAKES)fail("recovery_take_limit");
    const out=[];for(const id of names){try{const m=await this.read(id);if(m.state==="cleanup_pending"){try{await this.cleanup(id);continue;}catch{out.push({...this.summary(m),reason:"recovery_cleanup_pending"});}}else out.push(this.summary(m));}catch(e){out.push({id,state:e.message==="recovery_writer_busy"?"busy":"damaged",reason:e.message==="recovery_writer_busy"?"recovery_writer_busy":"recovery_manifest_corrupt"});}}
    return out.sort((a,b)=>(b.updatedAt||0)-(a.updatedAt||0));
  }
  async create(mime){
    const next=this.createQueue.catch(()=>{}).then(()=>this.createOne(mime));this.createQueue=next;return next;
  }
  async capacityManifest(id,stat){
    if(!stat||!stat.isFile()||stat.isSymbolicLink()||stat.size>MAX_METADATA)return null;
    let h;
    try{
      h=await fs.open(path.join(this.dir(id),"metadata.json"),"r");
      const opened=await h.stat();if(!opened.isFile()||opened.size!==stat.size||opened.ino!==stat.ino||opened.dev!==stat.dev)return null;
      const bytes=Buffer.alloc(stat.size+1),read=await h.read(bytes,0,bytes.length,0);if(read.bytesRead!==stat.size)return null;
      const m=JSON.parse(bytes.subarray(0,read.bytesRead).toString("utf8"));
      if(m.id!==id||m.schema!==1||!Number.isInteger(m.version)||!MIME.has(m.mime)||!Array.isArray(m.chunks)||m.chunks.length>2400)return null;
      if(!Number.isSafeInteger(m.bytes)||m.bytes<0||m.bytes>MAX_TAKE||m.chunks.some((c,i)=>!c||c.file!==`c${String(i).padStart(6,"0")}.bin`||!Number.isSafeInteger(c.bytes)||c.bytes<=0||c.bytes>MAX_CHUNK||!(/^[a-f0-9]{64}$/).test(c.hash))||m.chunks.reduce((n,c)=>n+c.bytes,0)!==m.bytes)return null;
      return m;
    }catch{return null;}finally{if(h)await h.close();}
  }
  async capacity(){
    // Budget only: no historical ownership probes, list(), cleanup or audio/key reads.
    // Closed states can never append ciphertext. Every recording/unknown entry keeps
    // its full growth reservation; owner checks on actual operations are unchanged.
    const names=await fs.readdir(this.root),ids=names.filter(n=>ID.test(n));
    if(ids.length>=MAX_TAKES)fail("recovery_storage_quota");
    let used=0,files=0;
    for(const name of names){
      if(ID.test(name))continue;
      const s=await fs.lstat(path.join(this.root,name));
      if(!s.isFile()||s.isSymbolicLink()||!Number.isSafeInteger(s.size)||s.size<0)fail("recovery_path_unsafe");
      used+=s.size;
    }
    for(const id of ids){
      const dir=this.dir(id);await safeDir(dir);
      const entries=await fs.readdir(dir);
      if(entries.length>2500||(files+=entries.length)>50000)fail("recovery_storage_unconfirmed");
      const stats=new Map();let total=0;
      for(const name of entries){
        const s=await fs.lstat(path.join(dir,name));
        if(!s.isFile()||s.isSymbolicLink()||!Number.isSafeInteger(s.size)||s.size<0)fail("recovery_path_unsafe");
        stats.set(name,s);total+=s.size;
      }
      const m=await this.capacityManifest(id,stats.get("metadata.json"));
      const clean=m&&!stats.has("writer.lock")&&entries.every(n=>n==="metadata.json"||/^c[0-9]{6}\.bin$/.test(n))&&m.chunks.every(c=>stats.get(c.file)?.size===c.bytes+28);
      if(clean&&CAPACITY_CLOSED.has(m.state)){
        const known=new Set(m.chunks.map(c=>c.file)),orphans=entries.filter(n=>/^c[0-9]{6}\.bin$/.test(n)&&!known.has(n)).length;
        // Two simultaneous metadata generations; bounded owner/attempt/state edits,
        // plus at most one <=256-byte manifest entry per existing orphan chunk.
        // commit() caps every future generation before any durable write.
        const metadata=Math.min(MAX_METADATA,Math.max(stats.get("metadata.json").size,Buffer.byteLength(JSON.stringify(m))+1024+256*orphans));
        used+=total-stats.get("metadata.json").size+2*metadata+1024; // Transient writer.lock owner receipt.
      }else{
        // Include all existing leftovers PLUS a complete future take and two metadata
        // generations. Even malformed/active/locked/orphan data never becomes free.
        used+=total+MAX_CIPHER_TAKE+2*MAX_METADATA+1024;
      }
      if(!Number.isSafeInteger(used)||used>MAX_TOTAL)fail("recovery_storage_quota");
    }
    return {entries:ids.length,used,reserve:MAX_CIPHER_TAKE+2*MAX_METADATA+1024};
  }

  async createOne(mime){
    await this.init();if(!MIME.has(mime))fail("recovery_mime_unsupported");
    const budget=await this.capacity();
    if(budget.used+budget.reserve>MAX_TOTAL)fail("recovery_storage_quota");
    const free=await this.freeBytes(this.root);if(!Number.isFinite(free)||free<budget.reserve+1024*1024)fail("recovery_storage_space");
    await this.guard(); // Revalidate exclusive backend ownership after the bounded scan.
    const id=crypto.randomUUID();await fs.mkdir(this.dir(id),{mode:0o700});
    return this.locked(id,async()=>this.summary(await this.commit({schema:1,id,version:0,mime,state:"recording",...await this.owner(),chunks:[],bytes:0,complete:false,createdAt:this.now()})));
  }
  async append(id,seq,base64){
    if(!Number.isInteger(seq)||seq<0||seq>=2400||typeof base64!=="string"||base64.length>MAX_CHUNK*4/3+4||!(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/).test(base64))fail("recovery_chunk_invalid");
    const raw=Buffer.from(base64,"base64");if(!raw.length||raw.length>MAX_CHUNK)fail("recovery_chunk_limit");
    return this.locked(id,async()=>{
      const m=await this.read(id),plainHash=hash(raw);
      if(m.state!=="recording")fail("recovery_take_closed");
      if(seq<m.chunks.length){if(m.chunks[seq].hash!==plainHash)fail("recovery_chunk_conflict");return this.summary(m);}
      if(seq!==m.chunks.length)fail("recovery_chunk_gap");
      if(m.bytes+raw.length>MAX_TAKE)fail("recovery_take_limit");
      const {key}=await this.init(),iv=crypto.randomBytes(12),cipher=crypto.createCipheriv("aes-256-gcm",key,iv);
      cipher.setAAD(Buffer.from(id+":"+seq));const bytes=Buffer.concat([iv,cipher.update(raw),cipher.final(),cipher.getAuthTag()]);
      const file=`c${String(seq).padStart(6,"0")}.bin`,target=path.join(this.dir(id),file);
      try{await durable(target,bytes);}catch(e){if(e.code!=="EEXIST")throw e;
        // A crash can leave a durable orphan chunk before its manifest commit.
        const old=await this.decrypt(id,seq,{file,hash:plainHash});if(hash(old)!==plainHash)fail("recovery_chunk_conflict");}
      m.chunks.push({file,hash:plainHash,bytes:raw.length});m.bytes+=raw.length;
      return this.summary(await this.commit(m));
    });
  }
  async decrypt(id,seq,chunk){
    await this.read(id); // Owner fencing also applies to direct RPC chunk reads.
    if(chunk.file!==`c${String(seq).padStart(6,"0")}.bin`)fail("recovery_chunk_invalid");
    const file=path.join(this.dir(id),chunk.file);const stat=await fs.lstat(file);if(stat.isSymbolicLink()||stat.size>MAX_CHUNK+28)fail("recovery_path_unsafe");
    const bytes=await fs.readFile(file),{key}=await this.init();if(bytes.length<29)fail("recovery_chunk_corrupt");
    try{const d=crypto.createDecipheriv("aes-256-gcm",key,bytes.subarray(0,12));d.setAAD(Buffer.from(id+":"+seq));d.setAuthTag(bytes.subarray(-16));const raw=Buffer.concat([d.update(bytes.subarray(12,-16)),d.final()]);if(chunk.hash&&hash(raw)!==chunk.hash)throw 0;return raw;}catch{fail("recovery_chunk_corrupt");}
  }
  async recover(id){return this.locked(id,async()=>{
    const m=await this.read(id);if(["discarded","deleting","cleanup_pending"].includes(m.state))fail("recovery_take_busy");
    if(["recording","processing"].includes(m.state)&&(await this.ownership(m))!=="dead")fail("recovery_take_busy");
    // Adopt only contiguous authenticated orphan chunks, never guesses or unrelated files.
    const names=await fs.readdir(this.dir(id));
    while(names.includes(`c${String(m.chunks.length).padStart(6,"0")}.bin`)){
      const seq=m.chunks.length,file=`c${String(seq).padStart(6,"0")}.bin`,raw=await this.decrypt(id,seq,{file});
      if(m.bytes+raw.length>MAX_TAKE)fail("recovery_take_limit");m.chunks.push({file,hash:hash(raw),bytes:raw.length});m.bytes+=raw.length;
    }
    if(names.some(n=>/^c[0-9]{6}\.bin$/.test(n)&&Number(n.slice(1,7))>=m.chunks.length))fail("recovery_chunk_gap");
    if(m.state!=="processed")m.state=m.complete?"saved":"interrupted";delete m.attemptId;Object.assign(m,await this.owner());return this.summary(await this.commit(m));
  });}
  async seal(id,complete,reason){return this.locked(id,async()=>{
    const m=await this.read(id);if(m.state!=="recording")fail("recovery_take_closed");
    m.complete=m.complete||complete===true;m.state=m.complete?"saved":"interrupted";
    m.reason=typeof reason==="string"&&/^[a-z_]{1,40}$/.test(reason)?reason:null;
    return this.summary(await this.commit(m));
  });}
  async remoteSource(id,attemptId){return this.locked(id,async()=>{
    const m=await this.read(id);
    if(m.state!=="processing"||m.attemptId!==attemptId||!ID.test(attemptId||""))fail("recovery_attempt_stale");
    if((await this.ownership(m))!=="own")fail("recovery_attempt_stale");
    const digest=crypto.createHash("sha256");let bytes=0;
    for(let seq=0;seq<m.chunks.length;seq++){
      const raw=await this.decrypt(id,seq,m.chunks[seq]);bytes+=raw.length;digest.update(raw);
    }
    if(!bytes||bytes!==m.bytes)fail("recovery_chunk_corrupt");
    return {take:id,attemptId,mime:m.mime,bytes,sha256:digest.digest("hex"),complete:m.complete===true};
  });}
  async processing(id){return this.locked(id,async()=>{
    const m=await this.read(id);if(!["saved","interrupted","processed"].includes(m.state))fail("recovery_take_busy");
    Object.assign(m,await this.owner());m.state="processing";m.attemptId=crypto.randomUUID();
    const saved=await this.commit(m);return {...this.summary(saved),attemptId:saved.attemptId};
  });}
  async interrupt(id,attemptId){return this.locked(id,async()=>{
    const m=await this.read(id);if(m.state!=="processing"||m.attemptId!==attemptId||!ID.test(attemptId||""))fail("recovery_attempt_stale");
    m.state="interrupted";delete m.attemptId;return this.summary(await this.commit(m));
  });}
  async complete(id,attemptId){
    if(!ID.test(attemptId||""))fail("recovery_attempt_stale");
    await this.guard();
    try{await fs.lstat(this.dir(id));}catch(e){if(e.code==="ENOENT")return {id,state:"cleaned"};throw e;}
    await this.locked(id,async()=>{
      const m=await this.read(id);
      if(!["processing","cleanup_pending"].includes(m.state)||m.attemptId!==attemptId)fail("recovery_attempt_stale");
      if(m.state==="processing"&&(await this.ownership(m))!=="own")fail("recovery_attempt_stale");
      if(m.state!=="cleanup_pending"){m.state="cleanup_pending";await this.commit(m);}
    });
    return this.cleanup(id);
  }
  async cleanup(id){
    const dir=this.dir(id);
    try{await this.locked(id,async()=>{
      try{await fs.lstat(path.join(dir,"metadata.json"));}catch(e){
        if(e.code!=="ENOENT")throw e;
        // Crash after the last metadata unlink: never delete any remaining data.
        if((await fs.readdir(dir)).some(name=>name!=="writer.lock"))fail("recovery_cleanup_unconfirmed");
        return;
      }
      const m=await this.read(id);if(m.state!=="cleanup_pending"||!ID.test(m.attemptId||""))fail("recovery_cleanup_unconfirmed");
      const allowed=new Set(["metadata.json","writer.lock",...m.chunks.map(c=>c.file)]);
      if((await fs.readdir(dir)).some(name=>!allowed.has(name)))fail("recovery_cleanup_unknown_file");
      for(const chunk of m.chunks){
        const file=path.join(dir,chunk.file);
        try{const stat=await fs.lstat(file);if(!stat.isFile()||stat.isSymbolicLink())fail("recovery_path_unsafe");await this.io.unlink(file);}catch(e){if(e.code!=="ENOENT")throw e;}
      }
      // Last durable receipt is removed only when all recorded audio blocks are gone.
      await this.io.unlink(path.join(dir,"metadata.json"));
    });}catch(e){if(e.code==="ENOENT"){try{await fs.lstat(dir);}catch(missing){if(missing.code==="ENOENT")return {id,state:"cleaned"};} }throw e;}
    try{await fs.rmdir(dir);}catch(e){if(e.code!=="ENOENT")throw e;}
    return {id,state:"cleaned"};
  }
  async assemble(id){
    const m=await this.read(id);if(!m.chunks.length||!["saved","interrupted","processed"].includes(m.state))fail("recovery_take_not_ready");
    const chunks=[];for(let n=0;n<m.chunks.length;n++)chunks.push(await this.decrypt(id,n,m.chunks[n]));
    const bytes=Buffer.concat(chunks);if(bytes.length!==m.bytes)fail("recovery_size_mismatch");return {m,bytes};
  }
  async load(id,confirmPartial=false){
    const {m,bytes}=await this.assemble(id);if(!m.complete&&!confirmPartial)fail("recovery_partial_confirmation_required");
    // Local ffprobe stdin only: never leave decrypted temporary audio after a crash.
    const format=await this.probe(bytes,m.mime);
    if(!format?.usable)fail("recovery_format_unverified");
    return {id,mime:m.mime,audio:bytes.toString("base64"),bytes:bytes.length,sha256:hash(bytes),format,complete:m.complete,version:m.version};
  }
  async export(id,confirmPartial=false){
    const data=await this.load(id,confirmPartial);if(!this.downloads)fail("recovery_downloads_unavailable");await safeDir(this.downloads,true);
    const ext={"audio/webm":"webm","audio/ogg":"ogg","audio/mp4":"m4a"}[data.mime];
    const raw=Buffer.from(data.audio,"base64");let file;
    for(let n=1;n<=1000;n++){
      const candidate=path.join(this.downloads,`${data.complete?"Aufnahme":"Teilaufnahme"}${n===1?"":" "+n}.${ext}`);
      try{await durable(candidate,raw);file=candidate;break;}catch(e){if(e.code!=="EEXIST")throw e;}
    }
    if(!file)fail("recovery_export_name_limit");
    const copied=await fs.readFile(file);if(copied.length!==data.bytes||hash(copied)!==data.sha256)fail("recovery_export_conflict");
    return {path:file,bytes:data.bytes,sha256:data.sha256,complete:data.complete,format:data.format};
  }
  async discard(id,confirmed){if(confirmed!==true)fail("recovery_discard_confirmation_required");return this.locked(id,async()=>{
    let m=await this.read(id);if(["recording","processing"].includes(m.state))fail("recovery_take_busy");m.state="deleting";m=await this.commit(m);
    // Explicitly requested LOCAL deletion only; never delete a NAS/archive/user download.
    for(const name of(await fs.readdir(this.dir(id))).filter(n=>/^c[0-9]{6}\.bin$/.test(n)))await fs.unlink(path.join(this.dir(id),name));
    m.chunks=[];m.bytes=0;m.state="discarded";return this.summary(await this.commit(m));
  });}
}
RecoveryStore.prototype.pruneBufferOnce=function(){
  if(!this.bufferRetentionRunning){
    this.bufferRetentionRunning=this.pruneBuffer().finally(()=>{this.bufferRetentionRunning=null;});
  }
  return this.bufferRetentionRunning;
};
function installBufferRetention(store){
  // Hot reload preserves the backend lease; replace only these changed methods.
  store.retireBuffer=RecoveryStore.prototype.retireBuffer;
  store.summary=RecoveryStore.prototype.summary;
  store.pruneBuffer=RecoveryStore.prototype.pruneBuffer;
  store.pruneBufferOnce=RecoveryStore.prototype.pruneBufferOnce;
  store.list=RecoveryStore.prototype.list;
  store.createOne=RecoveryStore.prototype.createOne;
  const intervalMs=10_000;
  if(!store.bufferRetentionTimer||store.bufferRetentionIntervalMs!==intervalMs){
    if(store.bufferRetentionTimer)clearInterval(store.bufferRetentionTimer);
    store.bufferRetentionIntervalMs=intervalMs;
    store.bufferRetentionTimer=setInterval(()=>{
      if(store.closed){clearInterval(store.bufferRetentionTimer);store.bufferRetentionTimer=null;return;}
      store.pruneBufferOnce().catch(()=>{});
    },intervalMs);
    store.bufferRetentionTimer.unref?.();
  }
}
let singleton;
function defaultStore(){const reg=(()=>{try{return globalThis.__opencodeVoiceRecoveryBrokerV1||(globalThis.__opencodeVoiceRecoveryBrokerV1={});}catch{return null;}})();
const kept=reg.singleton;if(kept&&!kept.closed){installBufferRetention(kept);try{globalThis.__voiceRecoveryDiag&&globalThis.__voiceRecoveryDiag.hits++;}catch{}return singleton=kept;}try{globalThis.__voiceRecoveryDiag&&globalThis.__voiceRecoveryDiag.creates++;}catch{}singleton=new RecoveryStore({
   root:path.join(process.env.LOCALAPPDATA||fail("recovery_localappdata_missing"),"OpenCode/voice-recovery/v1")});
installBufferRetention(singleton);if(reg)reg.singleton=singleton;return singleton;}
// Passive capability check: never creates/closes a store or adopts its lease.
// A hot reload can retain an older process-global singleton until normal exit.
function nativeSourceReady(){const kept=globalThis.__opencodeVoiceRecoveryBrokerV1?.singleton;
  return typeof(kept&&!kept.closed?kept:RecoveryStore.prototype).remoteSource==="function";}
module.exports={RecoveryStore,defaultStore,nativeSourceReady,MAX_TAKE,MAX_CHUNK};
  };
  const entries = Object.create(null);
  function load(name) {
    if (name.startsWith("node:")) return require(name);
    if (!modules[name]) throw new Error("Unknown Voice recovery module: " + name);
    if (!entries[name]) {
      const entry = entries[name] = { exports: {} };
      modules[name](entry, load);
    }
    return entries[name].exports;
  }
  return load("./voice-recovery.cjs").RecoveryStore;
}

function voiceNativeMain(ctx) {
  const process = require("node:process");
  if (process.platform !== "win32") return;
  const path = require("node:path");
  const storeKey = Symbol.for("opencode-voice.desktop-recovery-v2");
  if (!process[storeKey]) {
    const store = desktopRecoveryStore(bundledRecoveryStore(), {
      root: path.join(process.env.LOCALAPPDATA, "OpenCode/voice-recovery/desktop-v2"),
    });
    process[storeKey] = desktopRecoveryBroker(store);
    const timer = require("node:timers").setInterval(() => {
      void process[storeKey].prune().catch(() => {});
    }, 10_000);
    timer.unref();
  }
  const recovery = process[storeKey];
  const provider = ctx.provide(VoiceDesktopRecovery, {
    operation: (input, caller) => recovery.operation(input, ctx.windows.get(caller.window), caller.signal),
  });
  const stop = ctx.windows.on("close", window => recovery.closeWindow(window));
  ctx.log.write("info", "opencode-voice local recovery IPC registered (desktop-v2)");
  return () => { stop(); provider.dispose(); };
}

module.exports.default = Plugin.define({ os: ["windows"], setup, main: voiceNativeMain });
