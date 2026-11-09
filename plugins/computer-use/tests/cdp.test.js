// The protocol channel.
//
// Two things must hold or the channel is worse than the pixel route it replaces:
// it has to speak the wire correctly, and it has to fail quietly when the app does
// not have CDP on. These tests cover both against a real socket, not a stub, so a
// framing mistake cannot hide behind a mock.

const test = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const crypto = require("node:crypto");

const { WebSocketClient, encodeFrame, decodeFrame, parseUrl, MAX_MESSAGE_BYTES } = require("../cdp-client");
const { probe, pages, CdpSession, choosePage } = require("../cdp");

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

// A tiny RFC 6455 server: handshake, then unmasked text frames. It reuses
// decodeFrame for inbound parsing, which is honest for this test - the framing
// assertions below pin the byte layout separately.
async function startServer(onMessage) {
  const server = net.createServer((socket) => {
    let buffer = Buffer.alloc(0);
    let upgraded = false;
    const push = (opcode, payload) => socket.write(unmasked(opcode, payload));
    const unmasked = (opcode, payload) => {
      const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
      let header;
      if (body.length < 126) {
        header = Buffer.from([0x80 | opcode, body.length]);
      } else if (body.length < 65536) {
        header = Buffer.alloc(4);
        header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(body.length, 2);
      } else {
        header = Buffer.alloc(10);
        header[0] = 0x80 | opcode; header[1] = 127;
        header.writeUInt32BE(Math.floor(body.length / 2 ** 32), 2);
        header.writeUInt32BE(body.length % 2 ** 32, 6);
      }
      return Buffer.concat([header, body]);
    };

    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!upgraded) {
        const end = buffer.indexOf("\r\n\r\n");
        if (end === -1) return;
        const head = buffer.subarray(0, end).toString("latin1");
        buffer = buffer.subarray(end + 4);
        const key = /sec-websocket-key:\s*(\S+)/i.exec(head)[1];
        const accept = crypto.createHash("sha1").update(key + GUID).digest("base64");
        socket.write([
          "HTTP/1.1 101 Switching Protocols",
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Accept: ${accept}`,
          "", "",
        ].join("\r\n"));
        upgraded = true;
        server.onOpen?.(socket, push);
      }
      for (;;) {
        const frame = decodeFrame(buffer);
        if (!frame) break;
        buffer = buffer.subarray(frame.consumed);
        if (frame.opcode === 0x1) onMessage(socket, frame.payload.toString("utf8"), push);
        if (frame.opcode === 0x8) { socket.end(); return; }
      }
    });
    socket.on("error", () => {});
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { server, port, url: `ws://127.0.0.1:${port}/devtools/page/fake`, close: () => server.close() };
}

test("parseUrl accepts a ws url and rejects anything else", () => {
  assert.deepEqual(parseUrl("ws://127.0.0.1:9222/devtools/page/x"), { host: "127.0.0.1", port: 9222, path: "/devtools/page/x" });
  assert.deepEqual(parseUrl("ws://localhost:9222"), { host: "localhost", port: 9222, path: "/" });
  assert.throws(() => parseUrl("http://127.0.0.1:9222"), /unsupported websocket url/);
  assert.throws(() => parseUrl(""), /unsupported websocket url/);
});

test("a client frame is masked, as the protocol requires", () => {
  const frame = encodeFrame(0x1, "hi");
  assert.equal(frame[0], 0x81, "FIN + text opcode");
  assert.equal(frame[1] & 0x80, 0x80, "mask bit must be set");
  assert.equal(frame[1] & 0x7f, 2, "short payload length");
  const mask = frame.subarray(2, 6);
  assert.deepEqual([...frame.subarray(6)], [0x68 ^ mask[0], 0x69 ^ mask[1]]);
});

test("frame lengths use the 7-bit, 16-bit and 64-bit forms", () => {
  assert.equal(encodeFrame(0x1, "x".repeat(125))[1] & 0x7f, 125);
  assert.equal(encodeFrame(0x1, "x".repeat(126))[1] & 0x7f, 126);
  assert.equal(encodeFrame(0x1, "x".repeat(65535))[1] & 0x7f, 126);
  assert.equal(encodeFrame(0x1, "x".repeat(65536))[1] & 0x7f, 127);
});

test("decodeFrame waits for the whole frame instead of guessing", () => {
  const frame = encodeFrame(0x1, "hello");
  for (let cut = 0; cut < frame.length; cut += 1) {
    assert.equal(decodeFrame(frame.subarray(0, cut)), null, `partial frame of ${cut} bytes must not parse`);
  }
  const whole = decodeFrame(frame);
  assert.equal(whole.payload.toString(), "hello");
  assert.equal(whole.fin, true);
  assert.equal(whole.consumed, frame.length);
});

test("decodeFrame reassembles a 64-bit length payload", () => {
  const big = "a".repeat(70_000);
  const decoded = decodeFrame(encodeFrame(0x1, big));
  assert.equal(decoded.payload.length, 70_000);
  assert.equal(decoded.payload.toString(), big);
});

test("decodeFrame refuses an absurd frame rather than allocating it", () => {
  const header = Buffer.alloc(10);
  header[0] = 0x81;
  header[1] = 127;
  header.writeUInt32BE(1, 2);
  header.writeUInt32BE(0, 6);
  assert.throws(() => decodeFrame(header), new RegExp(`frame too large|${MAX_MESSAGE_BYTES}`));
});

test("probe reports a closed port as unavailable and does not hang", async () => {
  const port = await freePort();
  const started = Date.now();
  const result = await probe(port);
  assert.equal(result.ok, false);
  assert.equal(result.code, "cdp_unavailable");
  assert.ok(Date.now() - started < 3_000, "a closed port must fail fast");
});

test("pages reports a closed port as unavailable", async () => {
  const port = await freePort();
  const result = await pages(port);
  assert.equal(result.ok, false);
  assert.equal(result.code, "cdp_unavailable");
});

test("a session round-trips a CDP command over a real socket", async () => {
  const fake = await startServer((socket, text, push) => {
    const request = JSON.parse(text);
    if (request.method === "Runtime.evaluate") {
      push(0x1, JSON.stringify({ id: request.id, result: { result: { value: `${request.params.expression}!` } } }));
    } else {
      push(0x1, JSON.stringify({ id: request.id, error: { message: "Method not found" } }));
    }
  });
  try {
    const session = await CdpSession.open(fake.url);
    assert.equal(await session.evaluate("ping"), "ping!");
    await assert.rejects(() => session.send("Bogus.method"), /Method not found/);
    session.close();
  } finally {
    fake.close();
  }
});

test("a rejected command does not wedge the session", async () => {
  const fake = await startServer((socket, text, push) => {
    const request = JSON.parse(text);
    if (request.params?.expression === "boom") {
      push(0x1, JSON.stringify({
        id: request.id,
        result: { result: { value: undefined }, exceptionDetails: { text: "Uncaught", exception: { description: "Error: boom\n    at <anonymous>" } } },
      }));
      return;
    }
    push(0x1, JSON.stringify({ id: request.id, result: { result: { value: "fine" } } }));
  });
  try {
    const session = await CdpSession.open(fake.url);
    await assert.rejects(() => session.evaluate("boom"), /Error: boom/);
    assert.equal(await session.evaluate("ok"), "fine", "the next command still works");
    session.close();
  } finally {
    fake.close();
  }
});

test("a large result is reassembled across frames", async () => {
  const fake = await startServer((socket, text, push) => {
    const request = JSON.parse(text);
    const value = "x".repeat(200_000);
    push(0x1, JSON.stringify({ id: request.id, result: { result: { value } } }));
  });
  try {
    const session = await CdpSession.open(fake.url);
    const value = await session.evaluate("big");
    assert.equal(value.length, 200_000);
    session.close();
  } finally {
    fake.close();
  }
});

test("closing the socket rejects outstanding commands instead of leaving them pending", async () => {
  const fake = await startServer(() => { /* never answer */ });
  try {
    const session = await CdpSession.open(fake.url);
    const pending = session.send("Never.answers", {}, { timeoutMs: 10_000 });
    session.close();
    await assert.rejects(() => pending, /cdp_closed|closed/);
  } finally {
    fake.close();
  }
});

test("choosePage prefers an exact title, then a partial match, then a scheme", () => {
  const list = [
    { id: "1", title: "DevTools", url: "devtools://x", webSocketDebuggerUrl: "ws://a" },
    { id: "2", title: "网易云音乐", url: "orpheus://orpheus/pub/app.html", webSocketDebuggerUrl: "ws://b" },
  ];
  assert.equal(choosePage(list, { title: "网易云音乐" }).id, "2");
  assert.equal(choosePage(list, { title: "网易云" }).id, "2");
  assert.equal(choosePage(list, { scheme: "orpheus" }).id, "2");
  assert.equal(choosePage(list, {}).id, "1", "falls back to the first page");
  assert.equal(choosePage([], { title: "x" }), null);
  assert.equal(choosePage(null), null);
});

test("a server ping does not disturb an in-flight command", async () => {
  const fake = await startServer((socket, text, push) => {
    const request = JSON.parse(text);
    push(0x9, Buffer.alloc(0)); // ping, which the client must answer with a pong
    push(0x1, JSON.stringify({ id: request.id, result: { result: { value: 1 } } }));
  });
  try {
    const session = await CdpSession.open(fake.url);
    assert.equal(await session.evaluate("x"), 1);
    session.close();
  } finally {
    fake.close();
  }
});
