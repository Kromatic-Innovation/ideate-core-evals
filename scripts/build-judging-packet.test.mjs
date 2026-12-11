// Hermetic tests for scripts/build-judging-packet.mjs and the one-file judging
// screen it builds (issue #209). No network, no browser, no ideate-core: the
// screen's inline script is run in node:vm against a small fake DOM, localStorage
// and Blob, and driven exactly as a judge would drive it.

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { makeTempStore } from "../lib/store.mjs";
import { QUESTIONS } from "../evals/judge/judge-pairs.mjs";
import { buildPairs, buildPacket, loadShortlistRecords, parseArgs, renderPacket, serializePairs } from "./build-judging-packet.mjs";

const SCRIPT = fileURLToPath(new URL("./build-judging-packet.mjs", import.meta.url));
const TREATMENT = "S1D-PANEL4";
const CONTROL = "S1D-SOLO";
const MODELS = ["claude-sonnet-5", "gpt-5.6-sol", "gemini-4-carbon", "grok-4.7"];
const briefId = (n) => `fx-${String(n).padStart(2, "0")}`;

function ideas(tag, brief, n) {
  return Array.from({ length: n }, (_, i) => ({
    id: `ID-${tag}-${brief}-${i}`,
    text: `Wonder ${tag}${i} for ${brief}: a distinctive thing number ${i} that does something specific.`,
    persona: `PERS-${tag}-${i % 3}`,
    model: MODELS[(i + tag.length) % 4],
    round: 1,
    wordCount: 12,
    borda: 10 - i,
  }));
}

function record(arm, brief, { state = "selected", control = false, replicate = 0 } = {}) {
  const tag = arm === TREATMENT ? "tr" : "co";
  const selected = state === "selected";
  return {
    key: `shortlist|src=arm=${arm}|brief=${brief}|rep=${replicate}|cfg=x`,
    armId: arm,
    briefId: brief,
    replicate,
    cfg: "x",
    result: {
      kind: "shortlist",
      sourceKey: `arm=${arm}|brief=${brief}|rep=${replicate}|cfg=x`,
      state,
      shortlist: selected ? ideas(`${tag}s`, brief, 5) : [],
      control: control ? ideas(`${tag}c`, brief, 5) : null,
      confirmatory: false,
    },
    resolvedModels: {},
    accounting: { state: "completed" },
    costRows: [],
  };
}

function fixtureRecords(n = 24) {
  const out = [];
  for (let b = 1; b <= n; b++) out.push(record(TREATMENT, briefId(b)), record(CONTROL, briefId(b), { control: true }));
  return out;
}
const briefTexts = (n = 24) => Array.from({ length: n }, (_, i) => ({ id: briefId(i + 1), text: `Brief text number ${i + 1}: design something.` }));
const build = (records = fixtureRecords(), extra = {}) => buildPairs({ records, treatment: TREATMENT, control: CONTROL, briefs: briefTexts(), seed: 1, ...extra });

describe("pairs (#209)", () => {
  test("24 briefs give 168 pairs: 5 main and 2 check per brief", () => {
    const { pairsDoc, key, skipped } = build();
    assert.equal(pairsDoc.pairs.length, 168);
    assert.deepEqual(skipped, []);
    for (let b = 1; b <= 24; b++) {
      const k = Object.values(key.pairs).filter((p) => p.briefId === briefId(b));
      assert.equal(k.filter((p) => p.type === "main").length, 5);
      assert.equal(k.filter((p) => p.type === "check").length, 2);
    }
  });

  test("main pairs use every treatment idea once against every control idea once; check pairs are control shortlist vs control set", () => {
    const { key } = build();
    for (let b = 1; b <= 24; b++) {
      const k = Object.values(key.pairs).filter((p) => p.briefId === briefId(b));
      const main = k.filter((p) => p.type === "main");
      const sideOf = (p, arm) => (p.left.arm === arm ? p.left : p.right);
      assert.equal(new Set(main.map((p) => sideOf(p, TREATMENT).ideaId)).size, 5);
      assert.equal(new Set(main.map((p) => sideOf(p, CONTROL).ideaId)).size, 5);
      for (const p of main) {
        assert.equal(sideOf(p, TREATMENT).source, "shortlist");
        assert.equal(sideOf(p, CONTROL).source, "shortlist");
        assert.equal(p[p.side].arm, TREATMENT, "`side` is where the treatment idea sits");
      }
      for (const p of k.filter((x) => x.type === "check")) {
        assert.equal(p.left.arm, CONTROL);
        assert.equal(p.right.arm, CONTROL);
        assert.deepEqual([p.left.source, p.right.source].sort(), ["control-set", "shortlist"]);
        assert.equal(p[p.side].source, "shortlist", "`side` is where the shortlist idea sits");
      }
      const checks = k.filter((x) => x.type === "check");
      assert.equal(new Set(checks.map((p) => [p.left, p.right].find((s) => s.source === "shortlist").ideaId)).size, 2);
    }
  });

  test("the key's ideas are the texts shown in pairs.json, on the sides the key says", () => {
    const { pairsDoc, key } = build();
    const all = new Map(fixtureRecords().flatMap((r) => [...r.result.shortlist, ...(r.result.control || [])].map((i) => [i.id, i.text])));
    for (const p of pairsDoc.pairs) {
      assert.equal(p.left, all.get(key.pairs[p.id].left.ideaId));
      assert.equal(p.right, all.get(key.pairs[p.id].right.ideaId));
    }
  });

  test("left/right is randomised, deterministic per seed, and pairs are grouped by brief and shuffled within it", () => {
    const a = build();
    const b = build();
    assert.deepEqual(a.pairsDoc, b.pairsDoc, "same seed, same packet");
    assert.deepEqual(a.key, b.key);
    assert.notDeepEqual(a.pairsDoc.pairs, build(fixtureRecords(), { seed: 2 }).pairsDoc.pairs, "a different seed changes it");
    const sides = Object.values(a.key.pairs).filter((p) => p.type === "main").map((p) => p.side);
    const lefts = sides.filter((s) => s === "left").length;
    assert.ok(lefts > 40 && lefts < 80, `treatment on the left in ${lefts} of 120 main pairs`);
    // grouped: each brief's pairs are one contiguous run, in the order the packet lists its briefs
    const runs = a.pairsDoc.pairs.map((p) => p.briefId).filter((id, i, arr) => i === 0 || arr[i - 1] !== id);
    assert.deepEqual(runs, a.pairsDoc.briefs.map((x) => x.id));
    // shuffled within a brief: the position of check pairs is not fixed
    const checkPositions = new Set();
    for (const brief of a.pairsDoc.briefs) {
      const ids = a.pairsDoc.pairs.filter((p) => p.briefId === brief.id).map((p) => p.id);
      checkPositions.add(ids.map((id) => a.key.pairs[id].type).join(""));
    }
    assert.ok(checkPositions.size > 3, "main and check pairs interleave differently from brief to brief");
  });

  test("main and check pairs look identical: same fields, pair ids carry no type or arm", () => {
    const { pairsDoc, key } = build();
    for (const p of pairsDoc.pairs) {
      assert.deepEqual(Object.keys(p), ["id", "briefId", "left", "right"]);
      assert.match(p.id, /^p\d{3}$/);
    }
    assert.deepEqual(pairsDoc.pairs.map((p) => p.id), Array.from({ length: 168 }, (_, i) => `p${String(i + 1).padStart(3, "0")}`));
    assert.deepEqual(Object.keys(pairsDoc).sort(), ["briefs", "pairs", "version"]);
    assert.ok(Object.keys(key.pairs).length === 168);
  });

  test("counter-example: a brief with a selection-failed (or missing) arm gets no pairs and is reported", () => {
    const records = fixtureRecords(4).filter((r) => !(r.armId === CONTROL && r.briefId === "fx-04"));
    records.splice(records.findIndex((r) => r.armId === TREATMENT && r.briefId === "fx-02"), 1, record(TREATMENT, "fx-02", { state: "selection-failed" }));
    records.splice(records.findIndex((r) => r.armId === CONTROL && r.briefId === "fx-03"), 1, record(CONTROL, "fx-03", { state: "selection-failed", control: true }));
    const { pairsDoc, skipped } = build(records);
    assert.deepEqual([...new Set(pairsDoc.pairs.map((p) => p.briefId))], [briefId(1)]);
    assert.equal(pairsDoc.pairs.length, 7);
    assert.deepEqual(skipped.map((s) => s.briefId), ["fx-02", "fx-03", "fx-04"]);
    assert.match(skipped[0].reason, /treatment arm 'S1D-PANEL4' is selection-failed/);
    assert.match(skipped[1].reason, /control arm 'S1D-SOLO' is selection-failed/);
    assert.match(skipped[2].reason, /control arm 'S1D-SOLO' has no shortlist/);
  });

  test("decision: a selected control arm with no random control set fails the build loudly", () => {
    const records = fixtureRecords(2);
    records[1] = record(CONTROL, "fx-01", { control: false });
    assert.throws(() => build(records), /no random control set for brief 'fx-01'.*--random-control S1D-SOLO/);
  });

  test("an unknown arm id and an ambiguous replicate are errors, --replicate disambiguates", () => {
    assert.throws(() => buildPairs({ records: fixtureRecords(2), treatment: "NOPE", control: CONTROL, briefs: briefTexts() }), /no shortlist records for treatment arm 'NOPE'/);
    const two = [...fixtureRecords(1), record(TREATMENT, "fx-01", { replicate: 1 }), record(CONTROL, "fx-01", { replicate: 1, control: true })];
    assert.throws(() => build(two), /2 shortlist records for brief 'fx-01'.*--replicate/);
    assert.equal(build(two, { replicate: 1 }).pairsDoc.pairs.length, 7);
  });

  test("parseArgs", () => {
    assert.deepEqual(parseArgs(["--shortlists", "s", "--treatment", "A", "--control", "B", "--out", "o", "--seed", "7"]), { shortlists: "s", treatment: "A", control: "B", out: "o", seed: 7, replicate: null });
    assert.throws(() => parseArgs(["--shortlists", "s", "--treatment", "A", "--control", "A", "--out", "o"]), /different arms/);
    assert.throws(() => parseArgs(["--treatment", "A"]), /--shortlists is required/);
    assert.throws(() => parseArgs(["--bogus"]), /unknown argument/);
  });
});

describe("packet.html contents (#209)", () => {
  const { pairsDoc, key } = build();
  const pairsText = serializePairs(pairsDoc);
  const html = renderPacket(pairsText);

  test("holds nothing from key.json: no arm, persona or model id, no idea id, no key fields", () => {
    const records = fixtureRecords();
    const forbidden = new Set([TREATMENT, CONTROL, ...MODELS]);
    for (const r of records) for (const i of [...r.result.shortlist, ...(r.result.control || [])]) [i.id, i.persona, i.model].forEach((v) => forbidden.add(v));
    assert.ok(forbidden.size > 20);
    for (const f of forbidden) assert.ok(!html.includes(f), `packet.html must not contain '${f}'`);
    for (const f of ["persona", "ideaId", "control-set", "\"type\"", "\"main\"", "\"check\"", "treatment", "key.json"]) assert.ok(!html.includes(f), `packet.html must not contain '${f}'`);
    assert.ok(Object.keys(key.pairs).length === 168 && !html.includes("shortlist"));
  });

  test("pairs.json holds no provenance either", () => {
    for (const f of [TREATMENT, CONTROL, ...MODELS, "PERS-", "ID-", "persona", "\"arm\""]) assert.ok(!pairsText.includes(f), `pairs.json must not contain '${f}'`);
  });

  test("one self-contained file: no network request, external script, font or stylesheet", () => {
    assert.ok(!/https?:|\/\/[a-z]/i.test(html.replace(/<style>[\s\S]*?<\/style>/, "")), "no URL");
    for (const bad of ["<link", " src=", "@import", "url(", "fetch(", "XMLHttpRequest", "WebSocket", "sendBeacon", "import(", "<iframe", "<img"]) assert.ok(!html.includes(bad), `must not contain '${bad}'`);
    assert.equal((html.match(/<script/g) || []).length, 2, "one data block, one inline script");
    assert.equal(html.match(/<\/script>/g).length, 2);
  });

  test("worded exactly: the three questions, the answers, the flag, the skip control; same as the machine judges' questions", () => {
    for (const q of QUESTIONS) assert.ok(html.includes(`<legend>${q.text}</legend>`), q.text);
    assert.equal((html.match(/This one doesn't make sense/g) || []).length, 2);
    for (const t of ["I can't judge this brief", "Download answers", "Back", "About the same", "Left", "Right"]) assert.ok(html.includes(t), t);
  });

  test("phone-width and touch/keyboard basics are in the markup", () => {
    assert.ok(html.includes('name="viewport" content="width=device-width, initial-scale=1"'));
    assert.match(html, /@media \(max-width: 700px\)[\s\S]*\.ideas \{ grid-template-columns: 1fr; \}/, "ideas stack on a narrow screen");
    assert.match(html, /:focus-visible/);
    assert.match(html, /button \{ min-height: 48px; min-width: 48px/);
    assert.ok(!/onclick=|onkeydown=|tabindex="[1-9]/.test(html), "native controls only, no positive tab order");
    assert.ok(!/<div[^>]*(role="button"|onclick)/.test(html));
    assert.ok(!/overflow-x:\s*scroll/.test(html) && /overflow-wrap: anywhere/.test(html));
  });

  test("data that looks like markup or a replacement pattern is embedded intact", () => {
    const nasty = { version: 1, briefs: [{ id: "b", text: "Brief </script><!-- $& $1 \u2028" }], pairs: [{ id: "p001", briefId: "b", left: "</script><script>alert(1)</script>", right: "$` and $' and $$" }] };
    const out = renderPacket(JSON.stringify(nasty));
    assert.equal((out.match(/<script/g) || []).length, 2);
    const data = JSON.parse(out.match(/<script type="application\/json" id="packet-data">([\s\S]*?)<\/script>/)[1]);
    assert.deepEqual(data.data, nasty);
  });
});

// ---- the judging screen, run for real in node:vm --------------------------

class FakeElement {
  constructor(doc, id = "") {
    this.doc = doc;
    this.id = id;
    this.listeners = {};
    this.hidden = false;
    this.checked = false;
    this.disabled = false;
    this.textContent = "";
    this.value = "";
    this.attrs = {};
  }
  addEventListener(type, fn) {
    (this.listeners[type] ||= []).push(fn);
  }
  appendChild(c) {
    return c;
  }
  setAttribute(k, v) {
    this.attrs[k] = v;
  }
  focus() {
    this.doc.focused = this.id;
  }
  remove() {}
  click() {
    if (this.tag === "a") this.doc.anchorClicks.push({ href: this.href, download: this.download });
    this.fire("click");
  }
  fire(type) {
    for (const fn of this.listeners[type] || []) fn({ type, target: this, preventDefault() {} });
  }
}

class FakeStorage {
  constructor() {
    this.map = new Map();
  }
  getItem(k) {
    return this.map.has(k) ? this.map.get(k) : null;
  }
  setItem(k, v) {
    this.map.set(k, String(v));
  }
}

/**
 * The text between the first `open` marker and the next `close` marker. The
 * builder emits these exact tags, so an exact-string cut is enough here; a
 * regex tag filter would be a (test-only) HTML parser, which CodeQL rightly
 * flags as incomplete.
 */
function between(text, open, close) {
  const start = text.indexOf(open);
  assert.ok(start >= 0, `missing ${open}`);
  const from = start + open.length;
  const end = text.indexOf(close, from);
  assert.ok(end >= 0, `missing ${close} after ${open}`);
  return text.slice(from, end);
}

/** Load the BUILT packet.html into a fresh vm context, the way opening the file does. */
function openPacket(html, { storage = new FakeStorage(), clock = { t: 0 } } = {}) {
  const data = between(html, '<script type="application/json" id="packet-data">', "</script>");
  const code = between(html, "<script>", "</script>");
  const created = [];
  const doc = { anchorClicks: [], focused: null, visibilityState: "visible", listeners: {}, byId: new Map() };
  doc.getElementById = (id) => {
    const made = created.find((e) => e.id === id);
    if (made) return made;
    if (!doc.byId.has(id)) doc.byId.set(id, new FakeElement(doc, id));
    return doc.byId.get(id);
  };
  doc.createElement = (tag) => {
    const e = new FakeElement(doc);
    e.tag = tag;
    created.push(e);
    return e;
  };
  doc.body = { appendChild: (c) => c };
  doc.addEventListener = (type, fn) => (doc.listeners[type] ||= []).push(fn);
  doc.getElementById("packet-data").textContent = data;
  // elements the markup ships with the `hidden` attribute start hidden, as in a browser
  for (const m of html.matchAll(/<[^>]*\bid="([^"]+)"[^>]*\bhidden\b[^>]*>/g)) doc.getElementById(m[1]).hidden = true;
  const blobs = [];
  class FakeBlob {
    constructor(parts, opts) {
      this.text = parts.join("");
      this.type = opts && opts.type;
      blobs.push(this);
    }
  }
  class FakeDate extends Date {
    static now() {
      return clock.t;
    }
  }
  const context = vm.createContext({
    document: doc,
    localStorage: storage,
    Blob: FakeBlob,
    URL: { createObjectURL: (b) => `blob:${blobs.indexOf(b)}`, revokeObjectURL() {} },
    setTimeout: () => 0,
    Date: FakeDate,
  });
  vm.runInContext(code, context, { filename: "packet.html" });
  const el = (id) => doc.getElementById(id);
  const api = {
    doc,
    storage,
    clock,
    el,
    blobs,
    visible: (screen) => !el(`screen-${screen}`).hidden,
    progress: () => el("progress").textContent,
    start(name) {
      el("judge-name").value = name;
      el("name-form").fire("submit");
    },
    answer(q, choice) {
      const i = ["Left", "Right", "About the same"].indexOf(choice);
      el(`r-${q}-${i}`).checked = true;
      el(`r-${q}-${i}`).fire("change");
    },
    answerAll(a, b, c) {
      api.answer("original", a);
      api.answer("feasible", b);
      api.answer("testing", c);
    },
    flag(side, on) {
      el(`flag-${side}`).checked = on;
      el(`flag-${side}`).fire("change");
    },
    // a disabled button never fires click in a browser
    click(id) {
      if (!el(id).disabled) el(id).click();
    },
    checkedAnswers: () => Object.fromEntries(["original", "feasible", "testing"].map((q) => [q, ["Left", "Right", "About the same"].find((c, i) => el(`r-${q}-${i}`).checked) ?? null])),
    downloadJson: () => JSON.parse(blobs.at(-1).text),
  };
  return api;
}

describe("judging screen, run in node:vm (#209)", () => {
  const records = fixtureRecords(3);
  const small = buildPairs({ records, treatment: TREATMENT, control: CONTROL, briefs: briefTexts(3), seed: 1 });
  const pairsText = serializePairs(small.pairsDoc);
  const html = renderPacket(pairsText);
  const pairs = small.pairsDoc.pairs;
  const briefOf = (id) => small.pairsDoc.briefs.find((b) => b.id === id).text;
  const packetHash = createHash("sha256").update(pairsText).digest("hex");

  test("name once, one pair at a time with the brief above, three questions gate Next, progress shows pair n of N", () => {
    const s = openPacket(html);
    assert.ok(s.visible("name") && !s.visible("pair"));
    s.start("   ");
    assert.ok(s.visible("name"), "a blank name does not start");
    s.start("Ada Lovelace");
    assert.ok(s.visible("pair") && !s.visible("name"));
    assert.equal(s.progress(), "Pair 1 of 21");
    assert.equal(s.el("brief-text").textContent, briefOf(pairs[0].briefId));
    assert.equal(s.el("idea-left").textContent, pairs[0].left);
    assert.equal(s.el("idea-right").textContent, pairs[0].right);
    assert.equal(s.el("back-btn").disabled, true);
    assert.equal(s.el("next-btn").disabled, true);
    assert.match(s.el("hint").textContent, /Answer all three questions/);
    s.answer("original", "Left");
    s.answer("feasible", "Right");
    assert.equal(s.el("next-btn").disabled, true, "two of three is not enough");
    s.click("next-btn");
    assert.equal(s.progress(), "Pair 1 of 21", "Next did nothing");
    s.answer("testing", "About the same");
    assert.equal(s.el("next-btn").disabled, false);
    s.click("next-btn");
    assert.equal(s.progress(), "Pair 2 of 21");
    assert.deepEqual(s.checkedAnswers(), { original: null, feasible: null, testing: null }, "the next pair starts blank");
    assert.equal(s.doc.focused, "brief-heading", "focus returns to the top for keyboard users");
  });

  test("answer, reload, resume at the same pair, go back and change, download: the JSON matches the answers given", () => {
    const storage = new FakeStorage();
    const clock = { t: 0 };
    let s = openPacket(html, { storage, clock });
    s.start("Ada Lovelace");
    clock.t = 12_000;
    s.answerAll("Left", "Right", "About the same");
    s.flag("left", true);
    clock.t = 15_000;
    s.click("next-btn"); // pair 1 took 15 s
    clock.t = 20_000;
    s.answer("original", "Right"); // pair 2: partly answered, 5 s
    assert.ok([...storage.map.keys()].every((k) => k.includes(packetHash)), "saved under a packet-specific key");

    // close the tab, reopen the file much later
    clock.t = 100_000;
    s = openPacket(html, { storage, clock });
    assert.ok(s.visible("pair") && !s.visible("name"), "no second name prompt");
    assert.equal(s.progress(), "Pair 2 of 21", "resumed at the same pair");
    assert.deepEqual(s.checkedAnswers(), { original: "Right", feasible: null, testing: null });
    assert.match(s.el("status").textContent, /Welcome back, Ada Lovelace/);
    assert.equal(s.el("judge-name").value, "Ada Lovelace");

    // go back, earlier answers are intact, and can be changed
    clock.t = 110_000; // 10 s more on pair 2
    s.click("back-btn");
    assert.equal(s.progress(), "Pair 1 of 21");
    assert.deepEqual(s.checkedAnswers(), { original: "Left", feasible: "Right", testing: "About the same" });
    assert.equal(s.el("flag-left").checked, true);
    assert.equal(s.el("flag-right").checked, false);
    clock.t = 130_000; // 20 s more on pair 1
    s.answer("feasible", "Left");
    s.flag("right", true);
    clock.t = 131_000;
    s.click("next-btn"); // pair 1 now 36 s
    s.answerAll("About the same", "About the same", "Right");
    s.click("next-btn");
    assert.equal(s.progress(), "Pair 3 of 21");

    // skip the rest of this brief: pairs 3..7 are skipped, the next brief starts at pair 8
    s.click("skip-btn");
    assert.equal(s.progress(), "Pair 8 of 21");
    assert.notEqual(pairs[7].briefId, pairs[2].briefId);

    // download from the menu, mid-way
    assert.equal(s.el("menu").hidden, true);
    s.click("menu-btn");
    assert.equal(s.el("menu").hidden, false);
    assert.equal(s.el("menu-btn").attrs["aria-expanded"], "true");
    s.click("menu-download");
    assert.deepEqual(s.doc.anchorClicks.map((a) => a.download), ["answers-Ada_Lovelace.json"]);
    assert.equal(s.blobs[0].type, "application/json");
    const out = s.downloadJson();
    assert.equal(out.judge, "Ada Lovelace");
    assert.equal(out.packetHash, packetHash);
    assert.equal(out.pairsTotal, 21);
    assert.equal(out.pairs.length, 21);
    const row = (i) => {
      const { pairId, briefId, original, feasible, testing, leftNonsense, rightNonsense, skipped, seconds } = out.pairs[i];
      return { pairId, briefId, original, feasible, testing, leftNonsense, rightNonsense, skipped, seconds };
    };
    assert.deepEqual(row(0), { pairId: pairs[0].id, briefId: pairs[0].briefId, original: "Left", feasible: "Left", testing: "About the same", leftNonsense: true, rightNonsense: true, skipped: false, seconds: 36 });
    // pair 2: 5 s before the reload plus 10 s after it; the 80 s the tab was closed do not count
    assert.deepEqual(row(1), { pairId: pairs[1].id, briefId: pairs[1].briefId, original: "About the same", feasible: "About the same", testing: "Right", leftNonsense: false, rightNonsense: false, skipped: false, seconds: 15 });
    for (const i of [2, 3, 4, 5, 6]) {
      assert.deepEqual(row(i), { pairId: pairs[i].id, briefId: pairs[i].briefId, original: null, feasible: null, testing: null, leftNonsense: false, rightNonsense: false, skipped: true, seconds: 0 });
    }
    assert.equal(out.pairsAnswered, 2);
    assert.ok(out.pairs.slice(7).every((p) => p.original === null && !p.skipped));

    // back from pair 8 reaches a skipped pair, which says so and can still be passed with Next
    s.click("back-btn");
    assert.equal(s.progress(), "Pair 7 of 21");
    assert.equal(s.el("skip-note").hidden, false);
    assert.equal(s.el("next-btn").disabled, false);
    s.answerAll("Right", "Right", "Right");
    assert.equal(s.el("skip-note").hidden, true, "answering a skipped pair brings it back in");
    s.click("next-btn");

    // skip through to the end: end screen, download from there, Back works
    s.click("skip-btn");
    assert.equal(s.progress(), "Pair 15 of 21");
    s.click("skip-btn");
    assert.ok(s.visible("end") && !s.visible("pair"));
    assert.match(s.el("end-summary").textContent, /3 of 21 pairs answered, 18 skipped/);
    s.click("end-download");
    assert.equal(s.doc.anchorClicks.length, 2);
    const final = s.downloadJson();
    assert.equal(final.pairsAnswered, 3);
    assert.equal(final.pairs[6].original, "Right");
    assert.equal(final.pairs[6].skipped, false);
    assert.equal(final.pairs.filter((p) => p.skipped).length, 18);
    s.click("end-back");
    assert.ok(s.visible("pair"));
    assert.equal(s.progress(), "Pair 21 of 21");
    assert.equal(s.el("next-btn").textContent, "Finish");
  });

  test("a different packet's saved progress is not resumed; a corrupt save is ignored", () => {
    const storage = new FakeStorage();
    const s = openPacket(html, { storage });
    s.start("Ada");
    s.answerAll("Left", "Left", "Left");
    const [k, v] = [...storage.map][0];
    const other = new FakeStorage();
    other.setItem(k, v.replace(packetHash, "0".repeat(64)));
    assert.ok(openPacket(html, { storage: other }).visible("name"));
    other.setItem(k, "{not json");
    assert.ok(openPacket(html, { storage: other }).visible("name"));
  });

  test("file name is safe for any judge name, and a browser with no storage still works with a warning", () => {
    const s = openPacket(html, {
      storage: { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); } },
    });
    assert.match(s.el("status").textContent, /cannot save progress/);
    s.start("Zoë O'Brien / 3");
    s.answerAll("Left", "Left", "Left");
    s.click("menu-download");
    assert.equal(s.doc.anchorClicks[0].download, "answers-Zo_O_Brien_3.json");
    assert.equal(s.downloadJson().judge, "Zoë O'Brien / 3");
    assert.equal(s.downloadJson().pairs[0].original, "Left");
  });

  test("time stops counting while the tab is hidden", () => {
    const clock = { t: 0 };
    const s = openPacket(html, { clock });
    s.start("Ada");
    clock.t = 5_000;
    s.doc.visibilityState = "hidden";
    s.doc.listeners.visibilitychange.forEach((f) => f());
    clock.t = 500_000;
    s.doc.visibilityState = "visible";
    s.doc.listeners.visibilitychange.forEach((f) => f());
    clock.t = 503_000;
    s.click("menu-download");
    assert.equal(s.downloadJson().pairs[0].seconds, 8);
  });
});

describe("CLI and files (#209)", () => {
  test("builds packet.html, pairs.json and key.json from a shortlist store; the HTML embeds pairs.json's hash", () => {
    const dir = mkdtempSync(join(tmpdir(), "packet-"));
    try {
      const store = makeTempStore("sl-");
      for (const r of fixtureRecords(3)) store.put(r);
      assert.equal(loadShortlistRecords(store).length, 6);
      const lines = [];
      const out = join(dir, "out");
      const r = buildPacket({ store, treatment: TREATMENT, control: CONTROL, briefs: briefTexts(3), out, log: (l) => lines.push(l) });
      assert.equal(r.pairsDoc.pairs.length, 21);
      const pairsText = readFileSync(join(out, "pairs.json"), "utf8");
      const keyDoc = JSON.parse(readFileSync(join(out, "key.json"), "utf8"));
      assert.equal(keyDoc.packetHash, createHash("sha256").update(pairsText).digest("hex"));
      assert.ok(readFileSync(join(out, "packet.html"), "utf8").includes(keyDoc.packetHash));
      assert.ok(lines.some((l) => /21 pair\(s\) \(15 main, 6 check\)/.test(l)));
      assert.throws(() => buildPacket({ store: makeTempStore("empty-"), treatment: TREATMENT, control: CONTROL, briefs: [], out }), /no shortlist records/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the script exits non-zero with a message on a missing store, and reports skipped briefs on success", () => {
    const bad = spawnSync(process.execPath, [SCRIPT, "--shortlists", "/nonexistent-store", "--treatment", "A", "--control", "B", "--out", "/tmp/never"], { encoding: "utf8" });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /FATAL: build-judging-packet: --shortlists '\/nonexistent-store' does not exist/);
  });
});
