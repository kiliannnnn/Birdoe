import { access } from "node:fs/promises";
import type { RasterImage } from "./image.js";
import { type ModelManifest, loadManifest } from "./manifest.js";
import { type ScoredClass, imageToTensor, looksLikeProbabilities, softmax, topK } from "./preprocess.js";

export interface Classification {
  model: string;
  /** Combined probability that the crop shows a bird, 0..1. */
  birdScore: number;
  isBird: boolean;
  /** Most likely bird species, even when birdScore is below the threshold. */
  species: string | null;
  speciesConfidence: number;
  /** Overall top classes, bird or not — useful when the box keeps firing on a cat. */
  top: ScoredClass[];
  /** Inference wall time in milliseconds. */
  durationMs: number;
}

export interface Classifier {
  readonly name: string;
  classify(image: RasterImage): Promise<Classification>;
}

export interface ClassifierOptions {
  modelPath: string;
  manifestPath: string;
  birdScoreThreshold: number;
  /** Overrides the onnxruntime-node import. Tests use it to supply a fake session. */
  loadRuntime?: () => Promise<OnnxRuntime>;
}

/**
 * Builds the classifier, or returns null when it cannot run.
 *
 * A missing model or a missing onnxruntime build must not take the box offline:
 * captures are still worth storing unclassified, and the reason lands in the
 * server log and on /health rather than in a 500 on every upload.
 */
export async function createClassifier(options: ClassifierOptions): Promise<{
  classifier: Classifier | null;
  reason: string | null;
}> {
  try {
    await access(options.modelPath);
  } catch {
    return {
      classifier: null,
      reason: `model not found at ${options.modelPath} — run \`npm run fetch-model\``,
    };
  }

  let manifest: ModelManifest;
  try {
    manifest = await loadManifest(options.manifestPath);
  } catch (error) {
    return { classifier: null, reason: `could not read model manifest: ${describe(error)}` };
  }

  let ort: OnnxRuntime;
  try {
    ort = await (options.loadRuntime ?? loadOnnxRuntime)();
  } catch (error) {
    return { classifier: null, reason: `onnxruntime-node is not available: ${describe(error)}` };
  }

  try {
    const session = await ort.InferenceSession.create(options.modelPath, {
      graphOptimizationLevel: "all",
      executionMode: "sequential",
    });
    return {
      classifier: new OnnxClassifier(ort, session, manifest, options.birdScoreThreshold),
      reason: null,
    };
  } catch (error) {
    return { classifier: null, reason: `failed to load ${options.modelPath}: ${describe(error)}` };
  }
}

class OnnxClassifier implements Classifier {
  readonly name: string;

  readonly #ort: OnnxRuntime;
  readonly #session: InferenceSession;
  readonly #manifest: ModelManifest;
  readonly #threshold: number;
  /** Serialises inference: a single ORT session is not safe to drive in parallel. */
  #queue: Promise<unknown> = Promise.resolve();

  constructor(ort: OnnxRuntime, session: InferenceSession, manifest: ModelManifest, threshold: number) {
    this.#ort = ort;
    this.#session = session;
    this.#manifest = manifest;
    this.#threshold = threshold;
    this.name = manifest.name;
  }

  async classify(image: RasterImage): Promise<Classification> {
    const run = this.#queue.then(() => this.#run(image));
    // Keep the chain alive even if this call rejects, so one bad frame does not
    // wedge every later capture.
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async #run(image: RasterImage): Promise<Classification> {
    const startedAt = performance.now();
    const { preprocess, labels, birdClasses } = this.#manifest;

    const tensor = imageToTensor(image, preprocess);
    const dims =
      preprocess.layout === "NCHW"
        ? [1, 3, preprocess.inputSize, preprocess.inputSize]
        : [1, preprocess.inputSize, preprocess.inputSize, 3];

    // Input and output names are read from the session rather than the manifest
    // so a re-exported model does not need its manifest touched.
    const inputName = this.#session.inputNames[0];
    const outputName = this.#session.outputNames[0];
    if (!inputName || !outputName) throw new Error("model exposes no inputs or outputs");

    const outputs = await this.#session.run({
      [inputName]: new this.#ort.Tensor("float32", tensor, dims),
    });

    const raw = outputs[outputName]?.data;
    if (!raw || typeof raw === "string") throw new Error(`model output ${outputName} is not numeric`);

    const values = raw as unknown as ArrayLike<number>;
    const needsSoftmax = this.#manifest.softmax === "auto" ? !looksLikeProbabilities(values) : this.#manifest.softmax;
    const scores = needsSoftmax ? softmax(values) : values;

    const labelFor = (index: number) => labels.get(index) ?? birdClasses.get(index) ?? `class ${index}`;

    // With no bird subset the model is bird-only, so every class is a bird.
    const birdIndices =
      birdClasses.size > 0 ? [...birdClasses.keys()] : Array.from({ length: scores.length }, (_, i) => i);

    let birdScore = 0;
    let bestIndex = -1;
    let bestConfidence = 0;

    for (const index of birdIndices) {
      const confidence = scores[index] ?? 0;
      birdScore += confidence;
      if (confidence > bestConfidence) {
        bestConfidence = confidence;
        bestIndex = index;
      }
    }

    return {
      model: this.name,
      birdScore: Math.min(1, birdScore),
      isBird: birdScore >= this.#threshold,
      species: bestIndex >= 0 ? (birdClasses.get(bestIndex) ?? labelFor(bestIndex)) : null,
      speciesConfidence: bestConfidence,
      top: topK(scores, 5, labelFor),
      durationMs: Math.round(performance.now() - startedAt),
    };
  }
}

/**
 * Loaded through a variable specifier on purpose: onnxruntime-node is an
 * optional dependency that ships a native binary, so neither the build nor the
 * tests may require it to be resolvable at compile time.
 */
async function loadOnnxRuntime(): Promise<OnnxRuntime> {
  const specifier = "onnxruntime-node";
  return (await import(specifier)) as OnnxRuntime;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Minimal structural types for onnxruntime-node. Declaring only what we call
// keeps the package a true optional dependency: nothing here needs its types to
// be installed for the rest of the server to compile.
export interface OnnxRuntime {
  InferenceSession: {
    create(path: string, options?: Record<string, unknown>): Promise<InferenceSession>;
  };
  Tensor: new (type: string, data: Float32Array, dims: number[]) => unknown;
}

export interface InferenceSession {
  inputNames: readonly string[];
  outputNames: readonly string[];
  run(feeds: Record<string, unknown>): Promise<Record<string, { data: unknown } | undefined>>;
}
