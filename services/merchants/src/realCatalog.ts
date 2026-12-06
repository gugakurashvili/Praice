// Real Georgian shops that Flitt lists as its partners (flitt.com/blog/partners). We only READ their public
// product pages (schema.org Product JSON-LD), politely, into a snapshot; orders against them are simulated.
// Used by scripts/catalog-sync.ts (bulk snapshot) and by the merchants service (single-page price refresh).
import type { Category } from "../../../packages/shared/src/types.ts";

export const USER_AGENT = "PraiceHackathonCatalog/0.1 (read-only product snapshot)";

export interface RealShopSource {
  id: string;
  name: string;
  name_ka: string;
  site: string; // e.g. https://www.megatechnica.ge
  sitemap: string;
  /** Which sitemap URLs are product pages we want (one language only). */
  productUrl: RegExp;
  /** Our product id for a page URL (must match ^[\w-]{1,64}$). */
  idFor: (url: string) => string | null;
  /** Clean a page <title> into the product name. */
  titleToName: (title: string) => string;
  flitt_evidence: string;
  image_hosts: string[];
  /** The shop's own search page; {q} is replaced with the URL-encoded query. Shown in the live window. */
  search_url: string;
  /** The sitemap is an index: read the child sitemaps whose URL matches this. */
  childSitemaps?: RegExp;
  /**
   * False when the shop's pages refuse to be framed (X-Frame-Options / frame-ancestors): the app then opens the
   * official page in a new tab, and the live window links to it. Never a copy of the shop's site.
   */
  frameable?: boolean;
  /** Higher = try first when syncing (e.g. newer models are in stock, old ones mostly aren't). */
  rank?: (url: string) => number;
  /** Where the written permission to use the shop's content comes from, when its terms require one. */
  consent?: string;
  /**
   * Read the shop's own category pages instead of its product pages (one request lists ~24 products with price and
   * stock). The category comes from the page, so the snapshot keeps it (only these categories are accepted at load).
   */
  listing?: { pages: Array<{ path: string; category: Category }>; parse: (html: string, site: string) => ListedProduct[] };
  /** Parse one product page when its JSON-LD has no usable price (used by the live price refresh). */
  parsePage?: (html: string) => ParsedProduct | null;
}

/** One product read from a category page. */
export interface ListedProduct extends ParsedProduct {
  id: string;
  url: string;
}

/**
 * The real page for one of our products, for the live window. Only https pages on the shop's own site
 * (the URL came from its sitemap, but it is checked again here); anything else is null.
 */
export function originalProductUrl(shop: { kind: string; site?: string }, product: { source_url?: string }): string | null {
  if (shop.kind !== "real" || !shop.site || !product.source_url) return null;
  try {
    const u = new URL(product.source_url);
    return u.protocol === "https:" && u.host === new URL(shop.site).host ? u.href : null;
  } catch {
    return null;
  }
}

/** The shop's own search page for a query (max 80 characters), or its home page when it has no search template. */
export function originalSearchUrl(shop: { kind: string; site?: string; search_url?: string }, query: string): string | null {
  if (shop.kind !== "real" || !shop.site) return null;
  const q = query.trim().slice(0, 80);
  if (!shop.search_url || !q) return new URL(shop.site).href;
  return shop.search_url.replace("{q}", encodeURIComponent(q));
}

export const REAL_SHOP_SOURCES: RealShopSource[] = [
  {
    id: "megatechnica",
    name: "Megatechnica",
    name_ka: "მეგატექნიკა",
    site: "https://www.megatechnica.ge",
    sitemap: "https://www.megatechnica.ge/sitemap-products.xml",
    productUrl: /^https:\/\/www\.megatechnica\.ge\/ka\/product\/\d+\/[\w-]+$/,
    idFor: (url) => {
      const m = /\/product\/(\d+)\//.exec(url);
      return m ? `mt-${m[1]}` : null;
    },
    // "მაუსი Logitech M171 Mouse Black L910-004424 - 35 ლარი | მეგატექნიკა"
    titleToName: (t) => t.replace(/\s*\|\s*მეგატექნიკა\s*$/, "").replace(/\s+-\s+[\d.,]+\s*ლარი\s*$/, "").trim(),
    flitt_evidence: "https://flitt.com/blog/partners/",
    image_hosts: ["www.megatechnica.ge"],
    // The search box submits "title" (the /ka/products form redirects to /ka/all).
    search_url: "https://www.megatechnica.ge/ka/all?title={q}",
  },
  {
    id: "ispace",
    name: "iSpace",
    name_ka: "აისფეისი",
    site: "https://ispace.ge",
    sitemap: "https://ispace.ge/sitemap.xml",
    productUrl: /^https:\/\/ispace\.ge\/product\/[\w-]+$/,
    idFor: (url) => {
      const m = /\/product\/([\w-]+)$/.exec(url);
      return m ? `is-${m[1]}`.slice(0, 64) : null;
    },
    // "AirPods 5, თეთრი შეიძინეთ 469 ლარად თბილისში ოფიციალური Apple პარტნიორისგან საქართველოში."
    titleToName: (t) => t.replace(/\s+შეიძინეთ[\s\S]*$/, "").trim(),
    // The sitemap lists old iPhone generations first and those are sold out: newest generation first.
    rank: (url) => Number(/\/product\/iphone-(\d{1,2})(?:-|$)/.exec(url)?.[1] ?? 0),
    flitt_evidence: "https://flitt.com/blog/partners/",
    image_hosts: ["prod-cdn.prod.asbis.io", "ispace.ge"],
    // From the site's schema.org SearchAction. (/search?q= returns an error page that refuses framing.)
    search_url: "https://ispace.ge/search?query={q}",
  },
  // Pharmadepot and GPC: one company's two pharmacy chains on the same site software (same sitemaps, URLs, JSON-LD).
  // Their terms (/ka/terms, 4.3.3, 4.3.7, 6.2) forbid copying and automated collection without written consent;
  // the team has that consent (stated by the project owner, 2026-12-05). Only vitamins and cosmetics are read:
  // the category rules below never map a medicine. Both refuse framing, so the live window shows our storefront copy.
  ...(["pharmadepot", "gpc"] as const).map((id): RealShopSource => {
    const host = `${id}.ge`;
    const pd = id === "pharmadepot";
    return {
      id,
      name: pd ? "Pharmadepot" : "GPC",
      name_ka: pd ? "ფარმადეპო" : "ჯიპისი",
      site: `https://${host}`,
      sitemap: `https://${host}/sitemap.xml`,
      childSitemaps: /\/sitemaps\/medicaments\d*\.xml$/,
      productUrl: new RegExp(`^https://${host.replace(".", "\\.")}/ka/details/[\\w-]+/[\\w-]+/[\\w-]+\\?product=\\d+$`),
      idFor: (url) => {
        const m = /[?&]product=(\d+)$/.exec(url);
        return m ? `${pd ? "pd" : "gpc"}-${m[1]}` : null;
      },
      // "ფარმადეპო | ბენე ვიტამინი დ3 კაფსულა 4000სე #60", "ჯპს | ლაროში - თერმული წყალი 150მლ"
      titleToName: (t) => t.replace(/^[^|]{1,20}\|\s*/, "").trim(),
      flitt_evidence: "https://flitt.com/blog/partners/",
      image_hosts: [`cdn.${host}`],
      search_url: `https://${host}/ka/search?keyword={q}`,
      frameable: false,
      consent: "written consent from the shop (terms 4.3.3, 4.3.7, 6.2), stated by the project owner on 2026-12-05",
    };
  }),
  // 2Nabiji: supermarket delivery (Next.js). It publishes no terms page; the team has the shop's consent to use its
  // product data (stated by the project owner, 2026-12-05). Its JSON-LD price is "ContactForPricing", so prices come
  // from the page's own data (__NEXT_DATA__). Read from a few category pages: coffee, and shelf-stable groceries
  // (pasta, grains, oil, honey and jam, tea, chocolate, biscuits, nuts). No alcohol, tobacco or fresh food.
  {
    id: "nabiji",
    name: "2Nabiji",
    name_ka: "ორი ნაბიჯი",
    site: "https://2nabiji.ge",
    sitemap: "https://2nabiji.ge/sitemap.xml",
    productUrl: /^https:\/\/2nabiji\.ge\/ge\/product\/[^/?#\s]+$/,
    idFor: () => null, // ids come from the listing (nb-<the shop's product id>)
    titleToName: (t) => t.replace(/\s*[|-]\s*2NABIJI.*$/i, "").trim(),
    flitt_evidence: "https://flitt.com/blog/partners/",
    image_hosts: ["cdn.2nabiji.ge"],
    // Its search pages are closed to robots (robots.txt: */search?search), so the live window opens the home page.
    search_url: "https://2nabiji.ge/ge",
    consent: "consent from the shop to use its product data (no public terms page), stated by the project owner on 2026-12-05",
    listing: {
      pages: [
        { path: "/ge/category/ghkava", category: "coffee" },
        { path: "/ge/category/makaroni-67", category: "groceries" },
        { path: "/ge/category/mar\u0441vleuli-burghuli", category: "groceries" },
        { path: "/ge/category/zethi-da-dzmari", category: "groceries" },
        { path: "/ge/category/thaphli-muraba-jemi", category: "groceries" },
        { path: "/ge/category/chai", category: "groceries" },
        { path: "/ge/category/shokoladis-phila-12", category: "groceries" },
        { path: "/ge/category/or\u0441khobila-biskviti-vaphli", category: "groceries" },
        { path: "/ge/category/thkhileuli", category: "groceries" },
      ],
      parse: parseNabijiListing,
    },
    parsePage: parseNabijiProduct,
  },
];

/**
 * Category from the product title (both shops put a Georgian product-type word in it) and the URL slug.
 * Order matters: exclusions first, then bags and headphones before cases, power banks before chargers.
 */
const NOT_PRODUCTS = /(mouse-?pad|მაუსპად|protective film|-film-|wallet|cleaning|თერმო|termo-|for airpods|for-airpods|\bstand\b|holder)/;
/** Titles that start with a cable are cables, even when they mention a charger or a phone. ("უკაბელო" = wireless, so match the word start only.) */
const CABLE = /^(კაბელი|cable)/;
/** Things made FOR a device (cases, protectors, straps, mounts, adapters...). Never the device itself. */
const ACCESSORY = /(\bcase\b|-case-|ქეის|keisi|cover|shell|sleeve|protector|დამცავ|\blens\b|strap|სამაგრ|mount|სამონტაჟო|\bkit\b|glass|მინა|\bskin\b|adapter|ადაპტერ|აქსესუარ|aksesuar|cable|კაბელ|charger|დამტენ|\bfor\b|-for-)/;
/** Tablets and their accessories: not a category we sell. */
const TABLET = /(ipad|\btab\b|tablet|პლანშეტ|plansheturi|planshetis)/;
/**
 * [category, must match, must not match]. First match wins, so the order matters: bags and headphones before cases,
 * power banks before chargers, devices (laptops, phones) last and never when the text is an accessory for one.
 */
const CATEGORY_RULES: Array<[Category, RegExp, RegExp?]> = [
  ["laptop_bags", /(ჩანთ|backpack|sleeve|\bbag\b|laptop-bag|zurgchant|chantebi)/, /(iphone|airpods|crossbody|passport|\bwatch\b)/],
  ["headphones", /(ყურსასმენ|airpods|headphone|headset|earphone|earbud|qursasmen)/, /(adapter|ადაპტერ|\bjack\b|ჯეკ|\btips\b|ear-?tips)/],
  ["phone_cases", /(\bcase\b|-case-|ქეის|keisi|cover)/, /(ipad|\btab\b|tablet|პლანშეტ|plansheturi|planshetis|macbook|notebook|laptop|keyboard|კლავიატურ|passport|airpods|\bwatch\b)/],
  ["powerbanks", /(power ?bank|პაუერბანკ|portatuli-damteni)/],
  ["chargers", /(დამტენ|ადაპტერ|charger|power adapter|power-adapter)/, /(\bcase\b|ქეის|cover|\bjack\b|ჯეკ|headphone|ყურსასმენ|hdmi|displayport|ethernet)/],
  ["keyboards", /(კლავიატურ|keyboard|klaviatur)/, /(\bcase\b|ქეის|keisi|folio|cover|ipad)/],
  ["mice", /(მაუს|mouse|mausi)/],
  ["laptops", /(ნოუთბუქ|ლეპტოპ|macbook|laptop|notebook|noutbuk)/, ACCESSORY],
  ["phones", /(ტელეფონ|smartphone|სმარტფონ|\biphone\b|^iphone-|smartfon|mobiluri-telefon)/, new RegExp(`${ACCESSORY.source}|${TABLET.source}`)],
];

/**
 * Pharmacy shops: the category comes from the URL path only (/ka/details/<group>/<sub>/...), from a short allow-list.
 * Everything else, medicines and medical devices included, is not a product for us. Never falls through to the
 * electronics keywords ("case", "stand"...), which cosmetics titles could match by accident.
 */
const PHARMACY_PATH = /^https:\/\/(pharmadepot|gpc)\.ge\/ka\/details\/([\w-]+)\/([\w-]+)\//;
const PHARMACY_CATEGORY: Record<string, Category> = {
  "food-supplements/vitamins-and-minerals": "vitamins",
  "face-care/*": "cosmetics",
  "body-care/*": "cosmetics",
  "hair-care/*": "cosmetics",
  "sun-care/*": "cosmetics",
  "decorative-cosmetics/*": "cosmetics",
};

export function categoryFor(url: string, title = ""): Category | null {
  const ph = PHARMACY_PATH.exec(url);
  if (ph) return PHARMACY_CATEGORY[`${ph[2]}/${ph[3]}`] ?? PHARMACY_CATEGORY[`${ph[2]}/*`] ?? null;
  const text = `${title} ${url.split("/").pop() ?? ""}`.toLowerCase();
  if (NOT_PRODUCTS.test(text) || CABLE.test(title.trim().toLowerCase())) return null;
  for (const [cat, yes, no] of CATEGORY_RULES) if (yes.test(text) && !no?.test(text)) return cat;
  return null;
}

/** Pre-selection from the URL alone (the sitemap has no titles); the final category also uses the title. */
export const categoryForUrl = (url: string) => categoryFor(url);

export interface ParsedProduct {
  name: string;
  price_gel: number;
  in_stock: boolean;
  image_url?: string;
  description: string;
  canonical?: string;
}

const decode = (s: string) =>
  s
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&[a-z]+;/g, " ");
const stripHtml = (s: string) => decode(s.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();

/** Parse one product page. Returns null for error pages, pages without a Product, or nonsense prices. */
export function parseProductPage(html: string, src: Pick<RealShopSource, "titleToName">): ParsedProduct | null {
  const canonical = /<link rel="canonical" href="([^"]+)"/.exec(html)?.[1];
  if (canonical && /\/error$/.test(canonical)) return null;
  let ld: any = null;
  for (const m of html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)) {
    try {
      const j = JSON.parse(m[1]);
      const items = Array.isArray(j) ? j : j["@graph"] ?? [j];
      ld = items.find((x: any) => x && x["@type"] === "Product") ?? ld;
    } catch {
      /* ignore broken blocks */
    }
  }
  if (!ld) return null;
  const title = decode(/<title>([\s\S]*?)<\/title>/.exec(html)?.[1] ?? "").trim();
  const name = stripHtml(String(ld.name ?? "")) || src.titleToName(title);
  const offers = Array.isArray(ld.offers) ? ld.offers[0] : ld.offers;
  // The page title carries the current (sale) price, e.g. "- 35 ლარი" or "469 ლარად"; JSON-LD may hold the regular price.
  const titlePrice = /([\d]+(?:[.,]\d+)?)\s*ლარ/.exec(title)?.[1];
  const price = Number((titlePrice ?? offers?.price ?? "").toString().replace(",", "."));
  const availability = String(offers?.availability ?? "");
  const in_stock = availability ? /InStock|LimitedAvailability/i.test(availability) : true;
  const img = Array.isArray(ld.image) ? ld.image[0] : typeof ld.image === "object" ? ld.image?.url : ld.image;
  const og = /<meta property="og:image" content="([^"]+)"/.exec(html)?.[1];
  const image_url = [img, og].find((u) => typeof u === "string" && /^https:\/\//.test(u) && !/facebook\.jpg$/.test(u));
  const description = stripHtml(String(ld.description ?? "")).slice(0, 400);
  if (!name || !(price > 1) || price > 50_000) return null;
  return { name: name.slice(0, 160), price_gel: Math.round(price * 100) / 100, in_stock, image_url, description, canonical };
}

// ---- 2Nabiji: product data from the page's own Next.js data -------------------------------------------------------

interface NabijiProduct {
  _id?: string;
  title?: string;
  nameSlug?: string;
  description?: string;
  metaSEO?: { description?: { ge?: string } };
  images?: Array<{ url?: string; mediumUrl?: string }>;
  discount?: { price?: number; dateFrom?: string; dateTo?: string } | null;
  stock?: { stock?: number; price?: number } | null;
  stocks?: Array<{ stock?: number; price?: number }>;
  isInStock?: boolean;
}

function nextData(html: string): any {
  const m = /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(html);
  if (!m) return null;
  try {
    return JSON.parse(m[1]!);
  } catch {
    return null;
  }
}

/** The price a shopper pays now: the shop's discount while it runs, otherwise the regular price. */
export function nabijiPrice(p: NabijiProduct, stock: NabijiProduct["stock"], now = new Date()): number {
  const d = p.discount;
  const t = now.toISOString();
  if (d?.price && d.price > 0 && (!d.dateFrom || d.dateFrom <= t) && (!d.dateTo || d.dateTo > t)) return d.price;
  return Number(stock?.price ?? 0);
}

function nabijiItem(p: NabijiProduct, stock: NabijiProduct["stock"], site: string, now: Date): ListedProduct | null {
  if (!p._id || !/^[a-f0-9]{24}$/.test(p._id) || !p.title || !p.nameSlug) return null;
  const price = nabijiPrice(p, stock, now);
  if (!(price > 1) || price > 50_000) return null;
  const img = p.images?.[0];
  const image_url = [img?.mediumUrl, img?.url].find((u) => typeof u === "string" && /^https:\/\/cdn\.2nabiji\.ge\//.test(u));
  return {
    id: `nb-${p._id}`,
    url: new URL(`/ge/product/${p.nameSlug}`, site).href,
    name: stripHtml(p.title).slice(0, 160),
    price_gel: Math.round(price * 100) / 100,
    in_stock: (stock?.stock ?? 0) > 0 && p.isInStock !== false,
    image_url,
    description: stripHtml(p.metaSEO?.description?.ge || p.description || "").slice(0, 400),
  };
}

/** A 2Nabiji category page: every product it lists, with the current price and stock. */
export function parseNabijiListing(html: string, site: string, now = new Date()): ListedProduct[] {
  const list = nextData(html)?.props?.pageProps?.products;
  if (!Array.isArray(list)) return [];
  return list.flatMap((p: NabijiProduct) => nabijiItem(p, p.stock ?? p.stocks?.[0], site, now) ?? []);
}

/** A 2Nabiji product page (the live price refresh). */
export function parseNabijiProduct(html: string, now = new Date()): ParsedProduct | null {
  const pp = nextData(html)?.props?.pageProps;
  if (!pp?.product) return null;
  const item = nabijiItem(pp.product, pp.stock ?? pp.product.stock, "https://2nabiji.ge", now);
  return item ? { ...item, canonical: item.url } : null;
}

/** Snapshot file format (services/merchants/catalog/<shop>.json). */
export interface CatalogSnapshot {
  shop_id: string;
  source: string;
  fetched_at: string;
  products: Array<{
    id: string;
    url: string;
    category: Category;
    title: string;
    price_gel: number;
    image_url?: string;
    description: string;
    checked_at: string;
  }>;
}

/** robots.txt "Disallow" rules for User-agent: * (enough for these sites: prefix and * wildcards). */
export function robotsDisallow(robots: string): RegExp[] {
  const rules: RegExp[] = [];
  let applies = false;
  for (const raw of robots.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    const [k, ...rest] = line.split(":");
    const v = rest.join(":").trim();
    if (/^user-agent$/i.test(k)) applies = v === "*";
    else if (applies && /^disallow$/i.test(k) && v) {
      rules.push(new RegExp("^" + v.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")));
    }
  }
  return rules;
}
