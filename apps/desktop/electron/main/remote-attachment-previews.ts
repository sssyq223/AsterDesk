import { RacpError } from "@asterdesk/agent-host";
import type { HostRpc } from "@asterdesk/host-runtime";
import type { UiMessage } from "@asterdesk/shared";

const MAX_PREVIEW_CHARS = 192 * 1024;
const RASTER_DATA_URL = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/;

/** Resolve only canonical message attachments; never accept a remote filesystem path. */
export function createRemoteAttachmentPreviews(deps: {
  getHost(): HostRpc | null;
  readImage(input: {ref: string; mimeType?: string}): Promise<{kind: string; dataUrl?: string}>;
  resize(dataUrl: string): Promise<string>;
}) {
  return { async read(input: {sessionId: string; messageId: string; attachmentIndex: number}) {
    const host = deps.getHost();
    if (!host) throw new RacpError("AGENT_UNAVAILABLE", "host unavailable");
    if (!Number.isInteger(input.attachmentIndex) || input.attachmentIndex < 0 || input.attachmentIndex > 99) throw new RacpError("INVALID_ARGUMENT", "invalid attachment index");
    const {session} = await host.call<{session?: {messages?: UiMessage[]}}>("session.get", {id: input.sessionId});
    const message = session?.messages?.find(message => message.id === input.messageId);
    const attachment = message?.attachments?.[input.attachmentIndex];
    if (!attachment || attachment.kind !== "image" || !attachment.ref) throw new RacpError("NOT_FOUND", "image attachment unavailable");
    const result = await deps.readImage({ref: attachment.ref, mimeType: attachment.mimeType});
    if (result.kind !== "image" || !result.dataUrl || !RASTER_DATA_URL.test(result.dataUrl)) throw new RacpError("NOT_FOUND", "image is missing, unsupported, too large, or outside allowed roots");
    const dataUrl = result.dataUrl.length <= MAX_PREVIEW_CHARS ? result.dataUrl : await deps.resize(result.dataUrl);
    if (dataUrl.length > MAX_PREVIEW_CHARS || !RASTER_DATA_URL.test(dataUrl)) throw new RacpError("PAYLOAD_TOO_LARGE", "image preview exceeds limit");
    return {dataUrl};
  }};
}
