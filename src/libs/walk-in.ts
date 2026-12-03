import { DataType } from '@libs/enums';
import { ClientEntity } from '@/entities/ClientEntity';
import type { ClientRepository } from '@/repositories/ClientRepository';

/** The walk-in account: one fixed record, made the first time it is needed. */
export const WALK_IN_CLIENT_ID = '00000000-0000-4000-8000-00000000c0de';

export async function walkInClient(clients: ClientRepository): Promise<ClientEntity> {
  const existing = await clients.findByUuid(WALK_IN_CLIENT_ID);
  if (existing) return existing;
  const now = new Date().toISOString();
  const entity = new ClientEntity({
    id: DataType.CLIENT,
    sk: `${DataType.CLIENT}#${WALK_IN_CLIENT_ID}`,
    dataType: DataType.CLIENT,
    fullName: 'Client passager',
    addresses: [],
    createdAt: now,
    updatedAt: now,
  });
  await clients.create(entity);
  return entity;
}
