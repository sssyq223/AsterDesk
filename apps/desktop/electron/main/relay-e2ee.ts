import { createCipheriv, createDecipheriv, createECDH, hkdfSync, randomBytes } from "node:crypto";

const INFO = Buffer.from("asterdesk-relay-e2ee-v1", "utf8");

export type RelayKeyPair = { privateKey: string; publicKey: string };

export function createRelayKeyPair(): RelayKeyPair {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    privateKey: ecdh.getPrivateKey().toString("base64url"),
    publicKey: ecdh.getPublicKey(undefined, "uncompressed").toString("base64url"),
  };
}

export function deriveRelayKey(privateKey: string, peerPublicKey: string, pairId: string): Buffer {
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(Buffer.from(privateKey, "base64url"));
  const shared = ecdh.computeSecret(Buffer.from(peerPublicKey, "base64url"));
  return Buffer.from(hkdfSync("sha256", shared, Buffer.from(pairId, "utf8"), INFO, 32));
}

export function encryptRelayFrame(key: Buffer, frame: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(frame, "utf8"), cipher.final()]);
  return JSON.stringify({
    relay: "asterdesk.e2ee.v1",
    iv: iv.toString("base64url"),
    data: Buffer.concat([data, cipher.getAuthTag()]).toString("base64url"),
  });
}

export function decryptRelayFrame(key: Buffer, frame: string): string | null {
  const envelope = JSON.parse(frame) as { relay?: unknown; iv?: unknown; data?: unknown };
  if (envelope.relay !== "asterdesk.e2ee.v1" || typeof envelope.iv !== "string" || typeof envelope.data !== "string") return null;
  const encrypted = Buffer.from(envelope.data, "base64url");
  if (encrypted.length < 17) throw new Error("invalid encrypted relay frame");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(envelope.iv, "base64url"));
  decipher.setAuthTag(encrypted.subarray(encrypted.length - 16));
  return Buffer.concat([decipher.update(encrypted.subarray(0, -16)), decipher.final()]).toString("utf8");
}
