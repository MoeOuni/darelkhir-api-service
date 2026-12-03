import { Context } from 'aws-lambda';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { ExtendedEvent } from '@libs/middleware';
import { getConfig } from '@libs/config';
import { DataType, ProductStatus } from '@libs/enums';
import { NotFoundError, ValidationError } from '@libs/errors';
import { IdGenerator } from '@/utils/IdGenerator';
import { readInvoice, InvoiceReadingError, type InvoicePage } from '@libs/invoice-reading';
import { checkTotals, matchProduct, netUnitCostHT, normalize, suggestCode } from '@libs/invoice-import';
import { InvoiceImportEntity, type AppliedLine } from '@/entities/InvoiceImportEntity';
import { InvoiceImportRepository } from '@/repositories/InvoiceImportRepository';
import { ProductRepository } from '@/repositories/ProductRepository';
import { CategoryRepository } from '@/repositories/CategoryRepository';
import { CreateProductUseCase } from '@/functions/products/create/useCase';
import { UpdateProductUseCase } from '@/functions/products/update/useCase';
import type { ApplyImportInput, LineDecision } from '@/schemas/import.schema';
import type { AuthUser } from '@libs/interfaces';

/**
 * Supplier invoices into products.
 *
 * The dashboard uploads the pages, asks for a reading and polls for it; the
 * reading runs in the background, in this same function, because a model
 * reading three photos takes longer than the API gateway's thirty seconds.
 * Nothing touches the catalogue until the review screen sends what to save.
 */

const s3 = new S3Client({});
const lambda = new LambdaClient({});
const imports = () => new InvoiceImportRepository();

const ok = (message: string, data: unknown, statusCode = 200) => ({ statusCode, body: JSON.stringify({ message, data }) });
const pathId = (event: ExtendedEvent) => (event.pathParameters as { id: string }).id;


export const READ_JOB = 'read-invoice';
export type ReadJob = { job: typeof READ_JOB; id: string };
export const isReadJob = (event: unknown): event is ReadJob => !!event && typeof event === 'object' && (event as ReadJob).job === READ_JOB;

// ── Reading ──────────────────────────────────────────────────────────────
export const startImport = async (event: ExtendedEvent, context: Context) => {
  const uuid = IdGenerator.generate();
  const now = new Date().toISOString();
  const entity = new InvoiceImportEntity({
    id: DataType.INVOICE_IMPORT,
    sk: `${DataType.INVOICE_IMPORT}#${uuid}`,
    status: 'reading',
    files: (event.body as { files: InvoiceImportEntity['files'] }).files,
    createdBy: event.user?.name,
    createdAt: now,
    updatedAt: now,
  });
  await imports().create(entity);

  await lambda.send(new InvokeCommand({
    FunctionName: context.functionName,
    InvocationType: 'Event',
    Payload: Buffer.from(JSON.stringify({ job: READ_JOB, id: uuid } satisfies ReadJob)),
  }));

  return ok('Reading started', entity.toPublicDTO(), 202);
};

async function loadPage(file: InvoiceImportEntity['files'][number]): Promise<InvoicePage> {
  const object = await s3.send(new GetObjectCommand({ Bucket: getConfig().s3BucketName, Key: file.key }));
  const bytes = await object.Body!.transformToByteArray();
  return { mediaType: file.mediaType, data: Buffer.from(bytes).toString('base64') };
}

/** The background half: read the pages, find each line's product, keep the result for review. */
export async function runRead(job: ReadJob): Promise<void> {
  const repository = imports();
  const entity = await repository.findByUuid(job.id);
  if (!entity || entity.status !== 'reading') return;

  try {
    const [pages, categories, products] = await Promise.all([
      Promise.all(entity.files.map(loadPage)),
      new CategoryRepository().listAll(undefined, 200),
      new ProductRepository().listEveryProduct(),
    ]);
    const reading = await readInvoice(
      pages,
      categories.items.map((c) => ({ id: String(c.sk).split('#')[1], name: c.name?.fr || c.name?.ar || '' })),
    );
    const known = products.map((p) => ({ id: String(p.sk).split('#')[1], code: p.code, name: p.name, aliases: p.aliases }));
    const byId = new Map(products.map((p) => [String(p.sk).split('#')[1], p]));
    entity.set({
      status: 'ready',
      reading,
      matches: reading.lines.map((line) => {
        const match = matchProduct(line, known);
        const p = match && byId.get(match.productId);
        return match && p
          ? { ...match, product: { code: p.code, name: p.name, purchasePrice: p.purchasePrice, priceHT: p.priceHT, stockAvailable: p.stockAvailable } }
          : match;
      }),
      totals: checkTotals(reading),
      costs: reading.lines.map((line) => netUnitCostHT(line, reading.pricesIncludeVat)),
      codes: reading.lines.map((line) => line.code?.trim() || suggestCode(line.designation)),
      updatedAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error('Invoice reading failed', err);
    entity.set({
      status: 'failed',
      error: err instanceof InvoiceReadingError ? err.message : 'La lecture a échoué. Réessayez, ou envoyez une photo plus nette.',
      updatedAt: new Date().toISOString(),
    });
  }
  await repository.update(entity);
}

export const getImport = async (event: ExtendedEvent) => {
  const entity = await imports().findByUuid(pathId(event));
  if (!entity) throw new NotFoundError('Import introuvable');
  return ok('Import retrieved', entity.toPublicDTO());
};

// ── Saving ───────────────────────────────────────────────────────────────
const compactCode = (code: string) => normalize(code).replace(/\s+/g, '');

/** The code itself if free, else the first of CODE-2, CODE-3… that is. */
export function freeCode(wanted: string, taken: Set<string>): string {
  const base = wanted.trim();
  if (!taken.has(compactCode(base))) return base;
  for (let n = 2; ; n += 1) {
    const candidate = `${base}-${n}`;
    if (!taken.has(compactCode(candidate))) return candidate;
  }
}

/**
 * Saves the lines as the review screen decided them.
 *
 * Each line on its own: a code already taken stops that line, not the other
 * ninety-nine. Lines saved before are skipped, so trying again after fixing
 * one line never creates a product twice.
 */
export async function applyImport(uuid: string, input: ApplyImportInput, actor?: AuthUser) {
  const repository = imports();
  const entity = await repository.findByUuid(uuid);
  if (!entity) throw new NotFoundError('Import introuvable');
  if (!entity.reading) throw new ValidationError("Cette facture n'a pas encore été lue.");
  if (!(await repository.claim(uuid, ['ready'], 'applying'))) {
    throw new ValidationError(entity.status === 'applied' ? 'Cette facture a déjà été enregistrée.' : "Cette facture est déjà en cours d'enregistrement.");
  }

  const products = new ProductRepository();
  const create = new CreateProductUseCase(products);
  const update = new UpdateProductUseCase(products);
  const lineCount = entity.reading.lines.length;
  const reference = [entity.reading.supplier.name, entity.reading.supplier.invoiceNumber].filter(Boolean).join(' ');
  const stockReason = reference ? `Facture fournisseur ${reference}` : 'Facture fournisseur';

  const done = new Map((entity.applied ?? []).filter((a) => !a.error).map((a) => [a.index, a]));
  const codes = new Set((await products.listEveryProduct()).map((p) => compactCode(p.code)));
  const results: AppliedLine[] = [...done.values()];

  for (const line of input.lines) {
    if (done.has(line.index)) continue;
    if (line.index >= lineCount) {
      results.push({ index: line.index, action: line.action, error: "Cette ligne n'existe pas sur la facture." });
      continue;
    }
    try {
      results.push(await applyLine(line, { create, update, codes, actor, stockReason }));
    } catch (err) {
      results.push({ index: line.index, action: line.action, error: err instanceof Error ? err.message : 'Erreur' });
    }
  }

  const failed = results.filter((r) => r.error).length;
  const now = new Date().toISOString();
  entity.set({
    applied: results.sort((a, b) => a.index - b.index),
    // A failed line keeps the import open, so it can be corrected and sent again.
    status: failed ? 'ready' : 'applied',
    ...(failed ? {} : { appliedAt: now }),
    updatedAt: now,
  });
  await repository.update(entity);

  const count = (action: string) => results.filter((r) => !r.error && r.action === action).length;
  return {
    import: entity.toPublicDTO(),
    summary: { created: count('create'), updated: count('update'), skipped: count('skip'), failed },
  };
}

async function applyLine(
  line: LineDecision,
  ctx: { create: CreateProductUseCase; update: UpdateProductUseCase; codes: Set<string>; actor?: AuthUser; stockReason: string },
): Promise<AppliedLine> {
  if (line.action === 'skip') return { index: line.index, action: 'skip' };

  if (line.action === 'update') {
    const result = await ctx.update.execute(
      line.productId,
      {
        purchasePrice: line.purchasePrice,
        ...(line.priceHT !== undefined ? { priceHT: line.priceHT } : {}),
        ...(line.stock !== undefined ? { stockAvailable: line.stock } : {}),
      },
      ctx.actor?.sub ?? '',
      ctx.actor,
      ctx.stockReason,
    );
    return { index: line.index, action: 'update', productId: result.data?.id };
  }

  // Two products with one code would make every search and every invoice
  // ambiguous. A code already taken gets the next free one — FB12-2 — rather
  // than stopping the line: suppliers reuse their references across
  // articles, and the shop asked not to fix those by hand.
  const code = freeCode(line.code, ctx.codes);
  const result = await ctx.create.execute(
    {
      name: { fr: line.nameFr, ar: line.nameAr },
      code,
      categoryId: line.categoryId,
      purchasePrice: line.purchasePrice,
      priceHT: line.priceHT,
      taxRate: line.taxRate,
      stockAvailable: line.stock ?? 0,
      aliases: [],
      status: ProductStatus.ACTIVE,
    },
    ctx.actor?.sub ?? '',
    ctx.actor,
  );
  ctx.codes.add(compactCode(code));
  return { index: line.index, action: 'create', productId: result.data?.id, ...(code !== line.code ? { code } : {}) };
}

export const apply = async (event: ExtendedEvent) => {
  const result = await applyImport(pathId(event), event.body as ApplyImportInput, event.user);
  return ok('Import saved', result);
};
