import { type RasterImage, type Rect, resize, toChannels } from "./image.js";

/** Downscaled greyscale fingerprint of a frame, cheap to keep in memory. */
export interface FrameSignature {
  width: number;
  height: number;
  data: Uint8Array;
}

export interface MotionResult {
  /** Fraction of the frame whose brightness changed, 0..1. */
  changedRatio: number;
  /** Bounding box of the changed pixels, in full-frame coordinates. */
  box: Rect | null;
  /** Global brightness shift that was compensated for, in 0-255 units. */
  illuminationShift: number;
}

export const SIGNATURE_WIDTH = 64;
export const SIGNATURE_HEIGHT = 48;

export function computeSignature(
  image: RasterImage,
  width = SIGNATURE_WIDTH,
  height = SIGNATURE_HEIGHT,
): FrameSignature {
  const grey = toChannels(image, 1);
  const small = resize(grey, width, height);
  return { width, height, data: small.data };
}

export interface CompareOptions {
  /** Per-pixel 0-255 difference above which a pixel counts as changed. */
  pixelDelta: number;
  /** Size of the frame the box should be expressed in. */
  frameWidth: number;
  frameHeight: number;
}

/**
 * Compare two signatures and locate what moved.
 *
 * A cloud crossing the sun changes every pixel by a similar amount, which naive
 * frame differencing reports as "the entire frame moved". Subtracting the median
 * difference cancels that global shift, so only genuinely local changes — a bird
 * landing on the feeder — survive the threshold.
 */
export function compareSignatures(
  previous: FrameSignature,
  current: FrameSignature,
  options: CompareOptions,
): MotionResult {
  if (previous.width !== current.width || previous.height !== current.height) {
    throw new Error("cannot compare signatures of different sizes");
  }

  const count = current.width * current.height;
  const diffs = new Int16Array(count);
  for (let i = 0; i < count; i++) {
    diffs[i] = (current.data[i] ?? 0) - (previous.data[i] ?? 0);
  }

  const shift = median(diffs);

  let changed = 0;
  let minX = current.width;
  let minY = current.height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < current.height; y++) {
    for (let x = 0; x < current.width; x++) {
      const i = y * current.width + x;
      if (Math.abs((diffs[i] ?? 0) - shift) < options.pixelDelta) continue;

      changed++;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }

  const scaleX = options.frameWidth / current.width;
  const scaleY = options.frameHeight / current.height;

  return {
    changedRatio: changed / count,
    illuminationShift: shift,
    box:
      maxX < 0
        ? null
        : {
            x: minX * scaleX,
            y: minY * scaleY,
            // +1 so a single changed cell still covers a whole cell, not zero.
            width: (maxX - minX + 1) * scaleX,
            height: (maxY - minY + 1) * scaleY,
          },
  };
}

function median(values: Int16Array): number {
  if (values.length === 0) return 0;
  const sorted = Int16Array.from(values).sort();
  const middle = sorted.length >> 1;
  if (sorted.length % 2 === 1) return sorted[middle] ?? 0;
  return ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

/** Per-device rolling state, so one camera's frames never gate another's. */
export class MotionTracker {
  readonly #signatures = new Map<string, FrameSignature>();
  readonly #lastClassifiedAt = new Map<string, number>();

  previousFor(device: string): FrameSignature | undefined {
    return this.#signatures.get(device);
  }

  remember(device: string, signature: FrameSignature): void {
    this.#signatures.set(device, signature);
  }

  markClassified(device: string, at: number): void {
    this.#lastClassifiedAt.set(device, at);
  }

  /**
   * True when the device has gone quiet for longer than the interval. Keeps a
   * camera pointed at a still feeder from going silent forever, which would
   * hide the fact that it drifted out of focus or lost its view.
   */
  isClassifyDue(device: string, now: number, intervalMs: number): boolean {
    if (intervalMs <= 0) return false;
    const last = this.#lastClassifiedAt.get(device);
    return last === undefined || now - last >= intervalMs;
  }
}
