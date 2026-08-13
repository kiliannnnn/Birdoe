import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  type RasterImage,
  crop,
  decodeJpeg,
  encodeJpeg,
  expandToSquare,
  looksLikeJpeg,
  resize,
  toChannels,
} from "../src/pipeline/image.js";

function solid(width: number, height: number, rgb: [number, number, number]): RasterImage {
  const data = new Uint8Array(width * height * 3);
  for (let i = 0; i < width * height; i++) {
    data[i * 3] = rgb[0];
    data[i * 3 + 1] = rgb[1];
    data[i * 3 + 2] = rgb[2];
  }
  return { width, height, channels: 3, data };
}

describe("looksLikeJpeg", () => {
  test("accepts a complete JPEG", () => {
    const jpeg = encodeJpeg(solid(16, 16, [10, 200, 30]));
    assert.equal(looksLikeJpeg(jpeg), true);
  });

  test("rejects a truncated JPEG", () => {
    const jpeg = encodeJpeg(solid(16, 16, [10, 200, 30]));
    assert.equal(looksLikeJpeg(jpeg.subarray(0, jpeg.length - 10)), false);
  });

  test("rejects empty and tiny buffers", () => {
    assert.equal(looksLikeJpeg(new Uint8Array(0)), false);
    assert.equal(looksLikeJpeg(new Uint8Array([0xff, 0xd8])), false);
  });
});

describe("toChannels", () => {
  test("converts RGB to luma", () => {
    const grey = toChannels(solid(2, 2, [255, 255, 255]), 1);
    assert.equal(grey.channels, 1);
    assert.equal(grey.data.length, 4);
    assert.equal(grey.data[0], 255);
  });

  test("weights green most heavily, matching Rec. 601", () => {
    const red = toChannels(solid(1, 1, [255, 0, 0]), 1).data[0];
    const green = toChannels(solid(1, 1, [0, 255, 0]), 1).data[0];
    const blue = toChannels(solid(1, 1, [0, 0, 255]), 1).data[0];
    assert.ok(green! > red! && red! > blue!);
  });

  test("is a no-op when the channel count already matches", () => {
    const image = solid(3, 3, [1, 2, 3]);
    assert.equal(toChannels(image, 3), image);
  });
});

describe("resize", () => {
  test("averages areas rather than sampling points", () => {
    // Two columns, black and white. Downscaling to one pixel must give mid-grey;
    // nearest-neighbour would return 0 or 255.
    const data = new Uint8Array([0, 255]);
    const out = resize({ width: 2, height: 1, channels: 1, data }, 1, 1);
    assert.equal(out.data[0], 128);
  });

  test("keeps a solid colour solid in both directions", () => {
    const down = resize(solid(64, 48, [12, 200, 90]), 8, 6);
    assert.deepEqual([down.data[0], down.data[1], down.data[2]], [12, 200, 90]);

    const up = resize(solid(4, 4, [12, 200, 90]), 16, 16);
    assert.equal(up.width, 16);
    assert.deepEqual([up.data[0], up.data[1], up.data[2]], [12, 200, 90]);
  });

  test("rejects non-positive targets", () => {
    assert.throws(() => resize(solid(4, 4, [0, 0, 0]), 0, 4), /positive/);
  });
});

describe("crop", () => {
  test("extracts the requested window", () => {
    const data = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    const out = crop({ width: 3, height: 3, channels: 1, data }, { x: 1, y: 1, width: 2, height: 2 });
    assert.deepEqual([...out.data], [4, 5, 7, 8]);
  });

  test("clamps a rect that runs off the edge", () => {
    const out = crop(solid(10, 10, [1, 2, 3]), { x: 8, y: 8, width: 100, height: 100 });
    assert.equal(out.width, 2);
    assert.equal(out.height, 2);
  });
});

describe("expandToSquare", () => {
  test("squares up a wide box and pads it", () => {
    const out = expandToSquare({ x: 40, y: 50, width: 40, height: 10 }, 640, 480, 0.5, 0);
    assert.equal(out.width, out.height);
    assert.equal(out.width, 60); // 40 * 1.5
  });

  test("enforces a minimum size for tiny movements", () => {
    const out = expandToSquare({ x: 100, y: 100, width: 4, height: 4 }, 640, 480, 0.4, 96);
    assert.equal(out.width, 96);
  });

  test("never leaves the frame", () => {
    const out = expandToSquare({ x: 630, y: 470, width: 20, height: 20 }, 640, 480, 2, 96);
    assert.ok(out.x >= 0 && out.y >= 0);
    assert.ok(out.x + out.width <= 640);
    assert.ok(out.y + out.height <= 480);
  });

  test("caps at the shorter side of the frame", () => {
    const out = expandToSquare({ x: 0, y: 0, width: 600, height: 400 }, 640, 480, 1, 96);
    assert.equal(out.width, 480);
  });
});

describe("jpeg round trip", () => {
  test("survives encode and decode", () => {
    const encoded = encodeJpeg(solid(32, 24, [200, 40, 40]), 95);
    const decoded = decodeJpeg(encoded);

    assert.equal(decoded.width, 32);
    assert.equal(decoded.height, 24);
    assert.equal(decoded.channels, 4);
    // JPEG is lossy, so compare loosely.
    assert.ok(Math.abs((decoded.data[0] ?? 0) - 200) < 12);
    assert.ok(Math.abs((decoded.data[1] ?? 0) - 40) < 12);
  });
});
