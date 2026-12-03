import { checkTotals, matchProduct, netUnitCostHT, suggestCode } from '@libs/invoice-import';
import { readInvoice, InvoiceReadingError, READER_MODEL, type InvoiceReading } from '@libs/invoice-reading';
import { ApplyImportSchema, StartImportSchema } from '@/schemas/import.schema';

/**
 * Supplier invoices into products.
 *
 * The model reads; everything here is what the shop relies on afterwards:
 * the cost that lands under every margin, the check that the reading adds up,
 * the match to an existing product, and a save that never creates twice.
 */

// ── The stand-ins ────────────────────────────────────────────────────────
const store = new Map<string, any>();
const claims: string[] = [];
jest.mock('@/repositories/InvoiceImportRepository', () => {
  const { InvoiceImportEntity } = jest.requireActual('@/entities/InvoiceImportEntity');
  return {
    InvoiceImportRepository: class {
      findByUuid = async (id: string) => (store.has(id) ? new InvoiceImportEntity(store.get(id)) : null);
      create = async (e: any) => store.set(String(e.sk).split('#')[1], e.valueOf());
      update = async (e: any) => store.set(String(e.sk).split('#')[1], { ...store.get(String(e.sk).split('#')[1]), ...e.valueOf(), ...e.getDirty() });
      claim = async (id: string, from: string[], to: string) => {
        claims.push(`${id}:${to}`);
        if (!from.includes(store.get(id)?.status)) return false;
        store.set(id, { ...store.get(id), status: to });
        return true;
      };
    },
  };
});
const catalogue = [
  { sk: 'PRODUCT#p-fb12', code: 'FB12', name: { fr: 'Fer béton 12 mm', ar: 'حديد 12' }, aliases: ['fer 12'], purchasePrice: 18.5, priceHT: 21.849, stockAvailable: 500 },
];
jest.mock('@/repositories/ProductRepository', () => ({
  ProductRepository: class {
    listEveryProduct = async () => catalogue;
  },
}));
jest.mock('@/repositories/CategoryRepository', () => ({
  CategoryRepository: class {
    listAll = async () => ({ items: [{ sk: 'CATEGORY#c-fer', name: { fr: 'Fer et acier' } }] });
  },
}));
const created: any[] = [];
const updated: any[] = [];
jest.mock('@/functions/products/create/useCase', () => ({
  CreateProductUseCase: class {
    execute = async (data: any) => {
      created.push(data);
      return { data: { id: `new-${created.length}` } };
    };
  },
}));
jest.mock('@/functions/products/update/useCase', () => ({
  UpdateProductUseCase: class {
    execute = async (id: string, data: any, _u: string, _a: any, reason: string) => {
      updated.push({ id, data, reason });
      return { data: { id } };
    };
  },
}));
jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: class {
    send = async () => ({ Body: { transformToByteArray: async () => new Uint8Array([0xff, 0xd8, 0xff]) } });
  },
  GetObjectCommand: class { constructor(public input: any) {} },
  PutObjectCommand: class { constructor(public input: any) {} },
}));
jest.mock('@aws-sdk/client-lambda', () => ({
  LambdaClient: class { send = async () => ({}) },
  InvokeCommand: class { constructor(public input: any) {} },
}));
const reader = jest.fn();
jest.mock('@libs/invoice-reading', () => {
  const actual = jest.requireActual('@libs/invoice-reading');
  return { ...actual, readInvoice: (...args: unknown[]) => reader(...args) };
});
jest.mock('@libs/secrets', () => ({ getJsonSecret: jest.fn(async () => { throw new Error('ResourceNotFoundException'); }) }));

import { applyImport, runRead } from '@/functions/ai/imports';

const line = (over: Partial<InvoiceReading['lines'][number]> = {}): InvoiceReading['lines'][number] => ({
  code: null, designation: 'Fer béton 12 mm', quantity: 100, unitPrice: 20, discountPercent: null,
  vatRate: 19, lineTotal: 2000, nameAr: 'حديد 12 مم', categoryId: null, ...over,
});
const reading = (over: Partial<InvoiceReading> = {}): InvoiceReading => ({
  supplier: { name: 'Ste Fer de Tunisie', invoiceNumber: 'FA-2211', date: '2026-11-28' },
  pricesIncludeVat: false,
  lines: [line()],
  totals: { totalHT: 2000, totalVat: 380, stampDuty: 1, totalTTC: 2381 },
  unreadable: [],
  ...over,
});

beforeEach(() => {
  store.clear(); claims.length = 0; created.length = 0; updated.length = 0; reader.mockReset();
});

// ── What a unit cost ─────────────────────────────────────────────────────
describe('the cost of one unit', () => {
  it('takes the discount off the printed price', () => {
    expect(netUnitCostHT(line({ unitPrice: 20, discountPercent: 5 }), false)).toBe(19);
  });

  it('takes the tax out when the invoice prints prices TTC', () => {
    expect(netUnitCostHT(line({ unitPrice: 23.8, vatRate: 19 }), true)).toBe(20);
  });

  /** A cost of zero would show a 100% margin on everything sold. */
  it('stays unknown when the price could not be read', () => {
    expect(netUnitCostHT(line({ unitPrice: null }), false)).toBeNull();
  });
});

describe('the check against the printed total', () => {
  it('agrees when the lines add up', () => {
    expect(checkTotals(reading())).toMatchObject({ linesHT: 2000, invoiceHT: 2000, ok: true });
  });

  /** A 7 read as a 1 is caught here, before anything is saved. */
  it('disagrees when a figure was misread', () => {
    expect(checkTotals(reading({ lines: [line({ quantity: 10 })] })).ok).toBe(false);
  });

  it('allows the supplier rounding each line', () => {
    expect(checkTotals(reading({ totals: { totalHT: 2000.3, totalVat: null, stampDuty: null, totalTTC: null } })).ok).toBe(true);
  });

  it('cannot tell when a line is missing its quantity or price', () => {
    expect(checkTotals(reading({ lines: [line(), line({ quantity: null })] }))).toMatchObject({ ok: null, incomplete: 1 });
  });
});

// ── Which product a line is ──────────────────────────────────────────────
describe('matching a line to the catalogue', () => {
  const products = [
    { id: 'p8', code: 'FB 8', name: { fr: 'Fer béton 8 mm' } },
    { id: 'p12', code: 'FB12', name: { fr: 'Fer béton 12 mm' }, aliases: ['chabka 20'] },
    { id: 'cim', code: 'CIM42', name: { fr: 'Ciment CPA 42.5' } },
  ];

  it('finds it by code, however the code is spaced or cased', () => {
    expect(matchProduct({ code: 'fb-8', designation: 'x' }, products)).toMatchObject({ productId: 'p8', by: 'code' });
  });

  it("finds it by one of the shop's own words for it", () => {
    expect(matchProduct({ code: null, designation: 'Chabka 20' }, products)).toMatchObject({ productId: 'p12', by: 'alias' });
  });

  it('finds it by name, accents and punctuation aside', () => {
    expect(matchProduct({ code: null, designation: 'FER BETON Ø12 MM' }, products)?.productId).toBe('p12');
  });

  /** Updating the wrong one would put the price of one bar on the other. */
  it('never takes a bar of 12 for a bar of 8', () => {
    expect(matchProduct({ code: null, designation: 'Fer béton 10 mm' }, products)).toBeNull();
  });

  it('leaves a new article unmatched', () => {
    expect(matchProduct({ code: null, designation: 'Brique plâtrière 12 trous' }, products)).toBeNull();
  });

  it('suggests a code for a new article from its initials and numbers', () => {
    expect(suggestCode('Fer béton 12 mm')).toBe('FBM12');
    expect(suggestCode('Ciment')).toBe('C');
  });
});

// ── The request to the model ─────────────────────────────────────────────
describe('reading the pages', () => {
  const { readInvoice: realRead } = jest.requireActual('@libs/invoice-reading') as { readInvoice: typeof readInvoice };
  const fakeClient = (message: any) => {
    const calls: any[] = [];
    return { calls, client: { beta: { messages: { stream: (params: any) => { calls.push(params); return { finalMessage: async () => message }; } } } } as any };
  };

  it('sends every page in order, with the categories to choose from', async () => {
    const { calls, client } = fakeClient({ stop_reason: 'end_turn', parsed_output: reading() });
    const result = await realRead(
      [{ mediaType: 'image/jpeg', data: 'AAA' }, { mediaType: 'application/pdf', data: 'BBB' }],
      [{ id: 'c-fer', name: 'Fer et acier' }],
      client,
    );
    expect(result.supplier.name).toBe('Ste Fer de Tunisie');
    const [params] = calls;
    expect(params.model).toBe(READER_MODEL);
    expect(params.output_config.effort).toBe('medium');
    expect(params.output_config.format.type).toBe('json_schema');
    expect(params.fallbacks).toBe('default');
    const blocks = params.messages[0].content;
    expect(blocks.map((b: any) => b.type)).toEqual(['text', 'image', 'text', 'document', 'text']);
    expect(blocks[1].source).toEqual({ type: 'base64', media_type: 'image/jpeg', data: 'AAA' });
    expect(blocks[4].text).toContain('c-fer: Fer et acier');
  });

  it('says so plainly when the model declines, or the invoice is too long', async () => {
    await expect(realRead([{ mediaType: 'image/jpeg', data: 'A' }], [], fakeClient({ stop_reason: 'refusal' }).client)).rejects.toThrow(InvoiceReadingError);
    await expect(realRead([{ mediaType: 'image/jpeg', data: 'A' }], [], fakeClient({ stop_reason: 'max_tokens' }).client)).rejects.toThrow('trop longue');
  });

  it('names the missing secret when the key has not been set up', async () => {
    process.env.ANTHROPIC_SECRET_NAME = 'omri-api-service/dev/anthropic';
    await expect(realRead([{ mediaType: 'image/jpeg', data: 'A' }], [])).rejects.toThrow('omri-api-service/dev/anthropic');
  });
});

// ── What may be sent ─────────────────────────────────────────────────────
describe('what the dashboard may send', () => {
  it('reads only files this endpoint handed out', () => {
    const file = (key: string) => StartImportSchema.safeParse({ files: [{ key, mediaType: 'image/jpeg' }] }).success;
    expect(file('imports/0f1e2d3c-4b5a-4968-8776-655443322110.jpg')).toBe(true);
    expect(file('uploads/someone/raw')).toBe(false);
    expect(file('imports/../invoices/facture-001.pdf')).toBe(false);
  });

  it('refuses a line decided twice, and a new product without its Arabic name', () => {
    expect(ApplyImportSchema.safeParse({ lines: [{ index: 0, action: 'skip' }, { index: 0, action: 'skip' }] }).success).toBe(false);
    expect(ApplyImportSchema.safeParse({ lines: [{ index: 0, action: 'create', nameFr: 'X', nameAr: '', code: 'X', categoryId: '11111111-1111-4111-8111-111111111111', purchasePrice: 1 }] }).success).toBe(false);
  });
});

// ── The background reading ───────────────────────────────────────────────
describe('the reading in the background', () => {
  const seed = (over: Record<string, unknown> = {}) =>
    store.set('imp', { id: 'INVOICE_IMPORT', sk: 'INVOICE_IMPORT#imp', status: 'reading', files: [{ key: 'imports/a.jpg', mediaType: 'image/jpeg' }], createdAt: '', updatedAt: '', ...over });

  it('keeps the reading with each line matched and the totals checked', async () => {
    seed();
    reader.mockResolvedValue(reading({ lines: [line({ designation: 'Fer 12' }), line({ designation: 'Brique 12 trous', code: 'B12' })] }));
    await runRead({ job: 'read-invoice', id: 'imp' });
    const saved = store.get('imp');
    expect(saved.status).toBe('ready');
    expect(saved.matches).toEqual([
      { productId: 'p-fb12', by: 'alias', score: 1, product: { code: 'FB12', name: { fr: 'Fer béton 12 mm', ar: 'حديد 12' }, purchasePrice: 18.5, priceHT: 21.849, stockAvailable: 500 } },
      null,
    ]);
    expect(saved.totals.ok).toBe(false);
    expect(saved.costs).toEqual([20, 20]);
    expect(saved.codes).toEqual(['F12', 'B12']);
    expect(reader.mock.calls[0][0]).toEqual([{ mediaType: 'image/jpeg', data: Buffer.from([0xff, 0xd8, 0xff]).toString('base64') }]);
    expect(reader.mock.calls[0][1]).toEqual([{ id: 'c-fer', name: 'Fer et acier' }]);
  });

  it('keeps the reason when the reading fails, for the screen to show', async () => {
    seed();
    reader.mockRejectedValue(new InvoiceReadingError('La facture est trop longue pour une seule lecture.'));
    await runRead({ job: 'read-invoice', id: 'imp' });
    expect(store.get('imp')).toMatchObject({ status: 'failed', error: 'La facture est trop longue pour une seule lecture.' });
  });

  it('does not read an import twice', async () => {
    seed({ status: 'ready' });
    await runRead({ job: 'read-invoice', id: 'imp' });
    expect(reader).not.toHaveBeenCalled();
  });
});

// ── Saving ───────────────────────────────────────────────────────────────
describe('saving what the review kept', () => {
  const CAT = '11111111-1111-4111-8111-111111111111';
  const P12 = '22222222-2222-4222-8222-222222222222';
  const seed = (lines = [line(), line({ designation: 'Brique 12 trous' }), line({ designation: 'Transport' })]) =>
    store.set('imp', { id: 'INVOICE_IMPORT', sk: 'INVOICE_IMPORT#imp', status: 'ready', files: [], reading: reading({ lines }), createdAt: '', updatedAt: '' });
  const decisions = (over: any[] = []) => ApplyImportSchema.parse({
    lines: over.length ? over : [
      { index: 0, action: 'update', productId: P12, purchasePrice: 19.5 },
      { index: 1, action: 'create', nameFr: 'Brique 12 trous', nameAr: 'آجر 12', code: 'BP12', categoryId: CAT, purchasePrice: 0.62, stock: 5700 },
      { index: 2, action: 'skip' },
    ],
  });

  it('updates, creates and skips as decided', async () => {
    seed();
    const { summary, import: imp } = await applyImport('imp', decisions());
    expect(summary).toEqual({ created: 1, updated: 1, skipped: 1, failed: 0 });
    expect(imp.status).toBe('applied');
    expect(created[0]).toMatchObject({ name: { fr: 'Brique 12 trous', ar: 'آجر 12' }, code: 'BP12', purchasePrice: 0.62, priceHT: 0, stockAvailable: 5700 });
  });

  /** The quantities on an invoice are what was bought months ago, not what is on the shelf. */
  it('leaves the stock alone unless a count was typed', async () => {
    seed();
    await applyImport('imp', decisions());
    expect(updated[0].data).toEqual({ purchasePrice: 19.5 });
    expect(updated[0].data).not.toHaveProperty('stockAvailable');
  });

  it('says where a counted stock came from', async () => {
    seed();
    await applyImport('imp', decisions([{ index: 0, action: 'update', productId: P12, purchasePrice: 19.5, stock: 340 }]));
    expect(updated[0]).toMatchObject({ data: { purchasePrice: 19.5, stockAvailable: 340 }, reason: 'Facture fournisseur Ste Fer de Tunisie FA-2211' });
  });

  /** Suppliers reuse references; the shop asked for no hand fixing. */
  it('gives a taken code the next free one, and saves every line', async () => {
    seed();
    const result = await applyImport('imp', decisions([
      { index: 0, action: 'create', nameFr: 'Fer 12', nameAr: 'حديد', code: 'fb 12', categoryId: CAT, purchasePrice: 19 },
      { index: 1, action: 'create', nameFr: 'Brique', nameAr: 'آجر', code: 'fb 12', categoryId: CAT, purchasePrice: 0.6 },
    ]));
    expect(result.summary).toMatchObject({ created: 2, failed: 0 });
    expect(created.map((c) => c.code)).toEqual(['fb 12-2', 'fb 12-3']);
    expect(result.import.applied[0].code).toBe('fb 12-2');
    expect(result.import.status).toBe('applied');
  });

  /** A product created twice is two stocks for one article. */
  it('never creates a product twice when sent again after a failed line', async () => {
    seed();
    await applyImport('imp', decisions([
      { index: 0, action: 'create', nameFr: 'Fer 12', nameAr: 'حديد', code: 'FB12-NEW', categoryId: CAT, purchasePrice: 19 },
      { index: 1, action: 'create', nameFr: 'Brique', nameAr: 'آجر', code: 'BP12', categoryId: CAT, purchasePrice: 0.6 },
      { index: 9, action: 'skip' },
    ]));
    const again = await applyImport('imp', decisions([
      { index: 0, action: 'update', productId: P12, purchasePrice: 19 },
      { index: 1, action: 'create', nameFr: 'Brique', nameAr: 'آجر', code: 'BP12', categoryId: CAT, purchasePrice: 0.6 },
    ]));
    // The two lines saved the first time are not saved again.
    expect(created.map((c) => c.code)).toEqual(['FB12-NEW', 'BP12']);
    expect(again.summary).toMatchObject({ failed: 0 });
    expect(again.import.status).toBe('applied');
  });

  it('refuses to save an invoice already saved, or being saved', async () => {
    seed();
    store.set('imp', { ...store.get('imp'), status: 'applied' });
    await expect(applyImport('imp', decisions())).rejects.toThrow('déjà été enregistrée');
    store.set('imp', { ...store.get('imp'), status: 'applying' });
    await expect(applyImport('imp', decisions())).rejects.toThrow("en cours d'enregistrement");
    expect(created).toHaveLength(0);
  });
});
