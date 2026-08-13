import jpeg from "jpeg-js";

/** Interleaved 8-bit image. `channels` is 1 (grey), 3 (RGB) or 4 (RGBA). */
export interface RasterImage {
  width: number;
  height: number;
  channels: number;
  data: Uint8Array;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * ESP32-CAM frames arrive over a lossy link and a truncated DMA transfer still
 * produces a file. Checking the JPEG markers here means a corrupt frame is
 * rejected with a clear error rather than blowing up somewhere in the decoder.
 */
export function looksLikeJpeg(buffer: Uint8Array): boolean {
  return (
    buffer.length > 4 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[buffer.length - 2] === 0xff &&
    buffer[buffer.length - 1] === 0xd9
  );
}

export function decodeJpeg(buffer: Uint8Array): RasterImage {
  // `useTArray` keeps us on Uint8Array instead of Buffer, and the frames from a
  // QVGA/SVGA sensor are far below the default 100 MP guard.
  const decoded = jpeg.decode(buffer, { useTArray: true, maxMemoryUsageInMB: 64 });
  return {
    width: decoded.width,
    height: decoded.height,
    channels: 4,
    data: decoded.data as Uint8Array,
  };
}

export function encodeJpeg(image: RasterImage, quality = 82): Uint8Array {
  const rgba = image.channels === 4 ? image : toChannels(image, 4);
  const encoded = jpeg.encode({ data: Buffer.from(rgba.data), width: rgba.width, height: rgba.height }, quality);
  return new Uint8Array(encoded.data);
}

/** Convert between grey/RGB/RGBA. Alpha is dropped or filled with 255. */
export function toChannels(image: RasterImage, channels: 1 | 3 | 4): RasterImage {
  if (image.channels === channels) return image;

  const pixels = image.width * image.height;
  const out = new Uint8Array(pixels * channels);

  for (let i = 0; i < pixels; i++) {
    const src = i * image.channels;
    let r: number;
    let g: number;
    let b: number;

    if (image.channels === 1) {
      r = g = b = image.data[src] ?? 0;
    } else {
      r = image.data[src] ?? 0;
      g = image.data[src + 1] ?? 0;
      b = image.data[src + 2] ?? 0;
    }

    const dst = i * channels;
    if (channels === 1) {
      // Rec. 601 luma — what the eye (and every motion detector) cares about.
      out[dst] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
    } else {
      out[dst] = r;
      out[dst + 1] = g;
      out[dst + 2] = b;
      if (channels === 4) out[dst + 3] = 255;
    }
  }

  return { width: image.width, height: image.height, channels, data: out };
}

/**
 * Area-average resize. Slower than nearest-neighbour but it is the difference
 * between a usable 224x224 crop and an aliased mess, and it keeps small birds
 * from disappearing between sample points when downscaling a big frame.
 */
export function resize(image: RasterImage, width: number, height: number): RasterImage {
  if (width <= 0 || height <= 0) {
    throw new Error(`resize target must be positive, got ${width}x${height}`);
  }
  if (image.width === width && image.height === height) return image;

  const { channels } = image;
  const out = new Uint8Array(width * height * channels);
  const scaleX = image.width / width;
  const scaleY = image.height / height;

  for (let y = 0; y < height; y++) {
    const srcTop = y * scaleY;
    const srcBottom = Math.min((y + 1) * scaleY, image.height);
    const y0 = Math.floor(srcTop);
    const y1 = Math.max(y0 + 1, Math.ceil(srcBottom));

    for (let x = 0; x < width; x++) {
      const srcLeft = x * scaleX;
      const srcRight = Math.min((x + 1) * scaleX, image.width);
      const x0 = Math.floor(srcLeft);
      const x1 = Math.max(x0 + 1, Math.ceil(srcRight));

      for (let c = 0; c < channels; c++) {
        let sum = 0;
        let count = 0;
        for (let sy = y0; sy < y1 && sy < image.height; sy++) {
          for (let sx = x0; sx < x1 && sx < image.width; sx++) {
            sum += image.data[(sy * image.width + sx) * channels + c] ?? 0;
            count++;
          }
        }
        out[(y * width + x) * channels + c] = count === 0 ? 0 : Math.round(sum / count);
      }
    }
  }

  return { width, height, channels, data: out };
}

/** Clamp a rect to the image and crop it. Returns the whole image for an empty rect. */
export function crop(image: RasterImage, rect: Rect): RasterImage {
  const x = clamp(Math.round(rect.x), 0, image.width - 1);
  const y = clamp(Math.round(rect.y), 0, image.height - 1);
  const width = clamp(Math.round(rect.width), 1, image.width - x);
  const height = clamp(Math.round(rect.height), 1, image.height - y);

  const { channels } = image;
  const out = new Uint8Array(width * height * channels);

  for (let row = 0; row < height; row++) {
    const srcStart = ((y + row) * image.width + x) * channels;
    out.set(image.data.subarray(srcStart, srcStart + width * channels), row * width * channels);
  }

  return { width, height, channels, data: out };
}

/**
 * Grow a rect to a square with padding around it and clamp it into the frame.
 *
 * Classifiers expect a squarish subject; feeding them a letterboxed sliver of a
 * motion box is the quickest way to get nonsense labels. `minSize` keeps a
 * 12-pixel twitch from becoming a 12-pixel crop.
 */
export function expandToSquare(rect: Rect, imageWidth: number, imageHeight: number, padding = 0.4, minSize = 96): Rect {
  const centerX = rect.x + rect.width / 2;
  const centerY = rect.y + rect.height / 2;

  const limit = Math.min(imageWidth, imageHeight);
  const size = clamp(Math.max(rect.width, rect.height) * (1 + padding), Math.min(minSize, limit), limit);

  return {
    x: clamp(centerX - size / 2, 0, imageWidth - size),
    y: clamp(centerY - size / 2, 0, imageHeight - size),
    width: size,
    height: size,
  };
}

export function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}
