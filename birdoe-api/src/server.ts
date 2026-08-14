import { mkdir } from "node:fs/promises";
import path from "node:path";
import { createApp } from "./app.js";
import { loadConfig, packageRoot } from "./config.js";
import type { BirdoeContext } from "./context.js";
import { createClassifier } from "./pipeline/classifier.js";
import { MotionTracker } from "./pipeline/motion.js";
import { pruneCaptures } from "./store/captures.js";
import { DetectionStore } from "./store/detections.js";

const PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;

function loadDotEnv(): void {
  try {
    process.loadEnvFile(path.resolve(packageRoot, ".env"));
  } catch {
    // No .env is the normal case — every setting has a default.
  }
}

async function main(): Promise<void> {
  loadDotEnv();
  const config = loadConfig();

  await mkdir(config.capturesDir, { recursive: true });

  const store = new DetectionStore(config.detectionsFile);
  await store.load();

  const { classifier, reason: classifierStatus } = await createClassifier({
    provider: config.classifierProvider,
    birdScoreThreshold: config.birdScoreThreshold,
    modelPath: config.modelPath,
    manifestPath: config.manifestPath,
    hybridEscalateScore: config.hybridEscalateScore,
    anthropic: {
      apiKey: config.anthropicApiKey,
      model: config.anthropicModel,
      effort: config.anthropicEffort,
      maxImagePx: config.anthropicMaxImagePx,
      regionHint: config.anthropicRegionHint,
    },
  });

  const context: BirdoeContext = {
    config,
    store,
    motion: new MotionTracker(),
    classifier,
    classifierStatus,
    startedAt: new Date(),
  };

  const app = createApp(context);

  const server = app.listen(config.port, config.host, () => {
    console.log(`[boot] birdoe-api on http://${config.host}:${config.port}`);
    console.log(`[boot] captures -> ${config.capturesDir} (save mode: ${config.saveMode})`);
    console.log(`[boot] classifier (${config.classifierProvider}): ${classifierStatus}`);
    if (!classifier && config.classifierProvider !== "none") {
      console.log("[boot] captures will still be stored, just without species labels");
    }
    console.log(`[boot] loaded ${store.size} past detection(s)`);
  });

  const prune = async (): Promise<void> => {
    if (config.retentionDays <= 0) return;
    try {
      const cutoff = new Date(Date.now() - config.retentionDays * 24 * 60 * 60 * 1000).toISOString();
      const days = await pruneCaptures(config.capturesDir, config.retentionDays);
      const rows = await store.pruneBefore(cutoff);
      if (days.length > 0 || rows > 0) {
        console.log(`[prune] removed ${days.length} day folder(s) and ${rows} detection row(s)`);
      }
    } catch (error) {
      console.error("[prune] failed:", error);
    }
  };

  await prune();
  const pruneTimer = setInterval(() => void prune(), PRUNE_INTERVAL_MS);
  pruneTimer.unref();

  const shutdown = (signal: string): void => {
    console.log(`\n[boot] ${signal} — shutting down`);
    server.close(() => {
      void store.flush().then(() => process.exit(0));
    });
    // Do not hang forever on a device holding a keep-alive socket open.
    setTimeout(() => process.exit(0), 5000).unref();
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((error: unknown) => {
  console.error("[boot] failed to start:", error);
  process.exit(1);
});
