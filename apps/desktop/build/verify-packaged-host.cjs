const { createHash } = require("node:crypto");
const { createReadStream } = require("node:fs");
const { stat } = require("node:fs/promises");
const { join } = require("node:path");

async function hostDigest(file) {
  const info = await stat(file);
  if (!info.isFile() || !info.size) {
    throw new Error("Missing or empty host binary: " + file);
  }
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

// Missing extraResources can otherwise be just a warning from electron-builder.
module.exports = async function verifyPackagedHost({ appOutDir, electronPlatformName, packager }) {
  const name = electronPlatformName === "win32" ? "asterdesk-host-core.exe" : "asterdesk-host-core";
  const source = join(packager.projectDir, "../../target/release", name);
  const bundled = join(packager.getResourcesDir(appOutDir), "bin", name);
  const [expected, actual] = await Promise.all([hostDigest(source), hostDigest(bundled)]);
  if (expected !== actual) {
    throw new Error(`Host SHA-256 mismatch: ${source} vs ${bundled}`);
  }
};
