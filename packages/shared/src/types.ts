// Shared data model. Money is always an integer number of tetri (1 GEL = 100 tetri)
// so no floating-point rounding can creep into a payment decision.
import { z } from "zod";

export const CATEGORIES = [
  "laptop_bags",
  "headphones",
  "chargers",
  "powerbanks",
  "mice",
  "keyboards",
  "phone_cases",
  "laptops",
  "phones",
  // Pharmacy shops (Pharmadepot, GPC): vitamins and cosmetics only. Medicines are never a category.
  "vitamins",
  "cosmetics",
  // 2Nabiji (supermarket): coffee, and a few shelf-stable grocery sections (no alcohol, tobacco or fresh food).
  "coffee",
  "groceries",
] as const;
export const Category = z.enum(CATEGORIES);
export type Category = z.infer<typeof Category>;

export const CATEGORY_LABELS_KA: Record<Category, string> = {
  laptop_bags: "ლეპტოპის ჩანთები",
  headphones: "ყურსასმენები",
  chargers: "დამტენები",
  powerbanks: "პაუერბანკები",
  mice: "მაუსები",
  keyboards: "კლავიატურები",
  phone_cases: "ტელეფონის ქეისები",
  laptops: "ლეპტოპები",
  phones: "ტელეფონები",
  vitamins: "ვიტამინები",
  cosmetics: "კოსმეტიკა",
  coffee: "ყავა",
  groceries: "სურსათი",
};

export const tetriToGel = (tetri: number): number => Math.round(tetri) / 100;
export const gelToTetri = (gel: number): number => Math.round(gel * 100);
export const formatGel = (tetri: number): string => `${(tetri / 100).toFixed(2)} ₾`;

/** AP2-style Intent Mandate: what the user allows the agent to do. Signed by the user. */
export const IntentMandate = z.object({
  type: z.literal("intent_mandate"),
  mandate_id: z.string(),
  user_id: z.string(),
  description: z.string(),
  budget_tetri: z.number().int().positive(),
  auto_approve_limit_tetri: z.number().int().nonnegative(),
  allowed_categories: z.array(Category).min(1),
  allowed_merchants: z.array(z.string()).min(1),
  max_quantity_per_item: z.number().int().positive(),
  payment_method: z.enum(["tbc", "solana"]),
  issued_at: z.string(),
  expires_at: z.string(),
});
export type IntentMandate = z.infer<typeof IntentMandate>;

export const CartLine = z.object({
  product_id: z.string(),
  title: z.string(),
  category: Category,
  quantity: z.number().int().positive(),
  unit_price_tetri: z.number().int().nonnegative(),
  line_total_tetri: z.number().int().nonnegative(),
});
export type CartLine = z.infer<typeof CartLine>;

/** AP2-style Cart Mandate payload: the exact cart, signed by the merchant. */
export const CartMandate = z.object({
  type: z.literal("cart_mandate"),
  checkout_id: z.string(),
  merchant_id: z.string(),
  merchant_name: z.string(),
  lines: z.array(CartLine).min(1),
  shipping: z.enum(["standard", "express"]),
  shipping_tetri: z.number().int().nonnegative(),
  total_tetri: z.number().int().positive(),
  currency: z.literal("GEL"),
  created_at: z.string(),
  expires_at: z.string(),
});
export type CartMandate = z.infer<typeof CartMandate>;

/** AP2-style Payment Mandate: issued by the Gateway only after policy (and, if needed, a human) approved. */
export const PaymentMandate = z.object({
  type: z.literal("payment_mandate"),
  payment_mandate_id: z.string(),
  intent_mandate_id: z.string(),
  cart_hash: z.string(),
  checkout_id: z.string(),
  merchant_id: z.string(),
  amount_tetri: z.number().int().positive(),
  currency: z.literal("GEL"),
  rail: z.enum(["tbc", "solana"]),
  approved_by: z.enum(["policy", "human"]),
  issued_at: z.string(),
});
export type PaymentMandate = z.infer<typeof PaymentMandate>;

export const JWS_TYP = {
  intent: "intent-mandate+jws",
  cart: "cart-mandate+jws",
  payment: "payment-mandate+jws",
} as const;

export type AuditActor = "user" | "agent" | "gateway" | "firewall" | "policy" | "merchant" | "bank" | "solana" | "human";

export interface AuditEvent {
  seq: number;
  ts: string;
  mandate_id: string | null;
  actor: AuditActor;
  kind: string;
  summary: string;
  data: unknown;
  prev_hash: string;
  hash: string;
}
