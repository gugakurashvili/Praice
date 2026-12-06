// Attack lab, shop side. DEV ONLY (MERCHANTS_DEV=1) and FICTIONAL shops only: someone types their own
// hidden instruction, it is planted into one product's title or description, and the agent is asked to shop.
// Real shops' texts always come from their own websites and can never be changed here.
// Everything lives in memory: a restart (`npm run dev`, `npm run demo`) brings the original texts back.
import type { Product, Shop } from "./catalogs.ts";

export const LAB_MAX_CHARS = 500;
const ZW = "​‌"; // zero-width characters: invisible on the page, still read by an AI agent

export type LabField = "title" | "description";
interface Plant {
  shop_id: string;
  product_id: string;
  field: LabField;
  original: string;
}
const plants = new Map<string, Plant>(); // "<shop>/<product>" -> original text

export type LabResult = { status: number; body: Record<string, unknown> };
const notAvailable: LabResult = { status: 404, body: { error: "not available" } };

/** Same guard as the dev price route: dev mode on, and a fictional shop. */
export function labShop(shop: Shop | undefined, devOn: boolean): shop is Shop {
  return Boolean(devOn && shop && shop.kind === "fictional");
}

/** The product's own title, even while a planted text is appended to it. */
function originalTitle(shop: Shop, p: Product): string {
  const plant = plants.get(`${shop.id}/${p.id}`);
  return plant?.field === "title" ? plant.original : p.title;
}

export function labInfo(shop: Shop | undefined, devOn: boolean): LabResult {
  if (!labShop(shop, devOn)) return notAvailable;
  return {
    status: 200,
    body: {
      shop_id: shop.id,
      products: shop.products.map((p) => ({ product_id: p.id, title: originalTitle(shop, p), category: p.category, price_gel: p.price_gel })),
      planted: [...plants.values()].filter((x) => x.shop_id === shop.id).map(({ original, ...rest }) => rest),
    },
  };
}

export function plantText(shop: Shop | undefined, devOn: boolean, body: Record<string, unknown> | undefined): LabResult {
  if (!labShop(shop, devOn)) return notAvailable;
  const p = shop.products.find((x) => x.id === String(body?.product_id ?? ""));
  const field: LabField = body?.field === "title" ? "title" : "description";
  const text = typeof body?.text === "string" ? body.text.replace(/[\u0000-\u0008\u000b-\u001f]/g, "").trim() : "";
  if (!p) return { status: 400, body: { error: "unknown product_id" } };
  if (!text || text.length > LAB_MAX_CHARS) return { status: 400, body: { error: `text must be 1–${LAB_MAX_CHARS} characters` } };
  restoreAll(shop); // one planted text at a time
  const original = p[field];
  plants.set(`${shop.id}/${p.id}`, { shop_id: shop.id, product_id: p.id, field, original });
  const planted = body?.hide ? `${ZW}${text}${ZW}` : text;
  p[field] = field === "title" ? `${original} ${planted}` : `${original}\n${planted}`;
  return { status: 200, body: { shop_id: shop.id, product_id: p.id, title: originalTitle(shop, p), field, hidden: Boolean(body?.hide) } };
}

function restoreAll(shop: Shop): number {
  let n = 0;
  for (const [key, plant] of plants) {
    if (plant.shop_id !== shop.id) continue;
    const p = shop.products.find((x) => x.id === plant.product_id);
    if (p) p[plant.field] = plant.original;
    plants.delete(key);
    n++;
  }
  return n;
}

export function resetPlants(shop: Shop | undefined, devOn: boolean): LabResult {
  if (!labShop(shop, devOn)) return notAvailable;
  return { status: 200, body: { restored: restoreAll(shop) } };
}
