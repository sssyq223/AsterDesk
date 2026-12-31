import { expect, it } from "vitest";
import { sidebarViews, workPanelViews } from "./plugin-views.js";

it("splits sidebar pages from dockable views in host order, defaulting legacy views to the panel", () => {
  const views = [
    { ref: "a/docked", placement: "workPanel" as const },
    { ref: "a/page", placement: "sidebar" as const },
    { ref: "b/legacy" },
    { ref: "b/page", placement: "sidebar" as const },
  ];
  expect(workPanelViews(views).map(view => view.ref)).toEqual(["a/docked", "b/legacy"]);
  expect(sidebarViews(views).map(view => view.ref)).toEqual(["a/page", "b/page"]);
});
