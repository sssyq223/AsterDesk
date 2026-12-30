import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const helper = new URL("./helpers/isolated-browser.mjs", import.meta.url).href;

async function failedLaunch(configuration) {
  const source = `
    import assert from 'node:assert/strict';
    import {mkdtemp, rm} from 'node:fs/promises';
    import {tmpdir} from 'node:os';
    import {join} from 'node:path';
    const {launchIsolatedBrowser} = await import(${JSON.stringify(helper)});
    const directory = await mkdtemp(join(tmpdir(), 'asterdesk-browser-launch-'));
    const configuration = ${JSON.stringify(configuration)};
    delete process.env.ASTERDESK_TEST_BROWSER;
    if(configuration.linux) Object.defineProperty(process, 'platform', {value:'linux'});
    process.env.CHROME_BIN = configuration.missing ? join(directory,'missing-browser') : process.execPath;
    if(configuration.explicit) process.env.ASTERDESK_TEST_BROWSER = configuration.missing ? join(directory,'missing-explicit') : process.execPath;
    let browser;
    try {
      await assert.rejects(async () => { browser = await launchIsolatedBrowser(directory); }, error => {
        if(configuration.missing) {
          assert.match(error.message, /not found|missing/i);
          if(configuration.explicit) assert.ok(error.message.includes('missing-explicit'));
        } else {
          assert.ok(error.message.includes(process.execPath), error.message);
          assert.match(error.message, /--headless/);
        }
        return true;
      });
    } finally {
      await browser?.close();
      await rm(directory, {recursive:true, force:true});
    }
  `;
  await run(process.execPath, ["--input-type=module", "--eval", source], {timeout:20000});
}

test("isolated browser honors the Linux runner's CHROME_BIN and reports startup diagnostics", {timeout:25000}, async () => {
  await failedLaunch({linux:true});
});

test("isolated browser keeps an explicit browser authoritative and reports its startup failure", {timeout:25000}, async () => {
  await failedLaunch({explicit:true});
});

test("isolated browser rejects an unavailable explicit path without falling back", {timeout:25000}, async () => {
  await failedLaunch({explicit:true, missing:true});
});
