/**
 * Turn the box's own captures into a labelled image dataset.
 *
 * There is no public dataset of ESP32-CAM bird photos — the published bird
 * datasets are all DSLR-quality (see the README). Your own captures are the
 * only images that actually match this camera's optics, angle, lighting, and
 * compression artefacts, which is exactly what a model needs to see to work
 * here. This turns them into a training set.
 *
 *   npm run export-dataset -- ./dataset
 *   npm run export-dataset -- ./dataset --min-confidence 0.7 --birds-only
 *
 * Output is the standard folder-per-class layout that every training pipeline
 * reads (Keras, PyTorch ImageFolder, Edge Impulse, Roboflow):
 *
 *   dataset/
 *     European_robin/2026-08-13T09-41-07-812Z-a1b2c3d4.jpg
 *     Eurasian_magpie/...
 *     _unlabelled/...        (kept unless --birds-only)
 *     manifest.csv           (path, species, confidence, provider, device, at)
 */
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import { DetectionStore } from "../src/store/detections.js";
import { MANIFEST_HEADER, classFolder, manifestRow, shouldExport } from "../src/store/dataset.js";

interface Options {
  outputDir: string;
  minConfidence: number;
  birdsOnly: boolean;
  since: string | undefined;
  device: string | undefined;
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
    if (name === "birds-only") flags.set(name, "1");
    else flags.set(name, argv[++i] ?? "");
  }

  const outputDir = positional[0];
  if (!outputDir) {
    throw new Error(
      "usage: npm run export-dataset -- <output-dir> [--min-confidence 0.6] [--birds-only] [--since ISO] [--device id]",
    );
  }

  return {
    outputDir: path.resolve(outputDir),
    minConfidence: Number(flags.get("min-confidence") ?? 0),
    birdsOnly: flags.has("birds-only"),
    since: flags.get("since"),
    device: flags.get("device"),
  };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const config = loadConfig();

  const store = new DetectionStore(config.detectionsFile);
  await store.load();

  const { records } = store.query({
    device: options.device,
    since: options.since,
    limit: 1000000,
  });

  const selected = records.filter((record) => shouldExport(record, options));
  if (selected.length === 0) {
    console.error(`No captures matched. ${store.size} detection(s) in ${config.detectionsFile}.`);
    process.exit(1);
  }

  const perClass = new Map<string, number>();
  const rows = [MANIFEST_HEADER];
  let copied = 0;
  let failed = 0;

  for (const record of selected) {
    const folder = classFolder(record.classification?.species);
    const filename = path.basename(record.imagePath!);
    const relative = path.posix.join(folder, filename);

    try {
      await mkdir(path.join(options.outputDir, folder), { recursive: true });
      await copyFile(path.join(config.capturesDir, record.imagePath!), path.join(options.outputDir, relative));
    } catch {
      // A capture pruned by the retention sweep is expected — its row is still
      // in the log after the file is gone. Skip it rather than aborting.
      failed++;
      continue;
    }

    perClass.set(folder, (perClass.get(folder) ?? 0) + 1);
    copied++;
    rows.push(manifestRow(record, relative));
  }

  await writeFile(path.join(options.outputDir, "manifest.csv"), `${rows.join("\n")}\n`, "utf8");

  console.log(`Exported ${copied} image(s) to ${options.outputDir}\n`);
  for (const [folder, count] of [...perClass.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${String(count).padStart(6)}  ${folder}`);
  }
  if (failed > 0) console.log(`\n${failed} record(s) skipped — the image file is gone (pruned by retention).`);

  console.log("\nThe labels are the classifier's guesses, not ground truth — correct them before training.");
  console.log("A class with fewer than ~50 images is usually too small to learn from.");
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
