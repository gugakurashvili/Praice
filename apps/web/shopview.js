// Full-screen shop viewer. The frame only ever shows a shop's OFFICIAL website: Megatechnica, iSpace and 2Nabiji,
// inside the app through the merchants service's checked redirect. Everything else is our data, drawn as a data card
// (photo, title, price, description), never as an imitation of a website: the fictional demo shops, and the products
// of Pharmadepot and GPC, whose pages refuse framing (frame-ancestors 'self'); for those the card links to the
// official page. A purchase on a real shop's own site would be a real purchase outside Praice, and the bar says so.
// "აგენტმა იყიდოს" hands the purchase to the agent, which buys through the signed mandate.
import { productCardHtml, productData } from "./live.js?v=14";

const ID = /^[\w-]{1,64}$/;
// The page shows as soon as it paints; the load event can take half a minute (trackers, chat widgets),
// so the "loading" pill is only a hint and leaves after a few seconds either way.
const PILL_MS = 4000;
// Real sites need scripts; they stay cross-origin, so they can't reach this page. No top navigation.
const SANDBOX_REAL = "allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/**
 * What the viewer shows: mode "frame" = the official website (checked redirect), mode "data" = our data card.
 * url is always the official page (or undefined for fictional shops); never a URL from a card or the agent.
 */
export function shopViewTarget(meta, shopId, productId) {
  const base = String(meta?.merchantsUrl ?? "").replace(/\/+$/, "");
  const shop = (meta?.shops ?? []).find((s) => s.id === shopId);
  if (!shop || !ID.test(shopId ?? "") || !ID.test(productId ?? "") || !/^https?:\/\//.test(base)) return null;
  if (shop.kind === "real") {
    if (!/^https:\/\//.test(shop.site ?? "")) return null;
    const host = new URL(shop.site).host.replace(/^www\./, "");
    const url = `${base}/shops/${shopId}/p/${productId}/original`;
    return shop.embed?.product
      ? { mode: "frame", url, addr: `${host}/…`, real: true, host }
      : { mode: "data", url, addr: `${host} · მონაცემები`, real: true, host };
  }
  return { mode: "data", url: undefined, addr: `${shop.name_ka ?? shop.name} · ფიქტიური დემო მაღაზია`, real: false, host: shop.name_ka ?? shop.name };
}

/**
 * Open the viewer for one product card. onBuy, when given, shows the "let the agent buy it" button.
 * Returns a close function.
 */
export function openShopView({ meta, card, onBuy }) {
  const target = shopViewTarget(meta, card.shop_id, card.product_id);
  if (!target) return null;
  const prevFocus = document.activeElement;
  const el = document.createElement("div");
  el.className = "sv";
  el.setAttribute("role", "dialog");
  el.setAttribute("aria-modal", "true");
  el.setAttribute("aria-label", `${card.shop_name ?? ""}: ${card.title ?? ""}`);
  el.innerHTML = `
    <div class="sv-win">
      <div class="sv-bar">
        <span class="lw-dots"><i></i><i></i><i></i></span>
        <span class="lw-addr"><span class="lw-lock">🔒</span><span class="lw-url sv-url"></span></span>
        <span class="sv-note"></span>
        <a class="sv-open" target="_blank" rel="noopener noreferrer">ოფიციალურ საიტზე ↗</a>
        ${onBuy ? `<button type="button" class="btn primary small sv-buy" title="აგენტი იყიდის მანდატით: ლიმიტები, დადასტურება, Flitt-ის სატესტო გადახდა">🤖 აგენტმა იყიდოს · ${esc(card.price_gel)} ₾</button>` : ""}
        <button type="button" class="sv-close" aria-label="დახურვა">✕</button>
      </div>
      <div class="sv-view ${target.mode === "data" ? "data" : ""}">
        ${target.mode === "frame" ? `<iframe title="${esc(card.shop_name)}" referrerpolicy="no-referrer"></iframe>` : `<div class="sv-data"></div>`}
        <div class="sv-loading" hidden></div>
      </div>
    </div>`;
  const ifr = el.querySelector("iframe");
  const loading = el.querySelector(".sv-loading");
  let timer = null;

  const load = () => {
    clearTimeout(timer);
    el.querySelector(".sv-url").textContent = target.addr;
    el.classList.toggle("real", target.real);
    const note = el.querySelector(".sv-note");
    note.className = `sv-note ${target.real ? "" : "ours"}`;
    note.textContent = target.mode === "frame"
      ? "ოფიციალური საიტი · აქ ნაყიდი ნამდვილი შესყიდვაა, Praice-ის გარეშე"
      : target.real
        ? `${target.host} სხვა საიტის შიგნით არ იხსნება · აქ ჩვენი მონაცემებია, ოფიციალური გვერდი ახალ ჩანართში`
        : "ფიქტიური დემო მაღაზია · საკუთარი საიტი არ აქვს, აქ ჩვენი მონაცემებია";
    const open = el.querySelector(".sv-open");
    open.hidden = !target.url;
    if (target.url) open.href = target.url;
    if (target.mode === "data") {
      const box = el.querySelector(".sv-data");
      const f = { overlay: null };
      box.innerHTML = productCardHtml(f, null);
      productData(card.shop_id, card.product_id).then((p) => {
        if (el.isConnected) box.innerHTML = p ? productCardHtml(f, p) : `<p class="sv-empty">მონაცემები ვერ ჩაიტვირთა</p>`;
      });
      return;
    }
    loading.hidden = false;
    loading.innerHTML = `<span><span class="dots"><i></i><i></i><i></i></span> იტვირთება ${esc(target.host)}…</span>`;
    // The sandbox applies from the next navigation, so it is set before the address.
    ifr.setAttribute("sandbox", SANDBOX_REAL);
    ifr.onload = () => {
      clearTimeout(timer);
      loading.hidden = true;
    };
    ifr.src = target.url;
    timer = setTimeout(() => (loading.hidden = true), PILL_MS);
  };

  const close = () => {
    clearTimeout(timer);
    document.removeEventListener("keydown", onKey);
    document.body.classList.remove("sv-open-body");
    el.remove();
    prevFocus?.focus?.();
  };
  const onKey = (e) => {
    if (e.key === "Escape") close();
  };

  el.addEventListener("click", (e) => {
    if (e.target === el || e.target.closest(".sv-close")) return close();
    if (e.target.closest(".sv-buy")) {
      close();
      onBuy?.();
    }
  });
  document.addEventListener("keydown", onKey);
  document.body.classList.add("sv-open-body");
  document.body.appendChild(el);
  load();
  el.querySelector(".sv-close").focus();
  return close;
}
