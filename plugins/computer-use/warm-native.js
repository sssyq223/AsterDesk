// Warm the precompiled native assemblies.
//
// Run as its own detached process so the cost never lands on a user action.
// Silent by design: an action that beats it simply compiles inline as before.
const path = require("node:path");
const { UNITS, compile } = require("./native-cache");
const { resolvePowerShell } = require("./powershell");

// Derived from UNITS so the warm-up list cannot drift from what the scripts read.
const scripts = process.argv.slice(2);
const target = scripts.length
  ? scripts
  : Object.keys(UNITS).map((name) => path.join(__dirname, "scripts", name));

const powershell = resolvePowerShell({});
let built = 0;
for (const script of target) {
  try {
    if (compile(script, { powershell })) built += 1;
  } catch {
    // A script that cannot be precompiled keeps its inline path.
  }
}
if (process.env.OCU_NATIVE_CACHE_DEBUG) {
  process.stdout.write(`warm-native: ${built}/${target.length} assemblies ready\n`);
}
