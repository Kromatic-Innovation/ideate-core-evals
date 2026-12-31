// Hermetic checks on the workflow that produces the required `CI Required`
// check (issue #204). `develop` can require a GitHub merge queue only if that
// check also runs on `merge_group` events, and only if nothing in the workflow
// breaks there: PR-only context (head_ref, the pull_request payload, a diff
// against base_ref) is empty on a queue batch, and a concurrency group keyed on
// it would let batches cancel each other.
//
// CI runs a bare `node --test` with no `npm install`, so this reads the YAML as
// text rather than pulling in a parser. The checks are line-based on purpose
// and each one is exercised against a known-bad fixture below, so a check that
// stops matching anything fails here instead of passing silently.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const WORKFLOWS = join(dirname(fileURLToPath(import.meta.url)), "..", ".github", "workflows");
const REQUIRED_CHECK = "CI Required";

// Expressions that only carry a value on pull_request events.
const PR_ONLY = [
  "github.head_ref",
  "github.base_ref",
  "github.event.pull_request",
  "github.event.number",
];
const MERGE_GROUP_GUARD = /if:.*github\.event_name\s*!=\s*['"]merge_group['"]/;

function stripComment(line) {
  const i = line.indexOf("#");
  return i === -1 ? line : line.slice(0, i);
}

function indentOf(line) {
  return line.length - line.trimStart().length;
}

// Lines of the top-level `on:` block, comments removed.
function onBlock(text) {
  const lines = text.split("\n").map(stripComment);
  const start = lines.findIndex((l) => /^(on|"on"|'on'):\s*$/.test(l));
  if (start === -1) return [];
  const out = [];
  for (const l of lines.slice(start + 1)) {
    if (l.trim() === "") continue;
    if (indentOf(l) === 0) break;
    out.push(l);
  }
  return out;
}

export function hasMergeGroupTrigger(text) {
  const block = onBlock(text);
  const i = block.findIndex((l) => /^\s+merge_group:\s*$/.test(l));
  if (i === -1) return false;
  const base = indentOf(block[i]);
  for (const l of block.slice(i + 1)) {
    if (indentOf(l) <= base) break;
    if (/types:\s*\[\s*['"]?checks_requested['"]?\s*\]/.test(l)) return true;
  }
  return false;
}

export function triggerNames(text) {
  const block = onBlock(text);
  if (block.length === 0) return [];
  const base = indentOf(block[0]);
  return block.filter((l) => indentOf(l) === base).map((l) => l.trim().replace(/:.*$/, ""));
}

// PR-only expressions that are not inside a step guarded against merge_group.
// A step starts at a `- ` list item; its guard is an `if:` line in that item.
export function unguardedPrOnlyUses(text) {
  const lines = text.split("\n").map(stripComment);
  const problems = [];
  lines.forEach((line, idx) => {
    const hit = PR_ONLY.find((expr) => line.includes(expr));
    if (!hit) return;
    let stepStart = -1;
    for (let j = idx; j >= 0; j--) {
      if (/^\s*-\s/.test(lines[j]) && indentOf(lines[j]) < indentOf(line) + (j === idx ? 1 : 0)) {
        stepStart = j;
        break;
      }
    }
    let guarded = false;
    if (stepStart !== -1) {
      const stepIndent = indentOf(lines[stepStart]);
      for (let k = stepStart; k < lines.length; k++) {
        if (k > stepStart && lines[k].trim() !== "" && indentOf(lines[k]) <= stepIndent) break;
        if (MERGE_GROUP_GUARD.test(lines[k])) guarded = true;
      }
    }
    if (!guarded) problems.push({ line: idx + 1, expr: hit });
  });
  return problems;
}

// Concurrency groups keyed on PR-only context (unsafe on merge_group).
export function unsafeConcurrencyGroups(text) {
  const lines = text.split("\n").map(stripComment);
  const problems = [];
  lines.forEach((line, idx) => {
    const m = line.match(/^\s*group:\s*(.*)$/);
    if (!m) return;
    // Only a `group:` under a `concurrency:` key counts.
    let owner = null;
    for (let j = idx - 1; j >= 0; j--) {
      if (lines[j].trim() !== "" && indentOf(lines[j]) < indentOf(line)) {
        owner = lines[j].trim();
        break;
      }
    }
    if (owner !== "concurrency:") return;
    const keyed = [...PR_ONLY, "github.event.pull_request.number"].find((e) => m[1].includes(e));
    if (keyed) problems.push({ line: idx + 1, expr: keyed });
  });
  return problems;
}

// Jobs with no explicit GITHUB_TOKEN `permissions:`, neither their own nor a
// top-level block (which applies to every job). Such a job silently gets the
// repository's default token scope.
export function jobsWithoutPermissions(text) {
  const lines = text.split("\n").map(stripComment).filter((l) => l.trim() !== "");
  if (lines.some((l) => /^permissions:/.test(l))) return [];
  const start = lines.findIndex((l) => /^jobs:\s*$/.test(l));
  if (start === -1) return [];
  const missing = [];
  let base = null;
  let keyIndent = null;
  for (const l of lines.slice(start + 1)) {
    const indent = indentOf(l);
    if (indent === 0) break;
    base ??= indent;
    if (indent === base) {
      missing.push(l.trim().replace(/:.*$/, ""));
      keyIndent = null;
      continue;
    }
    keyIndent ??= indent;
    if (indent === keyIndent && /^\s+permissions:/.test(l)) missing.pop();
  }
  return missing;
}

function workflowsProducingRequiredCheck() {
  return readdirSync(WORKFLOWS)
    .filter((f) => /\.ya?ml$/.test(f))
    .filter((f) => {
      const text = readFileSync(join(WORKFLOWS, f), "utf8");
      return text.split("\n").some((l) => stripComment(l).trim() === `name: ${REQUIRED_CHECK}`);
    });
}

test("exactly one workflow produces the required check, and it is ci.yml (no path-filtered twin)", () => {
  assert.deepEqual(workflowsProducingRequiredCheck(), ["ci.yml"]);
});

for (const file of workflowsProducingRequiredCheck()) {
  const text = readFileSync(join(WORKFLOWS, file), "utf8");

  test(`${file} triggers on merge_group checks_requested`, () => {
    assert.equal(hasMergeGroupTrigger(text), true);
  });

  test(`${file} keeps its push and pull_request triggers`, () => {
    const names = triggerNames(text);
    assert.ok(names.includes("push"), `triggers: ${names.join(", ")}`);
    assert.ok(names.includes("pull_request"), `triggers: ${names.join(", ")}`);
    assert.ok(names.includes("merge_group"), `triggers: ${names.join(", ")}`);
  });

  test(`${file} reads no PR-only context outside a merge_group-guarded step`, () => {
    assert.deepEqual(unguardedPrOnlyUses(text), []);
  });

  test(`${file} has no concurrency group keyed on PR-only context`, () => {
    assert.deepEqual(unsafeConcurrencyGroups(text), []);
  });

  test(`${file} gives every job explicit GITHUB_TOKEN permissions`, () => {
    assert.deepEqual(jobsWithoutPermissions(text), []);
  });
}

// Known-bad fixtures: each check must fire on the shape it exists to catch.

const NO_QUEUE = `name: CI
on:
  push:
    branches: [develop]
  pull_request:
    branches: [develop]
jobs:
  ci:
    name: CI Required
`;

const QUEUE_WITHOUT_TYPES = `on:
  pull_request:
  merge_group:
jobs: {}
`;

const QUEUE_IN_COMMENT = `on:
  pull_request:
  # merge_group:
  #   types: [checks_requested]
jobs: {}
`;

const GOOD = `on:
  pull_request:
    branches: [develop]
  merge_group:
    types: [checks_requested]
jobs: {}
`;

test("hasMergeGroupTrigger: fires on a missing, untyped or commented-out trigger, passes a real one", () => {
  assert.equal(hasMergeGroupTrigger(NO_QUEUE), false);
  assert.equal(hasMergeGroupTrigger(QUEUE_WITHOUT_TYPES), false);
  assert.equal(hasMergeGroupTrigger(QUEUE_IN_COMMENT), false);
  assert.equal(hasMergeGroupTrigger(GOOD), true);
});

const PR_CONTEXT = `jobs:
  ci:
    steps:
      - name: Branch lint
        run: echo "\${{ github.head_ref }}"
      - name: Guarded body check
        if: github.event_name != 'merge_group'
        run: echo "\${{ github.event.pull_request.body }}"
      - name: Diff
        run: git diff origin/\${{ github.base_ref }}...HEAD
`;

test("unguardedPrOnlyUses: flags unguarded PR-only expressions, accepts a guarded step", () => {
  const found = unguardedPrOnlyUses(PR_CONTEXT);
  assert.deepEqual(
    found.map((p) => p.expr),
    ["github.head_ref", "github.base_ref"],
  );
});

const BAD_CONCURRENCY = `concurrency:
  group: ci-\${{ github.head_ref }}
  cancel-in-progress: true
jobs: {}
`;

const SAFE_CONCURRENCY = `concurrency:
  group: ci-\${{ github.ref }}
  cancel-in-progress: true
jobs: {}
`;

test("unsafeConcurrencyGroups: flags a head_ref-keyed group, accepts github.ref", () => {
  assert.deepEqual(
    unsafeConcurrencyGroups(BAD_CONCURRENCY).map((p) => p.expr),
    ["github.head_ref"],
  );
  assert.deepEqual(unsafeConcurrencyGroups(SAFE_CONCURRENCY), []);
});

const JOB_LEVEL_PERMISSIONS = `on:
  pull_request:
jobs:
  scoped:
    permissions:
      contents: read
    steps:
      - run: "true"
  unscoped:
    # permissions:
    steps:
      - uses: some/action@v1
        with:
          permissions: read
  last:
    steps:
      - run: "true"
`;

test("jobsWithoutPermissions: flags jobs with no block of their own, accepts a top-level block", () => {
  assert.deepEqual(jobsWithoutPermissions(JOB_LEVEL_PERMISSIONS), ["unscoped", "last"]);
  assert.deepEqual(
    jobsWithoutPermissions(`permissions:\n  contents: read\n${JOB_LEVEL_PERMISSIONS}`),
    [],
  );
});
