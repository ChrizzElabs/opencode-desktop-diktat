import { Plugin } from "@opencode/plugin";
import { randomUUID, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Voice } from "./voice-contract.js";
import { transports, audioRequest } from "./voice-transport.cjs";
import outputDucking from "./voice-ducking.cjs";
import recovery from "./voice-recovery.cjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const catalog = JSON.parse(readFileSync(join(__dirname, "voice-catalog.json"), "utf8"));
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

const SETTINGS_KEY = "voice/settings_v4";
const MAX_AUDIO = 8 * 1024 * 1024;

// No account billing is inferred from provider names, stored keys or access checks.
const HOPPING_POLICY = "free-only-v2";
const LEGACY_HOPPING_POLICY = "free-only-v1";
const FREE_PROVIDER_IDS = catalog.providers.map(provider => provider.id);
const findService = id => catalog.providers.find(provider => provider.id === id);
const allowsHopping = policy => policy === HOPPING_POLICY || policy === LEGACY_HOPPING_POLICY;
function freeProviders(cfg) {
  return Array.isArray(cfg.freeProviders) ? [...new Set(cfg.freeProviders)].filter(id => FREE_PROVIDER_IDS.includes(id)) : [];
}
function hoppingEnabled(cfg) {
  return cfg.hopping === true && allowsHopping(cfg.hoppingPolicy);
}
function hoppingCandidates(cfg) {
  if (!findService(cfg.provider)) return [];
  if (!hoppingEnabled(cfg)) return [cfg.provider];
  const approved = freeProviders(cfg);
  const candidates = [...new Set([cfg.provider, ...FREE_PROVIDER_IDS.filter(id => approved.includes(id))])];
  return cfg.hoppingPolicy === LEGACY_HOPPING_POLICY ? candidates.filter(id => approved.includes(id)) : candidates;
}
function needsFreeKey(cfg, provider) {
  return hoppingEnabled(cfg) && (provider !== cfg.provider || cfg.hoppingPolicy === LEGACY_HOPPING_POLICY);
}
function hoppingInputError(input) {
  if (input.freeProviders !== undefined && !allowsHopping(input.hoppingPolicy))
    return { code: "hopping_setup_required", message: "Gratis-Kontenbestätigung benötigt die neue ausdrückliche Freigabe." };
  if (input.freeProviders !== undefined && (!Array.isArray(input.freeProviders) || input.freeProviders.length > 4 || input.freeProviders.some(id => !FREE_PROVIDER_IDS.includes(id))))
    return { code: "hopping_provider_invalid", message: "Nur ausdrücklich bestätigte Gratis-Konten können in die Ersatzliste aufgenommen werden. OpenAI ist ausgeschlossen." };
  if (input.hopping === true && !allowsHopping(input.hoppingPolicy))
    return { code: "hopping_setup_required", message: "Hopping bitte mit der neuen Gratis-Kontenliste ausdrücklich einrichten; alte Schalter werden nicht automatisch übernommen." };
  if (input.confirmFreeProvider !== undefined && !input.freeProviders?.includes(input.confirmFreeProvider))
    return { code: "hopping_provider_invalid", message: "Nur der angegebene Gratis-Dienst kann bestätigt werden." };
  return null;
}
function routingError(cfg) {
  if (!findService(cfg.provider)) return { code: "invalid_voice_selection", message: "Bitte in den Diktat-Einstellungen bewusst einen verfügbaren Sprachdienst wählen. Es wurde kein Ersatzdienst ausgewählt." };
  if (cfg.hopping === true && !hoppingEnabled(cfg))
    return { code: "hopping_setup_required", message: "Hopping ist noch nicht kostenfrei eingerichtet. Bitte Gratis-Konten ausdrücklich bestätigen oder Hopping ausschalten." };
  return null;
}
function applyHopping(cfg, input) {
  if (Array.isArray(input.freeProviders)) cfg.freeProviders = [...new Set(input.freeProviders)];
  if (typeof input.hopping !== "boolean") return;
  cfg.hopping = input.hopping;
  if (!input.hopping) delete cfg.hoppingPolicy;
  else cfg.hoppingPolicy = input.hoppingPolicy;
}
function canHopHTTP(status) {
  // A generic 5xx can be returned after an upstream accepted the upload.
  return [401, 402, 403, 404, 410, 429].includes(status);
}
function failedBeforeConnection(error) {
  // Resets, TLS errors, header/body timeouts and lost responses are ambiguous:
  // the provider may already have processed/billed the upload. Do not resend.
  return ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT"].includes(error?.cause?.code || error?.code);
}

// Static messages only: no raw provider body, credentials or account data returned.
async function describeProviderHTTP(response) {
  const body = await response.json().catch(() => null);
  const detail = `${body?.error?.code || body?.code || ""} ${body?.error?.type || body?.type || ""} ${body?.error?.message || body?.message || ""}`.toLowerCase();
  const status = response.status;
  if (/insufficient_quota|quota_exceeded|quota_exhausted|credits_exhausted|insufficient_credits|billing_hard_limit_reached|spend_limit_exceeded/.test(detail)) {
    return { code: "quota_exhausted", message: `Kontingent erschöpft (HTTP ${status}).` };
  }
  if (status === 429 && /audio_seconds_per_day|requests_per_day|tokens_per_day|daily.{0,30}(quota|limit)|tageslimit/.test(detail)) {
    return { code: "daily_quota_exhausted", message: "Tageskontingent für Audio erreicht (HTTP 429)." };
  }
  if (status === 401) return { code: "key_rejected", message: "Schlüssel ungültig oder abgelaufen (HTTP 401)." };
  if (status === 403) return { code: "access_denied", message: "Zugriff verweigert (HTTP 403). Die genaue Ursache ist nicht bestätigt; möglich sind Zugriffsrechte oder eine Netzwerk-/VPN-IP-Sperre." };
  if (status === 402) return { code: "payment_required", message: "Guthaben erforderlich (HTTP 402)." };
  if (status === 429) {
    const retry = response.headers?.get("retry-after");
    return { code: "rate_or_quota_limit", message: `Limit erreicht (HTTP 429)${/^\d+$/.test(retry || "") ? ` · erneut in ${retry} s` : ""}.` };
  }
  if (status >= 500) return { code: "provider_failure", message: `Serverfehler beim Anbieter (HTTP ${status}).` };
  return { code: `http_${status}`, message: `Anfrage abgelehnt (HTTP ${status}).` };
}

async function probeProviderAccess(provider, model, key, signal) {
  const base = { provider, model, checkedAt: new Date().toISOString(), audioVerified: false, freeQuotaKnown: false };
  if (!key) return { ...base, state: "failed", code: "key_missing", message: "Kein API-Schlüssel für diesen Dienst gefunden." };

  let url, headers = {};
  if (provider === "groq") {
    url = "https://api.groq.com/openai/v1/models";
    headers = { Authorization: `Bearer ${key}` };
  } else if (provider === "mistral") {
    url = "https://api.mistral.ai/v1/models";
    headers = { Authorization: `Bearer ${key}` };
  } else if (provider === "deepgram") {
    url = "https://api.deepgram.com/v1/projects";
    headers = { Authorization: `Token ${key}` };
  } else if (provider === "elevenlabs") {
    url = "https://api.elevenlabs.io/v1/user";
    headers = { "xi-api-key": key };
  } else {
    return { ...base, state: "unsupported", code: "check_unsupported", message: "Für diesen Anbieter ist noch keine Prüfung verfügbar." };
  }

  try {
    const timeout = AbortSignal.timeout(3500);
    const response = await fetch(url, { method: "GET", headers, redirect: "error", signal: signal ? AbortSignal.any([timeout, signal]) : timeout });
    if (!response.ok) return { ...base, state: "failed", httpStatus: response.status, ...await describeProviderHTTP(response) };
    let modelAvailable;
    if (provider === "groq" || provider === "mistral") {
      const payload = await response.json().catch(() => null);
      const models = Array.isArray(payload) ? payload : payload?.data;
      if (Array.isArray(models)) {
        modelAvailable = models.some(entry => entry?.id === model || (Array.isArray(entry?.aliases) && entry.aliases.includes(model)));
        if (!modelAvailable) return { ...base, state: "failed", code: "model_unavailable", httpStatus: response.status, message: `Sprachmodell ${model} für diesen Schlüssel nicht verfügbar.` };
      }
    }
    return { ...base, state: "access_ok", code: "access_ok", httpStatus: response.status, modelAvailable,
       message: "Der Zugangstest sendet kein Audio." };
  } catch (error) {
    return { ...base, state: "failed", code: error.name === "TimeoutError" ? "timeout" : "network_error", message: error.name === "TimeoutError" ? "Anbieter antwortet nicht rechtzeitig." : "Netzwerk-, DNS- oder TLS-Verbindung zur Anbieter-API fehlgeschlagen." };
  }
}

export default Plugin.define({
  id: "opencode-voice",
  async setup(ctx) {
    const jobs = new Map();
    // Numeric, bounded, volatile diagnostics only. Never retain audio/text/keys/targets.
    const latencyReports = new Map();
    const startReports = new Map();
    const startClientFields = ["nativeBeginMs", "beginOnlyRpcMs", "recoveryCreateMs", "beginRpcMs", "beginSnapshotMs", "postBeginMs", "beginMs", "duckAcquireMs", "mediaOpenMs", "recorderStartMs",
      "startToRecordingMs", "duckHandlerMs", "startWaitMs", "stageWaitMs", "startStage", "startCancelled", "startFailed"];
    const elapsedStart = (from) => Math.max(0, Math.round(performance.now() - from));
    function safeTiming(value, allowed) {
      const result = {};
      if (!value || typeof value !== "object") return result;
      for (const name of allowed) {
        const n = value[name];
        if (typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 120000)
          result[name] = Math.round(n);
      }
      return result;
    }
    function rememberLatency(ticket, data) {
      if (!latencyReports.has(ticket) && latencyReports.size >= 8)
        latencyReports.delete(latencyReports.keys().next().value);
      latencyReports.set(ticket, data);
    }
    const connectionChecks = new Map();
    const audioFailures = new Map();
    const keyHash = (key) => createHash("sha256").update(key || "").digest("hex");

    // Register provider integrations with OpenCode so users can use native key management
    try {
      await ctx.integration.transform((editor) => {
        for (const p of catalog.providers) {
          if (!editor.get(p.id)) {
            editor.update(p.id, (it) => {
              it.name = p.name;
            });
            editor.method.update({
              integrationID: p.id,
              method: { type: "key", label: `${p.name} API-Schlüssel` },
            });
          }
        }
      });
    } catch (e) {
      // Non-fatal if integrations are already registered
    }

    async function loadConfig() {
      const stored = await ctx.storage.get(SETTINGS_KEY);
      if (stored && typeof stored === "object") {
        const cfg = structuredClone(stored);
        if (findService(cfg.provider) && !cfg.model) cfg.model = findService(cfg.provider).models[0].id;
        return cfg;
      }
      return {
        provider: null,
        model: null,
        endpoint: "",
        hopping: true,
        hoppingPolicy: HOPPING_POLICY,
        shortcut: "ctrl+shift+d",
        autoSend: false,
        pushToTalk: false,
        lockKey: "",
        cancelKey: "intlbackslash",
        keys: {},
      };
    }

    async function saveConfig(cfg) {
      await ctx.storage.set(SETTINGS_KEY, cfg);
    }

    async function resolveKey(providerId, cfg, timing) {
      // An explicitly saved plugin key overrides an inherited key.
      if (cfg.keys?.[providerId]) return cfg.keys[providerId];
      try {
        const activeAt = performance.now();
        let active;
        try { active = await ctx.integration.connection.active(providerId); }
        finally { if (timing) timing.beginActiveMs = elapsedStart(activeAt); }
        if (active) {
          const resolveAt = performance.now();
          let cred;
          try { cred = await ctx.integration.connection.resolve(active); }
          finally { if (timing) timing.beginResolveMs = elapsedStart(resolveAt); }
          if (cred?.type === "key" && cred.key) {
            return cred.key;
          }
        }
      } catch {}

      const envKeyMap = {
        groq: "GROQ_API_KEY",
        mistral: "MISTRAL_API_KEY",
        deepgram: "DEEPGRAM_API_KEY",
        elevenlabs: "ELEVENLABS_API_KEY",
      };
      const envName = envKeyMap[providerId];
      if (envName && process.env[envName]) {
        return process.env[envName];
      }

      return null;
    }

    // Display-only credential reads are bounded and share any still-pending lookup.
    const displayKeyReads = new Map();
    async function displayKey(id, cfg) {
      const identity = id + ":" + keyHash(cfg.keys?.[id] || "");
      let pending = displayKeyReads.get(identity);
      if (!pending) {
        pending = Promise.resolve().then(() => resolveKey(id, cfg));
        displayKeyReads.set(identity, pending);
        pending.then(() => { if (displayKeyReads.get(identity) === pending) displayKeyReads.delete(identity); },
          () => { if (displayKeyReads.get(identity) === pending) displayKeyReads.delete(identity); });
      }
      let timer;
      try {
        return await Promise.race([pending.then(key => ({ known: true, key })),
          new Promise(resolve => { timer = setTimeout(() => resolve({ known: false, key: "" }), 1000); })]);
      } finally { clearTimeout(timer); }
    }
    async function bindFreeProviderKeys(cfg, input) {
      if (!Array.isArray(input.freeProviders)) return null;
      const bindings = Object.fromEntries(input.freeProviders.filter(id => cfg.freeProviderKeyHashes?.[id])
        .map(id => [id, cfg.freeProviderKeyHashes[id]]));
      const confirm = input.hoppingPolicy === LEGACY_HOPPING_POLICY
        ? input.freeProviders.filter(id => !bindings[id]) : [input.confirmFreeProvider].filter(Boolean);
      for (const id of confirm) {
        const result = await displayKey(id, cfg);
        if (!result.known || !result.key) return { code: "key_missing", message: "Dieser Gratis-Dienst hat keinen bestätigten API-Schlüssel." };
        bindings[id] = keyHash(result.key);
      }
      cfg.freeProviders = [...new Set(input.freeProviders)];
      cfg.freeProviderKeyHashes = bindings;
      return null;
    }
    function revokeFreeProvider(cfg, id) {
      cfg.freeProviders = freeProviders(cfg).filter(p => p !== id);
      if (cfg.freeProviderKeyHashes) delete cfg.freeProviderKeyHashes[id];
    }
    const recoveryReads = new Map();
    const handlers = {
      recovery: async (input) => {
        try {
          const store=recovery.defaultStore();let data;
          switch(input.operation){
            case "list":data={takes:await store.list()};break;
            case "create":data=await store.create(input.mime);break;
            case "append":data=await store.append(input.take,input.seq,input.data);break;
            case "seal":data=await store.seal(input.take,input.complete,input.reason);break;
            case "recover":data=await store.recover(input.take);break;
            case "processing":data=await store.processing(input.take);break;
            case "interrupt":data=await store.interrupt(input.take,input.attemptId);break;
            case "complete":data=await store.complete(input.take,input.attemptId);break;
            case "cleanup":data=await store.cleanup(input.take);break;
            case "export":if(input.confirm!==true)throw 0;data=await store.export(input.take,input.confirmPartial);break;
            case "discard":data=await store.discard(input.take,input.confirm);break;
            case "prepare":{
              if(input.confirm!==true)throw 0;
              for(const [key,entry] of recoveryReads)if(entry.until<Date.now())recoveryReads.delete(key);
              if(recoveryReads.size>=16)throw 0;
              const verified=await store.load(input.take,input.confirmPartial),m=await store.read(input.take),readToken=randomUUID();
               if(m.version!==verified.version)throw 0;
              recoveryReads.set(readToken,{take:m.id,until:Date.now()+120000,version:m.version});
              data={id:m.id,mime:m.mime,chunks:m.chunks.length,bytes:m.bytes,complete:m.complete,format:verified.format,readToken};break;
            }
            case "remoteSource":data=await store.remoteSource(input.take,input.attemptId);break;
            case "readChunk":{
              const grant=recoveryReads.get(input.readToken);
              if(!grant||grant.take!==input.take||grant.until<Date.now())throw 0;
              const m=await store.read(input.take);if(!Number.isInteger(input.seq)||input.seq<0||m.version!==grant.version||!m.chunks[input.seq])throw 0;
              data={data:(await store.decrypt(m.id,input.seq,m.chunks[input.seq])).toString("base64")};break;
            }
            default:throw 0;
          }
          return {ok:true,data};
        }catch(err){
          const raw=err&&err.message;
          const code=(typeof raw==="string"&&/^recovery_[a-z_]{1,60}$/.test(raw))?raw:"recovery_failed";
          const messages={
            recovery_storage_quota:"Sicherungspuffer voll oder vollständig reserviert. Vorhandene Aufnahmen bleiben erhalten; Anbieterwechsel schafft keinen Speicherplatz.",
            recovery_storage_space:"Zu wenig freier Speicher für eine sicher gespeicherte Aufnahme. Vorhandene Aufnahmen bleiben erhalten.",
            recovery_storage_unconfirmed:"Belegung des Sicherungspuffers nicht sicher bestimmbar. Vorhandene Aufnahmen bleiben erhalten; keine neue Aufnahme gestartet.",
            recovery_writer_busy:"Diese Sicherung gehört noch zu einem aktiven oder nicht sicher bestimmbaren Aufnahmeprozess. Vorhandene Daten bleiben erhalten.",
            recovery_owner_timeout:"Der Sicherungspuffer antwortet nicht rechtzeitig. Keine neue Aufnahme gestartet; vorhandene Daten bleiben erhalten.",
            recovery_owner_lost:"Die exklusive Sicherungsverbindung wurde verloren. Vorhandene Daten bleiben erhalten.",
          };
          return {ok:false,error:{code,message:messages[code]||"Aufnahmesicherung nicht bestätigt. Vorhandene Daten bleiben erhalten; Speicher, Format, Zugriff oder aktive Aufnahme prüfen."}};
        }
      },

      outputDucking: async (input) => {
        const handlerAt = performance.now();
        try {
          const data = await outputDucking.getBroker().request(input.operation, input.lease);
          return { ok: true, data: { ...data, timing: { duckHandlerMs: elapsedStart(handlerAt) } } };
        } catch {
          return { ok: false, error: { code: "output_ducking_failed",
            message: "Systemton-Steuerung nicht bestätigt. Aufnahme gestoppt; Wiederherstellung ggf. am Ausgabegerät prüfen." } };
        }
      },
      // Start selection is current but deliberately credential-/network-free.
      // Full status remains available for the settings menu, never as preflight.
      selection: async () => {
        const cfg = await loadConfig();
        return { ok: true, data: {
          provider: cfg.provider,
          model: cfg.model,
          hopping: hoppingEnabled(cfg),
          hoppingPolicy: allowsHopping(cfg.hoppingPolicy) ? cfg.hoppingPolicy : null,
          freeProviders: freeProviders(cfg),
          shortcut: cfg.shortcut || "ctrl+shift+d",
          autoSend: !!cfg.autoSend,
          pushToTalk: !!cfg.pushToTalk,
          lockKey: cfg.lockKey ?? "",
          cancelKey: cfg.cancelKey ?? "intlbackslash",
        } };
      },

      status: async () => {
        const cfg = await loadConfig();
        const services = await Promise.all(catalog.providers.map(async p => {
          const display = await displayKey(p.id, cfg);
          const key = display.key;
          const keyPresent = display.known && !!key;
          const selectedModel =
            cfg.provider === p.id && cfg.model ? cfg.model : p.models[0]?.id;

          return {
            id: p.id,
            name: p.name,
            setupURL: p.setupURL,
            docsURL: p.docsURL,
            models: p.models,
            keyPresent,
            keyStoredHere: !!cfg.keys?.[p.id],
            keyState: display.known ? (keyPresent ? "present" : "missing") : "unknown",
            hoppingApproved: !!key && freeProviders(cfg).includes(p.id) && cfg.freeProviderKeyHashes?.[p.id] === keyHash(key),
            currentModel: selectedModel,
            connection: (() => {
              const check = connectionChecks.get(p.id);
              return check?.keyHash === keyHash(key) && check.data.model === selectedModel ? check.data : null;
            })(),
          };
        }));

        const configured = !routingError(cfg) && hoppingCandidates(cfg).some(id => services.some(service => service.id === id && service.keyPresent && (!needsFreeKey(cfg, id) || service.hoppingApproved)));

        return {
          ok: true,
          data: {
            configured,
            provider: cfg.provider,
            model: cfg.model,
            hopping: hoppingEnabled(cfg),
            hoppingPolicy: allowsHopping(cfg.hoppingPolicy) ? cfg.hoppingPolicy : null,
            freeProviders: freeProviders(cfg),
            routingError: routingError(cfg),
            order: hoppingCandidates(cfg),
            shortcut: cfg.shortcut || "ctrl+shift+d",
            autoSend: !!cfg.autoSend,
            pushToTalk: !!cfg.pushToTalk,
            lockKey: cfg.lockKey ?? "",
            cancelKey: cfg.cancelKey ?? "intlbackslash",
            services,
            freeFallbackAvailable: services.some(service => service.id !== cfg.provider && service.hoppingApproved),
            startPreparation: "single-begin-v1",
            startupDiagnostics: "begin-handler-v1",
            broker: (globalThis.__voiceRecoveryDiag ? { token: globalThis.__voiceRecoveryDiag.token, loads: globalThis.__voiceRecoveryDiag.loads, creates: globalThis.__voiceRecoveryDiag.creates, hits: globalThis.__voiceRecoveryDiag.hits } : null),
            starts: Array.from(startReports.values()).map((r) => ({ ...r })),
            latency: Array.from(latencyReports.values()).map((r) => ({ ...r })),
          },
        };
      },

      check: async (input, callCtx) => {
        const cfg = await loadConfig();
        const provider = input.provider || cfg.provider;
        const service = catalog.providers.find((p) => p.id === provider);
        if (!service) return { ok: false, error: { code: "unknown_provider", message: "Unbekannter Diktierdienst." } };
        const requested = input.model || (provider === cfg.provider ? cfg.model : null);
        const model = requested || service.models[0].id;
        if (!service.models.some(entry => entry.id === model)) return { ok: false, error: { code: "invalid_voice_model", message: "Dieses Sprachmodell ist nicht mehr verfügbar." } };
        const { known, key } = await displayKey(provider, cfg);
        if (!known) return { ok: false, error: { code: "credentials_unavailable", message: "Schlüsselabfrage antwortet nicht rechtzeitig." } };
        if (callCtx?.signal?.aborted) return { ok: false, error: { code: "cancelled", message: "Verbindungsprüfung abgebrochen." } };
        const result = await probeProviderAccess(provider, model, key, callCtx?.signal);
        const prior = audioFailures.get(provider);
        if (prior?.keyHash === keyHash(key) && prior.model === model) {
          result.lastAudioFailure = prior.data;
        } else {
          const previous = connectionChecks.get(provider);
          if (previous?.keyHash === keyHash(key) && previous.data.model === model && previous.data.audioVerified === true) {
            result.audioVerified = true;
          }
        }
        if (!callCtx?.signal?.aborted) connectionChecks.set(provider, { keyHash: keyHash(key), data: result });
        return { ok: true, data: result };
      },

      configure: async (input) => {
        const cfg = await loadConfig();
        const invalidHopping = hoppingInputError(input);
        if (invalidHopping) return { ok: false, error: invalidHopping };
        if (input.provider || input.model) {
          const service = findService(input.provider || cfg.provider);
          const model = input.model || (service?.id === cfg.provider && cfg.model) || service?.models[0].id;
          if (!service?.models.some(entry => entry.id === model)) return { ok: false, error: { code: "invalid_voice_selection", message: "Bitte einen verfügbaren Sprachdienst mit gültigem Modell wählen." } };
          cfg.provider = service.id;
          cfg.model = model;
          cfg.endpoint = "";
        }
        const bindings = {
          shortcut: typeof input.shortcut === "string" ? input.shortcut : cfg.shortcut || "ctrl+shift+d",
          lockKey: typeof input.lockKey === "string" ? input.lockKey : cfg.lockKey ?? "",
          cancelKey: typeof input.cancelKey === "string" ? input.cancelKey : cfg.cancelKey ?? "intlbackslash",
          pushToTalk: typeof input.pushToTalk === "boolean" ? input.pushToTalk : !!cfg.pushToTalk,
        };
        const bindingError = voiceBindingIssue(bindings);
        if (bindingError) return { ok: false, error: { code: "invalid_voice_binding", message: bindingError } };
        const bindingFailure = await bindFreeProviderKeys(cfg, input);
        if (bindingFailure) return { ok: false, error: bindingFailure };
        applyHopping(cfg, input);
        if (typeof input.shortcut === "string") cfg.shortcut = input.shortcut;
        if (typeof input.autoSend === "boolean") cfg.autoSend = input.autoSend;
        if (typeof input.pushToTalk === "boolean") cfg.pushToTalk = input.pushToTalk;
        if (typeof input.lockKey === "string") cfg.lockKey = input.lockKey.trim().toLowerCase();
        if (typeof input.cancelKey === "string") cfg.cancelKey = input.cancelKey.trim().toLowerCase();

        await saveConfig(cfg);
        // Persistence acknowledged; readiness is a separate bounded status read.
        const configured = null;

        return {
          ok: true,
          data: {
            configured,
            provider: cfg.provider,
            model: cfg.model,
          },
        };
      },

      saveKey: async (input) => {
        const { provider, key } = input;
        if (!findService(provider) || !key?.trim()) {
          return { ok: false, error: { code: "invalid_input", message: "Anbieter und Schlüssel erforderlich." } };
        }

        const trimmedKey = key.trim();

        const cfg = await loadConfig();
        cfg.keys = cfg.keys || {};
        cfg.keys[provider] = trimmedKey;
        revokeFreeProvider(cfg, provider);
        if (cfg.provider !== provider) {
          cfg.model = catalog.providers.find((p) => p.id === provider)?.models[0]?.id;
          cfg.endpoint = "";
        }
        cfg.provider = provider; // Auto-activate this provider
        connectionChecks.delete(provider);
        audioFailures.delete(provider);
        await saveConfig(cfg);

        return {
          ok: true,
          data: {
            saved: true,
            provider,
          },
        };
      },

      deleteKey: async (input) => {
        const { provider } = input;
        if (!findService(provider)) {
          return { ok: false, error: { code: "invalid_input", message: "Anbieter erforderlich." } };
        }
        const cfg = await loadConfig();
        cfg.keys = cfg.keys || {};
        delete cfg.keys[provider];
        revokeFreeProvider(cfg, provider);
        connectionChecks.delete(provider);
        audioFailures.delete(provider);
        await saveConfig(cfg);
        return {
          ok: true,
          data: {
            deleted: true,
            provider,
          },
        };
      },

      routing: async (input) => {
        const cfg = await loadConfig();
        const invalidHopping = hoppingInputError(input);
        if (invalidHopping) return { ok: false, error: invalidHopping };
        if (input.primary && !findService(input.primary)) return { ok: false, error: { code: "invalid_voice_selection", message: "Dieser Sprachdienst ist nicht verfügbar." } };
        if (input.primary && cfg.provider !== input.primary) {
          cfg.model = findService(input.primary).models[0].id;
          cfg.endpoint = "";
        }
        if (input.primary) cfg.provider = input.primary;
        const bindingFailure = await bindFreeProviderKeys(cfg, input);
        if (bindingFailure) return { ok: false, error: bindingFailure };
        applyHopping(cfg, input);

        await saveConfig(cfg);
        return {
          ok: true,
          data: {
            hopping: hoppingEnabled(cfg),
            primary: cfg.provider,
          },
        };
      },

      begin: async (input) => {
        const handlerAt = performance.now();
        const ticket = randomUUID();
        const report = { checkedAt: new Date().toISOString(), stage: "begin_pending" };
        if (startReports.size >= 8) startReports.delete(startReports.keys().next().value);
        startReports.set(ticket, report);
        try {
        const configAt = performance.now();
        let cfg;
        try { cfg = await loadConfig(); }
        finally { report.beginConfigMs = elapsedStart(configAt); }
        const service = catalog.providers.find((p) => p.id === cfg.provider);
        if (!service || !service.models.some((m) => m.id === cfg.model)) {
          return { ok: false, error: { code: "invalid_voice_selection",
            message: "Bitte in den Diktat-Einstellungen einen passenden Anbieter mit Sprachmodell auswählen." } };
        }
        const blocked = routingError(cfg);
        if (blocked) return { ok: false, error: blocked };
        let readyProvider = null, credentialsUnknown = false;
        for (const id of hoppingCandidates(cfg)) {
          const resolved = await displayKey(id, cfg);
          if (!resolved.known) { credentialsUnknown = true; continue; }
          const key = resolved.key;
          if (key && (!needsFreeKey(cfg, id) || cfg.freeProviderKeyHashes?.[id] === keyHash(key))) { readyProvider = id; break; }
        }
        if (!readyProvider) {
          return {
            ok: false,
            error: {
              code: credentialsUnknown ? "credentials_unavailable" : "key_missing",
              message: credentialsUnknown ? "Schlüsselabfrage antwortet nicht rechtzeitig. Keine Aufnahme gestartet; vorhandene Schlüssel nicht als fehlend bewertet." : "Kein passender Schlüssel für einen zugelassenen Sprachdienst bestätigt. Hauptdienst oder bestätigten Ersatz in den Einstellungen prüfen.",
            },
          };
        }

        jobs.set(ticket, {
          provider: cfg.provider,
          model: cfg.model,
          controller: new AbortController(),
        });

        report.stage = "begin_ready";
        return {
          ok: true,
          data: {
            ticket,
            startTiming: report,
            provider: cfg.provider,
            settings: { configured: true, provider: cfg.provider, model: cfg.model,
              hopping: hoppingEnabled(cfg), shortcut: cfg.shortcut || "ctrl+shift+d",
              autoSend: !!cfg.autoSend, pushToTalk: !!cfg.pushToTalk,
              lockKey: cfg.lockKey ?? "",
              cancelKey: cfg.cancelKey ?? "intlbackslash" },
            maxSeconds: 600,
            maxBytes: MAX_AUDIO,
          },
        };
        } finally {
          report.beginHandlerMs = elapsedStart(handlerAt);
          if (report.stage === "begin_pending") report.stage = "begin_failed";
        }
      },

      cancel: async ({ ticket, timing }) => {
        const start = startReports.get(ticket);
        if (start && timing) {
          Object.assign(start, safeTiming(timing, startClientFields));
          if (start.startFailed === 1) start.stage = "start_failed";
          else if (start.startCancelled === 1) start.stage = "start_cancelled";
        }
        const report = latencyReports.get(ticket);
        if (report && timing) {
          Object.assign(report, safeTiming(timing,
            ["stopEventMs", "restoreMs", "encodeMs", "beforeRpcMs", "rpcMs", "insertMs", "totalClientMs"]));
        }
        const job = jobs.get(ticket);
        if (job) {
          job.controller.abort();
          jobs.delete(ticket);
        }
        return { ok: true, data: { cancelled: true } };
      },

      transcribe: async (input, callCtx) => {
        const job = jobs.get(input.ticket);
        if (!job || job.submitted) return { ok: false, error: {
          code: "voice_ticket_unavailable", message: "Diese Erkennung ist nicht mehr offen. Gesicherte Aufnahme bei Bedarf mit ↻ erneut erkennen.",
        } };
        job.submitted = true;
        const started = performance.now();
        const start = startReports.get(input.ticket);
        if (start) {
          Object.assign(start, safeTiming(input.clientTiming, startClientFields));
          start.stage = "recording_finished";
        }
        const timing = {
          checkedAt: new Date().toISOString(),
          ...safeTiming(input.clientTiming, ["stopEventMs", "restoreMs", "encodeMs", "beforeRpcMs",
            "nativeBeginMs", "beginOnlyRpcMs", "recoveryCreateMs", "beginRpcMs", "beginSnapshotMs", "postBeginMs", "beginMs", "duckAcquireMs", "mediaOpenMs", "recorderStartMs", "startToRecordingMs", "duckHandlerMs"]),
          ...safeTiming(start, ["beginHandlerMs", "beginConfigMs", "beginActiveMs", "beginResolveMs"]),
        };
        const elapsed = (from) => Math.max(0, Math.round(performance.now() - from));
        const run = async () => {
        const signals = [job.controller.signal, callCtx?.signal].filter(Boolean);
        const cancelled = () => signals.some(signal => signal.aborted);
        const cancelledResult = () => ({ ok: false, error: { code: "cancelled", message: "Spracherkennung abgebrochen. Kein weiterer Dienst wird versucht." } });
        if (cancelled()) return cancelledResult();

        if (!input.audio) {
          return {
            ok: false,
            error: { code: "audio_empty", message: "Keine Audiodaten übertragen." },
          };
        }

        const configStarted = performance.now();
        const cfg = await loadConfig();
        timing.configMs = elapsed(configStarted);
        const blocked = routingError(cfg);
        if (blocked) return { ok: false, error: blocked };
        if (cfg.provider !== job.provider || cfg.model !== job.model)
          return { ok: false, error: { code: "voice_selection_changed", message: "Sprachdienst oder Modell wurde während der Aufnahme geändert. Audio wurde nicht gesendet." } };
        const audioBytes = Buffer.from(input.audio, "base64");

        if (!audioBytes.length || audioBytes.length > MAX_AUDIO) {
          return {
            ok: false,
            error: { code: "invalid_audio_size", message: "Aufnahme ist leer oder für den Sprachdienst zu groß." },
          };
        }

        const candidates = hoppingCandidates(cfg);
        const attempted = [];
        let lastError = null;

        for (const providerId of candidates) {
          if (cancelled()) return cancelledResult();
          const keyStarted = performance.now();
          const resolved = await displayKey(providerId, cfg);
          const key = resolved.key;
          if (!resolved.known) { lastError = { code: "credentials_unavailable", message: "Schlüsselabfrage nicht rechtzeitig bestätigt; kein Upload an diesen Dienst." }; continue; }
          timing.keyMs = elapsed(keyStarted);
          if (cancelled()) return cancelledResult();
          if (!key) continue;
          if (needsFreeKey(cfg, providerId) && cfg.freeProviderKeyHashes?.[providerId] !== keyHash(key)) {
            lastError ||= { code: "hopping_account_changed", message: "Gratis-Kontobestätigung passt nicht zum aktuellen Schlüssel. Konto erneut prüfen und ausdrücklich bestätigen." };
            continue;
          }

          const model = cfg.provider === providerId ? cfg.model : transports[providerId].defaultModel;
          if (providerId !== cfg.provider) {
            const access = await probeProviderAccess(providerId, model, key, AbortSignal.any(signals));
            if (cancelled()) return cancelledResult();
            connectionChecks.set(providerId, { keyHash: keyHash(key), data: access });
            if (access.state !== "access_ok") {
              lastError = { code: access.code, message: providerId + ": " + access.message };
              continue;
            }
          }
          let phase = "prepare";
          try {
            const prepareStarted = performance.now();
             const req = audioRequest(providerId, model, audioBytes, input.mime || "audio/webm", key);
            timing.prepareMs = elapsed(prepareStarted);
            if (cancelled()) return cancelledResult();
            const timeoutSignal = AbortSignal.timeout(45000);
            const combinedSignal = AbortSignal.any([timeoutSignal, ...signals]);
            attempted.push(providerId);
            phase = "fetch";
            const requestStarted = performance.now();
            const response = await fetch(req.endpoint, { ...req.options, signal: combinedSignal });
            if (cancelled()) return cancelledResult();
            phase = "response";
            timing.providerHeadersMs = elapsed(requestStarted);
            timing.httpStatus = response.status;
            if (!response.ok) {
              const failure = await describeProviderHTTP(response);
              if (cancelled()) return cancelledResult();
              const errMsg = providerId + ": " + failure.message;
              const data = { state: "failed", code: failure.code, httpStatus: response.status, checkedAt: new Date().toISOString(), message: errMsg };
              audioFailures.set(providerId, { keyHash: keyHash(key), model, data });
              lastError = { code: failure.code, message: errMsg };
              if (hoppingEnabled(cfg) && canHopHTTP(response.status)) continue;
              return { ok: false, error: lastError };
            }

            const bodyStarted = performance.now();
            const json = await response.json();
            if (cancelled()) return cancelledResult();
            timing.providerBodyMs = elapsed(bodyStarted);
            const text = req.parseResponse(json);
            // Successful-but-empty or malformed responses must never trigger another
            // billable upload. Let existing explicit recovery handle the outcome.
            if (typeof text !== "string" || !text.trim()) {
              return { ok: false, error: { code: "no_text_recognized", message: "Aufnahme verarbeitet, aber " + providerId + " hat keinen Text erkannt." } };
            }
            audioFailures.delete(providerId);
            connectionChecks.set(providerId, { keyHash: keyHash(key), data: {
              provider: providerId, model, audioVerified: true, freeQuotaKnown: false,
            } });
            return { ok: true, data: { text: text.trim(), provider: providerId,
              hopping: providerId !== cfg.provider, attemptedProviders: attempted } };
          } catch (err) {
            if (cancelled() || err?.name === "AbortError") return cancelledResult();
            if (hoppingEnabled(cfg) && phase === "fetch" && failedBeforeConnection(err)) {
              lastError = { code: "connection_unavailable", message: providerId + ": Verbindung zum Dienst nicht herstellbar." };
              continue;
            }
            return { ok: false, error: { code: "network_error", message: "Übertragung an " + providerId + " nicht bestätigt. Kein automatischer Neuversand, um doppelte Verarbeitung zu vermeiden. Vorhandene Sicherungen bleiben erhalten." } };
          }
        }
        if (cancelled()) return cancelledResult();
        if (lastError) return { ok: false, error: lastError };
        return { ok: false, error: { code: "all_providers_failed",
           message: "Kein konfigurierter Sprachdienst verfügbar." } };
        };
        try {
          const result = await run();
          timing.ok = !!result?.ok;
          return result;
        } finally {
          jobs.delete(input.ticket);
          timing.totalServerMs = elapsed(started);
          rememberLatency(input.ticket, timing);
        }
      },
    };

    let settingsWrites = Promise.resolve();
    for (const method of ["configure", "saveKey", "deleteKey", "routing"]) {
      const handle = handlers[method];
      handlers[method] = input => {
        const next = settingsWrites.then(() => handle(input));
        settingsWrites = next.catch(() => {});
        return next;
      };
    }

    // Register RPC contract
    await ctx.rpc.register(Voice, handlers);
  },
});
