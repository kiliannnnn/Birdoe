import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { RasterImage } from "../src/pipeline/image.js";
import { MotionTracker, compareSignatures, computeSignature } from "../src/pipeline/motion.js";

function grey(width: number, height: number, fill: number): RasterImage {
  return { width, height, channels: 1, data: new Uint8Array(width * height).fill(fill) };
}

function withPatch(base: RasterImage, x: number, y: number, size: number, value: number): RasterImage {
  const data = Uint8Array.from(base.data);
  for (let row = y; row < y + size; row++) {
    for (let column = x; column < x + size; column++) {
      data[row * base.width + column] = value;
    }
  }
  return { ...base, data };
}

const options = { pixelDelta: 18, frameWidth: 640, frameHeight: 480 };

describe("compareSignatures", () => {
  test("reports no motion between identical frames", () => {
    const signature = computeSignature(grey(640, 480, 120));
    const result = compareSignatures(signature, signature, options);

    assert.equal(result.changedRatio, 0);
    assert.equal(result.box, null);
  });

  test("ignores a uniform brightness change", () => {
    // A cloud crossing the sun shifts every pixel by the same amount. Naive
    // differencing would call that 100% motion.
    const before = computeSignature(grey(640, 480, 100));
    const after = computeSignature(grey(640, 480, 160));
    const result = compareSignatures(before, after, options);

    assert.equal(result.changedRatio, 0);
    assert.equal(result.illuminationShift, 60);
  });

  test("detects a local change and boxes it", () => {
    const base = grey(640, 480, 100);
    const before = computeSignature(base);
    const after = computeSignature(withPatch(base, 320, 240, 80, 240));

    const result = compareSignatures(before, after, options);

    assert.ok(result.changedRatio > 0.01, `expected motion, got ${result.changedRatio}`);
    assert.ok(result.box, "expected a bounding box");
    // The patch sits at (320,240)-(400,320) in a 640x480 frame; the box is
    // quantised to the 64x48 signature grid, so allow a cell of slack.
    assert.ok(result.box!.x >= 300 && result.box!.x <= 330, `box.x=${result.box!.x}`);
    assert.ok(result.box!.y >= 220 && result.box!.y <= 250, `box.y=${result.box!.y}`);
    assert.ok(result.box!.width >= 70 && result.box!.width <= 110, `box.width=${result.box!.width}`);
  });

  test("finds a local change even under a simultaneous light shift", () => {
    const before = computeSignature(grey(640, 480, 90));
    const brighter = grey(640, 480, 130);
    const after = computeSignature(withPatch(brighter, 100, 100, 60, 10));

    const result = compareSignatures(before, after, options);

    assert.ok(result.changedRatio > 0, "local change should survive the global shift");
    assert.ok(result.changedRatio < 0.2, "the global shift itself should not count as motion");
    assert.equal(result.illuminationShift, 40);
  });

  test("refuses mismatched signature sizes", () => {
    const a = computeSignature(grey(64, 48, 10), 16, 12);
    const b = computeSignature(grey(64, 48, 10), 32, 24);
    assert.throws(() => compareSignatures(a, b, options), /different sizes/);
  });
});

describe("MotionTracker", () => {
  test("keeps per-device state separate", () => {
    const tracker = new MotionTracker();
    const a = computeSignature(grey(64, 48, 10));
    const b = computeSignature(grey(64, 48, 200));

    tracker.remember("box-a", a);
    tracker.remember("box-b", b);

    assert.equal(tracker.previousFor("box-a")?.data[0], 10);
    assert.equal(tracker.previousFor("box-b")?.data[0], 200);
    assert.equal(tracker.previousFor("box-c"), undefined);
  });

  test("says a never-seen device is due, then honours the interval", () => {
    const tracker = new MotionTracker();

    assert.equal(tracker.isClassifyDue("box", 1_000, 60_000), true);

    tracker.markClassified("box", 1_000);
    assert.equal(tracker.isClassifyDue("box", 30_000, 60_000), false);
    assert.equal(tracker.isClassifyDue("box", 61_000, 60_000), true);
  });

  test("treats a non-positive interval as disabled", () => {
    const tracker = new MotionTracker();
    assert.equal(tracker.isClassifyDue("box", 1_000, 0), false);
  });
});
