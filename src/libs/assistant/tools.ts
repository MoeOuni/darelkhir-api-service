import type Anthropic from '@anthropic-ai/sdk';
import * as z from 'zod/v4';
import { callApi, type ApiCaller, type ApiResult } from './api';
import type { AssistantAction, ChargeCard, ClientCard, PaymentCard, SaleCard } from './types';
import type { Permission } from '@libs/permissions';

/**
 * What the assistant can do.
 *
 * Lookups read the shop's own endpoints as the person talking, so they bring
 * back what that person may see and nothing more. Operations write nothing:
 * each one checks what it can — the product exists, the shelf holds enough —
 * and leaves a card for the person to confirm.
 */

export type ToolContext = {
  api: ApiCaller;
  grant: { isOwner: boolean; permissions: string[] };
  /** Cards prepared during this turn, saved with the reply. */
  proposals: AssistantAction[];
  /** YYYY-MM-DD in Tunisia. */
  today: string;
  newId: () => string;
};

type ToolDef<S extends z.ZodType> = {
  name: string;
  description: string;
  input: S;
  run: (input: z.output<S>, ctx: ToolContext) => Promise<Record<string, unknown>>;
};

const define = <S extends z.ZodType>(tool: ToolDef<S>) => tool;

const can = (ctx: ToolContext, permission: Permission) => ctx.grant.isOwner || ctx.grant.permissions.includes(permission);

const r3 = (n: number) => Math.round(n * 1000) / 1000;

/** A refused lookup, said so the model can pass it on plainly. */
function failure(result: ApiResult, what: string): Record<string, unknown> {
  if (result.status === 403) return { error: `This person's role does not allow ${what}.` };
  if (result.status === 404) return { error: `Not found: ${what}.` };
  return { error: result.message || `Could not get ${what} (status ${result.status}).` };
}

const notAllowed = (what: string) => ({ error: `This person's role does not allow ${what}. Tell them so; do not prepare a card.` });

const WAITING = 'The card is on screen. Nothing is recorded until the person taps Confirmer — do not say it is done.';

const uuid = z.string().uuid();
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

// ── Lookups ──────────────────────────────────────────────────────────────

const searchClients = define({
  name: 'search_clients',
  description:
    'Find clients by name, part of a name, or phone number. Returns id, name, phone and — when the role may see it — the balance (what the client owes the shop). Try a second spelling if nothing comes back.',
  input: z.object({ query: z.string().min(1).max(80).describe('A name in Latin letters works best, or a phone number.') }),
  run: async ({ query }, ctx) => {
    const res = await callApi(ctx.api, 'GET', '/clients', { query: { search: query, limit: 8 } });
    if (!res.ok) return failure(res, 'seeing clients');
    const items = (res.data?.items ?? []) as any[];
    return {
      clients: items.map((c) => ({
        id: c.id,
        name: c.fullName,
        phone: c.phone,
        balance: c.balance,
        cin: c.cin,
        taxId: c.taxId,
        paperDebtNotEnteredYet: c.hasPaperBalance || undefined,
      })),
      totalMatches: res.data?.count,
    };
  },
});

const clientAccount = define({
  name: 'client_account',
  description:
    "A client's account: what he owes now, what was invoiced and paid, the latest lines of his statement, and the cheques he gave that are not cashed yet.",
  input: z.object({ clientId: uuid }),
  run: async ({ clientId }, ctx) => {
    const res = await callApi(ctx.api, 'GET', `/clients/${clientId}/statement`);
    if (!res.ok) return failure(res, "seeing this client's account");
    const d = res.data ?? {};
    const lines = ((d.lines ?? []) as any[]).slice(-12).map((l) => ({
      date: String(l.date ?? '').slice(0, 10),
      type: l.type,
      reference: l.reference,
      debit: l.debit || undefined,
      credit: l.credit || undefined,
      balanceAfter: l.balance,
    }));
    let heldCheques: unknown;
    if (can(ctx, 'payments.view')) {
      const cheques = await callApi(ctx.api, 'GET', '/payments', { query: { clientId, checkStatus: 'held', limit: 20 } });
      if (cheques.ok) {
        heldCheques = ((cheques.data?.items ?? []) as any[]).map((p) => ({ amount: p.amount, number: p.checkNumber, bank: p.bankName, due: p.dueDate }));
      }
    }
    return {
      client: { name: d.client?.fullName, phone: d.client?.phone, paperDebtNotEnteredYet: d.client?.hasPaperBalance || undefined, note: d.client?.paymentNote },
      balance: d.balance,
      totalInvoiced: d.totalInvoiced,
      totalPaid: d.totalPaid,
      openingBalance: d.openingBalance || undefined,
      lastActivityAt: d.lastActivityAt,
      latestLines: lines,
      heldCheques,
    };
  },
});

const searchProducts = define({
  name: 'search_products',
  description:
    'Find products by French name, brand, model, code or usual name. Returns id, code, names, stock in pieces, and prices (HT and TTC). The purchase price appears only when the role may see it.',
  input: z.object({ query: z.string().min(1).max(80).describe('French words, a brand or a code: "machine condor 8", "tv 43", "CRD45V4W-S".') }),
  run: async ({ query }, ctx) => {
    const res = await callApi(ctx.api, 'GET', '/products', { query: { search: query, limit: 10 } });
    if (!res.ok) return failure(res, 'seeing products');
    const items = (res.data?.items ?? []) as any[];
    return {
      products: items.map((p) => ({
        id: p.id,
        code: p.code,
        name: p.name,
        stock: p.stockAvailable,
        priceHT: p.priceHT,
        priceTTC: p.priceTTC,
        promoPriceTTC: p.discountedPrice,
        purchasePriceHT: p.purchasePrice,
        status: p.status,
      })),
    };
  },
});

const recentOrders = define({
  name: 'recent_orders',
  description: 'The latest orders and sales, newest first, optionally for one client or one status (draft, confirmed, delivered, paid, cancelled).',
  input: z.object({
    clientId: uuid.optional(),
    status: z.string().max(20).optional(),
    limit: z.number().int().min(1).max(20).optional(),
  }),
  run: async ({ clientId, status, limit }, ctx) => {
    const res = await callApi(ctx.api, 'GET', '/orders', { query: { customerId: clientId, status, limit: limit ?? 10 } });
    if (!res.ok) return failure(res, 'seeing orders');
    return {
      orders: ((res.data?.items ?? []) as any[]).map((o) => ({
        id: o.id ?? String(o.sk ?? '').split('#')[1],
        number: o.orderNumber,
        invoice: o.invoiceNumber,
        client: o.clientName,
        date: String(o.createdAt ?? '').slice(0, 16),
        status: o.status,
        total: o.total,
        articles: ((o.items ?? []) as any[]).slice(0, 8).map((i) => `${i.quantity} × ${i.name?.fr ?? i.name ?? ''}`.trim()),
      })),
    };
  },
});

const salesSummary = define({
  name: 'sales_summary',
  description:
    "The shop's figures: sales today, this week and this month (and the margin when the role may see it), best-selling products this month, what clients owe in total, and cash received.",
  input: z.object({}),
  run: async (_input, ctx) => {
    const res = await callApi(ctx.api, 'GET', '/reports/summary');
    if (!res.ok) return failure(res, 'seeing the sales figures');
    const d = res.data ?? {};
    return { today: d.today, week: d.week, month: d.month, topProducts: (d.products ?? []).slice(0, 10), clientDebt: d.debt, cash: d.cash };
  },
});

const financeOverview = define({
  name: 'finance_overview',
  description: "What the shop owes its suppliers (open supplier debts) and the month's finance summary: purchases, charges, cash.",
  input: z.object({}),
  run: async (_input, ctx) => {
    const [summary, debts] = await Promise.all([
      callApi(ctx.api, 'GET', '/finance/summary'),
      callApi(ctx.api, 'GET', '/supplier-debts'),
    ]);
    if (!debts.ok) return failure(debts, 'seeing supplier debts and charges');
    const open = ((debts.data?.items ?? []) as any[]).filter((d) => (d.remaining ?? 0) > 0.0005);
    return {
      summary: summary.ok ? summary.data : undefined,
      openSupplierDebts: open.map((d) => ({ supplier: d.supplierName, reference: d.reference, date: d.date, total: d.total, paid: d.paid, remaining: d.remaining })),
      totalOwedToSuppliers: r3(open.reduce((sum, d) => sum + (d.remaining ?? 0), 0)),
    };
  },
});

// ── Operations: a card each, written by nobody until confirmed ───────────

const proposeSale = define({
  name: 'propose_sale',
  description:
    'Prepare a counter sale for the person to confirm: invoiced at once and taken from stock, paid now or left on the client account. Look the products (and the client, if named) up first to get their ids. Quantities are whole pieces.',
  input: z.object({
    clientId: uuid.optional().describe('Omit for a walk-in buyer (client passager).'),
    items: z
      .array(
        z.object({
          productId: uuid,
          quantity: z.number().int().positive().max(100_000),
        }),
      )
      .min(1)
      .max(30),
    paid: z.boolean().describe('true when paid now; false when it goes on the client account (crédit).'),
    method: z.enum(['cash', 'bank_transfer']).default('cash'),
  }),
  run: async ({ clientId, items, paid, method }, ctx) => {
    if (!can(ctx, 'orders.confirm')) return notAllowed('recording a sale');
    if (!clientId && !paid) return { error: 'A walk-in sale is paid at once. To sell on credit, name the client and look him up first.' };

    const ids = [...new Set(items.map((i) => i.productId))];
    const fetched = await Promise.all(ids.map((id) => callApi(ctx.api, 'GET', `/products/${id}`)));
    const products = new Map<string, any>();
    for (const [i, res] of fetched.entries()) {
      if (!res.ok) return failure(res, `product ${ids[i]}`);
      products.set(ids[i], res.data);
    }

    let clientName = 'Client passager';
    const agreed = new Map<string, number>();
    if (clientId) {
      const [client, prices] = await Promise.all([
        callApi(ctx.api, 'GET', `/clients/${clientId}`),
        callApi(ctx.api, 'GET', `/clients/${clientId}/prices`),
      ]);
      if (!client.ok) return failure(client, 'this client');
      clientName = client.data?.fullName ?? clientName;
      if (prices.ok) for (const row of (prices.data ?? []) as any[]) agreed.set(row.productId, row.price);
    }

    const wanted = new Map<string, number>();
    const lines: SaleCard['lines'] = [];
    for (const item of items) {
      const p = products.get(item.productId);
      wanted.set(item.productId, (wanted.get(item.productId) ?? 0) + item.quantity);
      // As an order prices it: the price agreed with this client, else the promotion, else the catalogue.
      const unitTTC = r3(agreed.get(item.productId) ?? p.discountedPrice ?? p.priceTTC ?? 0);
      lines.push({ productId: item.productId, code: p.code, name: p.name, quantity: item.quantity, unitTTC, totalTTC: r3(unitTTC * item.quantity) });
    }
    for (const [id, quantity] of wanted) {
      const p = products.get(id);
      if (quantity > (p.stockAvailable ?? 0)) {
        return { error: `Not enough ${p.name?.fr ?? p.code} in stock: ${quantity} asked, ${p.stockAvailable ?? 0} available. Tell the person; do not prepare the card.` };
      }
    }

    const settings = await callApi(ctx.api, 'GET', '/settings');
    const stamp = typeof settings.data?.stampTax === 'number' ? settings.data.stampTax : 1;
    const total = r3(lines.reduce((sum, l) => sum + l.totalTTC, 0) + stamp);

    const card: SaleCard = { kind: 'sale', clientId, clientName, walkIn: !clientId, lines, stamp, total, paid, method };
    const action: AssistantAction = {
      id: ctx.newId(),
      kind: 'sale',
      status: 'proposed',
      request: { path: '/orders/quick-sale', body: { items: lines.map((l) => ({ productId: l.productId, quantity: l.quantity })), ...(clientId ? { clientId } : {}), paid, method } },
      card,
    };
    ctx.proposals.push(action);
    return { card: 'shown', client: clientName, lines: lines.map((l) => `${l.quantity} × ${l.code} à ${l.unitTTC} = ${l.totalTTC} DT TTC`), stamp, total, paid, note: WAITING };
  },
});

const proposePayment = define({
  name: 'propose_payment',
  description: 'Prepare a payment received from a client, for the person to confirm. A cheque needs its number; ask for it if it was not given.',
  input: z.object({
    clientId: uuid,
    amount: z.number().positive().max(100_000_000).describe('In dinars.'),
    method: z.enum(['cash', 'bank_transfer', 'check']),
    checkNumber: z.string().max(50).optional(),
    bankName: z.string().max(120).optional(),
    dueDate: day.optional().describe('A cheque\'s date to cash, YYYY-MM-DD.'),
    note: z.string().max(300).optional(),
  }),
  run: async ({ clientId, amount, method, checkNumber, bankName, dueDate, note }, ctx) => {
    if (!can(ctx, 'payments.create')) return notAllowed('recording a payment');
    if (method === 'check' && !checkNumber) return { error: 'A cheque needs its number. Ask for it before preparing the card.' };
    const client = await callApi(ctx.api, 'GET', `/clients/${clientId}`);
    if (!client.ok) return failure(client, 'this client');
    const before = typeof client.data?.balance === 'number' ? client.data.balance : undefined;
    const card: PaymentCard = {
      kind: 'payment',
      clientId,
      clientName: client.data?.fullName ?? '',
      amount: r3(amount),
      method,
      checkNumber,
      bankName,
      dueDate,
      note,
      balanceBefore: before,
      balanceAfter: before === undefined ? undefined : r3(before - amount),
    };
    ctx.proposals.push({
      id: ctx.newId(),
      kind: 'payment',
      status: 'proposed',
      request: { path: '/payments', body: { clientId, amount: r3(amount), method, checkNumber, bankName, dueDate, notes: note } },
      card,
    });
    return { card: 'shown', client: card.clientName, amount: card.amount, balanceBefore: before, balanceAfter: card.balanceAfter, note: WAITING };
  },
});

/** "22 111 333", "0021622111333", "+216 22 111 333": all +21622111333. */
export function tunisianPhone(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const digits = raw.replace(/[^\d+]/g, '').replace(/^00/, '+');
  if (/^\d{8}$/.test(digits)) return `+216${digits}`;
  if (/^216\d{8}$/.test(digits)) return `+${digits}`;
  return digits || undefined;
}

const proposeClient = define({
  name: 'propose_client',
  description: 'Prepare a new client for the person to confirm. Search first: the card lists clients on file that look the same, so nobody is added twice.',
  input: z.object({
    fullName: z.string().min(2).max(120).describe('In Latin letters, spelled the Tunisian way.'),
    phone: z.string().max(25).optional(),
    cin: z.string().max(20).optional(),
    taxId: z.string().max(30).optional().describe('Matricule fiscal, for a business.'),
  }),
  run: async ({ fullName, phone, cin, taxId }, ctx) => {
    if (!can(ctx, 'clients.create')) return notAllowed('adding a client');
    const normalisedPhone = tunisianPhone(phone);
    const searches = [fullName, normalisedPhone?.slice(-8)].filter((s): s is string => !!s);
    const found = await Promise.all(searches.map((search) => callApi(ctx.api, 'GET', '/clients', { query: { search, limit: 5 } })));
    const similar = new Map<string, ClientCard['similar'][number]>();
    for (const res of found) for (const c of (res.data?.items ?? []) as any[]) similar.set(c.id, { id: c.id, name: c.fullName, phone: c.phone });
    const card: ClientCard = { kind: 'client', fullName: fullName.trim(), phone: normalisedPhone, cin, taxId, similar: [...similar.values()].slice(0, 5) };
    ctx.proposals.push({
      id: ctx.newId(),
      kind: 'client',
      status: 'proposed',
      request: { path: '/clients', body: { fullName: card.fullName, phone: normalisedPhone, cin, taxId } },
      card,
    });
    return { card: 'shown', similarClientsOnFile: card.similar, note: card.similar.length ? `${WAITING} Mention the similar clients: it may be one of them.` : WAITING };
  },
});

const proposeCharge = define({
  name: 'propose_charge',
  description: "Prepare a shop expense for the person to confirm: a worker's pay, transport, rent, electricity or water, supplies, other.",
  input: z.object({
    amount: z.number().positive().max(100_000_000).describe('In dinars.'),
    category: z.enum(['pay', 'supplies', 'transport', 'rent', 'utilities', 'other']),
    beneficiary: z.string().max(120).optional().describe('Who received it, when that matters: the worker, the driver.'),
    description: z.string().max(300).optional(),
    method: z.enum(['cash', 'bank_transfer', 'check']).default('cash'),
    date: day.optional().describe('YYYY-MM-DD; today when omitted.'),
  }),
  run: async ({ amount, category, beneficiary, description, method, date }, ctx) => {
    if (!can(ctx, 'finance.record')) return notAllowed('recording a shop expense');
    const card: ChargeCard = { kind: 'charge', date: date ?? ctx.today, amount: r3(amount), category, beneficiary, description, method };
    ctx.proposals.push({
      id: ctx.newId(),
      kind: 'charge',
      status: 'proposed',
      request: { path: '/charges', body: { date: card.date, amount: card.amount, category, beneficiary, description, method } },
      card,
    });
    return { card: 'shown', ...card, note: WAITING };
  },
});

export const TOOLS = [
  searchClients,
  clientAccount,
  searchProducts,
  recentOrders,
  salesSummary,
  financeOverview,
  proposeSale,
  proposePayment,
  proposeClient,
  proposeCharge,
] as ToolDef<z.ZodType>[];

/** The tools as the Messages API takes them. */
export function toolParams(): Anthropic.Tool[] {
  return TOOLS.map((tool) => {
    const { $schema: _ignored, ...schema } = z.toJSONSchema(tool.input, { io: 'input' }) as Record<string, unknown>;
    return { name: tool.name, description: tool.description, input_schema: schema as Anthropic.Tool.InputSchema };
  });
}

/**
 * Runs one tool call. The input is checked against the tool's schema first —
 * it is the model's output, and nothing reaches the shop's API unchecked.
 */
export async function runTool(name: string, input: unknown, ctx: ToolContext): Promise<{ content: string; isError: boolean }> {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return { content: JSON.stringify({ error: `No tool called ${name}.` }), isError: true };
  const parsed = tool.input.safeParse(input);
  if (!parsed.success) return { content: JSON.stringify({ error: 'Invalid input', issues: z.prettifyError(parsed.error) }), isError: true };
  try {
    const out = await tool.run(parsed.data, ctx);
    return { content: JSON.stringify(out), isError: 'error' in out };
  } catch (err) {
    return { content: JSON.stringify({ error: (err as Error).message || 'The tool failed.' }), isError: true };
  }
}

/** The plain English line each permission adds to "Their role lets them". */
export const ABILITIES: Partial<Record<Permission, string>> = {
  'clients.view': 'see clients',
  'payments.view': 'see balances, payments and cheques',
  'products.view': 'see products, stock and prices',
  'products.view_purchase_price': 'see purchase prices',
  'orders.view': 'see orders',
  'reports.view_sales': 'see sales figures',
  'reports.view_margin': 'see margins',
  'finance.view': 'see charges and supplier debts',
  'orders.confirm': 'record sales',
  'payments.create': 'record payments',
  'clients.create': 'add clients',
  'finance.record': 'record shop expenses',
};
