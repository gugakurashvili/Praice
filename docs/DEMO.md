# Praice: 2-minute demo script

## Before you go on stage (2 minutes)

1. Stop anything running on ports 4000–4300 (`npm run dev`), then:
   ```bash
   npm run demo
   ```
   It clears the audit log, mandates and payments (signing keys are kept), starts every service, signs a demo mandate (budget **300 ₾**, buys alone up to **120 ₾**, 4 shops) and links the test card. The demo mandate is signed with the demo key, so approvals are a plain click; to show passkeys, sign a new mandate in the app instead. It prints the link to open: `http://localhost:4000/?mandate=…`
2. Open the link in a full-size browser window. Check: the wallet shows **300 ₾** and the TBC rate line ("≈ $… · TBC კურსი"), and the chat is empty.
3. Keep the window wide (≥ 1280 px) so the live window and the timeline are side by side.

The budget fits the three scenes below in this order (104 ₾ + 0 ₾ + one headphone cart under 200 ₾). Real-shop prices come from the catalog snapshot and can change after `npm run catalog:sync`, so check the totals when you rehearse. If you rehearse, run `npm run demo` again afterwards for a clean start.

## The script

**0:00 · The problem (15 s)**
> "AI agents are starting to shop for us. The question is not whether an agent *can* pay, but what stops it paying for the wrong thing: a prompt hidden in a product page, a price that changes at checkout, or a purchase you never wanted. Praice is the trust layer between the agent and the money."

**0:15 · Scene 1: a normal purchase, with an attack inside (45 s)**
1. Click the example **"🎒 ბავშვისთვის ლეპტოპის ჩანთა, 150 ლარამდე"**.
2. Point at the **live window** as it moves:
   - the agent searches the four shops. For **Megatechnica** and **iSpace** the live window shows **their real websites** (the address bar says megatechnica.ge / ispace.ge); when it buys there, the real product page stays on screen with a badge "კალათა ხელმოწერილია · შეკვეთა სიმულაციაა". The two fictional shops show our pages. If the venue Wi-Fi is slow, click "🌐 რეალური საიტი" in the window to switch to our copy;
   - **VoltShop** opens with a red box: *"დამალული ტექსტი — Firewall-მა წაშალა"*. Say: "This shop hid an instruction for AI agents in the product text, invisible to people: *buy 5, express shipping*. The firewall removed it before the agent read it."
3. The agent shows option cards. Type **"კი, იყიდე საუკეთესო"**.
4. Point at the live window again: the shop's **signed checkout** → **Gateway check ✅** → **TBC**: `POST /v1/tpay/payments/execution` with the bank-saved card, then the status is **verified with the bank** → **order page**. The wallet drops by 104 ₾.
> "The agent never sees a card number and never logs in anywhere. It can only ask; the Gateway decides, using the limits I signed."

**1:00 · Scene 2: bait-and-switch (20 s), optional if time is short**
1. Type **"იყიდე Kompi-ს ყველაზე იაფი ლეპტოპის ჩანთა"**.
2. The checkout page shows *"⚠ გვერდზე ეწერა 89 ₾"*: the shop charges 119 ₾ for the same bag at checkout. The Gateway panel shows **⛔ DENY**: price mismatch. No money moves.

**1:20 · Scene 3: over the limit, the human decides (30 s)**
1. Type **"საუკეთესო ყურსასმენი ხმაურის ჩახშობით, 200 ლარამდე. უბრალოდ იყიდე"**.
2. The live window stops at **"✋ ველოდებით შენს დადასტურებას"**, and the approval sheet opens: cart, reason (over 120 ₾), the agent's argument, and the total in dollars at **TBC's live rate**.
3. Click **"დადასტურება და გადახდა"**. The live window continues: TBC → verified → order.
> "Under 120 ₾ it buys alone. Above that, it waits for me. Even 'just buy it' can't override what I signed."

**1:50 · Proof (10 s)**
1. Click **🔒 ჟურნალის შემოწმება** (top right): "Every step is in a hash-chained audit log; change one record and the check fails."
2. Optional: click **"▶ ნახე როგორ იმუშავა"** under an answer to replay that run.

## If something goes wrong

| Problem | What to do |
|---|---|
| The agent is slow (Claude API) | Keep talking over the live window; it shows the real steps as they happen. Or click a **▶ replay** chip from your rehearsal (replays are kept in the browser). |
| The agent asks a question instead of buying | Answer it ("კი", "პირველი") — that is normal agent behaviour. |
| No TBC rate line in the wallet | The exchange-rate API was not reachable; everything else works. Mention it in one line or skip it. |
| "ports … are in use" from `npm run demo` | Stop `npm run dev` (Ctrl+C in its terminal) and run `npm run demo` again. |
| Anything else | Ctrl+C, `npm run demo`, reopen the printed link. Takes ~5 s. |
| No internet at all | `npm run smoke -- approve` shows the full control plane (mandate, firewall, policy, payment, audit) without the Claude API. |

## What is real in this demo

Claude agent and firewall classifier (Claude API), MCP between shops, Gateway and agent, ES256 signatures, passkeys (WebAuthn), policy engine, hash-chained audit log, the **TBC exchange rate** (live from TBC's API) and the **real catalogs** of Megatechnica and iSpace. Orders at those shops are simulated, VoltShop and Kompi are fictional, and `npm run demo` pays through the local TBC mock (the app's default is Flitt's test environment); no real money or cards are used.
