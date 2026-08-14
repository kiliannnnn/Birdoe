import type { AnthropicSettings, Classification, Classifier } from "../classifier.js";
import { type RasterImage, encodeJpeg, resize } from "../image.js";

/**
 * Species identification by Claude's vision.
 *
 * Slower and not free, but it names garden birds the ImageNet model has never
 * heard of, and it says why it is unsure instead of returning a confident
 * wrong label. Pair it with the motion gate — and ideally the hybrid provider —
 * so it only sees frames worth paying for.
 */

/**
 * Structured outputs guarantee this shape, so no defensive parsing of prose.
 *
 * Deliberately no `minimum`/`maximum` on the confidences: numeric constraints
 * are not part of the supported JSON Schema subset, so they are clamped below
 * instead.
 */
const RESULT_SCHEMA = {
  type: "object",
  properties: {
    birdPresent: {
      type: "boolean",
      description: "True if any bird is visible, even partially or out of focus.",
    },
    birdConfidence: {
      type: "number",
      description: "Confidence from 0 to 1 that a bird is present at all.",
    },
    species: {
      type: "string",
      description: "Common English name of the most likely species, or an empty string if unidentifiable.",
    },
    scientificName: {
      type: "string",
      description: "Binomial name, or an empty string if unidentifiable.",
    },
    speciesConfidence: {
      type: "number",
      description: "Confidence from 0 to 1 in that species specifically.",
    },
    alternatives: {
      type: "array",
      description: "Up to three other candidate species, most likely first.",
      items: {
        type: "object",
        properties: {
          species: { type: "string" },
          confidence: { type: "number" },
        },
        required: ["species", "confidence"],
        additionalProperties: false,
      },
    },
    notes: {
      type: "string",
      description: "One short sentence: the field marks you used, or why the frame was not identifiable.",
    },
  },
  required: [
    "birdPresent",
    "birdConfidence",
    "species",
    "scientificName",
    "speciesConfidence",
    "alternatives",
    "notes",
  ],
  additionalProperties: false,
} as const;

const SYSTEM_PROMPT = [
  "You identify birds in frames from a garden trail camera.",
  "",
  "The frames are small, often motion-blurred, and cropped around whatever moved,",
  "so a partial or distant bird is normal and still worth identifying.",
  "",
  "Judge bird presence and species separately: a frame can clearly show a bird you",
  "cannot pin to a species. Report the species confidence you actually hold — a",
  "well-calibrated 0.4 with the runner-ups listed is far more useful here than a",
  "confident guess, because these records get counted.",
  "",
  "Squirrels, cats, swaying branches, and shadows all trigger this camera. Say so",
  "plainly rather than reaching for the nearest bird.",
].join("\n");

interface RawResult {
  birdPresent: boolean;
  birdConfidence: number;
  species: string;
  scientificName: string;
  speciesConfidence: number;
  alternatives: Array<{ species: string; confidence: number }>;
  notes: string;
}

export async function createAnthropicClassifier(
  settings: AnthropicSettings,
  birdScoreThreshold: number,
): Promise<{ classifier: Classifier | null; reason: string | null }> {
  if (settings.apiKey === "") {
    return { classifier: null, reason: "ANTHROPIC_API_KEY is not set" };
  }

  let client: AnthropicClientLike;
  try {
    client = await (settings.loadClient ?? loadAnthropicClient)(settings.apiKey);
  } catch (error) {
    return { classifier: null, reason: `@anthropic-ai/sdk is not available: ${describe(error)}` };
  }

  return { classifier: new AnthropicClassifier(client, settings, birdScoreThreshold), reason: null };
}

class AnthropicClassifier implements Classifier {
  readonly name: string;

  readonly #client: AnthropicClientLike;
  readonly #settings: AnthropicSettings;
  readonly #threshold: number;

  constructor(client: AnthropicClientLike, settings: AnthropicSettings, threshold: number) {
    this.#client = client;
    this.#settings = settings;
    this.#threshold = threshold;
    this.name = settings.model;
  }

  async classify(image: RasterImage): Promise<Classification> {
    const startedAt = performance.now();

    const response = await this.#client.messages.create({
      model: this.#settings.model,
      max_tokens: 1024,
      system: SYSTEM_PROMPT,
      // Effort is the cost lever here: identifying a bird in a clear crop does
      // not need deep reasoning, and every frame pays for whatever is spent.
      output_config: {
        effort: this.#settings.effort,
        format: { type: "json_schema", schema: RESULT_SCHEMA },
      },
      messages: [
        {
          role: "user",
          content: [
            // The image goes first: it is what the question is about, and it
            // keeps the trailing text closest to the answer.
            {
              type: "image",
              source: { type: "base64", media_type: "image/jpeg", data: this.#encode(image) },
            },
            { type: "text", text: this.#question() },
          ],
        },
      ],
    });

    if (response.stop_reason === "refusal") {
      throw new Error(`model declined the frame (${response.stop_details?.category ?? "no category"})`);
    }
    if (response.stop_reason === "max_tokens") {
      throw new Error("response hit max_tokens before the JSON was complete");
    }

    const text = response.content.find((block) => block.type === "text")?.text;
    if (!text) throw new Error("model returned no text block");

    // Structured outputs guarantee schema-valid JSON, so a parse failure here
    // means something upstream changed rather than a model slip.
    const raw = JSON.parse(text) as RawResult;
    return this.#toClassification(raw, Math.round(performance.now() - startedAt));
  }

  /**
   * Downscale before sending. The crop is already tight around the subject, and
   * image tokens dominate the cost of a frame — a 768px crop is plenty to
   * identify a bird and a fraction of the price of a full-resolution one.
   */
  #encode(image: RasterImage): string {
    const longest = Math.max(image.width, image.height);
    const limit = this.#settings.maxImagePx;
    const scaled =
      longest <= limit
        ? image
        : resize(
            image,
            Math.max(1, Math.round((image.width / longest) * limit)),
            Math.max(1, Math.round((image.height / longest) * limit)),
          );

    return Buffer.from(encodeJpeg(scaled, 85)).toString("base64");
  }

  #question(): string {
    const region = this.#settings.regionHint.trim();
    return region === ""
      ? "What is in this frame?"
      : `What is in this frame? The camera is in ${region} — prefer species that actually occur there.`;
  }

  #toClassification(raw: RawResult, durationMs: number): Classification {
    const birdScore = clamp01(raw.birdConfidence);
    const species = raw.species.trim();
    const scientific = raw.scientificName.trim();

    return {
      provider: "anthropic",
      model: this.#settings.model,
      birdScore,
      // Thresholded server-side so every provider means the same thing by
      // "isBird", rather than each model applying its own bar.
      isBird: birdScore >= this.#threshold,
      species: species === "" ? null : species,
      speciesConfidence: clamp01(raw.speciesConfidence),
      scientificName: scientific === "" ? null : scientific,
      top: [
        ...(species === "" ? [] : [{ label: species, confidence: clamp01(raw.speciesConfidence) }]),
        ...raw.alternatives
          .filter((entry) => entry.species.trim() !== "")
          .map((entry) => ({ label: entry.species.trim(), confidence: clamp01(entry.confidence) })),
      ].slice(0, 5),
      notes: raw.notes.trim() === "" ? null : raw.notes.trim(),
      durationMs,
    };
  }
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

async function loadAnthropicClient(apiKey: string): Promise<AnthropicClientLike> {
  // Imported lazily so a box running the local model pays neither the startup
  // cost nor a hard dependency on the SDK being installed.
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  return new Anthropic({ apiKey }) as unknown as AnthropicClientLike;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The slice of the SDK this provider uses. Declaring it structurally keeps the
 * fake client in the tests honest — it has to satisfy the same shape the real
 * call site uses.
 */
export interface AnthropicClientLike {
  messages: {
    create(params: Record<string, unknown>): Promise<{
      stop_reason?: string | null;
      stop_details?: { category?: string | null } | null;
      content: Array<{ type: string; text?: string }>;
    }>;
  };
}
