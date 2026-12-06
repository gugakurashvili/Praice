// MCP client side of the Gateway: talks to each shop's MCP server and fetches shop keys.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { JWK } from "jose";
import { config } from "../../../packages/shared/src/config.ts";

export interface ShopInfo {
  id: string;
  name: string;
  name_ka: string;
  city: string;
  kind?: "real" | "fictional";
  site?: string;
  /** Hosts a real shop's own product photos come from (its CDN). */
  image_hosts?: string[];
  mcp: string;
}

let shopsCache: ShopInfo[] | null = null;
const jwkCache = new Map<string, JWK>();

export async function listShops(): Promise<ShopInfo[]> {
  if (shopsCache) return shopsCache;
  const res = await fetch(`${config.merchantsUrl}/shops`);
  if (!res.ok) throw new Error(`merchant directory unavailable (${res.status})`);
  shopsCache = (await res.json()) as ShopInfo[];
  return shopsCache;
}

export async function merchantKey(shopId: string): Promise<JWK> {
  const cached = jwkCache.get(shopId);
  if (cached) return cached;
  const res = await fetch(`${config.merchantsUrl}/shops/${shopId}/.well-known/jwks.json`);
  if (!res.ok) throw new Error(`no keys for shop ${shopId}`);
  const key = ((await res.json()) as { keys: JWK[] }).keys[0];
  if (!key) throw new Error(`no keys for shop ${shopId}`);
  jwkCache.set(shopId, key);
  return key;
}

export class MerchantToolError extends Error {}

/** Call one MCP tool on one shop and return its parsed JSON result. */
export async function callMerchant(shopId: string, tool: string, args: Record<string, unknown>): Promise<unknown> {
  const client = new Client({ name: "mandate-gateway", version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${config.merchantsUrl}/shops/${shopId}/mcp`));
  await client.connect(transport);
  try {
    const result = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: 15_000 });
    const content = (result.content ?? []) as Array<{ type: string; text?: string }>;
    const textOut = content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
    if (result.isError) throw new MerchantToolError(textOut || `${tool} failed at ${shopId}`);
    try {
      return JSON.parse(textOut);
    } catch {
      return { text: textOut };
    }
  } finally {
    await client.close();
  }
}

export async function merchantRest(path: string, body: unknown): Promise<{ ok: boolean; status: number; json: any }> {
  const res = await fetch(`${config.merchantsUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { ok: res.ok, status: res.status, json: await res.json().catch(() => ({})) };
}
