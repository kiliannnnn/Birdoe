import { type RasterImage, resize, toChannels } from "./image.js";

export type TensorLayout = "NCHW" | "NHWC";
export type ScaleMode = "0-1" | "0-255" | "-1-1";

export interface PreprocessSpec {
  inputSize: number;
  layout: TensorLayout;
  scale: ScaleMode;
  /** Per-channel mean subtracted after scaling. Omit to skip. */
  mean?: [number, number, number];
  /** Per-channel standard deviation divided out after the mean. Omit to skip. */
  std?: [number, number, number];
  /** Set to "BGR" for models exported from OpenCV-era pipelines. */
  colorOrder?: "RGB" | "BGR";
}

/**
 * Turn a crop into the flat Float32Array a classifier expects.
 *
 * Getting any of layout, scale or normalisation wrong produces confident
 * nonsense rather than an error, so all four live in the model manifest next to
 * the weights instead of being hardcoded here.
 */
export function imageToTensor(image: RasterImage, spec: PreprocessSpec): Float32Array {
  const size = spec.inputSize;
  const rgb = resize(toChannels(image, 3), size, size);
  const out = new Float32Array(3 * size * size);

  const bgr = spec.colorOrder === "BGR";
  const plane = size * size;

  for (let i = 0; i < plane; i++) {
    for (let c = 0; c < 3; c++) {
      const sourceChannel = bgr ? 2 - c : c;
      const raw = rgb.data[i * 3 + sourceChannel] ?? 0;

      let value: number;
      switch (spec.scale) {
        case "0-1":
          value = raw / 255;
          break;
        case "-1-1":
          value = raw / 127.5 - 1;
          break;
        case "0-255":
          value = raw;
          break;
      }

      if (spec.mean) value -= spec.mean[c] ?? 0;
      if (spec.std) {
        const divisor = spec.std[c] ?? 1;
        if (divisor !== 0) value /= divisor;
      }

      out[spec.layout === "NCHW" ? c * plane + i : i * 3 + c] = value;
    }
  }

  return out;
}

/** Numerically stable softmax. */
export function softmax(logits: ArrayLike<number>): Float32Array {
  const out = new Float32Array(logits.length);
  if (logits.length === 0) return out;

  let max = -Infinity;
  for (let i = 0; i < logits.length; i++) {
    const value = logits[i] ?? 0;
    if (value > max) max = value;
  }

  let sum = 0;
  for (let i = 0; i < logits.length; i++) {
    const value = Math.exp((logits[i] ?? 0) - max);
    out[i] = value;
    sum += value;
  }

  if (sum > 0) {
    for (let i = 0; i < out.length; i++) out[i] = (out[i] ?? 0) / sum;
  }

  return out;
}

/**
 * Some ONNX exports end in a Softmax node and some hand back raw logits, and
 * the file itself does not say which. Probabilities are non-negative and sum to
 * one; anything else needs a softmax applied.
 */
export function looksLikeProbabilities(values: ArrayLike<number>): boolean {
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    const value = values[i] ?? 0;
    if (value < 0) return false;
    sum += value;
  }
  return Math.abs(sum - 1) < 0.05;
}

export interface ScoredClass {
  index: number;
  label: string;
  confidence: number;
}

/** Top-k over a score vector, highest first. */
export function topK(scores: ArrayLike<number>, k: number, labelFor: (index: number) => string): ScoredClass[] {
  const ranked: ScoredClass[] = [];
  for (let i = 0; i < scores.length; i++) {
    ranked.push({ index: i, label: labelFor(i), confidence: scores[i] ?? 0 });
  }
  ranked.sort((a, b) => b.confidence - a.confidence);
  return ranked.slice(0, Math.max(0, k));
}
