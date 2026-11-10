"use strict";
// A screenshot coordinate is not a native pixel: captures are downscaled to fit the
// driver's dimension cap, while element frames are native window pixels. Hit-testing
// an image point against those frames without converting picks a control that is not
// where the caller pointed, and the pixel-to-AX upgrade would then invoke it.

const test = require("node:test");
const assert = require("node:assert/strict");

const { imageToNativePoint, hitTestElement } = require("../runtime");

// A 2560-wide window capped to a 1280-wide capture is the ordinary case on a 2x
// desktop, not an exotic one.
const scaled = {
  window_bounds: { x: 0, y: 0, width: 2560, height: 1600 },
  screenshot_width: 1280,
  screenshot_height: 800,
};

test("an image point is scaled up to native window pixels", () => {
  assert.deepEqual(imageToNativePoint(scaled, 300, 353), { x: 600, y: 706 });
});

test("separable factors are used when the two axes differ", () => {
  const point = imageToNativePoint(
    { window_bounds: { width: 2000, height: 1000 }, screenshot_width: 1000, screenshot_height: 1000 },
    10,
    10
  );
  assert.deepEqual(point, { x: 20, y: 10 });
});

test("an unscaled capture is left alone", () => {
  const point = imageToNativePoint(
    { window_bounds: { width: 1280, height: 800 }, screenshot_width: 1280, screenshot_height: 800 },
    300,
    353
  );
  assert.deepEqual(point, { x: 300, y: 353 });
});

test("without usable dimensions the coordinate passes through rather than being invented", () => {
  assert.deepEqual(imageToNativePoint({}, 300, 353), { x: 300, y: 353 });
  assert.deepEqual(imageToNativePoint({ window_bounds: { width: 0 } }, 7, 9), { x: 7, y: 9 });
});

test("a non numeric point is refused instead of becoming NaN", () => {
  assert.equal(imageToNativePoint(scaled, null, 3), null);
  assert.equal(imageToNativePoint(scaled, "x", "y"), null);
});

test("the hit test picks the intended control only after conversion", () => {
  // Two controls a caller could confuse: one near the image origin, one at the
  // native position of the image point (300,353) once it is scaled back.
  const elements = [
    { element_index: 0, role: "button", label: "top-left", frame: { x: 280, y: 330, w: 60, h: 40 } },
    { element_index: 1, role: "button", label: "intended", frame: { x: 580, y: 690, w: 60, h: 40 } },
  ];
  const native = imageToNativePoint(scaled, 300, 353);
  assert.equal(hitTestElement(elements, native.x, native.y).label, "intended");
  // The unconverted point lands on the wrong control, which is the bug this guards.
  assert.equal(hitTestElement(elements, 300, 353).label, "top-left");
});
