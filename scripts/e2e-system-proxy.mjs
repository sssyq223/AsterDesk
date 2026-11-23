#!/usr/bin/env node
/** Native Chromium resolution -> real sidecar RPC -> Node streaming transport.
 * No real profile, credentials, model requests, or OS settings are modified.
 * Build desktop dependencies first. ASTERDESK_TEST_ELECTRON can select a binary.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(join(root, "packages/agent-runtime/package.json"));
const { build } = require("esbuild");
const desktopRequire = createRequire(join(root, "apps/desktop/package.json"));
const electron = process.env.ASTERDESK_TEST_ELECTRON || desktopRequire("electron");
const scratch = mkdtempSync(join(tmpdir(), "asterdesk-proxy-e2e-"));
const workerPath = join(scratch, "worker.cjs");
const mainPath = join(scratch, "main.cjs");
const bundle = (contents, outfile) => build({
  stdin: { contents, resolveDir: root }, outfile, bundle: true,
  platform: "node", format: "cjs", external: ["electron"], logLevel: "silent",
});

try {
  await bundle(`
    const {createInterface} = require('node:readline');
    const {ParentHostProxy} = require('./packages/agent-runtime/src/parent-host-proxy.ts');
    const {applyNodeNetworkProxy, rebuildNodeNetworkTransport} = require('./packages/agent-runtime/src/node-proxy.ts');
    const host = new ParentHostProxy();
    createInterface({input:process.stdin}).on('line', async line => {
      const msg=JSON.parse(line); if(host.handleParentMessage(msg))return;
      try {
        let result;
        if(msg.method==='sidecar.configure') {
          applyNodeNetworkProxy(msg.params.networkProxy,process.env,
            msg.params.systemProxyResolver ? url=>host.call('network.resolveProxy',{url}) : undefined);
          result={ok:true};
        } else if(msg.method==='test.rebuild') {
          result=rebuildNodeNetworkTransport();
        } else {
          const res=await fetch(msg.params.url,{method:'POST',body:'fixture prompt',signal:AbortSignal.timeout(8000)});
          result={status:res.status,text:await res.text()};
        }
        process.stdout.write(JSON.stringify({id:msg.id,result})+'\\n');
      } catch(e) {process.stdout.write(JSON.stringify({id:msg.id,error:{message:e.message}})+'\\n');}
    });
  `, workerPath);
  await bundle(`
    const {app,session}=require('electron');
    const assert=require('node:assert/strict');
    const {createServer}=require('node:http');
    const {connect}=require('node:net');
    const {SessionSidecarPool}=require('./packages/host-runtime/src/session-sidecar-pool.ts');
    const {resolveSystemProxy}=require('./apps/desktop/electron/main/network-proxy.ts');
    app.setPath('userData',${JSON.stringify(join(scratch, "profile"))});
    app.disableHardwareAcceleration();
    (async()=>{
      await app.whenReady();
      const proxiedPorts=new Set();
      const target=createServer(async(req,res)=>{let body='';for await(const part of req)body+=part;res.end(req.method+':'+body+':'+(proxiedPorts.has(req.socket.remotePort)?'proxy':'direct'));});
      await new Promise(r=>target.listen(0,'127.0.0.1',r));
      let tunnels=0;
      const proxy=createServer();
      proxy.on('connect',(_req,client,head)=>{
        tunnels++;
        const remote=connect(target.address().port,'127.0.0.1',()=>{
          proxiedPorts.add(remote.localPort);
          client.write('HTTP/1.1 200 Connection Established\\r\\n\\r\\n');
          if(head.length)remote.write(head);client.pipe(remote);remote.pipe(client);
        });
        client.on('error',()=>remote.destroy());remote.on('error',()=>client.destroy());
        client.on('close',()=>remote.destroy());remote.on('close',()=>client.destroy());
      });
      await new Promise(r=>proxy.listen(0,'127.0.0.1',r));
      const pool=new SessionSidecarPool({launch:{command:process.execPath,args:[${JSON.stringify(workerPath)}],env:{...process.env,ELECTRON_RUN_AS_NODE:'1'}},onStderr(){}});
      pool.setHost({call:async()=>{throw Error('unexpected Rust RPC');},onNotification:()=>()=>{},onExit:()=>()=>{}});
      pool.setSystemProxyResolver(resolveSystemProxy);
      try {
        await session.defaultSession.setProxy({mode:'fixed_servers',proxyRules:'http://127.0.0.1:'+proxy.address().port,proxyBypassRules:'127.0.0.1'});
        await pool.call('sidecar.configure',{networkProxy:{mode:'system'},systemProxyResolver:true});
        for(const sessionId of ['A','B']) {
          assert.deepEqual(await pool.call('test.fetch',{sessionId,url:'http://model.invalid/v1/responses'}),{status:200,text:'POST:fixture prompt:proxy'});
        }
        assert.ok(tunnels>=2);
        assert.equal((await pool.call('test.fetch',{sessionId:'A',url:'http://127.0.0.1:'+target.address().port+'/bypass'})).text,'POST:fixture prompt:direct');
        assert.ok(tunnels>=2);
        assert.equal((await pool.call('test.rebuild',{sessionId:'A'})).route,'system-proxy');
        assert.equal((await pool.call('test.fetch',{sessionId:'A',url:'http://model.invalid/after-rebuild'})).text,'POST:fixture prompt:proxy');
        assert.ok(tunnels>=3);
        // Same worker observes a changed OS/PAC decision without a process restart.
        await session.defaultSession.setProxy({mode:'direct'});
        assert.equal((await pool.call('test.fetch',{sessionId:'A',url:'http://127.0.0.1:'+target.address().port+'/direct'})).text,'POST:fixture prompt:direct');
        assert.ok(tunnels>=3);
        await pool.call('sidecar.configure',{networkProxy:{mode:'custom',url:'http://127.0.0.1:'+proxy.address().port},systemProxyResolver:true});
        assert.equal((await pool.call('test.fetch',{sessionId:'A',url:'http://model.invalid/custom'})).text,'POST:fixture prompt:proxy');
        assert.ok(tunnels>=4);
        await pool.call('sidecar.configure',{networkProxy:{mode:'direct'},systemProxyResolver:true});
        assert.equal((await pool.call('test.fetch',{sessionId:'A',url:'http://127.0.0.1:'+target.address().port+'/direct'})).text,'POST:fixture prompt:direct');
        assert.ok(tunnels>=4);
        console.log('SYSTEM_PROXY_E2E_PASS');
      } finally {await pool.dispose();proxy.close();target.close();}
      app.exit(0);
    })().catch(e=>{console.error(e);app.exit(1);});
  `, mainPath);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electron, [mainPath], { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (data) => { output += data; });
  child.stderr.on("data", (data) => { output += data; });
  const timer = setTimeout(() => child.kill(), 45_000);
  try {
    const code = await new Promise((done, fail) => { child.on("error", fail); child.on("exit", done); });
    assert.equal(code, 0, output.slice(-3000));
    assert.match(output, /SYSTEM_PROXY_E2E_PASS/);
    console.log("PASS system proxy: Chromium, worker RPC, POST, bypass, rebuild, settings changes");
  } finally { clearTimeout(timer); }
} finally {
  const target = realpathSync(scratch);
  assert.equal(dirname(target).toLowerCase(), realpathSync(tmpdir()).toLowerCase());
  assert.ok(target.includes("asterdesk-proxy-e2e-"));
  rmSync(target, { recursive: true, force: true });
}
