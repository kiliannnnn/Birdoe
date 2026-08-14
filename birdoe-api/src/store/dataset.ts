import type { DetectionRecord } from "./detections.js";

/**
 * Pure helpers behind `npm run export-dataset`.
 *
 * They live here rather than in the script so they can be tested without
 * importing a module whose top level parses argv and exits the process.
 */

export interface ExportFilter {
  /** Minimum species confidence to keep. Only applies with `birdsOnly`. */
  minConfidence: number;
  /** Drop everything the classifier did not call a bird. */
  birdsOnly: boolean;
}

/**
 * `European robin` -> `European_robin`.
 *
 * Unicode-aware so a German or French common name survives intact instead of
 * collapsing to underscores. Every training pipeline reads the folder name as
 * the class label, so it has to be both safe and readable.
 */
export function classFolder(species: string | null | undefined): string {
  const cleaned = (species ?? "")
    .trim()
    .replace(/[^\p{L}\p{N}]+/gu, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned === "" ? "_unlabelled" : cleaned;
}

/** True when the record still has an image on disk and clears the requested bar. */
export function shouldExport(record: DetectionRecord, filter: ExportFilter): boolean {
  if (!record.imagePath) return false;
  if (!filter.birdsOnly) return true;
  if (!record.classification?.isBird) return false;
  return record.classification.speciesConfidence >= filter.minConfidence;
}

/** RFC 4180 escaping — species names contain commas often enough to matter. */
export function csvCell(value: string | number | null | undefined): string {
  const text = value === null || value === undefined ? "" : String(value);
  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export const MANIFEST_HEADER = "path,species,scientific_name,confidence,provider,device,captured_at";

/** One manifest row for a record, paired with its path inside the dataset. */
export function manifestRow(record: DetectionRecord, relativePath: string): string {
  return [
    relativePath,
    record.classification?.species ?? "",
    record.classification?.scientificName ?? "",
    record.classification?.speciesConfidence ?? "",
    record.classification?.provider ?? "",
    record.device,
    record.at,
  ]
    .map(csvCell)
    .join(",");
}
