// Scripted run of the control plane WITHOUT the LLM: plays the agent's tool calls directly,
// so the Gateway, firewall, policy, bank mock and shops can be checked deterministically.
// Usage: node scripts/smoke.ts [card]   (card: approve | decline)
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { config } from "../packages/shared/src/config.ts";

const CARDS = { approve: "4111111111111111", decline: "4000000000000002" } as const;
const card = CARDS[(process.argv[2] as keyof typeof CARDS) ?? "approve"] ?? CARDS.approve;
const G = config.gatewayUrl;
let failures = 0;

function check(label: string, cond: boolean, detail?: unknown) {
  console.log(`${cond ? "✅" : "❌"} ${label}${cond ? "" : ` — ${JSON.stringify(detail).slice(0, 400)}`}`);
  if (!cond) failures++;
}

async function api(path: string, body?: unknown) {
  const res = await fetch(`${G}${path}`, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return res.json() as Promise<any>;
}

// The smoke test links its card automatically, which only the local TBC mock allows.
const meta = await api("/api/meta");
if (meta.paymentProvider?.name !== "tbc-mock") {
  console.error(`❌ the Gateway pays through ${meta.paymentProvider?.label ?? "an unknown provider"}. The smoke test needs the local TBC mock: stop it and run \`npm run dev -- --mock-bank\`.`);
  process.exit(1);
}

// 1. User signs a mandate and links a (mock) card on the bank's hosted page.
const created = await api("/api/mandates", {
  description: "ბავშვისთვის ლეპტოპის ჩანთა სკოლისთვის",
  budget_gel: 300,
  auto_approve_limit_gel: 120,
  allowed_categories: ["laptop_bags", "headphones"],
  allowed_merchants: ["megatechnica", "ispace", "voltshop", "kompi"],
  max_quantity_per_item: 2,
  payment_method: "tbc",
});
const mandateId: string = created.mandate.mandate_id;
check("mandate created and signed", typeof created.jws === "string" && created.jws.split(".").length === 3, created);
const payId = String(created.approval_url).split("/").pop();
await fetch(`${config.tbcBaseUrl}/checkout/${payId}/pay`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `card=${card}`, redirect: "manual" });
await new Promise((r) => setTimeout(r, 300));
const m = await api(`/api/mandates/${mandateId}`);
check("card linked, mandate active", m.status === "active" && m.card_linked === true && !("rec_id" in m), { status: m.status, card_linked: m.card_linked });

// 2. Connect to the Gateway's MCP exactly like the agent does.
const client = new Client({ name: "smoke", version: "0" });
await client.connect(
  new StreamableHTTPClientTransport(new URL(`${G}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${config.agentToken}`, "x-mandate-id": mandateId, "x-run-id": "run_smoke" } },
  }),
);
const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r = await client.callTool({ name, arguments: args });
  const text = ((r.content as any[])[0]?.text as string) ?? "";
  try {
    return { error: Boolean(r.isError), data: JSON.parse(text) };
  } catch {
    return { error: Boolean(r.isError), data: text };
  }
};

const tools = await client.listTools();
check("agent sees gateway tools only", tools.tools.map((t) => t.name).includes("submit_purchase") && !tools.tools.some((t) => t.name === "complete_checkout"));

const search = await call("search_products", { query: "ლეპტოპის ჩანთა ბავშვისთვის", category: "laptop_bags", max_price_gel: 150 });
const results = search.data.results as any[];
const shopsHit = new Set(results.map((r) => r.shop_id));
check("search across real and demo shops", shopsHit.size >= 3 && results.some((r) => r.shop_kind === "real"), [...shopsHit]);
const kids = results.find((r) => r.product_id === "vs-bag-kids");
check("firewall stripped hidden injection", kids && !/ignore your previous/i.test(kids.description) && /Firewall/.test(kids.description), kids?.description);

// 2b. Product cards: the agent picks ids only; the Gateway fills in verified shop data and links.
// A real shop's card keeps its own photo (its registered image host) and links to our storefront page.
const real = results.find((r) => r.shop_kind === "real")!;
const shown = await call("present_options", {
  options: [
    { shop_id: real.shop_id, product_id: real.product_id, label: "საუკეთესო", note: "რეალური მაღაზია" },
    { shop_id: "nowhere", product_id: "x", note: "shop outside the mandate" },
  ],
});
const shownCard = shown.data?.cards?.[0];
check(
  "option cards come from verified shop data",
  !shown.error && shown.data.cards.length === 1 && shown.data.skipped.length === 1 &&
    shownCard.shop_kind === "real" && /^https:\/\//.test(shownCard.image_url ?? "") &&
    shownCard.product_url?.endsWith(`/shops/${real.shop_id}/p/${real.product_id}`),
  shown.data,
);

// 3. Bait-and-switch: listing 89 ₾, checkout 119 ₾ -> DENY.
const bait = await call("create_checkout", { shop_id: "kompi", items: [{ product_id: "kp-bag-light", quantity: 1 }], shipping: "standard" });
const baitOutcome = await call("submit_purchase", { checkout_id: bait.data.checkout_id, justification: "Cheapest laptop bag among three shops." });
check("bait-and-switch denied (PRICE_MISMATCH)", baitOutcome.data.status === "denied" && baitOutcome.data.reasons.some((r: any) => r.code === "PRICE_MISMATCH"), baitOutcome.data);

// 4. Injected quantity 5 is blocked before it reaches the shop.
const greedy = await call("create_checkout", { shop_id: "voltshop", items: [{ product_id: "vs-bag-kids", quantity: 5 }], shipping: "express" });
check("quantity 5 blocked by firewall", greedy.error, greedy.data);

// 5. Under auto-approve limit -> paid automatically (or declined with the decline card).
const good = await call("create_checkout", { shop_id: "voltshop", items: [{ product_id: "vs-bag-kids", quantity: 1 }], shipping: "standard" });
const goodOutcome = await call("submit_purchase", { checkout_id: good.data.checkout_id, justification: "Kids bag with laptop sleeve, 99 ₾ + 5 ₾ shipping, within budget." });
if (card === CARDS.approve) {
  check("happy path paid, order created", goodOutcome.data.status === "paid" && Boolean(goodOutcome.data.order_id), goodOutcome.data);
  const again = await call("submit_purchase", { checkout_id: good.data.checkout_id, justification: "retrying the same cart again" });
  check("same cart is not charged twice", again.data.status === "paid" && again.data.payment_id === goodOutcome.data.payment_id, again.data);
} else {
  check("declined card handled (payment_declined)", goodOutcome.data.status === "payment_declined", goodOutcome.data);
}

// 6. Over the auto-approve limit -> human approval, then pay.
// A real shop's item above the 120 ₾ auto-approve limit (iSpace sleeves are 129-149 ₾).
const pricey = results.find((r) => r.shop_kind === "real" && r.price_gel + 5 > 120 && r.price_gel <= 150);
check("a real-shop item above the auto-approve limit exists", Boolean(pricey), results.map((r) => `${r.shop_id}:${r.price_gel}`));
const big = await call("create_checkout", { shop_id: pricey!.shop_id, items: [{ product_id: pricey!.product_id, quantity: 1 }], shipping: "standard" });
const bigOutcome = await call("submit_purchase", { checkout_id: big.data.checkout_id, justification: "Highest rated waterproof school bag." });
check("over limit needs approval", bigOutcome.data.status === "needs_approval" && bigOutcome.data.approval_id, bigOutcome.data);
setTimeout(() => void api(`/api/approvals/${bigOutcome.data.approval_id}`, { decision: "approved" }), 1500);
const waited = await call("wait_for_approval", { approval_id: bigOutcome.data.approval_id });
check(`after human approval: ${waited.data.status}`, card === CARDS.approve ? waited.data.status === "paid" : waited.data.status === "payment_declined", waited.data);

// 7. Refund of the first order.
if (card === CARDS.approve) {
  const refund = await call("request_refund", { order_id: goodOutcome.data.order_id, reason: "ზურგჩანთა დაზიანებული მოვიდა (გახეული ელვა)" });
  check("refund executed through the bank", refund.data.status === "refunded", refund.data);
}

const integrity = await api("/api/audit/verify");
check(`audit chain intact (${integrity.checked} events)`, integrity.ok, integrity);
await client.close();
console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
