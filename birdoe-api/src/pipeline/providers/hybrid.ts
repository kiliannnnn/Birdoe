import type { Classification, Classifier } from "../classifier.js";
import type { RasterImage } from "../image.js";

export interface HybridOptions {
  local: Classifier;
  cloud: Classifier;
  /** Local bird score at or above which the cloud model is worth paying for. */
  escalateScore: number;
  birdScoreThreshold: number;
}

/**
 * Runs the local model on every frame and the cloud model only on the frames
 * that already look bird-shaped.
 *
 * The economics are the whole point. The ONNX pass costs milliseconds of CPU;
 * the cloud pass costs real money per frame. A garden camera spends most of its
 * day looking at wind in a hedge — so gating on the local bird score keeps the
 * per-frame bill near zero while still getting a proper species name for the
 * frames that matter.
 *
 * `escalateScore` sits deliberately below the bird threshold: the local model
 * is weak on small or partial birds, and the point of escalating is to let the
 * better model overrule it. Too high and you save money by missing birds.
 */
export function createHybridClassifier(options: HybridOptions): Classifier {
  const { local, cloud, escalateScore, birdScoreThreshold } = options;

  return {
    name: `${local.name} → ${cloud.name}`,

    async classify(image: RasterImage): Promise<Classification> {
      const localResult = await local.classify(image);

      if (localResult.birdScore < escalateScore) {
        return { ...localResult, provider: "hybrid", notes: "screened out locally; not escalated" };
      }

      try {
        const cloudResult = await cloud.classify(image);
        return {
          ...cloudResult,
          provider: "hybrid",
          model: `${local.name} → ${cloudResult.model}`,
          durationMs: localResult.durationMs + cloudResult.durationMs,
        };
      } catch (error) {
        // A cloud outage, a rate limit, or a declined frame must not lose the
        // capture — fall back to the local verdict and record what happened.
        console.warn("[classify] cloud pass failed, keeping the local result:", describe(error));
        return {
          ...localResult,
          provider: "hybrid",
          isBird: localResult.birdScore >= birdScoreThreshold,
          notes: `local result only — cloud pass failed: ${describe(error)}`,
        };
      }
    },
  };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
