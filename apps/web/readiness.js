// Agent-readiness checker on /merchants.html: paste a product URL, the Gateway checks the shop's public pages.
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const LEVELS = [
  { n: 0, name: "იკითხება", hint: "HTTPS, robots.txt, sitemap" },
  { n: 1, name: "AI-სთვის გასაგები", hint: "Product JSON-LD ფასით, llms.txt" },
  { n: 2, name: "აგენტისთვის მზად", hint: "ES256 გასაღები, MCP ხელსაწყოები" },
  { n: 3, name: "Praice-თან დაკავშირებული", hint: "ხელმოწერილი კალათა, /complete" },
];
const ICON = { pass: "✅", warn: "⚠️", fail: "❌", skip: "⏭️" };

async function run(url) {
  const out = $("#rd-out");
  const btn = $("#rd-go");
  btn.disabled = true;
  out.innerHTML = `<div class="rd-wait"><span class="spinner"></span> ვამოწმებთ… მოთხოვნებს შორის 1 წამს ვიცდით, ასე რომ 5–10 წამი დასჭირდება.</div>`;
  try {
    const res = await fetch(`/api/readiness?url=${encodeURIComponent(url)}`);
    const r = await res.json();
    if (!res.ok) throw new Error(r.error || `HTTP ${res.status}`);
    out.innerHTML = report(r);
  } catch (e) {
    out.innerHTML = `<div class="rd-err">❌ ${esc(e.message)}</div>`;
  } finally {
    btn.disabled = false;
  }
}

function report(r) {
  const ladder = LEVELS.map(
    (l) => `<div class="rd-step ${r.level >= l.n ? "on" : ""} ${r.level === l.n ? "cur" : ""}"><b>${l.n}</b><span>${esc(l.name)}</span><small>${esc(l.hint)}</small></div>`,
  ).join("");
  const groups = LEVELS.map((l) => {
    const cs = r.checks.filter((c) => c.level === l.n);
    if (!cs.length) return "";
    return `<div class="rd-group"><div class="rd-gh">დონე ${l.n} · ${esc(l.name)}</div>${cs
      .map(
        (c) => `<div class="rd-check ${c.status}"><span>${ICON[c.status]}</span><div><b>${esc(c.label)}</b>${c.required ? "" : ` <em>რეკომენდაცია</em>`}<div class="rd-d">${esc(c.detail)}</div></div></div>`,
      )
      .join("")}</div>`;
  }).join("");
  const host = (() => {
    try {
      return new URL(r.url).host;
    } catch {
      return r.url;
    }
  })();
  return `<div class="rd-head"><div class="rd-level">დონე <b>${r.level < 0 ? "—" : r.level}</b></div><div><div class="rd-name">${esc(r.level_name)}</div><div class="rd-host">${esc(host)}${r.demo_shop ? " · ჩვენი დემო მაღაზია" : ""}</div></div></div>
    <div class="rd-ladder">${ladder}</div>
    ${groups}
    <div class="rd-foot">${r.requests} მოთხოვნა · ${esc(new Date(r.checked_at).toLocaleTimeString("ka-GE", { hour: "2-digit", minute: "2-digit" }))}${r.cached ? " · ქეშიდან (10 წთ)" : ""}. ავტომატური შემოწმებაა და არა შეფასება: ზოგი მაღაზია იგივეს სხვა გზით აკეთებს.</div>`;
}

$("#rd-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const url = $("#rd-url").value.trim();
  if (url) run(url);
});

fetch("/api/readiness/examples")
  .then((r) => (r.ok ? r.json() : []))
  .then((list) => {
    if (!list.length) return;
    $("#rd-examples").innerHTML =
      "მაგალითი: " +
      list
        .filter((x, i, a) => a.findIndex((y) => y.shop === x.shop) === i)
        .map((x) => `<button type="button" data-url="${esc(x.url)}">${esc(x.shop)}${x.kind === "fictional" ? " (დემო)" : ""}</button>`)
        .join("");
    $("#rd-examples").querySelectorAll("button").forEach((b) =>
      b.addEventListener("click", () => {
        $("#rd-url").value = b.dataset.url;
        run(b.dataset.url);
      }),
    );
  })
  .catch(() => {});
