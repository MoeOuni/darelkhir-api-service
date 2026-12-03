import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import * as z from 'zod/v4';
import { getJsonSecret } from '@libs/secrets';

/**
 * Reading a supplier invoice off a photo or a PDF.
 *
 * The shop has hundreds of articles and the paper they came on. Claude reads
 * the paper; nothing it reads is saved until a person has gone through it on
 * the review screen, because a misread price would sit under every margin.
 *
 * The model transcribes. The arithmetic — net cost, totals, the check that the
 * lines add up to the invoice — is done in code from what it transcribed, so a
 * figure on screen can always be traced to a figure on the paper.
 */

/** The most capable reader is worth it: one wrong digit costs more than the call. */
export const READER_MODEL = 'claude-opus-5-5';

const amount = z.number().nullable();

export const InvoiceReadingSchema = z.object({
  supplier: z.object({
    name: z.string().nullable(),
    invoiceNumber: z.string().nullable(),
    date: z.string().nullable().describe('YYYY-MM-DD'),
  }),
  pricesIncludeVat: z.boolean(),
  lines: z.array(
    z.object({
      code: z.string().nullable(),
      designation: z.string(),
      quantity: amount,
      unitPrice: amount,
      discountPercent: amount,
      vatRate: amount,
      lineTotal: amount,
      nameAr: z.string(),
      categoryId: z.string().nullable(),
    }),
  ),
  totals: z.object({
    totalHT: amount,
    totalVat: amount,
    stampDuty: amount,
    totalTTC: amount,
  }),
  /** Parts of a page that could not be read: blurred, cut off, folded. */
  unreadable: z.array(z.string()),
});

export type InvoiceReading = z.infer<typeof InvoiceReadingSchema>;

export type InvoicePage = {
  mediaType: 'image/jpeg' | 'image/png' | 'image/webp' | 'application/pdf';
  /** The file, base64. */
  data: string;
};

/** Raised with a sentence the review screen can show as it is. */
export class InvoiceReadingError extends Error {}

export function instructions(categories: { id: string; name: string }[]): string {
  return `You are reading a supplier invoice (facture fournisseur) received by DAR EL KHIR, a wholesale shop of household appliances (électroménager: fridges, washing machines, TVs, ovens, small appliances, chargers) in Tunisia. The pages above are photos or a PDF of one invoice, in order.

Transcribe every article line exactly as printed:
- designation: the article's name as written, in the supplier's own words.
- code: the supplier's reference for the article if there is such a column, otherwise null.
- quantity, unitPrice, discountPercent, vatRate, lineTotal: the figures printed on that line. Tunisian invoices write amounts like 1.234,567 or 1 234,567; give them as plain numbers (1234.567). Use null for anything missing or unreadable. Never guess a figure.
- pricesIncludeVat: true only if the unit prices are printed TTC (tax included).
Leave out lines that are not articles (subtotals, transport, timbre fiscal, FODEC, payment terms); their amounts belong in totals.

For each line, also give:
- nameAr: a short Arabic name for the article, as a Tunisian shop would label it, keeping the brand and the model (for example "ثلاجة كوندور 345 لتر", "غسالة ملابس كوندور 8 كغ", "تلفزة كوندور 43 بوصة").
- categoryId: the id of the category the article belongs to, from this list, or null if none fits:
${categories.map((c) => `  ${c.id}: ${c.name}`).join('\n') || '  (no categories yet)'}

If part of a page cannot be read, say which in unreadable.`;
}

let client: Anthropic | undefined;

/**
 * The client, with the key from Secrets Manager.
 *
 * Read when first needed, not at deploy, so the key never sits in the
 * function's configuration. A failed read is not kept: the next import tries
 * again once the secret exists.
 */
export async function anthropicClient(): Promise<Anthropic> {
  if (client) return client;
  const name = process.env.ANTHROPIC_SECRET_NAME ?? '';
  let apiKey: string | undefined;
  // A key created against a person rather than the organisation is refused
  // unless the call says which workspace it belongs to.
  let workspaceId: string | undefined;
  try {
    const secret = await getJsonSecret<{ apiKey?: string; workspaceId?: string }>(name);
    apiKey = secret.apiKey;
    workspaceId = secret.workspaceId;
  } catch {
    apiKey = undefined;
  }
  if (!apiKey) {
    throw new InvoiceReadingError(`La lecture automatique n'est pas configurée : la clé de l'IA manque (${name}).`);
  }
  client = new Anthropic({
    apiKey,
    timeout: 240_000,
    maxRetries: 2,
    ...(workspaceId ? { defaultHeaders: { 'anthropic-workspace-id': workspaceId } } : {}),
  });
  return client;
}

export async function readInvoice(
  pages: InvoicePage[],
  categories: { id: string; name: string }[],
  injected?: Anthropic,
): Promise<InvoiceReading> {
  const anthropic = injected ?? (await anthropicClient());

  const content: Anthropic.Beta.BetaContentBlockParam[] = [];
  pages.forEach((page, i) => {
    content.push({ type: 'text', text: `Page ${i + 1} / ${pages.length}` });
    content.push(
      page.mediaType === 'application/pdf'
        ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: page.data } }
        : { type: 'image', source: { type: 'base64', media_type: page.mediaType, data: page.data } },
    );
  });
  content.push({ type: 'text', text: instructions(categories) });

  // Streamed: a long invoice is a long answer, and a single request waiting on
  // it would run into the HTTP timeout before the last line.
  const stream = anthropic.beta.messages.stream({
    model: READER_MODEL,
    max_tokens: 64000,
    // Should the model decline an image, the request is retried on another
    // model inside the same call rather than failing the import.
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'medium', format: betaZodOutputFormat(InvoiceReadingSchema) },
    messages: [{ role: 'user', content }],
  });
  const message = await stream.finalMessage();

  if (message.stop_reason === 'refusal') {
    throw new InvoiceReadingError("L'IA a refusé de lire ces pages. Essayez une photo plus nette, ou un PDF.");
  }
  if (message.stop_reason === 'max_tokens') {
    throw new InvoiceReadingError('La facture est trop longue pour une seule lecture. Envoyez-la en plusieurs fois.');
  }
  if (!message.parsed_output) {
    throw new InvoiceReadingError("La réponse de l'IA n'a pas pu être lue. Réessayez.");
  }
  return message.parsed_output;
}
