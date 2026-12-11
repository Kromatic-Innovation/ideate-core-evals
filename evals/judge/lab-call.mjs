// lab-call.mjs — one text completion per lab, metered (issue #208).
//
// The four-lab plumbing that Study 1d's blind shortlist selector
// (select-shortlist.mjs, #208) and its pair judge (judge-pairs.mjs, #209) both
// need and that neither should copy: a prompt goes to one of four labs'
// models, and what comes back is the text, a terminal state, and a ledger row.
//
//   prompt in  ->  { model, lab, state, text, detail, costRow }  out
//
// Deliberately GENERIC. Nothing here knows what a shortlist or a pair is; the
// caller owns the prompt and the parse of the reply.
//
// ── Injectable client ───────────────────────────────────────────────────────
// `callLab` talks to a `client` -- anything with
//   complete({ model, prompt, maxTokens }) -> Promise<{
//     ok: boolean,                  // false = transport/auth failure, no reply
//     text?: string,                // the reply text
//     stopReason?: string,          // normalized: "end_turn" | "max_tokens" | "refusal" | ...
//     usage?: { input_tokens, output_tokens },
//     detail?: string,
//   }>
// Tests use MockLabClient (zero network). The live client,
// `makeProviderLabClient`, drives the SAME single-request transport the
// generation harness uses (AnthropicBatchProvider / OpenAIBatchProvider /
// GeminiProvider / XAIProvider `completeSingleRequest`), so retry, billing
// refusal classification, the force-strip of sampling params and each lab's
// token accounting rule (Gemini/xAI reasoning tokens billed as output) are the
// ones the rest of the study already trusts. Selection calls are synchronous:
// two of the four labs have no batch path.
//
// ── States ──────────────────────────────────────────────────────────────────
//   "ok"       a reply came back and the lab did not decline.
//   "refused"  the lab declined (stop reason "refusal", or a short reply that
//              reads as a decline -- see detectRefusal).
//   "error"    no usable reply: transport failure, missing key, empty text.
// Parse failure is the CALLER's to detect (it knows the expected shape);
// `extractJson` below is the shared tolerant extractor so a fenced or
// chatty reply is handled identically by every consumer.
//
// ── Metering ────────────────────────────────────────────────────────────────
// Every call that consumed tokens yields a `costRow` (lib/accounting.mjs),
// tokens x model x timestamp with no dollar figure, priced at READ time. A
// refusal still carries a row: the lab billed for it.
import { costRow } from "../../lib/accounting.mjs";
import { priceRow, providerOf, RATE_TABLE } from "../../lib/price.mjs";

/** The four labs' selector/judge models, one per lab, in the order the study names them. */
export const LAB_MODELS = Object.freeze({
  anthropic: "claude-sonnet-5",
  openai: "gpt-5.6-sol",
  gemini: "gemini-4-carbon",
  xai: "grok-4.7",
});

/** The four model ids as an array (frozen), in lab order. */
export const LAB_MODEL_IDS = Object.freeze(Object.values(LAB_MODELS));

/** Output ceiling per call. Reasoning models bill hidden reasoning as output,
 *  so this is generous; it is a cap, billed only as generated. */
export const LAB_MAX_TOKENS = 16000;

/** Fallback output-token allowance per call, for --dry-run pricing of a model
 *  with no measured figure below. A ranking reply is ~60 visible tokens; the
 *  rest is headroom for reasoning that the reasoning labs bill as output. NOT a
 *  measurement: a dry-run figure is an estimate and is labelled as one
 *  wherever it is printed. */
export const ESTIMATED_OUTPUT_TOKENS_PER_CALL = 4000;

/** MEASURED mean output tokens per shortlist-selector call, by model (issue
 *  #190). From the 2026-12-11 live calibration: real `callLab` calls with the
 *  repo's own selector prompt at 0cb0454, on two real 60-idea pools (biz-02,
 *  prod-01 from data/study1-stage1c, ideas trimmed to 55 words), production
 *  maxTokens, no effort set; 2 calls per model (max in the comment). The
 *  figures are posted on issue #190. Small sample: an estimate, not a bound.
 *  Hidden reasoning is billed as output, which is why grok-4.7 is so high. */
export const SELECTOR_OUTPUT_TOKENS_BY_MODEL = Object.freeze({
  "claude-sonnet-5": 32, // max 32
  "gpt-5.6-sol": 332, // max 388
  "gemini-4-carbon": 1954, // max 2017
  "grok-4.7": 9767, // max 10731
});

const REFUSAL_OPENERS = /^\s*(i\s+(can(?:no|')t|can not|won't|will not|am (?:unable|not able))|i'm\s+(sorry|unable|not able)|sorry,|as an ai)/i;

/**
 * Did the lab decline? True when the normalized stop reason is "refusal" (the
 * providers map Anthropic's refusal and OpenAI's content_filter to it), or the
 * reply is short and OPENS like a decline. The text rule is deliberately
 * conservative -- it only fires on a short reply, so a long ranking that
 * happens to contain "I can't" is never misread.
 */
export function detectRefusal({ stopReason, text } = {}) {
  if (stopReason === "refusal") return true;
  if (typeof text !== "string") return false;
  const t = text.trim();
  return t.length > 0 && t.length < 400 && REFUSAL_OPENERS.test(t);
}

/**
 * Pull the first JSON value out of a reply that may be fenced or wrapped in
 * prose. Returns `{ ok: true, value }` or `{ ok: false, detail }`. Never
 * throws. Tries the whole text, then a ```fence```, then the first balanced
 * `[...]` or `{...}` span.
 */
export function extractJson(text) {
  if (typeof text !== "string" || text.trim() === "") return { ok: false, detail: "empty reply" };
  const attempts = [text.trim()];
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) attempts.push(fence[1].trim());
  for (const open of ["[", "{"]) {
    const close = open === "[" ? "]" : "}";
    const start = text.indexOf(open);
    const end = text.lastIndexOf(close);
    if (start >= 0 && end > start) attempts.push(text.slice(start, end + 1));
  }
  for (const a of attempts) {
    try {
      return { ok: true, value: JSON.parse(a) };
    } catch {
      /* try the next shape */
    }
  }
  return { ok: false, detail: `no parseable JSON in reply (head: ${JSON.stringify(text.slice(0, 120))})` };
}

/**
 * One metered completion against one lab's model.
 *
 * @param {object} o
 *   @param {{complete: Function}} o.client   see the header
 *   @param {string} o.model                  one of LAB_MODEL_IDS (any id the rate table knows)
 *   @param {string} o.prompt
 *   @param {string} o.cellKey                ledger key this spend is charged under
 *   @param {string} o.timestamp              ISO 8601, caller-supplied (replayability)
 *   @param {number} [o.maxTokens]
 * @returns {Promise<{model: string, lab: string, state: "ok"|"refused"|"error",
 *   terminalState: "completed"|"failed", text: string|null, stopReason: string|null,
 *   detail: string, costRow: object|null}>}
 */
export async function callLab({ client, model, prompt, cellKey, timestamp, maxTokens = LAB_MAX_TOKENS }) {
  if (!client || typeof client.complete !== "function") throw new Error("callLab: client with complete() is required");
  if (typeof prompt !== "string" || prompt === "") throw new Error("callLab: prompt must be a non-empty string");
  const lab = providerOf(model);
  let reply;
  try {
    reply = await client.complete({ model, prompt, maxTokens });
  } catch (err) {
    reply = { ok: false, detail: `client threw: ${err && err.message}` };
  }
  reply = reply || { ok: false, detail: "client returned nothing" };
  const usage = reply.usage || null;
  const row =
    usage && (usage.input_tokens || usage.output_tokens)
      ? costRow({
          cellKey,
          timestamp,
          billing_mode: "api",
          pricing_regime: "single",
          model,
          input_tokens: usage.input_tokens || 0,
          output_tokens: usage.output_tokens || 0,
        })
      : null;
  const base = { model, lab, stopReason: reply.stopReason ?? null, costRow: row };
  if (!reply.ok) {
    return { ...base, state: "error", terminalState: "failed", text: null, detail: reply.detail || "transport failure" };
  }
  if (detectRefusal(reply)) {
    return { ...base, state: "refused", terminalState: "completed", text: reply.text ?? null, detail: `refusal (stop reason ${reply.stopReason ?? "none"})` };
  }
  if (typeof reply.text !== "string" || reply.text.trim() === "") {
    return { ...base, state: "error", terminalState: "failed", text: null, detail: `empty reply (stop reason ${reply.stopReason ?? "none"})` };
  }
  return { ...base, state: "ok", terminalState: "completed", text: reply.text, detail: reply.stopReason === "max_tokens" ? "reply hit max_tokens" : "" };
}

/**
 * Dry-run pricing: what a plan of calls would cost at RATE_TABLE, with nothing
 * called. Input tokens are estimated at 4 characters per token.
 *
 * @param {object} o
 *   @param {Array<{model: string, promptChars: number}>} o.calls  one entry per planned call
 *   @param {number|Record<string, number>} [o.outputTokensPerCall]
 *     one figure for every call, or a per-model map; a model absent from the
 *     map is priced at ESTIMATED_OUTPUT_TOKENS_PER_CALL
 *   @param {string} [o.timestamp]  ISO 8601 the calls would be priced at (dated rate regimes)
 *   @param {object} [o.rateTable]
 * @returns {{ calls: number, inputTokens: number, outputTokens: number, totalUsd: number,
 *   perModel: Array<{model: string, calls: number, inputTokens: number, outputTokens: number, usd: number}>,
 *   estimate: true }}
 */
export function estimateLabCalls({ calls, outputTokensPerCall = ESTIMATED_OUTPUT_TOKENS_PER_CALL, timestamp = new Date().toISOString(), rateTable = RATE_TABLE }) {
  const outputFor = (model) => {
    if (typeof outputTokensPerCall === "number") return outputTokensPerCall;
    const v = outputTokensPerCall && outputTokensPerCall[model];
    return Number.isFinite(v) ? v : ESTIMATED_OUTPUT_TOKENS_PER_CALL;
  };
  const byModel = new Map();
  for (const c of calls) {
    const m = byModel.get(c.model) || { model: c.model, calls: 0, inputTokens: 0, outputTokens: 0 };
    m.calls += 1;
    m.inputTokens += Math.ceil(c.promptChars / 4);
    m.outputTokens += outputFor(c.model);
    byModel.set(c.model, m);
  }
  const perModel = [];
  for (const m of byModel.values()) {
    const priced = priceRow(
      costRow({ cellKey: "dry-run", timestamp, billing_mode: "api", pricing_regime: "single", model: m.model, input_tokens: m.inputTokens, output_tokens: m.outputTokens }),
      rateTable,
    );
    perModel.push({ ...m, usd: priced.total });
  }
  perModel.sort((a, b) => a.model.localeCompare(b.model));
  return {
    calls: calls.length,
    inputTokens: perModel.reduce((a, m) => a + m.inputTokens, 0),
    outputTokens: perModel.reduce((a, m) => a + m.outputTokens, 0),
    totalUsd: perModel.reduce((a, m) => a + m.usd, 0),
    perModel,
    estimate: true,
  };
}

/**
 * A scripted client for tests: no network. `replyFor(req)` returns the reply
 * for one call (default: an ok reply of `[]`); `failFor` maps model -> a reply
 * override. Every request is recorded in `.calls`, the spy "--dry-run calls
 * nothing" asserts against.
 */
export class MockLabClient {
  constructor({ replyFor, failFor = new Map() } = {}) {
    this.replyFor = replyFor || (() => ({ text: "[]" }));
    this.failFor = failFor;
    this.calls = [];
  }

  async complete(req) {
    this.calls.push(req);
    const forced = this.failFor.get(req.model);
    const r = forced || this.replyFor(req);
    if (r.ok === false) return r;
    return { ok: true, stopReason: "end_turn", usage: { input_tokens: Math.ceil(req.prompt.length / 4), output_tokens: 20 }, ...r };
  }
}

/**
 * The live client: routes each call to the lab's own generation provider
 * (`providers` keyed "anthropic" | "openai" | "gemini" | "xai", exactly the map
 * evals/run.mjs's wireGenerationProviders builds). A lab with no key is an
 * `error` reply that names the variable -- never a thrown exception, so one
 * missing lab cannot take the others down.
 */
export function makeProviderLabClient(providers) {
  return {
    async complete({ model, prompt, maxTokens }) {
      const prov = providers[providerOf(model)];
      if (!prov) return { ok: false, detail: `no provider wired for '${providerOf(model)}'` };
      if (!prov.apiKey) return { ok: false, detail: `no apiKey for '${providerOf(model)}' (${prov.apiKeyEnv || "its key variable"} unset)` };
      const tokensByModel = {};
      const classification = { transportError: false, rateLimited: false, timedOut: false, abandoned: [] };
      const diagnostics = [];
      const ctx = { addUsage: (m, u) => prov.accumulateUsage(tokensByModel, m, u), classification, diagnostics, cellMaxTokens: 0 };
      const res = await prov.completeSingleRequest({ model, prompt, maxTokens }, ctx);
      const usage = tokensByModel[model] || null;
      if (!res || res.ok !== true) {
        const kind = classification.paymentRequired ? "payment_required" : classification.rateLimited ? "rate_limited" : "transport_error";
        return { ok: false, usage, detail: `${model}: ${kind}` };
      }
      return { ok: true, text: res.text, stopReason: diagnostics[0] && diagnostics[0].stopReason, usage };
    },
  };
}
