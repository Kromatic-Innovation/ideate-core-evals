#!/usr/bin/env node
// select-shortlist.mjs — Study 1d's blind shortlist selection (issue #208).
//
//   node evals/judge/select-shortlist.mjs --store results-study1d --dry-run
//   node evals/judge/select-shortlist.mjs --store results-study1d --out results-study1d-shortlists
//   node evals/judge/select-shortlist.mjs --store results-study1d --random-control <arm>
//
// Reads COMPLETED cells from a generation store and, for each pool of ~60
// ideas, asks four selectors (one per lab) for their ten best, combines them by
// Borda count and writes a shortlist of five. The procedure and every rule in
// it live in ./shortlist.mjs; this file is the CLI and the I/O.
//
// IT FOLLOWS evals/judge/quality-pilot.mjs: results go to their OWN store
// (default `results-study1d-shortlists`), one record per source cell under
// `shortlist|src=<sourceCellKey>`, and NOTHING is ever written into the
// generation store -- judgeHash-style identity must not move under cells
// already paid for. Re-running skips pools that already have a record.
//
// DESCRIPTIVE, NON-CONFIRMATORY: the selectors are plain and arm-blind (they
// see text only), and the records say `confirmatory: false`.
//
// --dry-run prices the plan at lib/price.mjs's RATE_TABLE and calls nothing.
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { ResultsStore } from "../../lib/store.mjs";
import { BRIEFS } from "../corpus/briefs.mjs";
import { estimateLabCalls, makeProviderLabClient, LAB_MODEL_IDS, SELECTOR_OUTPUT_TOKENS_BY_MODEL } from "./lab-call.mjs";
import { DEFAULT_OUT_STORE, SELECTOR_MODELS, selectForCell, presentPool, poolFromCandidates } from "./shortlist.mjs";

const KEY_ENV = { anthropic: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY", gemini: "GEMINI_API_KEY", xai: "XAI_API_KEY" };

export function parseArgs(argv) {
  const args = { store: null, out: DEFAULT_OUT_STORE, seed: 1, randomControl: null, arms: null, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const need = () => {
      if (i + 1 >= argv.length) throw new Error(`select-shortlist: ${a} needs a value`);
      return argv[++i];
    };
    if (a === "--dry-run") args.dryRun = true;
    else if (a === "--store") args.store = need();
    else if (a === "--out") args.out = need();
    else if (a === "--seed") {
      args.seed = Number(need());
      if (!Number.isInteger(args.seed)) throw new Error("select-shortlist: --seed must be an integer");
    } else if (a === "--random-control") args.randomControl = need();
    else if (a === "--arms") args.arms = need().split(",").filter(Boolean);
    else throw new Error(`select-shortlist: unknown argument '${a}'`);
  }
  if (!args.store) throw new Error("select-shortlist: --store <dir> is required (the generation store to read)");
  return args;
}

/**
 * Plan and (unless dryRun) run the selection. All I/O seams are injected so a
 * test drives it with a MockLabClient and temp stores.
 *
 * @returns {Promise<{planned: string[], skipped: string[], selected: string[], failed: string[], estimate: object}>}
 */
export async function runSelection({ srcStore, outStore, briefs, client, embedder, seed = 1, randomControl = null, arms = null, dryRun = false, timestamp = new Date().toISOString(), log = () => {} }) {
  const briefText = briefs instanceof Map ? briefs : new Map(briefs.map((b) => [b.id, b.text]));
  const targets = srcStore
    .list()
    .filter((e) => e.state === "completed" && (!arms || arms.includes(e.armId)))
    .sort((a, b) => a.key.localeCompare(b.key));
  const planned = [];
  const skipped = [];
  const prompts = [];
  const bodies = new Map();
  for (const t of targets) {
    const body = srcStore.get(t.key);
    if (!body.result || !Array.isArray(body.result.candidates) || body.result.candidates.length === 0) continue;
    if (outStore.has(`shortlist|src=${t.key}`)) {
      skipped.push(t.key);
      continue;
    }
    const text = briefText.get(t.briefId);
    if (!text) throw new Error(`select-shortlist: no brief text for '${t.briefId}' (cell ${t.key})`);
    planned.push(t.key);
    bodies.set(t.key, { t, body, text });
    const pool = poolFromCandidates(body.result.candidates);
    for (const model of SELECTOR_MODELS) {
      prompts.push({ model, promptChars: presentPool({ briefText: text, pool, model, sourceKey: t.key, seed }).prompt.length });
    }
  }
  const estimate = estimateLabCalls({ calls: prompts, outputTokensPerCall: SELECTOR_OUTPUT_TOKENS_BY_MODEL, timestamp });

  log(`select-shortlist: ${planned.length} pool(s) to select, ${skipped.length} already done`);
  log(`  selectors : ${LAB_MODEL_IDS.join(", ")}`);
  log(`  calls     : ${estimate.calls}  (ESTIMATE ${estimate.inputTokens} in / ${estimate.outputTokens} out tokens at the measured per-model output means, ~$${estimate.totalUsd.toFixed(2)})`);
  for (const m of estimate.perModel) log(`    ${m.model.padEnd(16)} ${String(m.calls).padStart(4)} calls  ~$${m.usd.toFixed(2)}`);
  if (randomControl) log(`  control   : 5 random ideas per pool from arm '${randomControl}' (not on the shortlist)`);
  if (dryRun) {
    log("--dry-run: nothing was called and nothing was stored.");
    return { planned, skipped, selected: [], failed: [], estimate };
  }

  const selected = [];
  const failed = [];
  for (const key of planned) {
    const { t, body, text } = bodies.get(key);
    const record = await selectForCell({
      sourceKey: key,
      cell: t,
      briefText: text,
      candidates: body.result.candidates,
      result: body.result,
      client,
      embedder,
      seed,
      control: randomControl !== null && t.armId === randomControl,
      timestamp,
    });
    outStore.put(record);
    (record.result.state === "selected" ? selected : failed).push(key);
    log(`  ${record.result.state.padEnd(16)} ${key}`);
  }
  log(`Stored ${selected.length + failed.length} record(s) (${failed.length} selection-failed). Descriptive only.`);
  return { planned, skipped, selected, failed, estimate };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!existsSync(args.store)) throw new Error(`select-shortlist: --store '${args.store}' does not exist`);
  const srcStore = new ResultsStore(args.store);
  if (args.dryRun) {
    // A dry run creates nothing: if the out store does not exist yet, a stand-in
    // that has no records is used instead of constructing (and mkdir-ing) one.
    const outStore = existsSync(args.out) ? new ResultsStore(args.out) : { has: () => false };
    await runSelection({ srcStore, outStore, briefs: BRIEFS, client: null, seed: args.seed, randomControl: args.randomControl, arms: args.arms, dryRun: true, log: console.log });
    return;
  }
  const missing = Object.values(KEY_ENV).filter((v) => !process.env[v]);
  if (missing.length) {
    console.error(`FATAL: ${missing.join(", ")} unset -- all four labs must be reachable, or the shortlist would be decided by fewer labs than registered.`);
    process.exit(1);
  }
  const { AnthropicBatchProvider, OpenAIBatchProvider, GeminiProvider, XAIProvider } = await import("../harness/provider.mjs");
  const { voyageEmbedder } = await import("../metrics/embedder.mjs");
  const client = makeProviderLabClient({
    anthropic: new AnthropicBatchProvider({ apiKey: process.env.ANTHROPIC_API_KEY }),
    openai: new OpenAIBatchProvider({ apiKey: process.env.OPENAI_API_KEY }),
    gemini: new GeminiProvider({ apiKey: process.env.GEMINI_API_KEY }),
    xai: new XAIProvider({ apiKey: process.env.XAI_API_KEY }),
  });
  const embedder = process.env.VOYAGE_API_KEY ? voyageEmbedder({ apiKey: process.env.VOYAGE_API_KEY }) : undefined;
  await runSelection({ srcStore, outStore: new ResultsStore(args.out), briefs: BRIEFS, client, embedder, seed: args.seed, randomControl: args.randomControl, arms: args.arms, log: console.log });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`FATAL: ${err && err.message}`);
    process.exit(1);
  });
}
