import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { RasterImage } from "../src/pipeline/image.js";
import { imageToTensor, looksLikeProbabilities, softmax, topK } from "../src/pipeline/preprocess.js";

function pixel(rgb: [number, number, number]): RasterImage {
  return { width: 1, height: 1, channels: 3, data: Uint8Array.from(rgb) };
}

describe("imageToTensor", () => {
  test("scales to 0..1", () => {
    const tensor = imageToTensor(pixel([255, 0, 128]), { inputSize: 1, layout: "NCHW", scale: "0-1" });
    assert.equal(tensor.length, 3);
    assert.equal(tensor[0], 1);
    assert.equal(tensor[1], 0);
    assert.ok(Math.abs((tensor[2] ?? 0) - 128 / 255) < 1e-6);
  });

  test("scales to -1..1", () => {
    const tensor = imageToTensor(pixel([255, 0, 128]), { inputSize: 1, layout: "NCHW", scale: "-1-1" });
    assert.equal(tensor[0], 1);
    assert.equal(tensor[1], -1);
    assert.ok(Math.abs(tensor[2] ?? 0) < 0.01);
  });

  test("leaves 0..255 untouched", () => {
    const tensor = imageToTensor(pixel([255, 0, 128]), { inputSize: 1, layout: "NCHW", scale: "0-255" });
    assert.deepEqual([...tensor], [255, 0, 128]);
  });

  test("applies per-channel mean and std", () => {
    const tensor = imageToTensor(pixel([255, 255, 255]), {
      inputSize: 1,
      layout: "NCHW",
      scale: "0-1",
      mean: [0.485, 0.456, 0.406],
      std: [0.229, 0.224, 0.225],
    });
    assert.ok(Math.abs((tensor[0] ?? 0) - (1 - 0.485) / 0.229) < 1e-5);
    assert.ok(Math.abs((tensor[1] ?? 0) - (1 - 0.456) / 0.224) < 1e-5);
  });

  test("lays out NCHW as planes and NHWC as interleaved pixels", () => {
    // Two pixels side by side: pure red then pure green.
    const image: RasterImage = { width: 2, height: 1, channels: 3, data: Uint8Array.from([255, 0, 0, 0, 255, 0]) };

    const nchw = imageToTensor(image, { inputSize: 2, layout: "NCHW", scale: "0-255" });
    // Plane order: all R, then all G, then all B. Resizing 2x1 -> 2x2 duplicates rows.
    assert.deepEqual([...nchw.slice(0, 4)], [255, 0, 255, 0]);
    assert.deepEqual([...nchw.slice(4, 8)], [0, 255, 0, 255]);

    const nhwc = imageToTensor(image, { inputSize: 2, layout: "NHWC", scale: "0-255" });
    assert.deepEqual([...nhwc.slice(0, 6)], [255, 0, 0, 0, 255, 0]);
  });

  test("swaps channels for BGR models", () => {
    const tensor = imageToTensor(pixel([10, 20, 30]), {
      inputSize: 1,
      layout: "NCHW",
      scale: "0-255",
      colorOrder: "BGR",
    });
    assert.deepEqual([...tensor], [30, 20, 10]);
  });

  test("produces a tensor of the right length for a real input size", () => {
    const tensor = imageToTensor(pixel([1, 2, 3]), { inputSize: 224, layout: "NCHW", scale: "0-1" });
    assert.equal(tensor.length, 3 * 224 * 224);
  });
});

describe("softmax", () => {
  test("sums to one", () => {
    const out = softmax([1, 2, 3, 4]);
    const sum = out.reduce((total, value) => total + value, 0);
    assert.ok(Math.abs(sum - 1) < 1e-6);
    assert.ok((out[3] ?? 0) > (out[0] ?? 0));
  });

  test("survives large values without overflowing", () => {
    const out = softmax([1000, 1001]);
    assert.ok(Number.isFinite(out[0] ?? NaN));
    assert.ok(Math.abs((out[0] ?? 0) + (out[1] ?? 0) - 1) < 1e-6);
  });

  test("handles an empty input", () => {
    assert.equal(softmax([]).length, 0);
  });
});

describe("looksLikeProbabilities", () => {
  test("accepts a distribution", () => {
    assert.equal(looksLikeProbabilities([0.2, 0.3, 0.5]), true);
  });

  test("rejects logits", () => {
    assert.equal(looksLikeProbabilities([-3.2, 8.1, 0.4]), false);
    assert.equal(looksLikeProbabilities([4, 5, 6]), false);
  });
});

describe("topK", () => {
  test("returns the highest scores first", () => {
    const out = topK([0.1, 0.7, 0.2], 2, (index) => `class-${index}`);
    assert.deepEqual(
      out.map((entry) => entry.label),
      ["class-1", "class-2"],
    );
    assert.equal(out[0]?.confidence, 0.7);
  });

  test("never returns more entries than exist", () => {
    assert.equal(topK([0.5, 0.5], 10, String).length, 2);
    assert.equal(topK([0.5, 0.5], 0, String).length, 0);
  });
});
