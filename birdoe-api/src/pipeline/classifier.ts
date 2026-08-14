import type { RasterImage } from "./image.js";
import { type AnthropicClientLike, createAnthropicClassifier } from "./providers/anthropic.js";
import { createHybridClassifier } from "./providers/hybrid.js";
import { type OnnxRuntime, createOnnxClassifier } from "./providers/onnx.js";

export interface ScoredLabel {
  label: string;
  confidence: number;
  /** Output index, when the provider has one. Absent for language-model providers. */
  index?: number;
}

export interface Classification {
  /** Provider that produced this result: "onnx", "anthropic", or "hybrid". */
  provider: string;
  /** Model that produced it — a manifest name or an API model id. */
  model: string;
  /** Probability that the crop shows a bird, 0..1. */
  birdScore: number;
  isBird: boolean;
  /** Most likely species, even when birdScore is below the threshold. */
  species: string | null;
  speciesConfidence: number;
  /** Latin name, when the provider knows one. */
  scientificName?: string | null;
  /** Runner-up labels — useful when the box keeps firing on a squirrel. */
  top: ScoredLabel[];
  /** One line of provider commentary, when it offers any. */
  notes?: string | null;
  /** Inference wall time in milliseconds. */
  durationMs: number;
}

export interface Classifier {
  readonly name: string;
  classify(image: RasterImage): Promise<Classification>;
}

/** Where species identification runs. */
export type ClassifierProvider = "onnx" | "anthropic" | "hybrid" | "none";

export const CLASSIFIER_PROVIDERS: readonly ClassifierProvider[] = ["onnx", "anthropic", "hybrid", "none"];

export interface AnthropicSettings {
  apiKey: string;
  model: string;
  effort: string;
  /** Longest edge of the crop sent to the API. Smaller costs less per frame. */
  maxImagePx: number;
  /** e.g. "Western Europe" — narrows the candidate species enormously. */
  regionHint: string;
  /** Overrides the SDK import. Tests use it to supply a fake client. */
  loadClient?: (apiKey: string) => Promise<AnthropicClientLike>;
}

export interface ClassifierOptions {
  provider: ClassifierProvider;
  birdScoreThreshold: number;

  modelPath: string;
  manifestPath: string;
  /** Overrides the onnxruntime-node import. Tests use it to supply a fake session. */
  loadRuntime?: () => Promise<OnnxRuntime>;

  anthropic: AnthropicSettings;
  /** Local bird score above which the hybrid provider pays for a cloud call. */
  hybridEscalateScore: number;
}

export interface ClassifierResult {
  classifier: Classifier | null;
  /** Why it is or is not running — surfaced on /health and in the boot log. */
  reason: string;
}

/**
 * Builds the configured classifier, or explains why it could not.
 *
 * Nothing here throws: a missing model, a missing API key, or an unavailable
 * runtime must not take the box offline. Captures are still worth storing
 * unclassified, and the reason belongs on /health rather than in a 500 on
 * every upload.
 */
export async function createClassifier(options: ClassifierOptions): Promise<ClassifierResult> {
  switch (options.provider) {
    case "none":
      return { classifier: null, reason: "disabled (BIRDOE_CLASSIFIER_PROVIDER=none)" };

    case "onnx": {
      const result = await createOnnxClassifier(options);
      return describeResult("onnx", result);
    }

    case "anthropic": {
      const result = await createAnthropicClassifier(options.anthropic, options.birdScoreThreshold);
      return describeResult("anthropic", result);
    }

    case "hybrid": {
      // Both halves must load: falling back to one of them silently would
      // change what the box costs to run, in one direction or the other.
      const local = await createOnnxClassifier(options);
      if (!local.classifier) {
        return { classifier: null, reason: `hybrid needs the local model — ${local.reason}` };
      }

      const cloud = await createAnthropicClassifier(options.anthropic, options.birdScoreThreshold);
      if (!cloud.classifier) {
        return { classifier: null, reason: `hybrid needs the cloud model — ${cloud.reason}` };
      }

      return {
        classifier: createHybridClassifier({
          local: local.classifier,
          cloud: cloud.classifier,
          escalateScore: options.hybridEscalateScore,
          birdScoreThreshold: options.birdScoreThreshold,
        }),
        reason: `loaded ${local.classifier.name} + ${cloud.classifier.name}` +
          ` (escalating above bird score ${options.hybridEscalateScore})`,
      };
    }
  }
}

function describeResult(
  provider: string,
  result: { classifier: Classifier | null; reason: string | null },
): ClassifierResult {
  return {
    classifier: result.classifier,
    reason: result.reason ?? `loaded ${provider}: ${result.classifier?.name ?? "model"}`,
  };
}

export type { AnthropicClientLike } from "./providers/anthropic.js";
export type { InferenceSession, OnnxRuntime } from "./providers/onnx.js";
