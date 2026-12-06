// Agent service HTTP API, called by the web UI. Separate process from the Gateway on purpose:
// a compromised or confused agent still cannot reach shops, banks or keys.
import express from "express";
import { timingSafeEqual } from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import { config } from "../../../packages/shared/src/config.ts";
import { resetSession, runAgent } from "./agent.ts";

const app = express();
app.use(express.json({ limit: "1mb" }));
app.use((req, res, next) => {
  // The UI is served by the Gateway on another port.
  res.setHeader("access-control-allow-origin", config.gatewayUrl);
  res.setHeader("access-control-allow-headers", "content-type");
  res.setHeader("access-control-allow-methods", "POST, OPTIONS");
  if (req.method === "OPTIONS") return void res.status(204).end();
  next();
});

app.post("/chat", async (req, res) => {
  const { session_id, mandate_id, message } = req.body as { session_id?: string; mandate_id?: string; message?: string };
  if (!session_id || !mandate_id || !message?.trim()) {
    return void res.status(400).json({ error: "session_id, mandate_id and message are required" });
  }
  try {
    res.json(await runAgent(session_id, mandate_id, message.trim()));
  } catch (e) {
    let msg = "აგენტი დროებით მიუწვდომელია.";
    if (e instanceof Anthropic.AuthenticationError) msg = "Claude API-ის გასაღები არ არის კონფიგურირებული (ANTHROPIC_API_KEY).";
    else if (e instanceof Anthropic.RateLimitError) msg = "Claude API-ის ლიმიტი ამოიწურა, სცადეთ ცოტა ხანში.";
    else if (e instanceof Anthropic.APIError) msg = `Claude API შეცდომა (${e.status}).`;
    else if ((e as Error).message?.includes("authentication method")) msg = "Claude API-ის გასაღები არ არის კონფიგურირებული (ANTHROPIC_API_KEY).";
    console.error("[agent] run failed:", (e as Error).message);
    res.status(502).json({ error: msg });
  }
});

// Server-to-server runs (Telegram): the bot wakes the agent with a message.
// Needs the shared agent token, so a web page cannot start runs here.
const tokenOk = (header: string | undefined) => {
  const given = Buffer.from(header?.replace(/^Bearer\s+/i, "") ?? "");
  const want = Buffer.from(config.agentToken);
  return given.length === want.length && timingSafeEqual(given, want);
};
app.post("/runs", async (req, res) => {
  if (!tokenOk(req.header("authorization"))) return void res.status(401).json({ error: "agent token required" });
  const { session_id, mandate_id, message } = req.body as { session_id?: string; mandate_id?: string; message?: string };
  if (!session_id || !mandate_id || !message?.trim()) return void res.status(400).json({ error: "session_id, mandate_id and message are required" });
  try {
    res.json(await runAgent(session_id, mandate_id, message.trim()));
  } catch (e) {
    console.error("[agent] background run failed:", (e as Error).message);
    res.status(502).json({ error: (e as Error).message.slice(0, 200) });
  }
});

app.post("/reset", (req, res) => {
  resetSession(String(req.body?.session_id ?? ""));
  res.json({ ok: true });
});

app.listen(config.agentPort, () => {
  console.log(`[agent] shopping agent on ${config.agentUrl} (model ${config.agentModel})`);
});
