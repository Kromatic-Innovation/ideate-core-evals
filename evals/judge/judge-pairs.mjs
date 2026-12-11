#!/usr/bin/env node
// judge-pairs.mjs -- machine judges on Study 1d's blind pairs (issue #209).
//
//   node evals/judge/judge-pairs.mjs --pairs <packet-dir>/pairs.json --dry-run
//   node evals/judge/judge-pairs.mjs --pairs <packet-dir>/pairs.json [--out results-study1d-judgments]
//
// Four judges, one per lab (claude-sonnet-5, gpt-5.6-sol, gemini-4-carbon,
// grok-4.7), answer the SAME three questions the human screen asks, on the SAME
// pairs, for each pair TWICE: once as shown (Left/Right as in pairs.json) and
// once with the two ideas swapped. An answer is recorded only when both orders
// agree once the swap is undone; otherwise it is "About the same". A judge that
// always says "Left" therefore comes out "About the same" on every pair: it is
// reading the position, not the idea.
//
// It reads pairs.json and NOTHING ELSE from the packet. key.json (arm, persona,
// generating model per pair) is never opened: loadPairs refuses that file name,
// and refuses a pairs file carrying any field beyond the four the packet
// defines, so a judge cannot be handed provenance by pointing at the wrong file.
//
// A refusal, a transport failure or an unparseable reply is recorded as MISSING
// (answers null), never as an answer and never as "About the same". If only one
// order failed, all three answers for that pair and judge are missing: the
// agreement rule needs both.
//
// Results go to their OWN store (default `results-study1d-judgments`), one
// record per (pair, judge) under
// `pairjudge|packet=<hash12>|model=<model>|pair=<pairId>`. Every call is metered
// as a cost row in the record. Re-running skips records already stored, so a
// pair a judge left missing stays missing: use a fresh --out to re-ask.
//
// DESCRIPTIVE, NON-CONFIRMATORY (`confirmatory: false`). --dry-run prices the
// plan at lib/price.mjs's RATE_TABLE and calls nothing.
import fs from "node:fs";
import { basename } from "node:path";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { ResultsStore } from "../../lib/store.mjs";
import { LAB_MODEL_IDS, callLab, estimateLabCalls, extractJson, makeProviderLabClient } from "./lab-call.mjs";

export const DEFAULT_OUT_STORE = "results-study1d-judgments";
export const ANSWERS = Object.freeze(["Left", "Right", "About the same"]);
/** The three questions, worded exactly as on the human screen (a test pins the two together). */
export const QUESTIONS = Object.freeze([
  { id: "original", text: "Which is more original?" },
  { id: "feasible", text: "Which is more feasible?" },
  { id: "testing", text: "Which would you rather take into testing?" },
]);
/** MEASURED mean output tokens per judge call, by model (issue #190): the 2026-12-11 live calibration, real
 *  `callLab` calls with this file's judge prompt at 0cb0454 on real pairs, the then cap of 4000, no effort;
 *  4 calls per model (max in the comment; figures on issue #190). The reply is a ~40-token JSON object; the rest is
 *  hidden reasoning, billed as output. Small sample: an ESTIMATE, labelled as one wherever printed. */
export const JUDGE_OUTPUT_TOKENS_BY_MODEL = Object.freeze({
  "claude-sonnet-5": 48, // max 106
  "gpt-5.6-sol": 92, // max 111
  "gemini-4-carbon": 435, // max 876
  "grok-4.7": 1847, // max 3851
});
/** Hard cap per call (billed only as generated). 8000, not 4000 (#190): one Grok call in the calibration used
 *  3851 output tokens, within 4% of the old cap. A reply cut at the cap is lost, and its tokens are still billed. */
export const JUDGE_MAX_TOKENS = 8000;

const KEY_ENV = { anthropic: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY", gemini: "GEMINI_API_KEY", xai: "XAI_API_KEY" };
const KEY_FILE = "key.json";

export function parseArgs(argv) {
  const args = { pairs: null, out: DEFAULT_OUT_STORE, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const need = () => {
      if (i + 1 >= argv.length) throw new Error(`judge-pairs: ${a} needs a value`);
      return argv[++i];
    };
    if (a === "--dry-run") args.dryRun = true;
    else if (a === "--pairs") args.pairs = need();
    else if (a === "--out") args.out = need();
    else throw new Error(`judge-pairs: unknown argument '${a}'`);
  }
  if (!args.pairs) throw new Error("judge-pairs: --pairs <dir>/pairs.json is required");
  return args;
}

const exactKeys = (o, keys, what) => {
  const extra = Object.keys(o).filter((k) => !keys.includes(k));
  const missing = keys.filter((k) => !(k in o));
  if (extra.length || missing.length) {
    throw new Error(`judge-pairs: ${what} must have exactly the fields ${keys.join(", ")} (unexpected: ${extra.join(", ") || "none"}; missing: ${missing.join(", ") || "none"}) -- is this really a packet's pairs.json?`);
  }
};

/** Read and validate pairs.json. Refuses key.json by name and any file with fields beyond the packet's four. */
export function loadPairs(path) {
  if (basename(path) === KEY_FILE) throw new Error(`judge-pairs: refusing to read ${KEY_FILE}; judges are given pairs.json only`);
  const text = fs.readFileSync(path, "utf8");
  const doc = JSON.parse(text);
  exactKeys(doc, ["version", "briefs", "pairs"], "pairs file");
  if (doc.version !== 1 || !Array.isArray(doc.briefs) || !Array.isArray(doc.pairs) || doc.pairs.length === 0) throw new Error("judge-pairs: pairs file must be version 1 with non-empty pairs");
  const briefIds = new Set();
  for (const b of doc.briefs) {
    exactKeys(b, ["id", "text"], "a brief");
    briefIds.add(b.id);
  }
  const seen = new Set();
  for (const p of doc.pairs) {
    exactKeys(p, ["id", "briefId", "left", "right"], "a pair");
    if (seen.has(p.id)) throw new Error(`judge-pairs: duplicate pair id '${p.id}'`);
    seen.add(p.id);
    if (!briefIds.has(p.briefId)) throw new Error(`judge-pairs: pair '${p.id}' names unknown brief '${p.briefId}'`);
    if (typeof p.left !== "string" || typeof p.right !== "string" || !p.left || !p.right) throw new Error(`judge-pairs: pair '${p.id}' needs two non-empty idea texts`);
  }
  return { doc, packetHash: createHash("sha256").update(text).digest("hex") };
}

/** The prompt for one order. `first` is shown as Left, `second` as Right. */
export function buildJudgePrompt({ briefText, first, second }) {
  return [
    "Two ideas were written for the same brief. Read both, then answer three questions about them.",
    `Each answer must be exactly one of: ${ANSWERS.map((a) => `"${a}"`).join(", ")}.`,
    "",
    "Brief:",
    briefText,
    "",
    "Left idea:",
    first,
    "",
    "Right idea:",
    second,
    "",
    "Questions:",
    ...QUESTIONS.map((q, i) => `${i + 1}. (${q.id}) ${q.text}`),
    "",
    `Reply with only a JSON object: {${QUESTIONS.map((q) => `"${q.id}": "..."`).join(", ")}}`,
  ].join("\n");
}

const normalize = (v) => {
  if (typeof v !== "string") return null;
  const t = v.trim().toLowerCase();
  if (t === "left") return "Left";
  if (t === "right") return "Right";
  if (t === "about the same" || t === "same") return "About the same";
  return null;
};

/** Parse one reply into { original, feasible, testing } or { error }. Never throws. */
export function parseJudgement(text) {
  const j = extractJson(text);
  if (!j.ok) return { error: j.detail };
  if (!j.value || typeof j.value !== "object" || Array.isArray(j.value)) return { error: "reply is not a JSON object" };
  const out = {};
  for (const q of QUESTIONS) {
    const v = normalize(j.value[q.id]);
    if (v === null) return { error: `no valid answer for '${q.id}' (got ${JSON.stringify(j.value[q.id])})` };
    out[q.id] = v;
  }
  return out;
}

const flip = (a) => (a === "Left" ? "Right" : a === "Right" ? "Left" : a);

/**
 * The order rule. `shown` answers the pair as in pairs.json; `swapped` answered
 * it with the ideas exchanged, so its Left is the shown Right. Per question,
 * agreement is the answer; disagreement is "About the same".
 */
export function combineOrders(shown, swapped) {
  const out = {};
  for (const q of QUESTIONS) out[q.id] = shown[q.id] === flip(swapped[q.id]) ? shown[q.id] : "About the same";
  return out;
}

export const recordKey = (packetHash, model, pairId) => `pairjudge|packet=${packetHash.slice(0, 12)}|model=${model}|pair=${pairId}`;

/** One judge on one pair, both orders. Returns the full store record. Never throws. */
export async function judgePair({ client, model, pair, briefText, packetHash, timestamp }) {
  const key = recordKey(packetHash, model, pair.id);
  const orders = [];
  const costRows = [];
  for (const [order, first, second] of [["shown", pair.left, pair.right], ["swapped", pair.right, pair.left]]) {
    const call = await callLab({ client, model, prompt: buildJudgePrompt({ briefText, first, second }), cellKey: key, timestamp, maxTokens: JUDGE_MAX_TOKENS });
    if (call.costRow) costRows.push(call.costRow);
    let answers = null;
    let state = call.state;
    let detail = call.detail;
    if (call.state === "ok") {
      const p = parseJudgement(call.text);
      if (p.error) {
        state = "unparseable";
        detail = p.error;
      } else answers = p;
    }
    orders.push({ order, state, detail, answers });
  }
  const bothOk = orders.every((o) => o.answers);
  return {
    key,
    armId: null,
    briefId: pair.briefId,
    replicate: 0,
    cfg: packetHash.slice(0, 12),
    result: {
      kind: "pair-judgment",
      packetHash,
      pairId: pair.id,
      model,
      state: bothOk ? "judged" : "missing",
      // null on a missing judgment: never a default answer.
      answers: bothOk ? combineOrders(orders[0].answers, orders[1].answers) : null,
      orders,
      confirmatory: false,
    },
    resolvedModels: { judge: model },
    accounting: { state: "completed" },
    costRows,
  };
}

/**
 * Plan and (unless dryRun) run the judging. All I/O is injected so a test
 * drives it with a MockLabClient and a temp store.
 *
 * @returns {Promise<{planned: number, skipped: number, judged: number, missing: number, estimate: object}>}
 */
export async function runJudging({ doc, packetHash, outStore, client, models = LAB_MODEL_IDS, dryRun = false, timestamp = new Date().toISOString(), log = () => {} }) {
  const briefText = new Map(doc.briefs.map((b) => [b.id, b.text]));
  const todo = [];
  let skipped = 0;
  for (const model of models) {
    for (const pair of doc.pairs) {
      if (outStore.has(recordKey(packetHash, model, pair.id))) skipped += 1;
      else todo.push({ model, pair });
    }
  }
  const calls = [];
  for (const { model, pair } of todo) {
    for (const [first, second] of [[pair.left, pair.right], [pair.right, pair.left]]) {
      calls.push({ model, promptChars: buildJudgePrompt({ briefText: briefText.get(pair.briefId), first, second }).length });
    }
  }
  const estimate = estimateLabCalls({ calls, outputTokensPerCall: JUDGE_OUTPUT_TOKENS_BY_MODEL, timestamp });

  log(`judge-pairs: ${doc.pairs.length} pair(s), packet ${packetHash.slice(0, 12)}; ${todo.length} judgment(s) to make, ${skipped} already stored`);
  log(`  judges    : ${models.join(", ")}`);
  log(`  calls     : ${estimate.calls}  (2 per judgment, one per left/right order)`);
  log(`  ESTIMATE  : ${estimate.inputTokens} in / ${estimate.outputTokens} out tokens (measured per-model output means), ~$${estimate.totalUsd.toFixed(2)}`);
  for (const m of estimate.perModel) log(`    ${m.model.padEnd(16)} ${String(m.calls).padStart(4)} calls  ~$${m.usd.toFixed(2)}`);
  if (dryRun) {
    log("--dry-run: nothing was called and nothing was stored.");
    return { planned: todo.length, skipped, judged: 0, missing: 0, estimate };
  }

  let judged = 0;
  let missing = 0;
  // One lane per judge so four labs run side by side; each lane is sequential.
  await Promise.all(
    models.map(async (model) => {
      for (const t of todo.filter((x) => x.model === model)) {
        const rec = await judgePair({ client, model, pair: t.pair, briefText: briefText.get(t.pair.briefId), packetHash, timestamp });
        outStore.put(rec);
        if (rec.result.state === "judged") judged += 1;
        else missing += 1;
      }
    }),
  );
  log(`Stored ${judged + missing} judgment(s): ${judged} judged, ${missing} missing (refused, failed or unparseable). Descriptive only.`);
  return { planned: todo.length, skipped, judged, missing, estimate };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const { doc, packetHash } = loadPairs(args.pairs);
  if (args.dryRun) {
    // A dry run creates nothing: a missing out store is replaced by one with no records.
    const outStore = fs.existsSync(args.out) ? new ResultsStore(args.out) : { has: () => false };
    await runJudging({ doc, packetHash, outStore, client: null, dryRun: true, log: console.log });
    return;
  }
  const missing = Object.values(KEY_ENV).filter((v) => !process.env[v]);
  if (missing.length) {
    console.error(`FATAL: ${missing.join(", ")} unset -- all four judges must be reachable, or the machine panel would be smaller than registered.`);
    process.exit(1);
  }
  const { AnthropicBatchProvider, OpenAIBatchProvider, GeminiProvider, XAIProvider } = await import("../harness/provider.mjs");
  const client = makeProviderLabClient({
    anthropic: new AnthropicBatchProvider({ apiKey: process.env.ANTHROPIC_API_KEY }),
    openai: new OpenAIBatchProvider({ apiKey: process.env.OPENAI_API_KEY }),
    gemini: new GeminiProvider({ apiKey: process.env.GEMINI_API_KEY }),
    xai: new XAIProvider({ apiKey: process.env.XAI_API_KEY }),
  });
  await runJudging({ doc, packetHash, outStore: new ResultsStore(args.out), client, log: console.log });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`FATAL: ${err && err.message}`);
    process.exit(1);
  });
}
