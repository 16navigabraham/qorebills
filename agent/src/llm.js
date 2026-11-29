// Optional: understand free-form requests ("pay the light bill, 15 dollars") with a model:
// Meta's Muse Spark (Messages API) or Gemini. The model only proposes a command; agent.js
// checks it against the allowlist and the on-chain limits, and the contract enforces them again.

const KINDS = ["pay", "schedule", "schedules", "status", "fund", "funded", "confirm", "billers", "history", "cancel", "help", "unknown"];
const FIELDS = {
  amount: "Decimal amount, digits only, e.g. 15 or 2.5. Leave it out if the user gave no amount.",
  token: "Token symbol if the user named one",
  billerQuery: "The biller the user means, in their words",
  ref: "Bill or invoice reference if the user gave one",
  every:
    'For kind "schedule" only: how often, rewritten in this exact grammar: "[n] minutes|hours|days|weeks|months [on <weekday>|on the <day>] [at HH:MM]", e.g. "month on the 1st", "week on friday at 18:00", "day at 08:00", "2 weeks", "10 minutes". Times are UTC.',
};

// Gemini's response schema uses its own upper-case type names.
const GEMINI_SCHEMA = {
  type: "OBJECT",
  properties: {
    kind: { type: "STRING", enum: KINDS },
    ...Object.fromEntries(Object.entries(FIELDS).map(([k, description]) => [k, { type: "STRING", description }])),
  },
  required: ["kind"],
};
// Meta's Messages API takes a tool with a plain JSON schema; the model answers by calling it.
const COMMAND_TOOL = {
  name: "command",
  description: "Record the payment agent command that the user's message asks for.",
  input_schema: {
    type: "object",
    properties: {
      kind: { type: "string", enum: KINDS },
      ...Object.fromEntries(Object.entries(FIELDS).map(([k, description]) => [k, { type: "string", description }])),
    },
    required: ["kind"],
  },
};

// "busy" (503), "slow down" (429) or a 5xx are worth retrying; a bad key or model is not.
const RETRY_STATUS = new Set([429, 500, 502, 503, 504, 529]);

export class LlmUnavailable extends Error {}

/** Meta's Messages API: same shape as Anthropic's, at api.meta.ai with a bearer key. */
const meta = ({ apiKey, model }) => ({
  name: "Meta",
  url: "https://api.meta.ai/v1/messages",
  headers: { authorization: `Bearer ${apiKey}`, "anthropic-version": "2023-06-01" },
  body: (system, prompt) => ({
    model,
    max_tokens: 1024,
    // Muse Spark always reasons; a low effort leaves room in max_tokens for the answer.
    thinking: { type: "adaptive" },
    output_config: { effort: "low" },
    system,
    messages: [{ role: "user", content: prompt }],
    tools: [COMMAND_TOOL],
  }),
  read(data) {
    const call = (data.content || []).find((b) => b.type === "tool_use" && b.name === "command");
    if (call) return call.input || {};
    // No tool call: accept a bare JSON object in the text, else treat it as not understood.
    const text = (data.content || []).filter((b) => b.type === "text").map((b) => b.text).join("");
    const json = /\{[\s\S]*\}/.exec(text)?.[0];
    try {
      return json ? JSON.parse(json) : { kind: "unknown" };
    } catch {
      return { kind: "unknown" };
    }
  },
});

const gemini = ({ apiKey, model }) => ({
  name: "Gemini",
  url: `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
  headers: { "x-goog-api-key": apiKey },
  body: (system, prompt) => ({
    contents: [{ role: "user", parts: [{ text: `${system}\n${prompt}` }] }],
    generationConfig: { temperature: 0, responseMimeType: "application/json", responseSchema: GEMINI_SCHEMA },
  }),
  read: (data) => JSON.parse(data.candidates?.[0]?.content?.parts?.[0]?.text || "{}"),
});

const PROVIDERS = { meta, gemini };

export function createLlmParser({ provider = "gemini", apiKey, model, fetchImpl = fetch, attempts = 3, backoffMs = 800, timeoutMs = 20_000 }) {
  if (!PROVIDERS[provider]) throw new Error(`Unknown model provider “${provider}” (use meta or gemini).`);
  const api = PROVIDERS[provider]({ apiKey, model });

  async function generate(body) {
    let last;
    for (let i = 0; i < attempts; i++) {
      if (i) await new Promise((r) => setTimeout(r, backoffMs * 2 ** (i - 1))); // 0.8 s, then 1.6 s
      try {
        const response = await fetchImpl(api.url, {
          method: "POST",
          headers: { "content-type": "application/json", ...api.headers },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (response.ok) return response.json();
        last = new Error(`${api.name} answered ${response.status}`);
        if (!RETRY_STATUS.has(response.status)) throw new LlmUnavailable(last.message); // e.g. a bad key or model: no retry
      } catch (error) {
        if (error instanceof LlmUnavailable) throw error;
        last = error; // network error or timeout: retry
      }
    }
    throw new LlmUnavailable(`${last?.message || `${api.name} failed`} (after ${attempts} attempts)`);
  }

  return async function parseWithLlm(text, { billers, tokens }) {
    const system = [
      "You turn a chat message into one command for a bill-payment agent. Always answer by calling the command tool.",
      "Never invent an amount or a biller the user did not state.",
      'kind "pay": a one-off payment. If the user names who to pay but no amount, still use "pay" with billerQuery and no amount.',
      'kind "schedule": a payment that repeats ("every month", "weekly", "each Friday", "daily"), with "every" filled in.',
      'kind "confirm": the user agrees or asks to repeat the last payment ("yes", "go ahead", "pay another one", "pay again", "it is a new bill").',
      'kind "funded": the user says they have sent or added money ("sent", "I funded it", "done, check").',
      '"fund" is a question about how to add money or the account address; "schedules" lists recurring bills; "status" is about balance or limits.',
      'Anything else is kind "unknown".',
    ].join("\n");
    const prompt = [
      `Billers: ${billers.filter((b) => b.allowed).map((b) => b.name).join(", ") || "none"}.`,
      `Tokens: ${tokens.map((t) => t.symbol).join(", ")}. Treat "dollars" or "usd" as fUSD.`,
      `Message: ${JSON.stringify(String(text).slice(0, 500))}`,
    ].join("\n");
    const out = api.read(await generate(api.body(system, prompt)));
    const kind = KINDS.includes(out.kind) ? out.kind : "unknown";
    if (kind !== "pay" && kind !== "schedule") return { kind };
    const billerQuery = String(out.billerQuery || "").trim();
    const amount = String(out.amount || "").trim();
    // A biller without an amount: the agent asks how much.
    if (!/^\d+(\.\d+)?$/.test(amount)) return billerQuery ? { kind: "pay_help", billerQuery } : { kind: "pay_help" };
    if (!billerQuery) return { kind: "pay_help" };
    const token = tokens.find((t) => t.symbol.toLowerCase() === String(out.token || "").toLowerCase())?.symbol || null;
    // The schedule text goes through the same parser as typed commands (schedule.js).
    if (kind === "schedule") return out.every ? { kind: "schedule", amount, token, billerQuery, every: out.every } : { kind: "pay_help" };
    return { kind: "pay", amount, token, billerQuery, ref: out.ref || null };
  };
}
