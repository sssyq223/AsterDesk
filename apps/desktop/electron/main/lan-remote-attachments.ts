import { createHash, randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";

import { RacpError, type Principal } from "@asterdesk/agent-host";
import type { AgentPromptAttachment, RacpAttachment } from "@asterdesk/shared";
import type { RacpAttachmentAccess } from "@asterdesk/racp";
import { saveComposerPasteFiles } from "./composer-paste";

const ATTACHMENT_LIFETIME_MS = 10 * 60 * 1000;

type AttachmentRecord = {
  attachment: RacpAttachment;
  subject: string;
  prepared?: AgentPromptAttachment;
  uploadedSize?: number;
  uploadedSha256?: string;
};

export class LanRemoteAttachmentStore implements RacpAttachmentAccess {
  private readonly records = new Map<string, AttachmentRecord>();
  private readonly dataDir: string;
  private readonly maxAttachmentBytes: number;
  private readonly now: () => number;

  constructor(dataDir: string, maxAttachmentBytes: number, now: () => number = () => Date.now()) {
    this.dataDir = dataDir;
    this.maxAttachmentBytes = maxAttachmentBytes;
    this.now = now;
  }

  async create(
    principal: Principal,
    input: { sessionId: string; name: string; mimeType: string; sizeBytes: number; sha256: string },
  ): Promise<{ attachment: RacpAttachment; uploadTarget: string }> {
    await this.expireOldRecords();
    if (input.sizeBytes > this.maxAttachmentBytes) {
      throw new RacpError("PAYLOAD_TOO_LARGE", "attachment exceeds maxAttachmentBytes");
    }
    const id = `att_${randomUUID()}`;
    const attachment: RacpAttachment = {
      id,
      sessionId: input.sessionId,
      name: input.name,
      mimeType: input.mimeType,
      sizeBytes: input.sizeBytes,
      sha256: input.sha256.toLowerCase(),
      status: "pending",
      expiresAt: new Date(this.now() + ATTACHMENT_LIFETIME_MS).toISOString(),
    };
    this.records.set(id, { attachment, subject: principal.subject });
    return { attachment, uploadTarget: `/v1/attachments/${encodeURIComponent(id)}` };
  }

  async upload(principal: Principal, attachmentId: string, bytes: Uint8Array): Promise<void> {
    await this.expireOldRecords();
    const record = this.requireOwned(principal, attachmentId);
    if (record.attachment.status !== "pending") {
      throw new RacpError("CONFLICT", "attachment is no longer pending");
    }
    if (bytes.byteLength > this.maxAttachmentBytes || bytes.byteLength !== record.attachment.sizeBytes) {
      throw new RacpError("PAYLOAD_TOO_LARGE", "attachment size does not match the reserved slot");
    }
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (sha256 !== record.attachment.sha256) {
      throw new RacpError("INVALID_ARGUMENT", "attachment hash does not match the reserved slot");
    }
    if (record.prepared) await rm(record.prepared.path, { force: true });
    const [saved] = await saveComposerPasteFiles(this.dataDir, record.attachment.sessionId, [{
      name: record.attachment.name,
      mimeType: record.attachment.mimeType,
      data: Uint8Array.from(bytes).buffer,
    }]);
    if (!saved) throw new RacpError("INTERNAL", "attachment could not be stored");
    record.prepared = {
      path: saved.path,
      name: saved.name,
      kind: saved.kind,
      mimeType: saved.mimeType,
      size: saved.size,
    };
    record.uploadedSize = bytes.byteLength;
    record.uploadedSha256 = sha256;
  }

  async complete(
    principal: Principal,
    input: { attachmentId: string; sizeBytes: number; sha256: string },
  ): Promise<{ attachment: RacpAttachment }> {
    await this.expireOldRecords();
    const record = this.requireOwned(principal, input.attachmentId);
    if (!record.prepared || record.uploadedSize !== input.sizeBytes || record.uploadedSha256 !== input.sha256.toLowerCase()) {
      throw new RacpError("INVALID_ARGUMENT", "uploaded attachment does not match completion metadata");
    }
    record.attachment = { ...record.attachment, status: "ready" };
    return { attachment: record.attachment };
  }

  async resolve(principal: Principal, sessionId: string, attachmentIds: string[]): Promise<AgentPromptAttachment[]> {
    await this.expireOldRecords();
    return attachmentIds.map((attachmentId) => {
      const record = this.requireOwned(principal, attachmentId);
      if (record.attachment.sessionId !== sessionId || record.attachment.status !== "ready" || !record.prepared) {
        throw new RacpError("INVALID_ARGUMENT", "attachment is not ready for this session");
      }
      return record.prepared;
    });
  }

  async dispose(): Promise<void> {
    for (const record of this.records.values()) {
      if (record.attachment.status === "pending" && record.prepared) {
        await rm(record.prepared.path, { force: true });
      }
    }
    this.records.clear();
  }

  private requireOwned(principal: Principal, attachmentId: string): AttachmentRecord {
    const record = this.records.get(attachmentId);
    if (!record) throw new RacpError("NOT_FOUND", `attachment ${attachmentId} is unknown`);
    if (record.subject !== principal.subject) throw new RacpError("FORBIDDEN", "attachment belongs to another device");
    return record;
  }

  private async expireOldRecords(): Promise<void> {
    const now = this.now();
    for (const [id, record] of this.records) {
      if (Date.parse(record.attachment.expiresAt) > now) continue;
      this.records.delete(id);
      if (record.attachment.status === "pending" && record.prepared) {
        await rm(record.prepared.path, { force: true });
      }
    }
  }
}
