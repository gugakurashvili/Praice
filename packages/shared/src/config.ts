// One place for ports and URLs so every service agrees. Override with env vars.
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const env = (name: string, fallback: string): string => process.env[name] ?? fallback;

export const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
export const DATA_DIR = resolve(ROOT_DIR, env("MANDATE_DATA_DIR", "data"));

export const config = {
  gatewayPort: Number(env("GATEWAY_PORT", "4000")),
  merchantsPort: Number(env("MERCHANTS_PORT", "4100")),
  tbcMockPort: Number(env("TBC_MOCK_PORT", "4200")),
  agentPort: Number(env("AGENT_PORT", "4300")),

  gatewayUrl: env("GATEWAY_URL", "http://localhost:4000"),
  merchantsUrl: env("MERCHANTS_URL", "http://localhost:4100"),
  agentUrl: env("AGENT_URL", "http://localhost:4300"),

  // Which system pays for the "tbc" card rail:
  //   flitt    = Flitt (TBC Group) over HTTPS; the defaults below are Flitt's public TEST merchant (no real money)
  //   tbc-mock = the local TBC Checkout mock (services/tbc-mock), offline; smoke tests and `npm run demo` use it
  cardProvider: env("PAYMENT_CARD_PROVIDER", "flitt") as "flitt" | "tbc-mock",
  flittBaseUrl: env("FLITT_BASE_URL", "https://pay.flitt.com"),
  flittMerchantId: env("FLITT_MERCHANT_ID", "1549901"),
  flittSecretKey: env("FLITT_SECRET_KEY", "test"),

  // Telegram channel (optional): create a bot with @BotFather and put its token in .env. Empty = off.
  telegramBotToken: env("TELEGRAM_BOT_TOKEN", ""),

  // TBC Checkout (tPay). "mock" talks to services/tbc-mock; "sandbox" to the real bank test environment.
  tbcMode: env("PAYMENT_TBC_MODE", "mock") as "mock" | "sandbox",
  tbcBaseUrl: env("TBC_BASE_URL", "http://localhost:4200"),
  tbcApiKey: env("TBC_API_KEY", "mock-apikey"),
  tbcClientId: env("TBC_CLIENT_ID", "mock-client"),
  tbcClientSecret: env("TBC_CLIENT_SECRET", "mock-secret"),
  // The bank must reach this from the internet (e.g. a tunnel to :4000) and it must be registered in the
  // merchant dashboard. null = send no callbackUrl; the Gateway confirms every payment by polling GET /payments/{payId}.
  // The local mock always gets the Gateway's own address.
  tbcCallbackUrl:
    process.env.TBC_CALLBACK_URL ||
    (env("PAYMENT_TBC_MODE", "mock") === "mock" ? `${env("GATEWAY_URL", "http://localhost:4000")}/api/tbc/callback` : null),
  // Source IPs TBC documents for callbacks; enforced outside mock mode (the callback is re-verified anyway).
  tbcCallbackIps: env("TBC_CALLBACK_IPS", "193.104.20.44,193.104.20.45,185.52.80.44,185.52.80.45").split(",").map((s) => s.trim()),

  // TBC Exchange Rates API (display only). Needs just the developer app key (TBC_API_KEY) with Exchange Rates enabled.
  // If the key is rejected on the first host, the docs' test host is tried.
  tbcFxBaseUrl: env("TBC_FX_BASE_URL", "https://api.tbcbank.ge"),
  tbcFxFallbackUrl: env("TBC_FX_FALLBACK_URL", "https://test-api.tbcbank.ge"),

  // Solana Devnet rail (Superteam track). Devnet only: the Gateway checks the genesis hash and refuses anything else.
  // Run `npm run solana:setup` once; the rail stays off until then. The test token's price is locked per mandate from
  // TBC's USD rate, or this fallback (GEL per 1 test USD) when the rates API is not configured.
  solanaRpcUrl: env("SOLANA_RPC_URL", "https://api.devnet.solana.com"),
  solanaGelPerUsdFallback: Number(env("SOLANA_GEL_PER_USD_FALLBACK", "2.70")),

  // Dev-only attack lab: lets a visitor plant text into the FICTIONAL shops. Never applies to real shops.
  merchantsDev: env("MERCHANTS_DEV", "1") === "1",

  agentModel: env("AGENT_MODEL", "claude-sonnet-5-5"),
  firewallModel: env("FIREWALL_MODEL", "claude-sonnet-5-5"),
  firewallLlm: env("FIREWALL_LLM", "on") !== "off",

  // Shared secret between Gateway and Agent service, so only the agent service can open MCP sessions.
  agentToken: env("AGENT_GATEWAY_TOKEN", "dev-agent-token"),
};
