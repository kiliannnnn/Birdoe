import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  type AnthropicClientLike,
  type AnthropicSettings,
  type Classification,
  type Classifier,
  createClassifier,
} from "../src/pipeline/classifier.js";
import { decodeJpeg, type RasterImage } from "../src/pipeline/image.js";
import { createHybridClassifier } from "../src/pipeline/providers/hybrid.js";

function frame(rgb: [number, number, number] = [120, 90, 60], size = 1200): RasterImage {
  const data = new Uint8Array(size * size * 3);
  for (let i = 0; i < size * size; i++) {
    data[i * 3] = rgb[0];
    data[i * 3 + 1] = rgb[1];
    data[i * 3 + 2] = rgb[2];
  }
  return { width: size, height: size, channels: 3, data };
}

interface FakeAnswer {
  birdPresent?: boolean;
  birdConfidence?: number;
  species?: string;
  scientificName?: string;
  speciesConfidence?: number;
  alternatives?: Array<{ species: string; confidence: number }>;
  notes?: string;
}

/** Stands in for the SDK. Records the request so the payload can be asserted on. */
function fakeClient(
  answer: FakeAnswer = {},
  options: { stopReason?: string; text?: string; throws?: Error } = {},
): { client: AnthropicClientLike; requests: Array<Record<string, unknown>> } {
  const requests: Array<Record<string, unknown>> = [];

  const body = {
    birdPresent: true,
    birdConfidence: 0.9,
    species: "European robin",
    scientificName: "Erithacus rubecula",
    speciesConfidence: 0.8,
    alternatives: [{ species: "Dunnock", confidence: 0.1 }],
    notes: "Orange breast and upright stance.",
    ...answer,
  };

  return {
    requests,
    client: {
      messages: {
        create: async (params) => {
          requests.push(params);
          if (options.throws) throw options.throws;
          return {
            stop_reason: options.stopReason ?? "end_turn",
            stop_details: options.stopReason === "refusal" ? { category: "test" } : null,
            content: [{ type: "text", text: options.text ?? JSON.stringify(body) }],
          };
        },
      },
    },
  };
}

const settings = (overrides: Partial<AnthropicSettings> = {}): AnthropicSettings => ({
  apiKey: "test-key",
  model: "claude-opus-5",
  effort: "low",
  maxImagePx: 768,
  regionHint: "",
  ...overrides,
});

async function anthropicClassifier(
  answer?: FakeAnswer,
  options: { stopReason?: string; text?: string; threshold?: number; settings?: Partial<AnthropicSettings> } = {},
) {
  const fake = fakeClient(answer, { stopReason: options.stopReason, text: options.text });
  const { classifier, reason } = await createClassifier({
    provider: "anthropic",
    birdScoreThreshold: options.threshold ?? 0.25,
    modelPath: "/unused",
    manifestPath: "/unused",
    hybridEscalateScore: 0.05,
    anthropic: settings({ ...options.settings, loadClient: async () => fake.client }),
  });

  assert.ok(classifier, `expected a classifier, got: ${reason}`);
  return { classifier, requests: fake.requests, reason };
}

describe("provider selection", () => {
  test("'none' returns no classifier and says why", async () => {
    const result = await createClassifier({
      provider: "none",
      birdScoreThreshold: 0.25,
      modelPath: "/unused",
      manifestPath: "/unused",
      hybridEscalateScore: 0.05,
      anthropic: settings(),
    });

    assert.equal(result.classifier, null);
    assert.match(result.reason, /disabled/);
  });

  test("'anthropic' without an API key reports it rather than throwing", async () => {
    const result = await createClassifier({
      provider: "anthropic",
      birdScoreThreshold: 0.25,
      modelPath: "/unused",
      manifestPath: "/unused",
      hybridEscalateScore: 0.05,
      anthropic: settings({ apiKey: "" }),
    });

    assert.equal(result.classifier, null);
    assert.match(result.reason, /ANTHROPIC_API_KEY is not set/);
  });

  test("'hybrid' refuses to start on one leg", async () => {
    const fake = fakeClient();
    const result = await createClassifier({
      provider: "hybrid",
      birdScoreThreshold: 0.25,
      // No local model on disk — hybrid must fail loudly rather than quietly
      // becoming a cloud-only box that costs money on every frame.
      modelPath: "/nowhere/model.onnx",
      manifestPath: "/nowhere/manifest.json",
      hybridEscalateScore: 0.05,
      anthropic: settings({ loadClient: async () => fake.client }),
    });

    assert.equal(result.classifier, null);
    assert.match(result.reason, /hybrid needs the local model/);
  });
});

describe("anthropic classifier", () => {
  test("maps the model's answer onto a Classification", async () => {
    const { classifier } = await anthropicClassifier();
    const result = await classifier.classify(frame());

    assert.equal(result.provider, "anthropic");
    assert.equal(result.model, "claude-opus-5");
    assert.equal(result.species, "European robin");
    assert.equal(result.scientificName, "Erithacus rubecula");
    assert.equal(result.speciesConfidence, 0.8);
    assert.equal(result.birdScore, 0.9);
    assert.equal(result.isBird, true);
    assert.match(result.notes ?? "", /Orange breast/);
    assert.deepEqual(
      result.top.map((entry) => entry.label),
      ["European robin", "Dunnock"],
    );
  });

  test("applies the server-side bird threshold, not the model's boolean", async () => {
    // The model says a bird is present; the operator's threshold says that
    // confidence is not enough. Every provider has to mean the same thing by
    // isBird, so the threshold wins.
    const { classifier } = await anthropicClassifier(
      { birdPresent: true, birdConfidence: 0.3 },
      { threshold: 0.5 },
    );

    const result = await classifier.classify(frame());
    assert.equal(result.birdScore, 0.3);
    assert.equal(result.isBird, false);
  });

  test("reports an empty species as null rather than an empty string", async () => {
    const { classifier } = await anthropicClassifier({
      birdConfidence: 0.05,
      species: "",
      scientificName: "",
      speciesConfidence: 0,
      alternatives: [],
      notes: "A grey squirrel on the feeder pole.",
    });

    const result = await classifier.classify(frame());
    assert.equal(result.species, null);
    assert.equal(result.scientificName, null);
    assert.equal(result.isBird, false);
    assert.deepEqual(result.top, []);
    assert.match(result.notes ?? "", /squirrel/);
  });

  test("clamps out-of-range confidences", async () => {
    const { classifier } = await anthropicClassifier({ birdConfidence: 1.4, speciesConfidence: -0.2 });
    const result = await classifier.classify(frame());

    assert.equal(result.birdScore, 1);
    assert.equal(result.speciesConfidence, 0);
  });

  test("sends the image before the text, as JPEG, downscaled to the configured size", async () => {
    const { classifier, requests } = await anthropicClassifier(undefined, { settings: { maxImagePx: 256 } });
    await classifier.classify(frame([200, 30, 30], 1200));

    const content = (requests[0]?.messages as Array<{ content: Array<Record<string, never>> }>)[0]?.content;
    assert.ok(content);
    assert.equal(content[0]?.type, "image");
    assert.equal(content[1]?.type, "text");

    const source = content[0]?.source as unknown as { media_type: string; data: string };
    assert.equal(source.media_type, "image/jpeg");

    // Decode what was actually sent: a 1200px frame must arrive at 256px, or
    // the cost control is not doing anything.
    const decoded = decodeJpeg(Buffer.from(source.data, "base64"));
    assert.equal(Math.max(decoded.width, decoded.height), 256);
  });

  test("does not upscale a crop that is already small", async () => {
    const { classifier, requests } = await anthropicClassifier(undefined, { settings: { maxImagePx: 768 } });
    await classifier.classify(frame([10, 10, 10], 96));

    const content = (requests[0]?.messages as Array<{ content: Array<Record<string, never>> }>)[0]?.content;
    const source = content?.[0]?.source as unknown as { data: string };
    const decoded = decodeJpeg(Buffer.from(source.data, "base64"));
    assert.equal(decoded.width, 96);
  });

  test("passes the region hint and effort through", async () => {
    const { classifier, requests } = await anthropicClassifier(undefined, {
      settings: { regionHint: "Western Europe", effort: "medium" },
    });
    await classifier.classify(frame());

    const request = requests[0]!;
    const content = (request.messages as Array<{ content: Array<{ type: string; text?: string }> }>)[0]?.content;
    assert.match(content?.[1]?.text ?? "", /Western Europe/);
    assert.equal((request.output_config as { effort: string }).effort, "medium");
    assert.equal((request.output_config as { format: { type: string } }).format.type, "json_schema");
  });

  test("surfaces a refusal and a truncated response as errors", async () => {
    const refusing = await anthropicClassifier(undefined, { stopReason: "refusal" });
    await assert.rejects(refusing.classifier.classify(frame()), /declined the frame/);

    const truncated = await anthropicClassifier(undefined, { stopReason: "max_tokens" });
    await assert.rejects(truncated.classifier.classify(frame()), /max_tokens/);
  });
});

describe("hybrid classifier", () => {
  function stub(name: string, result: Partial<Classification>, onCall?: () => void): Classifier {
    return {
      name,
      classify: async () => {
        onCall?.();
        return {
          provider: name,
          model: name,
          birdScore: 0,
          isBird: false,
          species: null,
          speciesConfidence: 0,
          top: [],
          durationMs: 1,
          ...result,
        };
      },
    };
  }

  test("skips the cloud call when the local model sees nothing bird-shaped", async () => {
    let cloudCalls = 0;
    const hybrid = createHybridClassifier({
      local: stub("local", { birdScore: 0.01 }),
      cloud: stub("cloud", { birdScore: 0.9, species: "Robin" }, () => cloudCalls++),
      escalateScore: 0.05,
      birdScoreThreshold: 0.25,
    });

    const result = await hybrid.classify(frame());

    assert.equal(cloudCalls, 0, "an empty frame must not cost money");
    assert.equal(result.provider, "hybrid");
    assert.equal(result.isBird, false);
    assert.match(result.notes ?? "", /not escalated/);
  });

  test("escalates a maybe-bird and returns the cloud verdict", async () => {
    let cloudCalls = 0;
    const hybrid = createHybridClassifier({
      // Below the bird threshold but above the escalate score: exactly the case
      // the local model is bad at and the cloud model should decide.
      local: stub("local", { birdScore: 0.08, species: "Junco" }),
      cloud: stub("cloud", { birdScore: 0.95, isBird: true, species: "Eurasian blue tit" }, () => cloudCalls++),
      escalateScore: 0.05,
      birdScoreThreshold: 0.25,
    });

    const result = await hybrid.classify(frame());

    assert.equal(cloudCalls, 1);
    assert.equal(result.provider, "hybrid");
    assert.equal(result.species, "Eurasian blue tit");
    assert.equal(result.isBird, true);
    assert.match(result.model, /local → cloud/);
  });

  test("keeps the local result when the cloud call fails", async () => {
    const hybrid = createHybridClassifier({
      local: stub("local", { birdScore: 0.4, species: "Robin" }),
      cloud: {
        name: "cloud",
        classify: () => Promise.reject(new Error("rate limited")),
      },
      escalateScore: 0.05,
      birdScoreThreshold: 0.25,
    });

    const result = await hybrid.classify(frame());

    assert.equal(result.species, "Robin", "an API outage must not lose the capture");
    assert.equal(result.isBird, true);
    assert.match(result.notes ?? "", /cloud pass failed: rate limited/);
  });

  test("sums both timings when it escalates", async () => {
    const hybrid = createHybridClassifier({
      local: stub("local", { birdScore: 0.5, durationMs: 12 }),
      cloud: stub("cloud", { birdScore: 0.9, durationMs: 800 }),
      escalateScore: 0.05,
      birdScoreThreshold: 0.25,
    });

    assert.equal((await hybrid.classify(frame())).durationMs, 812);
  });
});
