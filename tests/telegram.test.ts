// Telegram channel against a fake Telegram API: linking with a one-time code, who may decide approvals,
// passkey mandates can only be rejected from Telegram, and the bot token never shows up in errors.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadOrCreateKey } from "../packages/shared/src/crypto.ts";
import { AuditLog } from "../services/gateway/src/audit.ts";
import { Gateway } from "../services/gateway/src/core.ts";
import { openDb } from "../services/gateway/src/db.ts";
import { stripMarkdown, TelegramBot, toTelegramHtml } from "../services/gateway/src/telegram.ts";

const TOKEN = "123456:TEST-TOKEN-never-printed";
let sent: Array<{ method: string; body: any }> = [];

beforeEach(() => {
  sent = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const method = String(url).split("/").pop()!;
    sent.push({ method, body: JSON.parse(String(init.body ?? "{}")) });
    return new Response(JSON.stringify({ ok: true, result: method === "getMe" ? { username: "mandate_test_bot" } : true }));
  });
});
afterEach(() => vi.unstubAllGlobals());

async function setup(opts: { passkeyMandate?: boolean } = {}) {
  const db = openDb(":memory:");
  const audit = new AuditLog(db);
  const dir = mkdtempSync(join(tmpdir(), "mandate-tg-"));
  const gw = new Gateway({ db, audit, key: await loadOrCreateKey(join(dir, "g.json"), "g"), userKey: await loadOrCreateKey(join(dir, "u.json"), "u"), providers: [] });
  const { intent } = await gw.createMandate({
    description: "test",
    budget_tetri: 30000,
    auto_approve_limit_tetri: 12000,
    allowed_categories: ["laptop_bags"],
    allowed_merchants: ["voltshop"],
    max_quantity_per_item: 2,
    payment_method: "tbc",
    expires_at: new Date(Date.now() + 86_400_000).toISOString(),
  });
  // Active, but no card: an approved purchase stops at "no payment method" (nothing is charged in tests).
  db.prepare("UPDATE mandates SET status = 'active', user_proof = ? WHERE id = ?").run(opts.passkeyMandate ? "{}" : null, intent.mandate_id);
  const cart = { merchant_name: "VoltShop", lines: [{ quantity: 1, title: "ჩანთა", line_total_tetri: 15000 }], shipping_tetri: 500, total_tetri: 15500 };
  db.prepare("INSERT INTO carts (id, mandate_id, merchant_id, jws, json, cart_hash, status, created_at) VALUES (?,?,?,?,?,?,?,?)").run("chk_1", intent.mandate_id, "voltshop", "x", JSON.stringify(cart), "hash1", "awaiting_approval", new Date().toISOString());
  const bot = new TelegramBot(TOKEN, db, audit, gw, async () => "აგენტის პასუხი");
  bot.username = "mandate_test_bot";
  audit.events.on("event", (e) => (bot as any).onAudit(e));
  const requestApproval = () => {
    db.prepare("INSERT INTO approvals (id, mandate_id, cart_id, reasons_json, justification, status, created_at) VALUES (?,?,?,?,?,?,?)").run("apr_1", intent.mandate_id, "chk_1", JSON.stringify([{ code: "OVER_AUTO_LIMIT", message: "155 ₾ > 120 ₾" }]), "best bag", "pending", new Date().toISOString());
    audit.append(intent.mandate_id, "gateway", "approval.requested", "needs approval", { approval_id: "apr_1", checkout_id: "chk_1" });
  };
  const msg = (chatId: number, text: string) => (bot as any).onMessage({ chat: { id: chatId, type: "private" }, text });
  const press = (chatId: number, data: string) => (bot as any).onCallback({ id: "cb", data, message: { chat: { id: chatId }, message_id: 1 } });
  const flush = () => new Promise((r) => setTimeout(r, 20));
  return { db, gw, bot, audit, mandateId: intent.mandate_id, requestApproval, msg, press, flush };
}

describe("Telegram channel", () => {
  it("links a chat with a one-time code, once", async () => {
    const t = await setup();
    const { code, deep_link } = t.bot.linkCode(t.mandateId);
    expect(deep_link).toBe(`https://t.me/mandate_test_bot?start=${code}`);
    const qr = await TelegramBot.qrSvg(deep_link!);
    expect(qr).toMatch(/^<svg[\s\S]*<\/svg>\s*$/);
    expect(qr).not.toMatch(/<script|on\w+=/i); // inserted as an image on the page
    await t.msg(111, `/start ${code}`);
    expect(t.gw.getMandate(t.mandateId).telegram_chat_id).toBe("111");
    expect(t.audit.list(t.mandateId).some((e) => e.kind === "channel.linked")).toBe(true);
    await t.msg(222, `/start ${code}`); // reused code: refused
    expect(t.gw.getMandate(t.mandateId).telegram_chat_id).toBe("111");
    await t.msg(111, "მინდა ყურსასმენი");
    expect(sent.some((s) => s.method === "sendMessage" && s.body.chat_id === 111 && s.body.text === "აგენტის პასუხი")).toBe(true);
  });

  it("sends approvals to the linked chat; only that chat can decide", async () => {
    const t = await setup();
    await t.msg(111, `/start ${t.bot.linkCode(t.mandateId).code}`);
    t.requestApproval();
    await t.flush();
    const card = sent.find((s) => s.method === "sendMessage" && s.body.reply_markup);
    expect(card?.body.chat_id).toBe("111");
    expect(card?.body.reply_markup.inline_keyboard[0].map((b: any) => b.callback_data)).toEqual(["rej:apr_1", "ok:apr_1"]);

    await t.press(999, "ok:apr_1"); // a stranger's chat
    expect(t.gw.getApproval("apr_1").status).toBe("pending");
    await t.press(111, "ok:apr_1");
    const a = t.gw.getApproval("apr_1");
    expect(a.status).toBe("approved");
    expect(a.approved_with).toBe("telegram");
  });

  it("a passkey mandate can only be rejected from Telegram", async () => {
    const t = await setup({ passkeyMandate: true });
    await t.msg(111, `/start ${t.bot.linkCode(t.mandateId).code}`);
    t.requestApproval();
    await t.flush();
    const card = sent.find((s) => s.method === "sendMessage" && s.body.reply_markup);
    expect(card?.body.reply_markup.inline_keyboard[0].map((b: any) => b.callback_data)).toEqual(["rej:apr_1"]);
    await t.press(111, "ok:apr_1"); // forged button press
    expect(t.gw.getApproval("apr_1").status).toBe("pending");
    await t.press(111, "rej:apr_1");
    expect(t.gw.getApproval("apr_1").status).toBe("rejected");
  });

  it("never puts the token in error text", async () => {
    const t = await setup();
    expect((t.bot as any).scrub(new Error(`fetch https://api.telegram.org/bot${TOKEN}/getUpdates failed`))).not.toContain(TOKEN);
  });

  it("shows the agent's cards as photos, but only for runs started from Telegram", async () => {
    const t = await setup();
    await t.msg(111, `/start ${t.bot.linkCode(t.mandateId).code}`);
    const cards = [
      { shop_name: "iSpace", shop_kind: "real", title: "Logitech Zone Vibe 100", price_gel: 359, image_url: "https://prod-cdn.prod.asbis.io/x.jpg", source_url: "https://ispace.ge/product/x", label: "საუკეთესო", note: "კარგი ხმა" },
      { shop_name: "VoltShop", shop_kind: "fictional", title: "Demo <bag>", price_gel: 99, image_url: "http://localhost:4100/shops/voltshop/img/x.svg", source_url: null, label: null, note: "" },
    ];
    sent = [];
    t.audit.append(t.mandateId, "agent", "agent.options_shown", "2 options", { run_id: "run_abcdef12_x", cards }); // web chat
    await t.flush();
    expect(sent.length).toBe(0);
    t.audit.append(t.mandateId, "agent", "agent.options_shown", "2 options", { run_id: "run_tg-mnd_1_x", cards });
    await t.flush();
    const photo = sent.find((s) => s.method === "sendPhoto");
    expect(photo?.body.photo).toBe("https://prod-cdn.prod.asbis.io/x.jpg");
    expect(photo?.body.caption).toContain('<a href="https://ispace.ge/product/x">');
    expect(photo?.body.caption).toContain("შეკვეთა სიმულაციაა");
    // The fictional shop's localhost photo can't be fetched by Telegram: text card, escaped, no link.
    const text = sent.find((s) => s.method === "sendMessage" && s.body.text.includes("Demo"));
    expect(text?.body.text).toContain("Demo &lt;bag&gt;");
    expect(text?.body.text).not.toContain("localhost");
  });

  it("writes a readable payment message", async () => {
    const t = await setup();
    await t.msg(111, `/start ${t.bot.linkCode(t.mandateId).code}`);
    t.db.prepare("INSERT INTO payments (id, mandate_id, cart_id, rail, amount_tetri, status, payment_mandate_jws, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)").run("pay_1", t.mandateId, "chk_1", "tbc", 15500, "succeeded", "x", "", "");
    sent = [];
    t.audit.append(t.mandateId, "bank", "payment.succeeded", "ბანკთან გადამოწმებული სტატუსი: succeeded", { payment_id: "pay_1", provider: "flitt" });
    await t.flush();
    expect(sent[0].body.text).toBe("💳 გადახდილია 155.00 ₾ → VoltShop\nბანკთან გადამოწმებული (Flitt, სატესტო გარემო)");
  });
});

describe("Telegram formatting", () => {
  it("turns the agent's Markdown into Telegram HTML, escaping the rest", () => {
    expect(toTelegramHtml("- **რა ვიყიდე:** ყურსასმენი <XL> & co\n### შეკვეთა\n`ord_1`")).toBe("• <b>რა ვიყიდე:</b> ყურსასმენი &lt;XL&gt; &amp; co\n<b>შეკვეთა</b>\n<code>ord_1</code>");
    expect(stripMarkdown("- **სულ:** 364₾")).toBe("• სულ: 364₾");
  });
});
