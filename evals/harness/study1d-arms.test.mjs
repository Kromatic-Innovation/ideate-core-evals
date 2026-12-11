// study1d-arms.test.mjs — hermetic tests for the two Study 1d arms (issue #190,
// docs/PREREGISTRATION.md Appendix S). No network, no ideate-core: every lab's
// fetch and the engine are faked, so this loads under CI's bare `node --test`.
//
// What is pinned: the arms as REGISTERED (read from the real arms.config.json),
// the stance text byte-for-byte against S1C-RICH, the pool geometry, and S1D-PANEL4
// run end to end through RoutingProvider on four fake labs for two rounds.

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { RoutingProvider, AnthropicBatchProvider, OpenAIBatchProvider, GeminiProvider, XAIProvider, resolveIdeateAgents, ideaFormatContext } from "./provider.mjs";
import { buildRound1Prompt } from "./prompts.mjs";
import { providerOf } from "../../lib/price.mjs";

const armsConfig = JSON.parse(readFileSync(new URL("../../arms.config.json", import.meta.url), "utf8"));
const SOLO = armsConfig.arms["S1D-SOLO60"];
const PANEL = armsConfig.arms["S1D-PANEL4"];
const RICH = armsConfig.arms["S1C-RICH"];
const SOLO_C = armsConfig.arms["S1C-SOLO60"];

const EXPECTED_SLOTS = [
  ["weirdo", "grok-4.7", "xai", undefined],
  ["philosopher", "claude-sonnet-5", "anthropic", "high"],
  ["mba", "gpt-5.6-sol", "openai", "high"],
  ["product-manager", "gemini-4-carbon", "gemini", undefined],
];

describe("Study 1d arm definitions (#190)", () => {
  test("S1D-SOLO60 is S1C-SOLO60's settings plus ideaFormat short, and nothing else differs", () => {
    const strip = ({ label, purpose, ...rest }) => rest; // prose keys are hash-exempt
    assert.deepEqual(strip(SOLO), { ...strip(SOLO_C), ideaFormat: "short" });
    assert.equal(SOLO.mode, "solo");
    assert.equal(SOLO.totalIdeasRequested, 60);
    assert.equal(SOLO.slots[0].model, "claude-sonnet-5");
    assert.equal(SOLO.slots[0].effort, "high");
  });

  test("S1D-PANEL4 has the four registered slots: persona, lab, effort", () => {
    assert.equal(PANEL.mode, "panel");
    assert.equal(PANEL.personaDisabled, false);
    assert.equal(PANEL.ideaFormat, "short");
    assert.deepEqual(
      PANEL.slots.map((s) => [s.persona, s.model, providerOf(s.model), s.effort]),
      EXPECTED_SLOTS,
    );
    assert.equal(new Set(PANEL.slots.map((s) => providerOf(s.model))).size, 4, "one lab per slot");
  });

  test("stance text is byte-identical to S1C-RICH's for all four personas", () => {
    for (const slot of PANEL.slots) {
      const rich = RICH.slots.find((s) => s.persona === slot.persona);
      assert.ok(rich, `${slot.persona} exists in S1C-RICH`);
      assert.equal(typeof slot.stance, "string");
      assert.ok(slot.stance.length > 100);
      assert.equal(slot.stance, rich.stance, `${slot.persona}: stance must be copied verbatim`);
    }
    assert.ok(!PANEL.slots.some((s) => s.persona === "poet"), "poet is left out (Appendix N items 11 and 12)");
  });

  test("no slot runs at max effort; effort is high only where the lab's accepted values are verified", () => {
    for (const arm of [SOLO, PANEL]) for (const s of arm.slots) assert.notEqual(s.effort, "max");
    for (const s of PANEL.slots) {
      if (s.model === "grok-4.7" || s.model === "gemini-4-carbon") assert.equal("effort" in s, false, `${s.model}: no effort field, vendor default`);
      else assert.equal(s.effort, "high");
    }
  });

  test("pool geometry: 4 agents x 8 ideas x 2 rounds = 64, at or above SOLO60's 60", () => {
    const { agents, maxRounds } = resolveIdeateAgents(PANEL, armsConfig);
    assert.equal(agents.length, 4);
    assert.equal(maxRounds, 2);
    assert.ok(agents.every((a) => a.ideasPerAgent === 8));
    const pool = agents.length * agents[0].ideasPerAgent * maxRounds;
    assert.equal(pool, 64);
    assert.ok(pool >= SOLO.totalIdeasRequested);
    const solo = resolveIdeateAgents(SOLO, armsConfig);
    assert.equal(solo.agents[0].ideasPerAgent, 60);
    assert.equal(solo.maxRounds, 1);
  });

  test("both arms render the short idea format and the panel agents carry their stances", () => {
    for (const arm of [SOLO, PANEL]) {
      const { agents } = resolveIdeateAgents(arm, armsConfig);
      for (const a of agents) {
        const prompt = buildRound1Prompt({ context: { brief: "B", ...ideaFormatContext(arm) }, persona: a.persona, stance: a.stance, ideasPerAgent: a.ideasPerAgent });
        assert.match(prompt, /title of at most 8 words/);
      }
    }
    const { agents } = resolveIdeateAgents(PANEL, armsConfig);
    assert.deepEqual(agents.map((a) => a.stance), PANEL.slots.map((s) => s.stance));
  });
});

// ── S1D-PANEL4 through RoutingProvider on four fake labs ─────────────────────

const CORPUS = [{ id: "biz-01", text: "Design a better bus stop." }];
const CELL = { key: "arm=S1D-PANEL4|brief=biz-01|rep=0|cfg=abc", armId: "S1D-PANEL4", briefId: "biz-01", replicate: 0, cfg: "abc" };
const silent = () => {};
const ENDPOINTS = {
  "https://api.anthropic.com/v1/messages": "anthropic",
  "https://api.openai.com/v1/chat/completions": "openai",
  "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions": "gemini",
  "https://api.x.ai/v1/chat/completions": "xai",
};
const resp = (obj) => ({ ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj) });

function labNetwork() {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    const lab = ENDPOINTS[String(url)];
    if (!lab) throw new Error(`unexpected URL ${url}`);
    const body = JSON.parse(opts.body);
    calls.push({ lab, body, headers: opts.headers });
    const ideas = JSON.stringify(Array.from({ length: 8 }, (_, i) => ({ text: `${lab} idea ${i}: a short description.` })));
    if (lab === "anthropic") return resp({ content: [{ type: "text", text: ideas }], stop_reason: "end_turn", usage: { input_tokens: 100, output_tokens: 50 } });
    return resp({ choices: [{ message: { content: ideas }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 } });
  };
  return { calls, fetchImpl };
}

/** Fake ideate-core: every agent, every round, through the injected complete(). */
async function fakeIdeateImpl(input, deps) {
  const candidates = [];
  for (let round = 1; round <= deps.maxRounds; round++) {
    const results = await Promise.all(
      deps.agents.map((agent) =>
        deps.complete({
          model: agent.model,
          prompt: deps.buildRound1Prompt({ context: input.context, persona: agent.persona, stance: agent.stance, ideasPerAgent: agent.ideasPerAgent }),
          maxTokens: 2048,
          persona: agent.persona,
          effort: agent.effort,
        }),
      ),
    );
    results.forEach((res, i) => {
      assert.equal(res.ok, true, res.detail);
      for (const c of JSON.parse(res.text)) candidates.push({ text: c.text, model: deps.agents[i].model, persona: deps.agents[i].persona, round });
    });
  }
  return { candidates, agents: deps.agents, meta: { agentsAttempted: deps.agents.length, agentsFailed: 0, agentsRealized: deps.agents.length } };
}

describe("S1D-PANEL4 on RoutingProvider, hermetic (#190)", () => {
  test("four slots reach four providers, each with its own key, for two rounds", async () => {
    const net = labNetwork();
    const common = { corpus: CORPUS, armsConfig, fetchImpl: net.fetchImpl, sleep: async () => {}, logger: silent, ideateImpl: fakeIdeateImpl };
    const providers = {
      anthropic: new AnthropicBatchProvider({ ...common, apiKey: "ka" }),
      openai: new OpenAIBatchProvider({ ...common, apiKey: "ko" }),
      gemini: new GeminiProvider({ ...common, apiKey: "kg" }),
      xai: new XAIProvider({ ...common, apiKey: "kx" }),
    };
    const router = new RoutingProvider({ providers, providerOf, corpus: CORPUS, armsConfig, ideateImpl: fakeIdeateImpl, logger: silent });
    const out = await router.generate(CELL, PANEL, { mode: "single" });

    assert.equal(out.terminalState, "completed", out.detail);
    assert.equal(net.calls.length, 8, "4 agents x 2 rounds");
    for (const [persona, model, lab, effort] of EXPECTED_SLOTS) {
      const mine = net.calls.filter((c) => c.lab === lab);
      assert.equal(mine.length, 2, `${lab}: one call per round`);
      for (const c of mine) {
        assert.equal(c.body.model, model);
        assert.equal("reasoning_effort" in c.body ? c.body.reasoning_effort : c.body.output_config?.effort, effort, `${model} effort`);
        const text = lab === "anthropic" ? c.body.messages[0].content : c.body.messages[0].content;
        const stance = PANEL.slots.find((s) => s.persona === persona).stance;
        assert.ok(text.includes(stance), `${persona}: its stance reaches ${lab}`);
        assert.ok(text.includes("title of at most 8 words"), `${lab}: the short idea format reaches the wire`);
        assert.equal("temperature" in c.body, false, "force-strip holds on every lab (§3.3)");
      }
    }
    assert.equal(net.calls.find((c) => c.lab === "anthropic").headers["x-api-key"], "ka");
    assert.equal(net.calls.find((c) => c.lab === "openai").headers.authorization, "Bearer ko");
    assert.equal(net.calls.find((c) => c.lab === "gemini").headers.authorization, "Bearer kg");
    assert.equal(net.calls.find((c) => c.lab === "xai").headers.authorization, "Bearer kx");
    assert.equal(out.result.candidates.length, 64, "8 ideas x 4 agents x 2 rounds");
    assert.deepEqual([...new Set(out.result.candidates.map((c) => c.model))].sort(), EXPECTED_SLOTS.map((s) => s[1]).sort());
    assert.deepEqual(Object.keys(out.tokens.tokens_by_model).sort(), EXPECTED_SLOTS.map((s) => s[1]).sort());
  });
});
