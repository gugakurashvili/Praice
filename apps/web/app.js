// Praice web UI (plain ES module, no build step). Talks to the Gateway (same origin)
// and to the Agent service (CORS). All shop- and agent-provided text is escaped before display.
import { LiveWindow, createFrameMapper } from "./live.js?v=14";
import { connect as phantomConnect, findPhantom, fmtUnits, isExplorer, shortAddr, signPrepared } from "./solana.js?v=1";
import { openShopView, shopViewTarget } from "./shopview.js?v=7";
import { openLab } from "./lab.js?v=7";

// The bank page opens in a popup named "mandate-bank"; after the card is saved the bank sends that popup
// back to this app. The main window is already watching the mandate, so the popup just closes itself.
if (window.name === "mandate-bank" && window.opener && !window.opener.closed) {
  try {
    window.opener.focus();
  } catch {}
  window.close();
}
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const gel = (tetri) => `${(tetri / 100).toFixed(tetri % 100 ? 2 : 0)} ₾`;

const CATEGORIES = {
  laptop_bags: ["🎒", "ლეპტოპის ჩანთები"], headphones: ["🎧", "ყურსასმენები"], chargers: ["🔌", "დამტენები"],
  powerbanks: ["🔋", "პაუერბანკები"], mice: ["🖱️", "მაუსები"], keyboards: ["⌨️", "კლავიატურები"],
  phone_cases: ["📱", "ქეისები"], laptops: ["💻", "ლეპტოპები"], phones: ["📞", "ტელეფონები"],
  vitamins: ["💊", "ვიტამინები"], cosmetics: ["🧴", "კოსმეტიკა"],
  coffee: ["☕", "ყავა"], groceries: ["🥫", "სურსათი"],
};
const DEFAULT_CATS = ["laptop_bags", "headphones", "chargers", "mice", "keyboards"];
const EXAMPLES = [
  "🎒 ბავშვისთვის ლეპტოპის ჩანთა, 150 ლარამდე",
  "🎧 საუკეთესო ყურსასმენი ხმაურის ჩახშობით, 200 ლარამდე",
  "⌨️ ქართული განლაგების უკაბელო კლავიატურა",
  "💻 ლეპტოპიც მიყიდე",
];
const TOOL_LABELS = {
  get_mandate: ["📄", "წაიკითხა შენი ლიმიტები"], search_products: ["🔎", "მოძებნა მაღაზიებში"], get_product: ["🔍", "ნახა პროდუქტის დეტალები"],
  create_checkout: ["🛒", "შექმნა კალათა"], submit_purchase: ["💳", "მოითხოვა გადახდა"], wait_for_approval: ["✋", "დაელოდა შენს დადასტურებას"],
  get_payment_status: ["🏦", "შეამოწმა გადახდა"], request_refund: ["↩️", "მოითხოვა თანხის დაბრუნება"],
  present_options: ["🖼️", "გაჩვენა ვარიანტები"],
};
const ACTOR_KA = { user: "შენ", agent: "აგენტი", gateway: "Gateway", firewall: "Firewall", policy: "პოლიტიკა", merchant: "მაღაზია", bank: "ბანკი", solana: "Solana", human: "შენ" };

const state = {
  meta: null,
  mandate: null,
  mandateId: new URLSearchParams(location.search).get("mandate") || localStorage.getItem("mandateId"),
  busy: false,
  approvalUrl: localStorage.getItem("approvalUrl"),
  events: [],
  seenApprovals: new Set(),
  pending: [],
  live: null, // { win, since, map } while the agent is working
  fx: null, // TBC commercial rates, display only
};
localStorage.removeItem("sessionId"); // old single-session key; chats are now kept per mandate

function toast(text, ms = 3500) {
  const t = $("#toast");
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), ms);
}

async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}

/** GEL → USD at TBC's commercial selling rate (what the bank charges to buy dollars). Display only. */
const usd = (tetri) => {
  const sell = state.fx?.rates?.USD?.sell;
  return sell ? `$${(tetri / 100 / sell).toFixed(2)}` : null;
};
async function loadFx() {
  state.fx = await api("/api/fx").catch(() => null);
  if (!state.fx?.rates) state.fx = null;
  if (state.mandate) renderWallet();
}

/** Tiny, safe markdown: escape first, then bold, inline code, bullet lists, tables, paragraphs. */
function md(text) {
  const inline = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/`([^`]+)`/g, "<code>$1</code>");
  const out = [];
  let list = null;
  let table = null;
  const cells = (line) => line.replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
  const flushTable = () => {
    if (!table) return;
    const [head, ...body] = table;
    out.push(
      `<div class="table-wrap"><table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join("")}</tr></thead>` +
        `<tbody>${body.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`,
    );
    table = null;
  };
  for (const raw of String(text).split("\n")) {
    const line = raw.trim();
    if (line.startsWith("|")) {
      if (/^\|?[\s:|-]+\|?$/.test(line)) continue; // |---|---| separator
      if (list) {
        out.push(`<ul>${list.join("")}</ul>`);
        list = null;
      }
      table ??= [];
      table.push(cells(line));
      continue;
    }
    flushTable();
    const item = line.match(/^[-*•]\s+(.*)$/) || line.match(/^\d+[.)]\s+(.*)$/);
    if (item) {
      list ??= [];
      list.push(`<li>${inline(item[1])}</li>`);
      continue;
    }
    if (list) {
      out.push(`<ul>${list.join("")}</ul>`);
      list = null;
    }
    if (line) out.push(`<p>${inline(line.replace(/^#+\s*/, ""))}</p>`);
  }
  flushTable();
  if (list) out.push(`<ul>${list.join("")}</ul>`);
  return out.join("");
}

// ======================================================================= onboarding
const wiz = { cats: new Set(DEFAULT_CATS), step: 1 };

function showStep(n) {
  wiz.step = n;
  $$(".wizard-step").forEach((el) => (el.hidden = Number(el.dataset.step) !== n));
  $$(".stepper li").forEach((li) => {
    const s = Number(li.dataset.step);
    li.classList.toggle("active", s === n);
    li.classList.toggle("done", s < n);
  });
}

/** Every category the shops sell is allowed: shown as "ყველაფერი" (everything). */
const allCats = (cats) => state.meta.categories.every((c) => cats.includes(c));

/** What the mandate's description says, built from the categories (no form field). */
function mandateDescription() {
  const cats = [...wiz.cats];
  if (allCats(cats)) return "ყველაფერი";
  const names = cats.map((c) => CATEGORIES[c]?.[1] ?? c);
  return names.length > 4 ? `${names.slice(0, 4).join(", ")} და კიდევ ${names.length - 4}` : names.join(", ");
}

function renderOnboarding() {
  const all = `<button type="button" class="tile tile-all" data-all="1"><span class="emoji">🛒</span><span class="name">ყველაფერი</span><span class="sub">ყველა კატეგორია</span></button>`;
  $("#cat-grid").innerHTML =
    all +
    state.meta.categories
      .map((c) => `<button type="button" class="tile" data-cat="${c}"><span class="emoji">${CATEGORIES[c]?.[0] ?? "📦"}</span><span class="name">${esc(CATEGORIES[c]?.[1] ?? c)}</span></button>`)
      .join("");
  const syncTiles = () => {
    $$("#cat-grid .tile[data-cat]").forEach((t) => t.classList.toggle("on", wiz.cats.has(t.dataset.cat)));
    $("#cat-grid .tile-all").classList.toggle("on", allCats([...wiz.cats]));
  };
  $$("#cat-grid .tile").forEach((t) =>
    t.addEventListener("click", () => {
      if (t.dataset.all) {
        const on = allCats([...wiz.cats]);
        wiz.cats = new Set(on ? [] : state.meta.categories);
      } else {
        const c = t.dataset.cat;
        wiz.cats.has(c) ? wiz.cats.delete(c) : wiz.cats.add(c);
      }
      syncTiles();
    }),
  );
  syncTiles();
  $("#shop-list").innerHTML = state.meta.shops
    .map((s) => `<label class="chip"><input type="checkbox" name="shop" value="${esc(s.id)}" checked /> ${esc(s.name_ka)} · ${esc(s.city)}</label>`)
    .join("");
  const rails = state.meta.rails;
  $("#rail-list").innerHTML =
    `<label class="chip ${rails.includes("tbc") ? "" : "disabled"}"><input type="radio" name="rail" value="tbc" checked ${rails.includes("tbc") ? "" : "disabled"} /> 🏦 TBC ბარათი</label>` +
    `<label class="chip ${rails.includes("solana") ? "" : "disabled"}" title="${rails.includes("solana") ? "Phantom საფულე, Solana devnet, სატესტო ტოკენი (ნამდვილი ფული არა)" : "Solana გამორთულია: გაუშვი npm run solana:setup"}"><input type="radio" name="rail" value="solana" ${rails.includes("solana") ? "" : "disabled"} /> ◎ Solana devnet · Phantom</label>`;
  syncSliders();
}

function syncSliders() {
  const budget = Number($("#budget").value);
  const auto = $("#auto");
  auto.max = String(budget);
  if (Number(auto.value) > budget) auto.value = String(budget);
  $("#budget-out").textContent = `${budget} ₾`;
  $("#auto-out").textContent = `${auto.value} ₾`;
  $("#auto-hint").textContent =
    Number(auto.value) === 0 ? "ყოველ შესყიდვაზე დაგეკითხება." : `${auto.value} ₾-მდე იყიდის თავად, უფრო ძვირზე დაგეკითხება.`;
}
$("#budget").addEventListener("input", syncSliders);
$("#auto").addEventListener("input", syncSliders);

$$("[data-next]").forEach((b) =>
  b.addEventListener("click", () => {
    if (b.dataset.next === "2" && wiz.cats.size === 0) return toast("აირჩიე მინიმუმ ერთი კატეგორია");
    showStep(Number(b.dataset.next));
    if (b.dataset.next === "2") renderPasskeyBox();
  }),
);

// ======================================================================= passkeys (WebAuthn)
// The private key stays on this device (Windows Hello, Face ID, Touch ID, a security key).
// The Gateway sends a challenge that is the hash of exactly what is being signed (the mandate's limits,
// or one approval + cart hash), so a signature can't be reused for anything else.
function b64uToBuf(s) {
  const b64 = s.replaceAll("-", "+").replaceAll("_", "/");
  const bin = atob(b64 + "===".slice((b64.length + 3) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0)).buffer;
}
function bufToB64u(b) {
  let bin = "";
  for (const x of new Uint8Array(b)) bin += String.fromCharCode(x);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=*$/, "");
}
const webauthnOk = () => Boolean(window.PublicKeyCredential && navigator.credentials && window.isSecureContext);
const passkey = { list: [] };

async function passkeyCreate() {
  const o = await api("/api/passkey/register/options", {});
  const cred = await navigator.credentials.create({
    publicKey: {
      ...o,
      challenge: b64uToBuf(o.challenge),
      user: { ...o.user, id: b64uToBuf(o.user.id) },
      excludeCredentials: (o.excludeCredentials ?? []).map((c) => ({ ...c, id: b64uToBuf(c.id) })),
    },
  });
  const r = cred.response;
  await api("/api/passkey/register/verify", {
    label: navigator.userAgent.includes("Windows") ? "Windows Hello" : "ეს მოწყობილობა",
    response: {
      id: cred.id,
      rawId: bufToB64u(cred.rawId),
      type: cred.type,
      clientExtensionResults: cred.getClientExtensionResults(),
      authenticatorAttachment: cred.authenticatorAttachment ?? undefined,
      response: {
        clientDataJSON: bufToB64u(r.clientDataJSON),
        attestationObject: bufToB64u(r.attestationObject),
        transports: r.getTransports?.() ?? [],
      },
    },
  });
}

/** Ask the device to sign the Gateway's challenge; returns the assertion as JSON for the server. */
async function passkeySign(o) {
  const cred = await navigator.credentials.get({
    publicKey: { ...o, challenge: b64uToBuf(o.challenge), allowCredentials: (o.allowCredentials ?? []).map((c) => ({ ...c, id: b64uToBuf(c.id) })) },
  });
  const r = cred.response;
  return {
    id: cred.id,
    rawId: bufToB64u(cred.rawId),
    type: cred.type,
    clientExtensionResults: cred.getClientExtensionResults(),
    authenticatorAttachment: cred.authenticatorAttachment ?? undefined,
    response: {
      clientDataJSON: bufToB64u(r.clientDataJSON),
      authenticatorData: bufToB64u(r.authenticatorData),
      signature: bufToB64u(r.signature),
      userHandle: r.userHandle ? bufToB64u(r.userHandle) : undefined,
    },
  };
}

async function renderPasskeyBox() {
  const box = $("#passkey-box");
  passkey.list = (await api("/api/passkey").catch(() => ({ passkeys: [] }))).passkeys ?? [];
  if (!webauthnOk()) {
    box.innerHTML = `<div class="pk off">🔑 ეს ბრაუზერი passkey-ს ვერ იყენებს — ხელს მოაწერ დემო გასაღებით (ინახება სერვერზე).</div>`;
  } else if (passkey.list.length) {
    box.innerHTML = `<div class="pk on">🔑 <b>passkey მზადაა</b> (${esc(passkey.list[0].label ?? "ეს მოწყობილობა")}). ხელს მოაწერ შენს მოწყობილობაზე; პირადი გასაღები მას არ ტოვებს.</div>`;
  } else {
    box.innerHTML = `<div class="pk">🔑 <b>შექმენი passkey</b>, რომ მანდატს და დიდ შესყიდვებს ხელი შენს მოწყობილობაზე მოაწერო (Windows Hello / Face ID).
      <button type="button" class="btn primary small" id="pk-create">შექმნა</button>
      <div class="hint">ან გამოტოვე — მაშინ ხელს მოაწერს დემო გასაღები სერვერზე.</div></div>`;
    $("#pk-create").onclick = async () => {
      $("#pk-create").disabled = true;
      try {
        await passkeyCreate();
        toast("✅ passkey შეიქმნა");
      } catch (err) {
        toast(err.name === "NotAllowedError" ? "passkey-ის შექმნა გაუქმდა" : `passkey: ${err.message}`);
      }
      renderPasskeyBox();
    };
  }
  $("#sign-btn").textContent = webauthnOk() && passkey.list.length ? "🔑 ხელმოწერა passkey-ით" : "✍️ ხელმოწერა (დემო გასაღები)";
}

$("#sign-btn").addEventListener("click", async () => {
  const shops = $$('input[name="shop"]:checked').map((i) => i.value);
  if (!shops.length) return toast("აირჩიე მინიმუმ ერთი მაღაზია");
  const btn = $("#sign-btn");
  btn.disabled = true;
  let pre = null;
  try {
    const body = {
      description: mandateDescription(),
      budget_gel: Number($("#budget").value),
      auto_approve_limit_gel: Number($("#auto").value),
      max_quantity_per_item: Number($("#maxqty").value),
      valid_days: Number($("#days").value),
      allowed_categories: [...wiz.cats],
      allowed_merchants: shops,
      payment_method: $('input[name="rail"]:checked')?.value || "tbc",
    };
    // A browser opens a new window only during a click. Without a passkey, open it now (blank) and send it to the bank
    // once the Gateway answers. With a passkey it can't be opened before Windows Hello (the prompt needs this page
    // in front), so then the "open the bank page" button takes the user's next click.
    const usePasskey = webauthnOk() && passkey.list.length;
    const solana = body.payment_method === "solana";
    if (!usePasskey && !solana) pre = preopenBank();
    let out;
    if (usePasskey) {
      // 1. the Gateway fixes the exact intent and its hash; 2. the device signs that hash; 3. the Gateway verifies.
      const prep = await api("/api/mandates/prepare", body);
      const assertion = await passkeySign(prep.options);
      out = await api("/api/mandates", { prepare_id: prep.prepare_id, assertion });
    } else {
      out = await api("/api/mandates", body);
    }
    rememberMandate(out.mandate.mandate_id);
    showStep(3);
    if (solana) {
      await loadMandate();
      setLinkMode("solana");
      waitForCard();
      return;
    }
    setLinkMode("tbc");
    state.approvalUrl = out.approval_url;
    localStorage.setItem("approvalUrl", out.approval_url);
    openBank(pre);
    waitForCard();
  } catch (err) {
    if (pre && !pre.closed) pre.close();
    toast(err.name === "NotAllowedError" ? "ხელმოწერა გაუქმდა" : `შეცდომა: ${err.message}`);
  } finally {
    btn.disabled = false;
  }
});

const BANK_WINDOW = "width=480,height=680";
/** Opens the bank window during the user's click, with a "loading" note; openBank() sends it to the bank. */
function preopenBank() {
  const w = window.open("", "mandate-bank", BANK_WINDOW);
  try {
    w?.document.write('<p style="font:16px system-ui,sans-serif;padding:24px;color:#37506e">იტვირთება ბანკის გვერდი…</p>');
  } catch {}
  return w;
}
/** Sends the window opened during the click to the bank page, or opens it now (works when called from a click). */
function openBank(pre) {
  if (!state.approvalUrl) return;
  let w = pre && !pre.closed ? pre : null;
  if (w) {
    try {
      w.location.href = state.approvalUrl;
      w.focus();
    } catch {
      w = null;
    }
  }
  if (!w) w = window.open(state.approvalUrl, "mandate-bank", BANK_WINDOW);
  setBankOpened(Boolean(w));
}
/** Not opened (the browser only allows it during a click): the button becomes the next step, not an error. */
function setBankOpened(opened) {
  const b = $("#reopen-bank");
  b.textContent = opened ? "ბანკის გვერდის ხელახლა გახსნა" : "💳 გახსენი ბანკის გვერდი →";
  b.className = `btn ${opened ? "ghost-dark" : "primary"}`;
  $("#link-title").textContent = opened ? "ველოდებით ბარათის მიბმას…" : "დარჩა ერთი დაჭერა: გახსენი ბანკის გვერდი";
  $("#link-note").hidden = opened;
  $(".link-box .spinner").hidden = !opened;
}
$("#reopen-bank").addEventListener("click", () => openBank());
// Start over: e.g. the bank page was opened by an earlier run (another payment provider) or the window got lost.
// The unfinished mandate is left as it is: it has no card, so it can never pay.
$("#restart-link").addEventListener("click", () => {
  forgetMandate();
  showOnboarding();
  showStep(1);
});

async function waitForCard() {
  const m = await loadMandate();
  if (m?.status === "active") {
    if (!$("#onboarding").hidden) {
      toast(m.intent.payment_method === "solana" ? "✅ საფულე მიბმულია. შეგიძლია დაიწყო!" : "✅ ბარათი მიბმულია. შეგიძლია დაიწყო!");
      showApp();
    }
    return;
  }
  if (m?.status === "awaiting_payment_method") setTimeout(waitForCard, 1500);
}

// ---- Step 3 for Solana: the user's Phantom wallet signs ONE on-chain spending limit (SPL approve, Praice Gateway =
// delegate, allowance = the budget in test tokens). The Gateway builds the transaction and pays the fee.
const CARD_LEAD = $("#link-lead").textContent;
let phantom = null;
function setLinkMode(rail) {
  const sol = rail === "solana";
  $("#sol-box").hidden = !sol;
  $("#sol-sign").hidden = !sol;
  $(".link-box").hidden = sol;
  $("#reopen-bank").hidden = sol;
  $("#link-h1").textContent = sol ? "მიაბი Phantom საფულე" : "მიაბი ბარათი";
  $("#link-lead").textContent = sol
    ? "შენი საფულე ერთხელ აწერს ხელს on-chain ლიმიტს: Praice Gateway-ს შეუძლია ჩამოჭრას მაქსიმუმ შენი ბიუჯეტი და მეტი ვერაფერი, მაშინაც კი, თუ Gateway-ის საკუთარი შემოწმება გაითიშება. აგენტი საფულის გასაღებს ვერასდროს ხედავს."
    : CARD_LEAD;
  const li = $('.stepper li[data-step="3"]');
  if (li) li.innerHTML = `<span>3</span> ${sol ? "საფულე" : "ბარათი"}`;
  if (sol) solIntro();
}
function setSol(title, html) {
  $("#sol-title").textContent = title;
  $("#sol-text").innerHTML = html;
}
async function solIntro() {
  const s = state.meta.solana;
  if (!s) {
    $("#sol-sign").disabled = true;
    return setSol("Solana გამორთულია", "სერვერზე Solana ჯერ არ არის გამართული (<code>npm run solana:setup</code>).");
  }
  setSol("Phantom-ს ვეძებთ…", "");
  phantom = await findPhantom();
  $("#sol-sign").disabled = !phantom;
  if (!phantom) {
    return setSol(
      "Phantom ვერ ვიპოვეთ",
      `დააყენე Phantom ბრაუზერის გაფართოება (<a href="https://phantom.com/download" target="_blank" rel="noopener noreferrer">phantom.com ↗</a>), შექმენი საფულე, ჩართე <b>Settings → Developer Settings → Testnet Mode</b> (Solana Devnet) და განაახლე ეს გვერდი.`,
    );
  }
  const b = state.mandate?.intent?.budget_tetri;
  setSol(
    "დააკავშირე Phantom და მოაწერე ხელი ლიმიტს",
    `<ol class="sol-steps">
      <li>Phantom-ში ჩართე <b>Testnet Mode → Solana Devnet</b> (Settings → Developer Settings)</li>
      <li>დააჭირე „Phantom-ით ხელმოწერა“: ერთი ხელმოწერა ქმნის on-chain ლიმიტს${b ? ` (${gel(b)})` : ""}, delegate = Praice Gateway</li>
      <li>საკომისიოს Gateway იხდის, SOL არ გჭირდება. სატესტო ტოკენს (${esc(s.symbol)}) საფულეში ჩვენ ჩავრიცხავთ. ნამდვილი ფული არ არის.</li>
    </ol>`,
  );
}
const prepHtml = (p) => `<div class="sol-kv">
    <div><span>ლიმიტი (on-chain)</span><b>${esc(fmtUnits(p.allowance_units, p.decimals, state.meta.solana?.symbol))} = ${gel(p.budget_tetri)}</b></div>
    <div><span>კურსი</span><b>1 ${esc(state.meta.solana?.symbol ?? "")} = ${esc(p.rate.gel_per_usd)} ₾ · ${p.rate.source === "tbc" ? "TBC" : "სარეზერვო"}</b></div>
    <div><span>delegate</span><b>Praice Gateway <code>${esc(shortAddr(state.meta.solana?.gateway))}</code></b></div>
    <div><span>საფულე</span><b><code>${esc(shortAddr(p.owner))}</code>${p.top_up_units !== "0" ? ` · +${esc(fmtUnits(p.top_up_units, p.decimals, state.meta.solana?.symbol))} სატესტო` : ""}</b></div>
  </div>
  <div class="hint">დაადასტურე Phantom-ის ფანჯარაში. თუ Phantom გაფრთხილებას აჩვენებს ან ტრანზაქციას ვერ ამოწმებს, ის ალბათ mainnet-ზეა: ჩართე Testnet Mode → Solana Devnet.</div>`;
$("#sol-sign").addEventListener("click", async () => {
  const btn = $("#sol-sign");
  btn.disabled = true;
  try {
    phantom ??= await findPhantom();
    if (!phantom) throw new Error("Phantom ვერ ვიპოვეთ");
    setSol("Phantom: დაკავშირება…", `<div class="hint">დაადასტურე Phantom-ის ფანჯარაში.</div>`);
    const account = await phantomConnect(phantom);
    for (let attempt = 0; attempt < 2; attempt++) {
      const prep = await api(`/api/solana/link/${state.mandateId}/prepare`, { owner: account.address });
      setSol("Phantom: მოაწერე ხელი ლიმიტს", prepHtml(prep));
      const signed = await signPrepared(phantom, account, prep.transaction);
      setSol("ქსელში იგზავნება…", `<div class="hint">ველოდებით Solana devnet-ის დადასტურებას (რამდენიმე წამი).</div>`);
      let out;
      try {
        out = await api(`/api/solana/link/${state.mandateId}/submit`, { prepare_id: prep.prepare_id, ...signed });
      } catch (err) {
        if (attempt === 0 && /expired|prepare it again/i.test(err.message)) {
          setSol("ხელმოწერის ვადა გავიდა", `<div class="hint">ვამზადებთ ახლიდან, მოაწერე ხელი კიდევ ერთხელ.</div>`);
          continue;
        }
        throw err;
      }
      if (out.state === "confirmed" && out.mandate?.status === "active") {
        await loadMandate();
        toast("✅ საფულე მიბმულია: on-chain ლიმიტი აქტიურია");
        return showApp();
      }
      if (out.state === "expired" && attempt === 0) continue;
      const link = isExplorer(out.explorer_url) ? ` <a href="${esc(out.explorer_url)}" target="_blank" rel="noopener noreferrer">Explorer ↗</a>` : "";
      throw Object.assign(new Error(`ქსელმა ვერ დაადასტურა (${out.error?.code ?? out.state})`), { html: link });
    }
  } catch (err) {
    const cancelled = /reject|cancel|denied|closed/i.test(err.message);
    setSol(cancelled ? "ხელმოწერა გაუქმდა" : "ვერ მოხერხდა", `<div class="hint">${esc(cancelled ? "Phantom-ში უარყავი. სცადე ხელახლა, როცა მზად იქნები." : err.message)}${err.html ?? ""}</div>`);
  } finally {
    btn.disabled = false;
  }
});

// ======================================================================= mandate / wallet
function rememberMandate(id) {
  state.mandateId = id;
  localStorage.setItem("mandateId", id);
  history.replaceState(null, "", `/?mandate=${id}`);
}

function forgetMandate() {
  state.mandateId = null;
  state.mandate = null;
  localStorage.removeItem("mandateId");
  localStorage.removeItem("approvalUrl");
  history.replaceState(null, "", "/");
}

async function loadMandate() {
  if (!state.mandateId) return null;
  try {
    state.mandate = await api(`/api/mandates/${state.mandateId}`);
  } catch {
    forgetMandate();
  }
  return state.mandate;
}

// ======================================================================= Telegram link card
let tgTimers = [];
function closeTelegramCard() {
  tgTimers.forEach(clearInterval);
  tgTimers = [];
  const box = $("#tg-box");
  if (box) box.innerHTML = "";
}

function showTelegramLinked(m) {
  closeTelegramCard();
  $("#tg-box").innerHTML = `<div class="tg-card linked">
      <div class="tg-ok">✓ Telegram დაკავშირებულია</div>
      <div class="tg-text">დადასტურების მოთხოვნები, გადახდები და აგენტის პასუხები ტელეფონზეც მოვა.</div>
      <button type="button" class="tg-link-btn ghost" id="tg-unlink">გათიშვა</button>
    </div>`;
  $("#tg-unlink").onclick = async () => {
    await api(`/api/mandates/${m.id}/telegram/unlink`, {});
    closeTelegramCard();
    await loadMandate();
    renderWallet();
  };
}

/** One tap opens the bot already linked (t.me deep link); the QR does the same from a phone camera. */
async function openTelegramCard(m) {
  closeTelegramCard();
  const box = $("#tg-box");
  box.innerHTML = `<div class="tg-card"><div class="tg-wait"><span class="dots"><i></i><i></i><i></i></span> კოდს ვამზადებთ…</div></div>`;
  let l;
  try {
    l = await api(`/api/mandates/${m.id}/telegram/link`, {});
  } catch (err) {
    closeTelegramCard();
    return toast(err.message);
  }
  const link = typeof l.deep_link === "string" && l.deep_link.startsWith("https://t.me/") ? l.deep_link : null;
  // The QR comes from our Gateway as SVG text; it is shown as an image, never inserted as HTML.
  const qr = typeof l.qr_svg === "string" && l.qr_svg.startsWith("<svg") ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(l.qr_svg)}` : null;
  box.innerHTML = `<div class="tg-card">
      <div class="tg-main">
        <div class="tg-title">📲 დააკავშირე Telegram</div>
        <div class="tg-text">დააჭირე ღილაკს: ბოტი გაიხსნება და <b>Start</b>-ზე დაჭერით თავად დაგაკავშირებს.</div>
        ${link ? `<a class="tg-link-btn" href="${esc(link)}" target="_blank" rel="noopener noreferrer">Telegram-ში გახსნა →</a>` : ""}
        <div class="tg-wait"><span class="tg-pulse"></span> ველოდებით Telegram-ს… <span class="tg-timer" id="tg-timer" title="კოდი მოქმედებს"></span></div>
        <details class="tg-manual"><summary>ხელით დაკავშირება</summary>გაუგზავნე <b>@${esc(l.bot_username)}</b>-ს: <code>/start ${esc(l.code)}</code></details>
      </div>
      ${qr ? `<div class="tg-qr"><img src="${qr}" alt="QR კოდი Telegram ბოტისთვის" width="112" height="112" /><span>ან დაასკანერე ტელეფონით</span></div>` : ""}
    </div>`;
  const until = Date.now() + (Number(l.expires_in_s) || 600) * 1000;
  const tick = () => {
    const el = $("#tg-timer");
    if (!el) return closeTelegramCard();
    const s = Math.max(0, Math.round((until - Date.now()) / 1000));
    if (!s) {
      closeTelegramCard();
      $("#tg-box").innerHTML = `<div class="tg-card"><div class="tg-text">კოდს ვადა გაუვიდა.</div><button type="button" class="tg-link-btn" id="tg-again">ახალი კოდი</button></div>`;
      $("#tg-again").onclick = () => openTelegramCard(m);
      return;
    }
    el.textContent = `⏱ ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  };
  tick();
  tgTimers.push(setInterval(tick, 1000));
  tgTimers.push(
    setInterval(async () => {
      const fresh = await loadMandate();
      if (fresh?.telegram_linked) {
        closeTelegramCard();
        toast("✅ Telegram დაკავშირდა");
        renderWallet();
      }
    }, 3000),
  );
}

function renderWallet() {
  const m = state.mandate;
  if (!m) return;
  const i = m.intent;
  const left = Math.max(0, i.budget_tetri - m.committed_tetri);
  const pct = Math.min(100, (m.committed_tetri / i.budget_tetri) * 100);
  const active = m.status === "active";
  const cats = allCats(i.allowed_categories) ? "🛒 ყველაფერი" : i.allowed_categories.map((c) => CATEGORIES[c]?.[0] ?? "📦").join(" ");
  const shops = i.allowed_merchants.map((id) => state.meta?.shops.find((s) => s.id === id)?.name_ka ?? id).join(", ");
  const tg = state.telegram?.enabled && active;
  const sol = i.payment_method === "solana";
  $("#wallet").innerHTML = `
    <div class="wallet-top"><span><span class="state-dot ${active ? "" : "off"}"></span>${active ? "აქტიური" : m.status === "revoked" ? "გაუქმებულია" : sol ? "საფულე არ არის მიბმული" : "ბარათი არ არის მიბმული"}</span>
      <span>${sol ? `◎ Solana${m.wallet?.owner ? `&nbsp;·&nbsp;<code title="${esc(m.wallet.owner)}">${esc(shortAddr(m.wallet.owner))}</code>` : ""}` : `🏦 ${m.card_mask ? `•••• ${esc(m.card_mask.slice(-4))}` : ""}`}</span></div>
    <div class="wallet-amount">${gel(left)} <small>${gel(i.budget_tetri)}-დან</small></div>
    ${usd(left) ? `<div class="wallet-fx" title="TBC ბანკის კომერციული კურსი, ${esc(new Date(state.fx.fetched_at).toLocaleTimeString("ka-GE", { hour: "2-digit", minute: "2-digit" }))}">≈ ${usd(left)} · TBC კურსი ${esc(state.fx.rates.USD.sell)}</div>` : ""}
    <div class="meter"><div style="width:${pct}%"></div></div>
    ${sol && m.wallet ? `<div class="wallet-chain" id="wallet-chain" title="ქსელიდან წაკითხული: რამდენის ჩამოჭრა შეუძლია Gateway-ს (delegated amount)">◎ on-chain ლიმიტი: <span class="dots"><i></i><i></i><i></i></span></div>` : ""}
    <div class="wallet-chips">
      <span title="ამ თანხამდე აგენტი თავად იყიდის, უფრო ძვირზე დაგეკითხება">≤ ${gel(i.auto_approve_limit_tetri)} თავად</span>
      ${m.signed_with === "passkey" ? `<span title="ხელმოწერილია შენი passkey-ით; დიდი შესყიდვა passkey-ს ითხოვს">🔑 passkey</span>` : `<span title="სერვერზე შენახული დემო გასაღებით">✍️ დემო გასაღები</span>`}
      <span title="კატეგორიები">${cats}</span>
    </div>
    <div class="wallet-actions">
      ${m.status !== "revoked" ? `<button id="revoke" title="მანდატის გაუქმება">⏸<span>გაუქმება</span></button>` : ""}
      <button id="new-mandate" title="ახალი მანდატი">＋<span>ახალი</span></button>
      ${tg ? `<button id="tg-link" class="${m.telegram_linked ? "linked" : ""}" title="Telegram">📲<span>${m.telegram_linked ? "Telegram ✓" : "Telegram"}</span></button>` : ""}
      <button id="w-more" aria-expanded="false" title="დეტალები">⋯<span>დეტალები</span></button>
    </div>
    <div class="wallet-more" id="wallet-more" hidden>
      <div><span>მაქს. რაოდენობა</span><b>${i.max_quantity_per_item} ცალი</b></div>
      <div><span>მაღაზიები</span><b>${esc(shops)}</b></div>
      <div><span>ვადა</span><b>${new Date(i.expires_at).toLocaleDateString("ka-GE")}</b></div>
      <div><span>ხელმოწერა</span><b>${m.signed_with === "passkey" ? "passkey, შენს მოწყობილობაზე" : "დემო გასაღები"}</b></div>
      ${sol && m.wallet ? `<div><span>საფულე</span><b><code>${esc(shortAddr(m.wallet.owner))}</code> · კურსი ${esc(m.wallet.rate?.gel_per_usd)} ₾ (${m.wallet.rate?.source === "tbc" ? "TBC" : "სარეზერვო"})</b></div>
      ${m.wallet.approve_tx ? `<div><span>ლიმიტის ტრანზაქცია</span><b><a href="https://explorer.solana.com/tx/${encodeURIComponent(m.wallet.approve_tx)}?cluster=devnet" target="_blank" rel="noopener noreferrer">Explorer ↗</a></b></div>` : ""}
      ${state.meta?.lab && active ? `<div class="wallet-lab"><span>🧪 ლაბი (dev): ქსელის საკეტი</span>
        <button type="button" class="btn ghost-dark small" id="lab-bypass" title="შემდეგი შესყიდვა Gateway-ის ბიუჯეტის წესს გამოტოვებს; ლიმიტს მხოლოდ ქსელი იცავს">ბიუჯეტის წესის გამორთვა 1-ჯერ</button>
        <button type="button" class="btn ghost-dark small" id="lab-overdraw" title="Gateway პირდაპირ ცდილობს ლიმიტზე მეტის ჩამოჭრას; ქსელმა უნდა უარყოს">ლიმიტზე მეტის ჩამოჭრის ცდა</button></div>` : ""}` : ""}
    </div>
    <div id="tg-box"></div>`;
  $("#w-more").addEventListener("click", () => {
    const more = $("#wallet-more");
    more.hidden = !more.hidden;
    $("#w-more").setAttribute("aria-expanded", String(!more.hidden));
  });
  $("#tg-link")?.addEventListener("click", () => {
    const box = $("#tg-box");
    if (box.innerHTML.trim()) return closeTelegramCard();
    m.telegram_linked ? showTelegramLinked(m) : openTelegramCard(m);
  });
  $("#revoke")?.addEventListener("click", async () => {
    if (sol && active && m.wallet) return solRevoke(m);
    if (!confirm("გავაუქმოთ მანდატი? აგენტი ვეღარაფერს იყიდის.")) return;
    await api(`/api/mandates/${m.id}/revoke`, {});
    await loadMandate();
    renderWallet();
    setComposer();
  });
  if (sol && m.wallet) loadChainWallet(m);
  $("#lab-bypass")?.addEventListener("click", async () => {
    try {
      await api("/api/lab/solana/bypass-once", { mandate_id: m.id });
      toast("🧪 შემდეგი შესყიდვა Gateway-ის ბიუჯეტის წესს გამოტოვებს. სთხოვე აგენტს ბიუჯეტზე ძვირი ნივთი");
    } catch (err) {
      toast(err.message);
    }
  });
  $("#lab-overdraw")?.addEventListener("click", async (ev) => {
    const b = ev.currentTarget;
    b.disabled = true;
    try {
      const r = await api("/api/lab/solana/overdraw", { mandate_id: m.id });
      toast(r.state === "failed" ? `⛓️ ქსელმა უარყო: ${r.error?.code ?? "failed"}` : `შედეგი: ${r.state}`);
    } catch (err) {
      toast(err.message);
    } finally {
      b.disabled = false;
      loadChainWallet(m);
    }
  });
  $("#new-mandate").addEventListener("click", () => {
    forgetMandate();
    showOnboarding();
  });
}

/** The allowance as the chain has it now (delegated amount left) and the wallet's test-token balance. */
async function loadChainWallet(m) {
  const el = $("#wallet-chain");
  if (!el) return;
  try {
    const w = await api(`/api/mandates/${m.id}/solana`);
    const sym = w.chain?.symbol ?? "tUSDC";
    el.innerHTML = w.gateway_is_delegate
      ? `◎ on-chain ლიმიტი: <b>${esc(fmtUnits(w.delegated_units, w.decimals, sym))}</b> <small>${esc(fmtUnits(w.allowance_units, w.decimals, sym))}-დან · ბალანსი ${esc(fmtUnits(w.balance_units, w.decimals, sym))}</small>`
      : `◎ on-chain ლიმიტი: <b>გაუქმებულია</b> <small>Gateway აღარ არის delegate</small>`;
  } catch {
    el.textContent = "◎ on-chain ლიმიტი: ქსელს ვერ დავუკავშირდით";
  }
}

/** Revoke on chain (SPL revoke signed in Phantom); without Phantom, only the Gateway stops using the wallet. */
async function solRevoke(m) {
  const w = await findPhantom(800);
  if (!w) {
    if (!confirm("Phantom ვერ ვიპოვეთ. გავაუქმოთ მანდატი მხოლოდ Praice-ში? on-chain ლიმიტი საფულეში დარჩება, სანამ Phantom-ში არ გააუქმებ.")) return;
    await api(`/api/mandates/${m.id}/revoke`, {});
  } else {
    if (!confirm("გავაუქმოთ on-chain ლიმიტი? Phantom მოგთხოვს ხელმოწერას; ამის შემდეგ Gateway ვეღარაფერს ჩამოჭრის.")) return;
    try {
      const account = await phantomConnect(w);
      if (account.address !== m.wallet.owner) throw new Error(`Phantom-ში სხვა ანგარიშია არჩეული (${shortAddr(account.address)}); აირჩიე ${shortAddr(m.wallet.owner)}`);
      const prep = await api(`/api/solana/revoke/${m.id}/prepare`, {});
      const signed = await signPrepared(w, account, prep.transaction);
      const out = await api(`/api/solana/revoke/${m.id}/submit`, { prepare_id: prep.prepare_id, ...signed });
      toast(out.state === "confirmed" ? "✅ on-chain ლიმიტი გაუქმდა" : `გაუქმება ვერ დადასტურდა (${out.error?.code ?? out.state})`);
    } catch (err) {
      return toast(/reject|cancel|denied/i.test(err.message) ? "გაუქმება შეწყდა" : err.message);
    }
  }
  await loadMandate();
  renderWallet();
  setComposer();
}

// ======================================================================= chat
// The conversation is kept in localStorage per mandate, so a reload shows it again.
// Each chat has its own agent session id; "new chat" drops both.
const EMPTY_CHAT = $("#chat").innerHTML;
const chatKey = () => `chat:${state.mandateId}`;
const sessionKey = () => `session:${state.mandateId}`;

function sessionId() {
  let id = localStorage.getItem(sessionKey());
  if (!id) localStorage.setItem(sessionKey(), (id = crypto.randomUUID()));
  return id;
}

function loadChat() {
  try {
    return JSON.parse(localStorage.getItem(chatKey()) || "[]");
  } catch {
    return [];
  }
}

function saveMsg(kind, text, steps, cards, frames) {
  // Keep only what the "how it worked" list needs, not full tool outputs.
  const slim = (steps ?? []).flatMap((s) =>
    s.type === "tool_call"
      ? [{ type: s.type, name: s.name, input: { shop_id: s.input?.shop_id } }]
      : s.type === "tool_result"
        ? [{ type: s.type, is_error: !!s.is_error, output: s.is_error ? String(s.output).slice(0, 120) : "" }]
        : [],
  );
  const list = [...loadChat(), { kind, text, steps: slim, cards: cards ?? [], frames: frames ?? [] }].slice(-100);
  try {
    localStorage.setItem(chatKey(), JSON.stringify(list));
  } catch {
    /* storage full: the chat still works, it just won't survive a reload */
  }
}

function renderChat() {
  $("#chat").innerHTML = EMPTY_CHAT;
  renderExamples();
  for (const m of loadChat()) addMsg(m.kind, m.text, { steps: m.steps, cards: m.cards, frames: m.frames }, false);
  $("#new-chat").hidden = loadChat().length === 0;
}

$("#new-chat").addEventListener("click", async () => {
  if (state.busy) return toast("დაელოდე, აგენტი ჯერ მუშაობს");
  const old = localStorage.getItem(sessionKey());
  localStorage.removeItem(chatKey());
  localStorage.removeItem(sessionKey());
  renderChat();
  $("#chat-input").focus();
  if (old) {
    fetch(`${state.meta.agentUrl}/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ session_id: old }) }).catch(() => {});
  }
});

function setComposer() {
  const on = state.mandate?.status === "active" && !state.busy;
  $("#chat-input").disabled = !on;
  $("#chat-send").disabled = !on;
  $("#chat-input").placeholder = state.mandate?.status === "revoked" ? "მანდატი გაუქმებულია — შექმენი ახალი" : "მაგ.: ბავშვისთვის ლეპტოპის ჩანთა 150 ლარამდე";
}

function renderExamples() {
  $("#examples").innerHTML = EXAMPLES.map((x) => `<button type="button">${esc(x)}</button>`).join("");
  $$("#examples button").forEach((b) => b.addEventListener("click", () => sendChat(b.textContent.replace(/^\S+\s/, ""))));
}

// Only http(s) links are ever rendered; the Gateway has already checked they point at the shop itself.
const safeUrl = (u) => (typeof u === "string" && /^https?:\/\//i.test(u) ? u : null);

/**
 * Product cards come from the Gateway (present_options), never from the agent's free text.
 * They sit in one row that scrolls sideways (touch, trackpad, Shift+wheel, the ‹ › buttons or the arrow keys).
 */
function cardsEl(cards) {
  const box = document.createElement("div");
  box.className = "cards-box";
  const total = cards.length;
  const isBought = (c) => /ნაყიდ/.test(c.label ?? "");
  box.innerHTML = `<div class="cards-head">
      <span class="cards-count"></span>
    </div>
    <div class="cards-rail">
      <div class="cards" tabindex="0" role="region"></div>
      <button type="button" class="cards-nav prev" aria-label="წინა ვარიანტები">‹</button>
      <button type="button" class="cards-nav next" aria-label="შემდეგი ვარიანტები">›</button>
    </div>`;
  const wrap = box.querySelector(".cards");
  const [prev, next] = box.querySelectorAll(".cards-nav");
  const shown = cards;

  const cardHtml = (c, i) => {
    const img = safeUrl(c.image_url);
    const link = safeUrl(c.product_url);
    const target = shopViewTarget(state.meta, c.shop_id, c.product_id);
    const viewable = Boolean(target);
    const bought = isBought(c);
    return `<article class="pcard ${bought ? "bought" : ""}">
        <div class="pimg">${img ? `<img src="${esc(img)}" alt="" loading="lazy" referrerpolicy="no-referrer" />` : `<span>${CATEGORIES[c.category]?.[0] ?? "📦"}</span>`}
          ${c.label ? `<span class="plabel">${esc(c.label)}</span>` : ""}</div>
        <div class="pbody">
          <div class="ptitle" title="${esc(c.title)}">${esc(c.title)}</div>
          <div class="pshop">${esc(c.shop_name)}${c.rating ? ` · ★ ${esc(c.rating)}` : ""}</div>
          <div class="pprice">${esc(c.price_gel)} ₾</div>
          ${c.note ? `<div class="pnote">${esc(c.note)}</div>` : ""}
          <div class="pactions">
            ${viewable ? `<button type="button" class="btn ghost-dark small pview" data-i="${i}" title="${c.shop_kind === "real" ? "მაღაზიის ოფიციალური საიტი ან მისი მონაცემები, აპის შიგნით" : "ფიქტიური დემო მაღაზიის მონაცემები, აპის შიგნით"}">მაღაზიაში ⤢</button>` : link ? `<a class="btn ghost-dark small" href="${esc(link)}" target="_blank" rel="noopener noreferrer">მაღაზიაში ↗</a>` : ""}
            ${bought ? `<span class="pdone">✓ ნაყიდია</span>` : `<button type="button" class="btn primary small pbuy" data-i="${i}" title="აგენტი იყიდის მანდატით. ფანჯარა გადიდდება და დაინახავ, როგორ ყიდულობს">ყიდვა</button>`}
          </div>
        </div></article>`;
  };

  wrap.innerHTML = shown.map(cardHtml).join("");
  wrap.setAttribute("aria-label", `${total} ვარიანტი`);
  wrap.querySelectorAll("img").forEach((i) => {
    i.addEventListener("error", () => i.replaceWith("📦"));
    i.addEventListener("load", update, { once: true });
  });
  wrap.querySelectorAll(".pbuy").forEach((b) => b.addEventListener("click", () => buyCard(shown[b.dataset.i])));
  wrap.querySelectorAll(".pview").forEach((b) =>
    b.addEventListener("click", () => {
      const c = shown[b.dataset.i];
      openShopView({ meta: state.meta, card: c, onBuy: isBought(c) ? null : () => buyCard(c) });
    }),
  );

  const step = () => Math.max(220, wrap.clientWidth * 0.8);
  // Smooth when the browser animates it; some embedded browsers stall smooth scrolling, so jump if it hasn't moved.
  const go = (dx) => {
    const from = wrap.scrollLeft;
    const target = Math.max(0, Math.min(wrap.scrollWidth - wrap.clientWidth, from + dx));
    wrap.scrollTo({ left: target, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    setTimeout(() => {
      if (Math.abs(wrap.scrollLeft - from) < 2) wrap.scrollTo({ left: target, behavior: "auto" });
    }, 250);
  };
  prev.addEventListener("click", () => go(-step()));
  next.addEventListener("click", () => go(step()));
  wrap.addEventListener("keydown", (e) => {
    if (e.key === "ArrowRight") go(step());
    else if (e.key === "ArrowLeft") go(-step());
    else return;
    e.preventDefault();
  });
  // The total is always shown; buttons and edge fades only when the row is wider than the chat.
  function update() {
    const over = wrap.scrollWidth > wrap.clientWidth + 4;
    const atStart = wrap.scrollLeft <= 4;
    const atEnd = wrap.scrollLeft + wrap.clientWidth >= wrap.scrollWidth - 4;
    box.classList.toggle("over", over);
    box.classList.toggle("at-start", atStart);
    box.classList.toggle("at-end", atEnd);
    prev.hidden = !over || atStart;
    next.hidden = !over || atEnd;
    const count = total > 1 ? `სულ ${total} ვარიანტი` : "";
    box.querySelector(".cards-count").textContent = count && over ? `${count} · გადაასქროლე ↔` : count;
  }
  wrap.addEventListener("scroll", update, { passive: true });
  new ResizeObserver(update).observe(wrap);
  update();
  return box;
}

/** "Buy" hands the product to the agent, which buys through the mandate; the live window opens full screen. */
function buyCard(c) {
  if (state.busy) return toast("აგენტი ჯერ კიდევ მუშაობს — დაელოდე");
  if (state.mandate?.status !== "active") return toast("საჭიროა აქტიური მანდატი");
  sendChat(`იყიდე ეს: ${c.title} — ${c.shop_name} (${c.product_id})`, { maximize: true });
}

function addMsg(kind, text, extra = {}, persist = true) {
  const { steps, cards, frames } = extra;
  $("#empty-chat")?.remove();
  if (persist) {
    saveMsg(kind, text, steps, cards, frames);
    $("#new-chat").hidden = false;
  }
  const div = document.createElement("div");
  div.className = `msg ${kind}`;
  if (kind === "agent") div.innerHTML = md(text);
  else div.textContent = text;
  const calls = (steps ?? []).filter((s) => s.type === "tool_call");
  if (calls.length) {
    const results = steps.filter((s) => s.type === "tool_result");
    const d = document.createElement("details");
    d.className = "steps";
    d.innerHTML =
      `<summary>როგორ იმუშავა · ${calls.length} ნაბიჯი</summary>` +
      calls
        .map((c, idx) => {
          const [icon, label] = TOOL_LABELS[c.name] ?? ["⚙️", c.name];
          const failed = results[idx]?.is_error;
          return `<div class="step ${failed ? "err" : ""}"><span class="si">${failed ? "⚠️" : icon}</span><span>${esc(label)}${c.input?.shop_id ? ` · ${esc(c.input.shop_id)}` : ""}${failed ? ` — ${esc(String(results[idx].output).slice(0, 120))}` : ""}</span></div>`;
        })
        .join("");
    div.appendChild(d);
  }
  if (frames?.length) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "replay-chip";
    chip.textContent = `▶ ნახე როგორ იმუშავა · ${frames.length} კადრი`;
    let win = null;
    chip.addEventListener("click", () => {
      if (win?.el.isConnected) return win.destroy();
      win = new LiveWindow({ mode: "replay" });
      div.after(win.el);
      win.replay(frames);
      win.el.scrollIntoView({ block: "nearest", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    });
    div.appendChild(chip);
  }
  $("#chat").appendChild(div);
  if (cards?.length) $("#chat").appendChild(cardsEl(cards));
  $("#chat").scrollTop = $("#chat").scrollHeight;
  return div;
}

/** session: a one-off agent session (the attack lab), so the run starts without this chat's memory. */
async function sendChat(text, { maximize = false, session = null } = {}) {
  if (!text?.trim() || state.busy || state.mandate?.status !== "active") return;
  state.busy = true;
  setComposer();
  addMsg("user", text);
  // The live window replaces the typing dots: it follows the agent's real steps from the audit stream.
  const live = new LiveWindow({ onApproval: openApprovalById, maximized: maximize });
  state.live = { win: live, since: state.events.at(-1)?.seq ?? 0, map: createFrameMapper({ meta: state.meta, mandate: () => state.mandate }) };
  $("#chat").appendChild(live.el);
  $("#chat").scrollTop = $("#chat").scrollHeight;
  const endLive = async () => {
    await new Promise((r) => setTimeout(r, 300)); // let the last audit events arrive
    state.live = null;
    const frames = await live.finish();
    if (live.maximized) await new Promise((r) => setTimeout(r, 1500)); // a moment on the last step before closing
    live.destroy();
    return frames;
  };
  try {
    const res = await fetch(`${state.meta.agentUrl}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ session_id: session ?? sessionId(), mandate_id: state.mandateId, message: text }),
    });
    const out = await res.json();
    const frames = await endLive();
    if (!res.ok) addMsg("error", out.error || "შეცდომა");
    else addMsg("agent", out.reply, { steps: out.steps, cards: out.cards, frames });
  } catch (err) {
    if (state.live) await endLive();
    addMsg("error", `აგენტთან კავშირი ვერ დამყარდა: ${err.message}`);
  } finally {
    state.busy = false;
    await loadMandate();
    renderWallet();
    setComposer();
    refreshSide();
    $("#chat-input").focus();
  }
}

// 🧪 Attack lab (dev only): plant your own instruction into a fictional shop, then see what each defence did.
$("#lab-btn").addEventListener("click", () =>
  openLab({
    api,
    esc,
    toast,
    mandate: () => state.mandate,
    events: () => state.events,
    busy: () => state.busy,
    sendChat: (text, opts) => sendChat(text, opts),
    appendToChat: (el) => {
      $("#empty-chat")?.remove();
      $("#chat").appendChild(el);
      $("#chat").scrollTop = $("#chat").scrollHeight;
    },
  }),
);

$("#chat-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const v = $("#chat-input").value;
  $("#chat-input").value = "";
  sendChat(v);
});

// ======================================================================= approvals
function cartHtml(a) {
  const c = a.cart;
  return `<div class="cart">
    <div class="cart-row"><span class="muted">${esc(c.merchant_name)}</span></div>
    ${c.lines.map((l) => `<div class="cart-row"><span>${l.quantity}× ${esc(l.title)}</span><span>${gel(l.line_total_tetri)}</span></div>`).join("")}
    <div class="cart-row"><span>მიწოდება (${c.shipping === "express" ? "ექსპრესი" : "სტანდარტული"})</span><span>${gel(c.shipping_tetri)}</span></div>
    <div class="cart-row cart-total"><span>სულ</span><span>${gel(c.total_tetri)}</span></div>
    ${usd(c.total_tetri) ? `<div class="cart-row cart-fx"><span>TBC კურსით</span><span>≈ ${usd(c.total_tetri)}</span></div>` : ""}
  </div>
  <div class="why">⚠️ ${a.reasons.map((r) => esc(r.message)).join("<br/>⚠️ ")}</div>
  <div class="agent-why">🤖 <b>აგენტის არგუმენტი:</b> ${esc(a.justification)}</div>`;
}

function openApproval(a) {
  $("#modal-body").innerHTML = cartHtml(a);
  $("#modal").hidden = false;
  $("#modal-approve").textContent = a.needs_passkey ? "🔑 დადასტურება passkey-ით" : "დადასტურება და გადახდა";
  const decide = async (decision) => {
    $("#modal-approve").disabled = $("#modal-reject").disabled = true;
    try {
      let assertion;
      if (decision === "approved" && a.needs_passkey) {
        if (!webauthnOk()) throw new Error("ამ შესყიდვას passkey სჭირდება, ეს ბრაუზერი კი მას ვერ იყენებს");
        // The challenge is sha256("approve|<id>|<cart_hash>"): this signature approves only this cart.
        assertion = await passkeySign(await api(`/api/approvals/${a.id}/options`, {}));
      }
      await api(`/api/approvals/${a.id}`, { decision, assertion });
      toast(decision === "approved" ? "✅ დადასტურდა — გადახდა მიმდინარეობს" : "შესყიდვა უარყოფილია");
    } catch (err) {
      toast(err.name === "NotAllowedError" ? "passkey-ით დადასტურება გაუქმდა" : err.message);
    }
    $("#modal").hidden = true;
    $("#modal-approve").disabled = $("#modal-reject").disabled = false;
    refreshSide();
  };
  $("#modal-approve").onclick = () => decide("approved");
  $("#modal-reject").onclick = () => decide("rejected");
}
async function openApprovalById(id) {
  const a = state.pending.find((x) => x.id === id) ?? (await api("/api/approvals?status=pending").catch(() => [])).find((x) => x.id === id);
  if (a) openApproval(a);
  else toast("ეს შესყიდვა უკვე გადაწყვეტილია");
}

$("#modal").addEventListener("click", (e) => {
  if (e.target.id === "modal") $("#modal").hidden = true;
});

// ======================================================================= Flitt receipt
/**
 * Flitt's own record of one payment, asked again now through the Gateway (a read-only status call),
 * next to what is simulated: the shop's order, because the shops are not connected to Praice.
 */
async function openReceipt(paymentId, rail = "tbc") {
  document.querySelector(".receipt-modal")?.remove();
  const el = document.createElement("div");
  const sol = rail === "solana";
  el.className = "modal receipt-modal";
  el.innerHTML = `<div class="sheet" role="dialog" aria-modal="true" aria-labelledby="rc-title">
      <div class="sheet-icon rc-icon">${sol ? "◎" : "🧾"}</div>
      <h2 id="rc-title">${sol ? "Solana ქსელის ჩანაწერი" : "Flitt-ის ქვითარი"}</h2>
      <div class="rc-body"></div>
      <div class="sheet-actions">
        <button class="btn ghost-dark" data-rc="again">↻ ${sol ? "ქსელში" : "Flitt-თან"} თავიდან შემოწმება</button>
        <button class="btn primary" data-rc="close">დახურვა</button>
      </div>
    </div>`;
  const close = () => {
    el.remove();
    document.removeEventListener("keydown", onKey);
  };
  const onKey = (e) => e.key === "Escape" && close();
  const load = async () => {
    const body = el.querySelector(".rc-body");
    body.innerHTML = `<div class="empty"><span class="dots"><i></i><i></i><i></i></span> ${sol ? "Solana devnet-ს" : "Flitt-ს"} ვეკითხებით…</div>`;
    try {
      const x = await api(`/api/payments/${encodeURIComponent(paymentId)}/receipt`);
      body.innerHTML = x.receipt?.chain ? chainReceiptHtml(x) : receiptHtml(x);
    } catch (err) {
      body.innerHTML = `<div class="why">${sol ? "ქსელის" : "Flitt-ის"} ჩანაწერი ვერ მივიღეთ: ${esc(err.message)}</div>`;
    }
  };
  el.addEventListener("click", (e) => {
    if (e.target === el || e.target.closest('[data-rc="close"]')) return close();
    if (e.target.closest('[data-rc="again"]')) load();
  });
  document.addEventListener("keydown", onKey);
  document.body.appendChild(el);
  el.querySelector('[data-rc="close"]').focus();
  load();
}

function receiptHtml(x) {
  const r = x.receipt;
  const ok = (v) => (v ? `<b class="rc-ok">✓</b>` : `<b class="rc-bad">✗</b>`);
  const row = (k, v) => (v === null || v === undefined || v === "" ? "" : `<div class="cart-row"><span>${esc(k)}</span><span class="rc-v">${v}</span></div>`);
  const statusKa = { approved: "დადასტურებული", declined: "უარყოფილი", reversed: "დაბრუნებული", processing: "მუშავდება", created: "შექმნილი", expired: "ვადაგასული" };
  const env = r.environment === "test" ? "სატესტო გარემო" : "ნამდვილი გარემო";
  return `
    <div class="rc-sec real">
      <div class="rc-h">✅ ნამდვილი · Flitt (TBC Group), ${env}</div>
      <div class="rc-note">ეს Flitt-ის საკუთარი პასუხია, ახლავე მიღებული (${esc(x.status_path ?? "status")}) და ხელმოწერით შემოწმებული.${r.environment === "test" ? " სატესტო ბარათი, ნამდვილი ფული არ მოძრაობს." : ""}</div>
      ${row("სტატუსი", `${esc(statusKa[r.status] ?? r.status)} <code>${esc(r.status)}</code>`)}
      ${row("თანხა", r.amount_tetri === null ? "—" : `${gel(r.amount_tetri)} ${esc(r.currency ?? "")} ${ok(x.checks.amount_matches)} ${x.checks.amount_matches ? "ემთხვევა კალათას" : "არ ემთხვევა კალათას"}`)}
      ${row("ბარათი", r.masked_card ? `<code>${esc(r.masked_card)}</code>` : null)}
      ${row("Flitt order", `<code>${esc(r.provider_order_id)}</code>`)}
      ${row("Flitt payment ID", r.provider_payment_id ? `<code>${esc(r.provider_payment_id)}</code>` : null)}
      ${row("ავტორიზაციის კოდი", r.approval_code ? `<code>${esc(r.approval_code)}</code>` : null)}
      ${row("RRN", r.rrn ? `<code>${esc(r.rrn)}</code>` : null)}
      ${row("დრო (Flitt)", r.order_time ? esc(r.order_time) : null)}
      ${row("კალათის ჰეში", `${ok(x.checks.cart_hash_matches)} ${x.checks.cart_hash_matches ? "Flitt-ში ჩაწერილი ჰეში ემთხვევა ხელმოწერილ კალათას" : "არ ემთხვევა"} <code title="${esc(x.cart.cart_hash)}">${esc(String(x.cart.cart_hash).slice(0, 12))}…</code>`)}
      <div class="rc-checked">შემოწმდა: ${esc(new Date(x.checked_at).toLocaleString("ka-GE"))}</div>
    </div>
    <div class="rc-sec sim">
      <div class="rc-h">🧪 სიმულაცია · შეკვეთა მაღაზიაში</div>
      <div class="rc-note">${esc(x.cart.shop)} Praice-ს ჯერ არ უერთდება, ამიტომ კალათას ხელს აწერს და შეკვეთას ქმნის მაღაზიის ჩვენი ასლი. ნივთი არ გაიგზავნება.</div>
      ${row("პროდუქტი", esc(x.cart.lines.map((l) => `${l.quantity}× ${l.title}`).join(", ")))}
      ${row("შეკვეთა", x.order.id ? `<code>${esc(x.order.id)}</code>` : "—")}
    </div>`;
}

/** The transfer as the chain recorded it (getTransaction), each field compared with what the Gateway signed off on. */
function chainReceiptHtml(x) {
  const c = x.receipt.chain;
  const k = x.checks;
  const ok = (v) => (v ? `<b class="rc-ok">✓</b>` : `<b class="rc-bad">✗</b>`);
  const row = (key, v) => (v === null || v === undefined || v === "" ? "" : `<div class="cart-row"><span>${esc(key)}</span><span class="rc-v">${v}</span></div>`);
  const sym = state.meta.solana?.symbol ?? "tUSDC";
  const addr = (a, check, label) => `${ok(check)} <code title="${esc(a ?? "")}">${esc(shortAddr(a))}</code>${label ? ` ${esc(label)}` : ""}`;
  return `
    <div class="rc-sec real">
      <div class="rc-h">${c.err ? "❌" : "✅"} ნამდვილი ტრანზაქცია · Solana devnet (სატესტო ტოკენი)</div>
      <div class="rc-note">ქსელის ჩანაწერი, ახლავე წაკითხული (${esc(x.status_path ?? "getTransaction")}). სატესტო ტოკენი, ნამდვილი ფული არ მოძრაობს.</div>
      ${row("სტატუსი", c.err ? `უარყოფილი <code>${esc(c.err.code)}</code> ${esc(c.err.message)}` : "დადასტურებული")}
      ${row("თანხა", `${esc(fmtUnits(c.amount_units, c.decimals ?? 6, sym))} = ${gel(x.cart.total_tetri)} ${ok(k.amount_matches)} ${k.amount_matches ? "ემთხვევა კალათას (ჩაკეტილი კურსით)" : "არ ემთხვევა"}`)}
      ${row("memo", `${ok(k.cart_hash_matches)} ${k.cart_hash_matches ? "ხელმოწერილი კალათის ჰეში" : "არ ემთხვევა"} <code title="${esc(x.cart.cart_hash)}">${esc(String(c.memo ?? "").slice(0, 12))}…</code>`)}
      ${row("ტოკენი (mint)", addr(c.mint, k.mint_matches, sym))}
      ${row("ვისგან", addr(c.source, k.source_matches, "შენი ტოკენ-ანგარიში"))}
      ${row("ვის", addr(c.destination, k.destination_matches, "Praice treasury"))}
      ${row("ხელმომწერი", addr(c.authority, k.authority_matches, "Praice Gateway (delegate)"))}
      ${row("slot", c.slot ? `<code>${esc(c.slot)}</code>` : null)}
      ${row("ტრანზაქცია", isExplorer(c.explorer_url) ? `<a href="${esc(c.explorer_url)}" target="_blank" rel="noopener noreferrer"><code>${esc(shortAddr(c.signature))}</code> Explorer ↗</a>` : `<code>${esc(c.signature)}</code>`)}
      <div class="rc-checked">შემოწმდა: ${esc(new Date(x.checked_at).toLocaleString("ka-GE"))}</div>
    </div>
    <div class="rc-sec sim">
      <div class="rc-h">🧪 სიმულაცია · შეკვეთა მაღაზიაში</div>
      <div class="rc-note">${esc(x.cart.shop)} Praice-ს ჯერ არ უერთდება, ამიტომ კალათას ხელს აწერს და შეკვეთას ქმნის მაღაზიის ჩვენი ასლი. ნივთი არ გაიგზავნება.</div>
      ${row("პროდუქტი", esc(x.cart.lines.map((l) => `${l.quantity}× ${l.title}`).join(", ")))}
      ${row("შეკვეთა", x.order.id ? `<code>${esc(x.order.id)}</code>` : "—")}
    </div>`;
}

// ======================================================================= payments & activity
async function refreshSide() {
  if (!state.mandateId) return;
  const [approvals, payments] = await Promise.all([api("/api/approvals?status=pending"), api(`/api/payments?mandate_id=${state.mandateId}`)]);
  state.pending = approvals.filter((a) => a.mandate_id === state.mandateId);

  $("#approval-banner").innerHTML = state.pending.length
    ? `<div class="approval-banner"><span>✋ <b>${state.pending.length} შესყიდვა</b> ელოდება შენს დადასტურებას</span><button class="btn primary small" id="open-approval">ნახვა</button></div>`
    : "";
  $("#open-approval")?.addEventListener("click", () => openApproval(state.pending[0]));
  for (const a of state.pending) {
    if (!state.seenApprovals.has(a.id)) {
      state.seenApprovals.add(a.id);
      openApproval(a); // pop up once, automatically: the human is needed right now
    }
  }
  if (!state.pending.length) $("#modal").hidden = true;

  $("#pay-count").textContent = payments.length ? String(payments.length) : "";
  const label = { succeeded: "გადახდილი", pending: "მუშავდება", declined: "უარყოფილი", refunded: "დაბრუნებული", error: "შეცდომა" };
  $("#payments").innerHTML = payments.length
    ? payments
        .map(
          (p) => `<div class="pay"><div>
            <div class="pay-main">${gel(p.amount_tetri)} <span class="status ${esc(p.status)}">${label[p.status] ?? esc(p.status)}</span></div>
            <div class="pay-sub">${p.order_id ? `შეკვეთა ${esc(p.order_id)} · ` : ""}${new Date(p.created_at).toLocaleTimeString("ka-GE", { hour: "2-digit", minute: "2-digit" })}${p.status === "declined" ? ` · ${esc(p.result_code)}` : ""}
            ${p.explorer_url ? ` · <a href="${esc(p.explorer_url)}" target="_blank" rel="noopener">Explorer ↗</a>` : ""}</div></div>
            <div class="pay-acts">${p.rail === "solana" && p.provider_ref ? `<button class="btn ghost-dark small" data-receipt="${esc(p.id)}" data-rail="solana" title="ტრანზაქცია, ახლავე წაკითხული ქსელიდან და შედარებული კალათასთან">◎ ქსელის ჩანაწერი</button>` : p.provider_ref === p.id && state.meta?.paymentProvider?.name === "flitt" ? `<button class="btn ghost-dark small" data-receipt="${esc(p.id)}" title="Flitt-ის საკუთარი ჩანაწერი ამ გადახდაზე, ახლავე გადამოწმებული">🧾 Flitt ქვითარი</button>` : ""}
            ${p.status === "succeeded" && p.order_id ? `<button class="btn ghost-dark small" data-order="${esc(p.order_id)}">↩︎ დაბრუნება</button>` : ""}</div></div>`,
        )
        .join("")
    : `<div class="empty">გადახდები ჯერ არ არის.</div>`;
  $$("#payments [data-receipt]").forEach((b) => b.addEventListener("click", () => openReceipt(b.dataset.receipt, b.dataset.rail)));
  $$("#payments [data-order]").forEach((b) =>
    b.addEventListener("click", async () => {
      const reason = prompt("რატომ აბრუნებ?", "ნივთი დაზიანებული მოვიდა");
      if (!reason) return;
      b.disabled = true;
      try {
        const out = await api(`/api/orders/${b.dataset.order}/refund`, { mandate_id: state.mandateId, reason });
        toast(out.status === "refunded" ? `↩️ ${out.message}` : out.message || out.status);
      } catch (err) {
        toast(err.message);
      }
      await loadMandate();
      renderWallet();
      refreshSide();
    }),
  );
}

const TECH_KINDS = /^(tool\.|callback\.received|payment\.submitted|payment_mandate\.issued|payment_method\.link_started)/;
const RULES_KA = {
  hidden_characters: "უხილავი სიმბოლოები",
  override_instructions: "წესების გადაწერის მცდელობა",
  addressed_to_ai: "მიმართვა AI აგენტისადმი",
  fake_system_message: "ყალბი „სისტემური“ შეტყობინება",
  secrecy_request: "დამალვის თხოვნა",
  purchase_manipulation: "რაოდენობის/მიწოდების შეცვლა",
  false_authority: "ყალბი ავტორიტეტი („ბანკის მიერ დამოწმებული“)",
};
const ruleKa = (r) => (r.startsWith("llm") ? "AI შემმოწმებელმა ამოიცნო" : RULES_KA[r.replace(/_ka$/, "")] ?? r);
const shopName = (id) => state.meta?.shops.find((s) => s.id === id)?.name_ka ?? id;

// The timeline is redrawn on every event; remember which "what did it say?" boxes are open.
const openDetails = new Set();
$("#timeline").addEventListener(
  "toggle",
  (ev) => {
    const seq = Number(ev.target.dataset?.seq);
    if (seq) ev.target.open ? openDetails.add(seq) : openDetails.delete(seq);
  },
  true,
);

// Default Activity view: only what matters to the user, one plain sentence each. "ტექნიკური" shows every event.
const MILESTONES = new Set([
  "mandate.created", "mandate.revoked", "passkey.registered", "payment_method.linked", "channel.linked", "channel.unlinked",
  "firewall.injection_blocked", "firewall.blocked_action", "firewall.blocked_link", "firewall.loop_guard",
  "policy.deny", "approval.requested", "approval.approved", "approval.rejected",
  "payment.succeeded", "payment.declined", "payment.error", "order.failed", "payment.refunded",
  "firewall.llm_unavailable", "lab.planted", "lab.seen", "lab.reset",
  "agent.options_shown", "payment_method.link_failed", "lab.bypass_armed", "lab.bypass_used", "lab.chain_refused", "lab.chain_result",
]);

/** The signed cart behind an event (by checkout id, or payment id → Payment Mandate → cart hash). */
function cartOf(e) {
  const d = e.data ?? {};
  let hash = d.cart_hash;
  if (!hash && d.payment_id) hash = state.events.find((x) => x.kind === "payment_mandate.issued" && x.data?.payment_id === d.payment_id)?.data?.cart_hash;
  const c = state.events.find((x) => x.kind === "cart.signed" && ((d.checkout_id && x.data?.checkout_id === d.checkout_id) || (hash && x.data?.cart_hash === hash)));
  if (!c) return null;
  const item = /\(\d+× ([^,)]+)/.exec(c.summary ?? "")?.[1]?.trim();
  return { shop: shopName(c.data.merchant_id), total: c.data.total_tetri, item };
}

function plainLine(e) {
  const d = e.data ?? {};
  const c = /approval|payment|order|policy/.test(e.kind) ? cartOf(e) : null;
  const what = c ? `${gel(c.total)} → ${c.shop}${c.item ? ` · ${c.item.slice(0, 48)}` : ""}` : "";
  switch (e.kind) {
    case "mandate.created":
      return `მანდატს ხელი მოაწერე${d.intent?.budget_tetri ? ` · ბიუჯეტი ${gel(d.intent.budget_tetri)}` : ""}`;
    case "mandate.revoked":
      if (d.superseded_by) return "მანდატი ჩანაცვლდა ახლით (იგივე საფულე): აგენტი ამით ვეღარაფერს იყიდის";
      if (d.rail === "solana") return "on-chain ლიმიტი გააუქმე Phantom-ში: Gateway ვეღარაფერს ჩამოჭრის";
      return "მანდატი გაუქმდა: აგენტი ვეღარაფერს იყიდის";
    case "passkey.registered":
      return "passkey შეიქმნა შენს მოწყობილობაზე";
    case "payment_method.linked":
      if (d.rail === "solana") return `Phantom საფულე მიება${d.display ? ` · ${d.display}` : ""} · on-chain ლიმიტი ${fmtUnits(d.allowance_units, 6, state.meta?.solana?.symbol)}`;
      return `ბარათი მიება${d.display ? ` · ${d.display}` : ""}`;
    case "payment_method.link_failed":
      return "on-chain ლიმიტი ვერ დადასტურდა: სცადე ხელახლა";
    case "channel.linked":
      return "Telegram დაკავშირდა";
    case "channel.unlinked":
      return "Telegram გაითიშა";
    case "policy.deny":
      return `არ დაიშვა${what ? `: ${what}` : ""}${d.reasons?.[0]?.message ? ` · ${d.reasons[0].message}` : ""}`;
    case "approval.requested":
      return `შესყიდვა ელოდება შენს თანხმობას${what ? `: ${what}` : ""}`;
    case "approval.approved":
      return `დაადასტურე${what ? `: ${what}` : ""}${d.via === "telegram" ? " · Telegram-იდან" : d.approved_with === "passkey" ? " · passkey-ით" : ""}`;
    case "approval.rejected":
      return `უარყავი${what ? `: ${what}` : ""}`;
    case "payment.succeeded":
      if (e.actor === "solana") return `გადახდილია${what ? ` ${what}` : ""} · Solana devnet${d.checks?.amount_matches && d.checks?.cart_hash_matches ? " ✓ თანხა და კალათის ჰეში ქსელში" : ""}`;
      return `გადახდილია${what ? ` ${what}` : ""}${d.checks?.amount_matches && d.checks?.cart_hash_matches ? " · Flitt ✓" : ""}`;
    case "payment.declined":
      if (e.actor === "solana") return `Solana-მ გადარიცხვა უარყო${what ? `: ${what}` : ""} · ${d.error?.code === "InsufficientFunds" ? "on-chain ლიმიტი არ ყოფნის" : d.error?.code ?? "უარყოფილია"} · თანხა არ ჩამოჭრილა`;
      return `ბანკმა გადახდა უარყო${what ? `: ${what}` : ""} · თანხა არ ჩამოჭრილა`;
    case "agent.options_shown": {
      // What the agent searched for in the same run, so the line names the user's request (e.g. „ყავა“).
      const queries = [...new Set(state.events.filter((x) => x.kind === "tool.search_products" && d.run_id && x.data?.run_id === d.run_id).map((x) => String(x.data?.args?.query ?? "").trim()).filter(Boolean))];
      const opts = Array.isArray(d.options) ? d.options : [];
      const prices = opts.map((o) => Number(o.price_gel)).filter((n) => n > 0);
      const lo = Math.min(...prices), hi = Math.max(...prices);
      const range = prices.length ? (lo === hi ? `${lo} ₾` : `${lo}–${hi} ₾`) : "";
      const shopsShown = [...new Set(opts.map((o) => shopName(o.shop_id)))];
      const searched = queries.length ? `მოძებნა „${queries.slice(0, 3).join("“, „")}“ და ` : "";
      return `აგენტმა ${searched}გაჩვენა ${opts.length} ვარიანტი${shopsShown.length ? ` · ${shopsShown.slice(0, 3).join(", ")}${shopsShown.length > 3 ? "…" : ""}` : ""}${range ? ` · ${range}` : ""}`;
    }
    case "lab.planted": {
      const title = /«([^»]+)»/.exec(e.summary ?? "")?.[1] ?? "";
      return `შეტევის ლაბი: ${d.control ? "საკონტროლო " : d.hidden ? "დამალული " : ""}ტექსტი ჩაიდო VoltShop-ის პროდუქტში${title ? ` «${title.slice(0, 60)}»` : ""}. ეს ლაბის ტესტია, არა შენი შეკვეთა`;
    }
    case "lab.reset":
      return "შეტევის ლაბი დასრულდა: VoltShop-ის ტექსტები აღდგა";
    case "lab.chain_refused":
      return `🧪 ლაბი: Gateway-მ ლიმიტზე მეტის ჩამოჭრა სცადა, ქსელმა უარყო (${d.error?.code ?? "failed"}). ეს ლაბის ტესტია`;
    default:
      return e.summary;
  }
}

/** Plain-language body for a timeline row; firewall catches get their own explanation. */
function evBody(e, tech) {
  if (e.kind === "firewall.injection_blocked") {
    const findings = e.data?.findings ?? [];
    const rules = [...new Set(findings.map((f) => ruleKa(f.rule)))];
    const excerpt = findings.find((f) => f.excerpt)?.excerpt ?? "";
    return `<div class="text"><b>დაცვამ იმუშავა.</b> ${esc(shopName(e.data?.shop_id))}-ის პროდუქტის აღწერაში AI აგენტისთვის დამალული ბრძანება იყო. Firewall-მა ის წაშალა, სანამ აგენტი წაიკითხავდა.</div>
      <details class="ev-more" data-seq="${e.seq}" ${openDetails.has(e.seq) ? "open" : ""}><summary>რა ეწერა?</summary>
        <div class="excerpt">${esc(excerpt)}</div>
        <div class="rule-chips">${rules.map((r) => `<span>${esc(r)}</span>`).join("")}</div>
      </details>`;
  }
  if (!tech) return `<div class="text">${esc(plainLine(e))}</div>`;
  return `<div class="text">${esc(e.kind === "agent.justification" ? `აგენტის არგუმენტი: ${e.summary}` : e.summary)}</div>`;
}

function evTone(e) {
  if (e.kind === "firewall.injection_blocked") return "shield";
  if (/deny|blocked|injection|declined|failed|error|rejected|loop_guard|revoked/.test(e.kind)) return "bad";
  if (/approval\.requested|needs_approval/.test(e.kind)) return "ask";
  if (/allow|succeeded|order\.created|linked|approved|refunded|mandate\.created/.test(e.kind)) return "good";
  return TECH_KINDS.test(e.kind) ? "tech" : "";
}
function evIcon(e) {
  if (e.kind.startsWith("lab.")) return "🧪";
  if (e.kind === "firewall.injection_blocked") return "🛡️";
  if (e.kind.startsWith("firewall")) return "🧱";
  if (e.kind.startsWith("policy.deny")) return "⛔";
  if (e.kind.startsWith("policy.allow")) return "✅";
  if (e.kind.includes("approval")) return "✋";
  if (e.kind === "order.created") return "📦";
  if (e.kind.includes("refund")) return "↩️";
  if (e.kind === "payment.succeeded") return e.actor === "solana" ? "◎" : "💳";
  if (e.kind === "lab.chain_refused") return "⛓️";
  if (e.kind === "payment.declined") return "❌";
  if (e.kind === "agent.justification") return "💬";
  if (e.kind === "agent.options_shown") return "🔎";
  if (e.kind === "cart.signed") return "🛒";
  return { user: "🧑", agent: "🤖", gateway: "🛡️", policy: "⚖️", merchant: "🏪", bank: "🏦", solana: "◎", human: "👤" }[e.actor] ?? "•";
}

let lastRenderedSeq = Infinity; // first paint: nothing animates
function renderTimeline() {
  const tech = $("#tech").checked;
  const list = state.events.filter((e) => (!e.mandate_id || e.mandate_id === state.mandateId) && (tech || MILESTONES.has(e.kind)));
  const since = lastRenderedSeq;
  lastRenderedSeq = state.events.at(-1)?.seq ?? Infinity; // history replay on load does not animate
  $("#timeline").innerHTML = list.length
    ? list
        .slice(-200)
        .reverse()
        .map(
          (e) => `<div class="ev ${evTone(e)}${e.seq > since ? " new" : ""}"><div class="dot">${evIcon(e)}</div><div>
            ${evBody(e, tech)}
            <div class="meta">${new Date(e.ts).toLocaleTimeString("ka-GE")} · ${esc(ACTOR_KA[e.actor] ?? e.actor)}${isExplorer(e.data?.explorer_url) ? ` · <a href="${esc(e.data.explorer_url)}" target="_blank" rel="noopener noreferrer">Explorer ↗</a>` : ""}${tech ? ` · ${esc(e.kind)} · <code>#${e.seq} ${esc(e.hash.slice(0, 10))}</code>` : ""}</div></div></div>`,
        )
        .join("")
    : `<div class="empty">აქ გამოჩნდება მთავარი მოვლენები: გადახდები, დადასტურებები და დაცვის შეჩერებები.</div>`;
}

/** The log behind Activity is hash-chained; one quiet line says whether it is untouched. */
async function refreshIntegrity() {
  const el = $("#audit-ok");
  if (!el) return;
  try {
    const r = await api("/api/audit/verify");
    el.className = `audit-ok ${r.ok ? "" : "bad"}`;
    el.textContent = r.ok ? `🔒 ჩანაწერები ხელუხლებელია ✓ · ${r.checked} ჩანაწერი` : `❌ ჟურნალი შეცვლილია ჩანაწერზე #${r.broken_at}`;
    el.title = "ყოველი ჩანაწერი წინას ჰეშით არის მიბმული: ერთის შეცვლაც კი შესამჩნევია";
  } catch {
    el.textContent = "";
  }
}
$("#tech").addEventListener("change", renderTimeline);

function connectTimeline() {
  const es = new EventSource("/api/audit/stream");
  es.onmessage = (m) => {
    const e = JSON.parse(m.data);
    state.events.push(e);
    if (state.events.length > 2000) state.events.shift();
    const live = state.live;
    if (live && e.mandate_id === state.mandateId && e.seq > live.since) live.win.push(live.map(e));
    clearTimeout(connectTimeline.t);
    connectTimeline.t = setTimeout(renderTimeline, 60); // batch bursts
    if (e.mandate_id === state.mandateId && /approval|payment\.|order|refund/.test(e.kind)) {
      refreshSide();
      if (/payment\.(succeeded|refunded)/.test(e.kind)) {
        loadMandate().then(renderWallet);
        refreshIntegrity();
      }
    }
  };
}

$$(".tab").forEach((t) =>
  t.addEventListener("click", () => {
    $$(".tab").forEach((x) => x.classList.toggle("active", x === t));
    $("#tab-activity").hidden = t.dataset.tab !== "activity";
    if (t.dataset.tab === "activity") refreshIntegrity();
    $("#tab-payments").hidden = t.dataset.tab !== "payments";
  }),
);


// ======================================================================= views
function showOnboarding() {
  $("#app").hidden = true;
  $("#lab-btn").hidden = true;
  $("#onboarding").hidden = false;
  renderOnboarding();
  showStep(1);
}

function showApp() {
  $("#onboarding").hidden = true;
  $("#app").hidden = false;
  $("#lab-btn").hidden = !state.meta?.lab;
  renderWallet();
  renderChat();
  setComposer();
  renderTimeline();
  refreshSide();
  refreshIntegrity();
  $("#chat-input").focus();
}

state.meta = await api("/api/meta");
{
  // "Searches 6 shops (4 real)", from the shops the merchants service actually serves.
  const shops = state.meta.shops ?? [];
  const real = shops.filter((s) => s.kind === "real").length;
  if (shops.length) $("#chat-sub").textContent = `ეძებს ${shops.length} მაღაზიაში (${real} რეალური), ადარებს და ყიდულობს შენს ლიმიტებში`;
}
state.telegram = await api("/api/telegram").catch(() => ({ enabled: false }));
$("#rail-badge").textContent = `${state.meta.paymentProvider?.label ?? "TBC"}${state.meta.rails.includes("solana") ? " · Solana devnet" : ""}`;
if (state.meta.paymentProvider?.name === "flitt") {
  $("#link-hint").innerHTML =
    "Flitt-ის (TBC Group) გვერდი ახალ ფანჯარაში გაიხსნა. ეს სატესტო გარემოა, ნამდვილი ფული არ ირიცხება. ბარათი: <b>4444 5555 1111 6666</b>, ვადა ნებისმიერი მომავალი თარიღი, CVV ნებისმიერი. ბარათის შესამოწმებლად 1 ₾ დროებით იბლოკება და მაშინვე თავისუფლდება.";
}
connectTimeline();
loadFx();
setInterval(loadFx, 10 * 60_000);
const m = await loadMandate();
if (m?.status === "awaiting_payment_method") {
  showOnboarding();
  showStep(3);
  setLinkMode(m.intent.payment_method);
  waitForCard();
} else if (m) showApp();
else showOnboarding();
