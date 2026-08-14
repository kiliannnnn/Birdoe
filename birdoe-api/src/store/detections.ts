import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Rect } from "../pipeline/image.js";

export interface DetectionTelemetry {
  rssi: number | null;
  freeHeap: number | null;
  batteryMv: number | null;
  uptimeMs: number | null;
  firmware: string | null;
}

export interface DetectionRecord {
  id: string;
  /** ISO 8601, server clock — the ESP32 has no reliable time source. */
  at: string;
  device: string;
  bytes: number;
  width: number;
  height: number;

  motion: {
    changedRatio: number;
    box: Rect | null;
    triggered: boolean;
  };

  classification: {
    /** "onnx", "anthropic", or "hybrid". */
    provider: string;
    model: string;
    birdScore: number;
    isBird: boolean;
    species: string | null;
    speciesConfidence: number;
    scientificName?: string | null;
    top: Array<{ label: string; confidence: number }>;
    /** One line of provider commentary, when it offers any. */
    notes?: string | null;
    durationMs: number;
  } | null;

  /** Paths relative to the captures directory, null when the frame was not kept. */
  imagePath: string | null;
  thumbPath: string | null;

  telemetry: DetectionTelemetry;
}

export interface DetectionQuery {
  device?: string;
  species?: string;
  birdsOnly?: boolean;
  since?: string;
  until?: string;
  limit?: number;
  offset?: number;
}

export interface DetectionStats {
  total: number;
  birds: number;
  devices: Array<{ device: string; count: number; lastSeen: string }>;
  species: Array<{ species: string; count: number; lastSeen: string }>;
}

/**
 * Append-only JSONL log with an in-memory index.
 *
 * A bird box produces a few thousand rows a month, so this beats pulling in a
 * database: the file is greppable, survives a kill -9 mid-write with at most one
 * truncated line, and needs no native build on a Raspberry Pi.
 */
export class DetectionStore {
  readonly #file: string;
  #records: DetectionRecord[] = [];
  /** Serialises appends so concurrent uploads cannot interleave a line. */
  #writes: Promise<unknown> = Promise.resolve();

  constructor(file: string) {
    this.#file = file;
  }

  async load(): Promise<void> {
    let text: string;
    try {
      text = await readFile(this.#file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.#records = [];
        return;
      }
      throw error;
    }

    this.#records = [];
    let skipped = 0;

    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (trimmed === "") continue;
      try {
        this.#records.push(JSON.parse(trimmed) as DetectionRecord);
      } catch {
        // A partially written last line after an unclean shutdown. Drop it
        // rather than refusing to start.
        skipped++;
      }
    }

    if (skipped > 0) console.warn(`[store] skipped ${skipped} unparseable line(s) in ${this.#file}`);
  }

  async append(record: DetectionRecord): Promise<void> {
    this.#records.push(record);

    const write = this.#writes.then(async () => {
      await mkdir(path.dirname(this.#file), { recursive: true });
      await appendFile(this.#file, `${JSON.stringify(record)}\n`, "utf8");
    });

    this.#writes = write.catch((error: unknown) => {
      console.error("[store] failed to persist detection:", error);
    });

    return write;
  }

  /** Newest first. */
  query(query: DetectionQuery = {}): { total: number; records: DetectionRecord[] } {
    const species = query.species?.toLowerCase();

    const matched = this.#records.filter((record) => {
      if (query.device && record.device !== query.device) return false;
      if (query.birdsOnly && !record.classification?.isBird) return false;
      if (species && record.classification?.species?.toLowerCase() !== species) return false;
      if (query.since && record.at < query.since) return false;
      if (query.until && record.at > query.until) return false;
      return true;
    });

    const offset = Math.max(0, query.offset ?? 0);
    const limit = Math.max(0, Math.min(query.limit ?? 100, 1000));

    return {
      total: matched.length,
      records: matched.slice().reverse().slice(offset, offset + limit),
    };
  }

  stats(): DetectionStats {
    const devices = new Map<string, { count: number; lastSeen: string }>();
    const species = new Map<string, { count: number; lastSeen: string }>();
    let birds = 0;

    for (const record of this.#records) {
      bump(devices, record.device, record.at);

      if (record.classification?.isBird) {
        birds++;
        if (record.classification.species) bump(species, record.classification.species, record.at);
      }
    }

    return {
      total: this.#records.length,
      birds,
      devices: toSortedList(devices, "device"),
      species: toSortedList(species, "species"),
    };
  }

  /** Drop records older than the cutoff and rewrite the file. */
  async pruneBefore(cutoffIso: string): Promise<number> {
    const kept = this.#records.filter((record) => record.at >= cutoffIso);
    const dropped = this.#records.length - kept.length;
    if (dropped === 0) return 0;

    this.#records = kept;
    const write = this.#writes.then(async () => {
      await mkdir(path.dirname(this.#file), { recursive: true });
      await writeFile(this.#file, kept.map((record) => `${JSON.stringify(record)}\n`).join(""), "utf8");
    });
    this.#writes = write.catch(() => undefined);
    await write;

    return dropped;
  }

  get size(): number {
    return this.#records.length;
  }

  /** Resolves once every queued append has hit disk. */
  async flush(): Promise<void> {
    await this.#writes;
  }
}

function bump(map: Map<string, { count: number; lastSeen: string }>, key: string, at: string): void {
  const existing = map.get(key);
  if (existing) {
    existing.count++;
    if (at > existing.lastSeen) existing.lastSeen = at;
  } else {
    map.set(key, { count: 1, lastSeen: at });
  }
}

function toSortedList<K extends string>(
  map: Map<string, { count: number; lastSeen: string }>,
  key: K,
): Array<{ count: number; lastSeen: string } & Record<K, string>> {
  return [...map.entries()]
    .map(([name, value]) => ({ [key]: name, ...value }) as { count: number; lastSeen: string } & Record<K, string>)
    .sort((a, b) => b.count - a.count);
}
