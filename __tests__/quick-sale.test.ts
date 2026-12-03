/**
 * A sale at the counter, in one step.
 *
 * The goods are all that is asked for. The order goes to the walk-in account,
 * is invoiced at once — a sale counts in the figures only once invoiced — and
 * is paid in cash unless said otherwise, so the walk-in account owes nothing.
 */
const clients = new Map<string, any>();
const steps: string[] = [];
const payments: any[] = [];

jest.mock('@/repositories/ClientRepository', () => ({
  ClientRepository: class {
    findByUuid = async (id: string) => clients.get(id) ?? null;
    create = async (e: any) => { steps.push('walk-in created'); clients.set(String(e.sk).split('#')[1], e); };
  },
}));
jest.mock('@/repositories/OrderRepository', () => ({ OrderRepository: class {} }));
jest.mock('@/repositories/ProductRepository', () => ({ ProductRepository: class {} }));
jest.mock('@/repositories/TransporterRepository', () => ({ TransporterRepository: class {} }));
jest.mock('@/repositories/PaymentRepository', () => ({
  PaymentRepository: class {
    create = async (e: any) => { steps.push('paid'); payments.push(e.valueOf()); };
  },
}));
const created: any[] = [];
jest.mock('@/functions/orders/create/useCase', () => ({
  CreateOrderUseCase: class {
    execute = async (data: any) => { steps.push('order'); created.push(data); return { success: true, data: { id: 'order-1' } }; };
  },
}));
jest.mock('@/functions/orders/update/useCase', () => ({
  UpdateOrderUseCase: class {
    execute = async (id: string, data: any) => {
      steps.push(`confirm ${id} ${data.status}`);
      return { success: true, data: { id, status: 'confirmed', invoiceNumber: 7, orderNumber: 12, total: 59.5 } };
    };
  },
}));
jest.mock('@libs/balance', () => ({ recalculateClientBalance: jest.fn(async () => { steps.push('balance'); }) }));

import { quickSale, QuickSaleSchema, WALK_IN_CLIENT_ID } from '@/functions/ai/quick-sale';

const actor = { sub: 'staff-1', name: 'Bilel' } as any;
const sale = (over: Record<string, unknown> = {}) =>
  QuickSaleSchema.parse({ items: [{ productId: '22222222-2222-4222-8222-222222222222', quantity: 1 }], ...over });

beforeEach(() => { clients.clear(); steps.length = 0; payments.length = 0; created.length = 0; });

describe('a counter sale', () => {
  it('orders, invoices and takes the cash, in that order', async () => {
    const result = await quickSale(sale(), actor);
    expect(steps).toEqual(['walk-in created', 'order', 'confirm order-1 confirmed', 'paid', 'balance']);
    expect(result.order).toMatchObject({ invoiceNumber: 7 });
    expect(payments[0]).toMatchObject({ clientId: WALK_IN_CLIENT_ID, amount: 59.5, method: 'cash', orderId: 'order-1' });
  });

  it('goes to the walk-in account, with no address to ask for', async () => {
    await quickSale(sale(), actor);
    expect(created[0]).toMatchObject({ clientId: WALK_IN_CLIENT_ID, shippingAddress: { street: 'Vente au comptoir' } });
    expect(created[0].items).toEqual([{ productId: '22222222-2222-4222-8222-222222222222', quantity: 1 }]);
    expect(clients.get(WALK_IN_CLIENT_ID).fullName).toBe('Client passager');
  });

  it('makes the walk-in account once, and reuses it', async () => {
    await quickSale(sale(), actor);
    await quickSale(sale(), actor);
    expect(steps.filter((s) => s === 'walk-in created')).toHaveLength(1);
  });

  it('leaves it owed when it was not paid', async () => {
    await quickSale(sale({ paid: false }), actor);
    expect(steps).not.toContain('paid');
  });

  it('can go to a known client instead', async () => {
    clients.set('33333333-3333-4333-8333-333333333333', { sk: 'CLIENT#33333333-3333-4333-8333-333333333333', fullName: 'Hédi', addresses: [{ street: 'Cité Ennour' }] });
    await quickSale(sale({ clientId: '33333333-3333-4333-8333-333333333333' }), actor);
    expect(created[0]).toMatchObject({ clientId: '33333333-3333-4333-8333-333333333333', shippingAddress: { street: 'Cité Ennour' } });
    await expect(quickSale(sale({ clientId: '44444444-4444-4444-8444-444444444444' }), actor)).rejects.toThrow('Client not found');
  });

  /** A cheque needs its number and due date: that is the full payment form's job. */
  it('takes cash or a transfer, not a cheque', () => {
    expect(QuickSaleSchema.safeParse({ items: sale().items, method: 'check' }).success).toBe(false);
    expect(QuickSaleSchema.safeParse({ items: [] }).success).toBe(false);
  });
});
