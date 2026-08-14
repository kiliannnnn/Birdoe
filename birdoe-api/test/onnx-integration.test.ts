/**
 * Exercises the classifier against real onnxruntime rather than a fake session.
 *
 * Skipped when onnxruntime-node is not installed (it is an optional dependency
 * with a native binary), so the suite still passes on machines that cannot
 * build it.
 */
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import { createOnnxClassifier } from "../src/pipeline/providers/onnx.js";
import type { RasterImage } from "../src/pipeline/image.js";
import { buildTestModel, onnxRuntimeAvailable } from "./helpers/onnx-model.js";

const available = await onnxRuntimeAvailable();
const skip = available ? false : "onnxruntime-node is not installed";

const MODEL_INPUT_SIZE = 8;
const CLASSES = 200;

// Indices that models/imagenet-birds.json calls birds, plus one that it does not.
const ROBIN = 15;
const MAGPIE = 18;
const GOLDFINCH = 11;
const NOT_A_BIRD = 100;

function solid(rgb: [number, number, number], size = 40): RasterImage {
  const data = new Uint8Array(size * size * 3);
  for (let i = 0; i < size * size; i++) {
    data[i * 3] = rgb[0];
    data[i * 3 + 1] = rgb[1];
    data[i * 3 + 2] = rgb[2];
  }
  return { width: size, height: size, channels: 3, data };
}

interface Fixture {
  modelPath: string;
  manifestPath: string;
}

async function fixture(options: {
  channelToClass?: Record<number, number>;
  manifest?: Record<string, unknown>;
  birds?: Record<number, string>;
} = {}): Promise<Fixture> {
  const dir = await mkdtemp(path.join(tmpdir(), "birdoe-onnx-"));

  await writeFile(
    path.join(dir, "model.onnx"),
    buildTestModel({ inputSize: MODEL_INPUT_SIZE, classes: CLASSES, channelToClass: options.channelToClass }),
  );

  await writeFile(
    path.join(dir, "birds.json"),
    JSON.stringify({ classes: options.birds ?? { [ROBIN]: "Robin", [MAGPIE]: "Magpie", [GOLDFINCH]: "Goldfinch" } }),
    "utf8",
  );

  await writeFile(
    path.join(dir, "manifest.json"),
    JSON.stringify({
      name: "tiny-test-model",
      inputSize: MODEL_INPUT_SIZE,
      layout: "NCHW",
      scale: "0-1",
      softmax: "auto",
      birdClassesFile: "birds.json",
      ...options.manifest,
    }),
    "utf8",
  );

  return { modelPath: path.join(dir, "model.onnx"), manifestPath: path.join(dir, "manifest.json") };
}

async function classifierFor(options: Parameters<typeof fixture>[0] = {}, threshold = 0.25) {
  const { modelPath, manifestPath } = await fixture(options);
  const { classifier, reason } = await createOnnxClassifier({ modelPath, manifestPath, birdScoreThreshold: threshold });
  assert.ok(classifier, `expected a classifier, got: ${reason}`);
  return classifier;
}

describe("ONNX classifier against real onnxruntime", { skip }, () => {
  test("loads a model file and reports its manifest name", async () => {
    const classifier = await classifierFor();
    assert.equal(classifier.name, "tiny-test-model");
  });

  test("routes each colour channel to its class, proving preprocessing reaches the model", async () => {
    // The model's weights make output class N the mean of one input channel, so
    // a solid red frame must come back as the class wired to the red channel.
    // This only holds if resize, channel order, scaling and NCHW packing are
    // all correct on the way in.
    const classifier = await classifierFor();

    const red = await classifier.classify(solid([255, 0, 0]));
    assert.equal(red.species, "Robin");

    const green = await classifier.classify(solid([0, 255, 0]));
    assert.equal(green.species, "Magpie");

    const blue = await classifier.classify(solid([0, 0, 255]));
    assert.equal(blue.species, "Goldfinch");
  });

  test("applies softmax to the model's raw logits", async () => {
    const classifier = await classifierFor();
    const result = await classifier.classify(solid([255, 0, 0]));

    // The graph emits unbounded logits. If softmax were skipped, confidence
    // would be the raw 10.0 rather than a probability.
    assert.ok(result.speciesConfidence > 0.9, `confidence=${result.speciesConfidence}`);
    assert.ok(result.speciesConfidence <= 1);

    const total = result.top.reduce((sum, entry) => sum + entry.confidence, 0);
    assert.ok(total <= 1.0001, `top-5 confidences should not exceed 1, got ${total}`);
  });

  test("sums the bird classes into a bird score", async () => {
    const classifier = await classifierFor();
    // Equal red and green: two bird classes share the probability mass, so
    // neither dominates but together they clear the threshold.
    const result = await classifier.classify(solid([255, 255, 0]));

    assert.ok(result.birdScore > 0.9, `birdScore=${result.birdScore}`);
    assert.ok(result.speciesConfidence < 0.6, `no single class should dominate, got ${result.speciesConfidence}`);
    assert.equal(result.isBird, true);
  });

  test("scores a non-bird class as not a bird", async () => {
    // Red now drives a class that is absent from the bird list.
    const classifier = await classifierFor({ channelToClass: { 0: NOT_A_BIRD, 1: MAGPIE, 2: GOLDFINCH } });
    const result = await classifier.classify(solid([255, 0, 0]));

    assert.equal(result.isBird, false);
    assert.ok(result.birdScore < 0.1, `birdScore=${result.birdScore}`);
    assert.equal(result.top[0]?.label, `class ${NOT_A_BIRD}`);
  });

  test("honours the bird score threshold", async () => {
    const strict = await classifierFor({}, 0.99);
    const lenient = await classifierFor({}, 0.01);

    // A frame with a little of every channel spreads the mass thinly.
    const muddy = solid([90, 80, 70]);
    assert.equal((await strict.classify(muddy)).isBird, false);
    assert.equal((await lenient.classify(muddy)).isBird, true);
  });

  test("reads real labels from labels.txt", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "birdoe-onnx-labels-"));
    await writeFile(path.join(dir, "model.onnx"), buildTestModel({ inputSize: MODEL_INPUT_SIZE, classes: CLASSES }));
    await writeFile(
      path.join(dir, "labels.txt"),
      Array.from({ length: CLASSES }, (_, index) => `label-${index}`).join("\n"),
      "utf8",
    );
    await writeFile(
      path.join(dir, "manifest.json"),
      JSON.stringify({
        name: "labelled",
        inputSize: MODEL_INPUT_SIZE,
        layout: "NCHW",
        scale: "0-1",
        labelsFile: "labels.txt",
      }),
      "utf8",
    );

    const { classifier } = await createOnnxClassifier({
      modelPath: path.join(dir, "model.onnx"),
      manifestPath: path.join(dir, "manifest.json"),
      birdScoreThreshold: 0.25,
    });

    const result = await classifier!.classify(solid([255, 0, 0]));
    assert.equal(result.top[0]?.label, `label-${ROBIN}`);
    // No bird subset, so every class counts and the score saturates.
    assert.ok(result.birdScore > 0.99);
  });

  test("surfaces a manifest whose input size disagrees with the model", async () => {
    // Proves the manifest's inputSize really drives the tensor handed to ORT:
    // a mismatch has to come back from the runtime, not be silently reshaped.
    const classifier = await classifierFor({ manifest: { inputSize: MODEL_INPUT_SIZE * 2 } });

    await assert.rejects(classifier.classify(solid([255, 0, 0])), (error: Error) => {
      assert.match(error.message, /invalid dimension|got invalid dimensions|Invalid/i);
      return true;
    });
  });

  test("reports a corrupt model file instead of throwing at startup", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "birdoe-onnx-bad-"));
    await writeFile(path.join(dir, "model.onnx"), "this is not a protobuf", "utf8");
    await writeFile(
      path.join(dir, "manifest.json"),
      JSON.stringify({ name: "broken", inputSize: 8, layout: "NCHW", scale: "0-1" }),
      "utf8",
    );

    const result = await createOnnxClassifier({
      modelPath: path.join(dir, "model.onnx"),
      manifestPath: path.join(dir, "manifest.json"),
      birdScoreThreshold: 0.25,
    });

    assert.equal(result.classifier, null);
    assert.match(result.reason ?? "", /failed to load/);
  });

  test("measures inference time", async () => {
    const classifier = await classifierFor();
    const result = await classifier.classify(solid([255, 0, 0]));

    assert.equal(result.model, "tiny-test-model");
    assert.ok(Number.isInteger(result.durationMs) && result.durationMs >= 0);
  });
});
