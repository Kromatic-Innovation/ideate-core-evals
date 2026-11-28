# Study 1 Stage 1b re-run — raw results (collected 2026-09-09, committed 2026-11-28)

The complete result store from the Stage 1b re-run registered in
[`docs/PREREGISTRATION.md` Appendices J and K](../../docs/PREREGISTRATION.md).
**2155 records**: 432 planned generation cells (431 `completed`, 1 `failed`), plus every judge
call and judge-score record. One JSON object per line, `{index, body}`, where `index` is the
store's index row and `body` is the stored body. The same shape as
[`../study1-stage1a/cells.jsonl`](../study1-stage1a/cells.jsonl).

Run summary: [`docs/status-2026-09-09b.md`](../../docs/status-2026-09-09b.md). Findings:
[`docs/findings-2026-11.md`](../../docs/findings-2026-11.md).

## The one field replaced

Every generated idea, judge call and score, accounting state and token-level cost row is
present verbatim. **`result.pool`, the Voyage-4-lite embedding vectors, is replaced by
`result.poolDistances`**: the exact pairwise cosine-distance matrix of the same pool, in
condensed form (`{n, d}`, upper triangle, row-major). The vectors were 559 MB of a 572 MB
store; this file is 28.5 MB.

Stage 1a dropped the vectors outright, which was enough because its headline was full-pool
`distinct_k`, already stored per cell. This stage is reported on **rarefied** `distinct_k`,
which re-clusters random subsamples of each pool. Clustering reads only the distance matrix
(`evals/metrics/clustering.mjs`), and the stored doubles are the ones `cosineDistance()`
produced, so the rarefied numbers recompute **bit-for-bit** from this file.

Produced by [`scripts/strip-store.mjs`](../../scripts/strip-store.mjs) `strip`.

## Reproducing the headline

```bash
node scripts/strip-store.mjs rehydrate --from data/study1-stage1b-r2/cells.jsonl --to /tmp/s1b-r2
node evals/analysis/stage1b.mjs --results-dir /tmp/s1b-r2
```

The mixed-model fit needs the Python sidecar (`evals/analysis/sidecar/`). Verified 2026-11-28:
the output matches the original store exactly, including S1b-1 `S1B-PANEL − S1B-SOLO60` =
**−2.1338** [−3.371, −0.897], Holm p 0.0007, and S1b-2 = 17.0833.
