import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { readFile, writeFile, mkdtemp, copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

// No desktop bootstrap or real profile: only the production transport helper.
const require = createRequire(new URL("../apps/desktop/package.json",import.meta.url));
const electron = process.env.ASTERDESK_TEST_ELECTRON_BINARY || require("electron");
const directory = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(),"plugin-net-electron-"));
const helper = join(directory,"plugin-net-fetch.mjs");
const fixture = join(directory,"fixture.cjs");
const source = await readFile(new URL("../apps/desktop/electron/main/plugin-net-fetch.ts",import.meta.url),"utf8");
await writeFile(helper,ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText);
await copyFile(new URL("../apps/desktop/test/fixtures/plugin-net-fetch-electron.cjs",import.meta.url),fixture);
const env = {...process.env};delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(electron,[fixture,helper,directory,"--no-first-run","--disable-gpu"],{env,stdio:["ignore","pipe","pipe"],windowsHide:true});
let output="";
for(const stream of [child.stdout,child.stderr])stream.on("data",chunk=>{output=(output+chunk).slice(-16000);});
const timer=setTimeout(()=>child.kill(),30000);
const code=await new Promise((resolve,reject)=>{child.once("error",reject);child.once("exit",resolve);}).finally(()=>clearTimeout(timer));
assert.equal(code,0,output);
const result=JSON.parse(await readFile(join(directory,"result.json"),"utf8"));
assert.equal(result.error,undefined);
assert.equal(result.checks.length,10);
console.log(JSON.stringify({result,artifactDirectory:directory,source:fileURLToPath(new URL("../apps/desktop/electron/main/plugin-net-fetch.ts",import.meta.url))},null,2));
