/**
 * The shop assistant's conversation, as it is stored and as the dashboard reads it.
 *
 * Each staff member has one conversation. Every message is its own record, so
 * confirming a card never races with the reply being written next to it.
 */

export type ActionKind = 'sale' | 'payment' | 'client' | 'charge';

/**
 * A card goes proposed → confirming → done, or to cancelled, or to failed. The
 * step through "confirming" is taken with a condition, so two taps on Confirmer
 * — or two tablets — record one sale, not two.
 */
export type ActionStatus = 'proposed' | 'confirming' | 'done' | 'cancelled' | 'failed';

export type ProductName = { fr: string; ar: string };

export type SaleCard = {
  kind: 'sale';
  clientId?: string;
  clientName: string;
  walkIn: boolean;
  lines: { productId: string; code: string; name: ProductName; quantity: number; unitTTC: number; totalTTC: number }[];
  stamp: number;
  total: number;
  paid: boolean;
  method: 'cash' | 'bank_transfer';
};

export type PaymentCard = {
  kind: 'payment';
  clientId: string;
  clientName: string;
  amount: number;
  method: 'cash' | 'bank_transfer' | 'check';
  checkNumber?: string;
  bankName?: string;
  dueDate?: string;
  note?: string;
  /** What the client owed before, and will owe after. Absent when the role cannot see balances. */
  balanceBefore?: number;
  balanceAfter?: number;
};

export type ClientCard = {
  kind: 'client';
  fullName: string;
  phone?: string;
  cin?: string;
  taxId?: string;
  /** Clients already on file that look like this one, so nobody is added twice. */
  similar: { id: string; name: string; phone?: string }[];
};

export type ChargeCard = {
  kind: 'charge';
  date: string;
  amount: number;
  category: 'pay' | 'supplies' | 'transport' | 'rent' | 'utilities' | 'other';
  beneficiary?: string;
  description?: string;
  method: 'cash' | 'bank_transfer' | 'check';
};

export type ActionCard = SaleCard | PaymentCard | ClientCard | ChargeCard;

export type AssistantAction = {
  id: string;
  kind: ActionKind;
  status: ActionStatus;
  /** Exactly what the shop's own endpoint receives once the card is confirmed. */
  request: { path: string; body: Record<string, unknown> };
  card: ActionCard;
  /** What the endpoint answered: the new record, and the number to quote. */
  result?: { id?: string; reference?: string; invoiceNumber?: number };
  error?: string;
  decidedAt?: string;
};

export type TurnUsage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  calls: number;
  /** At the list price, so a month of talking is never a surprise. */
  usd: number;
};

export type ChatMessage = {
  id: string;
  /** ASSISTANT#MSG#<sub>#<time>#<id>: sorts by time within one person's conversation. */
  sk: string;
  sub: string;
  role: 'user' | 'assistant';
  at: string;
  text?: string;
  /** Photo keys in the bucket. */
  images?: string[];
  audio?: { key: string; seconds?: number; transcript?: string; failed?: boolean };
  actions?: AssistantAction[];
  error?: boolean;
  usage?: TurnUsage;
};

export type ThreadState = {
  status: 'idle' | 'thinking';
  turnId?: string;
  turnStartedAt?: string;
  /** Messages before this moment belong to a cleared conversation. */
  clearedAt?: string;
};
