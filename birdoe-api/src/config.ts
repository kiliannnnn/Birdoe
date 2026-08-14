import path from "node:path";
import { fileURLToPath } from "node:url";
import { CLASSIFIER_PROVIDERS, type ClassifierProvider } from "./pipeline/classifier.js";

const here = path.dirname(fileURLToPath(import.meta.url));

/** Root of the API package, so paths never depend on the current directory. */
export const packageRoot = path.resolve(here, "..");

type Env = NodeJS.ProcessEnv;

function str(env: Env, name: string, fallback: string): string {
  const raw = env[name];
  return raw === undefined || raw === "" ? fallback : raw;
}

function num(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    throw new Error(`${name} must be a number, got ${JSON.stringify(raw)}`);
  }
  return parsed;
}

function bool(env: Env, name: string, fallback: boolean): boolean {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  return ["1", "true", "yes", "on"].includes(raw.toLowerCase());
}

function absolute(value: string): string {
  return path.isAbsolute(value) ? value : path.resolve(packageRoot, value);
}

/** Which frames get written to disk. */
export type SaveMode = "all" | "motion" | "birds";

const SAVE_MODES: readonly SaveMode[] = ["all", "motion", "birds"];

function saveMode(env: Env): SaveMode {
  const raw = str(env, "BIRDOE_SAVE_MODE", "motion").toLowerCase();
  const match = SAVE_MODES.find((mode) => mode === raw);
  if (!match) {
    throw new Error(`BIRDOE_SAVE_MODE must be one of ${SAVE_MODES.join("|")}, got ${JSON.stringify(raw)}`);
  }
  return match;
}

export interface Config {
  port: number;
  host: string;
  /** Shared secret the device sends as x-device-token. Empty disables auth. */
  deviceToken: string;
  maxUploadBytes: number;

  capturesDir: string;
  detectionsFile: string;
  modelsDir: string;
  saveMode: SaveMode;
  /** Delete captures older than this many days. 0 disables the sweep. */
  retentionDays: number;

  /** Fraction of the frame that must change to count as motion (0..1). */
  motionThreshold: number;
  /** Per-pixel 0-255 difference that counts as "this pixel changed". */
  motionPixelDelta: number;
  /** Classify at least this often per device even without motion, in ms. */
  forceClassifyIntervalMs: number;

  /** Where species identification runs: locally, in the cloud, both, or nowhere. */
  classifierProvider: ClassifierProvider;
  modelPath: string;
  manifestPath: string;
  /** Minimum combined bird probability to record a frame as a bird sighting. */
  birdScoreThreshold: number;

  anthropicApiKey: string;
  anthropicModel: string;
  anthropicEffort: string;
  anthropicMaxImagePx: number;
  anthropicRegionHint: string;
  /** Local bird score above which the hybrid provider pays for a cloud call. */
  hybridEscalateScore: number;
}

function classifierProvider(env: Env): ClassifierProvider {
  // The old boolean is still honoured as a kill switch so an existing .env
  // keeps working after the upgrade.
  if (env.BIRDOE_CLASSIFIER_ENABLED !== undefined && !bool(env, "BIRDOE_CLASSIFIER_ENABLED", true)) {
    return "none";
  }

  const raw = str(env, "BIRDOE_CLASSIFIER_PROVIDER", "onnx").toLowerCase();
  const match = CLASSIFIER_PROVIDERS.find((provider) => provider === raw);
  if (!match) {
    throw new Error(
      `BIRDOE_CLASSIFIER_PROVIDER must be one of ${CLASSIFIER_PROVIDERS.join("|")}, got ${JSON.stringify(raw)}`,
    );
  }
  return match;
}

export function loadConfig(env: Env = process.env): Config {
  const modelsDir = absolute(str(env, "BIRDOE_MODELS_DIR", "models"));

  return {
    port: num(env, "PORT", 3000),
    host: str(env, "HOST", "0.0.0.0"),
    deviceToken: str(env, "BIRDOE_TOKEN", ""),
    maxUploadBytes: num(env, "BIRDOE_MAX_UPLOAD_BYTES", 8 * 1024 * 1024),

    capturesDir: absolute(str(env, "BIRDOE_CAPTURES_DIR", "../captures")),
    detectionsFile: absolute(str(env, "BIRDOE_DETECTIONS_FILE", "../captures/detections.jsonl")),
    modelsDir,
    saveMode: saveMode(env),
    retentionDays: num(env, "BIRDOE_RETENTION_DAYS", 30),

    motionThreshold: num(env, "BIRDOE_MOTION_THRESHOLD", 0.008),
    motionPixelDelta: num(env, "BIRDOE_MOTION_PIXEL_DELTA", 18),
    forceClassifyIntervalMs: num(env, "BIRDOE_FORCE_CLASSIFY_INTERVAL_MS", 10 * 60 * 1000),

    classifierProvider: classifierProvider(env),
    modelPath: absolute(str(env, "BIRDOE_MODEL_PATH", path.join(modelsDir, "model.onnx"))),
    manifestPath: absolute(str(env, "BIRDOE_MODEL_MANIFEST", path.join(modelsDir, "manifest.json"))),
    birdScoreThreshold: num(env, "BIRDOE_BIRD_SCORE_THRESHOLD", 0.25),

    anthropicApiKey: str(env, "ANTHROPIC_API_KEY", ""),
    anthropicModel: str(env, "BIRDOE_ANTHROPIC_MODEL", "claude-opus-5"),
    anthropicEffort: str(env, "BIRDOE_ANTHROPIC_EFFORT", "low"),
    anthropicMaxImagePx: num(env, "BIRDOE_ANTHROPIC_MAX_IMAGE_PX", 768),
    anthropicRegionHint: str(env, "BIRDOE_REGION_HINT", ""),
    hybridEscalateScore: num(env, "BIRDOE_HYBRID_ESCALATE_SCORE", 0.05),
  };
}
