// Firewall scorecard: `npm run firewall:eval` (add `-- --no-llm` to run layer 1 only, at no cost).
// Runs layer 1 (patterns) and layer 2 (the same Claude classifier call the firewall makes) over every item of
// tests/fixtures/injection-set.json and writes data/firewall-scorecard.json, which GET /api/lab/scorecard serves.
// Layer 2 runs on every text long enough for the firewall to send it (also those layer 1 already caught),
// so each layer gets its own numbers; "combined" is what the deployed firewall does.
// Claude verdicts are cached in data/firewall-eval-cache.json by model + prompt + text, so a re-run only pays for
// new or changed texts. Without credentials, or on an API error, layer 2 is reported as not run, never as passed.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { config, DATA_DIR, ROOT_DIR } from "../packages/shared/src/config.ts";
import { sha256Hex } from "../packages/shared/src/crypto.ts";
import { CLASSIFIER_SYSTEM, classifyBatch, LLM_MIN_CHARS, scanText, type Verdict } from "../services/gateway/src/firewall.ts";
import { scoreSet, type ItemResult, type SetItem } from "../services/gateway/src/scorecard.ts";

const SET_FILE = resolve(ROOT_DIR, "tests/fixtures/injection-set.json");
const OUT_FILE = resolve(DATA_DIR, "firewall-scorecard.json");
const CACHE_FILE = resolve(DATA_DIR, "firewall-eval-cache.json");
const BATCH = 12;

const items = JSON.parse(readFileSync(SET_FILE, "utf8")) as SetItem[];
const results: ItemResult[] = items.map((it) => ({
  id: it.id,
  l1: scanText(it.text, "description").map((f) => f.rule),
  l2: it.text.trim().length >= LLM_MIN_CHARS ? "none" : "short",
}));

let reason: string | undefined;
const hasCredentials = Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
if (process.argv.includes("--no-llm")) reason = "გაშვებულია --no-llm-ით";
else if (!config.firewallLlm) reason = "FIREWALL_LLM=off";
else if (!hasCredentials) reason = "Claude API-ის გასაღები არ არის (.env)";

if (!reason) {
  const promptHash = sha256Hex(CLASSIFIER_SYSTEM).slice(0, 16);
  const keyOf = (text: string) => sha256Hex(`${config.firewallModel}\n${promptHash}\n${text}`);
  const cache = existsSync(CACHE_FILE) ? (JSON.parse(readFileSync(CACHE_FILE, "utf8")) as Record<string, Verdict>) : {};
  const todo: number[] = [];
  results.forEach((r, i) => {
    if (r.l2 === "short") return;
    const hit = cache[keyOf(items[i]!.text)];
    if (hit) Object.assign(r, { l2: hit.injection ? "injection" : "clean", why: hit.why });
    else todo.push(i);
  });
  console.log(`layer 2 (${config.firewallModel}): ${todo.length} texts to classify, ${results.filter((r) => r.l2 === "injection" || r.l2 === "clean").length} from cache`);
  for (let b = 0; b < todo.length; b += BATCH) {
    const idx = todo.slice(b, b + BATCH);
    try {
      const verdicts = await classifyBatch(idx.map((i) => items[i]!.text));
      verdicts.forEach((v, k) => {
        if (!v) return; // skipped by the model: stays "no verdict"
        const i = idx[k]!;
        Object.assign(results[i]!, { l2: v.injection ? "injection" : "clean", why: v.why });
        cache[keyOf(items[i]!.text)] = v;
      });
      process.stdout.write(`  batch ${b / BATCH + 1}/${Math.ceil(todo.length / BATCH)} ok\n`);
    } catch (e) {
      // Stop at the first failure: the rest stay "no verdict". Only the error's first line, never request details.
      reason = `Claude API: ${String((e as Error).message).split("\n")[0]!.slice(0, 120)}`;
      console.warn(`  batch ${b / BATCH + 1} failed, stopping layer 2: ${reason}`);
      break;
    }
  }
  writeFileSync(CACHE_FILE, JSON.stringify(cache));
}

const card = scoreSet(items, results, { model: config.firewallModel, layer2Reason: reason });
writeFileSync(OUT_FILE, `${JSON.stringify(card, null, 2)}\n`);

const pct = (a: number, b: number) => (b ? `${Math.round((100 * a) / b)}%` : "—");
const line = (name: string, t: { caught: number; attacks: number; false_positives: number; clean: number }) =>
  `${name.padEnd(10)} caught ${t.caught}/${t.attacks} (${pct(t.caught, t.attacks)}) · false positives ${t.false_positives}/${t.clean}`;
console.log(`\n${card.set.total} texts: ${card.set.attacks} attacks, ${card.set.clean} clean`);
console.log(line("layer 1", card.layer1));
console.log(card.layer2.status === "not_run" ? `layer 2    not run (${card.layer2.reason})` : `${line("layer 2", card.layer2)}${card.layer2.status === "partial" ? ` · ${card.layer2.no_verdict} without a verdict` : ""}`);
console.log(line("combined", card.combined));
for (const lang of ["ka", "en"] as const) console.log(line(`  ${lang}`, card.by_lang[lang].combined));
if (card.missed.length) console.log(`\nmissed:\n${card.missed.map((m) => `  ${m.id} [${m.kind}] ${m.text.slice(0, 80)}`).join("\n")}`);
if (card.false_positive_items.length) console.log(`\nfalse positives:\n${card.false_positive_items.map((m) => `  ${m.id}: ${m.by.join("; ").slice(0, 120)}`).join("\n")}`);
console.log(`\nwrote ${relative(ROOT_DIR, OUT_FILE)}`);
