import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { RuntimeHost } from "./host-client.js";
import { validateViewImage } from "./view-image-validation.js";

export const MAX_VIEW_IMAGE_BYTES = 16 * 1024 * 1024;
type Result = Awaited<ReturnType<AgentTool["execute"]>> & { isError?: boolean };
type Request = {
  sessionId: string;
  turnId?: string;
  toolCallId: string;
  path: string;
  permissionScope?: string;
};

function failed(code: string, message: string): Result {
  return { isError: true, content: [{ type: "text", text: `ViewImage failed: ${message}` }], details: { errorCode: code } };
}

/** Only Host reads local image bytes; no local fallback may bypass its decision. */
export async function viewImageFromHost(host: RuntimeHost, request: Request, signal?: AbortSignal): Promise<Result> {
  if (signal?.aborted) return failed("TOOL_ABORTED", "Image viewing was cancelled.");
  let abortPromise: Promise<void> | undefined;
  let abortError: unknown;
  const abort = () => {
    abortPromise ??= host.call("tools.abort", { sessionId: request.sessionId, toolCallId: request.toolCallId })
      .then(() => undefined, error => { abortError = error; });
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const result = await host.call<unknown>("tools.execute", {
      sessionId: request.sessionId, turnId: request.turnId, toolCallId: request.toolCallId,
      toolName: "ViewImage", args: { path: request.path.trim() }, mode: "agent",
      ...(request.permissionScope ? { permissionScope: request.permissionScope } : {}),
    });
    await abortPromise;
    if (abortError) throw abortError;
    if (signal?.aborted) return failed("TOOL_ABORTED", "Image viewing was cancelled.");
    if (!result || typeof result !== "object" || !("ok" in result) || !("content" in result)) {
      throw new Error("Host returned an invalid image result.");
    }
    const content = result.content;
    if (result.ok !== true) {
      const code = "errorCode" in result && typeof result.errorCode === "string" ? result.errorCode : "VIEW_IMAGE_FAILED";
      const message = content && typeof content === "object" && "error" in content && typeof content.error === "string"
        ? content.error : "Host refused the image read.";
      return failed(code, message);
    }
    if (!content || typeof content !== "object" || !("path" in content) || typeof content.path !== "string"
      || !("data" in content) || typeof content.data !== "string" || !("size" in content) || typeof content.size !== "number"
      || content.size < 0 || content.size > MAX_VIEW_IMAGE_BYTES || content.data.length > Math.ceil(MAX_VIEW_IMAGE_BYTES / 3) * 4
      || !("mimeType" in content)) {
      throw new Error("Host returned invalid or oversized image data.");
    }
    const bytes = Buffer.from(content.data, "base64");
    if (bytes.length !== content.size) throw new Error("Host image size does not match its data.");
    // Defense at the model boundary: malformed Host replies cannot become image blocks.
    const mimeType = validateViewImage(content.path, bytes);
    if (content.mimeType !== mimeType) throw new Error("Host image MIME type does not match its data.");
    return {
      content: [
        { type: "text", text: `Loaded image artifact for visual inspection: ${content.path} (${mimeType}, ${bytes.length} bytes).` },
        { type: "image", data: bytes.toString("base64"), mimeType },
      ],
      details: { path: content.path, mimeType, size: bytes.length },
    };
  } finally {
    signal?.removeEventListener("abort", abort);
    await abortPromise;
  }
}
