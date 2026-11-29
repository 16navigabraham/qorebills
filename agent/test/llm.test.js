import assert from "node:assert/strict";
import { test } from "node:test";
import { llmConfig } from "../src/config.js";
import { LlmUnavailable, createLlmParser } from "../src/llm.js";

// Gemini is stubbed: these tests check what the agent does with its answer, not the model.
const answering = (out) => async () => ({ ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(out) }] } }] }) });
const ctx = { billers: [{ name: "Hostel rent (demo)", allowed: true }], tokens: [{ symbol: "QOR" }, { symbol: "fUSD" }] };
const parse = (out) => createLlmParser({ apiKey: "k", model: "m", fetchImpl: answering(out) })("whatever", ctx);

test("free-form requests become the same commands as typed ones", async () => {
  assert.deepEqual(await parse({ kind: "pay", amount: "15", token: "fusd", billerQuery: "light" }), { kind: "pay", amount: "15", token: "fUSD", billerQuery: "light", ref: null });
  assert.deepEqual(await parse({ kind: "schedule", amount: "0.5", token: "QOR", billerQuery: "rent", every: "month on the 1st" }), {
    kind: "schedule", amount: "0.5", token: "QOR", billerQuery: "rent", every: "month on the 1st",
  });
  assert.deepEqual(await parse({ kind: "schedule", amount: "0.5", billerQuery: "rent" }), { kind: "pay_help" }); // no schedule given
  assert.deepEqual(await parse({ kind: "pay", amount: "lots", billerQuery: "rent" }), { kind: "pay_help", billerQuery: "rent" }); // ask how much
  assert.deepEqual(await parse({ kind: "pay", amount: "5" }), { kind: "pay_help" });
  assert.deepEqual(await parse({ kind: "confirm" }), { kind: "confirm" });
  assert.deepEqual(await parse({ kind: "funded" }), { kind: "funded" });
  assert.deepEqual(await parse({ kind: "transfer everything" }), { kind: "unknown" });
  assert.deepEqual(await parse({ kind: "fund" }), { kind: "fund" });
  assert.deepEqual(await parse({ kind: "schedules" }), { kind: "schedules" });
});

test("retries Gemini when it is busy, up to 3 times", async () => {
  const ok = { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: '{"kind":"status"}' }] } }] }) };
  const busy = { ok: false, status: 503 };
  const replies = (list) => {
    let calls = 0;
    const fetchImpl = async () => {
      const r = list[calls++];
      if (r instanceof Error) throw r;
      return r;
    };
    return { fetchImpl, calls: () => calls };
  };
  const make = (f) => createLlmParser({ apiKey: "k", model: "m", fetchImpl: f.fetchImpl, backoffMs: 1 });

  let f = replies([busy, new Error("socket hang up"), ok]);
  assert.deepEqual(await make(f)("x", ctx), { kind: "status" });
  assert.equal(f.calls(), 3);

  f = replies([busy, busy, busy, ok]);
  await assert.rejects(make(f)("x", ctx), (e) => e instanceof LlmUnavailable && /503 \(after 3 attempts\)/.test(e.message));
  assert.equal(f.calls(), 3);

  f = replies([{ ok: false, status: 404 }, ok]); // a wrong model name is not retried
  await assert.rejects(make(f)("x", ctx), /404/);
  assert.equal(f.calls(), 1);
});

test("reads Meta Muse Spark's answer from its Messages API", async () => {
  let seen;
  const metaAnswer = (content) => async (url, init) => {
    seen = { url, init };
    return { ok: true, json: async () => ({ content }) };
  };
  const meta = (content) => createLlmParser({ provider: "meta", apiKey: "secret", model: "muse-spark-1.1", fetchImpl: metaAnswer(content) });

  const call = (input) => [{ type: "thinking", thinking: "…" }, { type: "tool_use", id: "t1", name: "command", input }];
  assert.deepEqual(await meta(call({ kind: "pay", amount: "0.2", token: "qor", billerQuery: "electricity" }))("settle my electricity bill, 0.2 QOR", ctx), {
    kind: "pay", amount: "0.2", token: "QOR", billerQuery: "electricity", ref: null,
  });
  assert.equal(seen.url, "https://api.meta.ai/v1/messages");
  assert.equal(seen.init.headers.authorization, "Bearer secret");
  const body = JSON.parse(seen.init.body);
  assert.equal(body.model, "muse-spark-1.1");
  assert.deepEqual(body.output_config, { effort: "low" }); // bounded reasoning leaves room for the answer
  assert.equal(body.tools[0].name, "command");
  assert.ok(!JSON.stringify(body).includes("cache_control")); // Meta's endpoint refuses Anthropic's cache TTL
  assert.match(body.messages[0].content, /Billers: Hostel rent \(demo\)\./);

  assert.deepEqual(await meta(call({ kind: "pay", billerQuery: "school fees" }))("pay for school", ctx), { kind: "pay_help", billerQuery: "school fees" });
  assert.deepEqual(await meta(call({ kind: "confirm" }))("pay another one", ctx), { kind: "confirm" });
  // No tool call: a JSON object in the text still counts; anything else is "not understood".
  assert.deepEqual(await meta([{ type: "text", text: 'Here: {"kind":"status"}' }])("x", ctx), { kind: "status" });
  assert.deepEqual(await meta([{ type: "text", text: "I am not sure." }])("x", ctx), { kind: "unknown" });

  const failing = createLlmParser({ provider: "meta", apiKey: "bad", model: "m", fetchImpl: async () => ({ ok: false, status: 401 }) });
  await assert.rejects(failing("x", ctx), (e) => e instanceof LlmUnavailable && /Meta answered 401/.test(e.message));
});

test("uses Meta when its key is set, else Gemini, else typed commands only", () => {
  assert.deepEqual(llmConfig({ META_API_KEY: "m", GEMINI_API_KEY: "g" }), { provider: "meta", apiKey: "m", model: "muse-spark-1.1" });
  assert.deepEqual(llmConfig({ GEMINI_API_KEY: "g" }), { provider: "gemini", apiKey: "g", model: "gemini-3.1-flash-lite" });
  assert.deepEqual(llmConfig({ META_API_KEY: "m", GEMINI_API_KEY: "g", LLM_PROVIDER: "gemini" }).provider, "gemini");
  assert.equal(llmConfig({}), null);
  assert.throws(() => llmConfig({ LLM_PROVIDER: "meta" }), /META_API_KEY is empty/);
  assert.throws(() => llmConfig({ LLM_PROVIDER: "openai", META_API_KEY: "m" }), /meta or gemini/);
});
