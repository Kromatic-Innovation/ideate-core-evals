# ideate-core-evals

A comparative research study for [`ideate-core`](https://github.com/Kromatic-Innovation/ideate-core): **which generator-model configuration produces the most usefully diverse idea pool per dollar — and does the multi-agent machinery beat a single model call at all?**

Not a regression suite. Not wired into CI as a gate. It is a pre-registered experiment that can, and is designed to, **refute the product it tests**.

## The question

`ideate-core` claims that N independent persona-differentiated agents produce a more diverse idea pool than one call asking for N ideas. This repo tests that claim, and ranks model configurations — Haiku vs Sonnet vs Opus, homogeneous vs mixed-tier, single-provider vs cross-provider — on **distinct ideas per dollar**.

## Design in one paragraph

The unit of analysis is the **pool**, not the idea — ideate-core's claims are pool-level, and scoring ideas individually destroys the property under test. The primary metric is `distinct_k` (semantic equivalence classes occupied), adopted from [NoveltyBench](https://arxiv.org/abs/2504.05228) rather than invented. The LLM judge is **validated against 79 expert reviewers' scores** from [Si et al. 2024](https://github.com/NoviScl/AI-Researcher) and gated on a pre-registered correlation floor — if it fails, idea-level metrics are dropped rather than reported. Self-preference bias is **estimated as a model coefficient** via a cross-judge matrix, not assumed away. Analysis is mixed-effects with brief as a random effect, reporting effect sizes with CIs.

Full design, hypotheses, threats to validity, and the analysis plan: **[`docs/PREREGISTRATION.md`](docs/PREREGISTRATION.md)**.

## Two invariants this repo enforces in code

**1. Nothing is silently swallowed.** `ideate-core`'s engine deliberately drops a failing agent — correct for a library, fatal for a study. A harness that quietly loses cells reports a mean over "the runs that happened to work," biased in favour of whichever models fail most. `lib/accounting.mjs` requires every planned cell to reach exactly one terminal state (`completed` / `failed` / `skipped`) and **throws** on reconcile if any is unaccounted for. Failures are classified data, not absences.

**2. Results are additive, never silently pooled.** `lib/manifest.mjs` keys each cell by `(arm, brief, replicate)` plus a `configHash` over everything affecting comparability. Re-running reuses completed cells and queues only what's missing; changing the engine SHA or a prompt changes the hash, so old results are surfaced as `stale` rather than quietly mixed into new ones.

Those two invariants pull against each other on a failed cell: invariant 1 says record it, invariant 2 says a recorded cell is never re-run. The harness resolves it by asking whether the failure is a fact about the *arm* or about the *night* — an arm's refusal or unparseable output is stored as terminal data, while a rate limit, a 5xx, or an empty credit balance is accounted for but deliberately kept out of the store so the next run re-attempts the cell (the money already spent is preserved under an attempt-scoped key). See [`docs/retrying-failed-cells.md`](docs/retrying-failed-cells.md).

See [`docs/PREREGISTRATION.md` §11](docs/PREREGISTRATION.md) for why accumulation creates an **optional-stopping hazard**, and the rule that resolves it.

## Cost

Both providers offer 50% Batch API discounts and evals are latency-insensitive, so the study is batch-first. Projected **~$79** for the full grid; **~$160** with contingency.

`--max-spend` prices the planned grid pre-flight as an early warning, and enforces the ceiling **mid-flight** against actual recorded spend — between cell dispatches and before every judge leg. It is **cumulative over the store**, not per-invocation: it counts every prior invocation and every `configHash`. A cell already in flight when the ceiling trips is allowed to complete, so the bound is the ceiling plus whatever was in flight. See **[`docs/spend-ceilings.md`](docs/spend-ceilings.md)** for the full guarantee, why the projection is sometimes reported as a floor rather than an estimate, and `--account-balance`.

**Batch-first buys throughput only if a batch holds more than one request** (issue #148). Cells run one at a time by default, so a **solo** arm submits a Message Batch of exactly one request and then waits out its full queue latency before the next cell is submitted — measured at 2h34m for zero cells on Study 1 Stage 1a. The discount is unaffected (batch pricing is per request, not per batch), but "latency-insensitive" only holds when the queue wait is amortised across many requests. For a grid of solo arms, pass `--cell-concurrency N --batch-window-ms 2000` so several cells' requests land in one batch; the run warns when every planned arm is solo and concurrency is 1.

Cost rows conform to the CFO contract (cwc#1639 / cron-fleet#75): they record **tokens × model × timestamp × billing regime** and never a derived dollar figure. Pricing is applied at read time from a pinned, dated rate table, so a rate change is a re-price, not a re-collection.

## Generation providers and API keys

Each generation adapter in [`evals/harness/provider.mjs`](evals/harness/provider.mjs) reads its key from its own environment variable and no other. A missing key fails the cell loudly (a classified `harness_error`, before any network call); a key is never invented, defaulted, or borrowed from another vendor's variable.

| Provider | Model ids | Key | Batch API | `providerOf` bucket / ceiling flag |
| --- | --- | --- | --- | --- |
| Anthropic (`AnthropicBatchProvider`) | `claude-*` | `ANTHROPIC_API_KEY` | Message Batches (-50%) | `anthropic` / `--max-spend-anthropic` |
| OpenAI (`OpenAIBatchProvider`) | `gpt-*` | `OPENAI_API_KEY` | OpenAI Batch (-50%) | `openai` / `--max-spend-openai` |
| Google Gemini (`GeminiProvider`) | `gemini-*` | `GEMINI_API_KEY` | **none — synchronous only** | `gemini` / `--max-spend-gemini` |
| xAI Grok (`XAIProvider`) | `grok-*` | `XAI_API_KEY` | **none — synchronous only** | `xai` / `--max-spend-xai` |

Gemini and xAI (issue #188) reuse the OpenAI adapter against each vendor's OpenAI-compatible chat-completions endpoint. Both vendors offer a batch discount, but neither batch flow matches the OpenAI files-and-batches shape this adapter drives, so both run synchronously and **refuse batch mode**: a cell using them must run with `--no-batch`, so every cost row records `pricing_regime: "single"` and prices at the full rate. Their rows in `lib/price.mjs` carry no batch discount for the same reason. Both legs are hermetically tested but have never completed a live call, so `evals/capabilities.json` records them as `implemented-untested-live` until a live smoke runs. Global `--max-spend` covers all four providers' projected and actual spend.

**Mixed-lab arms** (issue #190). A real run whose planned arms include any non-Anthropic slot is handed a `RoutingProvider`. A single-lab arm is passed whole to its lab's own provider, so batch mode and resume are unchanged. A cell whose agents come from several labs routes each agent to its own lab and meters each reply with that lab's accounting. Such a cell is **synchronous only** and refuses batch mode, so run it with `--no-batch`. When `--arms` names a lab whose key is unset, the run stops before anything is called.

`--dry-run` prints the projection's **upper bound** next to the point estimate whenever the store cannot calibrate the planned arms. The point estimate is then a floor. The upper bound is the figure `--max-spend` admission actually prices cells at, so size a registration's replicate count against it.

## Phase 0 — negative controls + DAT replication (issue #48)

§8.3 registers Phase 0 as the study's first gate: **"all controls pass, or stop."** It is wired and has been run against the live Voyage-4-lite embedder:

```bash
VOYAGE_API_KEY=$(op read "op://Infrastructure/voyage-api-key/credential") node evals/run.mjs --phase 0
```

`VOYAGE_API_KEY` is required and never invented/defaulted; `--dry-run` and every arms/briefs/spend flag are rejected in combination with `--phase 0` (it is a fixed, embeddings-only run — see `evals/run.mjs`). It runs the THREE controls in the table below against the registered Voyage-calibrated threshold (issue #42, read from `evals/metrics/voyage-calibration.mjs`, never hardcoded) and writes both results to the results store (`results/`, gitignored) as first-class rows, not console-only output — see `evals/metrics/phase0.mjs` for the store schema (run-discriminated keys, token-based cost rows, index-visible `cfg.passed`).

| Control | Expected |
| --- | --- |
| Duplicate pool — 30 copies of one idea | `distinct_k = 1`, diversity < 0.05 |
| Random-text pool — 30 unrelated sentences | `distinct_k` ≥ 90% of pool, diversity clears the live DAT-high floor |
| DAT replication | Reproduces the published DAT ordering (low < average < high) |

The fourth control in §4.4's table (judge test-retest, Appendix B item 12) is **not** run by `--phase 0` — it needs #63/#64 (judge cost accounting + cumulative spend ceiling) landed first so judge spend is fully observable.

A passing Phase 0 is validity evidence for the embedding *pipeline*, not evidence that the threshold itself is correct — that is issue #42's claim, not Phase 0's.

## Status

Scaffold. The accounting and manifest layers are implemented and tested; Phase 0 has been run (above); the rest of the runner, metrics, judge, and analysis are tracked as issues.

## Data

The local results stores (`results*/`) are the harness's working copies and are gitignored, apart from `results-pilot/`. The publishable artifacts are under [`data/`](data/): Study 1 Stages 1a, 1b (re-run) and 1c, one `cells.jsonl` per stage with a `README.md` saying what was removed and how to re-run the analysis. [`scripts/strip-store.mjs`](scripts/strip-store.mjs) converts a store into that form and back.

## Development

```bash
npm test   # node --test — hermetic, no network, no API keys
```

Requires Node.js >= 20. Branch from and PR against `develop` (this repo has no `main` — there is nothing to deploy or publish).
