// Agent-readiness checker: page analysis on saved (trimmed) shop pages, and the guards for URLs typed by strangers.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { config } from "../packages/shared/src/config.ts";
import { analyzeJwks, analyzeProductPage, analyzeRobots, isBlockedIp, levelOf, mcpResult, vetUrl, type Check } from "../services/gateway/src/readiness.ts";

const fixture = (name: string) => readFileSync(join(import.meta.dirname, "fixtures", "readiness", name), "utf8");

describe("product page analysis", () => {
  it("Megatechnica: JSON-LD price matches the title price; name and image are missing", () => {
    const f = analyzeProductPage(fixture("megatechnica-product.html"));
    expect(f.jsonld).toMatchObject({ price: 49, currency: "GEL", availability: "InStock", image: false, name: "", sku: "21080" });
    expect(f.shownPrice).toBe(49);
  });

  it("iSpace: JSON-LD with price, image and availability", () => {
    const f = analyzeProductPage(fixture("ispace-product.html"));
    expect(f.jsonld).toMatchObject({ price: 149, currency: "GEL", availability: "InStock", image: true });
    expect(f.shownPrice).toBe(149);
  });

  it("a page without structured data fails the JSON-LD check, but its shown price is still read", () => {
    const f = analyzeProductPage(fixture("no-jsonld.html"));
    expect(f.jsonld).toBeNull();
    expect(f.shownPrice).toBe(89);
  });

  it("ignores broken JSON-LD blocks", () => {
    expect(analyzeProductPage(`<script type="application/ld+json">{"@type":"Product",</script>`).jsonld).toBeNull();
  });
});

describe("robots, keys, MCP, levels", () => {
  it("reads Disallow rules and sitemaps", () => {
    const r = "User-agent: *\nDisallow: /checkout\nDisallow: /*?sort=\nSitemap: https://shop.ge/sitemap.xml\n";
    expect(analyzeRobots(r, "/product/1")).toEqual({ allowed: true, sitemaps: ["https://shop.ge/sitemap.xml"] });
    expect(analyzeRobots(r, "/checkout/x").allowed).toBe(false);
    expect(analyzeRobots(null, "/anything")).toEqual({ allowed: true, sitemaps: [] });
  });

  it("accepts only public ES256 keys", () => {
    expect(analyzeJwks(JSON.stringify({ keys: [{ kty: "EC", crv: "P-256", x: "a", y: "b", kid: "shop", alg: "ES256" }] }))).toEqual({ es256: true, kids: ["shop"] });
    expect(analyzeJwks(JSON.stringify({ keys: [{ kty: "EC", crv: "P-256", x: "a", y: "b", d: "secret" }] })).es256).toBe(false);
    expect(analyzeJwks(JSON.stringify({ keys: [{ kty: "RSA", n: "a", e: "AQAB" }] })).es256).toBe(false);
    expect(analyzeJwks("<html>")).toEqual({ es256: false, kids: [] });
  });

  it("reads MCP answers as JSON or SSE", () => {
    expect(mcpResult('{"jsonrpc":"2.0","id":1,"result":{"tools":[]}}')).toEqual({ tools: [] });
    expect(mcpResult('event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"ok":1}}\n\n')).toEqual({ ok: 1 });
    expect(mcpResult("<html>")).toBeNull();
  });

  it("a level needs all its required checks and every lower level's", () => {
    const c = (level: Check["level"], status: Check["status"], required = true): Check => ({ id: `${level}${status}`, level, required, status, label: "", detail: "" });
    expect(levelOf([c(0, "pass"), c(1, "pass"), c(1, "warn", false), c(2, "fail")])).toBe(1);
    expect(levelOf([c(0, "fail"), c(1, "pass")])).toBe(-1);
    expect(levelOf([c(0, "pass"), c(1, "fail"), c(2, "pass")])).toBe(0);
    expect(levelOf([c(0, "pass"), c(1, "pass"), c(2, "pass"), c(3, "pass")])).toBe(3);
  });
});

describe("URL guard (the Gateway fetches what strangers type)", () => {
  it("blocks private, loopback, link-local and mapped addresses", () => {
    for (const ip of ["10.0.0.1", "127.0.0.1", "169.254.169.254", "172.20.1.1", "192.168.1.1", "100.64.0.1", "0.0.0.0", "::1", "::", "fe80::1", "fd00::1", "::ffff:10.0.0.1", "::ffff:a00:1", "64:ff9b::7f00:1"]) {
      expect(isBlockedIp(ip), ip).toBe(true);
    }
    for (const ip of ["8.8.8.8", "104.18.0.1", "2a00:1450:4001::1"]) expect(isBlockedIp(ip), ip).toBe(false);
  });

  it("refuses non-https, internal hosts, odd ports and credentials", () => {
    for (const u of ["http://localhost:4000", "https://10.0.0.1/p", "https://localhost/p", "https://[::1]/p", "http://shop.ge/p", "https://shop.ge:8443/p", "https://u:p@shop.ge/p", "https://2130706433/", "ftp://shop.ge/", "not a url"]) {
      expect(() => vetUrl(u), u).toThrow();
    }
    expect(vetUrl("https://ispace.ge/product/x").host).toBe("ispace.ge");
    // The one exception: our own demo shops, so VoltShop can show level 3.
    expect(vetUrl(`${config.merchantsUrl}/shops/voltshop/p/vs-bag-156`).pathname).toBe("/shops/voltshop/p/vs-bag-156");
  });
});
