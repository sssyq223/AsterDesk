import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import WebSocket from 'ws';

async function browserClosedWithin(closed, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      closed.then(() => true),
      new Promise(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function closeFixtureBrowser(child, socket, closed) {
  try {
    if (!child?.pid) return;
    const running = () => child.exitCode === null && child.signalCode === null;
    if (running() && socket?.readyState === WebSocket.OPEN) {
      // A closing transport may reject delivery; the owned-process fallback still applies.
      try { socket.send(JSON.stringify({ id: 0, method: 'Browser.close' })); } catch {}
    }
    if (await browserClosedWithin(closed, 5000)) return;
    if (running()) {
      if (process.platform === 'win32') {
        await new Promise((resolve, reject) => {
          // Only this fixture's PID and descendants, never all browsers by image name.
          execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, error => {
            if (error && running()) reject(error);
            else resolve();
          });
        });
      } else {
        child.kill('SIGKILL');
      }
    }
    assert.equal(await browserClosedWithin(closed, 10000), true, 'fixture browser did not close');
  } finally {
    socket?.terminate();
  }
}
