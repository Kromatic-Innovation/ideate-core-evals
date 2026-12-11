// routing-provider.test.mjs — hermetic tests for RoutingProvider (issue #190):
// one cell whose agents come from several labs. No network, no real
// ideate-core: every lab's fetch and the engine are faked, so this loads under
// CI's `node --test` with an empty node_modules.

import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { RoutingProvider, AnthropicBatchProvider, OpenAIBatchProvider, GeminiProvider, XAIProvider } from "./provider.mjs";
import { providerOf, priceRowByProvider } from "../../lib/price.mjs";
import { costRow } from "../../lib/accounting.mjs";

const CORPUS = [{ id: "brief-1", text: "Design a better bus stop." }];
const ARMS_CONFIG = { panel: { size: 5, ideasPerAgent: 6, maxRounds: 2 }, arms: {} };
const CELL = { key: "arm=M|brief=brief-1|rep=0|cfg=abc", armId: "M", briefId: "brief-1", replicate: 0, cfg: "abc" };
const silent = () => {};
const LABS = [
  ["claude-sonnet-5", "high"],
  ["gpt-5.6-sol", "high"],
  ["gemini-4-carbon", undefined],
  ["grok-4.7", undefined],
];

/** The ideate-core panel shape: 4 agents, 2 rounds. */
function panelArm() {
  return {
    label: "mixed panel",
    mode: "panel",
    personaDisabled: false,
    panel: { size: 4, ideasPerAgent: 2, maxRounds: 2 },
    slots: LABS.map(([model, effort], i) => ({ persona: `proposer_${i + 1}`, model, ...(effort ? { effort } : {}) })),
  };
}
/** The pooled multi-model solo shape (S1C-SOLO6X10's form): persona-disabled, 1 round. */
function poolArm() {
  return {
    label: "mixed pool",
    mode: "panel",
    personaDisabled: true,
    uniformPersona: { persona: "solo_b", stance: "No particular perspective.", strategy: "cot" },
    panel: { size: 4, ideasPerAgent: 3, maxRounds: 1 },
    slots: LABS.map(([model, effort], i) => ({ persona: `pool_${i + 1}`, model, ...(effort ? { effort } : {}) })),
  };
}

const ENDPOINTS = {
  "https://api.anthropic.com/v1/messages": "anthropic",
  "https://api.openai.com/v1/chat/completions": "openai",
  "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions": "gemini",
  "https://api.x.ai/v1/chat/completions": "xai",
};

function jsonResponse(status, obj) {
  return { ok: status >= 200 && status < 300, status, json: async () => obj, text: async () => JSON.stringify(obj) };
}

/** A shared fake network answering each lab in its own wire format. */
function labNetwork({ failLab } = {}) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    const lab = ENDPOINTS[String(url)];
    const body = JSON.parse(opts.body);
    calls.push({ lab, url: String(url), body, headers: opts.headers });
    if (!lab) throw new Error(`unexpected URL ${url}`);
    if (lab === failLab) return jsonResponse(503, { error: { message: "down" } });
    const ideas = JSON.stringify([{ text: `${lab} idea A` }, { text: `${lab} idea B` }, { text: `${lab} idea C` }]);
    if (lab === "anthropic") {
      return jsonResponse(200, { content: [{ type: "text", text: ideas }], stop_reason: "end_turn", usage: { input_tokens: 100, output_tokens: 50 } });
    }
    // gemini/xai: reasoning reported outside completion_tokens (total - prompt = 70)
    const usage = lab === "openai" ? { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 } : { prompt_tokens: 100, completion_tokens: 50, total_tokens: 170 };
    return jsonResponse(200, { choices: [{ message: { content: ideas }, finish_reason: "stop" }], usage });
  };
  return { calls, fetchImpl };
}

/** Fake ideate-core: runs `maxRounds` rounds, every agent each round. */
async function fakeIdeateImpl(input, deps) {
  const { complete, agents, maxRounds } = deps;
  const candidates = [];
  let agentsFailed = 0;
  const failedAgents = new Set();
  for (let round = 1; round <= maxRounds; round++) {
    const results = await Promise.all(
      agents.map((agent) =>
        complete({
          model: agent.model,
          prompt: deps.buildRound1Prompt({ context: input.context, persona: agent.persona, ideasPerAgent: agent.ideasPerAgent }),
          temperature: 0.7,
          maxTokens: 2048,
          persona: agent.persona,
          effort: agent.effort,
        }),
      ),
    );
    results.forEach((res, i) => {
      if (!res || res.ok !== true) { failedAgents.add(i); return; }
      for (const c of JSON.parse(res.text)) candidates.push({ text: `${c.text} r${round}`, model: agents[i].model, persona: agents[i].persona });
    });
  }
  agentsFailed = failedAgents.size;
  return { candidates, agents, meta: { agentsAttempted: agents.length, agentsFailed, agentsRealized: agents.length - agentsFailed } };
}

function labs(fetchImpl, keys = {}) {
  const common = { corpus: CORPUS, armsConfig: ARMS_CONFIG, fetchImpl, sleep: async () => {}, logger: silent, ideateImpl: fakeIdeateImpl };
  return {
    anthropic: new AnthropicBatchProvider({ ...common, apiKey: keys.anthropic ?? "ka" }),
    openai: new OpenAIBatchProvider({ ...common, apiKey: keys.openai ?? "ko" }),
    gemini: new GeminiProvider({ ...common, apiKey: keys.gemini ?? "kg" }),
    xai: new XAIProvider({ ...common, apiKey: keys.xai ?? "kx" }),
  };
}
function router(providers, overrides = {}) {
  return new RoutingProvider({ providers, providerOf, corpus: CORPUS, armsConfig: ARMS_CONFIG, ideateImpl: fakeIdeateImpl, logger: silent, ...overrides });
}

describe("RoutingProvider (#190)", () => {
  test("a mixed-lab panel routes every agent to its own lab's endpoint with its own key, every round", async () => {
    const net = labNetwork();
    const resp = await router(labs(net.fetchImpl)).generate(CELL, panelArm(), { mode: "single" });
    assert.equal(resp.terminalState, "completed", resp.detail);
    assert.equal(net.calls.length, 8, "4 agents x 2 rounds");
    for (const lab of ["anthropic", "openai", "gemini", "xai"]) {
      const mine = net.calls.filter((c) => c.lab === lab);
      assert.equal(mine.length, 2, `${lab}: one call per round`);
    }
    const byLab = Object.fromEntries(net.calls.map((c) => [c.lab, c]));
    assert.equal(byLab.anthropic.body.model, "claude-sonnet-5");
    assert.equal(byLab.anthropic.headers["x-api-key"], "ka");
    assert.equal(byLab.openai.body.model, "gpt-5.6-sol");
    assert.equal(byLab.openai.headers.authorization, "Bearer ko");
    assert.equal(byLab.openai.body.reasoning_effort, "high");
    assert.equal(byLab.gemini.body.model, "gemini-4-carbon");
    assert.equal(byLab.gemini.headers.authorization, "Bearer kg");
    assert.equal("reasoning_effort" in byLab.gemini.body, false, "an unset effort sends no effort field");
    assert.equal(byLab.xai.body.model, "grok-4.7");
    assert.equal(byLab.xai.headers.authorization, "Bearer kx");
    for (const c of net.calls) assert.equal("temperature" in c.body, false, "force-strip holds on every lab (§3.3)");
    assert.equal(resp.result.candidates.length, 24, "3 ideas x 4 agents x 2 rounds");
    assert.deepEqual([...new Set(resp.result.candidates.map((c) => c.model))].sort(), LABS.map(([m]) => m).sort());
  });

  test("each lab's reply is metered with that lab's own accounting rule, into one tokens_by_model map", async () => {
    const net = labNetwork();
    const resp = await router(labs(net.fetchImpl)).generate(CELL, poolArm(), { mode: "single" });
    assert.equal(resp.terminalState, "completed", resp.detail);
    assert.deepEqual(resp.tokens.tokens_by_model, {
      "claude-sonnet-5": { input_tokens: 100, output_tokens: 50 },
      "gpt-5.6-sol": { input_tokens: 100, output_tokens: 50 },
      // reasoning outside completion_tokens is billed (total - prompt)
      "gemini-4-carbon": { input_tokens: 100, output_tokens: 70 },
      "grok-4.7": { input_tokens: 100, output_tokens: 70 },
    });
  });

  test("the pooled multi-model solo shape: one blind round, four labs, pooled", async () => {
    const net = labNetwork();
    const resp = await router(labs(net.fetchImpl)).generate(CELL, poolArm(), { mode: "single" });
    assert.equal(net.calls.length, 4, "1 round x 4 agents");
    assert.equal(resp.result.candidates.length, 12);
    // personaDisabled: every agent carries the one uniform persona's stance
    for (const c of net.calls) assert.match(c.body.messages[0].content, /persona: solo_b/);
  });

  test("a mixed cell's cost row charges each model to its own provider bucket", async () => {
    const net = labNetwork();
    const resp = await router(labs(net.fetchImpl)).generate(CELL, poolArm(), { mode: "single" });
    const row = costRow({ cellKey: CELL.key, timestamp: "2026-12-15T00:00:00Z", billing_mode: "api", pricing_regime: "single", tokens_by_model: resp.tokens.tokens_by_model });
    const { byProvider } = priceRowByProvider(row);
    assert.deepEqual(Object.keys(byProvider).sort(), ["anthropic", "gemini", "openai", "xai"]);
    for (const v of Object.values(byProvider)) assert.ok(v > 0);
  });

  test("a mixed cell refuses batch mode before any call -- a sync call must never be priced at a batch discount", async () => {
    const net = labNetwork();
    const resp = await router(labs(net.fetchImpl)).generate(CELL, panelArm(), { mode: "batch" });
    assert.equal(resp.terminalState, "failed");
    assert.equal(resp.failureKind, "harness_error");
    assert.match(resp.detail, /--no-batch/);
    assert.equal(net.calls.length, 0);
  });

  test("a lab with no key fails the whole mixed cell before any call, naming that lab's variable", async () => {
    const net = labNetwork();
    const resp = await router(labs(net.fetchImpl, { xai: "" })).generate(CELL, panelArm(), { mode: "single" });
    assert.equal(resp.terminalState, "failed");
    assert.equal(resp.failureKind, "harness_error");
    assert.match(resp.detail, /XAI_API_KEY/);
    assert.equal(net.calls.length, 0, "never a partial pool from the labs that had keys");
  });

  test("a lab that is down fails its agent; the pool is classified, never silently short", async () => {
    const net = labNetwork({ failLab: "gemini" });
    const resp = await router(labs(net.fetchImpl)).generate(CELL, panelArm(), { mode: "single" });
    assert.equal(resp.terminalState, "failed", "an agent lost to a 5xx is an undersized pool (#102), not a smaller measurement");
    assert.ok(resp.tokens.tokens_by_model["claude-sonnet-5"], "the calls that did complete are still metered");
  });

  test("an unwired lab or an unknown model id is a harness_error, never a guess", async () => {
    const net = labNetwork();
    const { xai, ...noXai } = labs(net.fetchImpl);
    const r1 = await router(noXai).generate(CELL, panelArm(), { mode: "single" });
    assert.equal(r1.failureKind, "harness_error");
    assert.match(r1.detail, /no provider wired for 'xai'/);
    const arm = { ...panelArm(), slots: [{ persona: "p", model: "mistral-large" }, { persona: "q", model: "claude-sonnet-5" }] };
    const r2 = await router(labs(net.fetchImpl)).generate(CELL, arm, { mode: "single" });
    assert.equal(r2.failureKind, "harness_error");
    assert.match(r2.detail, /cannot infer a provider/);
    assert.equal(net.calls.length, 0);
  });

  test("a single-lab arm is delegated whole to its lab's own generate(), mode and options untouched", async () => {
    const seen = [];
    const spy = { generate: async (cell, arm, opts) => { seen.push({ cell, arm, opts }); return { terminalState: "completed", result: { candidates: [] }, tokens: {} }; } };
    const providers = { anthropic: spy };
    const arm = { mode: "solo", slots: [{ persona: "solo", model: "claude-sonnet-5" }], totalIdeasRequested: 60 };
    const opts = { mode: "batch", resume: { replies: {}, outstanding: [] } };
    const resp = await router(providers).generate(CELL, arm, opts);
    assert.equal(resp.terminalState, "completed");
    assert.equal(seen.length, 1);
    assert.equal(seen[0].opts, opts, "batch mode and resume state pass straight through");
  });

  test("exposes the Anthropic leg's batch knobs read-only, and requires providerOf", () => {
    const a = new AnthropicBatchProvider({ apiKey: "k", maxPollMs: 123000 });
    const r = router({ anthropic: a });
    assert.equal(r.maxPollMs, 123000);
    assert.equal(r.resume, a.resume);
    assert.throws(() => new RoutingProvider({ providers: {} }), /providerOf is required/);
  });
});
