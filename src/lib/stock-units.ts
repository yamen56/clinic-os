/**
 * What a stocked product is counted in, and the kinds a shelf is filed under
 * (0085, every clinic since 0135). Safe in the browser: no database here.
 *
 * A product is counted in what one use takes — a pair of gloves, a carpule, an
 * ampoule, 0.5 ml — not in what it is bought in. It is bought in packs, and the
 * pack size says how many of these one pack holds (a box of 100 pairs).
 */

export const PRODUCT_UNITS = [
  "piece",
  "pair",
  "box",
  "pack",
  "kit",
  "sheet",
  "roll",
  "strip",
  "tablet",
  "capsule",
  "sachet",
  "ampoule",
  "vial",
  "carpule",
  "syringe",
  "bottle",
  "tube",
  "bag",
  "ml",
  "g",
  "u",
  "thread",
] as const;
export type ProductUnit = (typeof PRODUCT_UNITS)[number];

export const PRODUCT_CATEGORIES = ["consumables", "medicines", "materials", "injectables", "retail", "other"] as const;
export type ProductCategory = (typeof PRODUCT_CATEGORIES)[number];

/** One and many, in each language. `{n}` is the number. */
const UNIT_WORDS: Record<ProductUnit, { en: [string, string]; ar: [string, string] }> = {
  piece: { en: ["1 piece", "{n} pieces"], ar: ["قطعة واحدة", "{n} قطع"] },
  pair: { en: ["1 pair", "{n} pairs"], ar: ["زوج واحد", "{n} أزواج"] },
  box: { en: ["1 box", "{n} boxes"], ar: ["علبة واحدة", "{n} علب"] },
  pack: { en: ["1 pack", "{n} packs"], ar: ["باكيت واحد", "{n} باكيت"] },
  kit: { en: ["1 kit", "{n} kits"], ar: ["طقم واحد", "{n} أطقم"] },
  sheet: { en: ["1 sheet", "{n} sheets"], ar: ["ورقة واحدة", "{n} أوراق"] },
  roll: { en: ["1 roll", "{n} rolls"], ar: ["لفة واحدة", "{n} لفات"] },
  strip: { en: ["1 strip", "{n} strips"], ar: ["شريط واحد", "{n} شرائط"] },
  tablet: { en: ["1 tablet", "{n} tablets"], ar: ["حبة واحدة", "{n} حبات"] },
  capsule: { en: ["1 capsule", "{n} capsules"], ar: ["كبسولة واحدة", "{n} كبسولات"] },
  sachet: { en: ["1 sachet", "{n} sachets"], ar: ["ظرف واحد", "{n} أظرف"] },
  ampoule: { en: ["1 ampoule", "{n} ampoules"], ar: ["أمبولة واحدة", "{n} أمبولات"] },
  vial: { en: ["1 vial", "{n} vials"], ar: ["عبوة واحدة", "{n} عبوات"] },
  carpule: { en: ["1 carpule", "{n} carpules"], ar: ["كاربول واحد", "{n} كاربول"] },
  syringe: { en: ["1 syringe", "{n} syringes"], ar: ["سرنجة واحدة", "{n} سرنجات"] },
  bottle: { en: ["1 bottle", "{n} bottles"], ar: ["زجاجة واحدة", "{n} زجاجات"] },
  tube: { en: ["1 tube", "{n} tubes"], ar: ["أنبوب واحد", "{n} أنابيب"] },
  bag: { en: ["1 bag", "{n} bags"], ar: ["كيس واحد", "{n} أكياس"] },
  ml: { en: ["{n} ml", "{n} ml"], ar: ["{n} مل", "{n} مل"] },
  g: { en: ["{n} g", "{n} g"], ar: ["{n} غ", "{n} غ"] },
  u: { en: ["{n}u", "{n}u"], ar: ["{n} وحدة", "{n} وحدة"] },
  thread: { en: ["1 thread", "{n} threads"], ar: ["خيط واحد", "{n} خيوط"] },
};

/** "54u", "2 syringes", "1.5 ml", "100 pairs" — an amount of a product, in the reader's language. */
export function productAmount(unit: ProductUnit, qty: number, locale: string): string {
  const w = (UNIT_WORDS[unit] ?? UNIT_WORDS.piece)[locale === "ar" ? "ar" : "en"];
  const n = Math.round(qty * 100) / 100;
  return (n === 1 ? w[0] : w[1]).replace("{n}", String(n));
}

/**
 * How many packs to order: about a month's use plus the warning level, less what
 * can still be used, in whole packs. With no use yet to go on, enough to stand
 * at twice the warning level. Nothing when it is not running low.
 */
export function suggestPacks(p: { usable: number; lowStock: number | null; used30: number; packSize: number }): number {
  const floor = p.lowStock ?? 0;
  const want = p.used30 > 0 ? p.used30 + floor - p.usable : 2 * floor - p.usable;
  if (want <= 0) return p.usable <= floor ? 1 : 0;
  return Math.max(1, Math.ceil(want / p.packSize - 1e-9));
}
