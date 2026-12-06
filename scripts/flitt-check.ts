// Flitt connection check: runs the whole card rail against Flitt's TEST environment, outside the app.
//   npm run flitt:check
// 1. creates a "save card" page (1 GEL is held and released) and prints its link
// 2. waits while you pay on it with a Flitt TEST card: 4444 5555 1111 6666, any future expiry, any CVV
// 3. charges the saved card 1.50 GEL server to server (/api/recurring), checks the status,
//    then refunds 0.70 and the remaining 0.80 (/api/reverse/order_id), checking after each step.
// Uses FLITT_* from .env (default: Flitt's public test merchant). Never prints the secret key or the full token.
import { config } from "../packages/shared/src/config.ts";
import { FlittProvider } from "../services/gateway/src/payments/flitt.ts";

const provider = new FlittProvider();
const short = (t?: string) => (t ? `…${t.slice(-4)} (${t.length} chars)` : "(none)");
let failures = 0;
const check = (label: string, ok: boolean, detail?: unknown) => {
  console.log(`${ok ? "✅" : "❌"} ${label}${ok || detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}`);
  if (!ok) failures++;
};

console.log("Flitt connection check");
console.log(`  host      ${provider.info.host}`);
console.log(`  merchant  ${config.flittMerchantId}${config.flittMerchantId === "1549901" ? " (public test merchant)" : ""}`);
console.log(`  key       ${config.flittSecretKey ? `${config.flittSecretKey.length} chars` : "(empty)"}\n`);

const { linkRef, approvalUrl } = await provider.startLink("flitt-check", `${config.gatewayUrl}/api/flitt/return?mandate_id=flitt-check`);
console.log(`✅ save-card page created (order ${linkRef})`);
console.log(`\n   open it and pay with the test card 4444 5555 1111 6666 (any future expiry, any CVV):\n   ${approvalUrl}\n`);

const deadline = Date.now() + 10 * 60_000;
let link = await provider.checkLink(linkRef);
while (!link.ok && Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 3000));
  link = await provider.checkLink(linkRef);
}
check(`card saved: ${link.display ?? "?"}, token ${short(link.methodRef)}`, link.ok);
if (!link.ok || !link.methodRef) process.exit(1);

const paymentId = `flitt-check-${Date.now().toString(36)}`;
const charged = await provider.charge({ paymentId, amountTetri: 150, description: "Praice flitt:check test charge", methodRef: link.methodRef, memo: "flitt-check", merchantId: "megatechnica" });
check(`charge 1.50 GEL without the customer (/api/recurring): ${charged.status}`, charged.status === "succeeded", charged);
const verified = await provider.getStatus(paymentId);
check(`status confirmed by /api/status/order_id: ${verified.status}`, verified.status === "succeeded", verified);

const part = await provider.refund(paymentId, 70);
check(`partial refund 0.70 GEL: ${part.status}, refunded ${part.refundedTetri} tetri`, part.refundedTetri === 70, part);
const rest = await provider.refund(paymentId, 80);
check(`refund of the remaining 0.80 GEL: ${rest.status}, refunded ${rest.refundedTetri} tetri`, rest.status === "refunded" && rest.refundedTetri === 150, rest);

console.log(failures ? `\n${failures} check(s) failed.` : "\nAll Flitt checks passed.");
process.exit(failures ? 1 : 0);
