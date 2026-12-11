// compat-providers.test.mjs — hermetic tests for GeminiProvider and
// XAIProvider (issue #188): the OpenAI-compatible adapter pointed at Google's
// and xAI's chat-completions endpoints. No network, no real ideate-core, no
// timers that wait: fetchImpl / ideateImpl / sleep are all faked, so this
// loads under CI's `node --test` with an empty node_modules.

import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  GeminiProvider,
  XAIProvider,
  OpenAIBatchProvider,
  GEMINI_OPENAI_BASE_URL,
  XAI_BASE_URL,
  billedOutputTokens,
} from "./provider.mjs";
import { costRow } from "../../lib/accounting.mjs";
import { priceRowByProvider, RATE_TABLE } from "../../lib/price.mjs";

const CORPUS = [{ id: "brief-1", text: "Design a better bus stop." }];
const silentLogger = () => {};

const CASES = [
  { name: "GeminiProvider", Provider: GeminiProvider, providerId: "gemini", model: "gemini-4-carbon", url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", keyEnv: "GEMINI_API_KEY" },
  { name: "XAIProvider", Provider: XAIProvider, providerId: "xai", model: "grok-4.7", url: "https://api.x.ai/v1/chat/completions", keyEnv: "XAI_API_KEY" },
];

function soloArm(model) {
  return { label: "test solo", mode: "solo", personaDisabled: false, totalIdeasRequested: 3, slots: [{ persona: "solo", model }] };
}
function panelArm(model, n = 2) {
  return {
    label: "test panel",
    mode: "panel",
    personaDisabled: false,
    panel: { ideasPerAgent: 2, maxRounds: 1 },
    slots: Array.from({ length: n }, (_, i) => ({ persona: `p${i}`, model })),
  };
}
const ARMS_CONFIG = { panel: { size: 5, ideasPerAgent: 6, maxRounds: 2 }, arms: {} };
const CELL = { key: "arm=T|brief=brief-1|rep=0|cfg=abc", armId: "T", briefId: "brief-1", replicate: 0, cfg: "abc" };

function jsonResponse(status, obj) {
  return { ok: status >= 200 && status < 300, status, json: async () => obj, text: async () => JSON.stringify(obj) };
}
function completion(content, usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }, finish_reason = "stop") {
  return { choices: [{ message: { content }, finish_reason }], usage };
}

/** Records every call; answers each with `reply(callIndex, url, opts)`. */
function recordingFetch(reply) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url: String(url), opts, body: opts.body ? JSON.parse(opts.body) : undefined });
    return reply(calls.length - 1, String(url), opts);
  };
  return { calls, fetchImpl };
}

/** Same shape as openai-batch.test.mjs's fake engine: drives deps.complete for
 *  every agent, parses each reply as a JSON array of {text}. */
async function fakeIdeateImpl(input, deps) {
  const { complete, agents } = deps;
  const results = await Promise.all(
    agents.map((agent) =>
      complete({
        model: agent.model,
        prompt: deps.buildRound1Prompt({ context: input.context, persona: agent.persona, ideasPerAgent: agent.ideasPerAgent }),
        temperature: 0.7, // ideate-core sends this; the adapter must strip it
        top_p: 0.9,
        maxTokens: 2048,
        persona: agent.persona,
        effort: agent.effort,
      }),
    ),
  );
  const candidates = [];
  let agentsFailed = 0;
  results.forEach((res, i) => {
    if (!res || res.ok !== true) { agentsFailed++; return; }
    let raw;
    try { raw = JSON.parse(res.text); } catch { raw = []; }
    for (const c of raw) if (c && typeof c.text === "string" && c.text) candidates.push({ text: c.text, model: agents[i].model, persona: agents[i].persona });
  });
  return { candidates, agents, meta: { agentsAttempted: agents.length, agentsFailed } };
}

function make(Provider, overrides = {}) {
  return new Provider({ apiKey: "test-key", corpus: CORPUS, armsConfig: ARMS_CONFIG, ideateImpl: fakeIdeateImpl, sleep: async () => {}, logger: silentLogger, ...overrides });
}

/** Run `fn` with process.env patched, restoring every key afterwards. */
async function withEnv(patch, fn) {
  const saved = {};
  for (const k of Object.keys(patch)) {
    saved[k] = process.env[k];
    if (patch[k] === undefined) delete process.env[k];
    else process.env[k] = patch[k];
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const IDEAS = JSON.stringify([{ text: "idea one" }, { text: "idea two" }, { text: "idea three" }]);

for (const c of CASES) {
  describe(`${c.name} (#188)`, () => {
    test("request shape and URL: POSTs the vendor's chat/completions with a Bearer key and the force-stripped body", async () => {
      const { calls, fetchImpl } = recordingFetch(() => jsonResponse(200, completion(IDEAS)));
      const resp = await make(c.Provider, { fetchImpl }).generate(CELL, soloArm(c.model), { mode: "single" });
      assert.equal(resp.terminalState, "completed", resp.detail);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, c.url);
      assert.equal(calls[0].opts.method, "POST");
      assert.equal(calls[0].opts.headers.authorization, "Bearer test-key");
      assert.equal(calls[0].opts.headers["content-type"], "application/json");
      const body = calls[0].body;
      assert.equal(body.model, c.model);
      assert.equal(body.messages[0].role, "user");
      assert.match(body.messages[0].content, /bus stop/);
      assert.ok(body.max_completion_tokens >= 2048);
      for (const banned of ["temperature", "top_p", "top_k"]) assert.equal(banned in body, false, `${banned} must be force-stripped (§3.3)`);
      for (const u of calls.map((x) => x.url)) assert.notEqual(new URL(u).hostname, "api.openai.com", "never calls OpenAI's host");
    });

    test("reply parsing: the reply's ideas become the cell's candidate pool", async () => {
      const { fetchImpl } = recordingFetch(() => jsonResponse(200, completion(IDEAS)));
      const resp = await make(c.Provider, { fetchImpl }).generate(CELL, soloArm(c.model), { mode: "single" });
      assert.deepEqual(resp.result.candidates.map((x) => x.text), ["idea one", "idea two", "idea three"]);
      assert.ok(resp.result.candidates.every((x) => x.model === c.model));
    });

    test("a truncated reply (finish_reason 'length') is classified, not silently accepted", async () => {
      const { fetchImpl } = recordingFetch(() => jsonResponse(200, completion('[{"text":"cut', undefined, "length")));
      const resp = await make(c.Provider, { fetchImpl }).generate(CELL, soloArm(c.model), { mode: "single" });
      assert.equal(resp.terminalState, "failed");
      assert.equal(resp.diagnostics[0].stopReason, "max_tokens");
    });

    test("token accounting: per-model usage sums across agents, and reasoning reported outside completion_tokens is still billed", async () => {
      // A vendor whose total_tokens includes reasoning that completion_tokens
      // does not: 10 prompt + 5 visible + 20 reasoning = 35. Billed output is 25.
      const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 35 };
      const { fetchImpl } = recordingFetch(() => jsonResponse(200, completion(JSON.stringify([{ text: "a" }, { text: "b" }]), usage)));
      const resp = await make(c.Provider, { fetchImpl }).generate(CELL, panelArm(c.model, 2), { mode: "single" });
      assert.equal(resp.terminalState, "completed", resp.detail);
      assert.deepEqual(resp.tokens.tokens_by_model, { [c.model]: { input_tokens: 20, output_tokens: 50 } });
    });

    test("token accounting flows into a cost row priced at the pinned rate under this provider's bucket", async () => {
      const usage = { prompt_tokens: 1_000_000, completion_tokens: 1_000_000, total_tokens: 2_000_000 };
      const { fetchImpl } = recordingFetch(() => jsonResponse(200, completion(IDEAS, usage)));
      const resp = await make(c.Provider, { fetchImpl }).generate(CELL, soloArm(c.model), { mode: "single" });
      const row = costRow({ cellKey: CELL.key, timestamp: "2026-12-15T00:00:00Z", billing_mode: "api", pricing_regime: "single", tokens_by_model: resp.tokens.tokens_by_model });
      const priced = priceRowByProvider(row);
      const rate = RATE_TABLE[c.model];
      assert.ok(Math.abs(priced.byProvider[c.providerId] - (rate.in + rate.out)) < 1e-9);
      assert.deepEqual(Object.keys(priced.byProvider), [c.providerId]);
    });

    test("error/retry: a 429 then a 200 retries and completes; persistent 5xx fails classified, never throws", async () => {
      let sleeps = 0;
      const flaky = recordingFetch((i) => (i === 0 ? jsonResponse(429, { error: { message: "slow down" } }) : jsonResponse(200, completion(IDEAS))));
      const ok = await make(c.Provider, { fetchImpl: flaky.fetchImpl, sleep: async () => { sleeps++; } }).generate(CELL, soloArm(c.model), { mode: "single" });
      assert.equal(ok.terminalState, "completed");
      assert.equal(flaky.calls.length, 2);
      assert.equal(sleeps, 1);

      const down = recordingFetch(() => jsonResponse(503, { error: { message: "unavailable" } }));
      const failed = await make(c.Provider, { fetchImpl: down.fetchImpl, maxRetries: 2 }).generate(CELL, soloArm(c.model), { mode: "single" });
      assert.equal(failed.terminalState, "failed");
      assert.equal(down.calls.length, 3, "maxRetries 2 = 3 attempts");
      assert.ok(failed.failureKind, "a classified failure kind is reported");
    });

    test("a fetch rejection (network down) fails classified as a transport error", async () => {
      const fetchImpl = async () => { throw new Error("ECONNREFUSED"); };
      const resp = await make(c.Provider, { fetchImpl, maxRetries: 1 }).generate(CELL, soloArm(c.model), { mode: "single" });
      assert.equal(resp.terminalState, "failed");
      assert.equal(resp.failureKind, "transport_error");
    });

    test(`missing key: refuses before any network call, naming ${c.keyEnv}`, async () => {
      const { calls, fetchImpl } = recordingFetch(() => jsonResponse(200, completion(IDEAS)));
      const resp = await make(c.Provider, { fetchImpl, apiKey: "" }).generate(CELL, soloArm(c.model), { mode: "single" });
      assert.equal(resp.terminalState, "failed");
      assert.equal(resp.failureKind, "harness_error");
      assert.match(resp.detail, new RegExp(`${c.keyEnv} unset`));
      assert.equal(calls.length, 0);
    });

    test(`an omitted key reads ${c.keyEnv} only -- never another vendor's key`, async () => {
      await withEnv({ [c.keyEnv]: undefined, OPENAI_API_KEY: "sk-openai-must-not-leak", GEMINI_API_KEY: c.keyEnv === "GEMINI_API_KEY" ? undefined : "g-key", XAI_API_KEY: c.keyEnv === "XAI_API_KEY" ? undefined : "x-key" }, async () => {
        const { calls, fetchImpl } = recordingFetch(() => jsonResponse(200, completion(IDEAS)));
        const p = new c.Provider({ corpus: CORPUS, armsConfig: ARMS_CONFIG, ideateImpl: fakeIdeateImpl, fetchImpl, logger: silentLogger });
        assert.equal(p.apiKey, undefined);
        const resp = await p.generate(CELL, soloArm(c.model), { mode: "single" });
        assert.equal(resp.failureKind, "harness_error");
        assert.equal(calls.length, 0);
      });
      await withEnv({ [c.keyEnv]: "from-own-env" }, async () => {
        assert.equal(new c.Provider({}).apiKey, "from-own-env");
      });
    });

    test("batch mode is refused up front (no batch API driven), so no cost row can carry a batch regime it never got", async () => {
      const { calls, fetchImpl } = recordingFetch(() => jsonResponse(200, completion(IDEAS)));
      const resp = await make(c.Provider, { fetchImpl }).generate(CELL, soloArm(c.model), { mode: "batch" });
      assert.equal(resp.terminalState, "failed");
      assert.equal(resp.failureKind, "harness_error");
      assert.match(resp.detail, /--no-batch/);
      assert.equal(calls.length, 0);
      assert.equal("resume" in resp, true, "the generate() wrapper still attaches resume state on the batch path");
    });

    test("the provider identifies itself by its own id, label and base URL", () => {
      const p = new c.Provider({ apiKey: "k" });
      assert.equal(p.providerId, c.providerId);
      assert.equal(p.label, c.name);
      assert.equal(`${p.baseUrl}/chat/completions`, c.url);
      assert.equal(p.supportsBatch, false);
    });
  });
}

describe("the OpenAI path is unchanged by the #188 parameterization", () => {
  test("defaults: OpenAI host, OPENAI_API_KEY, batch supported, label and provider id as before", () => {
    const p = new OpenAIBatchProvider({ apiKey: "k" });
    assert.equal(p.baseUrl, "https://api.openai.com/v1");
    assert.equal(p.apiKeyEnv, "OPENAI_API_KEY");
    assert.equal(p.providerId, "openai");
    assert.equal(p.label, "OpenAIBatchProvider");
    assert.equal(p.supportsBatch, true);
    assert.equal(p.usageOutputFromTotal, false);
  });

  test("an omitted key still falls back to OPENAI_API_KEY", async () => {
    await withEnv({ OPENAI_API_KEY: "sk-env" }, async () => {
      assert.equal(new OpenAIBatchProvider({}).apiKey, "sk-env");
    });
  });

  test("OpenAI output tokens still read completion_tokens as-is", async () => {
    const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 35 };
    const { fetchImpl } = recordingFetch(() => jsonResponse(200, completion(IDEAS, usage)));
    const resp = await make(OpenAIBatchProvider, { fetchImpl }).generate(CELL, soloArm("gpt-5.6-sol"), { mode: "single" });
    assert.deepEqual(resp.tokens.tokens_by_model, { "gpt-5.6-sol": { input_tokens: 10, output_tokens: 5 } });
  });

  test("the exported base URLs are the documented OpenAI-compatible endpoints", () => {
    assert.equal(GEMINI_OPENAI_BASE_URL, "https://generativelanguage.googleapis.com/v1beta/openai");
    assert.equal(XAI_BASE_URL, "https://api.x.ai/v1");
  });
});

describe("billedOutputTokens (#188)", () => {
  test("completion_tokens when it already includes reasoning (OpenAI convention)", () => {
    assert.equal(billedOutputTokens({ prompt_tokens: 10, completion_tokens: 25, total_tokens: 35 }), 25);
  });
  test("total - prompt when reasoning is reported outside completion_tokens", () => {
    assert.equal(billedOutputTokens({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 35 }), 25);
  });
  test("completion_tokens alone when total_tokens is absent", () => {
    assert.equal(billedOutputTokens({ prompt_tokens: 10, completion_tokens: 5 }), 5);
  });
  test("no usage is zero, never NaN", () => {
    assert.equal(billedOutputTokens(undefined), 0);
    assert.equal(billedOutputTokens({}), 0);
  });
});
