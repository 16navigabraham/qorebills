// Turns a chat message into a command. Plain commands are parsed here without
// any AI; free-form requests can go to the optional LLM parser (llm.js), whose
// output is checked by the same code before anything is paid.

const SIMPLE = {
  start: "help",
  help: "help",
  status: "status",
  limits: "status",
  balance: "status",
  billers: "billers",
  history: "history",
  fund: "fund",
  deposit: "fund",
  address: "fund",
  cancel: "cancel",
  setup: "setup",
  pause: "pause",
  resume: "resume",
  unpause: "resume",
  revoke: "revoke",
  schedules: "schedules",
  recurring: "schedules",
};

const ADDRESS = /^(0x[0-9a-fA-F]{40}|qor1[02-9ac-hj-np-z]{38})$/;
const AMOUNT = /^\d+(\.\d+)?$/;

const STOP_WORDS = new Set(["my", "the", "bill", "bills", "to", "for", "a", "an", "of", "please", "pay"]);

// "yes", "pay another one", "new bill": go ahead with the payment the agent just offered.
const CONFIRM = /^(yes|y|yeah|yep|ok|okay|sure|go ahead|do it|confirm|new|new bill|again|another( one)?|same again|pay (it )?again|pay another( one)?)$/i;
// "sent", "I've funded it", "done": the owner says money is on its way.
export const FUNDED = /^(i('ve| have)? )?(just )?(sent|funded|topped up|deposited|added|done)( it| (the )?(qor|money|funds|gas))?( now)?$/i;

// "2 QOR then", "make it 1.5", "ok 2 qor instead": a new amount for the payment just refused.
const AMOUNT_ONLY = /^(?:(?:ok|okay|fine|then|make it|try|just|do|pay)\s+)*(\d+(?:\.\d+)?)\s*([a-z$]+)?(?:\s+(?:then|instead|only|please))*$/i;

const bare = (text) => text.toLowerCase().replace(/[.!?,]+/g, " ").replace(/\s+/g, " ").trim();

/** Parse "pay 15 fusd to ibedc electricity ref nov-26" (the leading slash is optional). */
export function parseCommand(text, tokens) {
  const trimmed = String(text || "").trim();
  if (CONFIRM.test(bare(trimmed))) return { kind: "confirm" };
  if (FUNDED.test(bare(trimmed))) return { kind: "funded" };
  const amountOnly = AMOUNT_ONLY.exec(trimmed.toLowerCase().replace(/[!?,]+/g, " ").replace(/\.\s*$/, "").replace(/\s+/g, " ").trim());
  // Only a currency may follow the amount: "pay 2 water" names a biller, so it is a payment.
  const currency = (w) => !w || tokens.some((t) => t.symbol.toLowerCase() === w) || /^(dollars?|usd|\$|naira|ngn|usdt|usdc|eth|btc)$/.test(w);
  if (amountOnly && currency(amountOnly[2])) {
    const [, amount, word] = amountOnly;
    const named = /^(dollars?|usd|\$)$/.test(word || "") ? "fusd" : word;
    const token = word ? tokens.find((t) => t.symbol.toLowerCase() === named)?.symbol || word : null;
    return { kind: "amount_only", amount, token };
  }
  const first = trimmed.split(/\s+/)[0]?.replace(/^\//, "").replace(/@\w+$/, "").toLowerCase();
  if (SIMPLE[first] && trimmed.split(/\s+/).length === 1) return { kind: SIMPLE[first] };
  // stop schedule 2 / stop 2
  const stop = /^\/?(?:stop|cancel)(?:\s+schedule)?\s+#?(\d+)$/i.exec(trimmed);
  if (stop) return { kind: "stop_schedule", id: Number(stop[1]) };
  const settings = parseSettings(trimmed.replace(/^\//, ""), tokens);
  if (settings) return settings;
  if (first !== "pay") return { kind: "unknown" };

  let words = trimmed.split(/\s+/).slice(1);
  // "pay 5 QOR to rent every month on the 1st" -> a recurring bill
  const everyAt = words.findIndex((w) => w.toLowerCase() === "every");
  if (everyAt !== -1) {
    const every = words.slice(everyAt + 1).join(" ");
    const pay = parseCommand(["pay", ...words.slice(0, everyAt)].join(" "), tokens);
    if (pay.kind !== "pay" || pay.ref) return { kind: "pay_help" };
    return { kind: "schedule", amount: pay.amount, token: pay.token, billerQuery: pay.billerQuery, every };
  }
  let ref = null;
  const refAt = words.findIndex((w) => /^ref:?$/i.test(w));
  if (refAt !== -1) {
    ref = words.slice(refAt + 1).join(" ") || null;
    words = words.slice(0, refAt);
  }
  const amount = words.shift();
  if (!amount || !/^\d+(\.\d+)?$/.test(amount)) {
    // "pay for school bill": keep who they mean, so the agent can ask how much.
    const billerQuery = [amount, ...words].filter(Boolean).join(" ").trim();
    return billerQuery && !ref ? { kind: "pay_help", billerQuery } : { kind: "pay_help" };
  }
  let token = null;
  const named = /^(dollars?|usd|\$)$/i.test(words[0] || "") ? "fusd" : words[0]?.toLowerCase();
  const symbol = tokens.find((t) => t.symbol.toLowerCase() === named);
  if (symbol) {
    token = symbol.symbol;
    words.shift();
  } else if (words.length > 1 && words[1].toLowerCase() === "to" && words[0].toLowerCase() !== "to") {
    // "pay 15 naira to electricity": a currency we don't pay in. Never fall back to another token.
    token = words.shift();
  }
  if (words[0]?.toLowerCase() === "to") words.shift();
  const billerQuery = words.join(" ").trim();
  if (!billerQuery) return { kind: "pay_help" };
  return { kind: "pay", amount, token, billerQuery, ref };
}

const normalise = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/**
 * Find the allowlisted biller a request means. Returns { biller } on one clear
 * match, { candidates } when several match equally, or {} when none does.
 */
export function resolveBiller(query, billers) {
  const allowed = billers.filter((b) => b.allowed);
  const q = query.trim();
  if (/^0x[0-9a-fA-F]{40}$/.test(q)) {
    const hit = allowed.find((b) => b.address.toLowerCase() === q.toLowerCase());
    return hit ? { biller: hit } : {};
  }
  const exact = allowed.find((b) => normalise(b.name) === normalise(q));
  if (exact) return { biller: exact };
  const words = normalise(q).split(" ").filter((w) => w.length >= 2 && !STOP_WORDS.has(w));
  if (!words.length) return {};
  const scored = allowed
    .map((b) => {
      const name = normalise(b.name);
      return { b, score: words.filter((w) => name.includes(w)).length };
    })
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score);
  if (!scored.length) return {};
  const best = scored.filter((s) => s.score === scored[0].score);
  return best.length === 1 ? { biller: best[0].b } : { candidates: best.map((s) => s.b) };
}

/** A bill reference when the user gives none: one payment per biller per month. */
export function defaultRef(billerName, date = new Date()) {
  const month = date.toISOString().slice(0, 7);
  return `${normalise(billerName).replace(/ /g, "-")}-${month}`;
}

const SETTINGS_HELP = { kind: "settings_help" };

/** Settings commands. They all end in a message the owner signs in QoreX. */
function parseSettings(text, tokens) {
  const words = text.split(/\s+/);
  const lower = words.map((w) => w.toLowerCase());
  const token = (w) => tokens.find((t) => t.symbol.toLowerCase() === String(w).toLowerCase())?.symbol;

  // renew 30  -> the agent may pay for 30 more days
  if (lower[0] === "renew") {
    const days = Number(words[1] ?? 30);
    return Number.isInteger(days) && days >= 1 && days <= 365 ? { kind: "renew", days } : SETTINGS_HELP;
  }
  // add biller Campus hostel 0x...
  if (lower[0] === "add" && lower[1] === "biller") {
    const address = words.at(-1);
    const name = words.slice(2, -1).join(" ");
    return ADDRESS.test(address) && name ? { kind: "add_biller", name, address } : SETTINGS_HELP;
  }
  // remove biller water board
  if (lower[0] === "remove" && lower[1] === "biller") {
    const billerQuery = words.slice(2).join(" ");
    return billerQuery ? { kind: "remove_biller", billerQuery } : SETTINGS_HELP;
  }
  // limits fUSD 20 100 150  (auto-pay, max per payment, daily cap); limits fUSD off
  if (lower[0] === "limits" && words.length > 1) {
    const symbol = token(words[1]);
    if (!symbol) return SETTINGS_HELP;
    if (lower[2] === "off" && words.length === 3) return { kind: "disable_token", token: symbol };
    const [autoPay, maxPer, daily] = words.slice(2);
    return words.length === 5 && [autoPay, maxPer, daily].every((v) => AMOUNT.test(v))
      ? { kind: "set_limits", token: symbol, autoPay, maxPer, daily }
      : SETTINGS_HELP;
  }
  // payments per day 5
  if (lower.slice(0, 3).join(" ") === "payments per day") {
    const n = Number(words[3]);
    return Number.isInteger(n) && n >= 0 && n <= 1000 && words.length === 4 ? { kind: "set_max_payments", count: n } : SETTINGS_HELP;
  }
  // withdraw 10 fUSD to 0x...
  if (lower[0] === "withdraw") {
    const [, amount, symbol, to, address] = words;
    return words.length === 5 && AMOUNT.test(amount) && token(symbol) && lower[3] === "to" && ADDRESS.test(address)
      ? { kind: "withdraw", amount, token: token(symbol), address }
      : SETTINGS_HELP;
  }
  return null;
}
