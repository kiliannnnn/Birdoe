import { timingSafeEqual } from "node:crypto";
import path from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import { packageRoot } from "./config.js";
import type { BirdoeContext } from "./context.js";
import { captureRouter } from "./routes/capture.js";
import { detectionsRouter } from "./routes/detections.js";

export function createApp(context: BirdoeContext): express.Express {
  const app = express();
  const { config } = context;

  app.disable("x-powered-by");

  app.get("/health", (_req, res) => {
    res.json({
      ok: true,
      uptimeSeconds: Math.round((Date.now() - context.startedAt.getTime()) / 1000),
      classifier: context.classifier
        ? { enabled: true, provider: config.classifierProvider, model: context.classifier.name }
        : { enabled: false, provider: config.classifierProvider },
      classifierStatus: context.classifierStatus,
      detections: context.store.size,
      saveMode: config.saveMode,
    });
  });

  if (config.deviceToken !== "") {
    app.use("/capture", requireDeviceToken(config.deviceToken));
  }

  app.use(
    "/capture",
    express.raw({
      // Devices that cannot set a content type still land here.
      type: ["image/jpeg", "image/jpg", "application/octet-stream"],
      limit: config.maxUploadBytes,
    }),
  );

  app.use(captureRouter(context));
  app.use(detectionsRouter(context));

  // The gallery is a single static file with no build step.
  app.use(express.static(path.join(packageRoot, "public"), { extensions: ["html"] }));

  app.use((req, res) => {
    res.status(404).json({ error: `no route for ${req.method} ${req.path}` });
  });

  // Registered last so it sees errors from everything above, including the
  // body parser rejecting an oversized frame.
  app.use(errorHandler);

  return app;
}

function requireDeviceToken(expected: string) {
  const expectedBuffer = Buffer.from(expected);

  return (req: Request, res: Response, next: NextFunction): void => {
    const provided = Buffer.from(req.header("x-device-token") ?? "");
    const ok = provided.length === expectedBuffer.length && timingSafeEqual(provided, expectedBuffer);

    if (!ok) {
      res.status(401).json({ error: "bad or missing x-device-token" });
      return;
    }
    next();
  };
}

function errorHandler(error: unknown, _req: Request, res: Response, next: NextFunction): void {
  if (res.headersSent) {
    next(error);
    return;
  }

  const status = (error as { status?: number } | null)?.status;
  if (status === 413) {
    res.status(413).json({ error: "frame too large — lower the frame size or raise BIRDOE_MAX_UPLOAD_BYTES" });
    return;
  }

  console.error("[http] unhandled error:", error);
  res.status(500).json({ error: "internal error" });
}
