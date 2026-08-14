import { randomUUID } from "node:crypto";
import { Router } from "express";
import type { BirdoeContext } from "../context.js";
import { crop, decodeJpeg, expandToSquare, looksLikeJpeg } from "../pipeline/image.js";
import { compareSignatures, computeSignature } from "../pipeline/motion.js";
import type { DetectionRecord, DetectionTelemetry } from "../store/detections.js";
import { saveCapture } from "../store/captures.js";

export function captureRouter(context: BirdoeContext): Router {
  const router = Router();
  const { config, store, motion } = context;

  router.post("/capture", async (req, res) => {
    const body: unknown = req.body;
    if (!Buffer.isBuffer(body) || body.length === 0) {
      res.status(400).json({ error: "empty body — POST the JPEG bytes with Content-Type: image/jpeg" });
      return;
    }

    if (!looksLikeJpeg(body)) {
      // Almost always a truncated upload rather than a wrong format, and the
      // device can only usefully react by re-sending the next frame.
      res.status(422).json({ error: "body is not a complete JPEG (missing SOI/EOI markers)" });
      return;
    }

    const device = headerString(req.header("x-device")) ?? "unknown";
    const at = new Date();
    const id = randomUUID().slice(0, 8);

    let decoded;
    try {
      decoded = decodeJpeg(body);
    } catch (error) {
      res.status(422).json({ error: `could not decode JPEG: ${describe(error)}` });
      return;
    }

    // --- motion gate -------------------------------------------------------
    const signature = computeSignature(decoded);
    const previous = motion.previousFor(device);
    motion.remember(device, signature);

    const comparison = previous
      ? compareSignatures(previous, signature, {
          pixelDelta: config.motionPixelDelta,
          frameWidth: decoded.width,
          frameHeight: decoded.height,
        })
      : null;

    const movedEnough = comparison !== null && comparison.changedRatio >= config.motionThreshold;
    // The first frame from a device has nothing to compare against, and a
    // motionless camera still deserves a periodic look so we notice if its view
    // has drifted or the feeder is simply busy with a very still bird.
    const periodicDue = motion.isClassifyDue(device, at.getTime(), config.forceClassifyIntervalMs);
    // x-force bypasses the gate entirely: used by scripts/replay.ts to score a
    // folder of stills, and handy for asking a live box "what do you see now?".
    const forced = ["1", "true", "yes"].includes((req.header("x-force") ?? "").toLowerCase());
    const shouldClassify = forced || movedEnough || previous === undefined || periodicDue;

    // --- classification ----------------------------------------------------
    let classification: DetectionRecord["classification"] = null;

    if (shouldClassify && context.classifier) {
      motion.markClassified(device, at.getTime());
      // Zoom in on what moved: a sparrow is a handful of pixels in an SVGA
      // frame, and a classifier fed the whole scene just reports "fence".
      const region = comparison?.box
        ? expandToSquare(comparison.box, decoded.width, decoded.height)
        : { x: 0, y: 0, width: decoded.width, height: decoded.height };

      try {
        const result = await context.classifier.classify(crop(decoded, region));
        classification = {
          provider: result.provider,
          model: result.model,
          birdScore: round(result.birdScore, 4),
          isBird: result.isBird,
          species: result.species,
          speciesConfidence: round(result.speciesConfidence, 4),
          scientificName: result.scientificName ?? null,
          top: result.top.map((entry) => ({ label: entry.label, confidence: round(entry.confidence, 4) })),
          notes: result.notes ?? null,
          durationMs: result.durationMs,
        };
      } catch (error) {
        console.error(`[classify] ${device}:`, error);
      }
    }

    // --- persistence -------------------------------------------------------
    const isBird = classification?.isBird ?? false;
    const keep =
      forced ||
      config.saveMode === "all" ||
      (config.saveMode === "birds" && isBird) ||
      (config.saveMode === "motion" && (movedEnough || previous === undefined || isBird));

    let stored: { imagePath: string | null; thumbPath: string | null } = { imagePath: null, thumbPath: null };
    if (keep) {
      try {
        stored = await saveCapture({
          capturesDir: config.capturesDir,
          device,
          at,
          id,
          jpeg: body,
          decoded,
        });
      } catch (error) {
        console.error(`[store] could not write capture for ${device}:`, error);
      }
    }

    const record: DetectionRecord = {
      id,
      at: at.toISOString(),
      device,
      bytes: body.length,
      width: decoded.width,
      height: decoded.height,
      motion: {
        changedRatio: round(comparison?.changedRatio ?? 0, 5),
        box: comparison?.box ?? null,
        triggered: movedEnough,
      },
      classification,
      imagePath: stored.imagePath,
      thumbPath: stored.thumbPath,
      telemetry: readTelemetry(req.header.bind(req)),
    };

    await store.append(record);

    console.log(
      `[capture] ${device} ${decoded.width}x${decoded.height} ${body.length}B` +
        ` motion=${record.motion.changedRatio.toFixed(4)}${movedEnough ? "*" : ""}` +
        (classification
          ? ` bird=${classification.birdScore.toFixed(2)} ${classification.species ?? "?"}`
          : shouldClassify
            ? " classifier=off"
            : " skipped") +
        (stored.imagePath ? ` -> ${stored.imagePath}` : " (not kept)"),
    );

    res.status(201).json({
      id: record.id,
      motion: { changedRatio: record.motion.changedRatio, triggered: movedEnough },
      classified: classification !== null,
      bird: isBird,
      species: classification?.species ?? null,
      confidence: classification?.speciesConfidence ?? null,
      notes: classification?.notes ?? null,
      stored: stored.imagePath !== null,
    });
  });

  return router;
}

function readTelemetry(header: (name: string) => string | undefined): DetectionTelemetry {
  return {
    rssi: headerNumber(header("x-rssi")),
    freeHeap: headerNumber(header("x-free-heap")),
    batteryMv: headerNumber(header("x-battery-mv")),
    uptimeMs: headerNumber(header("x-uptime-ms")),
    firmware: headerString(header("x-firmware")),
  };
}

function headerNumber(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === "") return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function headerString(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  return trimmed === undefined || trimmed === "" ? null : trimmed.slice(0, 128);
}

function round(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
