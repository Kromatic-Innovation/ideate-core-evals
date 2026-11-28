# Study 1 Stage 1c — raw results (collected 2026-09-09, committed 2026-11-28)

The complete result store from Stage 1c, registered in
[`docs/PREREGISTRATION.md` Appendices L and M](../../docs/PREREGISTRATION.md).
**2324 records**: generation cells for `S1C-RICH`, `S1C-SOLO60` and `S1C-SOLO6X10`, plus every
judge call and judge-score record. The 145 `failed` records include the `S1C-RICH` cells lost to
the max-effort `max_tokens` defect before the treatment arm was re-collected under a new
`configHash` (App. M). `stage1c.mjs` applies the registered per-arm hash rule and drops the 5
old-hash survivors. One JSON object per line, `{index, body}`, the same shape as
[`../study1-stage1a/cells.jsonl`](../study1-stage1a/cells.jsonl).

Run summary: [`docs/status-2026-09-09c.md`](../../docs/status-2026-09-09c.md). Findings:
[`docs/findings-2026-11.md`](../../docs/findings-2026-11.md).

## The one field replaced

Everything is verbatim except **`result.pool`, the Voyage-4-lite embedding vectors, which is
replaced by `result.poolDistances`**: the exact pairwise cosine-distance matrix of the same
pool in condensed form (`{n, d}`, upper triangle, row-major). The vectors were 568 MB of a
583 MB store; this file is 29.9 MB. Clustering reads only the distance matrix
(`evals/metrics/clustering.mjs`), so full-pool and rarefied `distinct_k` recompute
**bit-for-bit** from this file. See [`../study1-stage1b-r2/README.md`](../study1-stage1b-r2/README.md)
for why the matrix is kept rather than dropping the field as Stage 1a did.

Produced by [`scripts/strip-store.mjs`](../../scripts/strip-store.mjs) `strip`.

## Reproducing the headline

```bash
node scripts/strip-store.mjs rehydrate --from data/study1-stage1c/cells.jsonl --to /tmp/s1c
node evals/analysis/stage1c.mjs --results-dir /tmp/s1c
```

The mixed-model fit needs the Python sidecar (`evals/analysis/sidecar/`). Verified 2026-11-28:
S1c-1 `S1C-RICH − S1C-SOLO60` = **+1.6728** [0.314, 3.031], Holm p 0.0158, and S1c-2 =
30.2126, matching the findings report.
