import type { Config } from "./config.js";
import type { Classifier } from "./pipeline/classifier.js";
import type { MotionTracker } from "./pipeline/motion.js";
import type { DetectionStore } from "./store/detections.js";

/** Everything the routes need, injected so tests can build a server without disk or ONNX. */
export interface BirdoeContext {
  config: Config;
  store: DetectionStore;
  motion: MotionTracker;
  /** null when no model is loaded — captures still flow, unclassified. */
  classifier: Classifier | null;
  /** Why the classifier is off, for /health. */
  classifierStatus: string;
  startedAt: Date;
}
