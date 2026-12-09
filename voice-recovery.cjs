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
