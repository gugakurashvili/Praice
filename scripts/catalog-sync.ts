// Snapshot real product data from the Flitt partner shops (read-only, polite): `npm run catalog:sync`.
// Reads each shop's product sitemap, picks product pages in our categories, fetches them one at a time
// (2 s apart, robots.txt respected); shops with a `listing` are read from a few of their category pages instead and writes services/merchants/catalog/<shop>.json.
// The app then runs from the snapshot; only a single product's price is re-checked live, when the agent opens it.
//   npm run catalog:sync -- --per-category 4   (default 4 per category per shop)
//   npm run catalog:sync -- --shop pharmadepot,gpc   (only these shops; the other snapshots stay as they are)
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ROOT_DIR } from "../packages/shared/src/config.ts";
import type { Category } from "../packages/shared/src/types.ts";
import { categoryFor, categoryForUrl, parseProductPage, REAL_SHOP_SOURCES, robotsDisallow, USER_AGENT, type CatalogSnapshot, type ListedProduct } from "../services/merchants/src/realCatalog.ts";

const arg = (name: string, d: number) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? Number(process.argv[i + 1]) : d;
};
const PER_CATEGORY = arg("--per-category", 4);
const DELAY_MS = 2000;
const OUT = resolve(ROOT_DIR, "services/merchants/catalog");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const get = async (url: string) => {
  const res = await fetch(url, { headers: { "user-agent": USER_AGENT, accept: "text/html,application/xml" }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
};

const shopArg = process.argv.indexOf("--shop");
const only = shopArg > 0 ? new Set(process.argv[shopArg + 1]!.split(",")) : null;

mkdirSync(OUT, { recursive: true });
for (const src of REAL_SHOP_SOURCES.filter((s) => !only || only.has(s.id))) {
  console.log(`\n${src.name} (${src.site})`);
  const disallow = robotsDisallow(await get(`${src.site}/robots.txt`));
  const allowed = (u: string) => {
    const path = u.slice(new URL(u).origin.length);
    return !disallow.some((re) => re.test(path));
  };
  if (src.listing) {
    // Category pages: each lists ~24 products with price and stock. Picks alternate between the pages of a category.
    const byCat = new Map<Category, ListedProduct[][]>();
    for (const page of src.listing.pages) {
      const url = new URL(page.path, src.site).href;
      if (!allowed(url)) {
        console.log(`  · ${page.path} is closed to robots, skipped`);
        continue;
      }
      await sleep(DELAY_MS);
      try {
        const items = src.listing.parse(await get(url), src.site).filter((p) => p.in_stock);
        console.log(`  ${decodeURI(page.path)}: ${items.length} in stock`);
        byCat.set(page.category, [...(byCat.get(page.category) ?? []), items]);
      } catch (e) {
        console.log(`  · skipped ${page.path} (${(e as Error).message})`);
      }
    }
    const products: CatalogSnapshot["products"] = [];
    const seen = new Set<string>();
    for (const [category, lists] of byCat) {
      let kept = 0;
      for (let i = 0; kept < PER_CATEGORY && lists.some((l) => l[i]); i++) {
        for (const l of lists) {
          const p = l[i];
          if (!p || kept >= PER_CATEGORY || seen.has(p.id)) continue;
          seen.add(p.id);
          products.push({ id: p.id, url: p.url, category, title: p.name, price_gel: p.price_gel, image_url: p.image_url, description: p.description, checked_at: new Date().toISOString() });
          kept++;
          console.log(`  ✓ ${category.padEnd(11)} ${String(p.price_gel).padStart(7)} ₾  ${p.name.slice(0, 70)}`);
        }
      }
    }
    const snapshot: CatalogSnapshot = { shop_id: src.id, source: src.site, fetched_at: new Date().toISOString(), products };
    writeFileSync(resolve(OUT, `${src.id}.json`), JSON.stringify(snapshot, null, 2) + "\n");
    console.log(`  → ${products.length} in-stock products saved`);
    continue;
  }
  await sleep(DELAY_MS);
  let sitemap = await get(src.sitemap);
  if (src.childSitemaps) {
    // A sitemap index: read the product sitemaps it lists, one at a time.
    const children = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]!.trim()).filter((u) => src.childSitemaps!.test(u));
    sitemap = "";
    for (const c of children) {
      await sleep(DELAY_MS);
      sitemap += await get(c);
    }
  }
  const urls = [...new Set([...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1].trim()))].filter((u) => src.productUrl.test(u) && allowed(u));
  // Newest pages first (higher ids / later in the sitemap are usually current stock).
  urls.reverse();
  const byCat = new Map<Category, string[]>();
  for (const u of urls) {
    const c = categoryForUrl(u);
    if (c) byCat.set(c, [...(byCat.get(c) ?? []), u]);
  }
  console.log(`  ${urls.length} product pages, by category: ${[...byCat].map(([c, l]) => `${c} ${l.length}`).join(", ")}`);

  // Spread the picks over the shop's own sub-sections (e.g. face care, hair care, sun care), one from each in turn.
  // URLs without sub-sections (one directory per product) keep their order.
  const section = (u: string) => new URL(u).pathname.split("/").slice(0, -1).join("/");
  for (const [c, list] of byCat) {
    const groups = new Map<string, string[]>();
    for (const u of list) groups.set(section(u), [...(groups.get(section(u)) ?? []), u]);
    const spread: string[] = [];
    for (let i = 0; spread.length < list.length; i++) for (const g of groups.values()) if (g[i]) spread.push(g[i]!);
    // Stable sort: the source's own preference first (e.g. iSpace: newest iPhone generation), otherwise sitemap order.
    byCat.set(c, src.rank ? spread.map((u, i) => ({ u, i, r: src.rank!(u) })).sort((a, b) => b.r - a.r || a.i - b.i).map((x) => x.u) : spread);
  }

  const products: CatalogSnapshot["products"] = [];
  for (const [category, list] of byCat) {
    let kept = 0;
    // Sold-out pages are skipped, so look a bit further than the target count.
    for (const url of list.slice(0, PER_CATEGORY * 5)) {
      if (kept >= PER_CATEGORY) break;
      await sleep(DELAY_MS);
      try {
        const p = parseProductPage(await get(url), src);
        const id = src.idFor(url);
        const finalCategory = p ? categoryFor(url, p.name) : null;
        if (!p || !p.in_stock || !id || !finalCategory) continue;
        products.push({ id, url: p.canonical ?? url, category: finalCategory, title: p.name, price_gel: p.price_gel, image_url: p.image_url, description: p.description, checked_at: new Date().toISOString() });
        kept++;
        console.log(`  ✓ ${category.padEnd(11)} ${String(p.price_gel).padStart(7)} ₾  ${p.name.slice(0, 70)}`);
      } catch (e) {
        console.log(`  · skipped ${url} (${(e as Error).message})`);
      }
    }
  }
  const snapshot: CatalogSnapshot = { shop_id: src.id, source: src.sitemap, fetched_at: new Date().toISOString(), products };
  writeFileSync(resolve(OUT, `${src.id}.json`), JSON.stringify(snapshot, null, 2) + "\n");
  console.log(`  → ${products.length} in-stock products saved`);
}
