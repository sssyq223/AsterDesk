import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { hydrateAttachmentHistory } from "./attachment-history.js";
import type { RuntimeProviderConfig } from "./runtime.js";

const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);

function setup() {
  const dataRoot = mkdtempSync(join(tmpdir(), "asterdesk-history-"));
  const attachmentsDir = join(dataRoot, "attachments");
  const scratchDir = join(dataRoot, "scratch", "s1");
  mkdirSync(attachmentsDir, { recursive: true });
  mkdirSync(scratchDir, { recursive: true });
  const hash = createHash("sha256").update(PNG).digest("hex");
  writeFileSync(join(attachmentsDir, hash), PNG);
  return { attachmentsDir, scratchDir, ref: `attachments/${hash}` };
}

function provider(vision: boolean): Pick<RuntimeProviderConfig, "modelConfig"> {
  return {
    modelConfig: {
      provider: "test",
      model: "test-model",
      modalities: { input: vision ? ["text", "image"] : ["text"] },
      input: vision ? ["text", "image"] : ["text"],
    } as unknown as RuntimeProviderConfig["modelConfig"],
  };
}

describe("hydrateAttachmentHistory", () => {
  it("inlines the pixels for a vision model and still keeps a reference", async () => {
    const { attachmentsDir, scratchDir, ref } = setup();
    const [message] = await hydrateAttachmentHistory(
      [{ role: "user", content: "look", attachments: [{ kind: "image", name: "shot.png", ref }] } as never],
      { scratchDir, attachmentsDir, provider: provider(true) },
    );
    expect(message.attachments?.[0].data).toBe(PNG.toString("base64"));
    // The regression: without the reference the agent had no path to open and
    // fell back to guessing files in the shared attachments directory.
    expect(message.content).toContain(ref);
  });

  it("gives a text-only model a named scratch copy with its real extension", async () => {
    const { attachmentsDir, scratchDir, ref } = setup();
    const [message] = await hydrateAttachmentHistory(
      [{ role: "user", content: "", attachments: [{ kind: "image", name: "shot.png", ref }] } as never],
      { scratchDir, attachmentsDir, provider: provider(false) },
    );
    expect(message.attachments?.[0].data).toBeUndefined();
    const [copy] = readdirSync(join(scratchDir, "replayed"));
    expect(copy).toMatch(/^shot-[0-9a-f]{12}\.png$/);
    expect(message.content.trim().endsWith(copy)).toBe(true);
  });

  it("ignores refs that escape the attachment roots", async () => {
    const { attachmentsDir, scratchDir } = setup();
    const [message] = await hydrateAttachmentHistory(
      [{ role: "user", content: "hi", attachments: [{ kind: "image", name: "x.png", ref: "../../../etc/passwd" }] } as never],
      { scratchDir, attachmentsDir, provider: provider(true) },
    );
    expect(message.content).toBe("hi");
    expect(message.attachments?.[0].data).toBeUndefined();
  });
});
