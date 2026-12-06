// The live window shows real shops' own pages through our redirect. These rules decide where it may go.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { categoryFor, originalProductUrl, originalSearchUrl, parseNabijiListing, parseNabijiProduct, parseProductPage, REAL_SHOP_SOURCES } from "../services/merchants/src/realCatalog.ts";

const ispace = { kind: "real", site: "https://ispace.ge", search_url: "https://ispace.ge/search?query={q}" };
const fictional = { kind: "fictional", site: undefined };

describe("real shop pages for the live window", () => {
  it("allows only https pages on the shop's own site", () => {
    expect(originalProductUrl(ispace, { source_url: "https://ispace.ge/product/airpods-4" })).toBe("https://ispace.ge/product/airpods-4");
    expect(originalProductUrl(ispace, { source_url: "http://ispace.ge/product/airpods-4" })).toBeNull();
    expect(originalProductUrl(ispace, { source_url: "https://ispace.ge.evil.example/product/x" })).toBeNull();
    expect(originalProductUrl(ispace, { source_url: "javascript:alert(1)" })).toBeNull();
    expect(originalProductUrl(ispace, {})).toBeNull();
    expect(originalProductUrl(fictional, { source_url: "https://ispace.ge/product/x" })).toBeNull();
  });

  it("builds the shop's own search page with the query encoded", () => {
    expect(originalSearchUrl(ispace, "ჩანთა & co")).toBe(`https://ispace.ge/search?query=${encodeURIComponent("ჩანთა & co")}`);
    expect(originalSearchUrl(ispace, "")).toBe("https://ispace.ge/");
    expect(originalSearchUrl(ispace, "x".repeat(200))).toBe(`https://ispace.ge/search?query=${"x".repeat(80)}`);
    expect(originalSearchUrl(fictional, "bag")).toBeNull();
  });

  it("every real shop's search template is on its own site", () => {
    for (const s of REAL_SHOP_SOURCES) {
      expect(new URL(s.search_url.replace("{q}", "x")).host).toBe(new URL(s.site).host);
      expect(s.search_url).toMatch(/^https:\/\//);
    }
  });
});

describe("pharmacy shops (Pharmadepot, GPC): vitamins and cosmetics only", () => {
  const pd = REAL_SHOP_SOURCES.find((s) => s.id === "pharmadepot")!;
  const gpc = REAL_SHOP_SOURCES.find((s) => s.id === "gpc")!;
  const url = (host: string, path: string) => `https://${host}/ka/details/${path}/some-product-60?product=115761`;

  it("maps only the allowed sections; medicines and everything else are not products", () => {
    expect(categoryFor(url("pharmadepot.ge", "food-supplements/vitamins-and-minerals"))).toBe("vitamins");
    expect(categoryFor(url("gpc.ge", "face-care/face-creames"))).toBe("cosmetics");
    expect(categoryFor(url("gpc.ge", "sun-care/sun-care-face"))).toBe("cosmetics");
    for (const path of ["food-supplements/neurology-and-psych", "medical-devices/thermometers", "medicaments/antibiotics", "mother-and-baby/baby-bottle", "patient-care-items/disposable-materials"]) {
      expect(categoryFor(url("pharmadepot.ge", path)), path).toBeNull();
    }
    // electronics keywords in a cosmetics title never decide the category here
    expect(categoryFor(url("gpc.ge", "face-care/face-creames"), "phone case stand")).toBe("cosmetics");
  });

  it("reads Georgian product pages only, with the product number as our id; their pages can't be framed", () => {
    expect(pd.productUrl.test(url("pharmadepot.ge", "face-care/face-creames"))).toBe(true);
    expect(pd.productUrl.test("https://pharmadepot.ge/en/details/face-care/face-creames/x?product=1")).toBe(false);
    expect(pd.productUrl.test(url("gpc.ge", "face-care/face-creames"))).toBe(false);
    expect(gpc.idFor(url("gpc.ge", "face-care/face-creames"))).toBe("gpc-115761");
    expect(pd.frameable).toBe(false);
    expect(gpc.frameable).toBe(false);
  });

  it("parses their JSON-LD (price from offers, name without the shop prefix)", () => {
    const html = `<html><head><title>ფარმადეპო | ბენე ვიტამინი დ3 #60</title><script type="application/ld+json">${JSON.stringify({
      "@context": "https://schema.org", "@type": "Product", name: "", image: ["https://cdn.pharmadepot.ge/uploads/x.png"],
      offers: { "@type": "Offer", price: "29.30", priceCurrency: "GEL", availability: "https://schema.org/InStock" },
    })}</script></head></html>`;
    expect(parseProductPage(html, pd)).toMatchObject({ name: "ბენე ვიტამინი დ3 #60", price_gel: 29.3, in_stock: true, image_url: "https://cdn.pharmadepot.ge/uploads/x.png" });
  });
});

describe("2Nabiji: prices from the page's own data (its JSON-LD says ContactForPricing)", () => {
  const now = new Date("2026-12-05T12:00:00Z");
  const id = (n: number) => n.toString(16).padStart(24, "0");
  const prod = (n: number, extra: Record<string, unknown>) => ({
    _id: id(n), title: `ყავა ${n}`, nameSlug: `ghkava-${n}`, isInStock: true,
    images: [{ url: "https://cdn.2nabiji.ge/products/x.webp", mediumUrl: "https://cdn.2nabiji.ge/products/x-300x300.webp" }],
    metaSEO: { description: { ge: "<p>შენახვის <strong>პირობები</strong></p>" } }, ...extra,
  });
  const page = (pageProps: unknown) => `<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ props: { pageProps } })}</script></html>`;

  it("uses the discount only while it runs, and keeps out-of-stock, cheap and malformed items out", () => {
    const html = page({ products: [
      prod(1, { stock: { stock: 10, price: 17.99 }, discount: { price: 14.99, dateTo: "2026-12-08T20:00:00Z" } }),
      prod(2, { stock: { stock: 10, price: 34.99 }, discount: { price: 23.99, dateTo: "2026-12-04T20:00:00Z" } }), // ended
      prod(3, { stock: { stock: 10, price: 9.99 }, discount: { price: 5, dateFrom: "2026-12-06T00:00:00Z" } }), // not started
      prod(4, { stock: { stock: 0, price: 9.99 } }),
      prod(5, { stock: { stock: 10, price: 0.49 } }),
      { ...prod(6, { stock: { stock: 10, price: 9.99 } }), _id: "../../x" },
      prod(7, { stocks: [{ stock: 3, price: 6.45 }], images: [{ url: "https://evil.example/x.webp" }] }),
    ] });
    const items = parseNabijiListing(html, "https://2nabiji.ge", now);
    expect(items.map((p) => [p.id, p.price_gel, p.in_stock])).toEqual([
      [`nb-${id(1)}`, 14.99, true],
      [`nb-${id(2)}`, 34.99, true],
      [`nb-${id(3)}`, 9.99, true],
      [`nb-${id(4)}`, 9.99, false],
      [`nb-${id(7)}`, 6.45, true],
    ]);
    expect(items[0]).toMatchObject({ url: "https://2nabiji.ge/ge/product/ghkava-1", image_url: "https://cdn.2nabiji.ge/products/x-300x300.webp", description: "შენახვის პირობები" });
    expect(items[4]!.image_url).toBeUndefined();
    expect(parseNabijiListing("<html>no data</html>", "https://2nabiji.ge")).toEqual([]);
  });

  it("reads a product page for the live price refresh", () => {
    const html = page({ product: prod(8, { discount: { price: 4.99, dateTo: "2026-12-08T20:00:00Z" } }), stock: { stock: 2133, price: 6.95 } });
    expect(parseNabijiProduct(html, now)).toMatchObject({ id: `nb-${id(8)}`, price_gel: 4.99, in_stock: true, canonical: "https://2nabiji.ge/ge/product/ghkava-8" });
    const src = REAL_SHOP_SOURCES.find((s) => s.id === "nabiji")!;
    expect(src.parsePage).toBe(parseNabijiProduct);
    expect(src.consent).toBeTruthy();
    expect(new Set(src.listing!.pages.map((p) => p.category))).toEqual(new Set(["coffee", "groceries"]));
  });
});

describe("electronics categories are precise (real titles from the snapshots)", () => {
  const isp = (slug: string) => `https://ispace.ge/product/${slug}`;
  const mt = (slug: string) => `https://www.megatechnica.ge/ka/product/1/${slug}`;
  const cases: Array<[string, string, string | null]> = [
    // phones are phones, never things made for them
    [isp("iphone-17-pro-256-gb-cosmic-orange-mg8h4af-a"), "iPhone 17 Pro 256 GB Cosmic Orange", "phones"],
    [mt("mobiluri-telefoni-smartfoni-apple-iphone-17-256gb-white"), "მობილური ტელეფონი / სმარტფონი Apple iPhone 17 256GB White MG6K4AF/A", "phones"],
    [isp("apple-case-silicone-case-with-magsafe-olive-for-iphone-18-pro-mk8v4zm-a"), "Apple Silicone Case MagSafe-თან Olive for iPhone 18 Pro", "phone_cases"],
    [mt("keisi-iphone-16-pro-clear-case"), "მობილურის აქსესუარი Apple iPhone 16 Pro Clear Case MA7E4ZM/A", "phone_cases"],
    [isp("panzerglass-camera-lens-protector-for-iphone-17-pro"), "PANZERGLASS Camera Lens Protector for iPhone 17 Pro", null],
    [isp("ringo-mounting-kit-for-iphone-ri-rgo24sip-or"), "RINGO Ringo Pro Bottle with MagSafe სამონტაჟო ნაკრები for iPhone", null],
    [isp("apple-for-iphone-blackcrossbody-strap-mggl4zm-a"), "Apple Crossbody Strap - Black", null],
    // laptops are laptops, not shells or sleeves
    [isp("macbook-air-136-m5-10c-cpu8c-gpu-16-gb-512-gb-midnight"), "MacBook Air 13.6-inch M5 (10C CPU/8C GPU), 16 გიგაბაიტი, 512 გიგაბაიტი, Midnight", "laptops"],
    [isp("mw-shell-case-hardcase-dotskin-clear-for-macbook-pro-14"), "MW Shell Case Hardcase DotSkin გამჭვირვალე for MacBook Pro 14", null],
    [isp("bellroy-sleeve-bellroy-16-black-for-macbook-pro-16"), "BELLROY Sleeve Bellroy 16 შავი for MacBook Pro 16", "laptop_bags"],
    [mt("chantebi-rivacase-7562-dark-grey"), "ჩანთა Rivacase 7562 dark grey", "laptop_bags"],
    // tablet and iPad accessories are not ours; keyboard cases are not keyboards
    [isp("keyboard-case-apple-magic-keyboard-white-for-ipad-pro-11"), "Apple კლავიატურის ქეისი Magic Keyboard თეთრი for iPad Pro 11 (M4)/Pro 11 (M5)", null],
    [mt("plansheturi-kompiuteri-samsung-tab-a9-book-cover"), "პლანშეტური კომპიუტერი Samsung Tab A9 Book Cover EF-BX110TBEGRU", null],
    [isp("keyboard-apple-magic-keyboard-mxk83rs-a"), "APPLE Magic Keyboard კლავიატურა, რუსული", "keyboards"],
    // headphones, not adapters; AirPods with a charging case are still headphones
    [isp("apple-usb-c-to-35-mm-headphone-jack-adapter-white"), "Apple USB-C-დან 3.5 მმ-მდე ყურსასმენის ჯეკის ადაპტერი, თეთრი", null],
    [isp("airpods-5-with-wireless-charging-case-white-mkft4z"), "AirPods 5 with Wireless Charging Case, თეთრი", "headphones"],
    [isp("belkin-wireless-charger-usb-c-25-w-black-wiz039kqb"), "BELKIN 2-IN-1 Foldable Charger with 25w Qi2 Wireless Charger USB-C (1.5მეტრი)", "chargers"],
  ];
  it.each(cases)("%s", (url, title, want) => {
    expect(categoryFor(url, title)).toBe(want);
  });
  it("the URL alone already tells a real iPhone from an iPhone accessory (the sync picks pages by URL)", () => {
    expect(categoryFor(isp("iphone-17-256-gb-lavender-mg6m4af-a"))).toBe("phones");
    expect(categoryFor(isp("apple-case-techwoven-case-with-magsafe-taupe-for-iphone-18-pro"))).toBe("phone_cases");
  });
  it("no rule contains a stray control character (a lost \b once broke three of them)", () => {
    expect(readFileSync(join(import.meta.dirname, "../services/merchants/src/realCatalog.ts"), "utf8")).not.toMatch(/[\x00-\x08\x0b\x0c\x0e-\x1f]/);
  });
});
