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
