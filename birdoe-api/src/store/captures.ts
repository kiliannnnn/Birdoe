import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { type RasterImage, encodeJpeg, resize } from "../pipeline/image.js";

export const THUMBNAIL_WIDTH = 320;

export interface StoredCapture {
  /** Path relative to the captures directory, using forward slashes. */
  imagePath: string;
  thumbPath: string | null;
}

/** `2026-08-13T09-41-07-812Z` — sortable and safe on every filesystem. */
export function fileTimestamp(at: Date): string {
  return at.toISOString().replace(/[:.]/g, "-");
}

export function sanitizeDeviceId(device: string): string {
  const cleaned = device.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
  return cleaned === "" ? "unknown" : cleaned;
}

/**
 * Write the frame and a thumbnail under captures/<date>/<device>/.
 *
 * The gallery loads dozens of images at once; serving 60 KB SVGA frames as
 * thumbnails makes it unusable over Wi-Fi, so a small one is written alongside.
 */
export async function saveCapture(options: {
  capturesDir: string;
  device: string;
  at: Date;
  id: string;
  jpeg: Uint8Array;
  decoded?: RasterImage;
}): Promise<StoredCapture> {
  const device = sanitizeDeviceId(options.device);
  const day = options.at.toISOString().slice(0, 10);
  const relativeDir = path.posix.join(day, device);
  const absoluteDir = path.join(options.capturesDir, day, device);

  await mkdir(path.join(absoluteDir, "thumbs"), { recursive: true });

  const filename = `${fileTimestamp(options.at)}-${options.id}.jpg`;
  const imagePath = path.posix.join(relativeDir, filename);
  await writeFile(path.join(options.capturesDir, imagePath), options.jpeg);

  let thumbPath: string | null = null;
  if (options.decoded) {
    try {
      const scale = THUMBNAIL_WIDTH / options.decoded.width;
      const thumb =
        scale >= 1
          ? options.decoded
          : resize(options.decoded, THUMBNAIL_WIDTH, Math.max(1, Math.round(options.decoded.height * scale)));
      thumbPath = path.posix.join(relativeDir, "thumbs", filename);
      await writeFile(path.join(options.capturesDir, thumbPath), encodeJpeg(thumb, 70));
    } catch {
      // A thumbnail is a nicety. Losing it must never lose the capture.
      thumbPath = null;
    }
  }

  return { imagePath, thumbPath };
}

/**
 * Drop capture folders older than `retentionDays`.
 *
 * An unattended box fills its disk in weeks otherwise, and a full disk is
 * indistinguishable from a dead camera from the outside.
 */
export async function pruneCaptures(capturesDir: string, retentionDays: number, now = new Date()): Promise<string[]> {
  if (retentionDays <= 0) return [];

  const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const removed: string[] = [];

  let entries: string[];
  try {
    entries = (await readdir(capturesDir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(entry.name))
      .map((entry) => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }

  for (const day of entries) {
    if (day >= cutoff) continue;
    await rm(path.join(capturesDir, day), { recursive: true, force: true });
    removed.push(day);
  }

  return removed;
}

/**
 * Resolve a stored relative path to an absolute one, refusing anything that
 * escapes the captures directory. The path comes off an HTTP query string, so
 * `../../etc/passwd` is a request we will actually receive one day.
 */
export function resolveCapturePath(capturesDir: string, relativePath: string): string | null {
  const root = path.resolve(capturesDir);
  // path.resolve collapses `..` and ignores the base for an absolute input, so
  // the prefix check below catches both traversal and absolute-path requests.
  const absolute = path.resolve(root, relativePath);
  return absolute.startsWith(root + path.sep) ? absolute : null;
}
