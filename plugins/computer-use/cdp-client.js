"use strict";
// Minimal RFC 6455 client, just enough for the Chrome DevTools Protocol.
//
// Deliberately not the global WebSocket: this code runs inside the plugin host,
// where the Node version is whatever Electron ships, and a protocol channel that
// silently disappears on a runtime upgrade would be worse than no channel. Only
// what CDP needs is implemented: text frames, fragmentation, masking (required
// for client-to-server), ping/pong, and close. No extensions, no TLS, no
// permessage-deflate.

const net = require("node:net");
const crypto = require("node:crypto");

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const OPCODE = { continuation: 0x0, text: 0x1, binary: 0x2, close: 0x8, ping: 0x9, pong: 0xa };
const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;

function parseUrl(url) {
  const text = String(url || "").trim();
  const match = /^ws:\/\/([^/:]+|\[[^\]]+\]):(\d+)(\/.*)?$/i.exec(text);
  if (!match) throw new Error(`unsupported websocket url: ${text}`);
  return { host: match[1].replace(/^\[|\]$/g, ""), port: Number(match[2]), path: match[3] || "/" };
}

// Encode a single masked frame. The client MUST mask; an unmasked client frame is
// a protocol violation the server closes the connection over.
function encodeFrame(opcode, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
  const mask = crypto.randomBytes(4);
  const length = body.length;
  let header;
  if (length < 126) {
    header = Buffer.alloc(2);
    header[1] = 0x80 | length;
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 0x80 | 127;
    header.writeUInt32BE(Math.floor(length / 2 ** 32), 2);
    header.writeUInt32BE(length % 2 ** 32, 6);
  }
  header[0] = 0x80 | opcode;
  const masked = Buffer.allocUnsafe(length);
  for (let i = 0; i < length; i += 1) masked[i] = body[i] ^ mask[i & 3];
  return Buffer.concat([header, mask, masked]);
}

// Pull one complete frame out of the buffer, or null when more bytes are needed.
function decodeFrame(buffer) {
  if (buffer.length < 2) return null;
  const first = buffer[0];
  const second = buffer[1];
  const fin = (first & 0x80) !== 0;
  const opcode = first & 0x0f;
  const masked = (second & 0x80) !== 0;
  let length = second & 0x7f;
  let offset = 2;
  if (length === 126) {
    if (buffer.length < 4) return null;
    length = buffer.readUInt16BE(2);
    offset = 4;
  } else if (length === 127) {
    if (buffer.length < 10) return null;
    const high = buffer.readUInt32BE(2);
    const low = buffer.readUInt32BE(6);
    length = high * 2 ** 32 + low;
    offset = 10;
  }
  if (length > MAX_MESSAGE_BYTES) throw new Error(`websocket frame too large: ${length}`);
  let mask = null;
  if (masked) {
    if (buffer.length < offset + 4) return null;
    mask = buffer.subarray(offset, offset + 4);
    offset += 4;
  }
  if (buffer.length < offset + length) return null;
  const payload = Buffer.from(buffer.subarray(offset, offset + length));
  if (mask) for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i & 3];
  return { fin, opcode, payload, consumed: offset + length };
}

class WebSocketClient {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.closed = false;
    this.onText = () => {};
    this.onClose = () => {};
    this._onData = (chunk) => this._receive(chunk);
    socket.on("data", this._onData);
    socket.on("error", () => this._shutdown());
    socket.on("close", () => this._shutdown());
  }

  static connect(url, { timeoutMs = 5_000, host } = {}) {
    const target = parseUrl(url);
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host: host || target.host, port: target.port });
      const key = crypto.randomBytes(16).toString("base64");
      let settled = false;
      let handshake = Buffer.alloc(0);

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(new Error("websocket_handshake_timeout"));
      }, timeoutMs);

      const fail = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        reject(error);
      };

      socket.once("error", fail);
      socket.once("connect", () => {
        socket.write([
          `GET ${target.path} HTTP/1.1`,
          `Host: ${target.host}:${target.port}`,
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Key: ${key}`,
          "Sec-WebSocket-Version: 13",
          "", "",
        ].join("\r\n"));
      });

      const onHandshake = (chunk) => {
        handshake = Buffer.concat([handshake, chunk]);
        const end = handshake.indexOf("\r\n\r\n");
        if (end === -1) return;
        socket.removeListener("data", onHandshake);
        const head = handshake.subarray(0, end).toString("latin1");
        const rest = handshake.subarray(end + 4);
        const status = /^HTTP\/1\.1 (\d{3})/.exec(head);
        if (!status || status[1] !== "101") {
          fail(new Error(`websocket_upgrade_failed: ${status ? status[1] : "no status"}`));
          return;
        }
        const accept = /sec-websocket-accept:\s*(\S+)/i.exec(head);
        const expected = crypto.createHash("sha1").update(key + GUID).digest("base64");
        if (!accept || accept[1] !== expected) {
          fail(new Error("websocket_bad_accept"));
          return;
        }
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.removeListener("error", fail);
        const client = new WebSocketClient(socket);
        // Bytes that arrived with the handshake response belong to the stream.
        if (rest.length) client._receive(rest);
        resolve(client);
      };
      socket.on("data", onHandshake);
    });
  }

  _receive(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    for (;;) {
      let frame;
      try {
        frame = decodeFrame(this.buffer);
      } catch (error) {
        this._fail(error);
        return;
      }
      if (!frame) return;
      this.buffer = this.buffer.subarray(frame.consumed);
      this._handleFrame(frame);
      if (this.closed) return;
    }
  }

  _handleFrame(frame) {
    if (frame.opcode === OPCODE.ping) { this._write(OPCODE.pong, frame.payload); return; }
    if (frame.opcode === OPCODE.pong) return;
    if (frame.opcode === OPCODE.close) { this.close(); return; }
    this.fragments.push(frame.payload);
    if (!frame.fin) return;
    const whole = Buffer.concat(this.fragments);
    this.fragments = [];
    // CDP is JSON text; a binary frame is a protocol surprise, not data to guess at.
    if (frame.opcode === OPCODE.binary) return;
    try {
      this.onText(whole.toString("utf8"));
    } catch { /* a throwing consumer must not corrupt the stream */ }
  }

  _write(opcode, payload) {
    if (this.closed) return;
    try { this.socket.write(encodeFrame(opcode, payload)); } catch { this._fail(new Error("websocket_write_failed")); }
  }

  _fail(error) {
    this.lastError = error;
    this._shutdown();
  }

  _shutdown() {
    if (this.closed) return;
    this.closed = true;
    try { this.socket.destroy(); } catch { /* already gone */ }
    this.onClose(this.lastError || null);
  }

  send(text) { this._write(OPCODE.text, text); }

  close() {
    if (this.closed) return;
    this._write(OPCODE.close, Buffer.alloc(0));
    this._shutdown();
  }
}

module.exports = { WebSocketClient, encodeFrame, decodeFrame, parseUrl, OPCODE, MAX_MESSAGE_BYTES };
