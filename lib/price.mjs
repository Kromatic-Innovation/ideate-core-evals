// price.mjs — read-time pricing from a pinned, dated rate table (issue #7).
//
// ── Why read-time (cwc#1639 / cron-fleet#35 / cron-fleet#75) ────────────────
// lib/accounting.mjs's costRow() REFUSES to accept a `cost_usd` field — the
// ledger stores tokens x model x timestamp x billing_mode, never a derived
// dollar figure. That is deliberate: a row carrying a persisted dollar figure
// with no token counts can never be repriced when a rate changes, which is
// the exact defect cron-fleet#75 exists to fix. This module is the pricing
// layer that reads those rows and produces dollar figures AT READ TIME.
//
// The discipline that makes this work: pricing is a PURE FUNCTION of
// (cost rows, rate table). It never writes anything back to the ledger. Swap
// the rate table, re-run priceRows() over the same stored rows, get a new
// total -- no re-collection, no re-running the study. That purity is what
// "re-pricing the whole study is one command" (an acceptance criterion)
// actually means in code: there is no code path here that could make the
// re-price depend on anything other than its two arguments.
//
// ── The runner's INTERIM pricer (superseded) ─────────────────────────────────
// evals/harness/runner.mjs shipped `interimPriceGrid` in #5 as a placeholder
// so --max-spend/--dry-run had *something* to price the PLANNED grid against
// before this module existed. That estimator prices future, not-yet-run
// cells from a coarse token ESTIMATE (docs/PREREGISTRATION.md §8.2's
// "~16k in / 9k out" projection) -- it has no ledger rows to read yet. This
// module is the opposite direction: it prices ACTUAL cost rows already
// recorded by lib/accounting.mjs's costRow(), after a cell has run. Both are
// legitimate and serve different moments (pre-flight estimate vs. actual
// spend), but only this one is "the authoritative cost ledger's pricer" the
// pre-registration §7 promises. See `runnerPriceGrid` below for a thin
// adapter that lets the ESTIMATOR seam in runner.mjs be driven by rows priced
// through this table's rates, if a caller wants that -- it does not replace
// interimPriceGrid, which prices a *plan*, not *rows*.

// ── The rate table ────────────────────────────────────────────────────────
//
// Every entry is DATED and PINNED, and carries a `source` for exactly where
// the number came from -- both are acceptance criteria (issue #7: "Every
// rate entry carries a source URL and a date"). `in`/`out` are USD per
// million tokens (MTok), matching docs/PREREGISTRATION.md §8.1's units.
// `unverified: true` marks a rate that could NOT be confirmed against the
// vendor's own pricing page -- see the OpenAI section below for what that
// means concretely for this table.
//
// Anthropic rows: VERIFIED first-party 2026-09-08 against
// platform.claude.com's own pricing and models pages -- see
// ANTHROPIC_PRICE_VERIFICATION below for the full check. They were
// previously sourced to the `claude-api` skill's cached "Current Models"
// table (cache date 2026-06-24), which is a SECOND-HAND source: the same
// shape Appendix A item 5 already corrected once for the OpenAI rows, and
// the shape that let the Sonnet 5 row go stale (#143). Three of the four
// Anthropic rows were right; one was not:
//   Opus 5    -> claude-opus-5:    $5.00 / $25.00  (unchanged)
//   Sonnet 5  -> claude-sonnet-5:  $2.00 / $10.00  (WAS $3.00 / $15.00 -- see below)
//   Haiku 4.5 -> claude-haiku-4-5: $1.00 / $5.00   (unchanged)
//   Sonnet 4.6 -> claude-sonnet-4-6: $3.00 / $15.00 (unchanged; judge roster)
//
// The Sonnet 5 correction, and why the intro-rate regime is GONE rather
// than kept as history: $2/$10 was announced at launch as introductory
// pricing through 2026-08-31, and the scheduled 2026-09-01 increase to
// $3/$15 was cancelled -- the pricing page now records $2/$10 as the
// standard price with no expiry. So Sonnet 5 has billed at $2/$10 for its
// entire life. The old row's `introUntil`/`introRate` pair described a rate
// CHANGE that never happened; keeping it would preserve a fiction, and
// dropping it reprices no historical row (both sides of that boundary were
// always $2/$10). The dated-regime machinery itself stays -- see
// resolveBaseRate() -- because the CFO contract needs it the moment a real
// rate change lands; it simply has no live row to apply to today.
//
// (arms.config.json's model IDs -- claude-opus-5, claude-sonnet-5,
// claude-haiku-4-5 -- are ALSO the first-party Claude API IDs; an earlier
// version of this comment claimed Opus 5's wire id was `claude-opus-4-8`,
// which the 2026-09-08 check disproves: `claude-opus-5` is both the API ID
// and the alias, and Opus 4.8 is a separate legacy model at the same rate.
// This table keys by the arms.config.json id AS WRITTEN so a lookup never
// has to translate; see RATE_TABLE_KEY_NOTE below.)
//
// OpenAI rows: VERIFIED against the official pricing page during this
// session -- see the OPENAI_PRICE_VERIFICATION block below for the exact
// check (URL, date, numbers found). The pre-registration explicitly flagged
// its OpenAI numbers as "aggregator sites, not openai.com -- must verify"
// (docs/PREREGISTRATION.md §8.1); this is that verification.
const RATE_TABLE_DATE = "2026-07-31";

// arms.config.json's OpenAI slots now carry REAL, first-party-verified OpenAI
// model ids (issue #22): gpt-5.6-terra (mid tier) and gpt-5.6-sol (flagship
// tier), chosen to sit in the same relative tier the pre-registration's §8.1
// range implied ("~2.00-5.00 in / ~12.00-30.00 out") -- see
// OPENAI_PRICE_VERIFICATION for why these two, not an older GPT-5 family
// member. This table keys by those exact ids, so runnerPriceGrid() and
// priceRow() look up an arm slot's `model` (or a tokens_by_model key) directly
// with no translation step. (The earlier UNVERIFIED placeholders
// "openai-mid-tier"/"openai-large-tier" were replaced with these ids in #22.)
const RATE_TABLE_KEY_NOTE =
  "Keys match the exact model id strings arms.config.json uses (its arm slots' `model` field, e.g. 'claude-opus-5', 'gpt-5.6-terra') -- the vendor's own wire id where the two differ. This lets callers look up a row's `model` (or a tokens_by_model key) directly with no translation step.";

export const RATE_TABLE = {
  // ── Anthropic (source: platform.claude.com, VERIFIED first-party
  //    2026-09-08 -- see ANTHROPIC_PRICE_VERIFICATION below) ────────────────
  "claude-opus-5": {
    in: 5.0,
    out: 25.0,
    source: "https://platform.claude.com/docs/en/about-claude/pricing (model pricing table, Claude Opus 5)",
    date: "2026-09-08",
    verified: true,
  },
  "claude-sonnet-5": {
    in: 2.0,
    out: 10.0,
    // $2/$10 is the STANDARD price, not an introductory one. It shipped as
    // introductory pricing through 2026-08-31; the pricing page's Sonnet 5
    // note records that the scheduled 2026-09-01 increase to $3/$15 will not
    // occur and that $2/$10 is now standard. There is therefore no dated
    // regime on this row: every Sonnet 5 token ever billed priced at $2/$10.
    // Was $3.00/$15.00 with an introUntil pair until #143 -- a 50%
    // overstatement on the study's most-used model.
    source: "https://platform.claude.com/docs/en/about-claude/pricing (model pricing table + the Claude Sonnet 5 introductory-pricing note)",
    date: "2026-09-08",
    verified: true,
  },
  "claude-haiku-4-5": {
    in: 1.0,
    out: 5.0,
    source: "https://platform.claude.com/docs/en/about-claude/pricing (model pricing table, Claude Haiku 4.5)",
    date: "2026-09-08",
    verified: true,
  },
  // Voyage-4-lite embeddings: input-only pricing (no output tokens for an
  // embedder). +200M free tokens/account per the pre-registration; not
  // modeled as a discount here (see priceRow() note) because a free
  // allocation is an account-level counter this pure function has no access
  // to -- it prices as if every token were billed, which is the correct
  // upper bound for a study-cost projection.
  "voyage-4-lite": {
    in: 0.02,
    out: 0, // embeddings have no output-token dimension
    source: "claude-api skill / docs/PREREGISTRATION.md §8.1 (Voyage-4-lite embeddings)",
    date: "2026-06-24",
    notes: "+200M free tokens/account (not modeled -- prices the full token count); batch -33% (not -50%, see BATCH_DISCOUNT_BY_MODEL)",
  },

  // ── OpenAI (source: developers.openai.com/api/docs/pricing, VERIFIED
  //    against the official page this session -- see
  //    OPENAI_PRICE_VERIFICATION below for the full check) ───────────────
  //
  // arms.config.json's G/H OpenAI slots use these real ids directly (issue
  // #22): gpt-5.6-terra (mid tier) and gpt-5.6-sol (flagship tier) -- OpenAI's
  // current mid- and flagship-tier general-purpose models, matching the
  // pre-registration's intended tier split ("OpenAI (mid/large tiers)").
  "gpt-5.6-terra": {
    in: 2.0,
    out: 12.0,
    source: "https://developers.openai.com/api/docs/pricing (verified against official page; canonical URL -- openai.com/api/pricing redirects here)",
    date: "2026-07-31",
    tier: "mid",
    verified: true,
  },
  "gpt-5.6-sol": {
    in: 5.0,
    out: 30.0,
    source: "https://developers.openai.com/api/docs/pricing (verified against official page; canonical URL -- openai.com/api/pricing redirects here)",
    date: "2026-07-31",
    tier: "flagship",
    verified: true,
  },
  // gpt-5.6-luna: added for the JUDGE_MODELS roster (evals/judge/config.mjs,
  // issue #45 SHOULD item) -- the rate was already captured in
  // OPENAI_PRICE_VERIFICATION.modelsFoundUsdPerMTok below (same fetch, same
  // check, 2026-07-31) but had never been promoted to a RATE_TABLE row, so a
  // judge run on this model priced silently at $0 (missingRate, unsurfaced).
  "gpt-5.6-luna": {
    in: 0.2,
    out: 1.2,
    source: "https://developers.openai.com/api/docs/pricing (verified against official page; canonical URL -- openai.com/api/pricing redirects here)",
    date: "2026-07-31",
    tier: "small",
    verified: true,
  },
  // ── Anthropic, added for JUDGE_MODELS (issue #45 SHOULD item) ────────────
  // Same first-party source and check date as the other Anthropic rows above.
  // Sonnet 4.6 is a LEGACY model and is not in the models-overview comparison
  // table; its rate comes from the pricing page's full model table, which
  // lists legacy rows. $3/$15 is correct and unchanged -- the generation
  // boundary is exactly what makes it different from Sonnet 5's $2/$10.
  "claude-sonnet-4-6": {
    in: 3.0,
    out: 15.0,
    source: "https://platform.claude.com/docs/en/about-claude/pricing (model pricing table, Claude Sonnet 4.6 -- legacy)",
    date: "2026-09-08",
    verified: true,
  },

  // ── Google Gemini (issue #188; model swapped by #190 -- see GEMINI_PRICE_VERIFICATION) ──
  // Study 1d's Gemini generator, selector and judge. gemini-4-carbon replaced
  // gemini-4-argon on 2026-12-11 (operator decision, issue #190): the study's
  // key got HTTP 404 "no longer available to new users" from every Argon call.
  // `in`/`out` are the STANDARD paid-tier rates. No dated launch regime is
  // carried: the vendor page states only the current rate, and no Study 1d
  // call predates it. Output includes thinking tokens. Prompts above 200k
  // tokens bill higher; no cell in this study comes near that, so only the
  // <=200k tier is pinned.
  "gemini-4-carbon": {
    in: 4.0,
    out: 20.0,
    source: "https://ai.google.dev/gemini-api/docs/pricing (Gemini 4 Carbon, paid tier, prompts <= 200k tokens)",
    date: "2026-12-11",
    tier: "flagship",
    verified: true,
  },

  // ── xAI Grok (issue #188 -- see XAI_PRICE_VERIFICATION) ──────────────────
  // Study 1d's Grok generator. Standard (global) endpoint, prompts < 200k
  // tokens; the US regional endpoint bills 1.1x and is not the one
  // evals/harness/provider.mjs's XAI_BASE_URL targets.
  "grok-4.7": {
    in: 2.0,
    out: 6.0,
    source: "https://docs.x.ai/developers/pricing (grok-4.7, prompts < 200k tokens)",
    date: "2026-11-30",
    tier: "flagship",
    verified: true,
  },
};

// ── Anthropic rate verification record ──────────────────────────────────────
// The counterpart to OPENAI_PRICE_VERIFICATION below, added in #143. The
// Anthropic rows previously carried no such record because they were taken
// from a cached skill table rather than a fetch; that provenance is what let
// the Sonnet 5 row go stale for ten weeks with nothing in the repo able to
// detect it. This object is the check, in code, travelling with the table.
export const ANTHROPIC_PRICE_VERIFICATION = {
  checkedAt: "2026-09-08",
  urls: [
    "https://platform.claude.com/docs/en/about-claude/pricing",
    "https://platform.claude.com/docs/en/about-claude/models/overview",
  ],
  method: "WebFetch (direct fetch + extraction of the rendered model-pricing and model-comparison tables)",
  // The full current lineup as returned at check time, not just the rows this
  // table uses -- kept for the same audit value as the OpenAI record: a later
  // reader can see what ELSE was on the page, and whether a row this study
  // does not price today has since moved.
  modelsFoundUsdPerMTok: {
    "claude-fable-5-1": { in: 10.0, out: 50.0 },
    "claude-opus-5": { in: 5.0, out: 25.0 },
    "claude-opus-4-8": { in: 5.0, out: 25.0 },
    "claude-sonnet-5": { in: 2.0, out: 10.0 },
    "claude-sonnet-4-6": { in: 3.0, out: 15.0 },
    "claude-sonnet-4-5": { in: 3.0, out: 15.0 },
    "claude-haiku-4-5": { in: 1.0, out: 5.0 },
  },
  batchDiscount: 0.5, // "a 50% discount on both input and output tokens"
  // The finding that motivated the check (#143), recorded so the correction
  // is legible without reading the diff.
  corrections: [
    {
      model: "claude-sonnet-5",
      was: { in: 3.0, out: 15.0, introUntil: "2026-08-31", introRate: { in: 2.0, out: 10.0 } },
      now: { in: 2.0, out: 10.0 },
      why:
        "The pricing page's Claude Sonnet 5 note states the $2/$10 launch pricing, announced as introductory through " +
        "2026-08-31, is now the standard price and the scheduled 2026-09-01 increase to $3/$15 will not occur. The " +
        "pinned row had recorded $3/$15 as the standard rate, so every cost row timestamped after 2026-08-31 priced " +
        "50% high. No historical row reprices from dropping the regime: both sides of that boundary were always $2/$10.",
    },
  ],
  // Rows checked and found CORRECT, recorded explicitly -- "we looked and it
  // was right" is evidence too, and issue #143 item 2 asks for exactly this
  // ("do not assume only the row that was noticed is stale").
  confirmedUnchanged: ["claude-opus-5", "claude-haiku-4-5", "claude-sonnet-4-6"],
  // NOT covered by this check: voyage-4-lite, which is a Voyage AI product
  // priced on a different vendor's page. Its row still carries the
  // skill-cached 2026-06-24 provenance and is the remaining second-hand
  // Anthropic-adjacent source in this table.
  notCovered: ["voyage-4-lite"],
};

// ── OpenAI rate verification record (acceptance criterion) ──────────────────
// "OpenAI rates verified against openai.com, with the check recorded" -- this
// object IS that record, in code, so it travels with the table it backs
// (rather than living only in a PR description that can drift from the
// table). The PR body for issue #7 restates this same URL/date/numbers.
export const OPENAI_PRICE_VERIFICATION = {
  checkedAt: "2026-07-31",
  requestedUrl: "https://openai.com/api/pricing",
  // openai.com/api/pricing redirected (301) to this URL, which is the one
  // actually fetched and read -- both are "openai.com" in the sense the
  // pre-registration means it (the official site, not a third-party
  // aggregator), so this satisfies "verified against openai.com".
  resolvedUrl: "https://developers.openai.com/api/docs/pricing",
  method: "WebFetch (direct fetch + extraction of the rendered pricing table)",
  // What the fetch found, restated here so a future reader doesn't have to
  // re-derive it from the RATE_TABLE entries above. This is the FULL current
  // flagship lineup as returned by the official page at check time, not
  // just the two rows this table uses -- kept for audit value (e.g. to see
  // that gpt-5.6-sol/terra/luna were the newest generation available, and
  // that gpt-5/gpt-5-mini are still listed and NOT discontinued, contrary to
  // at least one aggregator's claim encountered while researching this).
  modelsFoundUsdPerMTok: {
    "gpt-5.6-sol": { in: 5.0, out: 30.0 },
    "gpt-5.6-terra": { in: 2.0, out: 12.0 },
    "gpt-5.6-luna": { in: 0.2, out: 1.2 },
    "gpt-5.5": { in: 5.0, out: 30.0 },
    "gpt-5.5-pro": { in: 30.0, out: 180.0 },
    "gpt-5.4": { in: 2.5, out: 15.0 },
    "gpt-5.4-mini": { in: 0.75, out: 4.5 },
    "gpt-5.4-nano": { in: 0.2, out: 1.25 },
    "gpt-5.4-pro": { in: 30.0, out: 180.0 },
    "gpt-5.2": { in: 1.75, out: 14.0 },
    "gpt-5.2-pro": { in: 21.0, out: 168.0 },
    "gpt-5.1": { in: 1.25, out: 10.0 },
    "gpt-5": { in: 1.25, out: 10.0 },
    "gpt-5-mini": { in: 0.25, out: 2.0 },
    "gpt-5-nano": { in: 0.05, out: 0.4 },
    "gpt-5-pro": { in: 15.0, out: 120.0 },
    "gpt-4.1": { in: 2.0, out: 8.0 },
    "gpt-4.1-mini": { in: 0.4, out: 1.6 },
    "gpt-4.1-nano": { in: 0.1, out: 0.4 },
    "o3": { in: 2.0, out: 8.0 },
    "o4-mini": { in: 1.1, out: 4.4 },
  },
  batchDiscountFound: 0.5, // "The Batch API offers a 50% discount ... across models"
  // Which of the models above this table actually uses, and why. Keyed by the
  // arms.config.json role (issue #22 replaced the "openai-mid-tier"/
  // "openai-large-tier" placeholders with these real ids as the arm slot model).
  selection: {
    "G/H mid-tier slots (gpt-5.6-terra)": {
      chose: "gpt-5.6-terra",
      why: "current-generation mid tier, closest live analogue to the pre-registration's '~2.00-5.00 in' OpenAI mid-tier range; used by arm H (homogeneous) and arm G's proposer_4",
    },
    "G flagship slot (gpt-5.6-sol)": {
      chose: "gpt-5.6-sol",
      why: "current-generation flagship tier, matches the pre-registration's '~12.00-30.00 out' upper end; used by arm G's proposer_5",
    },
  },
  note:
    "A prior WebSearch pass (aggregator sites) claimed GPT-5/GPT-5-mini were discontinued and replaced by a 'GPT-5.6' family at different prices than what the official page shows -- this is exactly the aggregator-drift risk the pre-registration's ⚠️ flagged. The numbers actually recorded in RATE_TABLE above come only from the officially-fetched page (this record), not from that search.",
};

// ── Gemini and xAI rate verification records (issue #188) ───────────────────
// Same purpose and shape as OPENAI_PRICE_VERIFICATION below: the check travels
// with the table it backs. `method` is stated exactly: the lane that pinned
// these could not fetch the vendor pages directly (its egress refused
// ai.google.dev and docs.x.ai), so the figures were read from the official
// pages' indexed text through a web search restricted to each vendor's own
// domain. Every figure below comes from the vendor's own page, not an
// aggregator; "verified" means exactly that, and no more.
export const GEMINI_PRICE_VERIFICATION = {
  checkedAt: "2026-12-11",
  urls: [
    "https://ai.google.dev/gemini-api/docs/pricing",
    "https://ai.google.dev/gemini-api/docs/latest-model",
  ],
  method: "WebSearch restricted to ai.google.dev (official page text); direct fetch refused by the build lane's egress",
  // The <=200k-prompt paid-tier rows seen at check time. The 2026-11-30 check
  // recorded gemini-4-argon ($4/$20 from 2026-12-01, $2/$10 before) and the
  // previous Pro model; the 2026-12-11 re-check (issue #190) read Gemini 4
  // Carbon's row from the same official pricing page, also $4/$20, and the
  // latest-model page shows the same figure. Earlier rows kept for audit value.
  modelsFoundUsdPerMTok: {
    "gemini-4-carbon": { in: 4.0, out: 20.0 },
    "gemini-4-argon": { in: 4.0, out: 20.0 },
    "gemini-4-argon (through 2026-11-30)": { in: 2.0, out: 10.0 },
    "gemini-3.1-pro-preview": { in: 2.0, out: 12.0 },
  },
  batchDiscountFound: 0.5, // Batch rows are half the standard rate (recorded at the 2026-11-30 check; unused, see BATCH_DISCOUNT_BY_MODEL)
  selection: {
    chose: "gemini-4-carbon",
    why: "Google's flagship tier, the counterpart to claude-sonnet-5 and gpt-5.6-sol for Study 1d's one-agent-per-lab design. Carbon replaced Argon on 2026-12-11 (operator decision, issue #190): Argon returned HTTP 404 'no longer available to new users' for the study's key, and the error named Carbon as the replacement.",
  },
  note: "The 2026-11-30 check saw a price change on 2026-12-01 (input $2 -> $4, output $10 -> $20). The 2026-12-11 check (issue #190) used the same method, a web search restricted to ai.google.dev, because the build lane's egress refused the page; the official pricing page's text gave Gemini 4 Carbon at $4 input / $20 output per MTok on the paid tier, output including thinking tokens.",
};

export const XAI_PRICE_VERIFICATION = {
  checkedAt: "2026-11-30",
  urls: [
    "https://docs.x.ai/developers/pricing",
    "https://docs.x.ai/developers/models",
    "https://docs.x.ai/developers/advanced-api-usage/batch-api",
  ],
  method: "WebSearch restricted to docs.x.ai / x.ai (official page text); direct fetch refused by the build lane's egress",
  modelsFoundUsdPerMTok: {
    "grok-4.7": { in: 2.0, out: 6.0 },
    "grok-4.6": { in: 2.0, out: 6.0 },
    "grok-4.5": { in: 2.0, out: 6.0 },
    "grok-4.3": { in: 1.25, out: 2.5 },
  },
  batchDiscountFound: 0.2, // "20% batch discount" on grok-4.7/4.6/4.5/4.3, all token types
  selection: {
    chose: "grok-4.7",
    why: "xAI's current flagship API model (500k context, configurable reasoning)",
  },
  note: "Prompts >= 200k tokens bill $4/$12; the US regional endpoint bills 1.1x. Neither applies to this study's calls.",
};

// ── providerOf: the model-id -> provider inference used for per-provider spend ──
// issue #51 (per-provider --max-spend ceilings) needs to know which provider a
// model id belongs to, both for the PLANNED-grid projection (runnerPriceGrid's
// `byProvider` breakdown below) and for pricing ACTUAL cost rows already on the
// ledger. Same convention arms.config.json's own header comment documents and
// evals/judge/matrix.mjs already implements for the cross-judge matrix:
// "claude-* -> anthropic, openai-* (and gpt-*) -> openai". Duplicated here
// rather than imported from evals/judge/matrix.mjs for the same layering reason
// PLAN_TOKEN_ESTIMATE above is duplicated instead of imported from runner.mjs --
// lib/ stays reusable independent of evals/. This is deliberately the SAME rule
// applied to judge model ids too (a `judge_model` is drawn from the identical
// claude-*/gpt-* id space), so a future judge-cost tracker can reuse this
// function unmodified rather than re-deriving the prefix rule a third time.
export function providerOf(modelId) {
  if (typeof modelId !== "string" || modelId.length === 0) {
    throw new Error(`providerOf: modelId must be a non-empty string, got ${JSON.stringify(modelId)}`);
  }
  if (modelId.startsWith("claude-")) return "anthropic";
  if (modelId.startsWith("openai-") || modelId.startsWith("gpt-")) return "openai";
  // issue #188: Study 1d's two further labs. Bucket names match the
  // --max-spend-gemini / --max-spend-xai flags (evals/run.mjs) and the
  // providers' `providerId` (evals/harness/provider.mjs).
  if (modelId.startsWith("gemini-")) return "gemini";
  if (modelId.startsWith("grok-")) return "xai";
  // voyage-* (the embedder) has no provider bucket in this study's spend
  // ceilings -- Voyage spend is not gated by --max-spend-anthropic/-openai.
  // Fail loud rather than guess, same precedent as matrix.mjs's providerOf.
  // callers pricing a whole ledger's worth of cost rows (issue #64's
  // spendToDate, and priceRowByProvider below) must check
  // `isNonProviderModel()` BEFORE calling this function, so a KNOWN
  // non-provider model (voyage-*) never reaches this throw at all -- see
  // that function's own header for why a throw here is still correct for
  // a model this function has never heard of.
  throw new Error(`providerOf: cannot infer a provider for model id '${modelId}' (expected a 'claude-*', 'openai-*'/'gpt-*', 'gemini-*' or 'grok-*' prefix)`);
}

// ── isNonProviderModel: models that are KNOWN but deliberately outside the
// provider-ceiling buckets (issue #64 follow-up, cwc PR #72 review) ─────────
// Phase 0 (issue #48/#69) writes real cost rows to the SAME store
// --max-spend-anthropic/--max-spend-openai are enforced against, using the
// live embedder's model id (`voyage-4-lite`) -- so a ledger-wide read (issue
// #64's `spendToDate`, walking EVERY cost row in the store) now genuinely
// encounters embedder rows, not just generation/judge rows. `providerOf`
// throwing on `voyage-4-lite` is correct in isolation (Voyage spend is real
// money but is not gated by either per-provider ceiling -- Anthropic and
// OpenAI are this study's only two provider buckets), but a ledger-wide
// reader that calls `providerOf` on every row's model without checking this
// first would take that same "fail loud on the unrecognized" guarantee and
// turn it into "a correctly-written cost row hard-fails a resumed study", on
// exactly the code path (--max-spend) whose entire job is to stop an
// unbounded bill. That is a materially worse failure mode than an
// under-count: it takes the ceiling itself out at the moment it matters.
//
// This function is the seam that prevents that: it distinguishes a KNOWN
// non-provider model (excluded from provider buckets BY DESIGN -- currently
// just the embedder) from a model `providerOf` has never heard of (a typo'd
// or unregistered generator/judge model id, which must still throw -- that
// guard has caught real problems on this repo, per matrix.mjs's own
// precedent, and this function does NOT weaken it). Callers that walk a
// whole ledger (priceRowByProvider below; nothing calls providerOf directly
// on ledger rows without going through it) check this FIRST and route a
// `true` result around `providerOf` entirely -- never THROUGH it, and never
// by making `providerOf` itself return a default for an unrecognized id.
//
// Embedder spend is real money in principle (Voyage is free-tier only as of
// this table's `date`, per RATE_TABLE's `notes` on `voyage-4-lite`) and is
// NOT silently dropped by being excluded here -- it is still priced and
// summed into `priceRows()`'s/`priceRowsByProvider()`'s grand total (which
// prices every row regardless of provider), and `priceRowByProvider`/
// `priceRowsByProvider` surface it explicitly via `excludedNonProviderUsd`/
// `excludedNonProviderModels` rather than folding it into `byProvider` or
// dropping it. It is simply not gated by a PROVIDER ceiling, because it is
// not provider-attributable spend in the sense `--max-spend-anthropic`/
// `--max-spend-openai` mean it -- exactly as `providerOf`'s own original
// throw already documented, now made non-fatal for a ledger-wide reader.
const NON_PROVIDER_MODEL_PREFIXES = ["voyage-"];

export function isNonProviderModel(modelId) {
  return typeof modelId === "string" && NON_PROVIDER_MODEL_PREFIXES.some((p) => modelId.startsWith(p));
}

// ── Batch discount: an explicit, visible factor -- never baked into `in`/`out` ──
// Both Anthropic and OpenAI batch APIs are -50% per docs/PREREGISTRATION.md
// §8.1 ("Two levers cut this roughly in half"). Voyage batch is -33%
// (embeddings-specific, same source). Keyed by the SAME model-id strings as
// RATE_TABLE so priceRow() can look a model's discount up without a second
// mapping table drifting out of sync with the first.
export const BATCH_DISCOUNT_BY_MODEL = {
  "claude-opus-5": 0.5,
  "claude-sonnet-5": 0.5,
  "claude-haiku-4-5": 0.5,
  "voyage-4-lite": 1 / 3, // "-33%" per §8.1
  "gpt-5.6-terra": 0.5,
  "gpt-5.6-sol": 0.5,
  "gpt-5.6-luna": 0.5,
  "claude-sonnet-4-6": 0.5,
  // issue #188: 0, NOT the vendors' discounts (Gemini 0.5, xAI 0.2 -- recorded
  // in GEMINI_/XAI_PRICE_VERIFICATION). The generation adapters run these
  // models synchronously and refuse batch mode (evals/harness/provider.mjs),
  // so no call to them is ever billed at a batch rate. A batched projection
  // that discounted them would under-state what a run actually pays.
  "gemini-4-carbon": 0,
  "grok-4.7": 0,
};
const DEFAULT_BATCH_DISCOUNT = 0.5; // Anthropic/OpenAI's common figure; used only if a model is absent above

// ── Legacy-row fallback (issue #119) ─────────────────────────────────────
// `costRow()`'s `pricing_regime` is OPTIONAL — a row written before it
// existed (every row currently in `results/`, per the issue's own measured
// store) carries no fact about which rate it must price at. AC3 forbids
// defaulting those rows SILENTLY, so this constant names the assumption out
// loud, in one place, and `priceRow`/`priceRows` below both (a) apply it and
// (b) report how many rows it was applied to, so a caller can surface "N
// rows were priced on an assumption, not a recorded fact" instead of a
// number that looks like it rests entirely on data.
//
// ── Why "single", reconciling the two pre-#119 defaults ──────────────────
// Before this issue, `priceRow` defaulted its `batch` option to `false`
// (single/full rate) while `spendToDate` (evals/harness/runner.mjs)
// defaulted it to `true` (batch/half rate) — a caller reasoning from either
// signature alone would guess the other's store-wide behaviour wrong. One
// canonical default is needed, and the direction matters: `single` is the
// MORE EXPENSIVE, non-discounted rate, so a legacy row priced under this
// fallback can only OVER-state spend, never under-state it. That is the
// same "fail loud/over-project, never under-project" direction this repo's
// pre-flight estimator already commits to (see `runnerPriceGrid`'s header:
// pricing Sonnet 5 at its standard, not intro, rate for the identical
// reason) — a spend GATE (`--max-spend`) that quietly under-counts a legacy
// row is a worse failure than one that occasionally over-counts one.
// `spendToDate` is updated to this same default; see its own header.
export const LEGACY_PRICING_REGIME_FALLBACK = "single";

/**
 * Resolve the {in, out} rate for one model at one point in time, applying
 * that row's dated rate regime (`introUntil` + `introRate`) if it carries
 * one. Pulled out of priceRow() so the date-window logic has exactly one
 * implementation.
 *
 * NO ROW IN THE PINNED TABLE CARRIES A REGIME TODAY. Sonnet 5's was removed
 * in #143 once the first-party check showed the announced $3/$15 increase
 * was cancelled and $2/$10 had been the price all along -- a regime with
 * identical rates on both sides is a fiction, not history. This function
 * stays because §7's CFO contract is built on read-time pricing from a dated
 * table: the first genuine rate change puts a regime back on a row, and the
 * straddle guards that depend on this (foldCostRows in runner.mjs) must keep
 * working when it does. Those guards are tested against an injected fixture
 * table rather than the live one -- see `rateTable` on planPrune/pruneStore.
 *
 * @param {object} entry     a RATE_TABLE[model] row
 * @param {string} timestamp ISO 8601, from the cost row (never `Date.now()`
 *                           here -- READ-TIME pricing must be a pure function
 *                           of its inputs, and "now" is not an input)
 */
function resolveBaseRate(entry, timestamp) {
  if (entry.introUntil && entry.introRate) {
    // String comparison is safe for ISO 8601 timestamps of the same
    // precision family (both are date or date-time strings); ISO 8601's
    // lexicographic order matches chronological order by construction.
    if (timestamp <= entry.introUntil) return entry.introRate;
  }
  return { in: entry.in, out: entry.out };
}

/**
 * Price one model's token usage at its base (non-batch) rate. Internal --
 * priceRow() is the public per-row entry point; this is the per-model unit
 * the row-level and tokens_by_model-level pricing both reduce to.
 *
 * @param {string} model
 * @param {object} tokens    {input_tokens, output_tokens, cache_read_input_tokens,
 *                            cache_creation_input_tokens} -- any subset; costRow()
 *                            never coerces an absent field to zero (null means "no
 *                            data", 0 means "measured zero"), so this function
 *                            treats missing/null the same way: contributes $0,
 *                            not an error, because a model call that reports no
 *                            output tokens (e.g. embeddings) is not a pricing bug.
 * @param {string} timestamp ISO 8601
 * @param {object} rateTable
 * @returns {{usd: number, rate: {in: number, out: number}, source: string,
 *            date: string, unverified?: boolean, missingRate?: boolean}}
 */
function priceModelTokens(model, tokens, timestamp, rateTable) {
  const entry = rateTable[model];
  if (!entry) {
    // A pricing gap must be LOUD, not a silent $0 -- an unpriced model
    // sailing through as free would be a worse bug than a thrown error,
    // exactly per interimPriceGrid's own "fail loud, not fail cheap"
    // precedent in runner.mjs for the same failure shape.
    return { usd: 0, missingRate: true, model };
  }
  const rate = resolveBaseRate(entry, timestamp);
  // cache_read_input_tokens / cache_creation_input_tokens are priced at the
  // same `in` rate as input_tokens here -- this repo's rate table (mirroring
  // the pre-registration §8.1) does not carry separate cache read/write
  // multipliers, so treating cache tokens as ordinary input tokens is the
  // documented, conservative choice: it never UNDER-counts a real charge.
  // (Anthropic's actual cache economics are cheaper than base input for
  // reads and a premium for writes; this table intentionally does not model
  // that distinction -- callers who need it can extend RATE_TABLE entries
  // with a `cacheReadRate`/`cacheWriteRate` and this function's next
  // revision would honor them. Undocumented today, so priced at parity.)
  const inputTokens =
    (tokens.input_tokens || 0) +
    (tokens.cache_read_input_tokens || 0) +
    (tokens.cache_creation_input_tokens || 0);
  const outputTokens = tokens.output_tokens || 0;
  const usd = (inputTokens / 1_000_000) * rate.in + (outputTokens / 1_000_000) * rate.out;
  return {
    usd,
    rate,
    source: entry.source,
    date: entry.date,
    unverified: entry.unverified === true,
  };
}

/**
 * Price ONE accounting cost row (lib/accounting.mjs's costRow() shape) at
 * READ TIME. Handles both single-`model` rows and multi-model
 * `tokens_by_model` rows (the mixed-tier arms E/F/G, per
 * docs/PREREGISTRATION.md §7 point 4) -- costRow() accepts either shape, and
 * this is the reader for both.
 *
 * NEVER persists a dollar figure back onto the row -- the return value is
 * for the CALLER to use (report, sum, compare); nothing here mutates `row`
 * or writes to lib/store.mjs. That is the whole point of read-time pricing.
 *
 * @param {object} row        a costRow()-shaped ledger row: {cellKey,
 *   timestamp, billing_mode, pricing_regime?, model?, tokens_by_model?,
 *   input_tokens?, ...}
 * @param {object} [rateTable=RATE_TABLE]  swap this to re-price under a
 *   different table -- see repriceRows() for the one-command re-price this
 *   enables
 * @param {object} [opts]
 * @param {boolean} [opts.batch]  FALLBACK ONLY (issue #119) -- used solely
 *   when `row.pricing_regime` is absent (a legacy row, written before that
 *   field existed). When `row.pricing_regime` IS present, it is the sole
 *   source of truth for this row's batch-vs-single rate; `opts.batch` is not
 *   even consulted. Defaults to `LEGACY_PRICING_REGIME_FALLBACK` -- see that
 *   constant's header for why "single" (not "batch") is the reconciled
 *   default and what it replaces (`priceRow` used to default `false` here,
 *   `spendToDate` used to default `true`; both now derive from the one named
 *   constant). NOT read from `row.billing_mode` -- that field is "api" |
 *   "subscription" (the metering regime, per lib/accounting.mjs), which is
 *   orthogonal to batch-vs-realtime (a pricing LEVER within the "api" regime).
 * @returns {{
 *   cellKey: string,
 *   billing_mode: "api"|"subscription",
 *   usd_field: "cost_usd"|"notional_usd",
 *   total: number,
 *   pricing_regime: "batch"|"single",  the regime actually priced under --
 *     `row.pricing_regime` when present, else the resolved fallback
 *   pricedUnderFallback: boolean,      true when `row.pricing_regime` was
 *     ABSENT and this figure rests on `opts.batch`'s assumption, not a
 *     recorded fact (issue #119 AC3)
 *   byModel: Array<{model: string, baseUsd: number, batchApplied: boolean,
 *     batchDiscount: number, finalUsd: number, source?: string, date?: string,
 *     unverified?: boolean, missingRate?: boolean}>
 * }}
 */
export function priceRow(row, rateTable = RATE_TABLE, { batch = LEGACY_PRICING_REGIME_FALLBACK === "batch" } = {}) {
  if (!row || typeof row !== "object") {
    throw new Error("priceRow: row is required");
  }
  if (!row.cellKey) throw new Error("priceRow: row.cellKey is required");
  if (!row.timestamp) throw new Error("priceRow: row.timestamp is required");
  if (row.billing_mode !== "api" && row.billing_mode !== "subscription") {
    throw new Error(`priceRow: row.billing_mode must be "api" or "subscription", got ${row.billing_mode}`);
  }
  if (row.pricing_regime !== undefined && row.pricing_regime !== "batch" && row.pricing_regime !== "single") {
    throw new Error(`priceRow: row.pricing_regime must be "batch" or "single" when present, got ${row.pricing_regime}`);
  }
  // The row's own recorded fact wins outright; `batch` (the opts fallback)
  // is consulted ONLY when the row predates the field entirely -- see this
  // function's own header and LEGACY_PRICING_REGIME_FALLBACK's for why.
  const pricedUnderFallback = row.pricing_regime === undefined;
  const effectiveBatch = pricedUnderFallback ? !!batch : row.pricing_regime === "batch";

  // Names the billing regime for the figure this function emits (issue #7 /
  // pre-registration §7 point 3): "api" is real metered spend and gets
  // cost_usd; a subscription-mode row gets notional_usd -- a counterfactual
  // of what the SAME usage would have cost under metered billing -- and MUST
  // NEVER be presented as spend. This field name is what a report renders
  // next to the dollar figure so the regime travels with the number instead
  // of living only in a comment.
  const usd_field = row.billing_mode === "api" ? "cost_usd" : "notional_usd";

  const perModel = [];
  if (row.tokens_by_model) {
    for (const [model, tokens] of Object.entries(row.tokens_by_model)) {
      perModel.push({ model, tokens });
    }
  } else if (row.model) {
    perModel.push({ model: row.model, tokens: row });
  } else {
    throw new Error("priceRow: row has neither `model` nor `tokens_by_model` -- not a valid costRow() shape");
  }

  let total = 0;
  const byModel = [];
  for (const { model, tokens } of perModel) {
    const priced = priceModelTokens(model, tokens, row.timestamp, rateTable);
    if (priced.missingRate) {
      byModel.push({ model, baseUsd: 0, batchApplied: false, batchDiscount: 0, finalUsd: 0, missingRate: true });
      continue;
    }
    // The batch discount is applied HERE, as a separate multiplicative step
    // on top of the base rate lookup -- not folded into `rate.in`/`rate.out`
    // above -- so that priceRow()'s output can show baseUsd and finalUsd as
    // two distinct numbers with the discount factor named between them. That
    // separation is the acceptance criterion ("Batch discount is an
    // explicit, visible factor in the breakdown -- NOT baked into the base
    // rate"), not just an implementation preference.
    const discount = effectiveBatch ? (BATCH_DISCOUNT_BY_MODEL[model] ?? DEFAULT_BATCH_DISCOUNT) : 0;
    const finalUsd = priced.usd * (1 - discount);
    total += finalUsd;
    byModel.push({
      model,
      baseUsd: priced.usd,
      batchApplied: effectiveBatch,
      batchDiscount: discount,
      finalUsd,
      source: priced.source,
      date: priced.date,
      unverified: priced.unverified,
    });
  }

  return {
    cellKey: row.cellKey,
    billing_mode: row.billing_mode,
    usd_field,
    total,
    pricing_regime: effectiveBatch ? "batch" : "single",
    pricedUnderFallback,
    byModel,
  };
}

/**
 * Group ONE priced cost row's per-model figures by provider (issue #51,
 * per-provider --max-spend). Reduces `priceRow(row, ...).byModel` -- which
 * already prices every model in a `tokens_by_model` row individually -- by
 * `providerOf(model)` rather than re-deriving per-model pricing here. This is
 * the mixed-arm-safe attribution path: a row with `tokens_by_model` spanning
 * two providers (arm G: 3 Anthropic slots + 2 OpenAI slots in ONE cell) comes
 * back split across both provider buckets, never lumped onto whichever model
 * happens to be listed first in the row.
 *
 * A model with `missingRate: true` (no RATE_TABLE entry) contributes $0 to
 * `byProvider` and is excluded from the split -- priceRow() already surfaces
 * that gap via its own byModel entries; this function does not re-throw it,
 * consistent with priceModelTokens()'s "missing rate prices at 0, not an
 * error" contract (the loud-failure precedent applies to a PLANNED cell's
 * pricer, e.g. runnerPriceGrid, not to re-pricing an already-recorded row
 * under a possibly-narrower table). The gap is NOT swallowed, though: it is
 * surfaced via `hasMissingRate`/`missingRateModels` (same shape as
 * priceRows()'s summary fields) so a caller that treats `byProvider` as a
 * SPEND-GATING input -- e.g. runner.mjs's per-provider --max-spend admission
 * control -- can choose to fail loud on a rate-less model landing in a $0
 * bucket, rather than silently under-counting real spend against a ceiling.
 *
 * A model with `isNonProviderModel(model) === true` (currently just the
 * embedder, `voyage-*` -- issue #64 follow-up, once Phase 0/#69 started
 * writing real embedder cost rows to the SAME store a provider ceiling reads)
 * is priced (it has a RATE_TABLE rate and is NOT `missingRate`) but
 * deliberately excluded from `byProvider` -- NEVER thrown on, and NEVER
 * miscounted as `missingRate`. Its priced amount is instead summed into
 * `excludedNonProviderUsd` and its model id into `excludedNonProviderModels`,
 * so it is visibly tracked, not silently dropped -- see `isNonProviderModel`'s
 * own header for the full "why this is a THROW at the wrong layer, not an
 * under-count" reasoning. This is DIFFERENT from `missingRate`: a
 * `missingRate` model is an accounting GAP (nobody priced it yet); a
 * non-provider model is fully priced money that simply isn't gated by a
 * PROVIDER ceiling.
 *
 * @param {object} row        a costRow()-shaped ledger row
 * @param {object} [rateTable=RATE_TABLE]
 * @param {object} [opts]     forwarded to priceRow (e.g. { batch })
 * @returns {{cellKey: string, byProvider: Object<string, number>,
 *   hasMissingRate: boolean, missingRateModels: string[],
 *   excludedNonProviderUsd: number, excludedNonProviderModels: string[]}}
 *   USD per provider for this one row (never including a non-provider
 *   model's spend), plus whether any model in it priced at $0 for want of a
 *   RATE_TABLE entry, plus the priced total/models deliberately excluded as
 *   known non-provider spend
 */
export function priceRowByProvider(row, rateTable = RATE_TABLE, opts = {}) {
  const priced = priceRow(row, rateTable, opts);
  const byProvider = {};
  const missingRateModels = [];
  let excludedNonProviderUsd = 0;
  const excludedNonProviderModels = [];
  for (const m of priced.byModel) {
    if (m.missingRate) {
      missingRateModels.push(m.model);
      continue;
    }
    if (isNonProviderModel(m.model)) {
      // Checked BEFORE providerOf() is ever called -- a known non-provider
      // model must never reach providerOf's throw. See isNonProviderModel's
      // header for why this is not the same as making providerOf itself
      // return a default: an UNRECOGNIZED model (neither a known provider
      // prefix nor a known non-provider one) still falls through to the
      // providerOf() call below and still throws.
      excludedNonProviderUsd += m.finalUsd;
      excludedNonProviderModels.push(m.model);
      continue;
    }
    const provider = providerOf(m.model);
    byProvider[provider] = (byProvider[provider] || 0) + m.finalUsd;
  }
  return {
    cellKey: priced.cellKey,
    byProvider,
    hasMissingRate: missingRateModels.length > 0,
    missingRateModels,
    excludedNonProviderUsd,
    excludedNonProviderModels,
  };
}

/**
 * Price a whole ledger (array of costRow()-shaped rows) at once. This is the
 * "one command" side of "re-pricing the whole study after a rate change is
 * one command" -- call it once with the OLD table, once with the NEW table,
 * diff the totals. No re-run, because pricing never reads anything but
 * (rows, rateTable).
 *
 * @param {Array<object>} rows
 * @param {object} [rateTable=RATE_TABLE]
 * @param {object} [opts]
 * @param {boolean|((row: object) => boolean)} [opts.batch]  FALLBACK ONLY
 *   (issue #119) -- applied per-row solely for rows lacking their own
 *   `pricing_regime` (legacy rows). Accepts a single flag applied to every
 *   such row, OR a per-row predicate (pre-#119 escape hatch for a caller
 *   tracking the regime elsewhere -- superseded in practice by rows simply
 *   carrying `pricing_regime` now, but kept working so nothing that already
 *   supplies a predicate here breaks). Defaults to
 *   `LEGACY_PRICING_REGIME_FALLBACK`. A row THAT CARRIES `pricing_regime`
 *   ignores this option entirely -- see priceRow's own header.
 *
 * A model absent from `rateTable` prices at $0 for that row (see
 * priceModelTokens's `missingRate` -- fail LOUD via the surfaced flags
 * below, never a silent free ride folded invisibly into `totalUsd`). This
 * function surfaces that as `hasMissingRate`/`missingRateModels` alongside
 * the totals, so a caller summing `totalUsd` cannot mistake "cheap" for
 * "some model priced at zero because nobody added its rate row" without at
 * least checking one extra field.
 *
 * `legacyPricingRowCount` (issue #119 AC3) is the OUT-of-band count this
 * issue requires: how many of `rows` had no `pricing_regime` and were
 * therefore priced under `legacyPricingFallbackRegime` (a stated assumption)
 * rather than a fact recorded on the row. A caller displaying `totalUsd`
 * (e.g. evals/run.mjs's formatSpendSummary) is expected to surface this
 * alongside it -- see spendToDate()'s own header for where it lands.
 *
 * @returns {{
 *   totalUsd: number,            sum of "api" rows' cost_usd
 *   totalNotionalUsd: number,    sum of "subscription" rows' notional_usd
 *   rows: Array<ReturnType<typeof priceRow>>,
 *   hasMissingRate: boolean,     true if ANY row priced a model with no RATE_TABLE entry
 *   missingRateModels: string[], the distinct model ids that priced at $0 for want of a rate
 *   legacyPricingRowCount: number,          rows priced under the fallback, not a recorded fact
 *   legacyPricingFallbackRegime: string,    the fallback description applied to them
 * }}
 */
export function priceRows(rows, rateTable = RATE_TABLE, { batch = LEGACY_PRICING_REGIME_FALLBACK === "batch" } = {}) {
  if (!Array.isArray(rows)) throw new Error("priceRows: rows must be an array");
  const perRowBatch = typeof batch === "function" ? batch : () => batch;

  let totalUsd = 0;
  let totalNotionalUsd = 0;
  let legacyPricingRowCount = 0;
  const missingRateModels = new Set();
  const priced = rows.map((row) => {
    const p = priceRow(row, rateTable, { batch: perRowBatch(row) });
    if (p.usd_field === "cost_usd") totalUsd += p.total;
    else totalNotionalUsd += p.total;
    if (p.pricedUnderFallback) legacyPricingRowCount += 1;
    for (const m of p.byModel) if (m.missingRate) missingRateModels.add(m.model);
    return p;
  });

  return {
    totalUsd,
    totalNotionalUsd,
    rows: priced,
    hasMissingRate: missingRateModels.size > 0,
    missingRateModels: [...missingRateModels],
    legacyPricingRowCount,
    legacyPricingFallbackRegime: typeof batch === "function" ? "per-row predicate (opts.batch function)" : batch ? "batch" : "single",
  };
}

/**
 * Sum priceRowByProvider() across many cost rows (issue #63) -- the
 * aggregation a caller needs to attribute a WHOLE ledger slice (e.g. every
 * judge-call row a run produced) per provider, rather than one row at a
 * time. Reduces via priceRowByProvider() so the same slot-by-slot,
 * arm-agnostic attribution rule applies uniformly -- a caller never has to
 * re-derive "which provider does this row belong to" itself.
 *
 * `hasMissingRate`/`missingRateModels` are the UNION across every row, so a
 * caller checking "can I trust this byProvider total as a complete picture
 * of spend" only has to look in one place, not re-scan each row's own flag.
 *
 * `excludedNonProviderUsd`/`excludedNonProviderModels` are likewise the UNION
 * (sum / distinct list) across every row -- a KNOWN non-provider model
 * (`isNonProviderModel`, currently just the embedder) is priced and summed
 * here, visibly, but never folded into `byProvider` and never thrown on. See
 * `priceRowByProvider`'s own header for the full reasoning (issue #64
 * follow-up: Phase 0/#69 writes real `voyage-4-lite` cost rows to the same
 * store a provider ceiling reads).
 *
 * @param {Array<object>} rows        costRow()-shaped ledger rows
 * @param {object} [rateTable=RATE_TABLE]
 * @param {object} [opts]             forwarded to priceRowByProvider (e.g. { batch })
 * @returns {{byProvider: Object<string, number>, hasMissingRate: boolean,
 *   missingRateModels: string[], excludedNonProviderUsd: number,
 *   excludedNonProviderModels: string[]}}
 */
export function priceRowsByProvider(rows, rateTable = RATE_TABLE, opts = {}) {
  if (!Array.isArray(rows)) throw new Error("priceRowsByProvider: rows must be an array");
  const byProvider = {};
  const missingRateModels = new Set();
  let excludedNonProviderUsd = 0;
  const excludedNonProviderModels = new Set();
  for (const row of rows) {
    const priced = priceRowByProvider(row, rateTable, opts);
    for (const [provider, usd] of Object.entries(priced.byProvider)) {
      byProvider[provider] = (byProvider[provider] || 0) + usd;
    }
    for (const m of priced.missingRateModels) missingRateModels.add(m);
    excludedNonProviderUsd += priced.excludedNonProviderUsd;
    for (const m of priced.excludedNonProviderModels) excludedNonProviderModels.add(m);
  }
  return {
    byProvider,
    hasMissingRate: missingRateModels.size > 0,
    missingRateModels: [...missingRateModels],
    excludedNonProviderUsd,
    excludedNonProviderModels: [...excludedNonProviderModels],
  };
}

/**
 * Convenience wrapper naming the "re-price with a changed table" workflow
 * explicitly, for callers (and tests) that want the one-command re-price to
 * read as its own step rather than a second priceRows() call that looks
 * identical to the first. Functionally identical to priceRows() -- see that
 * function for the actual pricing logic; this exists for readability at call
 * sites and as the thing evals/ledger/reprice.mjs's CLI wraps.
 *
 * @param {Array<object>} rows       rows already recorded by the ledger --
 *   NEVER re-collected, NEVER re-run. Re-pricing reads old rows under a new
 *   table; it does not touch the provider or the store.
 * @param {object} newRateTable
 * @param {object} [opts]
 */
export function repriceRows(rows, newRateTable, opts = {}) {
  return priceRows(rows, newRateTable, opts);
}

// Same per-run token ESTIMATE interimPriceGrid uses (runner.mjs's own
// PANEL_INPUT_TOKENS_ESTIMATE / SOLO_INPUT_TOKENS_ESTIMATE constants),
// duplicated here rather than imported so this module has NO hard dependency
// on evals/harness/runner.mjs -- lib/ stays reusable independent of evals/,
// matching this repo's existing lib/ vs evals/ layering (accounting.mjs,
// manifest.mjs, and store.mjs are all evals-agnostic in the same way).
// Source: docs/PREREGISTRATION.md §8.2's projection table, quoted verbatim
// in runner.mjs's own comment above PANEL_INPUT_TOKENS_ESTIMATE.
const PLAN_TOKEN_ESTIMATE = {
  panel: { in: 16000, out: 9000 },
  solo: { in: 2500, out: 1500 },
};

// ── Judge pre-flight estimate (issue #63, revised in the fix round) ────────────
// The FIRST cut of this estimator priced a flat $0.05/leg, sourced to
// docs/PREREGISTRATION.md §8.2's "~864 legs -> ~$43" total. Review caught
// that a flat constant is blind in three independent, all-UNDER-projecting
// directions a real CLI flag or config change can trigger:
//   1. It never applied the batch discount, even though §8.2's own $43
//      figure IS the batched total (contradicting its own documented
//      premise) -- `--no-batch` is a real, reachable flag (evals/run.mjs).
//   2. It didn't scale with pool size -- the judge issues ONE Anthropic-
//      Messages-style request PER CANDIDATE (score.mjs's buildJudgeRequests),
//      and pool size is itself a config knob (arms.config.json's
//      `panel.size`/`panel.ideasPerAgent`).
//   3. It priced every judge model identically -- pickDistinctJudge
//      (evals/judge/matrix.mjs) can select anything from Haiku to Opus
//      depending on which models an arm already generates with, a ~5x rate
//      spread the flat figure ignored.
// And structurally, a judge model absent from RATE_TABLE priced at a
// confident $0.05 instead of failing loud -- unlike every generation slot
// above, which throws (see the `slots` loop's `no rate for model` throw).
//
// This revision prices each judge LEG the same way a generation SLOT is
// priced: token count x per-model rate x the same batch discount, with the
// same fail-loud-on-missing-rate guarantee. The token count is
// PER-CANDIDATE x an estimated candidate count (the caller-supplied
// `judgeLegsFor` resolves the real judge model(s) an arm's cross-judge
// matrix would select, plus a candidate-count estimate -- see
// evals/judge/matrix.mjs's `judgeLegsFor` factory, which evals/run.mjs
// wires in).
//
// JUDGE_TOKEN_ESTIMATE_PER_CANDIDATE is derived from the judge scoring
// prompt's own composition (score.mjs's buildJudgeScoringPrompt): the frozen
// JUDGE_PROMPT instructions + two axis definitions (prompt.mjs, ~350 tokens),
// plus one research brief (~150 tokens -- this study's corpus briefs are
// short paragraphs), plus one candidate idea (~150 tokens, LiveIdeaBench-
// length), plus output-format boilerplate (~50 tokens) ~= 700 input tokens
// per candidate. Output is capped at MAX_JUDGE_TOKENS=256 (score.mjs) but a
// real `{"originality":n,"feasibility":n}` reply is closer to 20-30 tokens;
// 40 is used to leave headroom without assuming the model fills the cap.
// UNVALIDATED against real judge calls -- the same caveat §8.2's own
// generation estimate carries, and exactly the gap issue #49 exists to close
// with corpus-derived figures. Errs toward the higher end of each range
// (over-projection is the safe pre-flight failure direction; under-
// projection is not).
const JUDGE_TOKEN_ESTIMATE_PER_CANDIDATE = { in: 700, out: 40 };

// Fallback candidate-count estimate when a `judgeLegsFor` leg does not
// supply its own `candidateCount` -- 30, arm A's (solo) `totalIdeasRequested`.
// The real `judgeLegsFor` (evals/judge/matrix.mjs) always supplies
// `candidateCount` explicitly and correctly per arm (a panel arm's real pool
// spans ALL of `panel.maxRounds`, not just round 1 -- see that module's own
// comment for why panel and solo are NOT matched at pool level despite
// arms.config.json's arm-A comment implying otherwise), so this constant is
// a last-resort default for a future/hand-rolled `judgeLegsFor` that omits
// `candidateCount` -- never itself the source of a panel-arm estimate. 30 is
// the SMALLER of this study's two real pool sizes (solo 30, panel 60) -- a
// caller that omits `candidateCount` for a PANEL arm gets an UNDER-projection
// here, the unsafe direction, so this fallback is deliberately not treated
// as a safe default: every real caller in this repo (`judgeLegsFor`) always
// supplies `candidateCount` and never reaches this constant.
const JUDGE_POOL_SIZE_FALLBACK = 30;

// ── Effort term (issue #169) ──────────────────────────────────────────────────
// PLAN_TOKEN_ESTIMATE above is keyed on `arm.mode` ALONE. It has no model of
// `effort`, the per-slot reasoning-budget knob arms.config.json sets on every
// S1-* / S1C-* slot -- so every effort level projected identically. That is the
// defect issue #169 reports and docs/PREREGISTRATION.md Appendix L item 7
// records: the 144-cell Stage 1c re-collect projected $41.59 against an actual
// $105.22, a 2.5x under-projection concentrated in `S1C-RICH`, the one arm
// carrying `effort: max` slots.
//
// These multipliers scale the projected OUTPUT tokens of one slot (input is
// unaffected -- effort buys reasoning, and the prompt is the same either way;
// the measurement below confirms it, input held at ~362 tokens across all
// three levels). They are DERIVED, not guessed, from this study's own
// one-factor-at-a-time screening arms, which vary effort and nothing else --
// same model (claude-sonnet-5), same N=30, same stance, same strategy, same
// corpus, 24 completed cells each (docs/PREREGISTRATION.md Appendix F item 2):
//
//   S1-ELOW  (effort: low)   mean 1,307 output tokens/cell  -> 1307/2392 = 0.55
//   S1-C0    (effort: high)  mean 2,392 output tokens/cell  -> 1.00 (the base)
//   S1-EMAX  (effort: max)   mean 14,745 output tokens/cell -> 14745/2392 = 6.16
//
// `high` is 1.0 by construction: it is the level PLAN_TOKEN_ESTIMATE was
// calibrated at, and Appendix F item 5 registers `effort: high` as behaviourally
// equivalent to omitting the parameter -- which is why a slot with NO `effort`
// key resolves to 1.0 too, rather than to a separate unknown bucket.
//
// An UNRECOGNISED effort level does not silently price at 1.0: see
// `effortOutputMultiplier`, which throws. A budget gate that cannot price a
// knob must say so, not guess low -- the same fail-loud-not-fail-cheap rule
// this module already applies to a missing RATE_TABLE row.
//
// These multipliers remain a STRUCTURAL estimate: they correct the effort
// blindness but not the other unmodeled factors (see UNCALIBRATED_HIGH_FACTOR
// below). A store-derived per-arm calibration supersedes them entirely when
// the store holds enough completed cells for an arm -- see lib/calibration.mjs.
export const EFFORT_OUTPUT_MULTIPLIER = Object.freeze({
  low: 0.55,
  high: 1.0,
  max: 6.16,
});

/**
 * Resolve one slot's output-token multiplier for its `effort` level.
 *
 * A missing/undefined `effort` resolves to the `high` multiplier (1.0), per
 * Appendix F item 5's registered equivalence. An effort level that is present
 * but absent from the table THROWS: pricing an unknown reasoning-budget knob
 * at the base rate is exactly the silent under-projection issue #169 exists to
 * close.
 *
 * @param {string|undefined} effort
 * @param {object} [table=EFFORT_OUTPUT_MULTIPLIER]
 * @returns {number}
 */
export function effortOutputMultiplier(effort, table = EFFORT_OUTPUT_MULTIPLIER) {
  if (effort === undefined || effort === null) return table.high ?? 1.0;
  const m = table[effort];
  if (!(m > 0)) {
    throw new Error(
      `effortOutputMultiplier: no output-token multiplier for effort level '${effort}' -- ` +
        `add it to lib/price.mjs's EFFORT_OUTPUT_MULTIPLIER (known levels: ${Object.keys(table).join(", ")}). ` +
        `A spend ceiling must not price an unmodeled effort level at the base rate.`,
    );
  }
  return m;
}

// How much higher than the point estimate an UNCALIBRATED cell's projection is
// allowed to be. Applied to produce `usdHigh` for any cell priced from the
// structural estimate rather than from real stored cells for its own arm.
//
// 2.5 is the OBSERVED miss on the Stage 1c re-collect ($41.59 projected /
// $105.22 actual = 2.53x), the one measurement of this estimator's error that
// exists. It is not a bound in any statistical sense and is not presented as
// one: the point of `usdHigh` is that the projection reports a RANGE with a
// stated basis instead of a point estimate that reads as precise. See
// `runnerPriceGrid`'s returned `calibrated` flag -- when it is false, the
// projection is a FLOOR, not an estimate.
export const UNCALIBRATED_HIGH_FACTOR = 2.5;

/**
 * Price ONE judge leg exactly the way `runnerPriceGrid`'s judge term does --
 * per-candidate token estimate x per-model rate x the same batch discount,
 * fail loud on a missing rate.
 *
 * Extracted (issue #169) so the RUNNER's mid-flight judge-leg admission check
 * prices a leg with the identical rule the pre-flight projection used. Two
 * copies of this arithmetic would let a leg be admitted at one price and
 * counted at another, which is how a ceiling silently stops binding.
 *
 * @param {{model: string, provider?: string, candidateCount?: number}} leg
 * @param {object} [rateTable=RATE_TABLE]
 * @param {{batch?: boolean}} [opts]
 * @returns {{usd: number, byProvider: Object<string, number>}}
 */
export function priceJudgeLeg(leg, rateTable = RATE_TABLE, { batch = true } = {}) {
  if (!leg || typeof leg.model !== "string" || leg.model.length === 0) {
    throw new Error(`priceJudgeLeg: leg.model (a non-empty model id) is required, got ${JSON.stringify(leg && leg.model)}`);
  }
  const entry = rateTable[leg.model];
  if (!entry) {
    throw new Error(
      `priceJudgeLeg: no rate for judge model '${leg.model}' -- no RATE_TABLE entry. ` +
        `A spend ceiling cannot gate spend it cannot price. Add it to lib/price.mjs's RATE_TABLE.`,
    );
  }
  const discount = batch ? (BATCH_DISCOUNT_BY_MODEL[leg.model] ?? DEFAULT_BATCH_DISCOUNT) : 0;
  const candidateCount = leg.candidateCount > 0 ? leg.candidateCount : JUDGE_POOL_SIZE_FALLBACK;
  const legIn = JUDGE_TOKEN_ESTIMATE_PER_CANDIDATE.in * candidateCount;
  const legOut = JUDGE_TOKEN_ESTIMATE_PER_CANDIDATE.out * candidateCount;
  const usd = ((legIn / 1_000_000) * entry.in + (legOut / 1_000_000) * entry.out) * (1 - discount);
  const provider = leg.provider || providerOf(leg.model);
  return { usd, byProvider: { [provider]: usd } };
}

/**
 * A `priceGrid`-shaped function (the seam evals/harness/runner.mjs's
 * planAndPrice()/runSpec() inject via their `priceGrid` option, defaulting
 * to `interimPriceGrid`) backed by THIS module's authoritative, dated,
 * source-attributed RATE_TABLE instead of runner.mjs's inline
 * INTERIM_RATES_USD_PER_MTOK copy -- the thing that comment marks
 * "superseded by lib/price.mjs in #7".
 *
 * Deliberately reimplements interimPriceGrid's plan-time estimation
 * (per-slot token split from the arm's mode/slot count) rather than calling
 * into runner.mjs, for two reasons: (1) interimPriceGrid has no rate-table
 * parameter to inject into -- it closes over its own inline constant, so
 * there is nothing to adapt without editing the runner itself; (2) editing
 * runner.mjs is explicitly out of scope for a "low-risk, does not
 * destabilize the runner's tests" change (see issue #7's "Wire runner.mjs...
 * optional; if low-risk") -- this file can ship, be tested, and be reviewed
 * entirely on its own, and the runner can adopt it in a follow-up PR by
 * passing `priceGrid: runnerPriceGrid()` with zero changes to this file.
 *
 * At PLAN time there is no per-cell timestamp yet (the cell hasn't run), so
 * this prices every Anthropic-tiered model at its STANDARD (non-intro) rate
 * -- the same "a pre-flight budget gate should over-project, not
 * under-project" reasoning interimPriceGrid's own header comment documents
 * for its own estimates: pricing Sonnet 5's $2/$10 intro rate here would
 * make --max-spend's pre-flight number an underestimate of what a cell
 * running AFTER 2026-08-31 will actually cost.
 *
 * Usage (optional; runner.mjs is not modified by this PR):
 *   import { runnerPriceGrid } from "../lib/price.mjs";
 *   planAndPrice(spec, { store, armsConfig, priceGrid: runnerPriceGrid() });
 *
 * ── Judge term (issue #63, opt-in; token-priced as of the fix round) ───────
 * Every planned cell is one pool. Per docs/PREREGISTRATION.md §5.2, the
 * confirmatory cross-judge matrix schedules exactly one Anthropic judge leg
 * and one OpenAI judge leg PER POOL. Passing `judgeLegsFor(cell, arm)` --
 * a callback resolving the REAL judge legs an arm's cross-judge matrix would
 * select (see evals/judge/matrix.mjs's `judgeLegsFor` factory, which reuses
 * buildJudgeMatrix's own pickDistinctJudge -- never a second, divergent
 * selection rule) -- prices each returned leg through `rateTable` with the
 * SAME per-model rate lookup, SAME batch discount, and SAME fail-loud-on-
 * missing-rate guarantee this function already applies to generation slots.
 * `lib/` cannot import evals/judge/matrix.mjs directly (the lib-vs-evals
 * layering rule this file's own header states), which is why this is an
 * injected callback rather than a bare model-id roster. So `--max-spend`/
 * `--max-spend-<provider>` can see the study's planned JUDGING, priced like
 * real spend, not only its planned GENERATION (the gap
 * docs/PREREGISTRATION.md §12 discloses against this issue). Omitting
 * `judgeLegsFor` (the default) leaves every existing caller's projection
 * byte-identical to before this option existed.
 *
 * @param {object} [rateTable=RATE_TABLE]
 * @param {object} [opts]
 *   @param {(cell: {key:string, armId:string}, arm: object) => Array<{model:string, provider?:string, candidateCount?:number}>} [opts.judgeLegsFor]
 *     when supplied, called once per planned cell; each returned leg is
 *     priced (tokens x rate x batch discount) and added to that cell's
 *     projection and byProvider split. `provider` defaults to
 *     `providerOf(model)` when omitted. `candidateCount` defaults to
 *     JUDGE_POOL_SIZE_FALLBACK when omitted or non-positive. A leg's `model`
 *     absent from `rateTable` THROWS -- the same fail-loud guarantee a
 *     generation slot gets, never a silent $0 leg.
 * @returns {(plannedCells: Array, arms: object, opts?: {batch?: boolean}) => {usd: number, breakdown: Array}}
 */
export function runnerPriceGrid(rateTable = RATE_TABLE, { judgeLegsFor, calibration } = {}) {
  const effortTable = (calibration && calibration.effortMultipliers) || EFFORT_OUTPUT_MULTIPLIER;
  const perArm = (calibration && calibration.perArm) || {};
  return function priceGrid(plannedCells, arms, { batch = true } = {}) {
    const breakdown = [];
    let usd = 0;
    let usdHigh = 0;
    const uncalibratedArms = new Set();
    const calibratedArms = new Set();
    for (const cell of plannedCells) {
      const arm = arms[cell.armId];
      if (!arm) {
        throw new Error(`runnerPriceGrid: cell '${cell.key}' references unknown arm '${cell.armId}' -- check arms.config.json`);
      }
      const slots = arm.slots || [];
      if (slots.length === 0) {
        // Same "fail loud, not fail cheap" precedent interimPriceGrid sets
        // for this exact failure shape -- a misconfigured arm must not
        // sail through --max-spend for free.
        throw new Error(`runnerPriceGrid: arm '${cell.armId}' has no model slots -- check arms.config.json`);
      }
      // ── Where this cell's token estimate comes from (issue #169) ─────────
      // Tier 1 -- the store has enough COMPLETED cells for THIS arm (any
      //   configHash): use their measured mean input/output tokens. Exact for
      //   the case that actually burned us -- a re-collect of arms already run
      //   under a prior configHash, where the store already knew the answer.
      // Tier 2 -- no such cells: the structural mode-based estimate, now with
      //   a per-slot `effort` multiplier applied to the OUTPUT half. Corrects
      //   the systematic effort blindness, but is still an estimate, and the
      //   cell is marked uncalibrated so the caller can report a floor.
      const fitted = perArm[cell.armId];
      const calibratedCell = !!(fitted && fitted.outputTokens > 0);
      if (calibratedCell) calibratedArms.add(cell.armId);
      else uncalibratedArms.add(cell.armId);

      const estimate = arm.mode === "solo" ? PLAN_TOKEN_ESTIMATE.solo : PLAN_TOKEN_ESTIMATE.panel;
      // Under a tier-1 fit the arm's TOTAL measured tokens are split evenly
      // across slots and every effort multiplier is 1.0 -- the measurement
      // already contains whatever effort did to this arm, so re-applying the
      // multiplier on top would double-count it.
      const baseIn = calibratedCell ? fitted.inputTokens : estimate.in;
      const baseOut = calibratedCell ? fitted.outputTokens : estimate.out;
      const perSlotIn = baseIn / Math.max(slots.length, 1);
      // The effort multiplier SCALES the arm's total, it does not redistribute
      // a fixed budget: a 5-slot arm with two `max` slots genuinely costs more
      // than an all-`high` one, which is the whole finding. Weight 1.0
      // everywhere (all-`high`, effort-free, or any tier-1 fit) reproduces the
      // pre-#169 projection exactly.
      const effortWeights = calibratedCell ? slots.map(() => 1) : slots.map((s) => effortOutputMultiplier(s.effort, effortTable));
      const perSlotOutBase = baseOut / Math.max(slots.length, 1);

      let cellUsd = 0;
      // byProvider: the projected USD split per provider FOR THIS CELL, built
      // slot-by-slot (issue #51's mixed-arm requirement) -- never a flat
      // per-cell assignment to whichever provider happens to own the first
      // slot. A single-provider arm ends up with exactly one key; a
      // cross-provider arm (G: 3 Anthropic slots + 2 OpenAI slots) ends up
      // with both, in the same proportion its slots actually split.
      const byProvider = {};
      for (let s = 0; s < slots.length; s++) {
        const slot = slots[s];
        const entry = rateTable[slot.model];
        if (!entry) {
          throw new Error(`runnerPriceGrid: no rate for model '${slot.model}' (arm '${cell.armId}') -- add it to lib/price.mjs's RATE_TABLE`);
        }
        const discount = batch ? (BATCH_DISCOUNT_BY_MODEL[slot.model] ?? DEFAULT_BATCH_DISCOUNT) : 0;
        // weight 1.0 everywhere (an all-`high` arm, or any tier-1 fit) leaves
        // this exactly `baseOut / slots.length` -- the pre-#169 share, byte
        // for byte. A `max` slot costs ~6x a `high` one, and the arm's TOTAL
        // rises accordingly rather than redistributing a fixed budget.
        const perSlotOut = perSlotOutBase * effortWeights[s];
        const baseUsd = (perSlotIn / 1_000_000) * entry.in + (perSlotOut / 1_000_000) * entry.out;
        const slotUsd = baseUsd * (1 - discount);
        cellUsd += slotUsd;
        const provider = providerOf(slot.model);
        byProvider[provider] = (byProvider[provider] || 0) + slotUsd;
      }

      // Judge term: price every leg judgeLegsFor(cell, arm) returns, the SAME
      // way a generation slot is priced -- tokens x rate x batch discount,
      // fail loud on a missing rate -- see the header comment above.
      // Additive only when judgeLegsFor is supplied; a caller that never
      // passes it gets exactly the pre-#63 projection, unchanged.
      if (judgeLegsFor) {
        const legs = judgeLegsFor(cell, arm) || [];
        for (const leg of legs) {
          // Delegated to `priceJudgeLeg` (issue #169) so the runner's NEW
          // mid-flight judge-leg admission check prices a leg by the identical
          // rule this pre-flight projection used. The error message loses the
          // cell key it used to carry; `judgeLegsFor` is per-cell, so the
          // caller still knows which cell was being priced.
          const { usd: legUsd, byProvider: legByProvider } = priceJudgeLeg(leg, rateTable, { batch });
          cellUsd += legUsd;
          for (const [provider, amount] of Object.entries(legByProvider)) {
            byProvider[provider] = (byProvider[provider] || 0) + amount;
          }
        }
      }

      // `usdHigh` (issue #169): the top of the stated range. A tier-1
      // (store-calibrated) cell's range is degenerate -- the estimate IS the
      // measurement, so high === point. A tier-2 cell carries
      // UNCALIBRATED_HIGH_FACTOR, the observed 2.53x miss on the Stage 1c
      // re-collect. `usd` remains the point estimate so every existing caller
      // reads the same field it always did.
      const cellUsdHigh = calibratedCell ? cellUsd : cellUsd * UNCALIBRATED_HIGH_FACTOR;
      breakdown.push({ cellKey: cell.key, usd: cellUsd, usdHigh: cellUsdHigh, calibrated: calibratedCell, byProvider });
      usd += cellUsd;
      usdHigh += cellUsdHigh;
    }
    // `calibrated` is true only when EVERY planned cell was priced from real
    // stored cells for its own arm. False means the projection is a FLOOR --
    // see evals/run.mjs, which says exactly that in the operator-facing log
    // rather than printing a point estimate that reads as precise.
    return {
      usd,
      usdHigh,
      calibrated: uncalibratedArms.size === 0 && plannedCells.length > 0,
      calibratedArmIds: [...calibratedArms].sort(),
      uncalibratedArmIds: [...uncalibratedArms].sort(),
      breakdown,
    };
  };
}
