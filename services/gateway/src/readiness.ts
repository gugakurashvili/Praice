// Agent-readiness checker (/merchants.html): paste a shop's product URL, get a checklist and a level.
//   0 "იკითხება"                    HTTPS, robots.txt lets the product page be read, a sitemap is listed
//   1 "AI-სთვის გასაგები"            schema.org Product JSON-LD with a price (+ availability, image, same price as shown, llms.txt)
//   2 "აგენტისთვის მზად"             ES256 key at /.well-known/jwks.json, MCP server with search_products, get_product, create_checkout
//   3 "Praice-თან დაკავშირებული"     create_checkout returns a valid cart-mandate+jws, /complete refuses a Payment Mandate we forged
// The Gateway fetches URLs typed by strangers, so every request goes through `SafeFetcher`: HTTPS only, every resolved
// address checked (no private, loopback or link-local IPs; only our own merchants service is allowlisted), a small
// request budget, 1 s between requests, 15 s timeout, 2 MB cap, robots.txt respected. Results are cached for 10 minutes.
// It reads and creates at most one checkout session (only at level 2+); it never pays.
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import { exportJWK, generateKeyPair, type JWK } from "jose";
import { config } from "../../../packages/shared/src/config.ts";
import { hashObject, signJws, verifyJws } from "../../../packages/shared/src/crypto.ts";
import { JWS_TYP } from "../../../packages/shared/src/types.ts";
import { robotsDisallow, USER_AGENT } from "../../merchants/src/realCatalog.ts";
import { GatewayError } from "./core.ts";

// ------------------------------------------------------------------------------------------- types
export type CheckStatus = "pass" | "fail" | "warn" | "skip";
export interface Check {
  id: string;
  level: 0 | 1 | 2 | 3;
  /** Required checks decide the level; the others are advice. */
  required: boolean;
  status: CheckStatus;
  label: string;
  detail: string;
}
export interface ReadinessReport {
  url: string;
  shop_root: string;
  level: -1 | 0 | 1 | 2 | 3;
  level_name: string;
  checks: Check[];
  requests: number;
  checked_at: string;
  cached: boolean;
  demo_shop: boolean;
}

export const LEVEL_NAMES: Record<string, string> = {
  "-1": "ჯერ არ იკითხება",
  "0": "იკითხება",
  "1": "AI-სთვის გასაგები",
  "2": "აგენტისთვის მზად",
  "3": "Praice-თან დაკავშირებული",
};

const MAX_REQUESTS_EXTERNAL = 8; // robots, page (+ a redirect), llms.txt, jwks, MCP; level 3 adds checkout + complete
const MAX_REQUESTS_OWN = 12;
const GAP_MS = 1000;
const TIMEOUT_MS = 15_000;
const MAX_BYTES = 2 * 1024 * 1024;
const CACHE_MS = 10 * 60_000;
const MAX_REDIRECTS = 3;

// ------------------------------------------------------------------------------------------- IP rules
const blocked = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of [
  ["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8], ["2001:db8::", 32], ["100::", 64],
] as const) blocked.addSubnet(net, prefix, "ipv6");

/** True for addresses a public shop can never have: private, loopback, link-local, multicast, reserved. */
export function isBlockedIp(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) return blocked.check(ip, "ipv4");
  if (v !== 6) return true;
  const lower = ip.toLowerCase();
  // IPv4 inside IPv6 (::ffff:10.0.0.1, NAT64 64:ff9b::10.0.0.1, ::ffff:a00:1): judge the embedded IPv4 address.
  const embedded = /^(?:::ffff:|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/.exec(lower)?.[1];
  if (embedded) return blocked.check(embedded, "ipv4");
  const hex = /^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (hex) {
    const n = (parseInt(hex[1]!, 16) << 16) | parseInt(hex[2]!, 16);
    return blocked.check([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join("."), "ipv4");
  }
  return blocked.check(ip, "ipv6");
}

const ownOrigin = () => new URL(config.merchantsUrl).origin;

/** Refuses anything but https to a public host (our own merchants service is the one exception). */
export function vetUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new GatewayError("READINESS_BAD_URL", "ბმული ვერ წავიკითხე: ჩასვი სრული მისამართი, https://-ით");
  }
  if (u.origin === ownOrigin()) return u;
  if (u.protocol !== "https:") throw new GatewayError("READINESS_BAD_URL", "მხოლოდ https:// მისამართები მოწმდება");
  if (u.username || u.password) throw new GatewayError("READINESS_BAD_URL", "მისამართი მომხმარებლის სახელს ან პაროლს არ უნდა შეიცავდეს");
  if (u.port && u.port !== "443") throw new GatewayError("READINESS_BAD_URL", "მხოლოდ სტანდარტული https პორტი (443)");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && isBlockedIp(host)) throw new GatewayError("READINESS_BLOCKED", "ეს მისამართი შიდა ქსელისაა და არ მოწმდება");
  if (/^(localhost|.*\.localhost|.*\.local|.*\.internal)$/i.test(host)) throw new GatewayError("READINESS_BLOCKED", "ეს მისამართი შიდა ქსელისაა და არ მოწმდება");
  return u;
}

// ------------------------------------------------------------------------------------------- safe fetcher
export interface FetchResult {
  status: number;
  type: string;
  body: string;
  url: string;
  location?: string;
}

/** One check's HTTP client: request budget, spacing, every resolved IP vetted at connect time (no DNS rebinding). */
export class SafeFetcher {
  requests = 0;
  private last = 0;
  private max: number;

  constructor(max: number) {
    this.max = max;
  }

  get left(): number {
    return this.max - this.requests;
  }

  async request(raw: string, opts: { method?: "GET" | "POST"; body?: string; headers?: Record<string, string>; follow?: boolean } = {}): Promise<FetchResult> {
    let url = vetUrl(raw);
    const startedOwn = url.origin === ownOrigin();
    for (let hop = 0; ; hop++) {
      const r = await this.once(url, opts);
      const redirect = r.status >= 300 && r.status < 400 && r.location;
      if (!redirect || !opts.follow || hop >= MAX_REDIRECTS || opts.method === "POST") return r;
      url = vetUrl(new URL(r.location!, url).href);
      // The allowlist is for checking our own demo shops, never a door into them from someone else's redirect.
      if (!startedOwn && url.origin === ownOrigin()) throw new GatewayError("READINESS_BLOCKED", "ეს მისამართი შიდა ქსელისაა და არ მოწმდება");
    }
  }

  private async once(url: URL, opts: { method?: "GET" | "POST"; body?: string; headers?: Record<string, string> }): Promise<FetchResult> {
    if (this.requests >= this.max) throw new GatewayError("READINESS_BUDGET", "request budget used up");
    const wait = this.last + GAP_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.requests++;
    this.last = Date.now();
    const own = url.origin === ownOrigin();
    const lookup = (hostname: string, o: { all?: boolean }, cb: (err: Error | null, address: string | LookupAddress[], family?: number) => void) =>
      dnsLookup(hostname, { all: true }, (err, addrs) => {
        if (err) return cb(err, "");
        if (!own && (!addrs.length || addrs.some((a) => isBlockedIp(a.address)))) return cb(new GatewayError("READINESS_BLOCKED", "ეს მისამართი შიდა ქსელისაა და არ მოწმდება"), "");
        if (o.all) cb(null, addrs);
        else cb(null, addrs[0]!.address, addrs[0]!.family);
      });
    const lib = url.protocol === "https:" ? https : http;
    return new Promise<FetchResult>((resolve, reject) => {
      const req = lib.request(
        url,
        {
          method: opts.method ?? "GET",
          headers: { "user-agent": USER_AGENT, accept: "*/*", ...(opts.body ? { "content-length": Buffer.byteLength(opts.body) } : {}), ...opts.headers },
          lookup: lookup as never,
          timeout: TIMEOUT_MS,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (c: Buffer) => {
            size += c.length;
            if (size > MAX_BYTES) {
              req.destroy(new GatewayError("READINESS_TOO_BIG", "პასუხი 2 MB-ზე დიდია"));
              return;
            }
            chunks.push(c);
          });
          res.on("end", () =>
            resolve({
              status: res.statusCode ?? 0,
              type: String(res.headers["content-type"] ?? ""),
              body: Buffer.concat(chunks).toString("utf8"),
              url: url.href,
              location: typeof res.headers.location === "string" ? res.headers.location : undefined,
            }),
          );
          res.on("error", reject);
        },
      );
      req.on("timeout", () => req.destroy(new GatewayError("READINESS_TIMEOUT", "საიტმა 15 წამში არ უპასუხა")));
      req.on("error", reject);
      req.end(opts.body);
    });
  }
}

// ------------------------------------------------------------------------------------------- pure analysis
export function analyzeRobots(text: string | null, path: string): { allowed: boolean; sitemaps: string[] } {
  if (text === null) return { allowed: true, sitemaps: [] };
  const rules = robotsDisallow(text);
  const sitemaps = [...text.matchAll(/^\s*sitemap:\s*(\S+)/gim)].map((m) => m[1]!);
  return { allowed: !rules.some((r) => r.test(path)), sitemaps };
}

export interface PageFacts {
  jsonld: { name: string; sku: string | null; price: number | null; currency: string | null; availability: string | null; image: boolean } | null;
  shownPrice: number | null;
}

const num = (v: unknown) => {
  const n = Number(String(v ?? "").replace(/\s/g, "").replace(",", "."));
  return Number.isFinite(n) && n > 0 ? n : null;
};

/** schema.org Product JSON-LD and the price a person sees (page title first, as the real Georgian shops put the sale price there). */
export function analyzeProductPage(html: string): PageFacts {
  let product: any = null;
  for (const m of html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const j = JSON.parse(m[1]!);
      const items = (Array.isArray(j) ? j : j["@graph"] ?? [j]) as any[];
      product = items.find((x) => x && (x["@type"] === "Product" || (Array.isArray(x["@type"]) && x["@type"].includes("Product")))) ?? product;
    } catch {
      /* a broken block is the same as none */
    }
  }
  const offers = product ? (Array.isArray(product.offers) ? product.offers[0] : product.offers) : null;
  const jsonld = product
    ? {
        name: String(product.name ?? "").slice(0, 160),
        sku: product.sku ? String(product.sku) : null,
        price: num(offers?.price ?? offers?.lowPrice),
        currency: offers?.priceCurrency ? String(offers.priceCurrency) : null,
        availability: offers?.availability ? String(offers.availability).replace(/^https?:\/\/schema\.org\//, "") : null,
        image: Boolean(product.image),
      }
    : null;
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "";
  const PRICE = /(\d[\d\s]{0,6}(?:[.,]\d{1,2})?)\s*(?:₾|ლარ|GEL)/;
  let shownPrice = num(PRICE.exec(title)?.[1]);
  if (shownPrice === null) {
    const body = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ");
    const all = [...body.matchAll(new RegExp(PRICE.source, "g"))].map((m) => num(m[1])).filter((x): x is number => x !== null);
    // The JSON-LD price shown anywhere on the page counts; otherwise report the first price we found.
    shownPrice = jsonld?.price && all.some((x) => Math.abs(x - jsonld.price!) < 0.01) ? jsonld.price : all[0] ?? null;
  }
  return { jsonld, shownPrice };
}

export function analyzeJwks(text: string | null): { es256: boolean; kids: string[] } {
  try {
    const keys = (JSON.parse(text ?? "") as { keys?: JWK[] }).keys ?? [];
    const ok = keys.filter((k) => k.kty === "EC" && k.crv === "P-256" && (!k.alg || k.alg === "ES256") && !("d" in k));
    return { es256: ok.length > 0, kids: ok.map((k) => String(k.kid ?? "")) };
  } catch {
    return { es256: false, kids: [] };
  }
}

/** MCP over Streamable HTTP may answer as JSON or as one SSE event. */
export function mcpResult(body: string): any {
  const text = body.trim().startsWith("{") ? body : (/^data:\s*(\{.*\})\s*$/m.exec(body)?.[1] ?? "");
  try {
    return (JSON.parse(text) as { result?: unknown }).result ?? null;
  } catch {
    return null;
  }
}

export const AGENT_TOOLS = ["search_products", "get_product", "create_checkout"] as const;

/** The highest level whose required checks (and every lower level's) all pass. */
export function levelOf(checks: Check[]): ReadinessReport["level"] {
  let level: ReadinessReport["level"] = -1;
  for (const l of [0, 1, 2, 3] as const) {
    const req = checks.filter((c) => c.level === l && c.required);
    if (!req.length || req.some((c) => c.status !== "pass")) break;
    level = l;
  }
  return level;
}

// ------------------------------------------------------------------------------------------- the check
const cache = new Map<string, { at: number; report: ReadinessReport }>();
const running = new Set<string>();

export async function checkReadiness(raw: string): Promise<ReadinessReport> {
  const url = vetUrl(raw);
  url.hash = "";
  const key = url.href;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return { ...hit.report, cached: true };
  if (running.has(url.host)) throw new GatewayError("READINESS_BUSY", "ეს საიტი ახლა მოწმდება, სცადე რამდენიმე წამში");
  if (running.size >= 3) throw new GatewayError("READINESS_BUSY", "ახლა რამდენიმე შემოწმება მიმდინარეობს, სცადე ცოტა ხანში");
  running.add(url.host);
  try {
    const report = await runChecks(url);
    if (cache.size > 200) cache.clear();
    cache.set(key, { at: Date.now(), report });
    return report;
  } finally {
    running.delete(url.host);
  }
}

async function runChecks(url: URL): Promise<ReadinessReport> {
  const own = url.origin === ownOrigin();
  const f = new SafeFetcher(own ? MAX_REQUESTS_OWN : MAX_REQUESTS_EXTERNAL);
  // Our merchants service hosts several demo shops, each under /shops/<id>/; a real shop is its own site.
  const shopId = own ? /^\/shops\/([\w-]+)\//.exec(url.pathname)?.[1] : undefined;
  const root = shopId ? `${url.origin}/shops/${shopId}/` : `${url.origin}/`;
  const checks: Check[] = [];
  const add = (c: Check) => checks.push(c);
  const get = async (u: string, follow = true) => {
    try {
      return await f.request(u, { follow });
    } catch (e) {
      if (e instanceof GatewayError && e.code === "READINESS_BLOCKED") throw e;
      return null;
    }
  };

  // ---- level 0
  add({ id: "https", level: 0, required: true, status: url.protocol === "https:" || own ? "pass" : "fail", label: "HTTPS", detail: own ? "ლოკალური დემო მაღაზია (გამონაკლისი)" : "კავშირი დაცულია" });
  const robotsRes = await get(`${url.origin}/robots.txt`);
  const robotsText = robotsRes && robotsRes.status === 200 && !/html/i.test(robotsRes.type) ? robotsRes.body : null;
  const robots = analyzeRobots(robotsText, url.pathname);
  add({
    id: "robots",
    level: 0,
    required: true,
    status: robots.allowed ? "pass" : "fail",
    label: "robots.txt უშვებს პროდუქტის გვერდს",
    detail: robotsText === null ? "robots.txt არ არის: ყველაფერი დაშვებულად ითვლება" : robots.allowed ? "პროდუქტის გვერდი დაშვებულია" : "robots.txt ამ გვერდის წაკითხვას კრძალავს, ამიტომ არ გავხსენით",
  });
  add({
    id: "sitemap",
    level: 0,
    required: false,
    status: robots.sitemaps.length ? "pass" : "warn",
    label: "Sitemap",
    detail: robots.sitemaps.length ? `robots.txt-ში მითითებულია ${robots.sitemaps.length}` : "robots.txt-ში sitemap არ არის მითითებული",
  });

  let page: PageFacts | null = null;
  if (robots.allowed) {
    const res = await get(url.href);
    const ok = Boolean(res && res.status === 200 && /html/i.test(res.type));
    add({ id: "page", level: 0, required: true, status: ok ? "pass" : "fail", label: "პროდუქტის გვერდი იხსნება", detail: ok ? "HTML გვერდი მიღებულია" : res ? `პასუხი: HTTP ${res.status}` : "საიტმა არ უპასუხა" });
    if (ok) page = analyzeProductPage(res!.body);
  }

  // ---- level 1
  const ld = page?.jsonld ?? null;
  add({
    id: "jsonld",
    level: 1,
    required: true,
    status: ld?.price ? "pass" : page ? "fail" : "skip",
    label: "Product JSON-LD ფასით",
    detail: ld?.price ? `«${ld.name || "უსახელო"}» · ${ld.price} ${ld.currency ?? ""}`.trim() : ld ? "Product არის, მაგრამ ფასი (offers.price) აკლია" : page ? "გვერდზე schema.org Product მონაცემები ვერ ვიპოვეთ" : "გვერდი ვერ წავიკითხეთ",
  });
  if (ld) {
    add({ id: "name", level: 1, required: false, status: ld.name.trim() ? "pass" : "warn", label: "პროდუქტის სახელი", detail: ld.name.trim() ? "name მითითებულია" : "name ცარიელია: აგენტი სახელს გვერდის სათაურიდან გამოიცნობს" });
    add({ id: "availability", level: 1, required: false, status: ld.availability ? "pass" : "warn", label: "მარაგის სტატუსი", detail: ld.availability ?? "offers.availability აკლია" });
    add({ id: "image", level: 1, required: false, status: ld.image ? "pass" : "warn", label: "ფოტო", detail: ld.image ? "image მითითებულია" : "image აკლია" });
  }
  if (ld?.price) {
    const same = page!.shownPrice !== null && Math.abs(page!.shownPrice - ld.price) < 0.01;
    add({
      id: "price_match",
      level: 1,
      required: false,
      status: page!.shownPrice === null ? "warn" : same ? "pass" : "warn",
      label: "JSON-LD ფასი = ნაჩვენები ფასი",
      detail: page!.shownPrice === null ? "გვერდზე ნაჩვენები ფასი ვერ ამოვიცანით" : same ? `${ld.price} ორივეგან` : `JSON-LD: ${ld.price}, გვერდზე: ${page!.shownPrice} (შესაძლოა ფასდაკლება)`,
    });
  }
  const llmsPath = new URL("llms.txt", root);
  if (analyzeRobots(robotsText, llmsPath.pathname).allowed) {
    const res = await get(llmsPath.href, false);
    const ok = Boolean(res && res.status === 200 && !/html/i.test(res.type) && res.body.trim().length > 0);
    add({ id: "llms", level: 1, required: false, status: ok ? "pass" : "warn", label: "llms.txt", detail: ok ? `არის: «${res!.body.trim().split("\n")[0]!.replace(/^#\s*/, "").slice(0, 80)}»` : "არ არის (AI ასისტენტებისთვის განკუთვნილი მოკლე აღწერა)" });
  }

  // ---- level 2
  const jwksRes = await get(new URL(".well-known/jwks.json", root).href, false);
  const jwks = analyzeJwks(jwksRes?.status === 200 ? jwksRes.body : null);
  add({ id: "jwks", level: 2, required: true, status: jwks.es256 ? "pass" : "fail", label: "ES256 გასაღები (/.well-known/jwks.json)", detail: jwks.es256 ? `გასაღები: ${jwks.kids.join(", ") || "უსახელო"}` : "საჯარო ხელმოწერის გასაღები ვერ ვიპოვეთ" });
  const mcpUrl = new URL("mcp", root).href;
  const rpc = async (method: string, params?: unknown) => {
    try {
      const r = await f.request(mcpUrl, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
      });
      return r.status === 200 ? mcpResult(r.body) : null;
    } catch (e) {
      if (e instanceof GatewayError && e.code === "READINESS_BLOCKED") throw e;
      return null;
    }
  };
  const tools = ((await rpc("tools/list"))?.tools ?? []) as Array<{ name: string }>;
  const missing = AGENT_TOOLS.filter((t) => !tools.some((x) => x.name === t));
  add({
    id: "mcp",
    level: 2,
    required: true,
    status: missing.length === 0 ? "pass" : "fail",
    label: "MCP სერვერი (search_products, get_product, create_checkout)",
    detail: tools.length === 0 ? `MCP სერვერი ვერ ვიპოვეთ (${mcpUrl})` : missing.length ? `აკლია: ${missing.join(", ")}` : "სამივე ხელსაწყო არის",
  });

  // ---- level 3: only for a shop that already passed level 2 (and only with budget left)
  const l3: Check[] = [
    { id: "cart_jws", level: 3, required: true, status: "skip", label: "ხელმოწერილი კალათა (cart-mandate+jws)", detail: "მოწმდება მხოლოდ მე-2 დონის შემდეგ" },
    { id: "complete_refuses", level: 3, required: true, status: "skip", label: "/complete უარყოფს ყალბ Payment Mandate-ს", detail: "მოწმდება მხოლოდ მე-2 დონის შემდეგ" },
  ];
  if (jwks.es256 && missing.length === 0 && f.left >= 2) {
    const [cartCheck, completeCheck] = l3 as [Check, Check];
    let productId = ld?.sku ?? null;
    if (!productId && f.left >= 3) {
      const found = await rpc("tools/call", { name: "search_products", arguments: { query: ld?.name ?? "" } });
      try {
        productId = JSON.parse(found?.content?.[0]?.text ?? "{}").results?.[0]?.product_id ?? null;
      } catch {
        productId = null;
      }
    }
    const created = productId ? await rpc("tools/call", { name: "create_checkout", arguments: { items: [{ product_id: productId, quantity: 1 }], shipping: "standard" } }) : null;
    let cart: any = null;
    try {
      const out = JSON.parse(created?.content?.[0]?.text ?? "{}");
      const jwk = JSON.parse(jwksRes!.body).keys.find((k: JWK) => k.kty === "EC" && k.crv === "P-256");
      cart = await verifyJws(String(out.cart_mandate_jws ?? ""), jwk, JWS_TYP.cart);
      const sum = (cart.lines ?? []).reduce((s: number, l: any) => s + Number(l.line_total_tetri), 0) + Number(cart.shipping_tetri ?? 0);
      cartCheck.status = cart.checkout_id && cart.merchant_id && sum === cart.total_tetri ? "pass" : "fail";
      cartCheck.detail = cartCheck.status === "pass" ? `ხელმოწერა სწორია · ${cart.total_tetri / 100} ₾ · ${cart.checkout_id}` : "ხელმოწერა სწორია, მაგრამ ჯამი არ ემთხვევა";
    } catch (e) {
      cartCheck.status = "fail";
      cartCheck.detail = productId ? `ხელმოწერილი კალათა ვერ მივიღეთ ან ვერ შემოწმდა (${(e as Error).message.slice(0, 80)})` : "პროდუქტის id ვერ ვიპოვეთ (JSON-LD sku ან search_products)";
    }
    if (cart?.checkout_id && f.left >= 1) {
      // A Payment Mandate for THIS cart, but signed by a key nobody trusts: a ready shop must refuse it.
      const { privateKey, publicKey } = await generateKeyPair("ES256", { extractable: true });
      const forged = await signJws(
        {
          type: "payment_mandate",
          payment_mandate_id: "pm_readiness_probe",
          intent_mandate_id: "readiness-probe",
          cart_hash: hashObject(cart),
          checkout_id: cart.checkout_id,
          merchant_id: cart.merchant_id,
          amount_tetri: cart.total_tetri,
          currency: "GEL",
          rail: "tbc",
          approved_by: "policy",
          issued_at: new Date().toISOString(),
        },
        { kid: "readiness-probe-untrusted", privateKey, publicJwk: await exportJWK(publicKey) },
        JWS_TYP.payment,
      );
      try {
        const r = await f.request(new URL(`checkouts/${encodeURIComponent(cart.checkout_id)}/complete`, root).href, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ payment_mandate_jws: forged, payment_ref: "readiness-probe" }),
        });
        completeCheck.status = r.status >= 400 && r.status < 500 ? "pass" : "fail";
        completeCheck.detail = completeCheck.status === "pass" ? `უარყო (HTTP ${r.status}): შეკვეთა არ შეიქმნა` : r.status < 300 ? "მიიღო ყალბი Payment Mandate: შეკვეთა შეიქმნა" : `მოულოდნელი პასუხი: HTTP ${r.status}`;
      } catch {
        completeCheck.status = "fail";
        completeCheck.detail = "/complete-მა არ უპასუხა";
      }
    }
  }
  checks.push(...l3);

  const level = levelOf(checks);
  return {
    url: url.href,
    shop_root: root,
    level,
    level_name: LEVEL_NAMES[String(level)]!,
    checks,
    requests: f.requests,
    checked_at: new Date().toISOString(),
    cached: false,
    demo_shop: own,
  };
}
