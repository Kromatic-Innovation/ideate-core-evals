#!/usr/bin/env node
// build-judging-packet.mjs -- Study 1d's blind pairwise judging packet (issue #209).
//
//   node scripts/build-judging-packet.mjs --shortlists results-study1d-shortlists \
//        --treatment <arm> --control <arm> --out <dir> [--seed 1] [--replicate 0]
//
// Turns the shortlist store (evals/judge/select-shortlist.mjs) into head-to-head
// pairs. For each brief with a `selected` shortlist in BOTH arms:
//   * 5 MAIN pairs  -- each treatment shortlist idea against one control-arm
//                      shortlist idea, matched at random (fixed seed);
//   * 2 CHECK pairs -- a control-arm shortlist idea against an idea from the
//                      control arm's random control set (the five ideas drawn at
//                      random outside the shortlist, `--random-control` in
//                      select-shortlist). The judge should prefer the shortlist
//                      idea; a judge who does not is not reading.
// 24 briefs give 24 x 7 = 168 pairs.
//
// A brief where either arm is `selection-failed`, or has no record, gets NO
// pairs and is reported (stdout and key.json). If a brief's control arm is
// `selected` but carries no random control set, the build FAILS: the check
// pairs cannot be built and silently dropping them would change the design.
// More than one replicate per arm and brief is also a hard error unless
// --replicate picks one.
//
// Outputs in --out:
//   pairs.json   pair id, brief id, the two idea texts as shown, plus the brief
//                texts. Nothing that says which arm, persona or model an idea
//                came from. This is the only file a judge (human or machine)
//                is given. Pair ids are sequential in presentation order, so
//                they do not encode pair type or arm.
//   key.json     pair id -> arm, persona, generating model, pair type, side.
//                PRIVATE: for the analysis only.
//   packet.html  the one-file judging screen (scripts/packet-template.html)
//                with pairs.json embedded. It holds nothing from key.json.
//
// Left/right is drawn per pair and pairs are shuffled within a brief, both
// from the seed, so main and check pairs look the same in every output.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ResultsStore } from "../lib/store.mjs";
import { mulberry32, orderCandidates, seedFromParts } from "../evals/judge/order.mjs";

const TEMPLATE = fileURLToPath(new URL("./packet-template.html", import.meta.url));
export const MAIN_PAIRS_PER_BRIEF = 5;
export const CHECK_PAIRS_PER_BRIEF = 2;

export function parseArgs(argv) {
  const args = { shortlists: null, treatment: null, control: null, out: null, seed: 1, replicate: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const need = () => {
      if (i + 1 >= argv.length) throw new Error(`build-judging-packet: ${a} needs a value`);
      return argv[++i];
    };
    if (a === "--shortlists") args.shortlists = need();
    else if (a === "--treatment") args.treatment = need();
    else if (a === "--control") args.control = need();
    else if (a === "--out") args.out = need();
    else if (a === "--seed" || a === "--replicate") {
      const v = Number(need());
      if (!Number.isInteger(v)) throw new Error(`build-judging-packet: ${a} must be an integer`);
      if (a === "--seed") args.seed = v;
      else args.replicate = v;
    } else throw new Error(`build-judging-packet: unknown argument '${a}'`);
  }
  for (const k of ["shortlists", "treatment", "control", "out"]) {
    if (!args[k]) throw new Error(`build-judging-packet: --${k} is required`);
  }
  if (args.treatment === args.control) throw new Error("build-judging-packet: --treatment and --control must be different arms");
  return args;
}

/** Shortlist records in a store, as full bodies plus their index fields. */
export function loadShortlistRecords(store) {
  return store
    .list()
    .filter((e) => e.key.startsWith("shortlist|src="))
    .map((e) => ({ ...store.get(e.key), armId: e.armId, briefId: e.briefId, replicate: e.replicate }))
    .filter((r) => r.result && r.result.kind === "shortlist");
}

function pickRecords(records, armId, replicate) {
  const byBrief = new Map();
  for (const r of records.filter((x) => x.armId === armId)) {
    if (replicate !== null && r.replicate !== replicate) continue;
    if (!byBrief.has(r.briefId)) byBrief.set(r.briefId, []);
    byBrief.get(r.briefId).push(r);
  }
  for (const [briefId, list] of byBrief) {
    if (list.length > 1) {
      throw new Error(`build-judging-packet: arm '${armId}' has ${list.length} shortlist records for brief '${briefId}' (replicates ${list.map((r) => r.replicate).join(", ")}); pass --replicate <n> to choose one`);
    }
  }
  return new Map([...byBrief].map(([b, list]) => [b, list[0]]));
}

const idea = (i, source) => ({ id: i.id, text: i.text, persona: i.persona ?? null, model: i.model ?? null, source });

/**
 * Build the pairs. Pure: records in, documents out.
 *
 * @param {object} o
 *   @param {object[]} o.records     shortlist records (see loadShortlistRecords)
 *   @param {string} o.treatment     treatment arm id
 *   @param {string} o.control       control arm id (the arm that holds the random control set)
 *   @param {Map<string,string>|Array<{id:string,text:string}>} o.briefs  brief texts
 *   @param {number} [o.seed]
 *   @param {number|null} [o.replicate]
 * @returns {{pairsDoc: object, key: object, skipped: Array<{briefId: string, reason: string}>}}
 */
export function buildPairs({ records, treatment, control, briefs, seed = 1, replicate = null }) {
  if (treatment === control) throw new Error("buildPairs: treatment and control must be different arms");
  const briefText = briefs instanceof Map ? briefs : new Map(briefs.map((b) => [b.id, b.text]));
  const t = pickRecords(records, treatment, replicate);
  const c = pickRecords(records, control, replicate);
  if (t.size === 0) throw new Error(`build-judging-packet: no shortlist records for treatment arm '${treatment}' (is the arm id spelled as in the store?)`);
  if (c.size === 0) throw new Error(`build-judging-packet: no shortlist records for control arm '${control}' (is the arm id spelled as in the store?)`);

  const skipped = [];
  const usable = [];
  for (const briefId of [...new Set([...t.keys(), ...c.keys()])].sort()) {
    const tr = t.get(briefId);
    const cr = c.get(briefId);
    const why = [];
    if (!tr) why.push(`treatment arm '${treatment}' has no shortlist`);
    else if (tr.result.state !== "selected") why.push(`treatment arm '${treatment}' is ${tr.result.state}`);
    if (!cr) why.push(`control arm '${control}' has no shortlist`);
    else if (cr.result.state !== "selected") why.push(`control arm '${control}' is ${cr.result.state}`);
    if (why.length) skipped.push({ briefId, reason: why.join("; ") });
    else usable.push({ briefId, tr, cr });
  }

  const order = orderCandidates(usable, seedFromParts(seed, "brief-order"));
  const pairs = [];
  const keyPairs = {};
  for (const { briefId, tr, cr } of order) {
    if (!briefText.has(briefId)) throw new Error(`build-judging-packet: no brief text for '${briefId}'`);
    const ts = tr.result.shortlist;
    const cs = cr.result.shortlist;
    const ctl = cr.result.control;
    if (ts.length !== MAIN_PAIRS_PER_BRIEF || cs.length !== MAIN_PAIRS_PER_BRIEF) {
      throw new Error(`build-judging-packet: brief '${briefId}' needs ${MAIN_PAIRS_PER_BRIEF} shortlist ideas in each arm, found ${ts.length} and ${cs.length}`);
    }
    if (!Array.isArray(ctl) || ctl.length < CHECK_PAIRS_PER_BRIEF) {
      throw new Error(`build-judging-packet: control arm '${control}' has no random control set for brief '${briefId}' (needs >= ${CHECK_PAIRS_PER_BRIEF} ideas; run select-shortlist with --random-control ${control}); the check pairs cannot be built`);
    }
    const s = (...parts) => seedFromParts(seed, briefId, ...parts);
    const matched = orderCandidates(cs, s("match"));
    const checkShort = orderCandidates(cs, s("check-shortlist")).slice(0, CHECK_PAIRS_PER_BRIEF);
    const checkSet = orderCandidates(ctl, s("check-set")).slice(0, CHECK_PAIRS_PER_BRIEF);
    const rng = mulberry32(s("side"));
    const drafts = [];
    ts.forEach((a, i) => drafts.push({ type: "main", a: idea(a, "shortlist"), aArm: treatment, b: idea(matched[i], "shortlist"), bArm: control }));
    checkShort.forEach((a, i) => drafts.push({ type: "check", a: idea(a, "shortlist"), aArm: control, b: idea(checkSet[i], "control-set"), bArm: control }));
    // `a` is the treatment idea (main) or the shortlist idea (check); `side` says where it sits.
    const sided = drafts.map((d) => {
      const aLeft = rng() < 0.5;
      return { ...d, side: aLeft ? "left" : "right", left: aLeft ? [d.a, d.aArm] : [d.b, d.bArm], right: aLeft ? [d.b, d.bArm] : [d.a, d.aArm] };
    });
    for (const d of orderCandidates(sided, s("within-brief"))) {
      const id = `p${String(pairs.length + 1).padStart(3, "0")}`;
      pairs.push({ id, briefId, left: d.left[0].text, right: d.right[0].text });
      const who = ([i, arm]) => ({ arm, persona: i.persona, model: i.model, ideaId: i.id, source: i.source });
      keyPairs[id] = { briefId, type: d.type, side: d.side, left: who(d.left), right: who(d.right) };
    }
  }
  const pairsDoc = {
    version: 1,
    briefs: order.map((u) => ({ id: u.briefId, text: briefText.get(u.briefId) })),
    pairs,
  };
  const key = { version: 1, seed, treatmentArm: treatment, controlArm: control, replicate, pairs: keyPairs, skippedBriefs: skipped };
  return { pairsDoc, key, skipped };
}

/** pairs.json exactly as written; the packet hash is the sha256 of these bytes. */
export function serializePairs(pairsDoc) {
  return JSON.stringify(pairsDoc, null, 2) + "\n";
}
export function hashPairs(pairsText) {
  return createHash("sha256").update(pairsText).digest("hex");
}

/** Make a JSON string safe inside an inline <script>: no closing tag, comment opener or line separator can appear. */
function scriptSafe(json) {
  return json.replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

export function renderPacket(pairsText, template = readFileSync(TEMPLATE, "utf8")) {
  const embedded = scriptSafe(JSON.stringify({ packetHash: hashPairs(pairsText), data: JSON.parse(pairsText) }));
  if (!template.includes("__PACKET_JSON__")) throw new Error("build-judging-packet: template has no __PACKET_JSON__ slot");
  // A function replacement: the data may contain "$&"-style sequences that a string replacement would expand.
  return template.replace("__PACKET_JSON__", () => embedded);
}

export function buildPacket({ store, treatment, control, briefs, out, seed = 1, replicate = null, log = () => {} }) {
  const { pairsDoc, key, skipped } = buildPairs({ records: loadShortlistRecords(store), treatment, control, briefs, seed, replicate });
  if (pairsDoc.pairs.length === 0) throw new Error("build-judging-packet: no brief has a selected shortlist in both arms, so there are no pairs to build");
  const pairsText = serializePairs(pairsDoc);
  key.packetHash = hashPairs(pairsText);
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "pairs.json"), pairsText);
  writeFileSync(join(out, "key.json"), JSON.stringify(key, null, 2) + "\n");
  writeFileSync(join(out, "packet.html"), renderPacket(pairsText));
  const types = Object.values(key.pairs).reduce((m, p) => ({ ...m, [p.type]: (m[p.type] || 0) + 1 }), {});
  log(`build-judging-packet: ${pairsDoc.briefs.length} brief(s), ${pairsDoc.pairs.length} pair(s) (${types.main || 0} main, ${types.check || 0} check), packet hash ${key.packetHash.slice(0, 12)}`);
  for (const s of skipped) log(`  SKIPPED brief ${s.briefId}: ${s.reason}`);
  log(`  wrote ${join(out, "packet.html")}, pairs.json, key.json (keep key.json away from judges)`);
  return { pairsDoc, key, skipped };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!existsSync(args.shortlists)) throw new Error(`build-judging-packet: --shortlists '${args.shortlists}' does not exist`);
  const { BRIEFS } = await import("../evals/corpus/briefs.mjs");
  buildPacket({ store: new ResultsStore(args.shortlists), treatment: args.treatment, control: args.control, briefs: BRIEFS, out: args.out, seed: args.seed, replicate: args.replicate, log: console.log });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`FATAL: ${err && err.message}`);
    process.exit(1);
  });
}
