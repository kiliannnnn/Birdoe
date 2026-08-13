/**
 * POST a folder of JPEGs at a running birdoe-api, and print what it made of
 * them.
 *
 * Two uses: check the server and classifier work before any hardware is
 * involved, and tune BIRDOE_MOTION_THRESHOLD against real frames pulled off the
 * box. Ordering is by filename, so a folder of consecutive captures replays as
 * the camera saw it.
 *
 *   npm run replay -- ./photos
 *   npm run replay -- ./captures/2026-08-13/birdoe-01 --delay 200
 *   npm run replay -- ./photos --force        # score every frame, skip the motion gate
 */
import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";

interface Options {
  target: string;
  url: string;
  device: string;
  token: string;
  delayMs: number;
  force: boolean;
}

function parseArgs(argv: string[]): Options {
  const positional: string[] = [];
  const flags = new Map<string, string>();

  for (let i = 0; i < argv.length; i++) {
    const argument = argv[i] ?? "";
    if (!argument.startsWith("--")) {
      positional.push(argument);
      continue;
    }
    const name = argument.slice(2);
    // Boolean flags take no value; everything else consumes the next argument.
    if (name === "force") {
      flags.set(name, "1");
    } else {
      flags.set(name, argv[++i] ?? "");
    }
  }

  const target = positional[0];
  if (!target) {
    throw new Error("usage: npm run replay -- <folder-or-file> [--url ...] [--device ...] [--delay ms] [--force]");
  }

  return {
    target,
    url: flags.get("url") ?? "http://localhost:3000/capture",
    device: flags.get("device") ?? "replay",
    token: flags.get("token") ?? process.env.BIRDOE_TOKEN ?? "",
    delayMs: Number(flags.get("delay") ?? 0),
    force: flags.has("force"),
  };
}

async function collectImages(target: string): Promise<string[]> {
  const info = await stat(target);
  if (info.isFile()) return [target];

  const entries = await readdir(target, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && /\.jpe?g$/i.test(entry.name))
    .map((entry) => path.join(target, entry.name))
    .sort();
}

interface CaptureResponse {
  motion?: { changedRatio?: number; triggered?: boolean };
  classified?: boolean;
  bird?: boolean;
  species?: string | null;
  confidence?: number | null;
  stored?: boolean;
  error?: string;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const files = await collectImages(options.target);

  if (files.length === 0) {
    console.error(`No .jpg files found in ${options.target}`);
    process.exit(1);
  }

  await warnIfClassifierOff(options.url);

  console.log(`Replaying ${files.length} frame(s) to ${options.url} as device "${options.device}"\n`);
  console.log(`${"frame".padEnd(38)} ${"motion".padStart(8)}  ${"bird".padStart(5)}  species`);
  console.log("-".repeat(80));

  let birds = 0;
  let failures = 0;

  for (const file of files) {
    const body = await readFile(file);
    const headers: Record<string, string> = {
      "content-type": "image/jpeg",
      "x-device": options.device,
    };
    if (options.token) headers["x-device-token"] = options.token;
    if (options.force) headers["x-force"] = "1";

    const name = path.basename(file).slice(0, 37).padEnd(38);

    try {
      const response = await fetch(options.url, { method: "POST", headers, body });
      const result = (await response.json()) as CaptureResponse;

      if (!response.ok) {
        failures++;
        console.log(`${name} ${String(response.status).padStart(8)}  ${"—".padStart(5)}  ${result.error ?? ""}`);
      } else {
        if (result.bird) birds++;
        const motion = `${((result.motion?.changedRatio ?? 0) * 100).toFixed(2)}%`;
        const flag = result.motion?.triggered ? "*" : " ";
        const species = result.classified
          ? `${result.species ?? "—"}${result.confidence ? ` (${(result.confidence * 100).toFixed(0)}%)` : ""}`
          : "not classified";
        console.log(`${name} ${motion.padStart(7)}${flag} ${(result.bird ? "yes" : "no").padStart(5)}  ${species}`);
      }
    } catch (error) {
      failures++;
      console.log(`${name} ${"—".padStart(8)}  ${"—".padStart(5)}  ${describe(error)}`);
    }

    if (options.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
  }

  console.log("-".repeat(80));
  console.log(`${files.length} frame(s), ${birds} bird sighting(s), ${failures} failure(s)`);
  console.log("\n* = motion gate triggered. Tune BIRDOE_MOTION_THRESHOLD against the motion column.");

  if (failures > 0) process.exitCode = 1;
}

/**
 * Without this, a run against a server with no model prints "not classified"
 * on every row and looks like the motion gate rejected everything.
 */
async function warnIfClassifierOff(captureUrl: string): Promise<void> {
  try {
    const health = new URL(captureUrl);
    health.pathname = "/health";

    const response = await fetch(health, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) return;

    const body = (await response.json()) as { classifier?: { enabled?: boolean }; classifierStatus?: string };
    if (body.classifier?.enabled === false) {
      console.warn(`Warning: the classifier is off (${body.classifierStatus ?? "unknown"}).`);
      console.warn("Frames will be ingested but not identified. Run `npm run fetch-model` first.\n");
    }
  } catch {
    // Only a courtesy check — let the capture POSTs report real problems.
  }
}

function describe(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("fetch failed") ? "connection refused — is the server running?" : message;
}

main().catch((error: unknown) => {
  console.error(describe(error));
  process.exit(1);
});
