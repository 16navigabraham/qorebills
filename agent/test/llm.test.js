import assert from "node:assert/strict";
import { test } from "node:test";
import { llmConfig } from "../src/config.js";
import { LlmUnavailable, createLlmParser } from "../src/llm.js";

// Meta's Messages API is stubbed: these tests check what the agent does with its answer, not the model.
const ctx = { billers: [{ name: "Hostel rent", allowed: true }], tokens: [{ symbol: "QOR" }, { symbol: "fUSD" }] };
const toolCall = (input) => ({ ok: true, json: async () => ({ content: [{ type: "thinking", thinking: "…" }, { type: "tool_use", id: "t1", name: "command", input }] }) });
const parse = (input) => createLlmParser({ apiKey: "k", model: "m", fetchImpl: async () => toolCall(input) })("whatever", ctx);

test("free-form requests become the same commands as typed ones", async () => {
  assert.deepEqual(await parse({ kind: "pay", amount: "15", token: "fusd", billerQuery: "light" }), { kind: "pay", amount: "15", token: "fUSD", billerQuery: "light", ref: null });
  assert.deepEqual(await parse({ kind: "schedule", amount: "0.5", token: "QOR", billerQuery: "rent", every: "month on the 1st" }), {
    kind: "schedule", amount: "0.5", token: "QOR", billerQuery: "rent", every: "month on the 1st",
  });
  assert.deepEqual(await parse({ kind: "schedule", amount: "0.5", billerQuery: "rent" }), { kind: "pay_help" }); // no schedule given
  assert.deepEqual(await parse({ kind: "pay", amount: "lots", billerQuery: "rent" }), { kind: "pay_help", billerQuery: "rent" }); // ask how much
  assert.deepEqual(await parse({ kind: "pay", amount: "5" }), { kind: "amount_only", amount: "5", token: null }); // a new amount, no biller
  assert.deepEqual(await parse({ kind: "amount_only", amount: "2", token: "qor" }), { kind: "amount_only", amount: "2", token: "QOR" });
  assert.deepEqual(await parse({ kind: "pay", amount: "3", token: "naira", billerQuery: "light" }), { kind: "pay", amount: "3", token: "naira", billerQuery: "light", ref: null }); // refused later, never paid in another token
  assert.deepEqual(await parse({ kind: "bill", amount: "0.8", token: "QOR", billerQuery: "IBEDC", ref: "INV-2211", due: "5 Dec" }), {
    kind: "bill", amount: "0.8", token: "QOR", billerQuery: "IBEDC", ref: "INV-2211", due: "5 Dec",
  });
  assert.deepEqual(await parse({ kind: "bill", billerQuery: "IBEDC" }), { kind: "pay_help", billerQuery: "IBEDC" }); // no amount on the bill
  // Seen live: the model put the meter number into the reference.
  assert.equal((await parse({ kind: "bill", amount: "0.3", billerQuery: "IBEDC", ref: "INV-2211, meter 4501" })).ref, "INV-2211");
  assert.equal((await parse({ kind: "bill", amount: "0.3", billerQuery: "IBEDC", ref: "INV-2211 meter 4501" })).ref, "INV-2211");
  assert.deepEqual(await parse({ kind: "fund" }), { kind: "fund" });
  assert.deepEqual(await parse({ kind: "schedules" }), { kind: "schedules" });
  assert.deepEqual(await parse({ kind: "confirm" }), { kind: "confirm" });
  assert.deepEqual(await parse({ kind: "funded" }), { kind: "funded" });
  assert.deepEqual(await parse({ kind: "transfer everything" }), { kind: "unknown" });
});

test("calls Meta's Messages API the way Muse Spark needs", async () => {
  let seen;
  const parser = createLlmParser({
    apiKey: "secret",
    model: "muse-spark-1.1",
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return toolCall({ kind: "pay", amount: "0.2", token: "qor", billerQuery: "electricity" });
    },
  });
  assert.deepEqual(await parser("settle my electricity bill, 0.2 QOR", ctx), { kind: "pay", amount: "0.2", token: "QOR", billerQuery: "electricity", ref: null });
  assert.equal(seen.url, "https://api.meta.ai/v1/messages");
  assert.equal(seen.init.headers.authorization, "Bearer secret");
  const body = JSON.parse(seen.init.body);
  assert.equal(body.model, "muse-spark-1.1");
  assert.deepEqual(body.output_config, { effort: "low" }); // bounded reasoning leaves room for the answer
  assert.equal(body.tools[0].name, "command");
  assert.ok(!JSON.stringify(body).includes("cache_control")); // Meta's endpoint refuses Anthropic's cache TTL
  assert.match(body.messages[0].content, /Billers: Hostel rent\./);
});

test("reads an answer without a tool call", async () => {
  const answering = (text) => createLlmParser({ apiKey: "k", model: "m", fetchImpl: async () => ({ ok: true, json: async () => ({ content: [{ type: "text", text }] }) }) });
  assert.deepEqual(await answering('Here: {"kind":"status"}')("x", ctx), { kind: "status" });
  assert.deepEqual(await answering("I am not sure.")("x", ctx), { kind: "unknown" });
});

test("retries Meta when it is busy, up to 3 times", async () => {
  const ok = toolCall({ kind: "status" });
  const busy = { ok: false, status: 529 };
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
  await assert.rejects(make(f)("x", ctx), (e) => e instanceof LlmUnavailable && /Meta answered 529 \(after 3 attempts\)/.test(e.message));
  assert.equal(f.calls(), 3);

  f = replies([{ ok: false, status: 401 }, ok]); // a bad key is not retried
  await assert.rejects(make(f)("x", ctx), /401/);
  assert.equal(f.calls(), 1);
});

test("reads free-form messages only when a Meta key is set", () => {
  assert.deepEqual(llmConfig({ META_API_KEY: " m " }), { apiKey: "m", model: "muse-spark-1.1" });
  assert.deepEqual(llmConfig({ META_API_KEY: "m", META_MODEL: "muse-spark-2" }), { apiKey: "m", model: "muse-spark-2" });
  assert.equal(llmConfig({}), null);
});
