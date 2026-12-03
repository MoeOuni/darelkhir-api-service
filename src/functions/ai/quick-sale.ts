import { z } from 'zod';
import { ExtendedEvent } from '@libs/middleware';
import { DataType, OrderStatus, PaymentType } from '@libs/enums';
import { NotFoundError } from '@libs/errors';
import { recalculateClientBalance } from '@libs/balance';
import type { AuthUser } from '@libs/interfaces';
import { IdGenerator } from '@/utils/IdGenerator';
import { ClientEntity } from '@/entities/ClientEntity';
import { PaymentEntity } from '@/entities/PaymentEntity';
import { ClientRepository } from '@/repositories/ClientRepository';
import { OrderRepository } from '@/repositories/OrderRepository';
import { PaymentRepository } from '@/repositories/PaymentRepository';
import { ProductRepository } from '@/repositories/ProductRepository';
import { TransporterRepository } from '@/repositories/TransporterRepository';
import { CreateOrderUseCase } from '@/functions/orders/create/useCase';
import { UpdateOrderUseCase } from '@/functions/orders/update/useCase';
import { walkInClient, WALK_IN_CLIENT_ID } from '@libs/walk-in';

/**
 * A sale at the counter, in one step.
 *
 * Someone walks in, takes three bags of cement and ten bars, pays and leaves.
 * The full order form asks who he is, where it goes and who drives it; none of
 * that exists here. So the goods are all that is asked for: the order goes to
 * the shop's walk-in account, its invoice is issued at once — a sale only
 * counts in the figures once invoiced — and, unless told otherwise, it is
 * marked paid in cash so the walk-in account never owes anything.
 *
 * Each step is the one the full form takes, so stock, prices, units and the
 * journal behave exactly as for any other order.
 */

export { walkInClient, WALK_IN_CLIENT_ID };

export const QuickSaleSchema = z.object({
  // Whole pieces: the shop sells appliances, not kilos.
  items: z.array(z.object({ productId: z.string().uuid(), quantity: z.number().int().positive() })).min(1).max(100),
  /** A known client instead of the walk-in account, when the buyer is one. */
  clientId: z.string().uuid().optional(),
  /** Paid on the spot. False leaves it owed by the client. */
  paid: z.boolean().default(true),
  method: z.enum([PaymentType.CASH, PaymentType.BANK_TRANSFER]).default(PaymentType.CASH),
});
export type QuickSaleInput = z.infer<typeof QuickSaleSchema>;

export async function quickSale(input: QuickSaleInput, actor: AuthUser) {
  const clients = new ClientRepository();
  const orders = new OrderRepository();
  const products = new ProductRepository();
  const payments = new PaymentRepository();

  let client: ClientEntity | null;
  if (input.clientId) {
    client = await clients.findByUuid(input.clientId);
    if (!client) throw new NotFoundError(`Client not found: ${input.clientId}`);
  } else {
    client = await walkInClient(clients);
  }
  const clientId = String(client.sk).split('#')[1];

  // 1. The order, priced and taken off the shelf like any other.
  const created = await new CreateOrderUseCase(orders, products, clients).execute(
    {
      clientId,
      items: input.items,
      // Carried away at the counter: no delivery address to ask for.
      shippingAddress: client.addresses?.[0] ?? { street: 'Vente au comptoir' },
    } as never,
    actor.sub,
    true,
    actor,
  );
  const orderId = String(created.data!.id);

  // 2. Its invoice, numbered now.
  const confirmed = await new UpdateOrderUseCase(orders, products, new TransporterRepository(), clients).execute(
    orderId,
    { status: OrderStatus.CONFIRMED } as never,
    actor.sub,
    actor,
  );
  const order = confirmed.data as { total: number; invoiceNumber?: number; orderNumber: number };

  // 3. The money, when it changed hands.
  let payment: Record<string, unknown> | undefined;
  if (input.paid && order.total > 0) {
    const uuid = IdGenerator.generate();
    const now = new Date().toISOString();
    const entity = new PaymentEntity({
      id: DataType.PAYMENT,
      sk: `${DataType.PAYMENT}#${uuid}`,
      dataType: DataType.PAYMENT,
      clientId,
      amount: order.total,
      method: input.method,
      paidAt: now,
      orderId,
      notes: 'Vente rapide',
      recordedBy: actor.sub,
      createdAt: now,
      updatedAt: now,
    });
    await payments.create(entity);
    await recalculateClientBalance(clientId, orders, clients, payments);
    payment = { ...entity.toPublicDTO(), id: uuid };
  }

  return { order: confirmed.data, payment };
}

export const quickSaleRoute = async (event: ExtendedEvent) => {
  const result = await quickSale(event.body as QuickSaleInput, event.user as AuthUser);
  return { statusCode: 201, body: JSON.stringify({ message: 'Sale recorded', data: result }) };
};
