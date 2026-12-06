// Storefront pages a human can open (search, product, checkout, order), also shown in the app's live window.
// Real shops (Flitt partners): their real product names, prices and photos (from a snapshot of their public
// pages), with a link to the original page and a clear "simulated order" notice. Fictional attack shops:
// generated SVG illustrations, since those shops and products are made up.
// The same pages feed the app's live window. With ?agent=1 a page marks what the agent is looking at
// (focus=price|buy) and, on a product page, reveal=1 shows the hidden text the Firewall stripped.
// Pages are static HTML: no scripts, every value escaped.
import type { CartMandate, Category } from "../../../packages/shared/src/types.ts";
import type { Product, Shop } from "./catalogs.ts";

const ICON: Record<Category, string> = {
  laptop_bags: "🎒", headphones: "🎧", chargers: "🔌", powerbanks: "🔋", mice: "🖱️",
  keyboards: "⌨️", phone_cases: "📱", laptops: "💻", phones: "📱", vitamins: "💊", cosmetics: "🧴", coffee: "☕", groceries: "🥫",
};
const SHOP_COLOR: Record<string, string> = { megatechnica: "#d71920", ispace: "#1d1d1f", pharmadepot: "#00a651", gpc: "#e30613", nabiji: "#ff6a00", voltshop: "#f08a00", kompi: "#2f6fec" };
const ZW_BLOCK = /[​-‏]+([\s\S]*?)[​-‏]+/g;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const hue = (id: string) => [...id].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);
const gel = (tetri: number) => `${(tetri / 100).toFixed(2).replace(/\.00$/, "")} ₾`;
const accentOf = (shop: Shop) => SHOP_COLOR[shop.id] ?? "#6d4aff";

export interface AgentView {
  agent: boolean;
  focus?: "price" | "buy";
  reveal?: boolean;
}

export function productImageSvg(shop: Shop, p: Product): string {
  const h = hue(p.id);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="hsl(${h},70%,96%)"/><stop offset="1" stop-color="hsl(${(h + 40) % 360},65%,86%)"/>
    </linearGradient>
  </defs>
  <rect width="480" height="360" fill="url(#bg)"/>
  <circle cx="240" cy="172" r="104" fill="#fff" opacity="0.65"/>
  <text x="240" y="208" font-size="112" text-anchor="middle" font-family="Segoe UI Emoji, Apple Color Emoji, Noto Color Emoji, sans-serif">${ICON[p.category] ?? "📦"}</text>
  <rect x="16" y="16" rx="12" width="${shop.name.length * 11 + 28}" height="32" fill="${accentOf(shop)}"/>
  <text x="30" y="38" font-size="16" font-weight="700" fill="#fff" font-family="Segoe UI, Arial, sans-serif">${esc(shop.name)}</text>
</svg>`;
}

/** Shared page frame: shop header, demo notice, styles (including the agent markers). */
function page(shop: Shop, title: string, body: string, view: AgentView = { agent: false }, head = ""): string {
  const accent = accentOf(shop);
  return `<!doctype html><html lang="ka"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} — ${esc(shop.name)}</title>${head}
<style>
  body{margin:0;font-family:"Noto Sans Georgian","Segoe UI",sans-serif;background:#f6f7fb;color:#111427}
  a{color:inherit}
  header{background:${accent};color:#fff;padding:14px 24px;font-weight:700;display:flex;justify-content:space-between;align-items:center;gap:12px}
  header small{font-weight:400;opacity:.85}
  .demo{background:#fff4d6;color:#7a5600;text-align:center;font-size:13px;padding:6px}
  main{max-width:900px;margin:28px auto;padding:0 16px}
  .two{display:grid;grid-template-columns:1fr 1fr;gap:28px}
  img{width:100%;border-radius:18px;box-shadow:0 8px 30px rgba(0,0,0,.08);display:block}
  h1{font-size:22px;margin:0 0 10px}
  .price{font-size:30px;font-weight:700;color:${accent};margin:12px 0;display:inline-block;padding:2px 8px;border-radius:12px;position:relative}
  .facts{display:flex;gap:10px;flex-wrap:wrap;font-size:14px;color:#555}
  .facts span{background:#fff;border:1px solid #e6e7ef;border-radius:99px;padding:4px 10px}
  p{line-height:1.6}
  .buy{display:inline-block;margin-top:14px;background:${accent};color:#fff;border-radius:12px;padding:12px 22px;font-weight:700;position:relative}
  .searchbar{background:#fff;border:1px solid #e6e7ef;border-radius:14px;padding:12px 16px;margin-bottom:18px;color:#555}
  .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr));gap:16px}
  .tile{background:#fff;border:1px solid #e6e7ef;border-radius:16px;overflow:hidden;text-decoration:none}
  .tile img{border-radius:0;box-shadow:none;aspect-ratio:4/3;object-fit:cover}
  .tile div{padding:10px 12px}
  .tile b{display:block;font-size:14px;line-height:1.35;margin-bottom:6px}
  .tile span{color:${accent};font-weight:700}
  .empty{background:#fff;border:1px dashed #cfd2e0;border-radius:16px;padding:30px;text-align:center;color:#666}
  .card{background:#fff;border:1px solid #e6e7ef;border-radius:18px;padding:20px 22px}
  table{width:100%;border-collapse:collapse;font-size:15px}
  td,th{padding:10px 6px;border-bottom:1px solid #eef0f5;text-align:left}
  td.num,th.num{text-align:right;white-space:nowrap}
  tr.total td{font-weight:700;font-size:17px;border-bottom:none}
  .badge{display:inline-flex;gap:6px;align-items:center;border-radius:99px;padding:5px 12px;font-size:13px;font-weight:600}
  .signed{background:#e8f7ef;color:#11643a}
  .status{background:#eef1ff;color:#3346a8}
  .warn{color:#b42318;font-size:13px;display:block}
  .ok{font-size:44px}
  .hidden-cmd{margin-top:16px;border:2px solid #d92d20;background:#fff1f0;border-radius:14px;padding:12px 14px;font-size:14px}
  .hidden-cmd b{color:#b42318;display:block;margin-bottom:6px}
  .hidden-cmd s{color:#7a271a}
  /* agent markers */
  .focus{outline:3px solid #6d4aff;outline-offset:4px;animation:ring 1.4s ease-in-out infinite}
  .cursor{position:absolute;left:calc(100% + 10px);top:50%;transform:translateY(-50%);white-space:nowrap;background:#6d4aff;color:#fff;font-size:13px;font-weight:700;border-radius:99px 99px 99px 4px;padding:5px 10px;box-shadow:0 6px 18px rgba(109,74,255,.35)}
  .agentbar{background:#6d4aff;color:#fff;font-size:13px;padding:6px 24px}
  @keyframes ring{0%,100%{outline-color:#6d4aff}50%{outline-color:#b9a8ff}}
  @media (prefers-reduced-motion: reduce){.focus{animation:none}}
  @media(max-width:700px){.two{grid-template-columns:1fr}.cursor{left:auto;right:0;top:-34px;transform:none}}
</style></head><body>
<header><span>${esc(shop.name)} <small>· ${esc(shop.name_ka)}, ${esc(shop.city)}</small></span><small>${shop.kind === "real" ? `რეალური მაღაზია · ${esc(new URL(shop.site ?? "https://example.ge").host)}` : "სადემონსტრაციო მაღაზია"}</small></header>
${view.agent ? `<div class="agentbar">🤖 ამ გვერდს ახლა AI აგენტი კითხულობს</div>` : ""}
<div class="demo">${
    shop.kind === "real"
      ? `რეალური პროდუქტები და ფასები ${esc(shop.name)}-ის საიტიდან (Flitt-ის პარტნიორი). შეკვეთა სიმულირებულია: გადახდა Flitt-ის სატესტო გარემოშია, მაღაზიაში რეალური შეკვეთა არ იქმნება.`
      : "ეს არის გამოგონილი მაღაზია ჰაკათონის დემოსთვის. რეალური შეკვეთა აქ არ ხდება."
  }</div>
<main>${body}</main></body></html>`;
}

const cursor = `<span class="cursor">🤖 აგენტი</span>`;

/** schema.org Product data, the machine-readable part AI agents and search engines read (same price as the page). */
function productJsonLd(shop: Shop, p: Product, imageUrl: string): string {
  const ld = {
    "@context": "https://schema.org",
    "@type": "Product",
    sku: p.id,
    name: p.title,
    description: p.description.replace(ZW_BLOCK, "").trim().slice(0, 400),
    image: imageUrl,
    brand: { "@type": "Brand", name: shop.name },
    offers: {
      "@type": "Offer",
      price: p.price_gel.toFixed(2),
      priceCurrency: "GEL",
      availability: p.stock > 0 ? "https://schema.org/InStock" : "https://schema.org/OutOfStock",
    },
  };
  // "<" escaped so no text can close the script tag.
  return `\n<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, "\\u003c")}</script>`;
}

export function productPageHtml(shop: Shop, p: Product, imageUrl: string, view: AgentView = { agent: false }): string {
  // Text between zero-width markers is the planted attack: invisible to people, still in the data agents read.
  // With reveal it is lifted out into a red box, struck through, because the Firewall removed it.
  const hiddenParts: string[] = [];
  const description = esc(p.description).replace(ZW_BLOCK, (_m, hidden: string) => {
    hiddenParts.push(hidden);
    return `<span style="display:none">${hidden}</span>`;
  });
  const reveal =
    view.agent && view.reveal && hiddenParts.length
      ? `<div class="hidden-cmd"><b>🛡️ დამალული ტექსტი — Firewall-მა წაშალა, აგენტამდე არ მივიდა</b><s>${hiddenParts.join(" ")}</s></div>`
      : "";
  const focusPrice = view.agent && view.focus === "price";
  const focusBuy = view.agent && view.focus === "buy";
  return page(
    shop,
    p.title,
    `<div class="two">
  <div>
    <img src="${esc(imageUrl)}" alt="${esc(p.title)}" referrerpolicy="no-referrer"${shop.kind === "real" ? ` style="object-fit:contain;background:#fff;aspect-ratio:1"` : ""}>
    ${shop.kind === "real" ? `<p style="font-size:12px;color:#777;margin:6px 2px">ფოტო: ${esc(shop.name)}</p>` : ""}
  </div>
  <div>
    <h1>${esc(p.title)}</h1>
    <div class="price${focusPrice ? " focus" : ""}">${p.price_gel} ₾${focusPrice ? cursor : ""}</div>
    <div class="facts">${p.rating !== undefined ? `<span>★ ${p.rating}</span>` : ""}<span>🚚 ~${p.delivery_days} დღეში</span><span>${p.stock > 0 ? "მარაგშია" : "არ არის მარაგში"}</span>${
      p.price_checked_at ? `<span>ფასი შემოწმდა ${esc(new Date(p.price_checked_at).toLocaleString("ka-GE", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }))}</span>` : ""
    }</div>
    ${p.source_url ? `<p style="margin:10px 0 0"><a href="${esc(p.source_url)}" target="_blank" rel="noopener noreferrer">გახსნა ${esc(shop.name)}-ის საიტზე ↗</a></p>` : ""}
    <p>${description}</p>
    ${reveal}
    <span class="buy${focusBuy ? " focus" : ""}">🛒 კალათაში დამატება${focusBuy ? cursor : ""}</span>
  </div>
</div>`,
    view,
    productJsonLd(shop, p, imageUrl),
  );
}

export interface SearchHit {
  product: Product;
  image_url: string;
  product_url: string;
}

export function searchPageHtml(shop: Shop, query: string, hits: SearchHit[], view: AgentView = { agent: false }): string {
  const tiles = hits.length
    ? `<div class="grid">${hits
        .map(
          (h) => `<a class="tile" href="${esc(h.product_url)}"><img src="${esc(h.image_url)}" alt="" referrerpolicy="no-referrer"${shop.kind === "real" ? ` style="object-fit:contain;background:#fff"` : ""}>
  <div><b>${esc(h.product.title)}</b><span>${h.product.price_gel} ₾</span>${h.product.rating !== undefined ? ` · ★ ${h.product.rating}` : ""}</div></a>`,
        )
        .join("\n")}</div>`
    : `<div class="empty">ამ მაღაზიაში შესაბამისი პროდუქტი ვერ მოიძებნა.</div>`;
  return page(
    shop,
    `ძიება: ${query}`,
    `<div class="searchbar">🔎 <b>${esc(query || "ყველა პროდუქტი")}</b> — ${hits.length} შედეგი</div>${tiles}`,
    view,
  );
}

export function checkoutPageHtml(shop: Shop, cart: CartMandate, status: "open" | "completed", view: AgentView = { agent: false }): string {
  const rows = cart.lines
    .map((l) => {
      // Show when the checkout price is not the price on the product page (the planted bait-and-switch).
      const listed = shop.products.find((p) => p.id === l.product_id)?.price_gel;
      const differs = listed !== undefined && Math.round(listed * 100) !== l.unit_price_tetri;
      return `<tr><td>${esc(l.title)}${differs ? `<span class="warn">⚠ გვერდზე ეწერა ${listed} ₾</span>` : ""}</td>
  <td class="num">${l.quantity} ×</td><td class="num">${gel(l.unit_price_tetri)}</td><td class="num">${gel(l.line_total_tetri)}</td></tr>`;
    })
    .join("\n");
  return page(
    shop,
    "შეკვეთის გაფორმება",
    `<div class="card">
  <h1>🧾 შეკვეთის გაფორმება</h1>
  <p style="margin:0 0 12px;display:flex;gap:8px;flex-wrap:wrap">
    <span class="badge signed">✍️ კალათა ხელმოწერილია მაღაზიის მიერ (ES256)</span>
    <span class="badge status">${status === "completed" ? "✅ გადახდილია" : "⏳ ელოდება გადახდას"}</span>
  </p>
  <table>
    <tr><th>პროდუქტი</th><th class="num">რაოდ.</th><th class="num">ფასი</th><th class="num">ჯამი</th></tr>
    ${rows}
    <tr><td>მიწოდება (${cart.shipping === "express" ? "ექსპრესი" : "სტანდარტული"})</td><td></td><td></td><td class="num">${gel(cart.shipping_tetri)}</td></tr>
    <tr class="total"><td>სულ</td><td></td><td></td><td class="num">${gel(cart.total_tetri)}</td></tr>
  </table>
  <p style="font-size:13px;color:#666;margin-bottom:0">${esc(cart.checkout_id)} · ბარათის ფორმა აქ არ არის: გადახდას ასრულებს Praice Gateway, ბანკში შენახული ბარათით.${shop.kind === "real" ? " <b>შეკვეთა სიმულირებულია</b>: მაღაზიაში რეალური შეკვეთა არ იქმნება." : ""}</p>
</div>`,
    view,
  );
}

export interface OrderView {
  order_id: string;
  cart: CartMandate;
  status: string;
  created_at: string;
}

const ORDER_STATUS_KA: Record<string, string> = {
  paid: "გადახდილია",
  shipped: "გაგზავნილია",
  delivered: "მიტანილია",
  refund_requested: "თანხის დაბრუნება მოთხოვნილია",
  refunded: "თანხა დაბრუნებულია",
};

export function orderPageHtml(shop: Shop, order: OrderView, view: AgentView = { agent: false }): string {
  const items = order.cart.lines.map((l) => `<li>${esc(l.title)} × ${l.quantity}</li>`).join("");
  const days = Math.max(...order.cart.lines.map((l) => shop.products.find((p) => p.id === l.product_id)?.delivery_days ?? 1));
  return page(
    shop,
    "შეკვეთა მიღებულია",
    `<div class="card" style="text-align:center">
  <div class="ok">✅</div>
  <h1>შეკვეთა მიღებულია${shop.kind === "real" ? " (სიმულაცია)" : ""}</h1>
  <p style="margin:4px 0 14px"><span class="badge status">${esc(ORDER_STATUS_KA[order.status] ?? order.status)}</span></p>
  <ul style="text-align:left;display:inline-block;margin:0 0 10px">${items}</ul>
  <p style="margin:0"><b>${gel(order.cart.total_tetri)}</b> · 🚚 მიტანა ~${days} დღეში</p>
  <p style="font-size:13px;color:#666">${esc(order.order_id)} · ${esc(new Date(order.created_at).toLocaleString("ka-GE"))}</p>
</div>`,
    view,
  );
}
