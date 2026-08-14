import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { loadConfig } from "../src/config.js";
import { classFolder, csvCell, manifestRow, shouldExport } from "../src/store/dataset.js";
import type { DetectionRecord } from "../src/store/detections.js";

const env = (overrides: Record<string, string> = {}): NodeJS.ProcessEnv => overrides as NodeJS.ProcessEnv;

describe("classifier provider setting", () => {
  test("defaults to the local model", () => {
    assert.equal(loadConfig(env()).classifierProvider, "onnx");
  });

  test("accepts each provider, case-insensitively", () => {
    for (const provider of ["onnx", "anthropic", "hybrid", "none"]) {
      assert.equal(loadConfig(env({ BIRDOE_CLASSIFIER_PROVIDER: provider })).classifierProvider, provider);
      assert.equal(
        loadConfig(env({ BIRDOE_CLASSIFIER_PROVIDER: provider.toUpperCase() })).classifierProvider,
        provider,
      );
    }
  });

  test("rejects an unknown provider with a message naming the valid ones", () => {
    assert.throws(
      () => loadConfig(env({ BIRDOE_CLASSIFIER_PROVIDER: "gpt" })),
      /BIRDOE_CLASSIFIER_PROVIDER must be one of onnx\|anthropic\|hybrid\|none/,
    );
  });

  test("honours the old enabled flag as a kill switch", () => {
    // An existing .env from before providers existed must keep working.
    assert.equal(
      loadConfig(env({ BIRDOE_CLASSIFIER_ENABLED: "false", BIRDOE_CLASSIFIER_PROVIDER: "anthropic" }))
        .classifierProvider,
      "none",
    );
    assert.equal(
      loadConfig(env({ BIRDOE_CLASSIFIER_ENABLED: "true", BIRDOE_CLASSIFIER_PROVIDER: "anthropic" }))
        .classifierProvider,
      "anthropic",
    );
  });
});

describe("anthropic settings", () => {
  test("defaults to Claude Opus 5 at low effort with a 768px crop", () => {
    const config = loadConfig(env());
    assert.equal(config.anthropicModel, "claude-opus-5");
    assert.equal(config.anthropicEffort, "low");
    assert.equal(config.anthropicMaxImagePx, 768);
    assert.equal(config.anthropicApiKey, "");
    assert.equal(config.anthropicRegionHint, "");
  });

  test("reads the key from the standard environment variable", () => {
    assert.equal(loadConfig(env({ ANTHROPIC_API_KEY: "sk-ant-test" })).anthropicApiKey, "sk-ant-test");
  });

  test("takes overrides for model, effort, crop size and region", () => {
    const config = loadConfig(
      env({
        BIRDOE_ANTHROPIC_MODEL: "claude-haiku-4-5",
        BIRDOE_ANTHROPIC_EFFORT: "medium",
        BIRDOE_ANTHROPIC_MAX_IMAGE_PX: "512",
        BIRDOE_REGION_HINT: "Western Europe",
        BIRDOE_HYBRID_ESCALATE_SCORE: "0.2",
      }),
    );

    assert.equal(config.anthropicModel, "claude-haiku-4-5");
    assert.equal(config.anthropicEffort, "medium");
    assert.equal(config.anthropicMaxImagePx, 512);
    assert.equal(config.anthropicRegionHint, "Western Europe");
    assert.equal(config.hybridEscalateScore, 0.2);
  });
});

describe("general config", () => {
  test("rejects a non-numeric number", () => {
    assert.throws(() => loadConfig(env({ PORT: "http" })), /PORT must be a number/);
  });

  test("rejects an unknown save mode", () => {
    assert.throws(() => loadConfig(env({ BIRDOE_SAVE_MODE: "some" })), /BIRDOE_SAVE_MODE must be one of/);
  });
});

describe("dataset export helpers", () => {
  test("turns a species into a filesystem-safe class folder", () => {
    assert.equal(classFolder("European robin"), "European_robin");
    assert.equal(classFolder("Chickadee / tit"), "Chickadee_tit");
    assert.equal(classFolder("Grus grus (crane)"), "Grus_grus_crane");
    assert.equal(classFolder("Rotkehlchen"), "Rotkehlchen");
  });

  test("falls back to _unlabelled for a missing species", () => {
    assert.equal(classFolder(null), "_unlabelled");
    assert.equal(classFolder(""), "_unlabelled");
    assert.equal(classFolder("   "), "_unlabelled");
    assert.equal(classFolder("!!!"), "_unlabelled");
  });

  test("exports only records that still have an image", () => {
    const base = { imagePath: "2026-08-13/box/a.jpg", classification: null } as unknown as DetectionRecord;
    assert.equal(shouldExport(base, { minConfidence: 0, birdsOnly: false }), true);
    assert.equal(
      shouldExport({ ...base, imagePath: null } as DetectionRecord, { minConfidence: 0, birdsOnly: false }),
      false,
    );
  });

  test("--birds-only honours the confidence floor", () => {
    const record = {
      imagePath: "2026-08-13/box/a.jpg",
      classification: { isBird: true, speciesConfidence: 0.5 },
    } as unknown as DetectionRecord;

    assert.equal(shouldExport(record, { minConfidence: 0.4, birdsOnly: true }), true);
    assert.equal(shouldExport(record, { minConfidence: 0.8, birdsOnly: true }), false);
    assert.equal(shouldExport(record, { minConfidence: 0.8, birdsOnly: false }), true, "the floor is birds-only");
  });
});

describe("dataset manifest", () => {
  test("quotes cells containing commas or quotes", () => {
    assert.equal(csvCell("Robin"), "Robin");
    assert.equal(csvCell("Chickadee, tit"), '"Chickadee, tit"');
    assert.equal(csvCell('say "hi"'), '"say ""hi"""');
    assert.equal(csvCell(null), "");
    assert.equal(csvCell(0.85), "0.85");
  });

  test("builds a row from a record", () => {
    const record = {
      device: "box-1",
      at: "2026-08-13T10:00:00.000Z",
      classification: {
        species: "European robin",
        scientificName: "Erithacus rubecula",
        speciesConfidence: 0.82,
        provider: "anthropic",
      },
    } as unknown as DetectionRecord;

    assert.equal(
      manifestRow(record, "European_robin/a.jpg"),
      "European_robin/a.jpg,European robin,Erithacus rubecula,0.82,anthropic,box-1,2026-08-13T10:00:00.000Z",
    );
  });

  test("leaves unclassified columns empty rather than writing 'null'", () => {
    const record = {
      device: "box-1",
      at: "2026-08-13T10:00:00.000Z",
      classification: null,
    } as unknown as DetectionRecord;

    assert.equal(manifestRow(record, "_unlabelled/a.jpg"), "_unlabelled/a.jpg,,,,,box-1,2026-08-13T10:00:00.000Z");
  });
});
