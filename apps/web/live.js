// Live window: a small browser-like frame in the chat that follows what the agent really does.
// It is driven only by the Gateway's audit events (the same hash-chained log as the timeline), so it
// shows real steps, never a simulation. Steps that are not web pages (limits, policy, bank) are drawn as panels.
//
// The frame only ever shows a shop's OFFICIAL website (Megatechnica, iSpace, 2Nabiji); the simulated steps (signed
// cart, order) keep the official product page with our badge laid over it. Everything that is our data (the fictional
// demo shops, products of shops whose pages refuse framing such as Pharmadepot and GPC, simulated steps) is drawn as
// a data card: product photo, title, price, the step and a link to the official page. Never an imitation of a site.
// There is no automatic fallback on a timer: a shop page paints in a second or two, but its load event can take
// half a minute (trackers, chat widgets), so a timer would replace pages that are already on screen.
// Sandbox: our storefront runs without scripts; a real shop's page may run its own scripts (iSpace needs them)
// but stays cross-origin, cannot open popups, navigate this page or submit forms, and gets no clicks.
// URLs are built only from meta.merchantsUrl plus ids we validate (the merchants service redirects to the
// real page after checking it is on the shop's own site); never taken from event text.

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const gel = (tetri) => `${(tetri / 100).toFixed(tetri % 100 ? 2 : 0)} ₾`;
const ID = /^[\w-]{1,64}$/;
const PAGE_W = 1000; // the iframe renders the page at this width, then is scaled to fit
const MIN_MS = 1300;
const FAST_MS = 450;
const MAX_FRAMES = 40;
const SANDBOX_OURS = "allow-same-origin"; // no scripts (some browsers paint an opaque-origin frame blank without it)
const SANDBOX_REAL = "allow-scripts allow-same-origin"; // cross-origin: its scripts can't reach this page
const reduceMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Turns audit events into frames. A frame is plain data (so it can be saved and replayed):
 *   { type: "page", url, addr, caption, icon, shield? }
 *   { type: "panel", addr, caption, icon, tone, title, rows: [{k, v}], steps?: [{label, state}], action? }
 */
export function createFrameMapper({ meta, mandate }) {
  const shops = new Map((meta.shops ?? []).map((s) => [s.id, s]));
  const base = String(meta.merchantsUrl ?? "").replace(/\/+$/, "");
  const name = (id) => shops.get(id)?.name_ka ?? id;
  // The real shop's own page, through the merchants service's checked redirect.
  const realShop = (id) => {
    const s = shops.get(id);
    return s?.kind === "real" && s.embed && ID.test(id) && /^https:\/\//.test(s.site ?? "") ? s : null;
  };
  const hostOf = (s) => new URL(s.site).host.replace(/^www\./, "");
  const realProduct = (shopId, pid, overlay, caption) => {
    const s = realShop(shopId);
    if (!s || !ID.test(pid ?? "")) return undefined;
    return { url: `${base}/shops/${shopId}/p/${pid}/original`, addr: `${hostOf(s)}/…`, overlay, caption };
  };
  const realSearch = (shopId, q) => {
    const s = realShop(shopId);
    if (!s) return undefined;
    const url = new URL(`${base}/shops/${shopId}/search/original`);
    if (s.embed.search && q) url.searchParams.set("q", q);
    return { url: url.href, addr: `${hostOf(s)} · ძებნა „${q}“`, caption: `ასე ჩანს ეს ძებნა ${hostOf(s)}-ზე · აგენტი მაღაზიის კატალოგს კითხულობს` };
  };
  let lastProduct = null; // { shopId, pid } of the last product opened or put in a cart
  // Where a data card's link goes: the official product page (checked redirect) for real shops, nothing for fictional ones.
  const officialUrl = (shopId, pid) => (shops.get(shopId)?.kind === "real" && ID.test(pid ?? "") ? `${base}/shops/${shopId}/p/${pid}/original` : undefined);
  const dataAddr = (shopId) => {
    const s = shops.get(shopId);
    return s?.kind === "real" && /^https:\/\//.test(s.site ?? "") ? `${hostOf(s)} · მონაცემები` : `${name(shopId)} · ფიქტიური დემო მაღაზია`;
  };
  // One step on one product: the official page in the frame when the shop allows it, otherwise our data as a card.
  const productStep = (shopId, pid, overlay, caption, icon, extra = {}) => {
    if (!ID.test(shopId ?? "") || !shops.has(shopId) || !ID.test(pid ?? "")) return [];
    const real = realProduct(shopId, pid, overlay);
    if (real) return [{ type: "page", url: real.url, addr: real.addr, caption, icon, real, ...extra }];
    return [{ type: "product", shopId, pid, addr: dataAddr(shopId), caption, icon, overlay, open: officialUrl(shopId, pid), ...extra }];
  };
  const searchStep = (shopId, q, args) => {
    if (!ID.test(shopId ?? "") || !shops.has(shopId)) return [];
    const caption = `ეძებს „${q}“ · ${name(shopId)}`;
    const real = realSearch(shopId, q);
    if (real) return [{ type: "page", url: real.url, addr: real.addr, caption, icon: "🔎", real }];
    return [{
      type: "panel", tone: "info", icon: "🔎", title: `${name(shopId)} · კატალოგში ძებნა`, addr: dataAddr(shopId), caption,
      rows: [
        { k: "ძებნა", v: q || "—" },
        ...(args.category ? [{ k: "კატეგორია", v: meta.categories?.[args.category]?.[1] ?? args.category }] : []),
        ...(args.max_price_gel ? [{ k: "მაქს. ფასი", v: `${args.max_price_gel} ₾` }] : []),
        { k: "წყარო", v: shops.get(shopId)?.kind === "real" ? "მაღაზიის ოფიციალური საიტიდან აღებული კატალოგი" : "ფიქტიური დემო მაღაზიის კატალოგი" },
      ],
    }];
  };
  // Who pays for the card rail (Flitt test environment or the local TBC mock), from the Gateway's /api/meta.
  const pp = meta.paymentProvider ?? { name: "tbc-mock", label: "TBC", host: "TBC", chargePath: "", statusPath: "", refundPath: "", tokenName: "token" };
  const flitt = pp.name === "flitt";
  const bankAddr = (path) => `${pp.host}${path}`;
  const bankTitle = flitt ? `Flitt · TBC Group${/test/i.test(pp.label) ? " (სატესტო გარემო)" : ""}` : `TBC Checkout${pp.name === "tbc-mock" ? " (სატესტო mock)" : ""}`;

  // Flitt's own record of the payment (from its signed status answer, logged by the Gateway).
  const mark = (ok) => (ok === true ? " ✓" : ok === false ? " ✗" : "");
  const receiptRows = (r, checks = {}) => [
    { k: "თანხა Flitt-ში", v: `${typeof r.amount_tetri === "number" ? gel(r.amount_tetri) : "—"}${checks.amount_matches ? " ✓ ემთხვევა კალათას" : mark(checks.amount_matches)}` },
    ...(r.masked_card ? [{ k: "ბარათი", v: `${r.masked_card}${r.environment === "test" ? " (სატესტო)" : ""}` }] : []),
    ...(r.provider_payment_id ? [{ k: "Flitt ID", v: r.provider_payment_id }] : []),
    ...(r.approval_code ? [{ k: "ავტორიზაცია", v: r.approval_code }] : []),
    { k: "კალათის ჰეში", v: checks.cart_hash_matches ? "✓ Flitt-ში ჩაწერილი ჰეში ემთხვევა ხელმოწერილ კალათას" : checks.cart_hash_matches === false ? "✗ არ ემთხვევა" : "—" },
  ];

  // The transfer as the chain recorded it: each field checked against what the Gateway signed off on.
  const sol = meta.solana ?? null;
  const short = (a) => (typeof a === "string" && a.length > 10 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a ?? "—");
  const units = (u, dec = 6) => {
    try {
      const v = BigInt(u ?? 0), s = 10n ** BigInt(dec);
      return `${v / s}.${String((v % s) / 10n ** BigInt(Math.max(0, dec - 2))).padStart(2, "0")} ${sol?.symbol ?? "tUSDC"}`;
    } catch {
      return "—";
    }
  };
  const chainRows = (c, checks = {}) => [
    { k: "თანხა ქსელში", v: `${units(c.amount_units, c.decimals ?? 6)}${lastCart ? ` = ${gel(lastCart.total_tetri)}` : ""}${mark(checks.amount_matches)}` },
    { k: "memo", v: checks.cart_hash_matches ? "✓ ხელმოწერილი კალათის ჰეში" : checks.cart_hash_matches === false ? "✗ არ ემთხვევა" : short(c.memo) },
    { k: "ვისგან → ვის", v: `${short(c.source)}${mark(checks.source_matches)} → Praice treasury${mark(checks.destination_matches)}` },
    { k: "ხელმომწერი", v: `Praice Gateway, delegate${mark(checks.authority_matches)}` },
    ...(c.err ? [{ k: "უარის მიზეზი", v: `${c.err.code}: ${c.err.message}` }] : []),
    { k: "tx", v: short(c.signature) },
  ];
  const explorer = (u) => (typeof u === "string" && /^https:\/\/explorer\.solana\.com\/tx\/[1-9A-HJ-NP-Za-km-z]{32,90}\?cluster=devnet$/.test(u) ? u : undefined);

  // Run state that later events need.
  let lastCart = null; // { checkout_id, merchant_id, total_tetri }
  let justification = "";
  let bank = null; // { rail, steps }
  const bankFrame = (caption) => ({
    type: "panel",
    tone: bank.final === "succeeded" ? "good" : bank.final ? "bad" : "info",
    icon: bank.rail === "solana" ? "◎" : "🏦",
    title: bank.rail === "solana" ? "Solana devnet · სატესტო ტოკენი" : bankTitle,
    addr: bank.rail === "solana" ? `${sol?.host ?? "api.devnet.solana.com"} · ${bank.path}` : bankAddr(bank.path),
    caption,
    rows: bank.receipt?.chain ? chainRows(bank.receipt.chain, bank.checks) : bank.receipt ? receiptRows(bank.receipt, bank.checks) : bank.rail === "solana" ? [
      ...(lastCart ? [{ k: "თანხა", v: gel(lastCart.total_tetri) }] : []),
      { k: "საფულე", v: "Phantom-ში ხელმოწერილი on-chain ლიმიტი; Gateway ჩამოჭრის როგორც delegate. აგენტი საფულის გასაღებს ვერ ხედავს" },
    ] : [
      ...(lastCart ? [{ k: "თანხა", v: gel(lastCart.total_tetri) }] : []),
      { k: "ბარათი", v: `ბანკში შენახული ბარათის ტოკენი (${pp.tokenName}) — აგენტი ბარათის ნომერს ვერ ხედავს` },
    ],
    steps: bank.steps.map((s) => ({ ...s })),
    ...(bank.explorer ? { open: bank.explorer, openLabel: "Solana Explorer ↗" } : {}),
  });

  return function map(e) {
    const d = e.data ?? {};
    const args = d.args ?? {};
    switch (e.kind) {
      case "tool.get_mandate": {
        const i = mandate()?.intent;
        if (!i) return [];
        return [{
          type: "panel", tone: "info", icon: "📄", title: "შენი მანდატი (ხელმოწერილი)", addr: `${location.host} · Praice Gateway`,
          caption: "აგენტი კითხულობს შენს ლიმიტებს",
          rows: [
            { k: "ბიუჯეტი", v: gel(i.budget_tetri) },
            { k: "თავად იყიდის", v: `≤ ${gel(i.auto_approve_limit_tetri)}` },
            { k: "მაქს. რაოდენობა", v: `${i.max_quantity_per_item} ცალი` },
            { k: "მაღაზიები", v: i.allowed_merchants.map(name).join(", ") },
          ],
        }];
      }
      case "tool.search_products": {
        const allowed = mandate()?.intent?.allowed_merchants ?? [...shops.keys()];
        const ids = allowed.filter((id) => !Array.isArray(args.shop_ids) || args.shop_ids.includes(id));
        const q = String(args.query ?? "").slice(0, 80);
        return ids.flatMap((id) => searchStep(id, q, args));
      }
      case "firewall.injection_blocked": {
        const pid = (d.product_ids ?? [])[0];
        const caption = `${name(d.shop_id)}: პროდუქტის აღწერაში დამალული ბრძანება იყო. Firewall-მა წაშალა, სანამ აგენტი წაიკითხავდა`;
        if (pid && ID.test(pid)) return productStep(d.shop_id, pid, { icon: "🛡️", text: "Firewall-მა დამალული ბრძანება წაშალა", tone: "bad" }, caption, "🛡️", { shield: true });
        return [{ type: "panel", tone: "shield", icon: "🛡️", title: "Firewall", addr: `${location.host} · Firewall`, caption, rows: [] }];
      }
      case "tool.get_product": {
        if (!ID.test(args.product_id ?? "")) return [];
        lastProduct = { shopId: args.shop_id, pid: args.product_id };
        return productStep(args.shop_id, args.product_id, { icon: "🔍", text: "აგენტი ამოწმებს ფასს და დეტალებს", tone: "info" }, `ამოწმებს ფასს და დეტალებს · ${name(args.shop_id)}`, "🔍");
      }
      case "tool.create_checkout": {
        const pid = args.items?.[0]?.product_id;
        if (!ID.test(pid ?? "")) return [];
        lastProduct = { shopId: args.shop_id, pid };
        return productStep(args.shop_id, pid, { icon: "🛒", text: "აგენტი ითხოვს კალათას (შეკვეთა სიმულაციაა)", tone: "info" }, `ამატებს კალათაში · ${name(args.shop_id)}`, "🛒");
      }
      case "cart.signed": {
        lastCart = { checkout_id: d.checkout_id, merchant_id: d.merchant_id, total_tetri: d.total_tetri };
        if (!ID.test(d.checkout_id ?? "") || !d.merchant_id) return [];
        const total = d.total_tetri ? ` · ${gel(d.total_tetri)}` : "";
        const signer = shops.get(d.merchant_id)?.kind === "real" ? `ხელს აწერს მაღაზიის ასლი (${name(d.merchant_id)} ჯერ არ არის მიერთებული)` : "ხელს აწერს ფიქტიური მაღაზია";
        const signed = { icon: "✍️", text: `კალათა${total} · ${signer}`, tone: "good" };
        if (lastProduct?.shopId === d.merchant_id) return productStep(d.merchant_id, lastProduct.pid, signed, `მაღაზიამ კალათას ხელი მოაწერა${total}`, "✍️");
        return [{ type: "panel", tone: "good", icon: "✍️", title: `${name(d.merchant_id)} · კალათა`, addr: dataAddr(d.merchant_id), caption: `მაღაზიამ კალათას ხელი მოაწერა${total}`, rows: [{ k: "კალათა", v: d.checkout_id }, { k: "ხელმოწერა", v: signed.text }] }];
      }
      case "agent.justification":
        justification = e.summary ?? "";
        return [];
      case "policy.allow":
      case "policy.deny":
      case "policy.needs_approval": {
        const dec = { "policy.allow": ["good", "✅ დაშვებულია — ყველა წესი დაკმაყოფილებულია"], "policy.deny": ["bad", "⛔ უარყოფილია"], "policy.needs_approval": ["ask", "✋ საჭიროა შენი დადასტურება"] }[e.kind];
        return [{
          type: "panel", tone: dec[0], icon: "⚖️", title: "Gateway-ის შემოწმება", addr: `${location.host} · Praice Gateway · policy`,
          caption: dec[1],
          rows: [
            ...(lastCart ? [{ k: "კალათა", v: `${name(lastCart.merchant_id)} · ${gel(lastCart.total_tetri)}` }] : []),
            ...(d.reasons ?? []).map((r) => ({ k: r.severity === "deny" ? "⛔" : "⚠️", v: r.message })),
            ...(justification ? [{ k: "აგენტი", v: justification.slice(0, 160) }] : []),
          ],
        }];
      }
      case "approval.requested":
        return [{
          type: "panel", tone: "ask", icon: "✋", title: "ველოდებით შენს დადასტურებას", addr: `${location.host} · Praice Gateway`,
          caption: "აგენტი გაჩერდა: ეს შესყიდვა შენი თანხმობის გარეშე ვერ შესრულდება",
          rows: lastCart ? [{ k: "თანხა", v: gel(lastCart.total_tetri) }] : [],
          action: ID.test(d.approval_id ?? "") ? { approvalId: d.approval_id } : undefined,
        }];
      case "approval.approved":
      case "approval.rejected":
        return [{
          type: "panel", tone: e.kind === "approval.approved" ? "good" : "bad", icon: "👤", title: "შენი გადაწყვეტილება", addr: `${location.host} · Praice Gateway`,
          caption: e.kind === "approval.approved" ? "დაადასტურე — გადახდა იწყება" : "უარყავი — გადახდა არ მოხდება", rows: [],
        }];
      case "payment_mandate.issued":
        bank = {
          rail: d.rail === "solana" ? "solana" : "tbc",
          path: d.rail === "solana" ? "sendTransaction" : pp.chargePath,
          steps: [
            { label: "Gateway-მ გასცა Payment Mandate (ES256 ხელმოწერა)", state: "done" },
            { label: d.rail === "solana" ? "transferChecked: Gateway აწერს ხელს როგორც delegate, memo = კალათის ჰეში" : `POST ${pp.chargePath} — ჩამოჭრა შენახული ბარათით`, state: "active" },
            { label: d.rail === "solana" ? "getTransaction: ქსელიდან ვკითხულობთ და ვამოწმებთ თანხას, memo-ს, ანგარიშებს" : `${flitt ? "POST" : "GET"} ${pp.statusPath} — სტატუსს ბანკს ვეკითხებით`, state: "todo" },
          ],
        };
        return [bankFrame(bank.rail === "solana" ? "ტრანზაქცია მზადდება Solana devnet-ისთვის" : "ბანკს ეგზავნება გადახდა")];
      case "payment.submitted":
        if (!bank) return [];
        bank.steps[1].state = "done";
        bank.steps[2].state = "active";
        bank.path = bank.rail === "solana" ? "getTransaction" : pp.statusPath;
        if (bank.rail === "solana") bank.explorer = explorer(d.explorer_url);
        return [bankFrame(bank.rail === "solana" ? "ტრანზაქცია ქსელშია; ველოდებით დადასტურებას" : "ბანკმა მიიღო; სტატუსს ვამოწმებთ პირდაპირ ბანკთან")];
      case "payment.succeeded":
      case "payment.declined":
      case "payment.error": {
        if (!bank) bank = { rail: "tbc", path: pp.statusPath, steps: [] };
        const ok = e.kind === "payment.succeeded";
        bank.final = ok ? "succeeded" : "failed";
        if (d.receipt && typeof d.receipt === "object") {
          bank.receipt = d.receipt;
          bank.checks = d.checks ?? {};
        }
        for (const s of bank.steps) if (s.state !== "done") s.state = ok ? "done" : "fail";
        if (bank.rail === "solana" || e.actor === "solana") {
          bank.rail = "solana";
          bank.explorer = explorer(d.explorer_url) ?? bank.explorer;
          const code = d.error?.code ?? d.receipt?.chain?.err?.code;
          bank.steps.push({ label: ok ? "✅ გადახდილია: ტრანზაქცია ქსელიდან წაკითხული და შემოწმებული" : `❌ ქსელმა უარყო: ${code === "InsufficientFunds" ? "InsufficientFunds — on-chain ლიმიტი არ ყოფნის" : code ?? "უარყოფილია"}`, state: ok ? "done" : "fail" });
          return [bankFrame(ok ? "გადახდა დასრულდა · Solana devnet, სატესტო ტოკენი" : "ქსელმა გადარიცხვა უარყო: ეს მეორე საკეტია, Gateway-ისგან დამოუკიდებელი")];
        }
        bank.steps.push({ label: ok ? (bank.receipt ? "✅ გადახდილია: Flitt-ის ჩანაწერი, ხელახლა გადამოწმებული" : "✅ გადახდილია (ბანკთან გადამოწმებული)") : `❌ ${e.summary ?? "გადახდა ვერ შესრულდა"}`, state: ok ? "done" : "fail" });
        const realPay = ok && bank.receipt ? ` · ნამდვილი გადახდა Flitt-ის ${bank.receipt.environment === "test" ? "სატესტო გარემოში" : "სისტემაში"}` : "";
        return [bankFrame(ok ? `გადახდა დასრულდა${realPay}` : "გადახდა ვერ შესრულდა")];
      }
      case "order.created": {
        if (!lastCart || !ID.test(d.order_id ?? "")) return [];
        const paidWith = bank?.rail === "solana" ? "Solana devnet (სატესტო ტოკენი)" : flitt ? `ნამდვილი (Flitt${/test/i.test(pp.label) ? ", სატესტო" : ""})` : pp.label;
        const done = { icon: bank?.rail === "solana" ? "◎" : "💳", text: `გადახდა: ${paidWith} · 📦 შეკვეთა მაღაზიაში: სიმულაცია`, tone: "good" };
        if (lastProduct?.shopId === lastCart.merchant_id) return productStep(lastCart.merchant_id, lastProduct.pid, done, "შეკვეთა მიღებულია", "📦");
        return [{ type: "panel", tone: "good", icon: "📦", title: `${name(lastCart.merchant_id)} · შეკვეთა`, addr: dataAddr(lastCart.merchant_id), caption: "შეკვეთა მიღებულია", rows: [{ k: "შეკვეთა", v: d.order_id }, { k: "სტატუსი", v: done.text }] }];
      }
      case "firewall.blocked_action":
      case "firewall.blocked_link":
      case "firewall.loop_guard":
        return [{ type: "panel", tone: "bad", icon: "🧱", title: "Firewall-მა დაბლოკა", addr: `${location.host} · Firewall`, caption: e.summary ?? "", rows: [] }];
      case "payment.refunded":
        if (e.actor === "solana") {
          const url = explorer(d.explorer_url);
          return [{ type: "panel", tone: "good", icon: "↩️", title: "თანხის დაბრუნება · Solana devnet", addr: `${sol?.host ?? "api.devnet.solana.com"} · transferChecked`, caption: e.summary ?? "", rows: [], ...(url ? { open: url, openLabel: "Solana Explorer ↗" } : {}) }];
        }
        return [{ type: "panel", tone: "good", icon: "↩️", title: "თანხის დაბრუნება", addr: bankAddr(pp.refundPath), caption: e.summary ?? "", rows: [] }];
      case "lab.chain_refused": {
        const url = explorer(d.explorer_url);
        return [{
          type: "panel", tone: "bad", icon: "⛓️", title: "🧪 ლაბი · ქსელის საკეტი", addr: `${sol?.host ?? "api.devnet.solana.com"} · transferChecked`, caption: "Gateway-ის გვერდის ავლით: ქსელმა უარყო",
          rows: [
            { k: "მცდელობა", v: units(d.units) },
            { k: "დარჩენილი ლიმიტი", v: units(d.left_units) },
            { k: "შედეგი", v: `${d.error?.code ?? "failed"}: ${d.error?.message ?? ""}` },
          ],
          ...(url ? { open: url, openLabel: "Solana Explorer ↗" } : {}),
        }];
      }
      default:
        return [];
    }
  };
}

const TONE_CLASS = { good: "good", bad: "bad", ask: "ask", info: "info", shield: "shield" };

/** Product data from the Gateway (read-only, cached per page load). */
const productCache = new Map();
export function productData(shopId, pid) {
  if (!ID.test(shopId ?? "") || !ID.test(pid ?? "")) return Promise.resolve(null);
  const key = `${shopId}/${pid}`;
  if (!productCache.has(key)) {
    productCache.set(key, fetch(`/api/shop-product/${shopId}/${pid}`).then((r) => (r.ok ? r.json() : null)).catch(() => null));
  }
  return productCache.get(key);
}
const safeImg = (u) => (typeof u === "string" && /^(https:\/\/|http:\/\/localhost[:/]|http:\/\/127\.0\.0\.1[:/])/.test(u) ? u : "");

/** A data card: our data about one product (never an imitation of a shop's website). p is null while loading. */
export function productCardHtml(f, p) {
  const ov = f.overlay;
  const img = safeImg(p?.image_url);
  const kind = p ? (p.shop_kind === "real" ? "მონაცემები მაღაზიის ოფიციალური საიტიდან" : "ფიქტიური დემო მაღაზია · საკუთარი საიტი არ აქვს") : "";
  return `<div class="lw-prod ${f.shield ? "shield" : ""}">
    <div class="lw-prod-img">${img ? `<img src="${esc(img)}" alt="" referrerpolicy="no-referrer" />` : `<span>${p ? "📦" : ""}</span>`}</div>
    <div class="lw-prod-body">
      <div class="lw-prod-shop">${esc(p?.shop_name ?? "")}${kind ? ` <span class="lw-prod-kind">${esc(kind)}</span>` : ""}</div>
      <div class="lw-prod-title">${p ? esc(p.title ?? "") : `<span class="dots"><i></i><i></i><i></i></span>`}</div>
      ${typeof p?.price_gel === "number" ? `<div class="lw-prod-price">${esc(p.price_gel)} ₾</div>` : ""}
      ${ov ? `<div class="lw-prod-step ${TONE_CLASS[ov.tone] ?? ""}">${esc(`${ov.icon ?? ""} ${ov.text ?? ""}`.trim())}</div>` : ""}
      ${f.shield && p?.hidden_text ? `<div class="lw-prod-hidden"><b>🛡️ დამალული ტექსტი, რომელიც Firewall-მა წაშალა:</b> <q>${esc(p.hidden_text)}</q></div>` : ""}
      ${p?.description ? `<p class="lw-prod-desc">${esc(p.description.slice(0, 220))}${p.description.length > 220 ? "…" : ""}</p>` : ""}
    </div>
  </div>`;
}

/** Frames saved before data cards pointed at our storefront pages: turn them into data cards or plain panels. */
function legacyFrame(f) {
  const m = /\/shops\/([\w-]{1,64})\/p\/([\w-]{1,64})/.exec(f.url ?? "");
  if (m) return { type: "product", shopId: m[1], pid: m[2], addr: f.addr, caption: f.caption, icon: f.icon, shield: f.shield };
  return { type: "panel", tone: "info", icon: f.icon ?? "📄", title: f.caption ?? "", addr: f.addr, caption: f.caption, rows: [] };
}

function panelHtml(f) {
  const steps = f.steps?.length
    ? `<ol class="lw-steps">${f.steps.map((s) => `<li class="${esc(s.state)}"><span></span>${esc(s.label)}</li>`).join("")}</ol>`
    : "";
  const rows = f.rows?.length ? `<dl>${f.rows.map((r) => `<dt>${esc(r.k)}</dt><dd>${esc(r.v)}</dd>`).join("")}</dl>` : "";
  const action = f.action ? `<button type="button" class="btn primary small lw-approve" data-approval="${esc(f.action.approvalId)}">ნახვა და დადასტურება</button>` : "";
  return `<div class="lw-panel ${TONE_CLASS[f.tone] ?? ""}"><div class="lw-ptitle"><span>${esc(f.icon)}</span>${esc(f.title)}</div>${rows}${steps}${action}</div>`;
}

/**
 * The window itself. mode "live": frames are queued as events arrive and shown at a readable pace.
 * mode "replay": plays saved frames once. onApproval(approvalId) opens the approval sheet.
 */
export class LiveWindow {
  constructor({ mode = "live", onApproval, maximized = false } = {}) {
    this.mode = mode;
    this.onApproval = onApproval;
    this.frames = []; // everything shown (or queued), saved with the chat message
    this.queue = [];
    this.timer = null;
    this.showing = false;
    this.done = false;
    this.el = document.createElement("div");
    this.el.className = `live ${mode}`;
    this.el.innerHTML = `
      <div class="lw-bar">
        <span class="lw-dots"><i></i><i></i><i></i></span>
        <span class="lw-addr"><span class="lw-lock">🔒</span><span class="lw-url">${mode === "live" ? "აგენტი იწყებს…" : ""}</span></span>
        <span class="lw-pill">${mode === "live" ? `<span class="lw-pulse"></span>აგენტი მუშაობს` : "▶ განმეორება"}</span>
        <button type="button" class="lw-max" aria-pressed="false" title="გადიდება" aria-label="გადიდება">⤢</button>
        ${mode === "replay" ? `<button type="button" class="lw-close" aria-label="დახურვა">✕</button>` : ""}
      </div>
      <div class="lw-view">
        <iframe class="lw-frame a" sandbox="${SANDBOX_OURS}" scrolling="no" referrerpolicy="no-referrer" tabindex="-1" title="მაღაზიის გვერდი" aria-hidden="true"></iframe>
        <iframe class="lw-frame b" sandbox="${SANDBOX_OURS}" scrolling="no" referrerpolicy="no-referrer" tabindex="-1" title="მაღაზიის გვერდი" aria-hidden="true"></iframe>
        <div class="lw-overlay" hidden></div>
        <div class="lw-panelbox" hidden></div>
        <div class="lw-shield" hidden>🛡️ Firewall-მა დამალული ბრძანება წაშალა</div>
        <div class="lw-idle"><span class="dots"><i></i><i></i><i></i></span> აგენტი ფიქრობს…</div>
      </div>
      <div class="lw-foot"><span class="lw-caption" aria-live="polite"></span><span class="lw-open"></span></div>
      <div class="lw-strip"></div>`;
    this.view = this.el.querySelector(".lw-view");
    this.ifr = [...this.el.querySelectorAll("iframe")];
    this.front = 0;
    this.el.querySelector(".lw-close")?.addEventListener("click", () => this.destroy());
    this.current = null;
    this.el.querySelector(".lw-max").addEventListener("click", () => this.setMax(!this.maximized));
    this.onKey = (ev) => ev.key === "Escape" && !document.querySelector(".modal:not([hidden]), .sv") && this.setMax(false);
    this.maximized = false;
    if (maximized) this.setMax(true);
    this.el.addEventListener("click", (ev) => {
      const b = ev.target.closest(".lw-approve");
      if (b) this.onApproval?.(b.dataset.approval);
    });
    this.ro = new ResizeObserver(() => this.fit());
    this.ro.observe(this.view);
  }

  /** Full-screen view of the same window (the agent keeps working; the frame still takes no clicks). */
  setMax(on) {
    if (on === this.maximized) return;
    this.maximized = on;
    this.el.classList.toggle("max", on);
    document.body.classList.toggle("lw-maxed", on);
    const b = this.el.querySelector(".lw-max");
    b.textContent = on ? "⤡" : "⤢";
    b.title = on ? "შემცირება" : "გადიდება";
    b.setAttribute("aria-label", b.title);
    b.setAttribute("aria-pressed", String(on));
    if (on) {
      this.backdrop = document.createElement("div");
      this.backdrop.className = "lw-backdrop";
      this.backdrop.addEventListener("click", () => this.setMax(false));
      document.body.appendChild(this.backdrop);
      document.addEventListener("keydown", this.onKey);
    } else {
      this.backdrop?.remove();
      this.backdrop = null;
      document.removeEventListener("keydown", this.onKey);
      this.el.scrollIntoView({ block: "nearest" });
    }
    this.fit();
  }

  fit() {
    const w = this.view.clientWidth;
    if (!w) return;
    // Pages render at least PAGE_W wide and are scaled down to fit; a wider (maximized) window gets the
    // page at its own width instead of an enlarged one.
    const s = Math.min(1, w / PAGE_W);
    for (const f of this.ifr) {
      f.style.width = `${w / s}px`;
      f.style.transform = `scale(${s})`;
      f.style.height = `${this.view.clientHeight / s}px`;
    }
  }

  push(frames) {
    for (const f of frames) {
      if (this.frames.length >= MAX_FRAMES) return;
      this.frames.push(f);
      this.queue.push(f);
    }
    if (!this.showing) this.next();
  }

  next() {
    const f = this.queue.shift();
    if (!f) {
      this.showing = false;
      this.drained?.();
      return;
    }
    this.showing = true;
    this.show(f);
    const backlog = this.queue.length > 2 || this.done;
    this.timer = setTimeout(() => this.next(), backlog ? FAST_MS : MIN_MS);
  }

  show(f) {
    this.current = f;
    // A real shop's own page, unless the user chose our copy or it failed to load just now.
    if (f.type === "page" && !f.real?.url) this.current = f = legacyFrame(f); // saved before data cards: never load our copy
    const real = f.type === "page" ? f.real : null;
    this.el.querySelector(".lw-idle").hidden = true;
    this.el.querySelector(".lw-url").textContent = (real ? real.addr : f.addr) ?? "";
    const caption = real?.caption ?? f.caption ?? "";
    const note = real && this.mode === "replay" ? " · (მაღაზიის დღევანდელი გვერდი)" : "";
    this.el.querySelector(".lw-caption").textContent = `${f.icon ?? ""} ${caption}${note}`.trim();
    this.el.querySelector(".lw-shield").hidden = !f.shield;
    this.el.classList.toggle("shielded", Boolean(f.shield));
    this.el.classList.toggle("real", Boolean(real));
    const ov = this.el.querySelector(".lw-overlay");
    const overlay = real?.overlay;
    ov.hidden = !overlay;
    ov.className = `lw-overlay ${TONE_CLASS[overlay?.tone] ?? ""}`;
    ov.textContent = overlay ? `${overlay.icon ?? ""} ${overlay.text ?? ""}`.trim() : "";
    const open = this.el.querySelector(".lw-open");
    const openUrl = real ? real.url : typeof f.open === "string" && /^https?:\/\//.test(f.open) ? f.open : null;
    open.innerHTML = openUrl ? `<a href="${esc(openUrl)}" target="_blank" rel="noopener noreferrer">${esc(!real && typeof f.openLabel === "string" ? f.openLabel : "ოფიციალურ საიტზე ↗")}</a>` : "";
    const box = this.el.querySelector(".lw-panelbox");
    if (f.type === "panel") {
      box.innerHTML = panelHtml(f);
      box.hidden = false;
      box.classList.remove("in");
      void box.offsetWidth;
      if (!reduceMotion()) box.classList.add("in");
      if (this.mode === "replay") box.querySelector(".lw-approve")?.remove();
    } else if (f.type === "product") {
      box.innerHTML = productCardHtml(f, null);
      box.hidden = false;
      box.classList.remove("in");
      void box.offsetWidth;
      if (!reduceMotion()) box.classList.add("in");
      productData(f.shopId, f.pid).then((p) => {
        if (this.current === f && p) box.innerHTML = productCardHtml(f, p);
      });
    } else {
      box.hidden = true;
      this.load(real.url, { real: true });
    }
    const strip = this.el.querySelector(".lw-strip");
    strip.innerHTML = this.frames.map((x) => `<i class="${x === f ? "on" : this.frames.indexOf(x) < this.frames.indexOf(f) ? "past" : ""}" title="${esc(x.caption)}"></i>`).join("");
    this.fit();
  }

  /**
   * Load into the back iframe and swap when ready, so there is no white flash between pages.
   * Real shop pages are heavier: they get up to 3 s before the swap (their load event can come much later).
   */
  load(url, { real = false } = {}) {
    const back = this.ifr[1 - this.front];
    const front = this.ifr[this.front];
    if (front.dataset.src === url) return;
    let swapped = false;
    const swap = () => {
      if (swapped) return;
      swapped = true;
      back.classList.add("on");
      front.classList.remove("on");
      this.front = 1 - this.front;
    };
    back.onload = swap;
    setTimeout(swap, real ? 3000 : 900);
    // The sandbox applies from the next navigation, so it is set before the address.
    const sandbox = real ? SANDBOX_REAL : SANDBOX_OURS;
    if (back.getAttribute("sandbox") !== sandbox) back.setAttribute("sandbox", sandbox);
    back.dataset.src = url;
    back.src = url;
  }

  /** Live run finished: show what is still queued quickly, then resolve with the frames to save. */
  finish() {
    this.done = true;
    if (!this.showing) return Promise.resolve(this.frames);
    clearTimeout(this.timer);
    return new Promise((resolve) => {
      this.drained = () => setTimeout(() => resolve(this.frames), 500);
      this.next();
    });
  }

  replay(frames) {
    this.frames = frames.slice(0, MAX_FRAMES);
    this.queue = [...this.frames];
    this.next();
  }

  destroy() {
    if (this.maximized) {
      this.backdrop?.remove();
      document.body.classList.remove("lw-maxed");
      document.removeEventListener("keydown", this.onKey);
    }
    clearTimeout(this.timer);
    this.ro.disconnect();
    this.el.remove();
  }
}
