#!/usr/bin/env node
// strip-store.mjs -- turn a local results store into a committable data file,
// and back (issue #187).
//
//   node scripts/strip-store.mjs strip     --store results-study1c --out data/study1-stage1c/cells.jsonl
//   node scripts/strip-store.mjs rehydrate --from data/study1-stage1c/cells.jsonl --to /tmp/s1c-store
//
// `strip` writes one JSON object per line, `{index, body}` (the same shape as
// data/study1-stage1a/cells.jsonl), with exactly one change per record: the
// embedding vectors at `body.result.pool` are replaced by their exact pairwise
// cosine-distance matrix in condensed form, `body.result.poolDistances =
// {n, d}`. The vectors are ~98% of a store's bytes. Every clustering decision
// (distinct_k, rarefied distinct_k) reads only the distance matrix, so the
// stage analysis scripts reproduce the reported numbers bit-for-bit from the
// committed file (evals/metrics/clustering.mjs, "Committed-data path").
//
// Stage 1a's file dropped `result.pool` with no replacement, which was enough
// for its full-pool headline but not for a rarefied one; Stages 1b and 1c are
// reported on rarefied distinct_k, hence the distance matrix here.
//
// `rehydrate` writes a ResultsStore directory (index.jsonl + bodies/) from a
// stripped file, so `evals/analysis/stage1b.mjs --results-dir <dir>` and
// `stage1c.mjs` run against it unchanged.

import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { condensedDistances } from "../evals/metrics/clustering.mjs";

/**
 * Strip one store record. Returns a new body; the input is not mutated.
 * Only `result.pool` is removed; `result.poolDistances` is added in its place.
 */
export function stripBody(body) {
  if (!body || !body.result || body.result.pool === undefined) return body;
  const { pool, ...rest } = body.result;
  if (!Array.isArray(pool) || pool.length === 0 || !pool.every(Array.isArray)) {
    throw new Error("stripBody: result.pool must be a non-empty array of embedded vectors");
  }
  if (rest.poolDistances !== undefined) {
    throw new Error("stripBody: record already carries result.poolDistances");
  }
  return { ...body, result: { ...rest, poolDistances: condensedDistances(pool) } };
}

/** Read a ResultsStore directory as an array of {index, body} records, in index order. */
export function readStoreRecords(dir) {
  const indexPath = join(dir, "index.jsonl");
  const lines = readFileSync(indexPath, "utf8").split("\n").filter((l) => l.trim() !== "");
  return lines.map((line) => {
    const index = JSON.parse(line);
    const body = JSON.parse(readFileSync(join(dir, "bodies", index.bodyFile), "utf8"));
    return { index, body };
  });
}

/** Strip a whole store into a JSONL file. Returns counts for the caller to report. */
export function stripStore(dir, outFile) {
  const records = readStoreRecords(dir);
  let pools = 0;
  const out = [];
  for (const { index, body } of records) {
    const stripped = stripBody(body);
    if (stripped !== body) pools++;
    out.push(JSON.stringify({ index, body: stripped }));
  }
  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, out.join("\n") + "\n");
  return { records: records.length, pools };
}

/** Write a ResultsStore directory from a stripped JSONL file. */
export function rehydrate(cellsFile, dir) {
  if (existsSync(dir) && readdirSync(dir).length > 0) {
    throw new Error(`rehydrate: ${dir} is not empty; refusing to mix records into an existing store`);
  }
  mkdirSync(join(dir, "bodies"), { recursive: true });
  const lines = readFileSync(cellsFile, "utf8").split("\n").filter((l) => l.trim() !== "");
  const indexLines = [];
  for (const line of lines) {
    const { index, body } = JSON.parse(line);
    writeFileSync(join(dir, "bodies", index.bodyFile), JSON.stringify(body));
    indexLines.push(JSON.stringify(index));
  }
  writeFileSync(join(dir, "index.jsonl"), indexLines.join("\n") + "\n");
  return { records: lines.length };
}

function arg(argv, name) {
  const i = argv.indexOf(name);
  if (i === -1 || i + 1 >= argv.length) throw new Error(`missing ${name}`);
  return argv[i + 1];
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [cmd, ...argv] = process.argv.slice(2);
  if (cmd === "strip") {
    const r = stripStore(arg(argv, "--store"), arg(argv, "--out"));
    console.log(`stripped ${r.records} records (${r.pools} pools replaced by distance matrices)`);
  } else if (cmd === "rehydrate") {
    const r = rehydrate(arg(argv, "--from"), arg(argv, "--to"));
    console.log(`rehydrated ${r.records} records`);
  } else {
    console.error("usage: strip-store.mjs strip --store <dir> --out <file> | rehydrate --from <file> --to <dir>");
    process.exit(2);
  }
}
