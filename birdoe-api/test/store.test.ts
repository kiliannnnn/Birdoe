import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import { encodeJpeg } from "../src/pipeline/image.js";
import { pruneCaptures, resolveCapturePath, sanitizeDeviceId, saveCapture } from "../src/store/captures.js";
import { DetectionStore, type DetectionRecord } from "../src/store/detections.js";

async function tempDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), "birdoe-test-"));
}

function record(overrides: Partial<DetectionRecord> = {}): DetectionRecord {
  return {
    id: "abc123",
    at: "2026-08-13T10:00:00.000Z",
    device: "box-1",
    bytes: 1234,
    width: 800,
    height: 600,
    motion: { changedRatio: 0.05, box: null, triggered: true },
    classification: null,
    imagePath: null,
    thumbPath: null,
    telemetry: { rssi: -60, freeHeap: 120000, batteryMv: null, uptimeMs: 5000, firmware: "2.0.0" },
    ...overrides,
  };
}

function bird(species: string, at: string, device = "box-1"): DetectionRecord {
  return record({
    at,
    device,
    id: `${species}-${at}`,
    classification: {
      provider: "test",
      model: "test",
      birdScore: 0.9,
      isBird: true,
      species,
      speciesConfidence: 0.8,
      top: [{ label: species, confidence: 0.8 }],
      durationMs: 10,
    },
  });
}

describe("sanitizeDeviceId", () => {
  test("strips path separators and other unsafe characters", () => {
    assert.equal(sanitizeDeviceId("../../etc/passwd"), "______etc_passwd");
    assert.equal(sanitizeDeviceId("box-1_A"), "box-1_A");
  });

  test("falls back to 'unknown' for an empty id", () => {
    assert.equal(sanitizeDeviceId(""), "unknown");
    assert.equal(sanitizeDeviceId("!!!"), "___");
  });
});

describe("resolveCapturePath", () => {
  test("resolves a normal path", () => {
    const resolved = resolveCapturePath("/data/captures", "2026-08-13/box-1/frame.jpg");
    assert.equal(resolved, path.resolve("/data/captures/2026-08-13/box-1/frame.jpg"));
  });

  test("refuses to escape the captures directory", () => {
    assert.equal(resolveCapturePath("/data/captures", "../../etc/passwd"), null);
    assert.equal(resolveCapturePath("/data/captures", "a/../../../etc/passwd"), null);
    assert.equal(resolveCapturePath("/data/captures", "/etc/passwd"), null);
    assert.equal(resolveCapturePath("/data/captures", ""), null);
  });
});

describe("saveCapture", () => {
  test("writes the frame and a thumbnail under date/device", async () => {
    const dir = await tempDir();
    const jpeg = encodeJpeg({ width: 640, height: 480, channels: 3, data: new Uint8Array(640 * 480 * 3).fill(120) });
    const decoded = { width: 640, height: 480, channels: 3, data: new Uint8Array(640 * 480 * 3).fill(120) };

    const stored = await saveCapture({
      capturesDir: dir,
      device: "box-1",
      at: new Date("2026-08-13T10:20:30.400Z"),
      id: "deadbeef",
      jpeg,
      decoded,
    });

    assert.equal(stored.imagePath, "2026-08-13/box-1/2026-08-13T10-20-30-400Z-deadbeef.jpg");
    assert.equal(stored.thumbPath, "2026-08-13/box-1/thumbs/2026-08-13T10-20-30-400Z-deadbeef.jpg");

    const written = await readFile(path.join(dir, stored.imagePath));
    assert.deepEqual(new Uint8Array(written), jpeg);

    // The thumbnail must actually be smaller than the frame it came from.
    const thumb = await readFile(path.join(dir, stored.thumbPath!));
    assert.ok(thumb.length < written.length, `${thumb.length} should be under ${written.length}`);
  });

  test("keeps a hostile device id inside the captures directory", async () => {
    const dir = await tempDir();
    const jpeg = encodeJpeg({ width: 8, height: 8, channels: 3, data: new Uint8Array(8 * 8 * 3) });

    const stored = await saveCapture({
      capturesDir: dir,
      device: "../../../etc",
      at: new Date("2026-08-13T10:00:00.000Z"),
      id: "x",
      jpeg,
    });

    assert.ok(!stored.imagePath.includes(".."));
    assert.equal(stored.thumbPath, null); // no decoded frame supplied
    await readFile(path.join(dir, stored.imagePath)); // throws if it landed elsewhere
  });
});

describe("pruneCaptures", () => {
  test("removes only day folders past the retention window", async () => {
    const dir = await tempDir();
    for (const day of ["2026-08-01", "2026-08-12", "2026-08-13"]) {
      await mkdir(path.join(dir, day), { recursive: true });
    }
    await mkdir(path.join(dir, "not-a-date"), { recursive: true });

    const removed = await pruneCaptures(dir, 5, new Date("2026-08-13T12:00:00.000Z"));

    assert.deepEqual(removed, ["2026-08-01"]);
    const left = (await readdir(dir)).sort();
    assert.deepEqual(left, ["2026-08-12", "2026-08-13", "not-a-date"]);
  });

  test("does nothing when retention is disabled or the folder is missing", async () => {
    const dir = await tempDir();
    assert.deepEqual(await pruneCaptures(dir, 0), []);
    assert.deepEqual(await pruneCaptures(path.join(dir, "nope"), 5), []);
  });
});

describe("DetectionStore", () => {
  test("appends and reloads from disk", async () => {
    const file = path.join(await tempDir(), "nested", "detections.jsonl");
    const store = new DetectionStore(file);
    await store.load();

    await store.append(record({ id: "one" }));
    await store.append(record({ id: "two" }));
    await store.flush();

    const reloaded = new DetectionStore(file);
    await reloaded.load();
    assert.equal(reloaded.size, 2);
    assert.equal(reloaded.query().records[0]?.id, "two"); // newest first
  });

  test("starts clean when the file does not exist", async () => {
    const store = new DetectionStore(path.join(await tempDir(), "missing.jsonl"));
    await store.load();
    assert.equal(store.size, 0);
  });

  test("skips a truncated final line instead of failing to start", async () => {
    const file = path.join(await tempDir(), "detections.jsonl");
    await writeFile(file, `${JSON.stringify(record())}\n{"id":"trunc`, "utf8");

    const store = new DetectionStore(file);
    await store.load();
    assert.equal(store.size, 1);
  });

  test("filters by device, species, birds and time", async () => {
    const store = new DetectionStore(path.join(await tempDir(), "d.jsonl"));
    await store.load();

    await store.append(record({ id: "plain", at: "2026-08-13T09:00:00.000Z" }));
    await store.append(bird("Robin", "2026-08-13T10:00:00.000Z"));
    await store.append(bird("Magpie", "2026-08-13T11:00:00.000Z", "box-2"));

    assert.equal(store.query({ birdsOnly: true }).total, 2);
    assert.equal(store.query({ device: "box-2" }).total, 1);
    assert.equal(store.query({ species: "robin" }).total, 1, "species match is case-insensitive");
    assert.equal(store.query({ since: "2026-08-13T10:30:00.000Z" }).total, 1);
    assert.equal(store.query({ until: "2026-08-13T09:30:00.000Z" }).total, 1);
  });

  test("paginates newest first", async () => {
    const store = new DetectionStore(path.join(await tempDir(), "d.jsonl"));
    await store.load();
    for (let i = 0; i < 5; i++) {
      await store.append(record({ id: `r${i}`, at: `2026-08-13T1${i}:00:00.000Z` }));
    }

    const page = store.query({ limit: 2, offset: 1 });
    assert.equal(page.total, 5);
    assert.deepEqual(
      page.records.map((entry) => entry.id),
      ["r3", "r2"],
    );
  });

  test("summarises devices and species", async () => {
    const store = new DetectionStore(path.join(await tempDir(), "d.jsonl"));
    await store.load();

    await store.append(bird("Robin", "2026-08-13T10:00:00.000Z"));
    await store.append(bird("Robin", "2026-08-13T12:00:00.000Z"));
    await store.append(bird("Magpie", "2026-08-13T11:00:00.000Z", "box-2"));
    await store.append(record({ id: "plain" }));

    const stats = store.stats();
    assert.equal(stats.total, 4);
    assert.equal(stats.birds, 3);
    assert.deepEqual(stats.species[0], { species: "Robin", count: 2, lastSeen: "2026-08-13T12:00:00.000Z" });
    assert.equal(stats.devices.find((entry) => entry.device === "box-2")?.count, 1);
  });

  test("prunes old rows and rewrites the file", async () => {
    const file = path.join(await tempDir(), "d.jsonl");
    const store = new DetectionStore(file);
    await store.load();

    await store.append(record({ id: "old", at: "2026-07-01T10:00:00.000Z" }));
    await store.append(record({ id: "new", at: "2026-08-13T10:00:00.000Z" }));

    const dropped = await store.pruneBefore("2026-08-01T00:00:00.000Z");

    assert.equal(dropped, 1);
    assert.equal(store.size, 1);
    const onDisk = await readFile(file, "utf8");
    assert.ok(!onDisk.includes('"old"'));
    assert.ok(onDisk.includes('"new"'));
  });
});
