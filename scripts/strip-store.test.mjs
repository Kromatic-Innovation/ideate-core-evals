// Hermetic tests for scripts/strip-store.mjs and the committed-data path in
// evals/metrics/clustering.mjs (issue #187). No network, no API keys.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripBody, stripStore, rehydrate, readStoreRecords } from "./strip-store.mjs";
import { distinctK, poolFromDistances, condensedDistances } from "../evals/metrics/clustering.mjs";
import { rarefiedDistinctK } from "../evals/analysis/rarefaction.mjs";

// Deterministic pseudo-random unit-ish vectors, clustered so distinct_k is
// neither 1 nor n at the threshold used below.
function makePool(n, dim, seed) {
  let s = seed;
  const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648) - 0.5;
  const centres = Array.from({ length: 5 }, () => Array.from({ length: dim }, rnd));
  return Array.from({ length: n }, (_, i) => centres[i % 5].map((c) => c + 0.15 * rnd()));
}

function writeStore(dir, records) {
  mkdirSync(join(dir, "bodies"), { recursive: true });
  writeFileSync(join(dir, "index.jsonl"), records.map((r) => JSON.stringify(r.index)).join("\n") + "\n");
  for (const r of records) writeFileSync(join(dir, "bodies", r.index.bodyFile), JSON.stringify(r.body));
}

const THRESHOLD = 0.3;

test("distinct_k and rarefied distinct_k from the distance matrix equal those from the vectors exactly", () => {
  for (const seed of [1, 7, 42]) {
    const vectors = makePool(37, 16, seed);
    const refs = poolFromDistances(JSON.parse(JSON.stringify(condensedDistances(vectors))));
    assert.equal(distinctK(refs, THRESHOLD), distinctK(vectors, THRESHOLD));
    const opts = { r: 20, seed: 12345 };
    assert.equal(rarefiedDistinctK(refs, 30, THRESHOLD, opts), rarefiedDistinctK(vectors, 30, THRESHOLD, opts));
  }
});

test("stripBody removes only result.pool and adds result.poolDistances", () => {
  const vectors = makePool(10, 8, 3);
  const body = { key: "k", costRows: [{ a: 1 }], result: { pool: vectors, distinct_k: 5, candidates: ["x"] } };
  const out = stripBody(body);
  assert.equal(out.result.pool, undefined);
  assert.deepEqual(out.result.poolDistances.n, 10);
  assert.equal(out.result.poolDistances.d.length, 45);
  const { poolDistances, ...restOut } = out.result;
  const { pool, ...restIn } = body.result;
  assert.deepEqual(restOut, restIn);
  assert.deepEqual(out.costRows, body.costRows);
  assert.equal(out.key, body.key);
  assert.ok(body.result.pool, "input not mutated");
});

test("stripBody leaves records without a pool untouched (judge calls, failed cells)", () => {
  const judge = { key: "judge-call|x", result: { scores: [1, 2] } };
  assert.equal(stripBody(judge), judge);
  const failed = { key: "f", accounting: { detail: "parse_failure" } };
  assert.equal(stripBody(failed), failed);
});

test("strip then rehydrate round-trips every record, with counts matching", () => {
  const root = mkdtempSync(join(tmpdir(), "strip-store-"));
  try {
    const src = join(root, "src");
    const records = [
      { index: { key: "a", bodyFile: "a.json", state: "completed" }, body: { result: { pool: makePool(12, 8, 5), distinct_k: 4 } } },
      { index: { key: "j", bodyFile: "j.json", state: "completed" }, body: { result: { scores: [3] } } },
      { index: { key: "f", bodyFile: "f.json", state: "failed" }, body: { accounting: { detail: "x" } } },
    ];
    writeStore(src, records);
    const outFile = join(root, "cells.jsonl");
    const counts = stripStore(src, outFile);
    assert.deepEqual(counts, { records: 3, pools: 1 });
    assert.equal(readFileSync(outFile, "utf8").trim().split("\n").length, 3);

    const back = join(root, "back");
    assert.deepEqual(rehydrate(outFile, back), { records: 3 });
    const got = readStoreRecords(back);
    assert.deepEqual(got.map((r) => r.index), records.map((r) => r.index));
    assert.deepEqual(got[1].body, records[1].body);
    assert.deepEqual(got[2].body, records[2].body);
    assert.equal(
      distinctK(poolFromDistances(got[0].body.result.poolDistances), THRESHOLD),
      distinctK(records[0].body.result.pool, THRESHOLD),
    );
    assert.throws(() => rehydrate(outFile, back), /not empty/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("poolFromDistances rejects a malformed record", () => {
  assert.throws(() => poolFromDistances({ n: 4, d: [1, 2] }), /needs 6 distances/);
  assert.throws(() => poolFromDistances(null), /expected/);
});
