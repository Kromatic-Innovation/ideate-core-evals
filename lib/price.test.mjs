// price.test.mjs — tests for the read-time pricer (issue #7).
//
// Hermetic: no network, no filesystem beyond this repo's own source files,
// no dependency on node_modules (proven by running with node_modules moved
// aside -- see the PR description's hermetic-proof transcript). Every test
// constructs its own rows and rate tables rather than reading the real
// ledger, so the suite is deterministic and fast.

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { costRow } from "./accounting.mjs";
import {
  RATE_TABLE,
  BATCH_DISCOUNT_BY_MODEL,
  OPENAI_PRICE_VERIFICATION,
  ANTHROPIC_PRICE_VERIFICATION,
  GEMINI_PRICE_VERIFICATION,
  XAI_PRICE_VERIFICATION,
  priceRow,
  priceRows,
  repriceRows,
  runnerPriceGrid,
  providerOf,
  isNonProviderModel,
  priceRowByProvider,
  priceRowsByProvider,
  LEGACY_PRICING_REGIME_FALLBACK,
  EFFORT_OUTPUT_MULTIPLIER,
  UNCALIBRATED_HIGH_FACTOR,
  priceJudgeLeg,
} from "./price.mjs";

// ── AC: "Every rate entry carries a source URL and a date" ──────────────────
describe("RATE_TABLE — every entry carries a source and a date", () => {
  test("every RATE_TABLE entry has a non-empty `source` and `date`", () => {
    const entries = Object.entries(RATE_TABLE);
    assert.ok(entries.length > 0, "RATE_TABLE must not be empty");
    for (const [model, entry] of entries) {
      assert.equal(typeof entry.source, "string", `${model}.source must be a string`);
      assert.ok(entry.source.length > 0, `${model}.source must be non-empty`);
      assert.equal(typeof entry.date, "string", `${model}.date must be a string`);
      assert.match(entry.date, /^\d{4}-\d{2}-\d{2}$/, `${model}.date must be an ISO date`);
    }
  });

  test("covers every model id that appears in arms.config.json's slots", async () => {
    // Read arms.config.json the same way a caller would -- via import
    // assertion-free dynamic read, since this is a .mjs test and the repo
    // targets Node 20 (import assertions for JSON are not universally
    // stable pre-22) -- read + JSON.parse keeps this test portable.
    const fs = await import("node:fs");
    const path = await import("node:path");
    const armsPath = path.default.join(import.meta.dirname, "..", "arms.config.json");
    const arms = JSON.parse(fs.default.readFileSync(armsPath, "utf8"));

    const modelIdsInUse = new Set();
    for (const arm of Object.values(arms.arms)) {
      for (const slot of arm.slots || []) {
        modelIdsInUse.add(slot.model);
      }
    }

    const missing = [...modelIdsInUse].filter((id) => !(id in RATE_TABLE));
    assert.deepEqual(missing, [], `RATE_TABLE is missing an entry for: ${missing.join(", ")}`);
  });

  test("covers every model id in evals/judge/config.mjs's JUDGE_MODELS (issue #45 SHOULD item)", async () => {
    // JUDGE_MODELS isn't a generation-arm slot, so the arms.config.json
    // coverage test above doesn't see it -- without this, a judge model
    // could silently price at $0 (missingRate) forever.
    const { JUDGE_MODELS } = await import("../evals/judge/config.mjs");
    const modelIdsInUse = [...JUDGE_MODELS.anthropic, ...JUDGE_MODELS.openai];
    const missing = modelIdsInUse.filter((id) => !(id in RATE_TABLE));
    assert.deepEqual(missing, [], `RATE_TABLE is missing an entry for judge model(s): ${missing.join(", ")}`);
  });

  test("covers the Voyage-4-lite embedder even though no arm references it directly", () => {
    // Embeddings aren't a panel-arm model slot, but the pre-registration
    // requires the pricer to cover them (§8.1's Voyage-4-lite row).
    assert.ok("voyage-4-lite" in RATE_TABLE);
    assert.equal(RATE_TABLE["voyage-4-lite"].out, 0, "embeddings have no output-token price");
  });

  test("OpenAI rates are marked verified, with the check recorded in OPENAI_PRICE_VERIFICATION", () => {
    // #22: the arm slots now carry the real OpenAI ids directly, so RATE_TABLE
    // keys ARE the model ids (gpt-5.6-terra / gpt-5.6-sol) -- no placeholder.
    assert.equal(RATE_TABLE["gpt-5.6-terra"].verified, true);
    assert.equal(RATE_TABLE["gpt-5.6-sol"].verified, true);
    assert.match(OPENAI_PRICE_VERIFICATION.resolvedUrl, /^https:\/\/.*openai\.com/);
    assert.match(OPENAI_PRICE_VERIFICATION.checkedAt, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(OPENAI_PRICE_VERIFICATION.batchDiscountFound, 0.5);
    // Every verified OpenAI row's rate must appear, verbatim, in the raw fetch
    // record keyed by the SAME model id -- catches a table/record drift bug
    // where someone hand-edits RATE_TABLE without updating the verification log.
    const found = OPENAI_PRICE_VERIFICATION.modelsFoundUsdPerMTok;
    for (const id of ["gpt-5.6-terra", "gpt-5.6-sol"]) {
      const entry = RATE_TABLE[id];
      assert.deepEqual(found[id], { in: entry.in, out: entry.out }, `${id} rate must match the verification record`);
    }
  });
});

// ── AC: "Re-pricing an existing ledger with a changed table produces
//        different totals WITHOUT re-running anything" ────────────────────
describe("re-pricing with a changed rate table", () => {
  const rows = [
    costRow({
      cellKey: "arm=D|brief=biz-01|rep=0|cfg=abc123",
      timestamp: "2026-07-15T00:00:00Z",
      billing_mode: "api",
      model: "claude-opus-5",
      input_tokens: 1_000_000,
      output_tokens: 1_000_000,
    }),
    costRow({
      cellKey: "arm=G|brief=biz-02|rep=0|cfg=abc123",
      timestamp: "2026-07-15T00:00:00Z",
      billing_mode: "api",
      tokens_by_model: {
        "claude-haiku-4-5": { input_tokens: 500_000, output_tokens: 200_000 },
        "gpt-5.6-terra": { input_tokens: 300_000, output_tokens: 100_000 },
      },
    }),
  ];

  test("same rows, table A vs table B, produce different totals — no re-run", () => {
    const tableA = RATE_TABLE;
    // Table B: an arbitrary, deliberately different rate change (a
    // hypothetical future price cut) touching every model the fixture rows
    // reference, so the diff is unambiguous.
    const tableB = {
      "claude-opus-5": { in: 1.0, out: 1.0, source: "test-table-b", date: "2099-01-01" },
      "claude-haiku-4-5": { in: 1.0, out: 1.0, source: "test-table-b", date: "2099-01-01" },
      "gpt-5.6-terra": { in: 1.0, out: 1.0, source: "test-table-b", date: "2099-01-01" },
    };

    const pricedA = priceRows(rows, tableA);
    const pricedB = repriceRows(rows, tableB);

    assert.notEqual(pricedA.totalUsd, pricedB.totalUsd);
    // The SAME rows object was passed to both -- proof that repricing reads
    // the rows, it doesn't mutate or require regenerating them.
    assert.equal(rows.length, 2);
    assert.equal(rows[0].model, "claude-opus-5");
  });

  test("repriceRows never mutates the input rows (pure function of its args)", () => {
    const before = JSON.stringify(rows);
    repriceRows(rows, { "claude-opus-5": { in: 999, out: 999, source: "x", date: "2020-01-01" } });
    const after = JSON.stringify(rows);
    assert.equal(before, after, "rows must be byte-identical after repricing");
  });

  test("changing only ONE model's rate changes only that model's contribution", () => {
    const base = priceRows(rows, RATE_TABLE).totalUsd;
    const bumped = {
      ...RATE_TABLE,
      "claude-opus-5": { ...RATE_TABLE["claude-opus-5"], in: RATE_TABLE["claude-opus-5"].in * 2 },
    };
    const after = priceRows(rows, bumped).totalUsd;
    assert.ok(after > base, "doubling opus input rate must raise the total");
  });
});

// ── AC: "Batch discount is visible in the breakdown" ─────────────────────────
describe("batch discount visibility", () => {
  const row = costRow({
    cellKey: "arm=D|brief=biz-01|rep=0|cfg=abc123",
    timestamp: "2026-07-15T00:00:00Z",
    billing_mode: "api",
    model: "claude-opus-5",
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
  });

  test("a batch figure shows the base and the discount factor separately, not just the final number", () => {
    const priced = priceRow(row, RATE_TABLE, { batch: true });
    const [entry] = priced.byModel;

    assert.ok("baseUsd" in entry, "baseUsd (pre-discount) must be present");
    assert.ok("batchDiscount" in entry, "batchDiscount (the factor) must be present");
    assert.ok("finalUsd" in entry, "finalUsd (post-discount) must be present");
    assert.equal(entry.batchApplied, true);
    assert.equal(entry.batchDiscount, 0.5, "Anthropic batch discount is -50% per §8.1");
    // finalUsd must actually be baseUsd * (1 - discount), not an
    // independently-computed number that happens to match by coincidence.
    assert.equal(entry.finalUsd, entry.baseUsd * (1 - entry.batchDiscount));
    assert.ok(entry.finalUsd < entry.baseUsd, "batch pricing must be cheaper than base");
  });

  test("non-batch pricing shows batchApplied: false and a zero discount, base === final", () => {
    const priced = priceRow(row, RATE_TABLE, { batch: false });
    const [entry] = priced.byModel;
    assert.equal(entry.batchApplied, false);
    assert.equal(entry.batchDiscount, 0);
    assert.equal(entry.finalUsd, entry.baseUsd);
  });

  test("the discount is NOT baked into RATE_TABLE's base in/out rates", () => {
    // If someone accidentally pre-applied -50% to the table itself, batch
    // and non-batch pricing of the same row would differ by a DIFFERENT
    // factor than the documented 0.5 -- this pins the base rate to the
    // pre-registration's published (non-discounted) $5/$25 for Opus 5.
    assert.equal(RATE_TABLE["claude-opus-5"].in, 5.0);
    assert.equal(RATE_TABLE["claude-opus-5"].out, 25.0);
  });

  test("Voyage's batch discount is -33%, not -50%, and that is visible per-row", () => {
    const voyageRow = costRow({
      cellKey: "arm=embed|brief=biz-01|rep=0|cfg=abc123",
      timestamp: "2026-07-15T00:00:00Z",
      billing_mode: "api",
      model: "voyage-4-lite",
      input_tokens: 1_000_000,
      output_tokens: null,
    });
    const priced = priceRow(voyageRow, RATE_TABLE, { batch: true });
    assert.ok(Math.abs(priced.byModel[0].batchDiscount - 1 / 3) < 1e-9);
  });

  test("BATCH_DISCOUNT_BY_MODEL covers every RATE_TABLE model", () => {
    const missing = Object.keys(RATE_TABLE).filter((m) => !(m in BATCH_DISCOUNT_BY_MODEL));
    assert.deepEqual(missing, []);
  });
});

// ── AC: billing regime is named for any figure ───────────────────────────────
describe("billing_mode naming — api vs subscription", () => {
  test("an api-mode row prices to cost_usd (real spend)", () => {
    const row = costRow({
      cellKey: "arm=D|brief=biz-01|rep=0|cfg=abc123",
      timestamp: "2026-07-15T00:00:00Z",
      billing_mode: "api",
      model: "claude-opus-5",
      input_tokens: 1000,
      output_tokens: 1000,
    });
    const priced = priceRow(row);
    assert.equal(priced.usd_field, "cost_usd");
    assert.equal(priced.billing_mode, "api");
  });

  test("a subscription-mode row prices to notional_usd, never cost_usd", () => {
    const row = costRow({
      cellKey: "arm=D|brief=biz-01|rep=1|cfg=abc123",
      timestamp: "2026-07-15T00:00:00Z",
      billing_mode: "subscription",
      model: "claude-opus-5",
      input_tokens: 1000,
      output_tokens: 1000,
    });
    const priced = priceRow(row);
    assert.equal(priced.usd_field, "notional_usd");
    assert.notEqual(priced.usd_field, "cost_usd");
  });

  test("priceRows sums api and subscription rows into SEPARATE totals", () => {
    const apiRow = costRow({
      cellKey: "k1", timestamp: "2026-07-15T00:00:00Z", billing_mode: "api",
      model: "claude-opus-5", input_tokens: 1_000_000, output_tokens: 0,
    });
    const subRow = costRow({
      cellKey: "k2", timestamp: "2026-07-15T00:00:00Z", billing_mode: "subscription",
      model: "claude-opus-5", input_tokens: 1_000_000, output_tokens: 0,
    });
    const { totalUsd, totalNotionalUsd } = priceRows([apiRow, subRow]);
    assert.equal(totalUsd, 5.0); // $5/MTok in, 1M tokens
    assert.equal(totalNotionalUsd, 5.0);
    // The two totals are tracked separately -- never silently combined into
    // one number that would misrepresent notional spend as real spend.
    assert.notEqual(totalUsd, totalUsd + totalNotionalUsd);
  });

  test("priceRows surfaces a missing rate loudly (hasMissingRate/missingRateModels), never as a silent $0 folded into totalUsd", () => {
    const row = costRow({
      cellKey: "k1", timestamp: "2026-07-15T00:00:00Z", billing_mode: "api",
      model: "no-such-model-in-the-table", input_tokens: 1_000_000, output_tokens: 0,
    });
    const priced = priceRows([row]);
    assert.equal(priced.totalUsd, 0);
    assert.equal(priced.hasMissingRate, true);
    assert.deepEqual(priced.missingRateModels, ["no-such-model-in-the-table"]);
  });

  test("priceRows reports hasMissingRate: false and an empty list when every model in the batch is priced", () => {
    const row = costRow({
      cellKey: "k1", timestamp: "2026-07-15T00:00:00Z", billing_mode: "api",
      model: "claude-opus-5", input_tokens: 1_000_000, output_tokens: 0,
    });
    const priced = priceRows([row]);
    assert.equal(priced.hasMissingRate, false);
    assert.deepEqual(priced.missingRateModels, []);
  });

  test("rejects a row with an invalid billing_mode", () => {
    assert.throws(
      () => priceRow({ cellKey: "k", timestamp: "2026-07-15T00:00:00Z", billing_mode: "bogus", model: "claude-opus-5" }),
      /billing_mode/,
    );
  });
});

// ── tokens_by_model (mixed-tier arms E/F/G) ──────────────────────────────────
describe("tokens_by_model — mixed-tier arms", () => {
  test("prices every model in tokens_by_model and sums them", () => {
    const row = costRow({
      cellKey: "arm=G|brief=biz-01|rep=0|cfg=abc123",
      timestamp: "2026-07-15T00:00:00Z",
      billing_mode: "api",
      tokens_by_model: {
        "claude-haiku-4-5": { input_tokens: 1_000_000, output_tokens: 0 },
        "claude-sonnet-5": { input_tokens: 0, output_tokens: 1_000_000 },
        "claude-opus-5": { input_tokens: 1_000_000, output_tokens: 0 },
        "gpt-5.6-terra": { input_tokens: 1_000_000, output_tokens: 0 },
        "gpt-5.6-sol": { input_tokens: 0, output_tokens: 1_000_000 },
      },
    });
    const priced = priceRow(row);
    assert.equal(priced.byModel.length, 5);
    const byModelId = Object.fromEntries(priced.byModel.map((m) => [m.model, m]));

    // haiku: 1M in @ $1/MTok = $1
    assert.ok(Math.abs(byModelId["claude-haiku-4-5"].finalUsd - 1.0) < 1e-9);
    // sonnet: 1M out — note timestamp is within the intro window
    // (through 2026-08-31), so this uses the $10/MTok intro OUT rate, not $15.
    assert.ok(Math.abs(byModelId["claude-sonnet-5"].finalUsd - 10.0) < 1e-9);
    // opus: 1M in @ $5/MTok = $5
    assert.ok(Math.abs(byModelId["claude-opus-5"].finalUsd - 5.0) < 1e-9);
    // openai mid: 1M in @ $2/MTok = $2
    assert.ok(Math.abs(byModelId["gpt-5.6-terra"].finalUsd - 2.0) < 1e-9);
    // openai large: 1M out @ $30/MTok = $30
    assert.ok(Math.abs(byModelId["gpt-5.6-sol"].finalUsd - 30.0) < 1e-9);

    const expectedTotal = 1.0 + 10.0 + 5.0 + 2.0 + 30.0;
    assert.ok(Math.abs(priced.total - expectedTotal) < 1e-6);
  });

  test("a row with neither model nor tokens_by_model throws (costRow already blocks this, defense in depth)", () => {
    assert.throws(
      () => priceRow({ cellKey: "k", timestamp: "2026-07-15T00:00:00Z", billing_mode: "api" }),
      /neither `model` nor `tokens_by_model`/,
    );
  });
});

// ── single-model rows ─────────────────────────────────────────────────────
describe("single-model rows", () => {
  test("prices input + output tokens at the model's base rate", () => {
    const row = costRow({
      cellKey: "arm=B|brief=biz-01|rep=0|cfg=abc123",
      timestamp: "2026-07-15T00:00:00Z",
      billing_mode: "api",
      model: "claude-haiku-4-5",
      input_tokens: 2_000_000,
      output_tokens: 1_000_000,
    });
    const priced = priceRow(row);
    // haiku: $1/MTok in, $5/MTok out -> 2*1 + 1*5 = $7
    assert.ok(Math.abs(priced.total - 7.0) < 1e-9);
  });

  test("cache_read_input_tokens and cache_creation_input_tokens are priced at the input rate", () => {
    const row = costRow({
      cellKey: "arm=B|brief=biz-01|rep=0|cfg=abc123",
      timestamp: "2026-07-15T00:00:00Z",
      billing_mode: "api",
      model: "claude-haiku-4-5",
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 500_000,
      cache_creation_input_tokens: 500_000,
    });
    const priced = priceRow(row);
    // 1M cache tokens total @ $1/MTok in = $1
    assert.ok(Math.abs(priced.total - 1.0) < 1e-9);
  });

  test("null token fields (present but no data) contribute $0, not an error", () => {
    const row = costRow({
      cellKey: "arm=B|brief=biz-01|rep=0|cfg=abc123",
      timestamp: "2026-07-15T00:00:00Z",
      billing_mode: "api",
      model: "claude-haiku-4-5",
      input_tokens: null,
      output_tokens: 1_000_000,
    });
    const priced = priceRow(row);
    assert.ok(Math.abs(priced.total - 5.0) < 1e-9); // just the $5 output charge
  });

  test("a model absent from the rate table is reported as missingRate, priced $0, and does not throw", () => {
    const row = { cellKey: "k", timestamp: "2026-07-15T00:00:00Z", billing_mode: "api", model: "claude-opus-99", input_tokens: 1000, output_tokens: 1000 };
    const priced = priceRow(row);
    assert.equal(priced.total, 0);
    assert.equal(priced.byModel[0].missingRate, true);
  });
});

// ── Sonnet 5 has ONE rate, and the dated-regime machinery still works ────────
//
// This block used to assert a $3/$15 standard rate with a $2/$10 intro window
// closing 2026-08-31. #143 established first-party that the announced
// increase was cancelled and $2/$10 is the standard price, so the window
// never existed as a rate CHANGE and the row now carries no regime at all.
// Two things therefore need covering, and they are different things: that
// Sonnet 5 prices at one rate on both sides of that former boundary, and that
// resolveBaseRate's dated-regime path still works for the next real one.
describe("claude-sonnet-5 rate (#143)", () => {
  const MTOK_ROW = (timestamp) =>
    costRow({
      cellKey: "k", timestamp, billing_mode: "api",
      model: "claude-sonnet-5", input_tokens: 1_000_000, output_tokens: 1_000_000,
    });

  test("prices $2/$10 per MTok on BOTH sides of the former 2026-08-31 boundary", () => {
    // The load-bearing assertion of the whole fix. A row dated after the old
    // cutoff is the one that was priced 50% high; a row dated before it is
    // the one a naive "just delete the intro rate" fix would have broken.
    for (const ts of ["2026-07-01T00:00:00Z", "2026-08-30T00:00:00Z", "2026-09-01T00:00:00Z", "2027-01-01T00:00:00Z"]) {
      const priced = priceRow(MTOK_ROW(ts));
      assert.ok(
        Math.abs(priced.total - (2.0 + 10.0)) < 1e-9,
        `claude-sonnet-5 must price $2 in / $10 out per MTok at ${ts}, got $${priced.total}`,
      );
    }
  });

  test("the pinned row carries no dated rate regime", () => {
    const entry = RATE_TABLE["claude-sonnet-5"];
    assert.equal(entry.introUntil, undefined, "a regime whose two sides are the same rate is a fiction, not history");
    assert.equal(entry.introRate, undefined);
    assert.equal(entry.in, 2.0);
    assert.equal(entry.out, 10.0);
  });

  test("resolveBaseRate's dated-regime path still applies, against an injected table", () => {
    // No LIVE row carries a regime any more, so this exercises the machinery
    // the way the straddle guards in runner.mjs do: with a fixture table.
    // Without this test, dropping Sonnet 5's regime would have quietly left
    // the whole date-window path uncovered.
    const fixture = {
      "model-with-a-real-rate-change": {
        in: 9.0, out: 90.0,
        introUntil: "2026-08-31",
        introRate: { in: 1.0, out: 10.0 },
        source: "fixture", date: "2026-09-08",
      },
    };
    const at = (timestamp) =>
      priceRow(
        costRow({
          cellKey: "k", timestamp, billing_mode: "api",
          model: "model-with-a-real-rate-change", input_tokens: 1_000_000, output_tokens: 1_000_000,
        }),
        fixture,
      ).total;
    assert.ok(Math.abs(at("2026-08-01T00:00:00Z") - 11.0) < 1e-9, "before the cutoff, the intro rate applies");
    assert.ok(Math.abs(at("2026-09-15T00:00:00Z") - 99.0) < 1e-9, "after it, the standard rate does");
  });

  test("pricing resolves the regime from the ROW's timestamp, never from wall-clock now", () => {
    const row = costRow({
      cellKey: "k", timestamp: "2026-07-01T00:00:00Z", billing_mode: "api",
      model: "claude-sonnet-5", input_tokens: 1_000_000, output_tokens: 0,
    });
    const first = priceRow(row).total;
    const second = priceRow(row).total;
    assert.equal(first, second);
    assert.ok(Math.abs(first - 2.0) < 1e-9);
  });
});

// ── The Anthropic rows agree with the check that produced them (#143) ────────
describe("ANTHROPIC_PRICE_VERIFICATION", () => {
  test("every Anthropic RATE_TABLE row matches the recorded first-party check", () => {
    // The failure #143 describes is a pinned rate drifting from its source
    // with nothing in the repo able to notice. This does not detect a rate
    // change at the vendor -- nothing offline can -- but it does stop the
    // table and its own verification record from disagreeing, which is how a
    // half-applied correction would look.
    const found = ANTHROPIC_PRICE_VERIFICATION.modelsFoundUsdPerMTok;
    for (const [model, entry] of Object.entries(RATE_TABLE)) {
      if (!model.startsWith("claude-")) continue;
      assert.ok(found[model], `RATE_TABLE has an Anthropic row '${model}' that the verification record does not cover`);
      assert.equal(entry.in, found[model].in, `${model} input rate disagrees with the verification record`);
      assert.equal(entry.out, found[model].out, `${model} output rate disagrees with the verification record`);
      assert.equal(entry.verified, true, `${model} was verified first-party and must say so`);
      assert.equal(entry.date, ANTHROPIC_PRICE_VERIFICATION.checkedAt, `${model}'s date must be the check date`);
    }
  });

  test("the record names the correction it was made for, and what it left alone", () => {
    const c = ANTHROPIC_PRICE_VERIFICATION.corrections.find((x) => x.model === "claude-sonnet-5");
    assert.ok(c, "the Sonnet 5 correction is the reason this record exists");
    assert.deepEqual({ in: c.now.in, out: c.now.out }, { in: 2.0, out: 10.0 });
    assert.equal(c.was.in, 3.0);
    assert.ok(ANTHROPIC_PRICE_VERIFICATION.notCovered.includes("voyage-4-lite"), "the one row this check did NOT cover stays named");
  });
});

// ── priceRows / batch predicate ──────────────────────────────────────────────
describe("priceRows batch option", () => {
  const rows = [
    costRow({ cellKey: "k1", timestamp: "2026-07-15T00:00:00Z", billing_mode: "api", model: "claude-opus-5", input_tokens: 1_000_000, output_tokens: 0 }),
    costRow({ cellKey: "k2", timestamp: "2026-07-15T00:00:00Z", billing_mode: "api", model: "claude-opus-5", input_tokens: 1_000_000, output_tokens: 0 }),
  ];

  test("a boolean batch flag applies uniformly to every row", () => {
    const { totalUsd } = priceRows(rows, RATE_TABLE, { batch: true });
    assert.ok(Math.abs(totalUsd - 5.0) < 1e-9); // 2 * $5/MTok * 0.5 batch discount = $5
  });

  test("a per-row predicate lets only SOME rows be discounted", () => {
    const { totalUsd, rows: priced } = priceRows(rows, RATE_TABLE, {
      batch: (row) => row.cellKey === "k1",
    });
    assert.equal(priced[0].byModel[0].batchApplied, true);
    assert.equal(priced[1].byModel[0].batchApplied, false);
    // k1: $5 * 0.5 = $2.5, k2: $5 (no discount) = total $7.5
    assert.ok(Math.abs(totalUsd - 7.5) < 1e-9);
  });
});

// ── issue #119: pricing_regime resolves the rate PER ROW ──────────────────
describe("pricing_regime -- per-row regime resolution (issue #119)", () => {
  const batchRow = costRow({
    cellKey: "k1", timestamp: "2026-07-15T00:00:00Z", billing_mode: "api",
    pricing_regime: "batch", model: "claude-opus-5", input_tokens: 1_000_000, output_tokens: 0,
  });
  const singleRow = costRow({
    cellKey: "k2", timestamp: "2026-07-15T00:00:00Z", billing_mode: "api",
    pricing_regime: "single", model: "claude-opus-5", input_tokens: 1_000_000, output_tokens: 0,
  });
  const legacyRow = costRow({
    cellKey: "k3", timestamp: "2026-07-15T00:00:00Z", billing_mode: "api",
    model: "claude-opus-5", input_tokens: 1_000_000, output_tokens: 0,
  });

  test("a row's own pricing_regime resolves the rate, regardless of the opts.batch fallback", () => {
    // batchRow says "batch" -- priced at half rate even though opts asks for
    // the single (full) rate; singleRow says "single" -- priced at full rate
    // even though opts asks for the batch (half) rate. The row's own fact
    // wins outright in both directions.
    const batchPriced = priceRow(batchRow, RATE_TABLE, { batch: false });
    assert.ok(Math.abs(batchPriced.total - 2.5) < 1e-9, "row says batch -> half rate, opts.batch is ignored");
    assert.equal(batchPriced.pricing_regime, "batch");
    assert.equal(batchPriced.pricedUnderFallback, false);

    const singlePriced = priceRow(singleRow, RATE_TABLE, { batch: true });
    assert.ok(Math.abs(singlePriced.total - 5.0) < 1e-9, "row says single -> full rate, opts.batch is ignored");
    assert.equal(singlePriced.pricing_regime, "single");
    assert.equal(singlePriced.pricedUnderFallback, false);
  });

  test("a legacy row (no pricing_regime) falls back to opts.batch, and is flagged pricedUnderFallback", () => {
    const priced = priceRow(legacyRow, RATE_TABLE, { batch: true });
    assert.ok(Math.abs(priced.total - 2.5) < 1e-9, "legacy row uses the FALLBACK, not its own (absent) fact");
    assert.equal(priced.pricedUnderFallback, true);
    assert.equal(priced.pricing_regime, "batch", "reports which regime the fallback actually resolved to");
  });

  test("priceRow's own default IS LEGACY_PRICING_REGIME_FALLBACK", () => {
    const priced = priceRow(legacyRow, RATE_TABLE);
    assert.equal(priced.pricing_regime, LEGACY_PRICING_REGIME_FALLBACK);
    assert.equal(LEGACY_PRICING_REGIME_FALLBACK, "single", "the reconciled default: never under-prices a legacy row");
  });

  test("priceRows counts legacyPricingRowCount and names the fallback used", () => {
    const { legacyPricingRowCount, legacyPricingFallbackRegime } = priceRows([batchRow, singleRow, legacyRow], RATE_TABLE, { batch: false });
    assert.equal(legacyPricingRowCount, 1, "only the legacy row is unaccounted-for by a recorded fact");
    assert.equal(legacyPricingFallbackRegime, "single");
  });

  test("priceRows reports zero legacy rows when every row carries its own regime", () => {
    const { legacyPricingRowCount } = priceRows([batchRow, singleRow], RATE_TABLE);
    assert.equal(legacyPricingRowCount, 0);
  });

  // ── The AC's own required proof: a mixed-regime store prices differently
  // from pricing it wholly as either single regime -- a single-regime store
  // would pass ANY implementation trivially, batch-blind or not. ──────────
  test("AC: a store holding BOTH regimes prices a total that differs from pricing it wholly as either regime", () => {
    const mixedStore = [batchRow, singleRow]; // one of each, same model/tokens/timestamp
    const mixedTotal = priceRows(mixedStore, RATE_TABLE).totalUsd; // per-row: $2.5 + $5.0 = $7.5

    // Pricing the SAME two rows wholly as batch (stripping their own facts,
    // simulating the pre-#119 store-wide-flag behaviour) or wholly as single:
    const strippedRows = mixedStore.map(({ pricing_regime, ...rest }) => rest);
    const whollyBatch = priceRows(strippedRows, RATE_TABLE, { batch: true }).totalUsd; // $2.5 + $2.5 = $5.0
    const whollySingle = priceRows(strippedRows, RATE_TABLE, { batch: false }).totalUsd; // $5.0 + $5.0 = $10.0

    assert.ok(Math.abs(mixedTotal - 7.5) < 1e-9);
    assert.notEqual(mixedTotal, whollyBatch);
    assert.notEqual(mixedTotal, whollySingle);
    // And the mixed-regime total sits strictly BETWEEN the two uniform
    // totals -- the direct, measurable signature of "priced at the wrong
    // rate for exactly one of the two regimes" this issue exists to fix.
    assert.ok(mixedTotal > whollyBatch && mixedTotal < whollySingle);
  });
});

// ── runnerPriceGrid adapter ───────────────────────────────────────────────────
describe("runnerPriceGrid — optional DI adapter for evals/harness/runner.mjs", () => {
  const arms = {
    D: { mode: "panel", slots: [{ persona: "p1", model: "claude-opus-5" }, { persona: "p2", model: "claude-opus-5" }] },
    A: { mode: "solo", slots: [{ persona: "solo", model: "claude-sonnet-5" }] },
  };

  test("prices a planned cell using this module's RATE_TABLE, batch-discounted by default", () => {
    const priceGrid = runnerPriceGrid();
    const { usd, breakdown } = priceGrid([{ key: "cell-1", armId: "D" }], arms);
    assert.equal(breakdown.length, 1);
    assert.ok(usd > 0);
  });

  test("throws loudly on an unknown arm (fail loud, not fail cheap)", () => {
    const priceGrid = runnerPriceGrid();
    assert.throws(() => priceGrid([{ key: "cell-1", armId: "Z" }], arms), /unknown arm/);
  });

  test("throws loudly on an arm with no slots", () => {
    const priceGrid = runnerPriceGrid();
    assert.throws(
      () => priceGrid([{ key: "cell-1", armId: "empty" }], { empty: { mode: "panel", slots: [] } }),
      /no model slots/,
    );
  });

  test("throws loudly on a model with no rate entry", () => {
    const priceGrid = runnerPriceGrid();
    const armsWithUnknownModel = { X: { mode: "solo", slots: [{ persona: "solo", model: "made-up-model" }] } };
    assert.throws(() => priceGrid([{ key: "cell-1", armId: "X" }], armsWithUnknownModel), /no rate for model/);
  });

  test("a swapped rate table changes the projection with no other code change", () => {
    const cheapTable = { "claude-opus-5": { in: 0.01, out: 0.01, source: "x", date: "2020-01-01" } };
    const priceGrid = runnerPriceGrid(cheapTable);
    const { usd } = priceGrid([{ key: "cell-1", armId: "D" }], arms);
    const { usd: standardUsd } = runnerPriceGrid()([{ key: "cell-1", armId: "D" }], arms);
    assert.ok(usd < standardUsd);
  });

  // ── issue #51: per-cell byProvider, built slot-by-slot ─────────────────────
  test("a single-provider cell's byProvider carries exactly one provider key, summing to the cell's usd", () => {
    const priceGrid = runnerPriceGrid();
    const { breakdown } = priceGrid([{ key: "cell-1", armId: "D" }], arms);
    assert.deepEqual(Object.keys(breakdown[0].byProvider), ["anthropic"]);
    assert.ok(Math.abs(breakdown[0].byProvider.anthropic - breakdown[0].usd) < 1e-9);
  });

  test("a cross-provider cell (arm G shape) splits byProvider slot-by-slot -- never flat-assigned to one provider", () => {
    const mixedArms = {
      G: {
        mode: "panel",
        slots: [
          { persona: "proposer_1", model: "claude-haiku-4-5" },
          { persona: "proposer_2", model: "claude-sonnet-5" },
          { persona: "proposer_3", model: "claude-opus-5" },
          { persona: "proposer_4", model: "gpt-5.6-terra" },
          { persona: "proposer_5", model: "gpt-5.6-sol" },
        ],
      },
    };
    const priceGrid = runnerPriceGrid();
    const { usd, breakdown } = priceGrid([{ key: "cell-g", armId: "G" }], mixedArms);
    const { anthropic, openai } = breakdown[0].byProvider;
    assert.ok(anthropic > 0, "the 3 Anthropic slots contribute a positive Anthropic share");
    assert.ok(openai > 0, "the 2 OpenAI slots contribute a positive OpenAI share");
    assert.ok(Math.abs(anthropic + openai - usd) < 1e-9, "the two provider shares sum to the cell's total");
  });

  // ── issue #63 (fix round): the judge term is OPT-IN, token-priced, batch-
  // aware, scales with candidate count, and fails loud on a missing rate ──
  test("with no judgeLegsFor supplied, the projection is byte-identical to before the judge term existed", () => {
    const withoutJudge = runnerPriceGrid()([{ key: "cell-1", armId: "D" }], arms);
    const withEmptyOpts = runnerPriceGrid(undefined, {})([{ key: "cell-1", armId: "D" }], arms);
    assert.deepEqual(withoutJudge, withEmptyOpts);
  });

  test("judgeLegsFor adds each returned leg's token-priced cost to EVERY planned cell, split by provider", () => {
    const noJudge = runnerPriceGrid()([{ key: "cell-1", armId: "D" }], arms);
    const legsFor = () => [
      { model: "claude-sonnet-4-6", provider: "anthropic", candidateCount: 30 },
      { model: "gpt-5.6-luna", provider: "openai", candidateCount: 30 },
    ];
    const withJudge = runnerPriceGrid(undefined, { judgeLegsFor: legsFor })([{ key: "cell-1", armId: "D" }], arms);
    assert.ok(withJudge.usd > noJudge.usd, "the pre-flight projection must price the planned judging on top of generation");
    assert.ok(withJudge.breakdown[0].byProvider.openai > 0, "an OpenAI judge leg contributes to the openai bucket even on an all-Anthropic generating arm (D)");
    assert.ok(withJudge.breakdown[0].byProvider.anthropic > noJudge.breakdown[0].byProvider.anthropic, "the Anthropic judge leg adds on top of D's own Anthropic generation cost");
  });

  test("an empty legs array from judgeLegsFor contributes nothing", () => {
    const noJudge = runnerPriceGrid()([{ key: "cell-1", armId: "D" }], arms);
    const withEmptyLegs = runnerPriceGrid(undefined, { judgeLegsFor: () => [] })([{ key: "cell-1", armId: "D" }], arms);
    assert.deepEqual(noJudge, withEmptyLegs);
  });

  // ── BLOCKING 1 (fix round): the judge term must apply the SAME batch
  // discount as generation -- the constant's own comment asserts the $43
  // total is already batched, so batch=false must project MORE, never the
  // same amount.
  test("the judge leg's own delta respects `batch` -- batch=false projects exactly 2x batch=true for a 50%-discount model, same as generation", () => {
    const legsFor = () => [{ model: "claude-sonnet-5", provider: "anthropic", candidateCount: 30 }];
    const priceGrid = runnerPriceGrid(undefined, { judgeLegsFor: legsFor });
    const genBatched = runnerPriceGrid()([{ key: "cell-1", armId: "D" }], arms, { batch: true }).usd;
    const genSingle = runnerPriceGrid()([{ key: "cell-1", armId: "D" }], arms, { batch: false }).usd;
    const batched = priceGrid([{ key: "cell-1", armId: "D" }], arms, { batch: true }).usd;
    const single = priceGrid([{ key: "cell-1", armId: "D" }], arms, { batch: false }).usd;
    const judgeDeltaBatched = batched - genBatched;
    const judgeDeltaSingle = single - genSingle;
    assert.ok(judgeDeltaSingle > judgeDeltaBatched, "the judge leg must be MORE expensive under batch=false");
    assert.ok(Math.abs(judgeDeltaSingle - judgeDeltaBatched * 2) < 1e-9, "batch=false must be exactly 2x batch=true for claude-sonnet-5's 50% discount");
  });

  test("the judge term scales with candidateCount -- doubling the estimated pool size doubles the judge delta", () => {
    const gen = runnerPriceGrid()([{ key: "cell-1", armId: "D" }], arms).usd;
    const with30 = runnerPriceGrid(undefined, { judgeLegsFor: () => [{ model: "claude-sonnet-5", provider: "anthropic", candidateCount: 30 }] })([{ key: "cell-1", armId: "D" }], arms).usd - gen;
    const with60 = runnerPriceGrid(undefined, { judgeLegsFor: () => [{ model: "claude-sonnet-5", provider: "anthropic", candidateCount: 60 }] })([{ key: "cell-1", armId: "D" }], arms).usd - gen;
    assert.ok(Math.abs(with60 - with30 * 2) < 1e-9, "a flat per-leg constant would make this delta identical regardless of candidateCount");
  });

  test("the judge term prices different judge models at different rates -- an Opus judge costs more than a Haiku judge for the same candidateCount", () => {
    const gen = runnerPriceGrid()([{ key: "cell-1", armId: "D" }], arms).usd;
    const withOpus = runnerPriceGrid(undefined, { judgeLegsFor: () => [{ model: "claude-opus-5", provider: "anthropic", candidateCount: 30 }] })([{ key: "cell-1", armId: "D" }], arms).usd - gen;
    const withHaiku = runnerPriceGrid(undefined, { judgeLegsFor: () => [{ model: "claude-haiku-4-5", provider: "anthropic", candidateCount: 30 }] })([{ key: "cell-1", armId: "D" }], arms).usd - gen;
    assert.ok(withOpus > withHaiku, "a flat per-leg estimate would price an Opus and a Haiku judge identically; token x rate must not");
  });

  // ── Structural fail-loud parity with the generation slot loop ─────────────
  test("a judge leg's model absent from RATE_TABLE throws -- the same fail-loud guarantee a generation slot gets, never a silent $0 leg", () => {
    const priceGrid = runnerPriceGrid(undefined, { judgeLegsFor: () => [{ model: "made-up-judge-model", provider: "openai", candidateCount: 30 }] });
    assert.throws(() => priceGrid([{ key: "cell-1", armId: "D" }], arms), /no rate for judge model/);
  });
});

// ── priceRowsByProvider: aggregate per-provider attribution across many rows (issue #63) ──
describe("priceRowsByProvider — sums priceRowByProvider across a whole ledger slice", () => {
  test("sums multiple single-model rows into their respective provider buckets", () => {
    const rows = [
      costRow({ cellKey: "c1", timestamp: "2026-08-01T00:00:00Z", billing_mode: "api", model: "claude-sonnet-5", input_tokens: 1000, output_tokens: 500 }),
      costRow({ cellKey: "c2", timestamp: "2026-08-01T00:00:00Z", billing_mode: "api", model: "gpt-5.6-terra", input_tokens: 1000, output_tokens: 500 }),
    ];
    const { byProvider, hasMissingRate, missingRateModels } = priceRowsByProvider(rows);
    assert.ok(byProvider.anthropic > 0);
    assert.ok(byProvider.openai > 0);
    assert.equal(hasMissingRate, false);
    assert.deepEqual(missingRateModels, []);
  });

  test("a rate-less model across rows surfaces via hasMissingRate/missingRateModels rather than silently pricing at $0", () => {
    const rows = [
      costRow({ cellKey: "c1", timestamp: "2026-08-01T00:00:00Z", billing_mode: "api", model: "claude-sonnet-5", input_tokens: 1000, output_tokens: 500 }),
      costRow({ cellKey: "c2", timestamp: "2026-08-01T00:00:00Z", billing_mode: "api", model: "gpt-5.4", input_tokens: 1000, output_tokens: 500 }),
    ];
    const { hasMissingRate, missingRateModels } = priceRowsByProvider(rows);
    assert.equal(hasMissingRate, true);
    assert.deepEqual(missingRateModels, ["gpt-5.4"]);
  });

  // ── BLOCKING 2 (fix round): pin the aggregation loop itself, not just its
  // observable output on rows that happen to land in different buckets ─────
  test("accumulates -- not overwrites -- multiple rows landing in the SAME provider bucket", () => {
    const rows = [
      costRow({ cellKey: "c1", timestamp: "2026-08-01T00:00:00Z", billing_mode: "api", model: "claude-sonnet-5", input_tokens: 1000, output_tokens: 500 }),
      costRow({ cellKey: "c2", timestamp: "2026-08-01T00:00:00Z", billing_mode: "api", model: "claude-haiku-4-5", input_tokens: 1000, output_tokens: 500 }),
    ];
    const firstAlone = priceRowByProvider(rows[0]).byProvider.anthropic;
    const secondAlone = priceRowByProvider(rows[1]).byProvider.anthropic;
    const { byProvider } = priceRowsByProvider(rows);
    // Both rows land in `anthropic`. An accumulator mutated from `+=` to `=`
    // (byProvider[p] = usd instead of (byProvider[p]||0) + usd) would survive
    // with only the SECOND row's value here -- assert the true sum, and
    // separately assert it is NOT just the last row's contribution.
    assert.ok(Math.abs(byProvider.anthropic - (firstAlone + secondAlone)) < 1e-9, "must equal the SUM of both rows' anthropic shares");
    assert.notEqual(byProvider.anthropic, secondAlone, "must not equal just the LAST row's contribution alone");
  });

  test("hasMissingRate/missingRateModels union holds even when the missing-rate row comes FIRST", () => {
    const rows = [
      costRow({ cellKey: "c1", timestamp: "2026-08-01T00:00:00Z", billing_mode: "api", model: "gpt-5.4", input_tokens: 1000, output_tokens: 500 }),
      costRow({ cellKey: "c2", timestamp: "2026-08-01T00:00:00Z", billing_mode: "api", model: "claude-sonnet-5", input_tokens: 1000, output_tokens: 500 }),
    ];
    const { hasMissingRate, missingRateModels } = priceRowsByProvider(rows);
    // A last-row-wins union (missingRateModels reassigned per row instead of
    // accumulated into a Set) would report `false`/`[]` here, since the LAST
    // row (claude-sonnet-5) is priceable -- only a TRUE union catches the
    // FIRST row's gap.
    assert.equal(hasMissingRate, true, "a last-row-wins union would report false here");
    assert.deepEqual(missingRateModels, ["gpt-5.4"]);
  });
});

// ── providerOf: the model-id -> provider inference (issue #51) ──────────────
describe("providerOf", () => {
  test("infers anthropic from a claude-* id and openai from a gpt-*/openai-* id", () => {
    assert.equal(providerOf("claude-sonnet-5"), "anthropic");
    assert.equal(providerOf("claude-haiku-4-5"), "anthropic");
    assert.equal(providerOf("gpt-5.6-terra"), "openai");
    assert.equal(providerOf("openai-mid-tier"), "openai");
  });

  test("throws on an id with no recognized prefix rather than guessing", () => {
    assert.throws(() => providerOf("voyage-4-lite"), /cannot infer a provider/);
    assert.throws(() => providerOf(""), /non-empty string/);
  });
});

// ── priceRowByProvider: real-tokens attribution, the mixed-arm case ─────────
describe("priceRowByProvider — actual per-provider spend from tokens_by_model (issue #51)", () => {
  test("a single-model row attributes its whole cost to that model's provider", () => {
    const row = costRow({
      cellKey: "cell-1",
      timestamp: "2026-08-01T00:00:00Z",
      billing_mode: "api",
      model: "claude-sonnet-5",
      input_tokens: 1000,
      output_tokens: 500,
    });
    const { byProvider } = priceRowByProvider(row);
    assert.deepEqual(Object.keys(byProvider), ["anthropic"]);
    assert.ok(byProvider.anthropic > 0);
  });

  test("a mixed-arm row (arm G shape: 3 Anthropic + 2 OpenAI models in ONE cell) splits real spend across both providers -- never lands entirely on whichever model is listed first", () => {
    const row = costRow({
      cellKey: "cell-g",
      timestamp: "2026-08-01T00:00:00Z",
      billing_mode: "api",
      tokens_by_model: {
        // OpenAI listed FIRST here on purpose -- a flat "whichever model is
        // listed first" bug would put the ENTIRE row's cost under openai.
        "gpt-5.6-terra": { input_tokens: 500, output_tokens: 300 },
        "gpt-5.6-sol": { input_tokens: 500, output_tokens: 300 },
        "claude-haiku-4-5": { input_tokens: 500, output_tokens: 300 },
        "claude-sonnet-5": { input_tokens: 500, output_tokens: 300 },
        "claude-opus-5": { input_tokens: 500, output_tokens: 300 },
      },
    });
    const { byProvider } = priceRowByProvider(row);
    assert.ok(byProvider.anthropic > 0, "the 3 Anthropic models contribute a positive Anthropic share");
    assert.ok(byProvider.openai > 0, "the 2 OpenAI models contribute a positive OpenAI share");
    // Opus 5 alone ($5/$25) plus Sonnet 5 plus Haiku should not equal the two
    // OpenAI models' combined share at these token counts -- a coarse sanity
    // check that the split reflects real per-model rates, not e.g. an even
    // 50/50 split by provider count.
    assert.notEqual(byProvider.anthropic, byProvider.openai);
  });
});

// ── isNonProviderModel / embedder exclusion (issue #64 follow-up, cwc PR #72
// review): Phase 0 (#69) writes real `voyage-4-lite` cost rows to the SAME
// store a provider ceiling reads from. A KNOWN non-provider model must be
// cleanly excluded from `byProvider` -- never thrown on (that would hard-fail
// a resumed study on a correctly-written row, on the exact path whose job is
// to stop an unbounded bill), and never silently dropped (it's real money).
// An UNKNOWN model must still throw -- that guard catches a real typo'd or
// unregistered model id and must not be weakened.
describe("isNonProviderModel — distinguishing a KNOWN non-provider model from an unrecognized one", () => {
  test("a voyage-* id is a known non-provider model", () => {
    assert.equal(isNonProviderModel("voyage-4-lite"), true);
  });

  test("a claude-*/openai-*/gpt-* id is NOT a non-provider model", () => {
    assert.equal(isNonProviderModel("claude-sonnet-5"), false);
    assert.equal(isNonProviderModel("gpt-5.6-terra"), false);
  });

  test("an unrecognized id (no known provider prefix, not a known non-provider prefix either) is NOT a non-provider model -- it must still reach providerOf's throw", () => {
    // This is the exact case the fix must NOT quietly swallow: a typo'd or
    // unregistered generator/judge model id (e.g. a config typo of
    // 'cloud-sonnet-5' or a brand-new model nobody added a prefix rule for)
    // must still be classified as "needs providerOf to throw", never routed
    // around it as if it were a deliberately-excluded model.
    assert.equal(isNonProviderModel("totally-unknown-model-id"), false);
  });
});

describe("priceRowByProvider / priceRowsByProvider — a Phase 0-shaped embedder row is excluded, never thrown on, never silently dropped", () => {
  // Exactly the shape evals/metrics/phase0.mjs writes (git show origin/develop:evals/metrics/phase0.mjs):
  // costRow({ cellKey, timestamp, billing_mode: "api", model: embedder.modelId, input_tokens }) -- no output_tokens (embeddings have none).
  const phase0Row = costRow({
    cellKey: "phase0/dat-replication",
    timestamp: "2026-09-01T12:00:00.000Z",
    billing_mode: "api",
    model: "voyage-4-lite",
    input_tokens: 50_000,
  });

  test("a real Phase 0-shaped voyage-4-lite row does NOT throw through priceRowByProvider (the pre-fix behavior)", () => {
    // Before the fix, this would throw inside providerOf('voyage-4-lite') --
    // exactly the failure mode reported: a correctly-written cost row hard-
    // failing the very code path (--max-spend) whose job is to stop an
    // unbounded bill.
    assert.doesNotThrow(() => priceRowByProvider(phase0Row));
  });

  test("the embedder row's byProvider is empty -- it is not gated by EITHER provider ceiling", () => {
    const { byProvider } = priceRowByProvider(phase0Row);
    assert.deepEqual(byProvider, {}, "voyage-4-lite must not land in anthropic or openai's bucket");
  });

  test("the embedder row's spend is NOT reported as a missing rate -- it has a real RATE_TABLE entry and is priced, just excluded from byProvider", () => {
    const { hasMissingRate, missingRateModels } = priceRowByProvider(phase0Row);
    assert.equal(hasMissingRate, false, "voyage-4-lite has a RATE_TABLE entry -- excluding it from byProvider must not masquerade as an unpriced model");
    assert.deepEqual(missingRateModels, []);
  });

  test("the embedder row's spend is surfaced, not silently dropped: excludedNonProviderUsd is positive and excludedNonProviderModels names it", () => {
    const { excludedNonProviderUsd, excludedNonProviderModels } = priceRowByProvider(phase0Row);
    assert.ok(excludedNonProviderUsd > 0, "the embedder row is real, priced money -- it must show up SOMEWHERE, just not in byProvider");
    assert.deepEqual(excludedNonProviderModels, ["voyage-4-lite"]);
  });

  test("an UNKNOWN model (no known provider prefix, not voyage-*) still throws through priceRowByProvider -- the exclusion must not quietly swallow a real config error", () => {
    const row = costRow({
      cellKey: "cell-unknown",
      timestamp: "2026-08-01T00:00:00Z",
      billing_mode: "api",
      model: "totally-unknown-provider-model",
      input_tokens: 100,
      output_tokens: 50,
    });
    // priceRow() itself would mark this missingRate (no RATE_TABLE entry) --
    // that path already doesn't throw (documented, pre-existing behavior).
    // To specifically exercise "an unrecognized model with a RATE, routed
    // past isNonProviderModel, must still hit providerOf's throw", inject a
    // rate table that DOES carry a rate for it -- otherwise this test would
    // pass for the wrong reason (missingRate short-circuiting before
    // isNonProviderModel/providerOf are ever consulted).
    const rateTableWithUnknownModel = { ...RATE_TABLE, "totally-unknown-provider-model": { in: 1, out: 1, source: "test", date: "2026-08-01" } };
    assert.throws(() => priceRowByProvider(row, rateTableWithUnknownModel), /cannot infer a provider/);
  });

  test("priceRowsByProvider aggregates excludedNonProviderUsd/Models across MULTIPLE rows -- a mutation testing library, not just a single row's pass-through", () => {
    const genRow = costRow({
      cellKey: "cell-gen",
      timestamp: "2026-08-01T00:00:00Z",
      billing_mode: "api",
      model: "claude-sonnet-5",
      input_tokens: 1000,
      output_tokens: 500,
    });
    const secondPhase0Row = costRow({
      cellKey: "phase0/negative-controls",
      timestamp: "2026-09-01T12:05:00.000Z",
      billing_mode: "api",
      model: "voyage-4-lite",
      input_tokens: 30_000,
    });
    const { byProvider, excludedNonProviderUsd, excludedNonProviderModels } = priceRowsByProvider([genRow, phase0Row, secondPhase0Row]);

    assert.deepEqual(Object.keys(byProvider), ["anthropic"], "only the generation row contributes to byProvider");
    assert.ok(byProvider.anthropic > 0);

    // Independently derive the expected embedder total via priceRowByProvider
    // on each embedder row alone, so this assertion would still fail if the
    // aggregator summed only the LAST embedder row (an accumulator bug: `=`
    // instead of `+=`) or dropped one entirely.
    const expectedEmbedderUsd = priceRowByProvider(phase0Row).excludedNonProviderUsd + priceRowByProvider(secondPhase0Row).excludedNonProviderUsd;
    assert.equal(excludedNonProviderUsd, expectedEmbedderUsd, "both embedder rows' spend must be summed, not just the last one");
    assert.deepEqual(excludedNonProviderModels, ["voyage-4-lite"], "distinct model list, not one entry per row");
  });
});

// ── issue #169: runnerPriceGrid gets a model of `effort` ─────────────────────

test("issue #169: an `effort: max` arm projects ABOVE an otherwise identical `effort: high` arm", () => {
  // The defect verbatim: `S1C-RICH`'s two `effort: max` slots projected the
  // same as `high`, so the 144-cell re-collect's $41.59 estimate was 2.5x low
  // in exactly the arm the ceiling most needed to price.
  const arms = {
    HI: { mode: "solo", slots: [{ persona: "solo", model: "claude-sonnet-5", effort: "high" }] },
    MAX: { mode: "solo", slots: [{ persona: "solo", model: "claude-sonnet-5", effort: "max" }] },
    LOW: { mode: "solo", slots: [{ persona: "solo", model: "claude-sonnet-5", effort: "low" }] },
    NONE: { mode: "solo", slots: [{ persona: "solo", model: "claude-sonnet-5" }] },
  };
  const grid = runnerPriceGrid();
  const price = (armId) => grid([{ key: `c-${armId}`, armId }], arms).usd;

  assert.ok(price("MAX") > price("HI"), "a max-effort arm costs more than a high-effort one");
  assert.ok(price("LOW") < price("HI"), "and a low-effort arm costs less");
  assert.equal(price("NONE"), price("HI"), "an effort-free slot prices as high -- Appendix F item 5's registered equivalence");

  // Only the OUTPUT half scales: effort buys reasoning tokens, not a longer
  // prompt. The measured input was flat at ~362 tokens across all three levels.
  const inOnly = ((2500 / 1_000_000) * RATE_TABLE["claude-sonnet-5"].in) * 0.5;
  const outHi = price("HI") - inOnly;
  const outMax = price("MAX") - inOnly;
  assert.ok(Math.abs(outMax / outHi - EFFORT_OUTPUT_MULTIPLIER.max) < 1e-9, "the output half scales by exactly the multiplier");
});

test("issue #169: an all-`high` arm's projection is byte-identical to the pre-effort-term number", () => {
  // The effort term must be a pure addition for every arm that was already
  // priced correctly, or it silently re-baselines every existing ceiling.
  const arms = { P: { mode: "panel", slots: [{ model: "claude-sonnet-5", effort: "high" }, { model: "claude-sonnet-5", effort: "high" }] } };
  const armsNoEffort = { P: { mode: "panel", slots: [{ model: "claude-sonnet-5" }, { model: "claude-sonnet-5" }] } };
  const grid = runnerPriceGrid();
  assert.equal(grid([{ key: "c1", armId: "P" }], arms).usd, grid([{ key: "c1", armId: "P" }], armsNoEffort).usd);
});

test("issue #169: an UNRECOGNISED effort level throws rather than pricing at the base rate", () => {
  const arms = { W: { mode: "solo", slots: [{ model: "claude-sonnet-5", effort: "ludicrous" }] } };
  assert.throws(() => runnerPriceGrid()([{ key: "c1", armId: "W" }], arms), /no output-token multiplier for effort level 'ludicrous'/);
});

test("issue #169: an injected calibration OVERRIDES the static effort table", () => {
  const arms = { MAX: { mode: "solo", slots: [{ model: "claude-sonnet-5", effort: "max" }] } };
  const stock = runnerPriceGrid()([{ key: "c1", armId: "MAX" }], arms).usd;
  const fitted = runnerPriceGrid(undefined, { calibration: { effortMultipliers: { high: 1, max: 20 } } })([{ key: "c1", armId: "MAX" }], arms).usd;
  assert.ok(fitted > stock, "a store-fitted 20x multiplier prices above the static 6.16x");
});

test("issue #169: a tier-1 per-arm fit replaces the structural estimate AND suppresses the effort multiplier", () => {
  // Double-counting check: the measurement already contains whatever effort
  // did to this arm, so re-applying the multiplier on top would inflate it.
  const arms = { MAX: { mode: "solo", slots: [{ model: "claude-sonnet-5", effort: "max" }] } };
  const cells = [{ key: "c1", armId: "MAX" }];
  const calibration = { perArm: { MAX: { inputTokens: 2500, outputTokens: 1500, n: 10 } } };
  const fitted = runnerPriceGrid(undefined, { calibration })(cells, arms);
  const plainHigh = runnerPriceGrid()(cells, { MAX: { mode: "solo", slots: [{ model: "claude-sonnet-5", effort: "high" }] } });
  assert.equal(fitted.usd, plainHigh.usd, "fitted at exactly the solo estimate's own tokens -> exactly the high-effort price");
});

test("issue #169: a fitted cell's range is degenerate; an unfitted cell's usdHigh is the stated floor factor above it", () => {
  const arms = { A: { mode: "solo", slots: [{ model: "claude-sonnet-5" }] } };
  const cells = [{ key: "c1", armId: "A" }];

  const unfitted = runnerPriceGrid()(cells, arms);
  assert.equal(unfitted.calibrated, false);
  assert.deepEqual(unfitted.uncalibratedArmIds, ["A"]);
  assert.ok(Math.abs(unfitted.usdHigh / unfitted.usd - UNCALIBRATED_HIGH_FACTOR) < 1e-9);
  assert.equal(unfitted.breakdown[0].calibrated, false);

  const fitted = runnerPriceGrid(undefined, { calibration: { perArm: { A: { inputTokens: 2500, outputTokens: 1500, n: 9 } } } })(cells, arms);
  assert.equal(fitted.calibrated, true);
  assert.equal(fitted.usdHigh, fitted.usd, "a measurement is not padded");
  assert.deepEqual(fitted.uncalibratedArmIds, []);
});

test("issue #169: `calibrated` is false when ANY planned arm is unfitted, not only when all are", () => {
  const arms = {
    A: { mode: "solo", slots: [{ model: "claude-sonnet-5" }] },
    B: { mode: "solo", slots: [{ model: "claude-sonnet-5" }] },
  };
  const grid = runnerPriceGrid(undefined, { calibration: { perArm: { A: { inputTokens: 100, outputTokens: 100, n: 9 } } } });
  const out = grid([{ key: "c1", armId: "A" }, { key: "c2", armId: "B" }], arms);
  assert.equal(out.calibrated, false, "one unfitted arm makes the whole projection a floor");
  assert.deepEqual(out.uncalibratedArmIds, ["B"]);
  assert.deepEqual(out.calibratedArmIds, ["A"]);
});

test("issue #169: priceJudgeLeg prices a leg exactly as runnerPriceGrid's judge term does", () => {
  // One rule, two call sites (the pre-flight projection and the runner's new
  // mid-flight gate). If these ever diverge a leg is admitted at one price and
  // counted at another, which is how a ceiling silently stops binding.
  const arms = { A: { mode: "solo", slots: [{ model: "claude-sonnet-5" }] } };
  const leg = { model: "claude-opus-5", candidateCount: 30 };
  const withJudge = runnerPriceGrid(undefined, { judgeLegsFor: () => [leg] })([{ key: "c1", armId: "A" }], arms).usd;
  const without = runnerPriceGrid()([{ key: "c1", armId: "A" }], arms).usd;
  assert.ok(Math.abs(withJudge - without - priceJudgeLeg(leg).usd) < 1e-12);
});

test("issue #169: priceJudgeLeg scales with candidate count, applies the batch discount, and fails loud on a missing rate", () => {
  const one = priceJudgeLeg({ model: "claude-opus-5", candidateCount: 10 }).usd;
  const six = priceJudgeLeg({ model: "claude-opus-5", candidateCount: 60 }).usd;
  assert.ok(Math.abs(six / one - 6) < 1e-9);
  assert.ok(priceJudgeLeg({ model: "claude-opus-5", candidateCount: 10 }, undefined, { batch: false }).usd > one);
  assert.deepEqual(Object.keys(priceJudgeLeg({ model: "gpt-5.6-terra", candidateCount: 5 }).byProvider), ["openai"]);
  assert.throws(() => priceJudgeLeg({ model: "no-such-model-169", candidateCount: 5 }), /no RATE_TABLE entry/);
  assert.throws(() => priceJudgeLeg({}), /leg.model/);
});

// ── issue #188: Gemini and xAI rows, provider buckets, verification records ──
describe("Gemini and xAI pricing (#188)", () => {
  test("providerOf classifies gemini-* as gemini and grok-* as xai", () => {
    assert.equal(providerOf("gemini-4-carbon"), "gemini");
    assert.equal(providerOf("grok-4.7"), "xai");
    assert.equal(isNonProviderModel("gemini-4-carbon"), false);
    assert.equal(isNonProviderModel("grok-4.7"), false);
    assert.throws(() => providerOf("mistral-large"), /cannot infer a provider/);
  });

  test("each row matches its dated verification record, cites the vendor page, and is marked verified", () => {
    for (const [id, record, host] of [
      ["gemini-4-carbon", GEMINI_PRICE_VERIFICATION, /^https:\/\/ai\.google\.dev\//],
      ["grok-4.7", XAI_PRICE_VERIFICATION, /^https:\/\/docs\.x\.ai\//],
    ]) {
      const entry = RATE_TABLE[id];
      assert.ok(entry, `${id} must have a RATE_TABLE row`);
      assert.deepEqual(record.modelsFoundUsdPerMTok[id], { in: entry.in, out: entry.out }, `${id} rate must match its verification record`);
      assert.equal(entry.verified, true);
      assert.equal(entry.date, record.checkedAt);
      assert.match(record.checkedAt, /^\d{4}-\d{2}-\d{2}$/);
      assert.match(entry.source, host);
      assert.ok(record.urls.some((u) => host.test(u)), `${id}'s record must cite the vendor's own page`);
      assert.equal(record.selection.chose, id);
    }
  });

  test("Gemini 4 Carbon prices at $4 in / $20 out per MTok, with no dated launch regime (#190)", () => {
    const at = (timestamp) =>
      priceRow(costRow({ cellKey: "k", timestamp, billing_mode: "api", model: "gemini-4-carbon", input_tokens: 1_000_000, output_tokens: 1_000_000 })).total;
    assert.ok(Math.abs(at("2026-12-11T12:00:00Z") - 24.0) < 1e-9);
    assert.equal("introRate" in RATE_TABLE["gemini-4-carbon"], false);
  });

  test("gemini-4-argon is gone from the rate table: no Study 1d call can be priced on a retired model (#190)", () => {
    assert.equal(RATE_TABLE["gemini-4-argon"], undefined);
    assert.equal(BATCH_DISCOUNT_BY_MODEL["gemini-4-argon"], undefined);
    // The earlier check's figures are kept in the verification record for audit.
    assert.deepEqual(GEMINI_PRICE_VERIFICATION.modelsFoundUsdPerMTok["gemini-4-argon"], { in: 4.0, out: 20.0 });
  });

  test("grok-4.7 prices at $2 in / $6 out per MTok", () => {
    const priced = priceRow(costRow({ cellKey: "k", timestamp: "2026-12-15T00:00:00Z", billing_mode: "api", model: "grok-4.7", input_tokens: 1_000_000, output_tokens: 1_000_000 }));
    assert.ok(Math.abs(priced.total - 8.0) < 1e-9);
  });

  test("no batch discount is applied to either: the adapters run them synchronously", () => {
    assert.equal(BATCH_DISCOUNT_BY_MODEL["gemini-4-carbon"], 0);
    assert.equal(BATCH_DISCOUNT_BY_MODEL["grok-4.7"], 0);
    // The vendors' own discounts are still recorded, for the day a batch path exists.
    assert.equal(GEMINI_PRICE_VERIFICATION.batchDiscountFound, 0.5);
    assert.equal(XAI_PRICE_VERIFICATION.batchDiscountFound, 0.2);
    const arms = { X: { mode: "panel", slots: [{ persona: "a", model: "gemini-4-carbon" }, { persona: "b", model: "grok-4.7" }] } };
    const priceGrid = runnerPriceGrid();
    const batched = priceGrid([{ key: "c", armId: "X" }], arms, { batch: true }).usd;
    const single = priceGrid([{ key: "c", armId: "X" }], arms, { batch: false }).usd;
    assert.ok(batched > 0);
    assert.ok(Math.abs(batched - single) < 1e-9, "a batched projection must not discount calls that are never batched");
  });

  test("a four-lab cell splits byProvider into anthropic, openai, gemini and xai, summing to the cell total (global --max-spend covers all four)", () => {
    const arms = {
      M: {
        mode: "panel",
        slots: [
          { persona: "a", model: "claude-sonnet-5" },
          { persona: "b", model: "gpt-5.6-sol" },
          { persona: "c", model: "gemini-4-carbon" },
          { persona: "d", model: "grok-4.7" },
        ],
      },
    };
    const { usd, breakdown } = runnerPriceGrid()([{ key: "c", armId: "M" }], arms);
    const byProvider = breakdown[0].byProvider;
    assert.deepEqual(Object.keys(byProvider).sort(), ["anthropic", "gemini", "openai", "xai"]);
    for (const v of Object.values(byProvider)) assert.ok(v > 0);
    assert.ok(Math.abs(Object.values(byProvider).reduce((a, b) => a + b, 0) - usd) < 1e-9);
  });

  test("an actual mixed cost row attributes each model's spend to its own provider bucket", () => {
    const row = costRow({
      cellKey: "c", timestamp: "2026-12-15T00:00:00Z", billing_mode: "api", pricing_regime: "single",
      tokens_by_model: {
        "gemini-4-carbon": { input_tokens: 1_000_000, output_tokens: 0 },
        "grok-4.7": { input_tokens: 0, output_tokens: 1_000_000 },
      },
    });
    const { byProvider } = priceRowByProvider(row);
    assert.ok(Math.abs(byProvider.gemini - 4.0) < 1e-9);
    assert.ok(Math.abs(byProvider.xai - 6.0) < 1e-9);
  });
});
