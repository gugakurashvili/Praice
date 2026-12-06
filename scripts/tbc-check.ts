// TBC connection check: tells you whether the TBC settings in .env work, without moving money
// and without printing any secret.
//   npm run tbc:check            -> auth check (token + a status lookup)
//   npm run tbc:check -- --link  -> also creates a zero-amount "save card" payment and prints the bank page URL
import { config } from "../packages/shared/src/config.ts";
import { TbcError, TbcProvider } from "../services/gateway/src/payments/tbc.ts";

const mask = (v: string) => (!v ? "(empty)" : v.length <= 6 ? `${"•".repeat(v.length)} (${v.length} chars)` : `${v.slice(0, 2)}…${v.slice(-2)} (${v.length} chars)`);
const host = (() => {
  try {
    return new URL(config.tbcBaseUrl).host;
  } catch {
    return `(invalid URL)`;
  }
})();

console.log("TBC connection check");
console.log(`  mode      ${config.tbcMode}`);
console.log(`  host      ${host}`);
console.log(`  apikey    ${mask(config.tbcApiKey)}`);
console.log(`  client_id ${mask(config.tbcClientId)}`);
console.log(`  secret    ${mask(config.tbcClientSecret)}`);
console.log(`  callback  ${config.tbcCallbackUrl ?? "(none: payments are confirmed by polling)"}`);
console.log("");

const provider = new TbcProvider(config.tbcCallbackUrl);
const fail = (msg: string): never => {
  console.log(`❌ ${msg}`);
  process.exit(1);
};

// Step A: getting a token proves apikey + client credentials; the lookup of a made-up payment
// then proves the token is accepted (a 404 is the expected, good answer).
try {
  await provider.getStatus("tbc-check-nonexistent");
  console.log("✅ authenticated (unexpectedly, the test payment id exists)");
} catch (e) {
  if (e instanceof TbcError) {
    const tokenStep = /access-token failed/.test(e.message);
    if (tokenStep && e.status === 401) fail("apikey rejected. Use the developer app key: myapps.tbcbank.ge → Apps → your app → API Keys.");
    if (tokenStep && e.status === 400)
      fail("client_id / client_secret rejected. Take them from the merchant dashboard: ecom.tbcpayments.ge → Website Management → Details.");
    if (tokenStep) fail(`token request failed with HTTP ${e.status}.`);
    if (e.status === 404) console.log("✅ authenticated: token issued and accepted by the payments API");
    else if (e.status === 401) fail("token issued but the payments API refused it (HTTP 401). Check that the apikey's app has TBC Checkout enabled.");
    else fail(`payments API answered HTTP ${e.status}.`);
  } else {
    fail(`cannot reach TBC_BASE_URL (${host}): ${(e as Error).message}`);
  }
}

// Step B (optional): a zero-amount save-card payment. No money moves; it returns the bank's hosted page.
if (process.argv.includes("--link")) {
  try {
    const { linkRef, approvalUrl } = await provider.startLink("tbc-check", `${config.gatewayUrl}/api/tbc/return?mandate_id=tbc-check`);
    console.log(`✅ save-card payment created (0 GEL): ${linkRef}`);
    console.log(`   open the bank page to try it: ${approvalUrl}`);
    const link = await provider.checkLink(linkRef);
    console.log(`   card linked yet: ${link.ok ? `yes (${link.display ?? "card"})` : "no (expected until you finish on the bank page)"}`);
  } catch (e) {
    fail(`creating the save-card payment failed: ${(e as Error).message.slice(0, 200)}`);
  }
}

console.log("\nAll TBC checks passed.");
