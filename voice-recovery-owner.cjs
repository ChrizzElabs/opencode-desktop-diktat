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
