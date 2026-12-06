# Backlog: future improvements

Found while testing. Open items first.

## Open

(none)

## Done

- **Product cards in Telegram** (found 2026-12-05, test step 4; fixed 2026-12-05). When a chat started in
  Telegram, the agent's option cards now arrive as photo messages: real shops' photos with price, shop,
  "simulated order" note and a link to the shop's own product page; fictional shops as text (their photos
  are on localhost). Web-chat runs don't send cards to Telegram. The agent is told when it talks through
  Telegram (`[Telegram]` prefix). Files: `telegram.ts` `sendCards`, `agentMcp.ts` (`run_id`, `cards`,
  `source_url` in the `agent.options_shown` event), `agent.ts` prompt.
- **Markdown in Telegram** (found test step 6; fixed). Agent replies are sent with Telegram HTML
  (`**bold**`, `- ` bullets, headings, `code`), with a plain-text fallback if Telegram rejects the markup.
- **Payment message** (found test step 6; fixed). Telegram now gets "💳 გადახდილია 364.00 ₾ → აისფეისი /
  ბანკთან გადამოწმებული (Flitt, სატესტო გარემო)"; declines name the code and say nothing was charged.
  The empty "(—)" was also removed from the audit summary.
