/**
 * Replay stored user messages into runtime history.
 *
 * Images are inlined again for vision models, and every attachment keeps a
 * file reference in the prompt text. A model or gateway that drops the
 * inlined pixels would otherwise leave the agent with no way to open the
 * user's screenshot except guessing inside the shared attachments directory.
 */
import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { copyFile, mkdir, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import {
  formatFileInsert,
  MAX_INLINE_IMAGE_BYTES,
  replayedAttachmentFileName,
  type MessageAttachment,
  type UiMessage,
} from "@asterdesk/shared";
import { visionFromModelConfig } from "./model-capabilities.js";
import type { RuntimeProviderConfig } from "./runtime.js";

export type AttachmentHistoryParams = {
  scratchDir?: string;
  projectPath?: string;
  attachmentsDir?: string;
  provider: Pick<RuntimeProviderConfig, "modelConfig">;
};

type UserAttachment = NonNullable<UiMessage["attachments"]>[number];

function pathInside(root: string, candidate: string): boolean {
  const child = relative(root, candidate);
  return child === "" || (!child.startsWith("..") && !isAbsolute(child));
}

async function replayedAttachmentPath(
  params: AttachmentHistoryParams,
  attachment: UserAttachment,
  source: string,
): Promise<string> {
  if (!params.scratchDir || !attachment.ref.startsWith("attachments/")) {
    return source;
  }
  const root = resolve(params.scratchDir, "replayed");
  await mkdir(root, { recursive: true });
  const suffix = createHash("sha256").update(attachment.ref).digest("hex").slice(0, 12);
  const target = resolve(root, replayedAttachmentFileName(attachment.name, suffix));
  try {
    await copyFile(source, target, fsConstants.COPYFILE_EXCL);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
  }
  return target;
}

export async function hydrateAttachmentHistory(
  history: UiMessage[],
  params: AttachmentHistoryParams,
): Promise<UiMessage[]> {
  // Same helper the live prompt path uses, on the same override-shaped config,
  // so a replayed image is inlined exactly when a fresh one would be.
  const supportsVision = visionFromModelConfig(params.provider.modelConfig);
  const roots = [
    params.scratchDir,
    params.projectPath,
    params.attachmentsDir,
  ].filter((value): value is string => Boolean(value));
  const canonicalRoots = await Promise.all(
    roots.map(async (root) => {
      try {
        return await realpath(root);
      } catch {
        return undefined;
      }
    }),
  );
  const resolveAttachment = async (
    attachment: UserAttachment,
  ): Promise<{ attachment: MessageAttachment; fallbackPath?: string }> => {
    const ref = attachment.ref.trim();
    if (!ref) return { attachment };
    const candidate =
      ref.startsWith("attachments/") && params.attachmentsDir
        ? resolve(params.attachmentsDir, ref.slice("attachments/".length))
        : isAbsolute(ref)
          ? resolve(ref)
          : params.projectPath
            ? resolve(params.projectPath, ref)
            : undefined;
    if (!candidate) return { attachment };
    try {
      const canonical = await realpath(candidate);
      if (!canonicalRoots.some((root) => root && pathInside(root, canonical))) {
        return { attachment };
      }
      const shouldInline = attachment.kind === "image" && supportsVision;
      const size = (await stat(canonical)).size;
      const bytes =
        shouldInline && size <= MAX_INLINE_IMAGE_BYTES
          ? await readFile(canonical)
          : undefined;
      if (attachment.kind === "image" && supportsVision && bytes) {
        return {
          attachment: { ...attachment, data: bytes.toString("base64") },
          // Inlined pixels still need a reference: gateways drop them silently.
          fallbackPath: ref.startsWith("attachments/") ? ref : canonical,
        };
      }
      return {
        attachment,
        fallbackPath: await replayedAttachmentPath(
          params,
          attachment,
          canonical,
        ),
      };
    } catch {
      return { attachment };
    }
  };

  return Promise.all(
    history.map(async (message) => {
      if (message.role !== "user" || !message.attachments?.length) return message;
      const resolved = await Promise.all(message.attachments.map(resolveAttachment));
      const fallbackPaths = resolved
        .map((item) => item.fallbackPath)
        .filter((path): path is string => Boolean(path))
        .map((path) => formatFileInsert(path, "file"))
        .join("")
        .trim();
      const content = message.content.trim()
        ? fallbackPaths
          ? `${message.content}\n${fallbackPaths}`
          : message.content
        : fallbackPaths;
      return {
        ...message,
        content,
        attachments: resolved.map((item) => item.attachment),
      };
    }),
  );
}
