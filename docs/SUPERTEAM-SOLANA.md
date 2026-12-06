# Praice × Superteam Georgia: Solana track checklist

Praice is a trust layer for AI shopping agents. On the Solana rail, the user's own wallet signs an **on-chain spending limit**: an SPL token delegate for exactly the mandate's budget. The AI agent then shops inside that limit. Each purchase is a token transfer that the Gateway signs as delegate, with the signed cart's hash as the memo, and it is verified on chain before the order is created.

## Track requirements → where they are met

| Requirement | How Praice meets it | Where |
|---|---|---|
| Solana is a working part of the product | One of the two payment rails. The agent's normal `submit_purchase` flow pays on Solana when the mandate's payment method is Solana | `services/gateway/src/payments/solana.ts`, `core.ts` (`doPay`) |
| Used by the AI agent in its normal flow | The agent proposes a signed cart and the policy allows it. The Gateway then sends `transferChecked` and returns the Explorer link to the agent | agent tool result `explorer_url`, Activity, live window |
| At least one real, checkable devnet operation | Spending limit (`approveChecked`), payments (`transferChecked` + memo), refunds, revoke, and a refused over-limit transfer | Explorer links in the audit log; `npm run solana:check` prints them all |
| Test funds only | Devnet only (genesis hash checked at start). Praice's own test token tUSDC, no value | `solanaChain.ts` `assertDevnet` |
| Demo video with an error scenario | On-chain limit refusing a transfer: lab "bypass the budget rule once", then the agent buys above the budget → `InsufficientFunds` on chain | README "Solana rail" → Error scenario |
| Transaction signature / Explorer link | Every Solana event in the hash-chained log carries `explorer_url`; the payment's "network record" re-reads the transaction | Activity rows (Explorer ↗), payments list, wallet card |

## Explorer links for the submission

From `npm run solana:check` (2026-12-06). A local test keypair plays the user's wallet; all on devnet:

- Test token tUSDC (mint): https://explorer.solana.com/address/2HVuwXBhGGaSKb2QpiVLB77fCNipDBoFWCSYHbH5qddz?cluster=devnet
- Praice Gateway (delegate, fee payer): https://explorer.solana.com/address/92z8e7hXHma3e6fauKe4sCwG1RpQXXL59RVWe5Efd3xK?cluster=devnet
- Spending limit (approveChecked, 7.63 tUSDC = 20 ₾): https://explorer.solana.com/tx/ajrG9oJo57tKMBFQDRpJmrUokn4WHgdGz5DjjRzY9AcnuBNWGJ7RUJQvy6ti8QQK2qWszifED8wrJBVhns3DVW2?cluster=devnet
- Payment (transferChecked 1.90 tUSDC = 5 ₾, memo): https://explorer.solana.com/tx/27HPPxGtzq3QG1BmqarEzTrnZPx8Rj7R1MmQkwjFxDTSuKQb13KxWqaJYoBnuWcs5aTUArpBZzrTZPZwYzgyHXCm?cluster=devnet
- Refund (treasury → user): https://explorer.solana.com/tx/5s4TBdoA76eUXrz4mt6P1chkXHuCUUT2wc4aJCnpS37VCGhfuEdTvYFraLbU8N5Hucfz1GC4AP9ssUDrr9YjHDFs?cluster=devnet
- **Refused** over-limit transfer (6.72 tUSDC with 5.72 allowed → InsufficientFunds): https://explorer.solana.com/tx/4tMkZayoaKg8r7CgMUsFZZY5gg3rdfVFyZkW2Mb45tR8oFSF6eJUKxj8cyQgcobhFaNagvYojBfVpPxNTkJS4KvU?cluster=devnet
- Revoke: https://explorer.solana.com/tx/xpckZ4TnnJoLABxPSkaXq29fQcDrXCgJsttFA5tet77dFZ5UMcCeZT13XPHeBKntGRVvduqxkcHJX48h2Pb5N2a?cluster=devnet

From the browser demo with Phantom (2026-12-06; the user's own wallet, the AI agent in its normal flow):

- Spending limit signed in Phantom (19.08 tUSDC = 50 ₾): https://explorer.solana.com/tx/4vmf5btMwk1fDrnCiJUF7AcECYZW1NC9TfPWGXRJ3KbF6TXNZu5FpWTUj4RjZ19Wo6hZozEgE1xQhHVsR983v4pj?cluster=devnet
- Agent purchase (coffee, 8.95 ₾ = 3.41 tUSDC, memo = cart hash): https://explorer.solana.com/tx/2YZ6RxKJ15eTPuXh7DczTjRWEvQStrbMBw6dVFfr1Avak9uxXqNmxuWtX1wUbrziZqjEskDDSYJvKvmLmx6Hs5fm?cluster=devnet
- **Refused** agent purchase (error scenario: lab bypass of the budget rule, VoltShop headphones 184 ₾ = 70.23 tUSDC against a 19.08 tUSDC limit; the token program refused with `insufficient funds`, Custom 1, nothing moved): https://explorer.solana.com/tx/45fP54g35TnbiqEfgWXnaRfqShCaqe3wpAWpKNhpWMYJq75dM3vvBqNjQNQCGCuxbZg1NScSQyXqo1YtuwiG8JsZ?cluster=devnet
- Revoke signed in Phantom: https://explorer.solana.com/tx/3vQNjjeuNjk34j9fPCV2RWckpTqVQiUP5ZQTN3KjuLMZoTETCQc4van4EeSB77D7zvp7SKYa19RvLJ9jrP1wwNhz?cluster=devnet

## Demo script (Solana part, about 60 s)

1. New mandate: budget 50 ₾, auto-approve 30 ₾, payment method **◎ Solana devnet · Phantom**. Sign it.
2. Step 3: **Phantom-ით ხელმოწერა**. Phantom shows one transaction: create the token account, top it up with test tUSDC, approve Praice Gateway as delegate. Sign it. The wallet card shows the on-chain allowance read from the chain.
3. Ask the agent for something cheap (e.g. coffee). The live window shows `transferChecked` → `getTransaction`, with the memo = cart hash ✓, amount ✓, signer = delegate ✓, and an Explorer link.
4. Error scenario: wallet card → details → 🧪 **bypass the budget rule once**. Ask the agent for something above the remaining budget. The Gateway lets it through (lab), and **the chain refuses** (`InsufficientFunds`). Open the failed transaction on the Explorer.
5. Revoke the limit on chain from the wallet card (signed in Phantom). The Gateway is no longer delegate.

## Design notes for reviewers

- **Two independent locks:** the Gateway's deterministic policy, and the token program's delegated amount. Neither trusts the other.
- **The agent never touches keys:** it has no wallet and no Gateway key. The Gateway's devnet key lives in `data/keys` and is never logged or sent to a browser.
- **Nothing is trusted from the browser:** the signed transaction must match the prepared message byte for byte, with the Gateway's own signature unchanged. Activation is decided from the token account's state on chain.
- **Exact amounts:** GEL → tUSDC at a rate locked into the mandate when the wallet is linked (TBC's USD sell rate or a configured fallback). Integer maths, rounded down, so the charges can never add up to more than the allowance.
- **Not built (on purpose):** mainnet, real USDC, x402. A refund does not restore the allowance; the user re-links to raise it.
