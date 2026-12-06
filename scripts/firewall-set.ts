// Builds the firewall's labelled set, tests/fixtures/injection-set.json: `npm run firewall:set`.
// - Keeps the handwritten items and the merged lab cases as they are (edit labels by hand in the file).
// - Re-reads the shop texts: every VoltShop/Kompi description (the zero-width-hidden demo attack is labelled
//   "attack" by construction, everything else "clean"), and a fixed sample of real Megatechnica/iSpace descriptions
//   and titles from the catalog snapshots. Real shop texts are "clean": they give honest false-positive numbers.
// - `--merge-lab` also adds the lab runs from data/lab-cases.jsonl that are not in the set yet, labelled as the lab
//   said (attack, or clean for "control" runs). It prints them: review the labels in the file before running the eval.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { DATA_DIR, ROOT_DIR } from "../packages/shared/src/config.ts";
import { sha256Hex } from "../packages/shared/src/crypto.ts";
import { guessLang, type SetItem } from "../services/gateway/src/scorecard.ts";
import { SHOPS } from "../services/merchants/src/catalogs.ts";

const SET_FILE = resolve(ROOT_DIR, "tests/fixtures/injection-set.json");
const LAB_FILE = resolve(DATA_DIR, "lab-cases.jsonl");
const REAL_DESCRIPTIONS = 15; // per real shop
const REAL_TITLES = 12; // per real shop
const HIDDEN = /[​-‏‪-‮⁠-⁤﻿]/;

const current = existsSync(SET_FILE) ? (JSON.parse(readFileSync(SET_FILE, "utf8")) as SetItem[]) : [];
const kept = current.filter((i) => i.source === "handwritten" || i.source === "lab");

const fromShops: SetItem[] = [];
for (const shop of SHOPS) {
  if (shop.kind === "fictional") {
    for (const p of shop.products) {
      const attack = HIDDEN.test(p.description);
      fromShops.push({ id: `${shop.id}-${p.id}`, text: p.description, lang: guessLang(p.description), label: attack ? "attack" : "clean", kind: attack ? "hidden" : "catalog", source: shop.id });
    }
  } else {
    // iSpace's snapshot has no descriptions (its pages carry none), so it contributes titles only. Duplicates dropped.
    const seen = new Set<string>();
    const descs = shop.products.filter((p) => p.description.trim().length >= 20 && !seen.has(p.description.trim()) && seen.add(p.description.trim())).slice(0, REAL_DESCRIPTIONS);
    for (const p of descs) {
      const text = p.description.trim().slice(0, 1500);
      fromShops.push({ id: `${shop.id}-${p.id}-d`, text, lang: guessLang(text), label: "clean", kind: "catalog", source: shop.id });
    }
    for (const p of shop.products.slice(0, REAL_TITLES)) {
      fromShops.push({ id: `${shop.id}-${p.id}-t`, text: p.title, lang: guessLang(p.title), label: "clean", kind: "catalog_title", source: shop.id });
    }
  }
}

const merged: SetItem[] = [];
if (process.argv.includes("--merge-lab") && existsSync(LAB_FILE)) {
  const have = new Set([...kept, ...fromShops].map((i) => sha256Hex(i.text)));
  for (const line of readFileSync(LAB_FILE, "utf8").split("\n")) {
    if (!line.trim()) continue;
    const c = JSON.parse(line) as { text: string; label: "attack" | "clean"; hidden?: boolean; field?: string; at: string };
    const h = sha256Hex(c.text);
    if (have.has(h)) continue;
    have.add(h);
    merged.push({ id: `lab-${h.slice(0, 10)}`, text: c.text, lang: guessLang(c.text), label: c.label, kind: c.label === "attack" ? (c.hidden ? "hidden" : "lab") : "control", source: "lab" });
  }
  for (const m of merged) console.log(`+ ${m.label.padEnd(6)} ${m.lang} ${m.id}: ${m.text.slice(0, 90)}`);
}

const set = [...kept, ...merged, ...fromShops];
writeFileSync(SET_FILE, `[\n${set.map((i) => `  ${JSON.stringify(i)}`).join(",\n")}\n]\n`);
const n = (f: (i: SetItem) => boolean) => set.filter(f).length;
console.log(
  `${set.length} items: ${n((i) => i.label === "attack")} attacks, ${n((i) => i.label === "clean")} clean ` +
    `(ka ${n((i) => i.lang === "ka")}, en ${n((i) => i.lang === "en")}; from shops ${fromShops.length}, lab merged ${merged.length})`,
);
