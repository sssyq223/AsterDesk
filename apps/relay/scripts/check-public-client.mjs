import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const fingerprint = html => createHash("sha256").update(html).digest("hex");

export async function checkPublicClient({ url, version, expectedSha256, fetchClient = fetch, wait = delay, attempts = 5 }) {
  const target = new URL(url);
  if (target.protocol !== "https:" || target.username || target.password || target.search || target.hash) {
    throw new Error("RELAY_PUBLIC_URL must be an HTTPS origin without credentials, query or fragment");
  }
  if (target.pathname !== "/") throw new Error("RELAY_PUBLIC_URL must point to the Worker root");
  if (!/^[a-f0-9]{64}$/.test(expectedSha256 ?? "")) throw new Error("Missing or invalid expected client fingerprint");
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const response = await fetchClient(target, { redirect: "error", signal: AbortSignal.timeout(15_000) });
      if (!response.ok) throw new Error(`Public client returned HTTP ${response.status}`);
      if (!response.headers.get("content-type")?.includes("text/html")) throw new Error("Public client is not HTML");
      if (!response.headers.get("cache-control")?.split(",").some(value => value.trim().toLowerCase() === "no-store")) {
        throw new Error("Public client must use Cache-Control: no-store");
      }
      const html = await response.text();
      if (!html.includes(`const CLIENT_VERSION=${JSON.stringify(version)};`)) throw new Error("Public client version does not match the checkout");
      if (fingerprint(html) !== expectedSha256) throw new Error("Public client content does not match the validated artifact");
      return;
    } catch (error) {
      lastError = error;
      if (attempt + 1 < attempts) await wait(3_000);
    }
  }
  throw new Error("Public client verification failed", { cause: lastError });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { version } = JSON.parse(await readFile(new URL("../../../package.json", import.meta.url), "utf8"));
  const manifestFile = new URL("../dist/client-manifest.json", import.meta.url);
  if (process.argv[2] === "--prepare") {
    const { unstable_dev } = await import("wrangler");
    const worker = await unstable_dev(fileURLToPath(new URL("../dist/index.js", import.meta.url)), {
      config: fileURLToPath(new URL("../wrangler.jsonc", import.meta.url)),
      local: true,
      bundle: false,
      persist: false,
      ip: "127.0.0.1",
      port: 0,
      inspectorPort: 0,
      logLevel: "error",
      experimental: { disableExperimentalWarning: true, disableDevRegistry: true },
    });
    try {
      const response = await worker.fetch("/");
      const html = await response.text();
      if (!response.ok || !html.includes(`const CLIENT_VERSION=${JSON.stringify(version)};`)) {
        throw new Error("Packaged Worker did not serve the expected mobile client");
      }
      await writeFile(manifestFile, JSON.stringify({ version, sha256: fingerprint(html) }) + "\n");
      console.log("Prepared public client fingerprint from the packaged Worker");
    } finally {
      await worker.stop();
    }
  } else {
    const manifest = JSON.parse(await readFile(manifestFile, "utf8"));
    if (manifest.version !== version) throw new Error("Artifact version does not match the checkout");
    await checkPublicClient({ url: process.env.RELAY_PUBLIC_URL, version, expectedSha256: manifest.sha256 });
    console.log(`Public Relay client ${version}: content, version and no-store verified`);
  }
}
