// Telegram channel: chat with the agent, get approval requests and payment news on the phone.
// Runs inside the Gateway when TELEGRAM_BOT_TOKEN is set. Long polling (getUpdates), so no public URL
// or webhook is needed. The token is a secret: it is never logged (errors are scrubbed of it).
//
// Linking: the web app asks for a one-time code, the user sends "/start <code>" to the bot, and the
// Gateway stores that chat id on the mandate. Only the linked chat can talk to that mandate's agent or
// decide its approvals. When the mandate was signed with a passkey, approving needs the passkey, so
// Telegram can only reject; approving happens in the app. Without a passkey, approving from Telegram
// is allowed and the audit log records approved_via: "telegram".
import { randomBytes } from "node:crypto";
import QRCode from "qrcode";
import { config } from "../../../packages/shared/src/config.ts";
import { formatGel, type AuditEvent } from "../../../packages/shared/src/types.ts";
import type { AuditLog } from "./audit.ts";
import type { Gateway } from "./core.ts";
import type { Db } from "./db.ts";

/** Wakes the agent with a message (server to server); returns its reply text. Set by the Gateway server. */
export type AgentWaker = (mandateId: string, sessionId: string, message: string) => Promise<string>;

type Update = {
  update_id: number;
  message?: { chat: { id: number; type: string }; text?: string; from?: { first_name?: string } };
  callback_query?: { id: string; data?: string; message?: { chat: { id: number }; message_id: number } };
};

const NOTIFY = new Set(["approval.requested", "payment.succeeded", "payment.declined", "payment.refunded", "agent.reply", "agent.options_shown", "mandate.revoked"]);

const escHtml = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The agent writes light Markdown; Telegram's HTML mode shows it properly (bold, bullets, code). */
export function toTelegramHtml(md: string): string {
  return md
    .split("\n")
    .map((line) => escHtml(line).replace(/^#{1,6}\s+(.+)$/, "<b>$1</b>").replace(/^(\s*)[-*]\s+/, "$1• "))
    .join("\n")
    .replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")
    .replace(/__(.+?)__/g, "<b>$1</b>")
    .replace(/`([^`\n]+)`/g, "<code>$1</code>");
}

/** Plain-text fallback: the same text without Markdown markers. */
export function stripMarkdown(md: string): string {
  return md.replace(/\*\*(.+?)\*\*/g, "$1").replace(/__(.+?)__/g, "$1").replace(/`([^`\n]+)`/g, "$1").replace(/^#{1,6}\s+/gm, "").replace(/^(\s*)[-*]\s+/gm, "$1• ");
}

type Card = { shop_name: string; shop_kind: string; title: string; price_gel: number; image_url: string | null; source_url: string | null; label: string | null; note: string };

export class TelegramBot {
  username: string | null = null;
  private token: string;
  private db: Db;
  private audit: AuditLog;
  private gw: Gateway;
  private wakeAgent: AgentWaker;
  private offset = 0;
  private codes = new Map<string, { mandateId: string; expires: number }>();
  private busy = new Set<string>();
  private stopped = false;

  constructor(token: string, db: Db, audit: AuditLog, gw: Gateway, wakeAgent: AgentWaker) {
    this.token = token;
    this.db = db;
    this.audit = audit;
    this.gw = gw;
    this.wakeAgent = wakeAgent;
  }

  /** Error text without the bot token in it. */
  private scrub(e: unknown) {
    return String((e as Error)?.message ?? e).split(this.token).join("<token>");
  }

  private async call<T = any>(method: string, body: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<T> {
    const res = await fetch(`https://api.telegram.org/bot${this.token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const json = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: T; description?: string };
    if (!json.ok) throw new Error(`Telegram ${method}: ${json.description ?? `HTTP ${res.status}`}`);
    return json.result as T;
  }

  private send(chatId: string | number, text: string, extra: Record<string, unknown> = {}) {
    return this.call("sendMessage", { chat_id: chatId, text: text.slice(0, 4000), disable_web_page_preview: true, ...extra }).catch((e) =>
      console.warn(`[telegram] send failed: ${this.scrub(e)}`),
    );
  }

  /** Agent text: Markdown shown as Telegram HTML; if Telegram rejects the markup, plain text instead. */
  private async sendRich(chatId: string | number, md: string) {
    try {
      await this.call("sendMessage", { chat_id: chatId, text: toTelegramHtml(md.slice(0, 3800)), parse_mode: "HTML", disable_web_page_preview: true });
    } catch {
      await this.send(chatId, stripMarkdown(md));
    }
  }

  /** The option cards the agent showed: photo + price + shop + a link to the real shop's own page. */
  private async sendCards(chatId: string, cards: Card[]) {
    for (const c of cards.slice(0, 4)) {
      const where = c.shop_kind === "real" ? `${escHtml(c.shop_name)} · რეალური მაღაზია, შეკვეთა სიმულაციაა` : `${escHtml(c.shop_name)} · ფიქტიური დემო მაღაზია`;
      const caption =
        `${c.label ? `<b>${escHtml(c.label)}</b> · ` : ""}${escHtml(c.title)}\n<b>${escHtml(String(c.price_gel))} ₾</b> · ${where}` +
        (c.note ? `\n${escHtml(c.note)}` : "") +
        (c.source_url ? `\n<a href="${escHtml(c.source_url).replace(/"/g, "&quot;")}">გახსნა მაღაზიის საიტზე ↗</a>` : "");
      try {
        // Telegram fetches the photo itself, so only public https photos (real shops' CDNs) can be sent.
        if (!c.image_url?.startsWith("https://")) throw new Error("no public photo");
        await this.call("sendPhoto", { chat_id: chatId, photo: c.image_url, caption: caption.slice(0, 1024), parse_mode: "HTML" });
      } catch {
        await this.call("sendMessage", { chat_id: chatId, text: caption, parse_mode: "HTML", disable_web_page_preview: true }).catch((e) =>
          console.warn(`[telegram] card failed: ${this.scrub(e)}`),
        );
      }
    }
  }

  /** "💳 გადახდილია 364.00 ₾ → iSpace", built from the payment itself rather than the audit wording. */
  private paymentText(kind: string, d: Record<string, any>, fallback: string): string {
    try {
      const p = this.gw.getPayment(String(d.payment_id));
      const shop = this.gw.getCart(p.cart_id).cart.merchant_name;
      const via = d.provider === "flitt" ? "Flitt, სატესტო გარემო" : d.provider === "tbc-mock" ? "TBC mock" : "ბანკი";
      if (kind === "payment.succeeded") {
        // Flitt's own record, when the payment went through Flitt (masked card only; no token).
        const r = d.receipt && typeof d.receipt === "object" ? d.receipt : null;
        const proof = r
          ? [
              r.provider_payment_id ? `Flitt ID: ${String(r.provider_payment_id).slice(0, 40)}` : "",
              r.masked_card ? `ბარათი ${String(r.masked_card).slice(0, 24)}${r.environment === "test" ? " (სატესტო)" : ""}` : "",
              d.checks?.amount_matches && d.checks?.cart_hash_matches ? "✓ თანხა და კალათის ჰეში ემთხვევა Flitt-ის ჩანაწერს" : "",
            ].filter(Boolean)
          : [];
        return [`💳 გადახდილია ${formatGel(p.amount_tetri)} → ${shop}`, `ბანკთან გადამოწმებული (${via})`, ...proof].join("\n");
      }
      if (kind === "payment.declined") return `⛔ ბანკმა გადახდა უარყო: ${formatGel(p.amount_tetri)} → ${shop}${p.result_code ? ` (კოდი ${p.result_code})` : ""}. თანხა არ ჩამოჭრილა.`;
      if (kind === "payment.refunded") return `↩️ ${fallback} — ${shop}`;
    } catch {
      /* fall back to the audit summary */
    }
    return `💳 ${fallback}`;
  }

  // ------------------------------------------------------------------ linking
  /** The deep link as an SVG QR code, so a phone camera can open the bot already linked. */
  static async qrSvg(link: string): Promise<string> {
    return QRCode.toString(link, { type: "svg", margin: 1, errorCorrectionLevel: "M", color: { dark: "#0B1D2E", light: "#FFFFFF" } });
  }

  /** One-time code for "/start <code>" (10 minutes). */
  linkCode(mandateId: string) {
    this.gw.getMandate(mandateId);
    const now = Date.now();
    for (const [c, v] of this.codes) if (v.expires < now) this.codes.delete(c);
    const code = randomBytes(5).toString("hex");
    this.codes.set(code, { mandateId, expires: now + 10 * 60_000 });
    return { code, bot_username: this.username, deep_link: this.username ? `https://t.me/${this.username}?start=${code}` : null, expires_in_s: 600 };
  }

  unlink(mandateId: string) {
    const m = this.gw.getMandate(mandateId);
    if (!m.telegram_chat_id) return { ok: true };
    this.db.prepare("UPDATE mandates SET telegram_chat_id = NULL WHERE id = ?").run(mandateId);
    this.audit.append(mandateId, "user", "channel.unlinked", "Telegram გაითიშა", { channel: "telegram" });
    return { ok: true };
  }

  /** The newest active mandate linked to this chat. */
  private mandateFor(chatId: number | string) {
    const r = this.db
      .prepare("SELECT id FROM mandates WHERE telegram_chat_id = ? AND status = 'active' ORDER BY created_at DESC LIMIT 1")
      .get(String(chatId)) as { id: string } | undefined;
    return r?.id ?? null;
  }

  // ------------------------------------------------------------------ incoming
  private async onMessage(msg: NonNullable<Update["message"]>) {
    const chatId = msg.chat.id;
    const text = (msg.text ?? "").trim();
    if (msg.chat.type !== "private") return; // personal channel only
    const start = text.match(/^\/start(?:\s+([a-f0-9]{10}))?$/i);
    if (start) {
      const entry = start[1] ? this.codes.get(start[1].toLowerCase()) : undefined;
      if (!entry || entry.expires < Date.now()) {
        return this.send(chatId, "გამარჯობა! მიბმისთვის Praice-ის აპში დააჭირე „📱 Telegram-ის მიბმა“ და გამოიყენე იქ მოცემული ბმული ან კოდი.");
      }
      this.codes.delete(start[1].toLowerCase());
      this.db.prepare("UPDATE mandates SET telegram_chat_id = ? WHERE id = ?").run(String(chatId), entry.mandateId);
      this.audit.append(entry.mandateId, "user", "channel.linked", "Telegram მიება: დადასტურების მოთხოვნები და აგენტის პასუხები აქაც მოვა", { channel: "telegram", chat: `…${String(chatId).slice(-3)}` });
      const { intent } = this.gw.getMandate(entry.mandateId);
      return this.send(chatId, `✅ მიბმულია მანდატზე ${entry.mandateId}\nბიუჯეტი ${formatGel(intent.budget_tetri)}, თავად იყიდის ≤ ${formatGel(intent.auto_approve_limit_tetri)}.\n\nმომწერე, რა გინდა იყიდო — აგენტი მოძებნის და მანდატის ფარგლებში იყიდის.\n/stop — გათიშვა`);
    }
    const mandateId = this.mandateFor(chatId);
    if (!mandateId) return this.send(chatId, "ეს ჩატი არცერთ აქტიურ მანდატზე არ არის მიბმული. აპში დააჭირე „📱 Telegram-ის მიბმა“.");
    if (/^\/stop$/i.test(text)) {
      this.unlink(mandateId);
      return this.send(chatId, "Telegram გაითიშა. აპიდან ხელახლა მიაბამ.");
    }
    if (!text || text.startsWith("/")) return this.send(chatId, "მომწერე ჩვეულებრივი ტექსტით, რა გინდა იყიდო.");
    if (this.busy.has(mandateId)) return this.send(chatId, "⏳ აგენტი ჯერ წინა შეტყობინებაზე მუშაობს…");
    this.busy.add(mandateId);
    const typing = setInterval(() => void this.call("sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {}), 4500);
    void this.call("sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});
    try {
      const reply = await this.wakeAgent(mandateId, `tg-${mandateId}`, `[Telegram] ${text.slice(0, 2000)}`);
      await this.sendRich(chatId, reply || "(აგენტმა პასუხი არ დააბრუნა)");
    } catch (e) {
      await this.send(chatId, `აგენტი ვერ გაეშვა: ${this.scrub(e).slice(0, 200)}`);
    } finally {
      clearInterval(typing);
      this.busy.delete(mandateId);
    }
  }

  private async onCallback(q: NonNullable<Update["callback_query"]>) {
    const [action, approvalId] = (q.data ?? "").split(":");
    const chatId = q.message?.chat.id;
    let answer = "";
    try {
      const a = this.gw.getApproval(approvalId);
      // Only the chat linked to this approval's mandate may decide it.
      if (!chatId || this.gw.getMandate(a.mandate_id).telegram_chat_id !== String(chatId)) throw new Error("ეს ჩატი ამ მანდატზე არ არის მიბმული");
      if (a.status !== "pending") answer = "უკვე გადაწყვეტილია";
      else if (action === "rej") {
        await this.gw.decideApproval(approvalId, "rejected", { via: "telegram" });
        answer = "❌ უარყოფილია";
      } else if (action === "ok") {
        await this.gw.decideApproval(approvalId, "approved", { via: "telegram" });
        answer = "✅ დადასტურდა — გადახდა მიმდინარეობს";
      }
      if (answer && q.message) {
        await this.call("editMessageReplyMarkup", { chat_id: chatId, message_id: q.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
        await this.send(chatId, answer);
      }
    } catch (e) {
      answer = this.scrub(e).slice(0, 180);
    }
    await this.call("answerCallbackQuery", { callback_query_id: q.id, text: answer.slice(0, 190) }).catch(() => {});
  }

  // ------------------------------------------------------------------ outgoing
  private onAudit(e: AuditEvent) {
    if (!e.mandate_id || !NOTIFY.has(e.kind)) return;
    let chat: string | null;
    try {
      chat = this.gw.getMandate(e.mandate_id).telegram_chat_id;
    } catch {
      return;
    }
    if (!chat) return;
    const d = (e.data ?? {}) as Record<string, any>;
    if (e.kind === "approval.requested") return void this.sendApproval(chat, String(d.approval_id));
    if (e.kind === "agent.reply") return;
    // Cards only for runs that came from Telegram (session "tg-…"); web chats show them in the app.
    if (e.kind === "agent.options_shown") {
      if (String(d.run_id ?? "").startsWith("run_tg-") && Array.isArray(d.cards)) void this.sendCards(chat, d.cards as Card[]);
      return;
    }
    if (e.kind.startsWith("payment.")) return void this.send(chat, this.paymentText(e.kind, d, e.summary));
    void this.send(chat, `ℹ️ ${e.summary}`);
  }

  private async sendApproval(chat: string, approvalId: string) {
    try {
      const a = this.gw.listApprovals("pending").find((x: any) => x.id === approvalId);
      if (!a) return;
      const c = a.cart;
      const lines = c.lines.map((l: any) => `• ${l.quantity}× ${l.title} — ${formatGel(l.line_total_tetri)}`).join("\n");
      const text =
        `✋ საჭიროა შენი დადასტურება\n\n${c.merchant_name}\n${lines}\nმიწოდება: ${formatGel(c.shipping_tetri)}\nსულ: ${formatGel(c.total_tetri)}\n\n` +
        `რატომ: ${a.reasons.map((r: any) => r.message).join("; ")}\n🤖 აგენტი: ${a.justification ?? "—"}` +
        (a.needs_passkey ? `\n\n🔑 მანდატი passkey-ით არის ხელმოწერილი: დადასტურება მხოლოდ აპში (${config.gatewayUrl}). აქედან შეგიძლია უარყო.` : "");
      const buttons = a.needs_passkey
        ? [[{ text: "❌ უარყოფა", callback_data: `rej:${approvalId}` }]]
        : [[{ text: "❌ უარყოფა", callback_data: `rej:${approvalId}` }, { text: "✅ დადასტურება", callback_data: `ok:${approvalId}` }]];
      await this.send(chat, text, { reply_markup: { inline_keyboard: buttons } });
    } catch (e) {
      console.warn(`[telegram] approval message failed: ${this.scrub(e)}`);
    }
  }

  // ------------------------------------------------------------------ loop
  async start() {
    const me = await this.call<{ username: string }>("getMe");
    this.username = me.username;
    this.audit.events.on("event", (e: AuditEvent) => this.onAudit(e));
    console.log(`[telegram] bot @${this.username} is polling (token not shown)`);
    void this.loop();
  }

  stop() {
    this.stopped = true;
  }

  private async loop() {
    while (!this.stopped) {
      try {
        const updates = await this.call<Update[]>("getUpdates", { offset: this.offset, timeout: 25, allowed_updates: ["message", "callback_query"] }, 35_000);
        for (const u of updates) {
          this.offset = u.update_id + 1;
          if (u.message) void this.onMessage(u.message).catch((e) => console.warn(`[telegram] message failed: ${this.scrub(e)}`));
          if (u.callback_query) void this.onCallback(u.callback_query);
        }
      } catch (e) {
        console.warn(`[telegram] polling error: ${this.scrub(e)}`);
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  }
}
