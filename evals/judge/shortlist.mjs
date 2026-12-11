// shortlist.mjs — the blind shortlist selection, as pure pieces (issue #208).
//
// select-shortlist.mjs is a thin CLI over this module. Everything that decides
// WHICH five ideas come out lives here, exported, so tests drive it with
// MockLabClient and fixture vectors and no network.
//
// THE PROCEDURE (one pool of ~60 ideas -> one shortlist of five)
//   1. Four selectors, one per lab (LAB_MODEL_IDS). Each sees the brief and the
//      pool, de-identified (deidentifyPool: text only) and shuffled with its
//      OWN seed (orderCandidates), labelled by position in that shuffle. Each
//      returns its ten best, in rank order. The instruction is one fixed
//      string, identical for every pool.
//   2. Borda: 10 points for first ... 1 for tenth, summed across the usable
//      replies. A refused / unparseable / errored reply is recorded and left
//      OUT of the count. Fewer than two usable replies -> `selection-failed`,
//      no shortlist.
//   3. Top five by total. Ties broken by a seeded shuffle (same seed, same
//      answer).
//   4. Same-cluster rule: walking the ranking, an idea whose cluster (at the
//      registered distance threshold) already holds a chosen idea is dropped
//      and the next idea takes its place.
//   5. Optional control: five ideas drawn uniformly at random, seeded, from the
//      pool's ideas NOT on the shortlist.
//
// WHY BORDA, NOT "TOP BY ANY SELECTOR". One model's first choice that three
// others never ranked totals 10; an idea all four ranked third totals 32. The
// shortlist is what the selectors AGREE on, which is the point of using four
// labs: no lab's taste decides alone.
//
// DECISIONS THE ISSUE LEFT OPEN (each is a named constant or documented rule)
//   * A reply is usable only with at least MIN_RANKED_IDS valid, distinct
//     ideas; a one-idea "ranking" would let a degenerate reply cast a full
//     vote. Unknown / duplicate labels are dropped; extras past RANK_DEPTH are
//     ignored.
//   * Only ideas ranked by at least one usable selector can be shortlisted. If
//     the cluster rule leaves fewer than five of them, the pool is
//     `selection-failed` (reason "too-few-distinct-ranked") rather than padded
//     with ideas no selector chose.
//   * The random control draws from the SAME pool the shortlist came from.
import { deidentifyPool } from "./deidentify.mjs";
import { orderCandidates, mulberry32, seedFromParts } from "./order.mjs";
import { callLab, extractJson, LAB_MODEL_IDS } from "./lab-call.mjs";
import { clusterByThreshold, poolFromDistances } from "../metrics/clustering.mjs";
import { VOYAGE_CLUSTER_DISTANCE_THRESHOLD } from "../metrics/voyage-calibration.mjs";
import { wordCount } from "../harness/prompts.mjs";
import { createHash } from "node:crypto";
import { costRow } from "../../lib/accounting.mjs";

export const SHORTLIST_SIZE = 5;
export const RANK_DEPTH = 10;
export const MIN_USABLE_REPLIES = 2;
export const MIN_RANKED_IDS = 5;
export const SELECTOR_MODELS = LAB_MODEL_IDS;
export const DEFAULT_OUT_STORE = "results-study1d-shortlists";

/** The one fixed instruction, identical for every pool (issue #208). */
export const SELECTOR_INSTRUCTION =
  "Which of these ideas would you most recommend the team take into testing for this brief, weighing " +
  "originality and feasibility?";

const BORDA_TOP = RANK_DEPTH; // 10 points for first, 1 for tenth

/**
 * The selector prompt. `ideaTexts` are already de-identified and already in
 * this selector's shuffled order; labels are 1-based positions in that order.
 */
export function buildSelectorPrompt(briefText, ideaTexts) {
  const list = ideaTexts.map((t, i) => `${i + 1}. ${t}`).join("\n");
  return (
    `BRIEF:\n${briefText}\n\n` +
    `IDEAS (${ideaTexts.length}):\n${list}\n\n` +
    `${SELECTOR_INSTRUCTION} Choose your ${RANK_DEPTH} best, best first.\n\n` +
    `Reply with ONLY a JSON array of exactly ${RANK_DEPTH} idea numbers in rank order (best first), ` +
    `for example [14, 3, 27]. No other text, no markdown fence.`
  );
}

/**
 * Show one selector the pool: de-identify, shuffle with the per-model seed,
 * label by position. Returns the prompt and the label -> pool-index map the
 * parse needs. Persona, model, round and ids never enter the prompt.
 */
export function presentPool({ briefText, pool, model, sourceKey, seed }) {
  const texts = deidentifyPool(pool).map((c) => c.text);
  const order = orderCandidates(texts.map((_, i) => i), seedFromParts("present", model, sourceKey, seed));
  return { prompt: buildSelectorPrompt(briefText, order.map((i) => texts[i])), labelToIndex: order };
}

/**
 * Parse one selector's reply into pool indices (best first). Accepts a bare
 * JSON array or `{ "ranking": [...] }`; numbers or numeric strings.
 * @returns {{ok: true, ranking: number[]} | {ok: false, detail: string}}
 */
export function parseRanking(text, labelToIndex) {
  const parsed = extractJson(text);
  if (!parsed.ok) return { ok: false, detail: parsed.detail };
  let arr = parsed.value;
  if (arr && !Array.isArray(arr) && typeof arr === "object") arr = arr.ranking ?? arr.ideas ?? arr.top ?? null;
  if (!Array.isArray(arr)) return { ok: false, detail: "reply is not a JSON array of idea numbers" };
  const seen = new Set();
  const ranking = [];
  for (const raw of arr) {
    const label = typeof raw === "string" && /^\s*\d+\s*$/.test(raw) ? Number(raw) : raw;
    if (!Number.isInteger(label) || label < 1 || label > labelToIndex.length) continue;
    const idx = labelToIndex[label - 1];
    if (seen.has(idx)) continue;
    seen.add(idx);
    ranking.push(idx);
    if (ranking.length === RANK_DEPTH) break;
  }
  if (ranking.length < MIN_RANKED_IDS) return { ok: false, detail: `only ${ranking.length} valid idea numbers (need >= ${MIN_RANKED_IDS})` };
  return { ok: true, ranking };
}

/**
 * Borda totals. `rankings` is one array of pool indices per USABLE reply, best
 * first; first place earns RANK_DEPTH points, tenth earns 1, unranked 0.
 * @returns {number[]} totals[i] for pool index i
 */
export function bordaTotals(rankings, poolSize) {
  const totals = new Array(poolSize).fill(0);
  for (const r of rankings) {
    r.slice(0, RANK_DEPTH).forEach((idx, pos) => {
      totals[idx] += BORDA_TOP - pos;
    });
  }
  return totals;
}

/**
 * Pool indices ranked by Borda total, descending, ties broken by a seeded
 * shuffle. Only ideas with a total above zero (ranked by some selector) appear.
 */
export function rankByBorda(totals, tieSeed) {
  const tieOrder = orderCandidates(totals.map((_, i) => i), tieSeed);
  const tiePos = new Map(tieOrder.map((idx, p) => [idx, p]));
  return totals
    .map((t, i) => i)
    .filter((i) => totals[i] > 0)
    .sort((a, b) => totals[b] - totals[a] || tiePos.get(a) - tiePos.get(b));
}

/**
 * The same-cluster rule. Walk the ranking; an idea whose cluster already holds
 * a chosen idea is dropped (the LOWER one of the two, since the ranking is
 * best-first) and the walk continues until `size` ideas are chosen.
 * @param {number[]} ranked  pool indices, best first
 * @param {number[]|null} assignments  cluster id per pool index (null = no clustering)
 * @returns {number[]} up to `size` pool indices, best first
 */
export function applyClusterRule(ranked, assignments, size = SHORTLIST_SIZE) {
  const chosen = [];
  const taken = new Set();
  for (const idx of ranked) {
    if (chosen.length === size) break;
    const c = assignments ? assignments[idx] : idx;
    if (taken.has(c)) continue;
    taken.add(c);
    chosen.push(idx);
  }
  return chosen;
}

/**
 * The random control: `size` ideas drawn uniformly at random, seeded, from the
 * pool's ideas not in `excluded`. Never overlaps the shortlist.
 * @returns {number[]} pool indices
 */
export function drawControl(poolSize, excluded, seed, size = SHORTLIST_SIZE) {
  const skip = new Set(excluded);
  const eligible = [];
  for (let i = 0; i < poolSize; i++) if (!skip.has(i)) eligible.push(i);
  return orderCandidates(eligible, seed).slice(0, size);
}

/**
 * Cluster assignments for a pool, from the best source available:
 *   1. the cell's stored vectors (`result.pool`), if one per candidate;
 *   2. its stored pairwise distances (`result.poolDistances`, the committed
 *      data/ form), if sized to the candidates;
 *   3. an injected embedder (`embedder.embed(texts)`), the only path that can
 *      cost money.
 * Returns `{ assignments, source }`, or throws if none is available -- a
 * shortlist without the same-cluster rule is not the registered procedure.
 */
export async function clusterAssignments({ result, texts, embedder, threshold = VOYAGE_CLUSTER_DISTANCE_THRESHOLD }) {
  const n = texts.length;
  let pool = null;
  let source = null;
  if (result && Array.isArray(result.pool) && result.pool.length === n) {
    pool = result.pool;
    source = "stored-vectors";
  } else if (result && result.poolDistances && result.poolDistances.n === n) {
    pool = poolFromDistances(result.poolDistances);
    source = "stored-distances";
  } else if (embedder) {
    pool = await embedder.embed(texts);
    source = "embedder";
  }
  if (!pool) {
    throw new Error(
      `clusterAssignments: no embeddings for a pool of ${n} -- the cell carries neither a matching result.pool nor result.poolDistances, and no embedder was supplied`,
    );
  }
  return { assignments: clusterByThreshold(pool, threshold).assignments, source };
}

/** Hash of everything that defines the selector: the cfg stamped on each record. */
export function selectorConfigHash({ seed, threshold, models = SELECTOR_MODELS } = {}) {
  const canon = (v) =>
    Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v;
  const payload = canon({ instruction: SELECTOR_INSTRUCTION, models, rankDepth: RANK_DEPTH, size: SHORTLIST_SIZE, minUsable: MIN_USABLE_REPLIES, minRanked: MIN_RANKED_IDS, seed, threshold });
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 12);
}

/** Normalize stored candidates into pool members with stable ids. */
export function poolFromCandidates(candidates) {
  return candidates.map((c, i) => {
    const text = typeof c === "string" ? c : c.text;
    const o = typeof c === "string" ? {} : c;
    return {
      id: o.id ?? `c${i}`,
      text,
      persona: o.persona ?? null,
      model: o.model ?? null,
      round: o.round ?? null,
      wordCount: Number.isFinite(o.wordCount) ? o.wordCount : wordCount(text),
    };
  });
}

/**
 * The pure core: replies + clusters + seeds -> a verdict. No I/O.
 * @param {object} o
 *   @param {Array<{id,text,persona,model,round,wordCount}>} o.pool
 *   @param {Array<{model, state, ranking: number[]|null, detail}>} o.replies  ranking = pool indices
 *   @param {number[]|null} o.assignments
 *   @param {number} o.seed
 *   @param {string} o.sourceKey
 *   @param {boolean} [o.control]
 * @returns {{state, reason, shortlist, control, totals}}
 */
export function decideShortlist({ pool, replies, assignments, seed, sourceKey, control = false }) {
  const usable = replies.filter((r) => r.state === "ok" && Array.isArray(r.ranking));
  if (usable.length < MIN_USABLE_REPLIES) {
    return { state: "selection-failed", reason: `fewer than ${MIN_USABLE_REPLIES} usable selector replies (${usable.length})`, shortlist: [], control: null, totals: null };
  }
  const totals = bordaTotals(usable.map((r) => r.ranking), pool.length);
  const ranked = rankByBorda(totals, seedFromParts("tie", sourceKey, seed));
  const chosen = applyClusterRule(ranked, assignments, SHORTLIST_SIZE);
  if (chosen.length < SHORTLIST_SIZE) {
    return { state: "selection-failed", reason: "too-few-distinct-ranked", shortlist: [], control: null, totals };
  }
  const entry = (i, withBorda) => {
    const { id, text, persona, model, round, wordCount: wc } = pool[i];
    return withBorda ? { id, text, persona, model, round, wordCount: wc, borda: totals[i] } : { id, text, persona, model, round, wordCount: wc };
  };
  return {
    state: "selected",
    reason: null,
    shortlist: chosen.map((i) => entry(i, true)),
    control: control ? drawControl(pool.length, chosen, seedFromParts("control", sourceKey, seed)).map((i) => entry(i, false)) : null,
    totals,
  };
}

/**
 * Run the four selectors on one pool and build the store record. Network only
 * through `client` (injectable); nothing is written here.
 *
 * @param {object} o
 *   @param {string} o.sourceKey   the generation cell's key
 *   @param {object} o.cell        { armId, briefId, replicate }
 *   @param {string} o.briefText
 *   @param {Array}  o.candidates  the cell's stored candidates
 *   @param {object} [o.result]    the cell's stored result (for stored embeddings)
 *   @param {object} o.client      lab-call client
 *   @param {object} [o.embedder]
 *   @param {number} o.seed
 *   @param {number} [o.threshold]
 *   @param {boolean} [o.control]  also draw the random control
 *   @param {string} o.timestamp
 *   @param {string[]} [o.models]
 * @returns {Promise<object>} a record for ResultsStore.put
 */
export async function selectForCell({ sourceKey, cell, briefText, candidates, result, client, embedder, seed, threshold = VOYAGE_CLUSTER_DISTANCE_THRESHOLD, control = false, timestamp, models = SELECTOR_MODELS }) {
  const pool = poolFromCandidates(candidates);
  const costRows = [];
  const replies = [];
  for (const model of models) {
    const { prompt, labelToIndex } = presentPool({ briefText, pool, model, sourceKey, seed });
    const call = await callLab({ client, model, prompt, cellKey: `shortlist|src=${sourceKey}`, timestamp });
    if (call.costRow) costRows.push(call.costRow);
    if (call.state !== "ok") {
      replies.push({ model, state: call.state, ranking: null, detail: call.detail });
      continue;
    }
    const parsed = parseRanking(call.text, labelToIndex);
    replies.push(
      parsed.ok
        ? { model, state: "ok", ranking: parsed.ranking, detail: call.detail }
        : { model, state: "parse-failed", ranking: null, detail: parsed.detail },
    );
  }

  let assignments = null;
  let clusterSource = null;
  if (replies.filter((r) => r.state === "ok").length >= MIN_USABLE_REPLIES) {
    const before = embedder && embedder.usage ? embedder.usage.total_tokens : 0;
    const c = await clusterAssignments({ result, texts: pool.map((p) => p.text), embedder, threshold });
    assignments = c.assignments;
    clusterSource = c.source;
    const spent = c.source === "embedder" && embedder.usage ? embedder.usage.total_tokens - before : 0;
    if (spent > 0) {
      costRows.push(costRow({ cellKey: `shortlist|src=${sourceKey}`, timestamp, billing_mode: "api", pricing_regime: "single", model: embedder.modelId, input_tokens: spent, output_tokens: 0 }));
    }
  }
  const verdict = decideShortlist({ pool, replies, assignments, seed, sourceKey, control });
  // Rankings are stored as the pool ids the selectors chose, never as shuffled labels.
  const selectorReplies = replies.map((r) => ({ ...r, ranking: r.ranking ? r.ranking.map((i) => pool[i].id) : null }));
  return {
    key: `shortlist|src=${sourceKey}`,
    armId: cell.armId,
    briefId: cell.briefId,
    replicate: cell.replicate,
    cfg: selectorConfigHash({ seed, threshold, models }),
    result: {
      kind: "shortlist",
      sourceKey,
      state: verdict.state,
      shortlist: verdict.shortlist,
      control: verdict.control,
      selectorReplies,
      reason: verdict.reason,
      seed,
      clusterSource,
      confirmatory: false,
    },
    resolvedModels: { selectors: models },
    accounting: { state: "completed" },
    costRows,
  };
}
