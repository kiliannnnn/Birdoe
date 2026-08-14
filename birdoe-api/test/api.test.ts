import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after, describe } from "node:test";
import type { Server } from "node:http";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import type { BirdoeContext } from "../src/context.js";
import type { Classification, Classifier } from "../src/pipeline/classifier.js";
import { type RasterImage, encodeJpeg } from "../src/pipeline/image.js";
import { MotionTracker } from "../src/pipeline/motion.js";
import { DetectionStore } from "../src/store/detections.js";

/** Stands in for the ONNX session so the API is testable without a model file. */
class FakeClassifier implements Classifier {
  readonly name = "fake";
  calls = 0;
  result: Partial<Classification> = {};

  async classify(): Promise<Classification> {
    this.calls++;
    return {
      provider: "fake",
      model: this.name,
      birdScore: 0.9,
      isBird: true,
      species: "Robin",
      speciesConfidence: 0.7,
      top: [{ index: 15, label: "Robin", confidence: 0.7 }],
      durationMs: 1,
      ...this.result,
    };
  }
}

function noise(width: number, height: number, seed: number): RasterImage {
  // Deterministic pseudo-random texture: a flat colour compresses to almost
  // nothing and gives the motion detector no structure to work with.
  const data = new Uint8Array(width * height * 3);
  let state = seed;
  for (let i = 0; i < data.length; i++) {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    data[i] = (state >> 16) & 0xff;
  }
  return { width, height, channels: 3, data };
}

function withPatch(image: RasterImage, x: number, y: number, size: number, value: number): RasterImage {
  const data = Uint8Array.from(image.data);
  for (let row = y; row < y + size; row++) {
    for (let column = x; column < x + size; column++) {
      const index = (row * image.width + column) * 3;
      data[index] = data[index + 1] = data[index + 2] = value;
    }
  }
  return { ...image, data };
}

interface Harness {
  url: string;
  context: BirdoeContext;
  classifier: FakeClassifier;
  close(): Promise<void>;
}

async function startServer(env: Record<string, string> = {}): Promise<Harness> {
  const dir = await mkdtemp(path.join(tmpdir(), "birdoe-api-"));
  const config = loadConfig({
    BIRDOE_CAPTURES_DIR: dir,
    BIRDOE_DETECTIONS_FILE: path.join(dir, "detections.jsonl"),
    ...env,
  } as NodeJS.ProcessEnv);

  const store = new DetectionStore(config.detectionsFile);
  await store.load();

  const classifier = new FakeClassifier();
  const context: BirdoeContext = {
    config,
    store,
    motion: new MotionTracker(),
    classifier,
    classifierStatus: "fake",
    startedAt: new Date(),
  };

  const server: Server = createApp(context).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    context,
    classifier,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const harnesses: Harness[] = [];
async function harness(env?: Record<string, string>): Promise<Harness> {
  const created = await startServer(env);
  harnesses.push(created);
  return created;
}

after(async () => {
  await Promise.all(harnesses.map((entry) => entry.close()));
});

function post(url: string, jpeg: Uint8Array, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${url}/capture`, {
    method: "POST",
    headers: { "content-type": "image/jpeg", "x-device": "box-1", ...headers },
    body: jpeg,
  });
}

describe("POST /capture", () => {
  test("stores the first frame and classifies it", async () => {
    const { url, context, classifier } = await harness();
    const response = await post(url, encodeJpeg(noise(320, 240, 1)));

    assert.equal(response.status, 201);
    const body = (await response.json()) as Record<string, unknown>;
    assert.equal(body.classified, true);
    assert.equal(body.species, "Robin");
    assert.equal(body.stored, true);
    assert.equal(classifier.calls, 1, "the first frame has no baseline, so it must be classified");
    assert.equal(context.store.size, 1);
  });

  test("skips classification for an unchanged frame", async () => {
    const { url, classifier } = await harness();
    const frame = encodeJpeg(noise(320, 240, 7));

    await post(url, frame);
    const second = await post(url, frame);
    const body = (await second.json()) as Record<string, unknown>;

    assert.equal(classifier.calls, 1, "identical frames must not reach the classifier");
    assert.equal(body.classified, false);
    assert.equal(body.stored, false, "motion save mode should not keep a still frame");
  });

  test("classifies again once something moves", async () => {
    const { url, classifier, context } = await harness();
    const base = noise(320, 240, 3);

    await post(url, encodeJpeg(base));
    const response = await post(url, encodeJpeg(withPatch(base, 120, 90, 60, 250)));
    const body = (await response.json()) as { motion: { triggered: boolean }; classified: boolean };

    assert.equal(body.motion.triggered, true);
    assert.equal(body.classified, true);
    assert.equal(classifier.calls, 2);

    const latest = context.store.query({ limit: 1 }).records[0];
    assert.ok(latest?.motion.box, "a triggered frame should record where the change was");
    assert.equal(latest?.classification?.species, "Robin");
  });

  test("x-force bypasses the motion gate and keeps the frame", async () => {
    const { url, classifier, context } = await harness();
    const frame = encodeJpeg(noise(320, 240, 41));

    await post(url, frame);
    const gated = (await (await post(url, frame)).json()) as { classified: boolean; stored: boolean };
    assert.equal(gated.classified, false);
    assert.equal(gated.stored, false);

    const response = await post(url, frame, { "x-force": "1" });
    const body = (await response.json()) as { classified: boolean; stored: boolean; species: string | null };

    assert.equal(body.classified, true, "an identical frame must still be scored when forced");
    assert.equal(body.stored, true, "a forced frame is kept regardless of save mode");
    assert.equal(body.species, "Robin");
    assert.equal(classifier.calls, 2);
    assert.equal(context.store.size, 3);
  });

  test("x-force keeps a non-bird frame even in 'birds' save mode", async () => {
    const created = await harness({ BIRDOE_SAVE_MODE: "birds" });
    created.classifier.result = { isBird: false, birdScore: 0.01, species: null };

    const body = (await (await post(created.url, encodeJpeg(noise(320, 240, 43)), { "x-force": "yes" })).json()) as {
      stored: boolean;
    };
    assert.equal(body.stored, true);
  });

  test("keeps per-device baselines apart", async () => {
    const { url, classifier } = await harness();
    const frame = encodeJpeg(noise(320, 240, 11));

    await post(url, frame, { "x-device": "box-1" });
    await post(url, frame, { "x-device": "box-2" });

    assert.equal(classifier.calls, 2, "each device's first frame is its own baseline");
  });

  test("records telemetry headers", async () => {
    const { url, context } = await harness();
    await post(url, encodeJpeg(noise(320, 240, 5)), {
      "x-rssi": "-67",
      "x-free-heap": "141234",
      "x-battery-mv": "3870",
      "x-uptime-ms": "90210",
      "x-firmware": "2.0.0",
    });

    const record = context.store.query({ limit: 1 }).records[0];
    assert.deepEqual(record?.telemetry, {
      rssi: -67,
      freeHeap: 141234,
      batteryMv: 3870,
      uptimeMs: 90210,
      firmware: "2.0.0",
    });
  });

  test("ignores unparseable telemetry instead of failing the upload", async () => {
    const { url, context } = await harness();
    const response = await post(url, encodeJpeg(noise(320, 240, 6)), { "x-rssi": "not-a-number" });

    assert.equal(response.status, 201);
    assert.equal(context.store.query({ limit: 1 }).records[0]?.telemetry.rssi, null);
  });

  test("rejects an empty body", async () => {
    const { url } = await harness();
    const response = await fetch(`${url}/capture`, {
      method: "POST",
      headers: { "content-type": "image/jpeg" },
      body: new Uint8Array(0),
    });
    assert.equal(response.status, 400);
  });

  test("rejects a truncated JPEG", async () => {
    const { url, context } = await harness();
    const jpeg = encodeJpeg(noise(320, 240, 9));
    const response = await post(url, jpeg.subarray(0, jpeg.length - 20));

    assert.equal(response.status, 422);
    assert.equal(context.store.size, 0, "a corrupt frame must not become a detection");
  });

  test("survives a classifier that throws", async () => {
    const created = await harness();
    created.context.classifier = {
      name: "broken",
      classify: () => Promise.reject(new Error("no model")),
    };

    const response = await post(created.url, encodeJpeg(noise(320, 240, 13)));

    assert.equal(response.status, 201);
    const body = (await response.json()) as { classified: boolean };
    assert.equal(body.classified, false);
    assert.equal(created.context.store.size, 1, "the capture is still recorded");
  });

  test("still ingests with no classifier at all", async () => {
    const created = await harness();
    created.context.classifier = null;

    const response = await post(created.url, encodeJpeg(noise(320, 240, 17)));

    assert.equal(response.status, 201);
    assert.equal((await response.json() as { classified: boolean }).classified, false);
    assert.equal(created.context.store.size, 1);
  });
});

describe("auth", () => {
  test("rejects a missing or wrong token and accepts the right one", async () => {
    const { url } = await harness({ BIRDOE_TOKEN: "s3cret" });
    const jpeg = encodeJpeg(noise(160, 120, 21));

    assert.equal((await post(url, jpeg)).status, 401);
    assert.equal((await post(url, jpeg, { "x-device-token": "wrong" })).status, 401);
    assert.equal((await post(url, jpeg, { "x-device-token": "s3cret" })).status, 201);
  });
});

describe("save modes", () => {
  test("'all' keeps every frame, 'birds' keeps only bird sightings", async () => {
    const all = await harness({ BIRDOE_SAVE_MODE: "all" });
    const frame = encodeJpeg(noise(320, 240, 23));
    await post(all.url, frame);
    const repeated = (await (await post(all.url, frame)).json()) as { stored: boolean };
    assert.equal(repeated.stored, true, "save mode 'all' keeps even a still frame");

    const birds = await harness({ BIRDOE_SAVE_MODE: "birds" });
    birds.classifier.result = { isBird: false, birdScore: 0.01, species: null };
    const rejected = (await (await post(birds.url, frame)).json()) as { stored: boolean };
    assert.equal(rejected.stored, false, "save mode 'birds' drops a frame with no bird");
  });
});

describe("read API", () => {
  test("lists detections, filters birds and serves the image", async () => {
    const { url, classifier } = await harness();
    classifier.result = { isBird: true, species: "Magpie" };
    await post(url, encodeJpeg(noise(320, 240, 29)));

    const list = (await (await fetch(`${url}/api/detections`)).json()) as {
      total: number;
      records: Array<{ imagePath: string | null; thumbPath: string | null }>;
    };
    assert.equal(list.total, 1);

    const birdsOnly = (await (await fetch(`${url}/api/detections?birds=1&species=magpie`)).json()) as {
      total: number;
    };
    assert.equal(birdsOnly.total, 1);

    const imagePath = list.records[0]?.imagePath;
    assert.ok(imagePath);
    const image = await fetch(`${url}/captures/${imagePath}`);
    assert.equal(image.status, 200);
    assert.equal(image.headers.get("content-type"), "image/jpeg");
    assert.ok(Number(image.headers.get("content-length")) > 0);
  });

  test("refuses to serve files outside the captures directory", async () => {
    const { url } = await harness();

    const traversal = await fetch(`${url}/captures/..%2F..%2Fpackage.json`);
    assert.equal(traversal.status, 400);

    const nonJpeg = await fetch(`${url}/captures/2026-08-13/box/notes.txt`);
    assert.equal(nonJpeg.status, 400);

    const missing = await fetch(`${url}/captures/2026-08-13/box/nope.jpg`);
    assert.equal(missing.status, 404);
  });

  test("summarises stats", async () => {
    const { url, classifier } = await harness();
    classifier.result = { isBird: true, species: "Goldfinch" };
    await post(url, encodeJpeg(noise(320, 240, 31)));

    const stats = (await (await fetch(`${url}/api/stats`)).json()) as {
      total: number;
      birds: number;
      species: Array<{ species: string }>;
      devices: Array<{ device: string }>;
    };

    assert.equal(stats.total, 1);
    assert.equal(stats.birds, 1);
    assert.equal(stats.species[0]?.species, "Goldfinch");
    assert.equal(stats.devices[0]?.device, "box-1");
  });

  test("reports classifier state on /health", async () => {
    const { url } = await harness();
    const health = (await (await fetch(`${url}/health`)).json()) as {
      ok: boolean;
      classifier: { enabled: boolean; model?: string };
    };

    assert.equal(health.ok, true);
    assert.equal(health.classifier.enabled, true);
    assert.equal(health.classifier.model, "fake");
  });

  test("serves the gallery and 404s unknown routes as JSON", async () => {
    const { url } = await harness();

    const page = await fetch(`${url}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /birdoe/);

    const missing = await fetch(`${url}/nope`);
    assert.equal(missing.status, 404);
    assert.match(missing.headers.get("content-type") ?? "", /json/);
  });
});
