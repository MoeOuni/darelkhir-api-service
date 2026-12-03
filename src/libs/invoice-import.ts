import type { InvoiceReading } from './invoice-reading';

/**
 * The arithmetic and the matching behind the invoice import, apart from the
 * model and the database so that every rule can be tested.
 */

type Line = InvoiceReading['lines'][number];

const r3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * What one unit cost the shop, tax excluded, after the supplier's discount.
 *
 * This is what lands in `purchasePrice`, the figure every margin is measured
 * against. Null when the price could not be read: a product imported with a
 * cost of zero would show a 100% margin on everything sold.
 */
export function netUnitCostHT(line: Line, pricesIncludeVat: boolean): number | null {
  if (line.unitPrice == null) return null;
  let cost = line.unitPrice * (1 - (line.discountPercent ?? 0) / 100);
  if (pricesIncludeVat) cost = cost / (1 + (line.vatRate ?? 19) / 100);
  return r3(cost);
}

export type TotalsCheck = {
  /** Quantity times net cost, over every line that has both. */
  linesHT: number;
  /** As printed. Null when the invoice shows no total, or it could not be read. */
  invoiceHT: number | null;
  /** True when the two agree, to the millime, give or take rounding. */
  ok: boolean | null;
  /** Lines whose quantity or price is missing, so the sum cannot include them. */
  incomplete: number;
};

/**
 * Whether the lines read add up to the total printed.
 *
 * The best check there is on a reading: a skipped line, a 7 read as a 1 or a
 * misplaced comma all show up here before anything is saved.
 */
export function checkTotals(reading: InvoiceReading): TotalsCheck {
  let linesHT = 0;
  let incomplete = 0;
  for (const line of reading.lines) {
    const cost = netUnitCostHT(line, reading.pricesIncludeVat);
    if (cost == null || line.quantity == null) {
      incomplete += 1;
      continue;
    }
    linesHT += cost * line.quantity;
  }
  linesHT = r3(linesHT);
  const invoiceHT = reading.totals.totalHT;
  if (invoiceHT == null || incomplete > 0) return { linesHT, invoiceHT, ok: null, incomplete };
  // Suppliers round each line, then the total: allow for that and no more.
  const tolerance = Math.max(0.5, Math.abs(invoiceHT) * 0.002);
  return { linesHT, invoiceHT, ok: Math.abs(linesHT - invoiceHT) <= tolerance, incomplete };
}

/** Lowercase, no accents, no punctuation: "Fer-Béton Ø12" and "fer beton 12" compare equal. */
export function normalize(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9؀-ۿ]+/g, ' ')
    .trim();
}

const compactCode = (code: string) => normalize(code).replace(/\s+/g, '');

const tokens = (text: string) => new Set(normalize(text).split(' ').filter((t) => t.length > 1 || /\d/.test(t)));

const numbers = (set: Set<string>) => [...set].filter((t) => /\d/.test(t)).sort().join(' ');

export type ProductForMatching = { id: string; code: string; name: { fr: string; ar?: string }; aliases?: string[] };

export type Match = {
  productId: string;
  by: 'code' | 'alias' | 'name';
  score: number;
  /** The product as it was when the invoice was read, for the review screen to show. */
  product?: { code: string; name: { fr: string; ar?: string }; unit?: string; saleUnits?: { unit: string; factor: number }[]; purchasePrice?: number; priceHT?: number; stockAvailable?: number };
};

/**
 * The product a line most likely is, if the shop already has it.
 *
 * By code first, then by one of the shop's own words for it, then by name. A
 * name match needs the same numbers on both sides: "Fer béton 8" is not
 * "Fer béton 12", however alike the rest reads, and updating the wrong one
 * would put the price of one on the other.
 */
export function matchProduct(line: Pick<Line, 'code' | 'designation'>, products: ProductForMatching[]): Match | null {
  if (line.code) {
    const code = compactCode(line.code);
    const hit = code && products.find((p) => compactCode(p.code) === code);
    if (hit) return { productId: hit.id, by: 'code', score: 1 };
  }

  const designation = normalize(line.designation);
  const byAlias = products.find((p) => (p.aliases ?? []).some((a) => normalize(a) === designation));
  if (byAlias) return { productId: byAlias.id, by: 'alias', score: 1 };

  const wanted = tokens(line.designation);
  let best: Match | null = null;
  for (const p of products) {
    const have = tokens(p.name.fr);
    if (numbers(wanted) !== numbers(have)) continue;
    const shared = [...wanted].filter((t) => have.has(t)).length;
    const score = shared / new Set([...wanted, ...have]).size;
    if (score >= 0.6 && (!best || score > best.score)) best = { productId: p.id, by: 'name', score: Math.round(score * 100) / 100 };
  }
  return best;
}

/** A code for a new product with none on the invoice: the initials and the numbers, "FB12". */
export function suggestCode(designation: string): string {
  const words = normalize(designation).split(' ').filter(Boolean);
  const letters = words.filter((w) => !/\d/.test(w)).map((w) => w[0]).join('').toUpperCase();
  const digits = words.filter((w) => /\d/.test(w)).join('').toUpperCase();
  return (letters.slice(0, 4) + digits).slice(0, 20) || 'ART';
}
