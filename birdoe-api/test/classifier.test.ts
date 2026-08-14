import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import type { OnnxRuntime } from "../src/pipeline/classifier.js";
import { createOnnxClassifier } from "../src/pipeline/providers/onnx.js";
import type { RasterImage } from "../src/pipeline/image.js";
import { loadManifest } from "../src/pipeline/manifest.js";
import { packageRoot } from "../src/config.js";

const CLASS_COUNT = 200;
/** Two of the bird indices from models/imagenet-birds.json. */
const ROBIN = 15;
const MAGPIE = 18;

const frame: RasterImage = { width: 8, height: 8, channels: 3, data: new Uint8Array(8 * 8 * 3).fill(90) };

/** An ORT stand-in that replays a fixed output vector. */
function fakeRuntime(output: number[], options: { outputName?: string } = {}): { runtime: OnnxRuntime; feeds: unknown[] } {
  const feeds: unknown[] = [];
  const outputName = options.outputName ?? "logits";

  const runtime: OnnxRuntime = {
    InferenceSession: {
      create: async () => ({
        inputNames: ["images"],
        outputNames: [outputName],
        run: async (given: Record<string, unknown>) => {
          feeds.push(given);
          return { [outputName]: { data: Float32Array.from(output) } };
        },
      }),
    },
    Tensor: class {
      constructor(
        readonly type: string,
        readonly data: Float32Array,
        readonly dims: number[],
      ) {}
    } as unknown as OnnxRuntime["Tensor"],
  };

  return { runtime, feeds };
}

function probabilities(peaks: Record<number, number>): number[] {
  const output = new Array<number>(CLASS_COUNT).fill(0);
  let assigned = 0;
  for (const [index, value] of Object.entries(peaks)) {
    output[Number(index)] = value;
    assigned += value;
  }
  // Spread the remainder over the non-bird classes so the vector sums to 1.
  const filler = (1 - assigned) / (CLASS_COUNT - Object.keys(peaks).length);
  for (let i = 0; i < CLASS_COUNT; i++) {
    if (!(i in peaks)) output[i] = filler;
  }
  return output;
}

async function manifestDir(manifest: Record<string, unknown>): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "birdoe-model-"));
  await writeFile(path.join(dir, "manifest.json"), JSON.stringify(manifest), "utf8");
  await writeFile(path.join(dir, "model.onnx"), "not really a model", "utf8");
  return dir;
}

const BIRD_CLASSES = {
  classes: { [ROBIN]: "Robin", [MAGPIE]: "Magpie", 11: "Goldfinch" },
};

async function birdModelDir(extra: Record<string, unknown> = {}): Promise<string> {
  const dir = await manifestDir({
    name: "test-model",
    inputSize: 8,
    layout: "NCHW",
    scale: "0-1",
    softmax: "auto",
    birdClassesFile: "birds.json",
    ...extra,
  });
  await writeFile(path.join(dir, "birds.json"), JSON.stringify(BIRD_CLASSES), "utf8");
  return dir;
}

describe("createClassifier", () => {
  test("reports a missing model file rather than throwing", async () => {
    const result = await createOnnxClassifier({
      modelPath: "/nowhere/model.onnx",
      manifestPath: "/nowhere/manifest.json",
      birdScoreThreshold: 0.25,
    });

    assert.equal(result.classifier, null);
    assert.match(result.reason ?? "", /model not found/);
  });

  test("reports an unusable manifest rather than throwing", async () => {
    const dir = await manifestDir({ layout: "sideways" });
    const result = await createOnnxClassifier({
      modelPath: path.join(dir, "model.onnx"),
      manifestPath: path.join(dir, "manifest.json"),
      birdScoreThreshold: 0.25,
    });

    assert.equal(result.classifier, null);
    assert.match(result.reason ?? "", /manifest layout/);
  });

  test("reports an unavailable runtime rather than throwing", async () => {
    const dir = await birdModelDir();
    const result = await createOnnxClassifier({
      modelPath: path.join(dir, "model.onnx"),
      manifestPath: path.join(dir, "manifest.json"),
      birdScoreThreshold: 0.25,
      loadRuntime: () => Promise.reject(new Error("no native binary")),
    });

    assert.equal(result.classifier, null);
    assert.match(result.reason ?? "", /onnxruntime-node is not available.*no native binary/);
  });
});

describe("classification", () => {
  async function classify(output: number[], threshold = 0.25, extra: Record<string, unknown> = {}) {
    const dir = await birdModelDir(extra);
    const { runtime, feeds } = fakeRuntime(output);
    const { classifier, reason } = await createOnnxClassifier({
      modelPath: path.join(dir, "model.onnx"),
      manifestPath: path.join(dir, "manifest.json"),
      birdScoreThreshold: threshold,
      loadRuntime: async () => runtime,
    });

    assert.ok(classifier, `expected a classifier, got: ${reason}`);
    return { result: await classifier.classify(frame), feeds };
  }

  test("sums the bird classes and names the strongest one", async () => {
    const { result } = await classify(probabilities({ [ROBIN]: 0.5, [MAGPIE]: 0.2 }));

    assert.ok(Math.abs(result.birdScore - 0.7) < 0.02, `birdScore=${result.birdScore}`);
    assert.equal(result.isBird, true);
    assert.equal(result.species, "Robin");
    assert.ok(Math.abs(result.speciesConfidence - 0.5) < 0.01);
  });

  test("calls it 'no bird' below the threshold but still names the best candidate", async () => {
    const { result } = await classify(probabilities({ [ROBIN]: 0.05 }), 0.25);

    assert.equal(result.isBird, false);
    assert.equal(result.species, "Robin", "the runner-up is still worth recording");
    assert.ok(result.birdScore < 0.25);
  });

  test("reports the overall top classes, birds or not", async () => {
    const { result } = await classify(probabilities({ 42: 0.6, [ROBIN]: 0.2 }));

    assert.equal(result.top[0]?.index, 42);
    assert.equal(result.top[0]?.label, "class 42", "unlabelled classes fall back to their index");
    assert.equal(result.top.length, 5);
  });

  test("applies softmax to raw logits", async () => {
    // Logits, not probabilities: they must be normalised before the bird score
    // means anything.
    const logits = new Array<number>(CLASS_COUNT).fill(0);
    logits[ROBIN] = 12;

    const { result } = await classify(logits);

    assert.ok(result.birdScore > 0.9, `birdScore=${result.birdScore}`);
    assert.ok(result.speciesConfidence <= 1);
  });

  test("treats every class as a bird when the model has no bird subset", async () => {
    const dir = await manifestDir({ name: "bird-only", inputSize: 8, layout: "NCHW", scale: "0-1" });
    const { runtime } = fakeRuntime(probabilities({ 3: 0.8 }));
    const { classifier } = await createOnnxClassifier({
      modelPath: path.join(dir, "model.onnx"),
      manifestPath: path.join(dir, "manifest.json"),
      birdScoreThreshold: 0.25,
      loadRuntime: async () => runtime,
    });

    const result = await classifier!.classify(frame);
    assert.ok(Math.abs(result.birdScore - 1) < 0.01, "a bird-only model is always looking at a bird");
    assert.equal(result.species, "class 3");
  });

  test("feeds the session a correctly shaped tensor", async () => {
    const { feeds } = await classify(probabilities({ [ROBIN]: 0.9 }));
    const tensor = (feeds[0] as Record<string, { dims: number[]; data: Float32Array } | undefined>).images;

    assert.ok(tensor, "the session should have been fed a tensor");
    assert.deepEqual(tensor.dims, [1, 3, 8, 8]);
    assert.equal(tensor.data.length, 3 * 8 * 8);
    assert.ok(tensor.data.every((value) => value >= 0 && value <= 1), "scale 0-1 should stay in range");
  });

  test("serialises concurrent calls onto one session", async () => {
    const dir = await birdModelDir();
    let inFlight = 0;
    let maxInFlight = 0;

    const runtime: OnnxRuntime = {
      InferenceSession: {
        create: async () => ({
          inputNames: ["images"],
          outputNames: ["logits"],
          run: async () => {
            inFlight++;
            maxInFlight = Math.max(maxInFlight, inFlight);
            await new Promise((resolve) => setTimeout(resolve, 5));
            inFlight--;
            return { logits: { data: Float32Array.from(probabilities({ [ROBIN]: 0.9 })) } };
          },
        }),
      },
      Tensor: class {} as unknown as OnnxRuntime["Tensor"],
    };

    const { classifier } = await createOnnxClassifier({
      modelPath: path.join(dir, "model.onnx"),
      manifestPath: path.join(dir, "manifest.json"),
      birdScoreThreshold: 0.25,
      loadRuntime: async () => runtime,
    });

    await Promise.all([classifier!.classify(frame), classifier!.classify(frame), classifier!.classify(frame)]);
    assert.equal(maxInFlight, 1, "ORT sessions are not safe to drive in parallel");
  });

  test("keeps working after a failed inference", async () => {
    const dir = await birdModelDir();
    let calls = 0;

    const runtime: OnnxRuntime = {
      InferenceSession: {
        create: async () => ({
          inputNames: ["images"],
          outputNames: ["logits"],
          run: async () => {
            calls++;
            if (calls === 1) throw new Error("inference blew up");
            return { logits: { data: Float32Array.from(probabilities({ [ROBIN]: 0.9 })) } };
          },
        }),
      },
      Tensor: class {} as unknown as OnnxRuntime["Tensor"],
    };

    const { classifier } = await createOnnxClassifier({
      modelPath: path.join(dir, "model.onnx"),
      manifestPath: path.join(dir, "manifest.json"),
      birdScoreThreshold: 0.25,
      loadRuntime: async () => runtime,
    });

    await assert.rejects(classifier!.classify(frame), /inference blew up/);
    const recovered = await classifier!.classify(frame);
    assert.equal(recovered.species, "Robin", "one bad frame must not wedge the queue");
  });
});

describe("shipped manifest", () => {
  test("models/manifest.json loads and carries the ImageNet bird set", async () => {
    const manifest = await loadManifest(path.join(packageRoot, "models", "manifest.json"));

    assert.equal(manifest.preprocess.inputSize, 224);
    assert.equal(manifest.preprocess.layout, "NCHW");
    assert.equal(manifest.preprocess.scale, "0-1");
    assert.deepEqual(manifest.preprocess.mean, [0.485, 0.456, 0.406]);

    // 59 ImageNet-1k classes are birds; all must fall inside the 1000 outputs.
    assert.equal(manifest.birdClasses.size, 59);
    assert.equal(manifest.birdClasses.get(ROBIN), "Robin");
    for (const index of manifest.birdClasses.keys()) {
      assert.ok(index >= 0 && index < 1000, `class index ${index} is out of range`);
    }

    // labels.txt is downloaded, not committed, so it is legitimately absent here.
    assert.ok(manifest.labels.size === 0 || manifest.labels.size === 1000);
  });
});
