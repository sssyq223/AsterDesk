"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const os=require("node:os");
const {spawnSync}=require("node:child_process");
const {prepareStateDirectory}=require("../state-directory");
const ps=process.platform==="win32"?path.join(process.env.SystemRoot,"System32","WindowsPowerShell","v1.0","powershell.exe"):null;
function powershell(script,dir){const result=spawnSync(ps,["-NoProfile","-NonInteractive","-EncodedCommand",Buffer.from(script,"utf16le").toString("base64")],{env:{...process.env,SLIPWING_ACL_TEST_DIR:dir},encoding:"utf8",windowsHide:true,timeout:15000});assert.equal(result.status,0,result.stderr);return result.stdout.trim();}
function temp(t){const dir=fs.mkdtempSync(path.join(process.env.PI_SCRATCH_DIR||os.tmpdir(),"native-acl-"));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;}
test("creates a private state directory and preserves existing data",async t=>{const root=temp(t);const dir=path.join(root,"native-state");await prepareStateDirectory(dir);const data=path.join(dir,"state.json");fs.writeFileSync(data,"retain");await prepareStateDirectory(dir);assert.equal(fs.readFileSync(data,"utf8"),"retain");});
test("repairs broad inherited and explicit ACLs on preexisting state",{skip:process.platform!=="win32"},async t=>{
 const root=temp(t);const dir=path.join(root,"native-state");fs.mkdirSync(path.join(dir,"snapshots"),{recursive:true});const file=path.join(dir,"snapshots","old.json");fs.writeFileSync(file,"keep existing snapshot");
 powershell(`$ErrorActionPreference='Stop';$sid=[System.Security.Principal.SecurityIdentifier]::new('S-1-1-0');foreach($p in @($env:SLIPWING_ACL_TEST_DIR,(Join-Path $env:SLIPWING_ACL_TEST_DIR 'snapshots\\old.json'))){$acl=Get-Acl -LiteralPath $p;$rule=[System.Security.AccessControl.FileSystemAccessRule]::new($sid,'Read','Allow');$acl.AddAccessRule($rule);Set-Acl -LiteralPath $p -AclObject $acl}`,dir);
 const inspect=`$ErrorActionPreference='Stop';$me=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value;$allowed=@($me,'S-1-5-18','S-1-5-32-544');$paths=@(Get-Item -LiteralPath $env:SLIPWING_ACL_TEST_DIR)+@(Get-ChildItem -LiteralPath $env:SLIPWING_ACL_TEST_DIR -Recurse -Force);$bad=@();foreach($p in $paths){$acl=Get-Acl -LiteralPath $p.FullName;foreach($a in $acl.Access){$sid=$a.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value;if($sid -notin $allowed){$bad+=$sid}}};ConvertTo-Json -Compress -InputObject @($bad)`;
 assert.match(powershell(inspect,dir),/S-1-1-0/);
 await prepareStateDirectory(dir);
 assert.equal(powershell(inspect,dir),"[]");assert.equal(fs.readFileSync(file,"utf8"),"keep existing snapshot");
 await prepareStateDirectory(dir);assert.equal(powershell(inspect,dir),"[]");
});
test("rejects a junction without touching its target",{skip:process.platform!=="win32"},async t=>{const root=temp(t);const outside=path.join(root,"outside");const dir=path.join(root,"native-state");fs.mkdirSync(outside);fs.mkdirSync(dir);const data=path.join(outside,"keep.txt");fs.writeFileSync(data,"outside");const before=powershell('(Get-Acl -LiteralPath $env:SLIPWING_ACL_TEST_DIR).Sddl',outside);fs.symlinkSync(outside,path.join(dir,"link"),"junction");await assert.rejects(()=>prepareStateDirectory(dir),e=>e.code==="STATE_PERMISSIONS");assert.equal(powershell('(Get-Acl -LiteralPath $env:SLIPWING_ACL_TEST_DIR).Sddl',outside),before);assert.equal(fs.readFileSync(data,"utf8"),"outside");fs.unlinkSync(path.join(dir,"link"));});
test("rejects filesystem roots and linked state directory",async t=>{await assert.rejects(()=>prepareStateDirectory(path.parse(process.cwd()).root),/root/i);const root=temp(t);const outside=path.join(root,"outside");fs.mkdirSync(outside);const link=path.join(root,"native-state");try{fs.symlinkSync(outside,link,process.platform==="win32"?"junction":"dir");}catch(e){if(e.code==="EPERM")return;throw e;}await assert.rejects(()=>prepareStateDirectory(link),e=>e.code==="STATE_PERMISSIONS");fs.unlinkSync(link);});

test("rejects an already-cancelled preparation",async()=>{const controller=new AbortController();controller.abort();await assert.rejects(()=>prepareStateDirectory(path.join(os.tmpdir(),"unused"),{signal:controller.signal}),e=>e.code==="ABORTED");});
