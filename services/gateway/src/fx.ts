// Live GEL exchange rates from TBC Bank's Exchange Rates API (developers.tbcbank.ge).
//   GET {base}/v1/exchange-rates/commercial?currency=USD,EUR   header: apikey (developer app key only)
//   -> { base: "GEL", commercialRatesList: [{ currency: "USD", buy: 2.68, sell: 2.72 }, ...] }
// Display only: payments are always in GEL. If the bank can't be reached we show nothing; we never invent a rate.
import { config } from "../../../packages/shared/src/config.ts";

export interface FxRates {
  source: "TBC commercial";
  host: string;
  base: "GEL";
  rates: Record<string, { buy: number; sell: number }>;
  fetched_at: string;
}

const TTL_MS = 10 * 60_000;
const FAIL_TTL_MS = 60_000;
let cache: { value: FxRates | null; until: number } | null = null;
let inflight: Promise<FxRates | null> | null = null;

async function fetchFrom(base: string): Promise<{ status: number; value: FxRates | null }> {
  const url = new URL("/v1/exchange-rates/commercial", base);
  url.searchParams.set("currency", "USD,EUR");
  const res = await fetch(url, { headers: { apikey: config.tbcApiKey, accept: "application/json" }, signal: AbortSignal.timeout(8_000) });
  if (!res.ok) return { status: res.status, value: null };
  const body = (await res.json()) as { base?: string; commercialRatesList?: Array<{ currency: string; buy: number; sell: number }> };
  const rates: FxRates["rates"] = {};
  for (const r of body.commercialRatesList ?? []) {
    if (typeof r.currency === "string" && Number(r.buy) > 0 && Number(r.sell) > 0) rates[r.currency] = { buy: Number(r.buy), sell: Number(r.sell) };
  }
  if (body.base !== "GEL" || !rates.USD) return { status: 502, value: null };
  return { status: 200, value: { source: "TBC commercial", host: url.host, base: "GEL", rates, fetched_at: new Date().toISOString() } };
}

async function load(): Promise<FxRates | null> {
  const key = config.tbcApiKey;
  if (!key || key === "mock-apikey") return null; // no real developer key configured
  const bases = [config.tbcFxBaseUrl, ...(config.tbcFxBaseUrl === config.tbcFxFallbackUrl ? [] : [config.tbcFxFallbackUrl])];
  for (const base of bases) {
    try {
      const { status, value } = await fetchFrom(base);
      if (value) return value;
      // 401/403/404: the key may be registered for the other environment, so try the next host.
      if (![401, 403, 404].includes(status)) {
        console.warn(`[gateway] TBC exchange rates: HTTP ${status} from ${new URL(base).host}`);
        return null;
      }
    } catch (e) {
      console.warn(`[gateway] TBC exchange rates unreachable at ${base}: ${(e as Error).message}`);
    }
  }
  console.warn("[gateway] TBC exchange rates: the API key was not accepted (check that Exchange Rates is enabled on the app)");
  return null;
}

export async function getRates(): Promise<FxRates | null> {
  if (cache && Date.now() < cache.until) return cache.value;
  inflight ??= load().finally(() => (inflight = null));
  const value = await inflight;
  cache = { value, until: Date.now() + (value ? TTL_MS : FAIL_TTL_MS) };
  return value;
}
