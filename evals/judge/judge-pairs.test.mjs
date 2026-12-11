// Hermetic tests for evals/judge/judge-pairs.mjs (issue #209): the four lab
// judges on the blind pairs. No network, no ideate-core: every judge is a
// MockLabClient and every store a temp dir.

import { test, describe, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { makeTempStore } from "../../lib/store.mjs";
import { LAB_MODEL_IDS, MockLabClient } from "./lab-call.mjs";
import {
  ANSWERS,
  JUDGE_MAX_TOKENS,
  JUDGE_OUTPUT_TOKENS_BY_MODEL,
  QUESTIONS,
  buildJudgePrompt,
  combineOrders,
  judgePair,
  loadPairs,
  parseArgs,
  parseJudgement,
  recordKey,
  runJudging,
} from "./judge-pairs.mjs";

const SCRIPT = fileURLToPath(new URL("./judge-pairs.mjs", import.meta.url));
const TS = "2026-12-11T12:00:00.000Z";

/** n pairs over 2 briefs. Idea texts carry a quality mark the scripted judge reads. */
function pairsDoc(n = 6) {
  return {
    version: 1,
    briefs: [
      { id: "b1", text: "Brief one: design a better bus stop." },
      { id: "b2", text: "Brief two: reach the first hundred customers." },
    ],
    pairs: Array.from({ length: n }, (_, i) => ({
      id: `p${String(i + 1).padStart(3, "0")}`,
      briefId: i % 2 ? "b2" : "b1",
      left: i % 3 === 0 ? `STRONG idea ${i}` : `weak idea ${i}`,
      right: i % 3 === 0 ? `weak idea ${i}` : `STRONG idea ${i}`,
    })),
  };
}
const HASH = "ab".repeat(32);

/** Which of the two ideas in a prompt carries the STRONG mark: "Left" or "Right". */
function strongSide(prompt) {
  const [, left, right] = prompt.match(/Left idea:\n([\s\S]*?)\n\nRight idea:\n([\s\S]*?)\n\nQuestions:/);
  return left.includes("STRONG") ? "Left" : right.includes("STRONG") ? "Right" : "About the same";
}
const reply = (o, f, t) => ({ text: JSON.stringify({ original: o, feasible: f, testing: t }) });

describe("prompt, parse and the order rule (#209)", () => {
  test("the prompt asks the three questions, worded exactly, and shows the first idea as Left", () => {
    const p = buildJudgePrompt({ briefText: "BRIEF", first: "FIRST", second: "SECOND" });
    for (const q of QUESTIONS) assert.ok(p.includes(q.text));
    assert.deepEqual(QUESTIONS.map((q) => q.text), ["Which is more original?", "Which is more feasible?", "Which would you rather take into testing?"]);
    assert.ok(p.indexOf("Left idea:\nFIRST") > p.indexOf("Brief:\nBRIEF"));
    assert.ok(p.indexOf("Right idea:\nSECOND") > p.indexOf("Left idea:"));
    for (const a of ANSWERS) assert.ok(p.includes(`"${a}"`));
  });

  test("parseJudgement accepts fenced and chatty replies and rejects anything incomplete", () => {
    const ok = { original: "Left", feasible: "Right", testing: "About the same" };
    assert.deepEqual(parseJudgement(JSON.stringify(ok)), ok);
    assert.deepEqual(parseJudgement("Sure!\n```json\n" + JSON.stringify({ original: "left", feasible: " RIGHT ", testing: "same" }) + "\n```"), ok);
    for (const bad of ["", "I think the left one", "[]", '{"original":"Left"}', '{"original":"Left","feasible":"Right","testing":"Both"}', '{"original":"Left","feasible":"Right","testing":3}']) {
      assert.ok(parseJudgement(bad).error, `must reject ${JSON.stringify(bad)}`);
    }
  });

  test("combineOrders: an answer stands only when both orders agree once the swap is undone", () => {
    // the swapped call's Left is the shown Right
    assert.deepEqual(
      combineOrders({ original: "Left", feasible: "Right", testing: "About the same" }, { original: "Right", feasible: "Left", testing: "About the same" }),
      { original: "Left", feasible: "Right", testing: "About the same" },
    );
    assert.deepEqual(
      combineOrders({ original: "Left", feasible: "Right", testing: "Left" }, { original: "Left", feasible: "Right", testing: "About the same" }),
      { original: "About the same", feasible: "About the same", testing: "About the same" },
      "position-only and mixed answers fall to About the same",
    );
  });
});

describe("judging (#209)", () => {
  test("a consistent judge's answers are recorded on every pair, every judge, both orders asked", async () => {
    const client = new MockLabClient({ replyFor: (req) => { const s = strongSide(req.prompt); return reply(s, s, s); } });
    const out = makeTempStore("jp-");
    const doc = pairsDoc(6);
    const r = await runJudging({ doc, packetHash: HASH, outStore: out, client, timestamp: TS });
    assert.equal(client.calls.length, 4 * 6 * 2);
    assert.deepEqual([r.judged, r.missing], [24, 0]);
    for (const model of LAB_MODEL_IDS) {
      for (const [i, pair] of doc.pairs.entries()) {
        const rec = out.get(recordKey(HASH, model, pair.id));
        const strong = i % 3 === 0 ? "Left" : "Right";
        assert.deepEqual(rec.result.answers, { original: strong, feasible: strong, testing: strong });
        assert.deepEqual(rec.result.orders.map((o) => o.order), ["shown", "swapped"]);
        assert.equal(rec.result.confirmatory, false);
      }
    }
    // each pair was asked in both left/right orders, per judge
    const left = (p) => p.match(/Left idea:\n([\s\S]*?)\n\nRight idea:/)[1];
    for (const model of LAB_MODEL_IDS) {
      const lefts = client.calls.filter((c) => c.model === model && c.prompt.includes("idea 1")).map((c) => left(c.prompt));
      assert.deepEqual(lefts.sort(), ["STRONG idea 1", "weak idea 1"]);
    }
  });

  test("counter-example: a judge that always answers Left comes out About the same on every pair", async () => {
    const client = new MockLabClient({ replyFor: () => reply("Left", "Left", "Left") });
    const out = makeTempStore("jp-");
    const doc = pairsDoc(8);
    const r = await runJudging({ doc, packetHash: HASH, outStore: out, client, timestamp: TS });
    assert.equal(r.judged, 32, "the judgments exist; their answers are not a preference");
    for (const e of out.list()) {
      assert.deepEqual(out.get(e.key).result.answers, { original: "About the same", feasible: "About the same", testing: "About the same" });
    }
  });

  test("refusals, parse failures and call failures are MISSING, never an answer; one failed order makes all three missing", async () => {
    const failFor = new Map([
      ["claude-sonnet-5", { text: "I can't help with comparing these.", stopReason: "refusal" }],
      ["gpt-5.6-sol", { text: "Left is better, I think." }],
      ["gemini-4-carbon", { ok: false, detail: "transport_error" }],
    ]);
    const client = new MockLabClient({ replyFor: (req) => { const s = strongSide(req.prompt); return reply(s, s, s); }, failFor });
    const out = makeTempStore("jp-");
    const doc = pairsDoc(2);
    const r = await runJudging({ doc, packetHash: HASH, outStore: out, client, timestamp: TS });
    assert.deepEqual([r.judged, r.missing], [2, 6]);
    const states = (m) => out.get(recordKey(HASH, m, "p001")).result.orders.map((o) => o.state);
    assert.deepEqual(states("claude-sonnet-5"), ["refused", "refused"]);
    assert.deepEqual(states("gpt-5.6-sol"), ["unparseable", "unparseable"]);
    assert.deepEqual(states("gemini-4-carbon"), ["error", "error"]);
    for (const m of ["claude-sonnet-5", "gpt-5.6-sol", "gemini-4-carbon"]) {
      const rec = out.get(recordKey(HASH, m, "p001"));
      assert.equal(rec.result.state, "missing");
      assert.equal(rec.result.answers, null);
    }
    assert.equal(out.get(recordKey(HASH, "grok-4.7", "p001")).result.state, "judged");

    // only the second (swapped) call fails: no agreement is possible, so no answer
    let n = 0;
    const flaky = await judgePair({
      client: new MockLabClient({ replyFor: () => (++n === 2 ? { text: "no" } : reply("Left", "Left", "Left")) }),
      model: "grok-4.7",
      pair: doc.pairs[0],
      briefText: "b",
      packetHash: HASH,
      timestamp: TS,
    });
    assert.equal(flaky.result.answers, null);
    assert.deepEqual(flaky.result.orders.map((o) => o.state), ["ok", "unparseable"]);
  });

  test("every call is metered as a cost row, refusals included, with no dollar figure", async () => {
    const failFor = new Map([["claude-sonnet-5", { text: "I can't do that.", stopReason: "refusal" }]]);
    const client = new MockLabClient({ replyFor: () => reply("Left", "Right", "Right"), failFor });
    const out = makeTempStore("jp-");
    await runJudging({ doc: pairsDoc(3), packetHash: HASH, outStore: out, client, timestamp: TS });
    let rows = 0;
    for (const e of out.list()) {
      const rec = out.get(e.key);
      assert.equal(rec.costRows.length, 2, "two calls, two rows");
      for (const row of rec.costRows) {
        assert.equal(row.model, rec.result.model);
        assert.equal(row.cellKey, rec.key);
        assert.ok(row.input_tokens > 0 && row.output_tokens > 0);
        assert.ok(!("cost_usd" in row));
      }
      rows += rec.costRows.length;
    }
    assert.equal(rows, client.calls.length);
  });

  test("--dry-run prices the plan and calls nothing, stores nothing", async () => {
    const client = new MockLabClient();
    const out = makeTempStore("jp-");
    const lines = [];
    const r = await runJudging({ doc: pairsDoc(6), packetHash: HASH, outStore: out, client, dryRun: true, timestamp: TS, log: (l) => lines.push(l) });
    assert.equal(client.calls.length, 0);
    assert.deepEqual(out.keys(), []);
    assert.equal(r.estimate.calls, 48);
    // 6 pairs x 2 orders = 12 calls per judge, each priced at that judge's measured mean output (#190).
    const measured = LAB_MODEL_IDS.reduce((a, m) => a + JUDGE_OUTPUT_TOKENS_BY_MODEL[m], 0);
    assert.equal(r.estimate.outputTokens, 12 * measured);
    for (const m of r.estimate.perModel) assert.equal(m.outputTokens, 12 * JUDGE_OUTPUT_TOKENS_BY_MODEL[m.model], m.model);
    assert.ok(r.estimate.totalUsd > 0);
    assert.ok(lines.some((l) => /ESTIMATE/.test(l) && /measured per-model output means/.test(l)));
    assert.ok(lines.some((l) => /nothing was called/.test(l)));
    assert.equal(lines.filter((l) => /~\$/.test(l)).length, 5, "a total line and one line per judge");
  });

  test("the measured output allowances cover every judge, and the cap clears the largest measured reply (#190)", () => {
    assert.deepEqual(Object.keys(JUDGE_OUTPUT_TOKENS_BY_MODEL).sort(), [...LAB_MODEL_IDS].sort());
    assert.deepEqual({ ...JUDGE_OUTPUT_TOKENS_BY_MODEL }, { "claude-sonnet-5": 48, "gpt-5.6-sol": 92, "gemini-4-carbon": 435, "grok-4.7": 1847 });
    assert.equal(JUDGE_MAX_TOKENS, 8000);
    assert.ok(JUDGE_MAX_TOKENS >= 2 * 3851, "at least twice the largest measured judge reply (Grok, 3851)");
  });

  test("every judge call is sent with maxTokens JUDGE_MAX_TOKENS", async () => {
    const client = new MockLabClient({ replyFor: () => reply("Left", "Left", "Left") });
    const out = makeTempStore("jp-");
    await runJudging({ doc: pairsDoc(1), packetHash: HASH, outStore: out, client, timestamp: TS });
    assert.ok(client.calls.length > 0);
    for (const c of client.calls) assert.equal(c.maxTokens, 8000);
  });

  test("a re-run skips judgments already stored (and so does not pay twice)", async () => {
    const out = makeTempStore("jp-");
    const first = new MockLabClient({ replyFor: () => reply("Left", "Left", "Left") });
    await runJudging({ doc: pairsDoc(2), packetHash: HASH, outStore: out, client: first, timestamp: TS });
    const second = new MockLabClient();
    const r = await runJudging({ doc: pairsDoc(3), packetHash: HASH, outStore: out, client: second, timestamp: TS });
    assert.equal(r.skipped, 8);
    assert.equal(second.calls.length, 4 * 1 * 2, "only the new pair is asked");
  });
});

describe("pairs.json only, never key.json (#209)", () => {
  function packetDir() {
    const dir = mkdtempSync(join(tmpdir(), "jp-dir-"));
    writeFileSync(join(dir, "pairs.json"), JSON.stringify(pairsDoc(3)));
    return dir;
  }

  test("loadPairs reads exactly one file, never key.json, and hashes pairs.json's bytes", () => {
    const dir = packetDir();
    try {
      writeFileSync(join(dir, "key.json"), JSON.stringify({ pairs: { p001: { arm: "X" } } }));
      const opened = [];
      const realRead = fs.readFileSync;
      const realOpen = fs.openSync;
      const spy = mock.method(fs, "readFileSync", (path, ...rest) => {
        opened.push(String(path));
        return realRead.call(fs, path, ...rest);
      });
      const openSpy = mock.method(fs, "openSync", (path, ...rest) => {
        opened.push(String(path));
        return realOpen.call(fs, path, ...rest);
      });
      try {
        const { doc, packetHash } = loadPairs(join(dir, "pairs.json"));
        assert.equal(doc.pairs.length, 3);
        assert.match(packetHash, /^[0-9a-f]{64}$/);
      } finally {
        spy.mock.restore();
        openSpy.mock.restore();
      }
      assert.deepEqual(opened, [join(dir, "pairs.json")]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("it refuses to be pointed at key.json, or at a file with provenance fields", () => {
    const dir = packetDir();
    try {
      writeFileSync(join(dir, "key.json"), "{}");
      assert.throws(() => loadPairs(join(dir, "key.json")), /refusing to read key.json/);
      const leaky = pairsDoc(1);
      leaky.pairs[0].arm = "X";
      writeFileSync(join(dir, "leaky.json"), JSON.stringify(leaky));
      assert.throws(() => loadPairs(join(dir, "leaky.json")), /unexpected: arm/);
      const keyShaped = { version: 1, seed: 1, pairs: { p001: {} } };
      writeFileSync(join(dir, "shaped.json"), JSON.stringify(keyShaped));
      assert.throws(() => loadPairs(join(dir, "shaped.json")), /exactly the fields/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("CLI --dry-run works with a key.json that cannot be opened at all (a directory), and creates no store", () => {
    const dir = packetDir();
    try {
      mkdirSync(join(dir, "key.json"));
      const out = join(dir, "never-created");
      const r = spawnSync(process.execPath, [SCRIPT, "--pairs", join(dir, "pairs.json"), "--out", out, "--dry-run"], { encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /judge-pairs: 3 pair\(s\)/);
      assert.match(r.stdout, /--dry-run: nothing was called/);
      assert.equal(existsSync(out), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a live run without all four keys refuses to start, calling nothing", () => {
    const dir = packetDir();
    try {
      const env = { ...process.env };
      for (const k of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "XAI_API_KEY"]) delete env[k];
      const r = spawnSync(process.execPath, [SCRIPT, "--pairs", join(dir, "pairs.json"), "--out", join(dir, "o")], { encoding: "utf8", env });
      assert.equal(r.status, 1);
      assert.match(r.stderr, /ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY, XAI_API_KEY unset/);
      assert.equal(existsSync(join(dir, "o")), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("parseArgs", () => {
    assert.deepEqual(parseArgs(["--pairs", "p.json"]), { pairs: "p.json", out: "results-study1d-judgments", dryRun: false });
    assert.equal(parseArgs(["--pairs", "p.json", "--dry-run", "--out", "x"]).dryRun, true);
    assert.throws(() => parseArgs([]), /--pairs/);
    assert.throws(() => parseArgs(["--pairs"]), /needs a value/);
  });
});
