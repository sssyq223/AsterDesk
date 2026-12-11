const { app, net, session } = require("electron");
const assert = require("node:assert/strict");
const http = require("node:http");
const { pathToFileURL } = require("node:url");
const fs = require("node:fs");
const path = require("node:path");
const [helper, directory] = process.argv.slice(2);
app.setPath("userData", path.join(directory, "user-data"));
app.disableHardwareAcceleration();
app.commandLine.appendSwitch("disable-background-networking");
let server;
const result = {electron:process.versions.electron,checks:[]};
const check = (name, run) => {run();result.checks.push(name);};
const finish = code => {server?.closeAllConnections();server?.close();fs.writeFileSync(path.join(directory,"result.json"),JSON.stringify(result,null,2));app.exit(code);};
setTimeout(()=>{result.error="fixture timed out";finish(1);},20000).unref();
app.whenReady().then(async()=>{
  const {fetchPluginNetwork}=await import(pathToFileURL(helper).href);
  globalThis.fetch=net.fetch.bind(net);
  const received=[];
  server=http.createServer((req,res)=>{
    received.push(req.headers.cookie || "");
    if(req.url === "/binary") {
      const chunks=[];req.on("data",c=>chunks.push(c));req.on("end",()=>{res.setHeader("content-type","application/octet-stream");res.end(Buffer.concat(chunks));});return;
    }
    res.setHeader("set-cookie","changed=server; Path=/");
    res.setHeader("content-type","application/json");
    res.end(JSON.stringify({explicit:req.headers.cookie==="account=explicit",anonymous:!req.headers.cookie}));
  });
  await new Promise(r=>server.listen(0,"127.0.0.1",r));
  const url=`http://127.0.0.1:${server.address().port}/account`;
  await session.defaultSession.setProxy({mode:"direct"});
  await session.defaultSession.cookies.set({url,name:"account",value:"ambient"});
  // Negative control establishes the exact failure on this Electron build.
  const baseline=await (await net.fetch(url,{headers:{Cookie:"account=explicit"}})).json();
  check("negative-control-ambient-overrides-explicit",()=>assert.equal(baseline.explicit,false));
  await session.defaultSession.cookies.remove(url,"changed");
  const before=await session.defaultSession.cookies.get({url});
  const explicit=await fetchPluginNetwork({url,headers:{Cookie:"account=explicit"},redirect:"error",maxBytes:2048},()=>{});
  check("explicit-cookie-survives",()=>assert.equal(JSON.parse(explicit.bodyText).explicit,true));
  const anonymous=await fetchPluginNetwork({url,maxBytes:2048},()=>{});
  check("ambient-cookie-not-sent",()=>assert.equal(JSON.parse(anonymous.bodyText).anonymous,true));
  const after=await session.defaultSession.cookies.get({url});
  check("response-cookies-not-persisted",()=>assert.deepEqual(after,before));
  check("effective-url-returned",()=>assert.equal(explicit.finalUrl,url));
  check("three-loopback-requests-only",()=>assert.equal(received.length,3));
  const bytes=Buffer.from([0,128,255,195,40,10,13]);
  const binary=await fetchPluginNetwork({url:url.replace("/account","/binary"),method:"POST",bodyBase64:bytes.toString("base64"),responseType:"base64",maxBytes:bytes.length,headers:{"content-type":"application/octet-stream"}},()=>{});
  check("binary-upload-download-exact",()=>assert.deepEqual(Buffer.from(binary.bodyBase64,"base64"),bytes));
  check("binary-text-empty",()=>assert.equal(binary.bodyText,""));
  check("binary-ambient-cookie-omitted",()=>assert.equal(received[3],""));
  check("four-loopback-requests-only",()=>assert.equal(received.length,4));
  finish(0);
}).catch(error=>{result.error=error.message;finish(1);});
