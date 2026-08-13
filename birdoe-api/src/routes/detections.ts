import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Router } from "express";
import type { BirdoeContext } from "../context.js";
import { resolveCapturePath } from "../store/captures.js";

export function detectionsRouter(context: BirdoeContext): Router {
  const router = Router();
  const { config, store } = context;

  router.get("/api/detections", (req, res) => {
    const result = store.query({
      device: optional(req.query.device),
      species: optional(req.query.species),
      birdsOnly: truthy(req.query.birds),
      since: optional(req.query.since),
      until: optional(req.query.until),
      limit: integer(req.query.limit, 100),
      offset: integer(req.query.offset, 0),
    });

    res.json(result);
  });

  router.get("/api/stats", (_req, res) => {
    res.json({ ...store.stats(), startedAt: context.startedAt.toISOString() });
  });

  // Captures live outside the package directory, so they are streamed by path
  // rather than mounted with express.static.
  router.get("/captures/*splat", async (req, res) => {
    const relative = decodeURIComponent(req.path.replace(/^\/captures\//, ""));
    const absolute = resolveCapturePath(config.capturesDir, relative);

    if (!absolute || !absolute.toLowerCase().endsWith(".jpg")) {
      res.status(400).json({ error: "invalid capture path" });
      return;
    }

    try {
      const info = await stat(absolute);
      if (!info.isFile()) throw new Error("not a file");

      res.type("image/jpeg");
      res.setHeader("Content-Length", String(info.size));
      res.setHeader("Cache-Control", "public, max-age=86400, immutable");
      createReadStream(absolute).pipe(res);
    } catch {
      res.status(404).json({ error: "capture not found" });
    }
  });

  return router;
}

function optional(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function truthy(value: unknown): boolean {
  return typeof value === "string" && ["1", "true", "yes"].includes(value.toLowerCase());
}

function integer(value: unknown, fallback: number): number {
  if (typeof value !== "string" || value === "") return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}
