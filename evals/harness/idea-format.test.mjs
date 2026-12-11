// idea-format.test.mjs — hermetic tests for issue #208's uniform idea format
// (`ideaFormat` arm field). No network, no ideate-core: prompts.mjs is pure and
// every provider is driven with a faked fetch and a fake ideateImpl.

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  buildRound1Prompt,
  buildRound2Prompt,
  promptTemplateHash,
  IDEA_FORMATS,
  resolveIdeaFormat,
  wordCount,
  withWordCounts,
} from "./prompts.mjs";
import {
  AnthropicBatchProvider,
  OpenAIBatchProvider,
  RoutingProvider,
  GeminiProvider,
  XAIProvider,
  resolveIdeateAgents,
  ideaFormatContext,
} from "./provider.mjs";
import { providerOf } from "../../lib/price.mjs";
import { armsConfigHash, configHash } from "../../lib/manifest.mjs";

const R1 = { context: { brief: "BRIEF" }, persona: "p", stance: "STANCE", ideasPerAgent: 3 };
const R2 = { ...R1, seeds: [{ text: "seed one" }] };
const withFmt = (a, ideaFormat = "short") => ({ ...a, context: { ...a.context, ideaFormat } });

// The pre-#208 round-1 prompt, copied verbatim from develop. If this test
// breaks, an arm WITHOUT `ideaFormat` is no longer sending today's prompt.
const LEGACY_R1 =
  "You are one independent idea-generation agent (persona: p) contributing to a brainstorm. You do NOT see any other agent's output -- generate your own ideas independently.\n\n" +
  "BRIEF:\nBRIEF\n\nAdopt this stance while you brainstorm:\nSTANCE\n\n" +
  "Generate exactly 3 distinct candidate ideas responding to the brief above. Favor genuine variety over restating the same idea in different words.\n\n" +
  'Reply with ONLY a JSON array of 3 objects, each shaped exactly {"text": "<the idea, 1-3 sentences>"}. No other fields, no surrounding prose, no markdown fence -- just the JSON array.';

describe("ideaFormat prompts (#208)", () => {
  test("an arm without the field renders today's prompt byte for byte, and the prompt hash is unmoved", () => {
    assert.equal(buildRound1Prompt(R1), LEGACY_R1);
    assert.equal(buildRound1Prompt({ ...R1, context: { brief: "BRIEF", ideaFormat: undefined } }), LEGACY_R1);
    assert.ok(buildRound2Prompt(R2).includes('{"text": "<the idea, 1-3 sentences>"}'));
    // Pinned from develop at the time of #208: the field adds no render to the hash payload,
    // so every existing cell keeps its identity.
    assert.equal(promptTemplateHash(), "52989c87b3e9");
  });

  test("short format: both rounds require a <=8-word title and a <=2-sentence, <=50-word description", () => {
    for (const prompt of [buildRound1Prompt(withFmt(R1)), buildRound2Prompt(withFmt(R2))]) {
      assert.match(prompt, /title of at most 8 words/);
      assert.match(prompt, /at most 2 sentences and 50 words/);
      assert.ok(!prompt.includes("1-3 sentences"), "the legacy length instruction is gone");
      assert.ok(prompt.includes('{"text": "<the idea as a title'), "reply container is still {text}");
    }
  });

  test("the format text is pinned (a wording edit must be deliberate)", () => {
    assert.equal(
      IDEA_FORMATS.short.rule,
      'IDEA FORMAT: write every idea in the same short format -- a title of at most 8 words, then a description of at most 2 sentences and 50 words, written as "Title: description". Do not exceed these limits and do not add anything else to an idea.\n\n',
    );
  });

  test("an unknown value throws rather than falling back to the legacy prompt", () => {
    assert.throws(() => buildRound1Prompt(withFmt(R1, "long")), /unknown value "long"/);
    assert.throws(() => buildRound2Prompt(withFmt(R2, 7)), /unknown value 7/);
    assert.throws(() => resolveIdeateAgents({ mode: "solo", ideaFormat: "tiny", slots: [{ model: "claude-sonnet-5" }], totalIdeasRequested: 5 }, {}), /unknown value "tiny"/);
  });

  test("solo and panel modes alike carry the field into the prompt context; absent adds nothing", () => {
    assert.deepEqual(ideaFormatContext({ mode: "solo" }), {});
    assert.deepEqual(ideaFormatContext({ mode: "panel", ideaFormat: "short" }), { ideaFormat: "short" });
    assert.deepEqual(ideaFormatContext(undefined), {});
  });
});

describe("wordCount (#208)", () => {
  test("counts whitespace-delimited words; never throws on odd input", () => {
    assert.equal(wordCount("Title here: two sentences.  Second one!"), 6);
    assert.equal(wordCount("  "), 0);
    assert.equal(wordCount(undefined), 0);
  });
  test("withWordCounts stamps every candidate, never truncates or drops, never mutates", () => {
    const long = Array.from({ length: 400 }, (_, i) => `w${i}`).join(" ");
    const input = [{ text: long, persona: "a" }, { text: "short idea" }, "legacy string"];
    const out = withWordCounts(input);
    assert.equal(out.length, 3);
    assert.equal(out[0].wordCount, 400);
    assert.equal(out[0].text, long, "an over-length idea is kept verbatim");
    assert.equal(out[1].wordCount, 2);
    assert.equal(out[2], "legacy string");
    assert.equal("wordCount" in input[0], false);
  });
});

describe("ideaFormat and the config hash (#208)", () => {
  test("adding or changing ideaFormat on an arm moves armsConfigHash and configHash", () => {
    const base = JSON.parse(readFileSync(new URL("../../arms.config.json", import.meta.url), "utf8"));
    const withField = structuredClone(base);
    withField.arms.A.ideaFormat = "short";
    assert.notEqual(armsConfigHash(withField), armsConfigHash(base));
    const other = structuredClone(withField);
    other.arms.A.ideaFormat = "long";
    assert.notEqual(armsConfigHash(other), armsConfigHash(withField));
    const cfg = (h) => configHash({ harnessVersion: "0.1.0", engineSha: "abc", armsConfigHash: h });
    assert.notEqual(cfg(armsConfigHash(withField)), cfg(armsConfigHash(base)));
  });
});

// ── providers: the field reaches the prompt, wordCount lands on stored candidates ──

const CORPUS = [{ id: "brief-1", text: "Design a better bus stop." }];
const ARMS_CONFIG = { panel: { size: 5, ideasPerAgent: 6, maxRounds: 2 }, arms: {} };
const CELL = { key: "arm=M|brief=brief-1|rep=0|cfg=abc", armId: "M", briefId: "brief-1", replicate: 0, cfg: "abc" };
const silent = () => {};
const resp = (obj) => ({ ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj) });
const IDEAS = JSON.stringify([{ text: "Covered Stop: a roof that also charges phones. Riders stay dry." }]);

function fakeFetch() {
  return async (url) =>
    String(url).includes("anthropic")
      ? resp({ content: [{ type: "text", text: IDEAS }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 10 } })
      : resp({ choices: [{ message: { content: IDEAS }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } });
}

/** Fake ideate-core: renders BOTH builders from the context it was handed, round 1 and round 2. */
function recordingIdeate(prompts) {
  return async (input, deps) => {
    const candidates = [];
    for (let round = 1; round <= deps.maxRounds; round++) {
      for (const agent of deps.agents) {
        const prompt =
          round === 1
            ? deps.buildRound1Prompt({ context: input.context, persona: agent.persona, ideasPerAgent: agent.ideasPerAgent })
            : deps.buildRound2Prompt({ context: input.context, persona: agent.persona, ideasPerAgent: agent.ideasPerAgent, seeds: candidates.slice() });
        prompts.push(prompt);
        const res = await deps.complete({ model: agent.model, prompt, maxTokens: 2048, persona: agent.persona });
        if (res && res.ok) for (const c of JSON.parse(res.text)) candidates.push({ text: c.text, model: agent.model, persona: agent.persona, round });
      }
    }
    return { candidates, agents: deps.agents, meta: { agentsAttempted: deps.agents.length, agentsFailed: 0, agentsRealized: deps.agents.length } };
  };
}

const panel = (extra = {}, model = "claude-sonnet-5") => ({
  label: "p",
  mode: "panel",
  personaDisabled: false,
  panel: { size: 2, ideasPerAgent: 1, maxRounds: 2 },
  slots: [{ persona: "a", model }, { persona: "b", model }],
  ...extra,
});
const solo = (extra = {}) => ({ label: "s", mode: "solo", personaDisabled: false, totalIdeasRequested: 1, slots: [{ persona: "solo", model: "claude-sonnet-5" }], ...extra });
const mixed = (extra = {}) =>
  panel({ panel: { size: 4, ideasPerAgent: 1, maxRounds: 2 }, slots: ["claude-sonnet-5", "gpt-5.6-sol", "gemini-4-carbon", "grok-4.7"].map((model, i) => ({ persona: `p${i}`, model })), ...extra });

function build(kind, prompts) {
  const common = { corpus: CORPUS, armsConfig: ARMS_CONFIG, fetchImpl: fakeFetch(), sleep: async () => {}, logger: silent, ideateImpl: recordingIdeate(prompts) };
  if (kind === "anthropic") return new AnthropicBatchProvider({ ...common, apiKey: "k" });
  if (kind === "openai") return new OpenAIBatchProvider({ ...common, apiKey: "k" });
  return new RoutingProvider({
    ...common,
    providerOf,
    providers: {
      anthropic: new AnthropicBatchProvider({ ...common, apiKey: "k" }),
      openai: new OpenAIBatchProvider({ ...common, apiKey: "k" }),
      gemini: new GeminiProvider({ ...common, apiKey: "k" }),
      xai: new XAIProvider({ ...common, apiKey: "k" }),
    },
  });
}

const PATHS = [
  ["anthropic solo", "anthropic", (e) => solo(e)],
  ["anthropic panel", "anthropic", (e) => panel(e)],
  ["openai panel", "openai", (e) => panel(e, "gpt-5.6-sol")],
  ["routing mixed-lab panel", "routing", (e) => mixed(e)],
];

describe("providers apply ideaFormat and stamp wordCount (#208)", () => {
  for (const [name, kind, mk] of PATHS) {
    test(`${name}: format reaches every round's prompt; candidates carry wordCount`, async () => {
      const prompts = [];
      const out = await build(kind, prompts).generate(CELL, mk({ ideaFormat: "short" }), { mode: "single" });
      assert.equal(out.terminalState, "completed", out.detail);
      assert.ok(prompts.length >= (name.includes("solo") ? 1 : 2));
      for (const p of prompts) assert.match(p, /title of at most 8 words/);
      assert.ok(out.result.candidates.length > 0);
      for (const c of out.result.candidates) assert.equal(c.wordCount, 11, "the fixture idea is 11 words");
    });

    test(`${name}: without the field the prompts are the legacy ones, and candidates still carry wordCount`, async () => {
      const prompts = [];
      const out = await build(kind, prompts).generate(CELL, mk(), { mode: "single" });
      assert.equal(out.terminalState, "completed", out.detail);
      for (const p of prompts) {
        assert.ok(p.includes("<the idea, 1-3 sentences>"));
        assert.ok(!p.includes("IDEA FORMAT"));
      }
      for (const c of out.result.candidates) assert.equal(typeof c.wordCount, "number");
    });
  }
});
