import { expect, it } from "vitest";
import { Type } from "typebox";
import { TRUSTED_EXTENSION_KERNEL_VERSION } from "@asterdesk/shared";
import { createVirtualModules } from "./loader.js";

it("keeps legacy Type imports available to trusted extensions after the kernel upgrade", () => {
  const modules = createVirtualModules({ extensionId: "fixture" });
  for (const scope of ["@earendil-works", "@mariozechner"]) {
    expect(modules[scope + "/pi-ai"]).toMatchObject({ Type });
    expect(modules[scope + "/pi-ai/compat"]).toBe(modules[scope + "/pi-ai"]);
    expect(modules[scope + "/pi-coding-agent"]).toMatchObject({ VERSION: TRUSTED_EXTENSION_KERNEL_VERSION });
  }
});
