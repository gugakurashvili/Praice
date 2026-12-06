// One-command demo reset: `npm run demo`.
// Starts every service from a clean state (empty audit log, no mandates; signing keys are kept),
// signs a demo mandate, links a test card on the mock bank page, and prints the link to open.
// Stop `npm run dev` first: this script runs the services itself and keeps them running (Ctrl+C stops all).
import { spawn } from "node:child_process";
import { rmSync, readdirSync } from "node:fs";
import { connect } from "node:net";
import { resolve } from "node:path";
import { config, DATA_DIR, ROOT_DIR } from "../packages/shared/src/config.ts";

const ports = [config.gatewayPort, config.merchantsPort, config.tbcMockPort, config.agentPort];
const inUse = (port: number) =>
  new Promise<boolean>((done) => {
    const s = connect({ port, host: "127.0.0.1" });
    s.once("connect", () => (s.destroy(), done(true)));
    s.once("error", () => done(false));
  });

const busy: number[] = [];
for (const p of ports) if (await inUse(p)) busy.push(p);
if (busy.length) {
  console.error(`❌ ports ${busy.join(", ")} are in use. Stop \`npm run dev\` (or anything else on them) and run \`npm run demo\` again.`);
  process.exit(1);
}

// 1. Clean state. Keys stay, so shop and gateway signatures keep the same identity.
for (const f of readdirSync(DATA_DIR, { withFileTypes: true })) {
  if (f.isFile() && (/^gateway\.sqlite/.test(f.name) || f.name === "tbc-mock-cards.json")) rmSync(resolve(DATA_DIR, f.name));
}
console.log("🧹 cleared the audit log, mandates, payments and saved test cards (keys kept)");

// 2. Start the services.
// The demo links its card automatically, which only the local TBC mock allows (Flitt's card page is in the browser).
process.env.PAYMENT_CARD_PROVIDER = "tbc-mock";
const dev = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", resolve(ROOT_DIR, "scripts/dev.ts")], { cwd: ROOT_DIR, env: process.env, stdio: "inherit" });
const stop = () => {
  dev.kill();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
dev.on("exit", (code) => process.exit(code ?? 0));

const deadline = Date.now() + 30_000;
for (;;) {
  const up = await Promise.all(ports.map(inUse));
  const meta = up.every(Boolean) ? await fetch(`${config.gatewayUrl}/api/meta`).then((r) => r.ok).catch(() => false) : false;
  if (meta) break;
  if (Date.now() > deadline) {
    console.error("❌ services did not start within 30 s; see the log above");
    stop();
  }
  await new Promise((r) => setTimeout(r, 400));
}

// 3. Sign the demo mandate (what the user does in the onboarding screen).
const api = async (path: string, body?: unknown) => {
  const res = await fetch(`${config.gatewayUrl}${path}`, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const json = (await res.json()) as any;
  if (!res.ok) throw new Error(`${path}: ${json.error ?? res.status}`);
  return json;
};
const created = await api("/api/mandates", {
  description: "AI შოპინგ აგენტის მანდატი (დემო)",
  budget_gel: 300,
  auto_approve_limit_gel: 120,
  allowed_categories: ["laptop_bags", "headphones", "chargers", "mice", "keyboards"],
  allowed_merchants: ["megatechnica", "ispace", "voltshop", "kompi"],
  max_quantity_per_item: 2,
  payment_method: "tbc",
  valid_days: 7,
});
const id: string = created.mandate.mandate_id;
const url = `${config.gatewayUrl}/?mandate=${id}`;

// 4. Link a card. Mock: post the published test Visa to the mock bank page. Real TBC: the user does it on the bank page.
if (config.tbcMode === "mock") {
  const payId = String(created.approval_url).split("/").pop();
  await fetch(`${config.tbcBaseUrl}/checkout/${payId}/pay`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "card=4111111111111111", redirect: "manual" });
  const m = await api(`/api/mandates/${id}`);
  if (m.status !== "active") {
    console.error(`❌ the test card did not link (mandate status: ${m.status})`);
    stop();
  }
  console.log(`\n✅ demo ready: mandate ${id} · 300 ₾ budget · buys alone up to 120 ₾ · test card linked`);
} else {
  console.log(`\n⚠ real TBC mode: link a TEST card on the bank page first: ${created.approval_url}`);
}
console.log(`\n   open → ${url}\n\n   (Ctrl+C stops everything; run \`npm run demo\` again for a clean start)\n`);
