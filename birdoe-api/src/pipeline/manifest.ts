import { readFile } from "node:fs/promises";
import path from "node:path";
import type { PreprocessSpec, ScaleMode, TensorLayout } from "./preprocess.js";

/**
 * Everything the runtime needs to know about a model that the .onnx file itself
 * does not carry: how to normalise the input, what the outputs mean, and which
 * classes count as birds.
 *
 * Swapping in a different classifier is a manifest edit, not a code change.
 */
export interface ModelManifest {
  name: string;
  preprocess: PreprocessSpec;
  softmax: "auto" | boolean;
  /** index -> label for every output class. Empty when no labels file exists. */
  labels: Map<number, string>;
  /**
   * Output indices that are birds. Empty means the model is bird-only, so every
   * class counts and the bird score is just the top-1 confidence.
   */
  birdClasses: Map<number, string>;
}

interface RawManifest {
  name?: unknown;
  inputSize?: unknown;
  layout?: unknown;
  colorOrder?: unknown;
  scale?: unknown;
  mean?: unknown;
  std?: unknown;
  softmax?: unknown;
  labelsFile?: unknown;
  birdClassesFile?: unknown;
}

const LAYOUTS: readonly TensorLayout[] = ["NCHW", "NHWC"];
const SCALES: readonly ScaleMode[] = ["0-1", "0-255", "-1-1"];

export async function loadManifest(manifestPath: string): Promise<ModelManifest> {
  const dir = path.dirname(manifestPath);
  const raw = JSON.parse(await readFile(manifestPath, "utf8")) as RawManifest;

  const layout = pickOne(raw.layout ?? "NCHW", LAYOUTS, "layout");
  const scale = pickOne(raw.scale ?? "0-1", SCALES, "scale");

  const preprocess: PreprocessSpec = {
    inputSize: positiveInt(raw.inputSize ?? 224, "inputSize"),
    layout,
    scale,
    colorOrder: raw.colorOrder === "BGR" ? "BGR" : "RGB",
  };

  const mean = triple(raw.mean, "mean");
  if (mean) preprocess.mean = mean;
  const std = triple(raw.std, "std");
  if (std) preprocess.std = std;

  return {
    name: typeof raw.name === "string" ? raw.name : path.basename(manifestPath),
    preprocess,
    softmax: raw.softmax === true || raw.softmax === false ? raw.softmax : "auto",
    labels: await loadLabels(dir, raw.labelsFile),
    birdClasses: await loadBirdClasses(dir, raw.birdClassesFile),
  };
}

/** Plain text, one label per line, index = line number. */
async function loadLabels(dir: string, file: unknown): Promise<Map<number, string>> {
  const labels = new Map<number, string>();
  if (typeof file !== "string" || file === "") return labels;

  const text = await readFileOrNull(path.resolve(dir, file));
  if (text === null) return labels;

  text
    .split("\n")
    .map((line) => line.trim())
    .forEach((line, index) => {
      if (line !== "") labels.set(index, line);
    });

  return labels;
}

async function loadBirdClasses(dir: string, file: unknown): Promise<Map<number, string>> {
  const birds = new Map<number, string>();
  if (typeof file !== "string" || file === "") return birds;

  const text = await readFileOrNull(path.resolve(dir, file));
  if (text === null) return birds;

  const parsed = JSON.parse(text) as { classes?: Record<string, unknown> };
  for (const [key, value] of Object.entries(parsed.classes ?? {})) {
    const index = Number(key);
    if (Number.isInteger(index) && typeof value === "string") birds.set(index, value);
  }

  return birds;
}

async function readFileOrNull(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function pickOne<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
  const match = allowed.find((candidate) => candidate === value);
  if (!match) {
    throw new Error(`manifest ${field} must be one of ${allowed.join("|")}, got ${JSON.stringify(value)}`);
  }
  return match;
}

function positiveInt(value: unknown, field: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`manifest ${field} must be a positive integer, got ${JSON.stringify(value)}`);
  }
  return parsed;
}

function triple(value: unknown, field: string): [number, number, number] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length !== 3 || value.some((entry) => !Number.isFinite(entry))) {
    throw new Error(`manifest ${field} must be an array of three numbers`);
  }
  return [Number(value[0]), Number(value[1]), Number(value[2])];
}
