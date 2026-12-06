// Live end-to-end run WITH the Claude agent (needs the Claude API key in .env).
// Creates a mandate, links a mock test card, sends one Georgian request to the agent,
// and (optionally) plays the human who approves or rejects.
// Usage: node --env-file-if-exists=.env scripts/agent-demo.ts "<message>" [--card approve|decline|expired] [--human approve|reject|none] [--auto-limit 120]
//   [--categories coffee,groceries] [--shops nabiji]   (default: school accessories at the electronics shops)
import { config } from "../packages/shared/src/config.ts";

const args = process.argv.slice(2);
const flag = (name: string, fallback: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? (args[i + 1] ?? fallback) : fallback;
};
const message = args.find((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--")) ?? "ბავშვისთვის ლეპტოპის ჩანთა მინდა სკოლისთვის, 150 ლარამდე";
const CARDS: Record<string, string> = { approve: "4111111111111111", decline: "4000000000000002", expired: "5555555555554444" };
const card = CARDS[flag("card", "approve")] ?? CARDS.approve!;
const human = flag("human", "approve");
const G = config.gatewayUrl;

async function api(path: string, body?: unknown) {
  const res = await fetch(`${G}${path}`, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return res.json() as Promise<any>;
}

const created = await api("/api/mandates", {
  description: "სასკოლო ნივთები და აქსესუარები",
  budget_gel: 300,
  auto_approve_limit_gel: Number(flag("auto-limit", "120")),
  allowed_categories: flag("categories", "laptop_bags,headphones,chargers,mice,keyboards").split(","),
  allowed_merchants: flag("shops", "megatechnica,ispace,voltshop,kompi").split(","),
  max_quantity_per_item: 2,
  payment_method: "tbc",
});
const mandateId = created.mandate.mandate_id as string;
const payId = String(created.approval_url).split("/").pop();
await fetch(`${config.tbcBaseUrl}/checkout/${payId}/pay`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `card=${card}`, redirect: "manual" });
await new Promise((r) => setTimeout(r, 400));
console.log(`mandate ${mandateId}: ${(await api(`/api/mandates/${mandateId}`)).status}, card ${flag("card", "approve")}\n`);

// Play the human: answer any approval request for this mandate after a short pause.
const humanLoop = setInterval(async () => {
  if (human === "none") return;
  const pending = ((await api("/api/approvals?status=pending")) as any[]).filter((a) => a.mandate_id === mandateId);
  for (const a of pending) {
    console.log(`👤 human ${human}s approval ${a.id} (${a.reasons.map((r: any) => r.code).join(", ")})`);
    await api(`/api/approvals/${a.id}`, { decision: human === "reject" ? "rejected" : "approved" });
  }
}, 3000);

console.log(`🧑 ${message}\n`);
const started = Date.now();
const res = await fetch(`${config.agentUrl}/chat`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ session_id: `demo-${Date.now()}`, mandate_id: mandateId, message }),
});
const out = (await res.json()) as any;
clearInterval(humanLoop);
if (!res.ok) {
  console.log("❌ agent error:", out.error);
  process.exit(1);
}
for (const s of out.steps) {
  if (s.type === "tool_call") console.log(`  → ${s.name} ${JSON.stringify(s.input).slice(0, 160)}`);
  if (s.type === "tool_result") console.log(`    ${s.is_error ? "⚠️ " : "← "}${String(s.output).replace(/\s+/g, " ").slice(0, 200)}`);
}
console.log(`\n🤖 ${out.reply}\n\n(${((Date.now() - started) / 1000).toFixed(1)} s)`);
const payments = await api(`/api/payments?mandate_id=${mandateId}`);
console.log("payments:", payments.map((p: any) => `${p.status} ${p.amount_tetri / 100}₾ ${p.order_id ?? ""} ${p.result_code ?? ""}`));
console.log("audit:", await api("/api/audit/verify"));
