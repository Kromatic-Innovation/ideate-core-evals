// clustering.mjs — cosine distance + agglomerative clustering, and distinct_k
// (NoveltyBench, arXiv 2504.05228).
//
// ── What NoveltyBench's distinct_k actually is ──────────────────────────────
// NoveltyBench clusters k generations into semantic EQUIVALENCE CLASSES using
// a TRAINED classifier (a fine-tuned model that judges "are these two outputs
// substantively the same idea?") and reports the number of occupied classes.
// distinct_k is that count.
//
// ── Our deviation, and why it's the right substitution here ────────────────
// We do not have NoveltyBench's trained equivalence classifier (it is not a
// published, reusable artifact the way a rate table or a word list is). We
// substitute COSINE-DISTANCE-THRESHOLD AGGLOMERATIVE CLUSTERING over sentence
// embeddings: merge the two closest points repeatedly (average-linkage) until
// no pair of clusters is closer than a fixed distance threshold; the number
// of surviving clusters is distinct_k. This is conceptually the same
// operation NoveltyBench performs (partition k items into semantic
// equivalence classes, count classes) with a cheaper, fully offline
// equivalence test (a distance threshold instead of a trained classifier).
// The trade-off: a threshold is a blunter equivalence test than a trained
// classifier and needs calibration (below), whereas NoveltyBench's
// classifier was itself trained against human equivalence judgments. This is
// the single largest documented deviation from NoveltyBench's definition —
// flagged here per the issue's AC ("deviations documented and justified").
//
// ── Where the threshold comes from ──────────────────────────────────────────
// The threshold is NOT hand-picked to make a test pass. calibration.mjs
// derives CLUSTER_DISTANCE_THRESHOLD from paraphrase/distinct-idea pair
// populations, computed at module load from ../fixtures/embeddings.json, not
// a hardcoded literal.
//
// ── That threshold is MiniLM-space only — production uses a different one
// (issue #42) ────────────────────────────────────────────────────────────
// CLUSTER_DISTANCE_THRESHOLD is derived from, and valid only for, the
// hermetic MiniLM fixture embedder. Cosine-distance distributions do not
// transfer across embedding models — re-running regen-fixtures.mjs with a
// different model does NOT keep the threshold "self-consistent"; a
// literal drift-free re-derivation would still be wrong if callers pointed
// it at a different embedder without re-deriving. The PRODUCTION embedder
// (Voyage-4-lite, ../embedder.mjs voyageEmbedder) is calibrated separately —
// see ../voyage-calibration.mjs VOYAGE_CLUSTER_DISTANCE_THRESHOLD and
// ../calibrate-voyage.mjs for that derivation. Any caller running
// distinctK/clusterByThreshold against live Voyage vectors must use that
// constant, not this file's CLUSTER_DISTANCE_THRESHOLD.

/**
 * Cosine distance between two L2-normalized vectors: 1 - dot product.
 * Range [0, 2] in general; [0, 2] collapses to [0, 2] for normalized vectors
 * too (only reaches 2 for exactly opposite vectors), but for sentence
 * embeddings of natural-language text in practice this stays within [0, 1.2]
 * or so. Assumes normalized input (every embedder in ./embedder.mjs
 * L2-normalizes) — the dot product IS the cosine similarity in that case, no
 * separate magnitude division needed.
 *
 * @param {number[]} a
 * @param {number[]} b
 */
export function cosineDistance(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
    throw new Error("cosineDistance: a and b must be equal-length arrays");
  }
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) {
    throw new Error("cosineDistance: zero-magnitude vector has no defined direction");
  }
  // Divide explicitly rather than assuming pre-normalized input — cheap
  // insurance against a future embedder that forgets to normalize, and the
  // result is identical to `1 - dot` when the inputs already are normalized.
  return 1 - dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/**
 * Full pairwise distance matrix (symmetric, zero diagonal) for a set of
 * vectors. O(n^2) — fine for pool sizes in the tens (this study's pools are
 * ~30 ideas per §3.1), not intended for large-scale corpora.
 *
 * @param {number[][]} vectors
 * @returns {number[][]} n x n distance matrix
 */
export function pairwiseDistanceMatrix(vectors) {
  const n = vectors.length;
  if (n > 0 && vectors[0] instanceof DistanceRef) return distanceRefMatrix(vectors);
  const D = Array.from({ length: n }, () => new Array(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const d = cosineDistance(vectors[i], vectors[j]);
      D[i][j] = d;
      D[j][i] = d;
    }
  }
  return D;
}

// ── Committed-data path (issue #187) ─────────────────────────────────────
// The committed Study 1 stores under data/ drop the embedding vectors
// (`result.pool`, ~98% of the bytes) and keep instead the exact pairwise
// cosine-distance matrix in condensed form (`result.poolDistances`). Every
// clustering decision below reads ONLY that matrix, so distinct_k and the
// rarefied distinct_k recomputed from it are bit-identical to the numbers
// computed from the vectors: the stored doubles ARE the doubles
// cosineDistance() produced, and JSON round-trips a double exactly.
//
// A DistanceRef stands in for one embedded vector: it is item `i` of a pool
// whose distances are `matrix`. Pools of DistanceRefs go through the same
// subsampling (rarefaction.mjs) as pools of vectors, because subsampling
// only indexes and copies items.

/** One pool member, by index into a shared full distance matrix. */
export class DistanceRef {
  /** @param {number[][]} matrix full n x n distance matrix; @param {number} i */
  constructor(matrix, i) {
    this.matrix = matrix;
    this.i = i;
  }
}

/**
 * Condensed (upper-triangle, row-major, i < j) cosine-distance vector for a
 * pool of embedded vectors: the form stored as `result.poolDistances.d`.
 *
 * @param {number[][]} vectors
 * @returns {{ n: number, d: number[] }}
 */
export function condensedDistances(vectors) {
  const n = vectors.length;
  const d = [];
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) d.push(cosineDistance(vectors[i], vectors[j]));
  }
  return { n, d };
}

/**
 * Rebuild a pool of DistanceRefs from a condensed distance record, so the
 * pool can be passed anywhere a pool of vectors is accepted.
 *
 * @param {{ n: number, d: number[] }} rec
 * @returns {DistanceRef[]}
 */
export function poolFromDistances(rec) {
  if (!rec || !Number.isInteger(rec.n) || rec.n <= 0 || !Array.isArray(rec.d)) {
    throw new Error("poolFromDistances: expected {n: positive integer, d: number[]}");
  }
  const { n, d } = rec;
  if (d.length !== (n * (n - 1)) / 2) {
    throw new Error(`poolFromDistances: n=${n} needs ${(n * (n - 1)) / 2} distances, got ${d.length}`);
  }
  const M = Array.from({ length: n }, () => new Array(n).fill(0));
  let k = 0;
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      M[i][j] = d[k];
      M[j][i] = d[k];
      k++;
    }
  }
  return Array.from({ length: n }, (_, i) => new DistanceRef(M, i));
}

function distanceRefMatrix(refs) {
  const matrix = refs[0].matrix;
  for (const r of refs) {
    if (!(r instanceof DistanceRef) || r.matrix !== matrix) {
      throw new Error("pairwiseDistanceMatrix: a pool must be all vectors or all DistanceRefs from one matrix");
    }
  }
  return refs.map((a) => refs.map((b) => matrix[a.i][b.i]));
}

/**
 * Average-linkage agglomerative clustering with a fixed distance-threshold
 * stopping rule: repeatedly merge the two clusters with the smallest average
 * inter-cluster distance, until the smallest remaining inter-cluster distance
 * exceeds `threshold`. Returns the number of clusters remaining (distinct_k)
 * and, for callers that want them, the cluster assignments.
 *
 * Average-linkage (not single/complete) is chosen because it does not chain
 * (single-linkage can string together a path of near-duplicates into one
 * giant cluster even when the endpoints are far apart) and does not force
 * every member to be close to every other member (complete-linkage can
 * over-split a loose-but-real equivalence class). NoveltyBench's classifier
 * makes pairwise equivalence judgments directly; average-linkage over a
 * threshold is the closest cheap analog.
 *
 * @param {number[][]} vectors
 * @param {number} threshold  merge while min inter-cluster distance < threshold
 * @returns {{ k: number, assignments: number[] }} assignments[i] = cluster id for vectors[i]
 */
export function clusterByThreshold(vectors, threshold) {
  if (!Array.isArray(vectors) || vectors.length === 0) {
    throw new Error("clusterByThreshold: vectors must be a non-empty array");
  }
  if (typeof threshold !== "number" || threshold < 0) {
    throw new Error("clusterByThreshold: threshold must be a non-negative number");
  }
  const n = vectors.length;
  if (n === 1) return { k: 1, assignments: [0] };

  const D = pairwiseDistanceMatrix(vectors);
  // clusters: array of member-index arrays; starts as n singletons
  let clusters = Array.from({ length: n }, (_, i) => [i]);

  function avgLinkage(c1, c2) {
    let sum = 0, count = 0;
    for (const i of c1) for (const j of c2) { sum += D[i][j]; count++; }
    return sum / count;
  }

  for (;;) {
    if (clusters.length === 1) break;
    let best = null;
    for (let i = 0; i < clusters.length; i++) {
      for (let j = i + 1; j < clusters.length; j++) {
        const dist = avgLinkage(clusters[i], clusters[j]);
        if (!best || dist < best.dist) best = { i, j, dist };
      }
    }
    if (best.dist >= threshold) break; // nothing left to merge under threshold
    const merged = clusters[best.i].concat(clusters[best.j]);
    clusters = clusters.filter((_, idx) => idx !== best.i && idx !== best.j);
    clusters.push(merged);
  }

  const assignments = new Array(n);
  clusters.forEach((members, clusterId) => {
    for (const idx of members) assignments[idx] = clusterId;
  });
  return { k: clusters.length, assignments };
}

/**
 * distinct_k — the number of semantic equivalence classes occupied by an
 * embedded pool (NoveltyBench, arXiv 2504.05228). See file header for the
 * threshold-clustering deviation from NoveltyBench's trained classifier.
 *
 * @param {number[][]} vectors  embedded pool (already embedder-produced —
 *   this function never calls an embedder; see ./embedder.mjs for that step)
 * @param {number} threshold    merge distance threshold; see
 *   CLUSTER_DISTANCE_THRESHOLD below for the derived default
 */
export function distinctK(vectors, threshold) {
  return clusterByThreshold(vectors, threshold).k;
}
