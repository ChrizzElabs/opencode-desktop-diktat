"use strict";
// One lazy broker per OpenCode server process, shared by its loaded Locations.
// The native worker additionally fences other server processes with a named mutex.
const { spawn } = require("node:child_process");
const { join } = require("node:path");
const KEY = Symbol.for("opencode.voice.output-ducking.v1");
const TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function createBroker({ spawnProcess = spawn, platform = process.platform, root = __dirname,
  systemRoot = process.env.SystemRoot || "C:\\Windows", timeout = setTimeout, clear = clearTimeout } = {}) {
  let child = null, starting = null, seq = 0;
  const pending = new Map(), closed = new Set();
  const fail = () => {
    for (const p of pending.values()) { clear(p.timer); p.reject(new Error("output_connection_lost")); }
    pending.clear();
  };
  function ensure() {
    if (starting) return starting;
    if (child) return Promise.resolve();
    if (platform !== "win32") return Promise.reject(new Error("output_platform_unsupported"));
    starting = new Promise((resolve, reject) => {
      let buffer = "", ready = false;
      const proc = spawnProcess(join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
        ["-NoProfile", "-NonInteractive", "-File", join(root, "voice-ducking-worker.ps1")],
        { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
      child = proc;
      const timer = timeout(() => { proc.stdin.end(); reject(new Error("output_start_timeout")); }, 15000);
      const dead = () => {
        clear(timer);
        if (child === proc) { child = null; starting = null; fail(); }
        reject(new Error("output_connection_lost"));
      };
      proc.once("error", dead); proc.once("exit", dead);
      proc.stdin.on("error", dead);
      proc.stderr.on("data", () => {}); // Never expose PowerShell paths or arbitrary errors.
      proc.stdout.setEncoding("utf8");
      proc.stdout.on("data", (data) => {
        buffer += data;
        if (buffer.length > 8192) { proc.stdin.end(); dead(); return; }
        let at;
        while ((at = buffer.indexOf("\n")) >= 0) {
          const parts = buffer.slice(0, at).trim().split("\t"); buffer = buffer.slice(at + 1);
          if (parts.length !== 3) continue;
          if (parts[0] === "0") {
            clear(timer);
            if (parts[1] === "ok" && parts[2] === "ready") { ready = true; resolve(); }
            else { proc.stdin.end(); reject(new Error("output_worker_unavailable")); }
          } else if (ready) {
            const p = pending.get(parts[0]);
            if (!p) continue;
            pending.delete(parts[0]); clear(p.timer);
            const code = /^[a-z_]{1,40}$/.test(parts[2]) ? parts[2] : "output_protocol_error";
            if (parts[1] === "ok") p.resolve({ code }); else p.reject(new Error(code));
          }
        }
      });
    });
    return starting;
  }
  async function request(op, token) {
    if (!TOKEN.test(token || "") || !["acquire", "beat", "release"].includes(op)) throw new Error("output_invalid_lease");
    if (op === "release") {
      if (closed.size >= 2048) throw new Error("output_lease_capacity");
      closed.add(token);
      if (!child && !starting) return { code: "no_active_worker" };
    } else if (op === "acquire" && closed.has(token)) throw new Error("lease_closed");
    if (op !== "acquire" && !child && !starting) throw new Error("output_connection_lost");
    await ensure();
    if (!child || child.stdin.destroyed) throw new Error("output_connection_lost");
    if (op === "acquire" && closed.has(token)) throw new Error("lease_closed");
    if (pending.size >= 64) throw new Error("output_request_capacity");
    const proc = child, id = String(++seq);
    return new Promise((resolve, reject) => {
      const timer = timeout(() => {
        pending.delete(id); proc.stdin.end(); reject(new Error("output_reply_timeout"));
      }, 3000);
      pending.set(id, { resolve, reject, timer });
      proc.stdin.write(`${id}\t${op}\t${token}\n`, (error) => { if (error) { proc.stdin.end(); fail(); } });
    });
  }
  return { request };
}
function getBroker() { return globalThis[KEY] || (globalThis[KEY] = createBroker()); }
module.exports = { createBroker, getBroker };
