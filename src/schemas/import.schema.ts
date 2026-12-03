import { z } from 'zod';

/**
 * A supplier invoice into products: the pages, then what the review decided
 * for each line.
 */

export const IMPORT_MEDIA = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'] as const;

/** An invoice is a few pages: ten is room for a long one, and a cap on what one call costs. */
export const StartImportSchema = z.object({
  files: z
    .array(
      z.object({
        // Only what this API handed out: never a path elsewhere in the bucket.
        key: z.string().regex(/^imports\/[0-9a-f-]{36}\.(jpg|png|webp|pdf)$/),
        mediaType: z.enum(IMPORT_MEDIA),
      }),
    )
    .min(1)
    .max(10),
});

/** A counted stock, in pieces. Absent means the stock is not touched. */
const counted = z.number().int().min(0).max(10_000_000).optional();
const index = z.number().int().min(0).max(999);

const LineDecisionSchema = z.discriminatedUnion('action', [
  z.object({ index, action: z.literal('skip') }),
  z.object({
    index,
    action: z.literal('update'),
    productId: z.string().uuid(),
    purchasePrice: z.number().min(0),
    /** A new selling price HT. Absent leaves the current one. */
    priceHT: z.number().positive().optional(),
    stock: counted,
  }),
  z.object({
    index,
    action: z.literal('create'),
    nameFr: z.string().trim().min(1).max(200),
    nameAr: z.string().trim().min(1).max(200),
    code: z.string().trim().min(1).max(50),
    categoryId: z.string().uuid(),
    purchasePrice: z.number().min(0),
    /** Zero leaves it to be set later; the product shows as missing a selling price until then. */
    priceHT: z.number().min(0).default(0),
    taxRate: z.number().min(0).max(100).default(19),
    stock: counted,
  }),
]);

export const ApplyImportSchema = z.object({
  lines: z
    .array(LineDecisionSchema)
    .min(1)
    .max(500)
    .refine((lines) => new Set(lines.map((l) => l.index)).size === lines.length, 'Une ligne apparaît deux fois'),
});

export const ImportIdSchema = z.object({ id: z.string().uuid() });

export type LineDecision = z.infer<typeof LineDecisionSchema>;
export type ApplyImportInput = z.infer<typeof ApplyImportSchema>;
