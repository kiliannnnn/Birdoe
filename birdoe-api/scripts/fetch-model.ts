/**
 * Downloads the default ONNX classifier and its label list into models/.
 *
 * Run with `npm run fetch-model`. Both files are gitignored — model weights do
 * not belong in a git repository.
 */
import { mkdir, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const modelsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "models");

const MODEL_URL =
  process.env.BIRDOE_MODEL_URL ??
  "https://github.com/onnx/models/raw/main/validated/vision/classification/mobilenet/model/mobilenetv2-12.onnx";

const LABELS_URL =
  process.env.BIRDOE_LABELS_URL ??
  "https://raw.githubusercontent.com/onnx/models/main/validated/vision/classification/synset.txt";

async function download(url: string, destination: string): Promise<void> {
  const name = path.basename(destination);

  try {
    const existing = await stat(destination);
    if (existing.size > 0) {
      console.log(`  ${name} already present (${mb(existing.size)}), skipping`);
      return;
    }
  } catch {
    // Not there yet — carry on and fetch it.
  }

  console.log(`  fetching ${name} from ${url}`);
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok) {
    throw new Error(`${response.status} ${response.statusText}`);
  }

  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length === 0) throw new Error("server returned an empty body");

  // Write to a temp name first so an interrupted download never leaves a
  // half-written file that later looks like a valid model.
  const temporary = `${destination}.part`;
  await writeFile(temporary, bytes);
  await rename(temporary, destination);
  console.log(`  saved ${name} (${mb(bytes.length)})`);
}

/**
 * The ImageNet synset file is `n01530575 brambling, Fringilla montifringilla`.
 * The loader wants one readable label per line, index = line number.
 */
function normalizeSynset(text: string): string {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((line) => {
      const withoutId = line.replace(/^n\d{8}\s+/, "");
      return (withoutId.split(",")[0] ?? withoutId).trim();
    })
    .join("\n");
}

function mb(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

async function main(): Promise<void> {
  await mkdir(modelsDir, { recursive: true });
  console.log(`Fetching model files into ${modelsDir}`);

  await download(MODEL_URL, path.join(modelsDir, "model.onnx"));

  const labelsPath = path.join(modelsDir, "labels.txt");
  try {
    await stat(labelsPath);
    console.log("  labels.txt already present, skipping");
  } catch {
    console.log(`  fetching labels from ${LABELS_URL}`);
    const response = await fetch(LABELS_URL, { redirect: "follow" });
    if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
    await writeFile(labelsPath, normalizeSynset(await response.text()), "utf8");
    console.log("  saved labels.txt");
  }

  console.log("\nDone. Start the server with `npm run dev`.");
  console.log("To use a different classifier, drop its .onnx in models/ and edit models/manifest.json.");
}

main().catch((error: unknown) => {
  console.error(`\nDownload failed: ${error instanceof Error ? error.message : String(error)}`);
  console.error(
    [
      "",
      "Fetch the files by hand instead:",
      `  1. Save the model as ${path.join(modelsDir, "model.onnx")}`,
      `     ${MODEL_URL}`,
      `  2. Save one label per line as ${path.join(modelsDir, "labels.txt")}`,
      `     ${LABELS_URL} (strip the leading nXXXXXXXX id from each line)`,
      "",
      "Or point the server at any other classifier with BIRDOE_MODEL_PATH and a matching models/manifest.json.",
    ].join("\n"),
  );
  process.exit(1);
});
