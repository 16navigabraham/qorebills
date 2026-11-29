import { getAddress, zeroAddress } from "viem";

// Tokens the agent knows by name. fUSD is the QoreChain Fest test dollar (testnet).
export const DEFAULT_TOKENS = [
  { symbol: "QOR", address: zeroAddress, decimals: 18 },
  { symbol: "fUSD", address: "0x97143B771D34ddb9130b807b135Ae675A5a963CA", decimals: 6 },
];

function required(env, name) {
  const value = env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}. See .env.example.`);
  return value;
}

/** Meta's Muse Spark reads free-form messages when META_API_KEY is set; without it, typed commands only. */
export function llmConfig(env = process.env) {
  const apiKey = env.META_API_KEY?.trim();
  return apiKey ? { apiKey, model: env.META_MODEL?.trim() || "muse-spark-1.1" } : null;
}

export function loadConfig(env = process.env) {
  const tokens = env.TOKENS ? JSON.parse(env.TOKENS) : DEFAULT_TOKENS;
  // Optional: the operator's Telegram id, told when the agent's main key needs gas.
  const adminTelegramId = (env.ADMIN_TELEGRAM_ID || env.OWNER_TELEGRAM_ID || "").trim() || null;
  if (adminTelegramId && !/^\d+$/.test(adminTelegramId)) throw new Error("ADMIN_TELEGRAM_ID must be a numeric Telegram user id.");
  return {
    evmRpcUrl: env.QORE_EVM_RPC || "https://evm-testnet.qore.host",
    restUrl: env.QORE_REST || "https://api-testnet.qore.host",
    evmChainId: Number(env.EVM_CHAIN_ID || 9800),
    cosmosChainId: env.COSMOS_CHAIN_ID || "qorechain-diana",
    factoryAddress: getAddress(required(env, "FACTORY_ADDRESS")),
    stateFile: env.STATE_FILE || "data/state.json",
    rpcUrl: env.QORE_RPC || "https://rpc-testnet.qore.host",
    // The agent's own key: created on first start and kept in this file (mode 600).
    agentKeyFile: env.AGENT_KEY_FILE || "data/agent.mnemonic",
    telegramToken: required(env, "TELEGRAM_BOT_TOKEN"),
    adminTelegramId,
    maxUsers: Number(env.MAX_USERS || 50),
    publicUrl: required(env, "PUBLIC_URL").replace(/\/+$/, ""),
    port: Number(env.PORT || 8787),
    llm: llmConfig(env),
    approvalMinutes: Number(env.APPROVAL_MINUTES || 30),
    tokens: tokens.map((t) => ({ ...t, address: getAddress(t.address) })),
  };
}
