// shortlist.test.mjs — hermetic tests for issue #208's blind shortlist
// selection: lab-call.mjs, shortlist.mjs and select-shortlist.mjs. No network,
// no ideate-core: selectors are a MockLabClient, embeddings are fixture
// vectors, stores are temp dirs.

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { makeTempStore, ResultsStore } from "../../lib/store.mjs";
import { RATE_TABLE, priceRow } from "../../lib/price.mjs";
import { clusterByThreshold } from "../metrics/clustering.mjs";
import {
  LAB_MODELS,
  LAB_MODEL_IDS,
  MockLabClient,
  callLab,
  detectRefusal,
  extractJson,
  estimateLabCalls,
  makeProviderLabClient,
  ESTIMATED_OUTPUT_TOKENS_PER_CALL,
  SELECTOR_OUTPUT_TOKENS_BY_MODEL,
  LAB_MAX_TOKENS,
} from "./lab-call.mjs";
import {
  SHORTLIST_SIZE,
  bordaTotals,
  rankByBorda,
  applyClusterRule,
  drawControl,
  decideShortlist,
  parseRanking,
  presentPool,
  selectForCell,
  selectorConfigHash,
  SELECTOR_INSTRUCTION,
} from "./shortlist.mjs";
import { runSelection, parseArgs } from "./select-shortlist.mjs";
import { AnthropicBatchProvider, OpenAIBatchProvider, GeminiProvider, XAIProvider } from "../harness/provider.mjs";

const SCRIPT = fileURLToPath(new URL("./select-shortlist.mjs", import.meta.url));
const TS = "2026-12-11T12:00:00.000Z";
const SRC_KEY = "arm=S1D-SOLO|brief=biz-02|rep=0|cfg=abc123";

/** A pool of n candidates with provenance (persona/model) that must never reach a selector. */
function makePool(n) {
  return Array.from({ length: n }, (_, i) => ({
    id: `c${i}`,
    text: `Idea ${i}: a distinctive thing number ${i} that does something specific.`,
    persona: `persona-${i % 5}`,
    model: i % 2 ? "claude-sonnet-5" : "gpt-5.6-sol",
    round: 1 + (i % 2),
    wordCount: 11,
  }));
}

/** n unit vectors in 2D at 30-degree spacing, except `near` which sits 1 degree from 0 (a near-duplicate of idea 0). */
function makeVectors(n, near = []) {
  return Array.from({ length: n }, (_, i) => {
    const deg = near.includes(i) ? 1 : (i * 360) / n;
    const r = (deg * Math.PI) / 180;
    return [Math.cos(r), Math.sin(r)];
  });
}

describe("Borda combine, tie rule, cluster rule, control (#208)", () => {
  test("Borda totals on a fixed fixture: 10 for first down to 1 for tenth, unranked 0", () => {
    const rankings = [
      [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
      [1, 0, 2, 3, 4, 5, 6, 7, 8, 10],
      [2, 1, 0, 3, 4, 5, 6, 7, 11, 9],
    ];
    const t = bordaTotals(rankings, 12);
    assert.deepEqual(t, [27, 28, 26, 21, 18, 15, 12, 9, 4, 2, 1, 2]);
    assert.deepEqual(rankByBorda(t, 1).slice(0, 5), [1, 0, 2, 3, 4]);
  });

  test("Borda counter-example: first by one model and unranked by three loses to third by all four", () => {
    // idea 0 is 1st for model A and unranked by B, C, D (10 points); idea 1 is 3rd for all four (32).
    const A = [0, 5, 1, 6, 7, 8, 9, 10, 11, 12];
    const others = [[2, 3, 1, 6, 7, 8, 9, 10, 11, 12], [3, 2, 1, 6, 7, 8, 9, 10, 11, 12], [2, 3, 1, 13, 7, 8, 9, 10, 11, 12]];
    const totals = bordaTotals([A, ...others], 14);
    assert.equal(totals[0], 10);
    assert.equal(totals[1], 32);
    const ranked = rankByBorda(totals, 1);
    assert.ok(ranked.indexOf(1) < ranked.indexOf(0), "the consensus idea outranks the lone first choice");
  });

  test("tie rule: same seed same answer; a different seed a different answer on a constructed tie", () => {
    const totals = new Array(10).fill(7); // a 10-way tie
    const a1 = rankByBorda(totals, 1);
    assert.deepEqual(rankByBorda(totals, 1), a1, "same seed, same answer");
    assert.notDeepEqual(rankByBorda(totals, 2), a1, "different seed, different answer");
    assert.deepEqual([...a1].sort((x, y) => x - y), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], "a permutation, nothing lost");
    // a tie only reorders within its total: a higher total always wins
    const mixed = [7, 7, 9, 7, 7, 7];
    assert.equal(rankByBorda(mixed, 3)[0], 2);
  });

  test("same-cluster replacement: the lower of two same-cluster ideas is dropped and the next takes its place", () => {
    const vectors = makeVectors(12, [1]); // idea 1 is a near-duplicate of idea 0
    const { assignments } = clusterByThreshold(vectors, 0.05);
    assert.equal(assignments[0], assignments[1], "fixture: ideas 0 and 1 share a cluster");
    const ranked = [0, 1, 2, 3, 4, 5, 6, 7];
    assert.deepEqual(applyClusterRule(ranked, assignments, 5), [0, 2, 3, 4, 5], "1 dropped, 5 takes its place");
    // and the replacement is itself checked: if 5 duplicated a chosen idea it would be skipped too
    const v2 = makeVectors(12, [1, 5]);
    const a2 = clusterByThreshold(v2, 0.05).assignments;
    assert.deepEqual(applyClusterRule(ranked, a2, 5).includes(5), false);
    assert.equal(applyClusterRule(ranked, a2, 5).length, 5);
  });

  test("control draw: seeded, uniform over the non-shortlisted ideas, never overlaps the shortlist", () => {
    const shortlist = [3, 17, 22, 40, 41];
    const c1 = drawControl(60, shortlist, 99);
    assert.deepEqual(drawControl(60, shortlist, 99), c1, "seeded");
    assert.notDeepEqual(drawControl(60, shortlist, 100), c1);
    for (let seed = 0; seed < 200; seed++) {
      const c = drawControl(60, shortlist, seed);
      assert.equal(c.length, 5);
      assert.equal(new Set(c).size, 5, "no repeats");
      for (const i of c) assert.ok(!shortlist.includes(i), `seed ${seed}: control overlaps shortlist at ${i}`);
    }
  });
});

describe("decideShortlist: verdicts (#208)", () => {
  const pool = makePool(20);
  const ranking = (...ids) => ids;
  const ok = (model, r) => ({ model, state: "ok", ranking: r, detail: "" });

  test("selected: exactly five, with Borda totals, provenance carried, control disjoint", () => {
    const replies = [ok("a", [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]), ok("b", [1, 0, 3, 2, 5, 4, 7, 6, 9, 8])];
    const v = decideShortlist({ pool, replies, assignments: null, seed: 1, sourceKey: SRC_KEY, control: true });
    assert.equal(v.state, "selected");
    assert.equal(v.shortlist.length, SHORTLIST_SIZE);
    assert.equal(v.shortlist[0].borda, 19);
    assert.deepEqual(new Set(v.shortlist.slice(0, 2).map((s) => s.id)), new Set(["c0", "c1"]));
    for (const s of v.shortlist) assert.deepEqual([s.persona, s.model], [pool[Number(s.id.slice(1))].persona, pool[Number(s.id.slice(1))].model]);
    assert.equal(v.control.length, 5);
    const ids = new Set(v.shortlist.map((s) => s.id));
    for (const c of v.control) {
      assert.ok(!ids.has(c.id));
      assert.equal("borda" in c, false);
    }
  });

  test("fewer than two usable replies -> selection-failed, no shortlist, no control", () => {
    const refused = { model: "x", state: "refused", ranking: null, detail: "refusal" };
    const parse = { model: "y", state: "parse-failed", ranking: null, detail: "bad" };
    const v1 = decideShortlist({ pool, replies: [ok("a", ranking(0, 1, 2, 3, 4, 5, 6, 7, 8, 9)), refused, parse, { model: "z", state: "error", ranking: null, detail: "" }], assignments: null, seed: 1, sourceKey: SRC_KEY, control: true });
    assert.equal(v1.state, "selection-failed");
    assert.deepEqual(v1.shortlist, []);
    assert.equal(v1.control, null);
    // exactly two usable is enough
    const v2 = decideShortlist({ pool, replies: [ok("a", ranking(0, 1, 2, 3, 4, 5, 6, 7, 8, 9)), ok("b", ranking(9, 8, 7, 6, 5, 4, 3, 2, 1, 0)), refused, parse], assignments: null, seed: 1, sourceKey: SRC_KEY });
    assert.equal(v2.state, "selected");
  });

  test("a pool that cannot yield five distinct clusters fails rather than padding", () => {
    const replies = [ok("a", [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]), ok("b", [1, 0, 2, 3, 4, 5, 6, 7, 8, 9])];
    const assignments = pool.map((_, i) => (i < 10 ? i % 3 : i)); // ranked ideas fall into only 3 clusters
    const v = decideShortlist({ pool, replies, assignments, seed: 1, sourceKey: SRC_KEY });
    assert.equal(v.state, "selection-failed");
    assert.equal(v.reason, "too-few-distinct-ranked");
  });
});

describe("parseRanking (#208)", () => {
  const map = [4, 2, 0, 1, 3, 5, 6, 7, 8, 9, 10, 11]; // label n -> pool index map[n-1]
  test("maps labels back to pool indices, drops unknown and duplicate labels, caps at ten", () => {
    const r = parseRanking("```json\n[1, 2, 2, 99, \"3\", 4, 5, 6, 7, 8, 9, 10, 11, 12]\n```", map);
    assert.equal(r.ok, true);
    assert.deepEqual(r.ranking, [4, 2, 0, 1, 3, 5, 6, 7, 8, 9]);
  });
  test("accepts {ranking: [...]}; rejects prose, too-few ids and non-arrays", () => {
    assert.equal(parseRanking('{"ranking":[1,2,3,4,5]}', map).ok, true);
    assert.equal(parseRanking("I would pick the first few.", map).ok, false);
    assert.equal(parseRanking("[1, 2]", map).ok, false);
    assert.equal(parseRanking('{"a": 1}', map).ok, false);
  });
});

/** A client that ranks ideas by a per-model preference over idea NUMBERS ("Idea 7: ..."), reading labels off the prompt. */
function rankingClient(prefByModel, extra = {}) {
  return new MockLabClient({
    replyFor: (req) => {
      const lines = [...req.prompt.matchAll(/^(\d+)\. Idea (\d+):/gm)].map((m) => ({ label: Number(m[1]), idea: Number(m[2]) }));
      const byIdea = new Map(lines.map((l) => [l.idea, l.label]));
      const want = prefByModel[req.model] || [];
      return { text: JSON.stringify(want.map((i) => byIdea.get(i)).filter(Boolean)) };
    },
    ...extra,
  });
}

describe("selectForCell end to end on MockLabClient (#208)", () => {
  const candidates = makePool(24);
  const vectors = makeVectors(24);
  const embedder = { modelId: "fixture", async embed(texts) { assert.equal(texts.length, 24); return vectors; } };
  const prefs = Object.fromEntries(LAB_MODEL_IDS.map((m) => [m, [3, 5, 7, 9, 11, 13, 15, 17, 19, 21]]));
  const base = { sourceKey: SRC_KEY, cell: { armId: "S1D-SOLO", briefId: "biz-02", replicate: 0 }, briefText: "Design a better bus stop.", candidates, result: {}, embedder, seed: 7, threshold: 0.05, timestamp: TS };

  test("record has the exact contract shape; four selector calls, each metered", async () => {
    const client = rankingClient(prefs);
    const rec = await selectForCell({ ...base, client });
    assert.equal(client.calls.length, 4);
    assert.deepEqual(client.calls.map((c) => c.model).sort(), [...LAB_MODEL_IDS].sort());
    assert.equal(rec.key, `shortlist|src=${SRC_KEY}`);
    assert.deepEqual([rec.armId, rec.briefId, rec.replicate], ["S1D-SOLO", "biz-02", 0]);
    assert.equal(rec.cfg, selectorConfigHash({ seed: 7, threshold: 0.05 }));
    assert.equal(rec.result.kind, "shortlist");
    assert.equal(rec.result.sourceKey, SRC_KEY);
    assert.equal(rec.result.state, "selected");
    assert.equal(rec.result.confirmatory, false);
    assert.equal(rec.result.control, null, "no control unless asked for");
    assert.deepEqual(rec.result.shortlist.map((s) => s.id), ["c3", "c5", "c7", "c9", "c11"]);
    assert.deepEqual(Object.keys(rec.result.shortlist[0]).sort(), ["borda", "id", "model", "persona", "round", "text", "wordCount"]);
    assert.equal(rec.result.shortlist[0].borda, 40);
    assert.equal(rec.result.selectorReplies.length, 4);
    assert.deepEqual(Object.keys(rec.result.selectorReplies[0]).sort(), ["detail", "model", "ranking", "state"]);
    assert.deepEqual(rec.resolvedModels, { selectors: LAB_MODEL_IDS });
    assert.deepEqual(rec.accounting, { state: "completed" });
    assert.equal(rec.costRows.length, 4);
    assert.deepEqual(rec.costRows.map((r) => r.model).sort(), [...LAB_MODEL_IDS].sort());
    for (const r of rec.costRows) assert.equal(r.pricing_regime, "single");
    // the record is storable as-is
    makeTempStore().put(rec);
  });

  test("selectors are blind: no persona, model, round or id reaches any prompt; each lab sees its own shuffle", async () => {
    const client = rankingClient(prefs);
    await selectForCell({ ...base, client });
    for (const c of client.calls) {
      assert.ok(!/persona-\d/.test(c.prompt), "persona leaked");
      assert.ok(!/claude-sonnet|gpt-5|gemini|grok/.test(c.prompt), "model id leaked");
      assert.ok(!/\bc\d+\b/.test(c.prompt), "candidate id leaked");
      assert.ok(c.prompt.includes(SELECTOR_INSTRUCTION), "the fixed instruction is verbatim");
    }
    const orders = client.calls.map((c) => [...c.prompt.matchAll(/^\d+\. Idea (\d+):/gm)].map((m) => m[1]).join(","));
    assert.equal(new Set(orders).size, 4, "per-model seeds give four different presentation orders");
    const again = rankingClient(prefs);
    await selectForCell({ ...base, client: again });
    assert.deepEqual(again.calls.map((c) => c.prompt), client.calls.map((c) => c.prompt), "same seed, same prompts");
  });

  test("a refusal, a parse failure and an error are recorded and left out of the count", async () => {
    const failFor = new Map([
      [LAB_MODELS.anthropic, { text: "x", stopReason: "refusal" }],
      [LAB_MODELS.openai, { text: "here are my favourites, in order: the bus one" }],
    ]);
    const rec = await selectForCell({ ...base, client: rankingClient(prefs, { failFor }) });
    assert.equal(rec.result.state, "selected", "two usable replies is enough");
    const byModel = Object.fromEntries(rec.result.selectorReplies.map((r) => [r.model, r]));
    assert.equal(byModel[LAB_MODELS.anthropic].state, "refused");
    assert.equal(byModel[LAB_MODELS.openai].state, "parse-failed");
    assert.equal(byModel[LAB_MODELS.gemini].state, "ok");
    assert.equal(rec.result.shortlist[0].borda, 20, "two ok replies x 10 points");
    assert.equal(rec.costRows.length, 4, "the refused and unparseable calls were still billed");
  });

  test("under two usable replies -> selection-failed with an empty shortlist (and no clustering call)", async () => {
    const failFor = new Map([
      [LAB_MODELS.anthropic, { text: "x", stopReason: "refusal" }],
      [LAB_MODELS.openai, { ok: false, detail: "transport_error" }],
      [LAB_MODELS.gemini, { text: "not json" }],
    ]);
    let embedCalls = 0;
    const rec = await selectForCell({ ...base, embedder: { modelId: "f", async embed() { embedCalls++; return vectors; } }, client: rankingClient(prefs, { failFor }), control: true });
    assert.equal(rec.result.state, "selection-failed");
    assert.deepEqual(rec.result.shortlist, []);
    assert.equal(rec.result.control, null);
    assert.equal(embedCalls, 0);
    assert.deepEqual(rec.result.selectorReplies.map((r) => r.state).sort(), ["error", "ok", "parse-failed", "refused"]);
  });

  test("same-cluster rule applied from embeddings: a near-duplicate of a chosen idea is replaced", async () => {
    const dupVectors = makeVectors(24, [5]); // idea 5 ~ idea 0
    const p = Object.fromEntries(LAB_MODEL_IDS.map((m) => [m, [0, 5, 7, 9, 11, 13, 15, 17, 19, 21]]));
    const rec = await selectForCell({ ...base, embedder: { modelId: "f", async embed() { return dupVectors; } }, client: rankingClient(p) });
    assert.deepEqual(rec.result.shortlist.map((s) => s.id), ["c0", "c7", "c9", "c11", "c13"]);
    assert.equal(rec.result.clusterSource, "embedder");
  });

  test("stored distances are used when the cell carries them (no embedder needed)", async () => {
    const { condensedDistances } = await import("../metrics/clustering.mjs");
    const result = { poolDistances: condensedDistances(vectors) };
    const rec = await selectForCell({ ...base, embedder: undefined, result, client: rankingClient(prefs) });
    assert.equal(rec.result.clusterSource, "stored-distances");
    assert.equal(rec.result.state, "selected");
  });

  test("--random-control: five seeded ideas from the pool, none on the shortlist", async () => {
    const rec = await selectForCell({ ...base, client: rankingClient(prefs), control: true });
    const ids = new Set(rec.result.shortlist.map((s) => s.id));
    assert.equal(rec.result.control.length, 5);
    for (const c of rec.result.control) assert.ok(!ids.has(c.id));
    const again = await selectForCell({ ...base, client: rankingClient(prefs), control: true });
    assert.deepEqual(again.result.control, rec.result.control);
  });

  test("candidates keep their word counts (never truncated); missing ones are counted", async () => {
    const long = Array.from({ length: 300 }, (_, i) => `w${i}`).join(" ");
    const cands = [{ id: "L", text: `Idea 0: ${long}`, persona: "p", model: "m", round: 1 }, ...makePool(24).slice(1).map((c) => ({ ...c, wordCount: undefined }))];
    const client = rankingClient(Object.fromEntries(LAB_MODEL_IDS.map((m) => [m, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]])));
    const rec = await selectForCell({ ...base, candidates: cands, client });
    const first = rec.result.shortlist.find((s) => s.id === "L");
    assert.equal(first.wordCount, 302);
    assert.ok(first.text.includes("w299"), "the long idea is shown to selectors and stored in full");
    assert.ok(rec.result.shortlist.every((s) => Number.isInteger(s.wordCount)));
  });
});

describe("select-shortlist runSelection and CLI (#208)", () => {
  function sourceStore() {
    const store = makeTempStore("src-");
    for (const [armId, rep] of [["S1D-SOLO", 0], ["S1D-PANEL4", 0]]) {
      const key = `arm=${armId}|brief=biz-02|rep=${rep}|cfg=abc123`;
      store.put({ key, armId, briefId: "biz-02", replicate: rep, cfg: "abc123", result: { candidates: makePool(24) }, resolvedModels: {}, accounting: { state: "completed" }, costRows: [] });
    }
    store.put({ key: "arm=X|brief=biz-02|rep=0|cfg=abc123", armId: "X", briefId: "biz-02", replicate: 0, cfg: "abc123", result: {}, resolvedModels: {}, accounting: { state: "failed" }, costRows: [] });
    return store;
  }
  const briefs = [{ id: "biz-02", text: "Design a better bus stop." }];
  const embedder = { modelId: "f", async embed() { return makeVectors(24); } };
  const prefs = Object.fromEntries(LAB_MODEL_IDS.map((m) => [m, [3, 5, 7, 9, 11, 13, 15, 17, 19, 21]]));

  test("--dry-run prices the plan and calls nothing, stores nothing", async () => {
    const src = sourceStore();
    const out = makeTempStore("out-");
    const client = rankingClient(prefs);
    const lines = [];
    const r = await runSelection({ srcStore: src, outStore: out, briefs, client, embedder, dryRun: true, log: (l) => lines.push(l) });
    assert.equal(client.calls.length, 0);
    assert.deepEqual(out.keys(), []);
    assert.equal(r.planned.length, 2, "the failed cell is not planned");
    assert.equal(r.estimate.calls, 8);
    for (const m of r.estimate.perModel) assert.equal(m.outputTokens, 2 * SELECTOR_OUTPUT_TOKENS_BY_MODEL[m.model], `${m.model} priced at its measured mean`);
    assert.ok(r.estimate.totalUsd > 0);
    assert.ok(lines.some((l) => /ESTIMATE/.test(l) && /measured per-model output means/.test(l)));
    assert.ok(lines.some((l) => /nothing was called/.test(l)));
  });

  test("the CLI's --dry-run exits 0 without creating the out store or needing a key", () => {
    const src = sourceStore();
    const outDir = join(mkdtempSync(join(tmpdir(), "sl-cli-")), "out-not-created");
    const env = { PATH: process.env.PATH };
    const run = spawnSync(process.execPath, [SCRIPT, "--store", src.dir, "--out", outDir, "--dry-run"], { env, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /2 pool\(s\) to select/);
    assert.equal(existsSync(outDir), false);
    rmSync(join(outDir, ".."), { recursive: true, force: true });
  });

  test("a live run without all four keys refuses before any call", () => {
    const src = sourceStore();
    const run = spawnSync(process.execPath, [SCRIPT, "--store", src.dir, "--out", join(mkdtempSync(join(tmpdir(), "sl-cli-")), "o")], { env: { PATH: process.env.PATH }, encoding: "utf8" });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /ANTHROPIC_API_KEY/);
  });

  test("writes only to its own store, one record per pool, never touches the source; a re-run skips done pools", async () => {
    const src = sourceStore();
    const before = readFileSync(join(src.dir, "index.jsonl"), "utf8");
    const out = makeTempStore("out-");
    const client = rankingClient(prefs);
    const r = await runSelection({ srcStore: src, outStore: out, briefs, client, embedder, randomControl: "S1D-SOLO", seed: 3, timestamp: TS });
    assert.equal(client.calls.length, 8);
    assert.deepEqual(out.keys().sort(), r.planned.map((k) => `shortlist|src=${k}`).sort());
    assert.equal(readFileSync(join(src.dir, "index.jsonl"), "utf8"), before, "source store untouched");
    const solo = out.get("shortlist|src=arm=S1D-SOLO|brief=biz-02|rep=0|cfg=abc123");
    const panel = out.get("shortlist|src=arm=S1D-PANEL4|brief=biz-02|rep=0|cfg=abc123");
    assert.equal(solo.result.control.length, 5, "control for the named arm");
    assert.equal(panel.result.control, null, "and only that arm");
    const again = await runSelection({ srcStore: src, outStore: out, briefs, client, embedder, seed: 3, timestamp: TS });
    assert.equal(again.planned.length, 0);
    assert.equal(again.skipped.length, 2);
    assert.equal(client.calls.length, 8, "no new calls");
  });

  test("an unknown brief fails loudly before any call", async () => {
    const client = rankingClient(prefs);
    await assert.rejects(runSelection({ srcStore: sourceStore(), outStore: makeTempStore("out-"), briefs: [], client, embedder }), /no brief text/);
    assert.equal(client.calls.length, 0);
  });

  test("parseArgs", () => {
    assert.deepEqual(parseArgs(["--store", "s"]), { store: "s", out: "results-study1d-shortlists", seed: 1, randomControl: null, arms: null, dryRun: false });
    const a = parseArgs(["--store", "s", "--out", "o", "--random-control", "S1D-SOLO", "--seed", "9", "--dry-run", "--arms", "A,B"]);
    assert.deepEqual([a.out, a.randomControl, a.seed, a.dryRun, a.arms], ["o", "S1D-SOLO", 9, true, ["A", "B"]]);
    assert.throws(() => parseArgs([]), /--store/);
    assert.throws(() => parseArgs(["--store", "s", "--bogus"]), /unknown argument/);
    assert.throws(() => parseArgs(["--store", "s", "--seed", "x"]), /integer/);
  });
});

describe("lab-call (#208)", () => {
  test("the four lab models are the registered ones and all are in the rate table", () => {
    assert.deepEqual([...LAB_MODEL_IDS], ["claude-sonnet-5", "gpt-5.6-sol", "gemini-4-carbon", "grok-4.7"]);
    for (const m of LAB_MODEL_IDS) assert.ok(RATE_TABLE[m] && RATE_TABLE[m].in > 0, `${m} priced`);
  });

  test("detectRefusal: stop reason, or a short decline; never a long reply that merely contains 'I can't'", () => {
    assert.equal(detectRefusal({ stopReason: "refusal", text: "" }), true);
    assert.equal(detectRefusal({ text: "I'm sorry, but I can't help with that." }), true);
    assert.equal(detectRefusal({ text: "[1,2,3]" }), false);
    assert.equal(detectRefusal({ text: `[1, 2, 3] ${"x".repeat(500)} I can't` }), false);
  });

  test("extractJson: bare, fenced, wrapped; failure never throws", () => {
    assert.deepEqual(extractJson("[1,2]"), { ok: true, value: [1, 2] });
    assert.deepEqual(extractJson("```json\n[3]\n```"), { ok: true, value: [3] });
    assert.deepEqual(extractJson("Sure! Here: [4, 5] hope that helps"), { ok: true, value: [4, 5] });
    assert.equal(extractJson("no json here").ok, false);
    assert.equal(extractJson("").ok, false);
  });

  test("callLab meters tokens x model into a costRow, flags refusal and error, and never throws on a client failure", async () => {
    const client = new MockLabClient({ replyFor: () => ({ text: "[1]", usage: { input_tokens: 100, output_tokens: 30 } }) });
    const ok = await callLab({ client, model: LAB_MODELS.gemini, prompt: "p", cellKey: "k", timestamp: TS });
    assert.equal(ok.state, "ok");
    assert.equal(ok.lab, "gemini");
    assert.deepEqual([ok.costRow.model, ok.costRow.input_tokens, ok.costRow.output_tokens, ok.costRow.pricing_regime], ["gemini-4-carbon", 100, 30, "single"]);
    const refused = await callLab({ client: new MockLabClient({ replyFor: () => ({ text: "", stopReason: "refusal" }) }), model: LAB_MODELS.xai, prompt: "p", cellKey: "k", timestamp: TS });
    assert.equal(refused.state, "refused");
    assert.ok(refused.costRow, "a refusal is still billed");
    const err = await callLab({ client: new MockLabClient({ replyFor: () => ({ ok: false, detail: "boom" }) }), model: LAB_MODELS.openai, prompt: "p", cellKey: "k", timestamp: TS });
    assert.deepEqual([err.state, err.terminalState, err.costRow], ["error", "failed", null]);
    const thrower = { complete: async () => { throw new Error("net down"); } };
    assert.equal((await callLab({ client: thrower, model: LAB_MODELS.anthropic, prompt: "p", cellKey: "k", timestamp: TS })).state, "error");
    assert.equal((await callLab({ client: new MockLabClient({ replyFor: () => ({ text: "  " }) }), model: LAB_MODELS.anthropic, prompt: "p", cellKey: "k", timestamp: TS })).state, "error");
  });

  test("estimateLabCalls = tokens x RATE_TABLE, labelled an estimate", () => {
    const e = estimateLabCalls({ calls: [{ model: "claude-sonnet-5", promptChars: 4000 }, { model: "claude-sonnet-5", promptChars: 4000 }], timestamp: TS });
    const inTok = 2000;
    const outTok = 2 * ESTIMATED_OUTPUT_TOKENS_PER_CALL;
    const expected = (inTok * RATE_TABLE["claude-sonnet-5"].in + outTok * RATE_TABLE["claude-sonnet-5"].out) / 1e6;
    assert.ok(Math.abs(e.totalUsd - expected) < 1e-9, `${e.totalUsd} vs ${expected}`);
    assert.equal(e.estimate, true);
    assert.equal(estimateLabCalls({ calls: [], timestamp: TS }).totalUsd, 0);
  });

  test("estimateLabCalls takes a per-model output map; a model absent from it falls back to the planning allowance (#190)", () => {
    const e = estimateLabCalls({
      calls: [{ model: "claude-sonnet-5", promptChars: 400 }, { model: "grok-4.7", promptChars: 400 }, { model: "gpt-5.6-sol", promptChars: 400 }],
      outputTokensPerCall: { "claude-sonnet-5": 10, "grok-4.7": 500 },
      timestamp: TS,
    });
    const out = Object.fromEntries(e.perModel.map((m) => [m.model, m.outputTokens]));
    assert.deepEqual(out, { "claude-sonnet-5": 10, "grok-4.7": 500, "gpt-5.6-sol": ESTIMATED_OUTPUT_TOKENS_PER_CALL });
    assert.equal(e.outputTokens, 10 + 500 + ESTIMATED_OUTPUT_TOKENS_PER_CALL);
  });

  test("the measured selector output means cover all four labs (#190 calibration)", () => {
    assert.deepEqual(Object.keys(SELECTOR_OUTPUT_TOKENS_BY_MODEL).sort(), [...LAB_MODEL_IDS].sort());
    assert.deepEqual({ ...SELECTOR_OUTPUT_TOKENS_BY_MODEL }, { "claude-sonnet-5": 32, "gpt-5.6-sol": 332, "gemini-4-carbon": 1954, "grok-4.7": 9767 });
    assert.ok(Math.max(...Object.values(SELECTOR_OUTPUT_TOKENS_BY_MODEL)) < LAB_MAX_TOKENS, "the cap clears the largest mean");
  });

  test("makeProviderLabClient routes each model to its own lab's endpoint and meters that lab's usage", async () => {
    const hits = [];
    const fetchImpl = async (url, opts) => {
      const u = String(url);
      hits.push([u, JSON.parse(opts.body).model]);
      const reply = u.includes("anthropic")
        ? { content: [{ type: "text", text: "[1,2,3,4,5]" }], stop_reason: "end_turn", usage: { input_tokens: 11, output_tokens: 7 } }
        : { choices: [{ message: { content: "[1,2,3,4,5]" }, finish_reason: "stop" }], usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 40 } };
      return { ok: true, status: 200, json: async () => reply, text: async () => JSON.stringify(reply) };
    };
    const common = { fetchImpl, sleep: async () => {}, logger: () => {} };
    const client = makeProviderLabClient({
      anthropic: new AnthropicBatchProvider({ ...common, apiKey: "k" }),
      openai: new OpenAIBatchProvider({ ...common, apiKey: "k" }),
      gemini: new GeminiProvider({ ...common, apiKey: "k" }),
      xai: new XAIProvider({ ...common, apiKey: "k" }),
    });
    const rows = {};
    for (const model of LAB_MODEL_IDS) {
      const r = await callLab({ client, model, prompt: "rank these", cellKey: "k", timestamp: TS });
      assert.equal(r.state, "ok", `${model}: ${r.detail}`);
      rows[model] = r.costRow;
    }
    assert.deepEqual(hits.map((h) => h[1]), [...LAB_MODEL_IDS]);
    const hosts = hits.map((h) => new URL(h[0]).hostname);
    assert.equal(hosts[0], "api.anthropic.com");
    assert.equal(hosts[1], "api.openai.com");
    assert.ok(hosts[2].startsWith("generativelanguage."), hosts[2]);
    assert.equal(hosts[3], "api.x.ai");
    assert.equal(rows["claude-sonnet-5"].output_tokens, 7);
    assert.equal(rows["gemini-4-carbon"].output_tokens, 29, "gemini/xai: total - prompt is billed as output (reasoning tokens)");
    assert.equal(rows["grok-4.7"].output_tokens, 29);
    assert.equal(rows["gpt-5.6-sol"].output_tokens, 7);
    for (const row of Object.values(rows)) assert.ok(priceRow(row).total > 0);
    // a lab with no key is an error reply naming the variable, never a throw
    const keyless = makeProviderLabClient({ xai: new XAIProvider({ ...common, apiKey: "" }) });
    const e = await callLab({ client: keyless, model: "grok-4.7", prompt: "p", cellKey: "k", timestamp: TS });
    assert.equal(e.state, "error");
    assert.match(e.detail, /XAI_API_KEY/);
  });
});

test("presentPool: deidentified, label map is a permutation, seed-stable", () => {
  const pool = makePool(10);
  const a = presentPool({ briefText: "B", pool, model: "m1", sourceKey: "k", seed: 1 });
  assert.deepEqual(presentPool({ briefText: "B", pool, model: "m1", sourceKey: "k", seed: 1 }), a);
  assert.deepEqual([...a.labelToIndex].sort((x, y) => x - y), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.notDeepEqual(presentPool({ briefText: "B", pool, model: "m2", sourceKey: "k", seed: 1 }).labelToIndex, a.labelToIndex);
});
