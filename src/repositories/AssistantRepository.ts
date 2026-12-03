import { GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { DataType } from '@libs/enums';
import { getConfig } from '@libs/config';
import { Repository } from './Repository';
import type { ActionStatus, AssistantAction, ChatMessage, ThreadState } from '@libs/assistant/types';

const PK = DataType.ASSISTANT;
const stateKey = (sub: string) => ({ id: PK, sk: `${PK}#STATE#${sub}` });
const messagePrefix = (sub: string) => `${PK}#MSG#${sub}#`;

/** How long a reply may take before the conversation is considered stuck and freed. */
export const STALE_TURN_MS = 5 * 60 * 1000;

const conditionFailed = (err: unknown) => (err as { name?: string })?.name === 'ConditionalCheckFailedException';

/**
 * The assistant's conversations, in the catalogue table.
 *
 * One small state record per person says whether a reply is being written;
 * each message is a record of its own, keyed by time.
 */
export class AssistantRepository extends Repository<ChatMessage> {
  protected dataType = DataType.ASSISTANT;
  protected tableName = getConfig().catalogTableName;

  /**
   * The table's partition key is called id, so a message's own id is not
   * stored: it is the last part of its sort key.
   */
  protected getEntity(attr: Record<string, any>): ChatMessage {
    const { id: _pk, dataType: _type, ...rest } = attr;
    return { ...rest, id: String(attr.sk).split('#').pop() } as ChatMessage;
  }

  static messageKey(sub: string, at: string, id: string): string {
    return `${messagePrefix(sub)}${at}#${id}`;
  }

  async state(sub: string): Promise<ThreadState> {
    const { Item } = await this.client.send(new GetCommand({ TableName: this.tableName, Key: stateKey(sub) }));
    return { status: (Item?.status as ThreadState['status']) ?? 'idle', turnId: Item?.turnId, turnStartedAt: Item?.turnStartedAt, clearedAt: Item?.clearedAt };
  }

  /**
   * Starts a reply, only if none is being written. A reply stuck for five
   * minutes — the function died, the model never answered — no longer blocks.
   */
  async startTurn(sub: string, turnId: string, now = new Date()): Promise<boolean> {
    try {
      await this.client.send(new UpdateCommand({
        TableName: this.tableName,
        Key: stateKey(sub),
        UpdateExpression: 'SET #status = :thinking, turnId = :turn, turnStartedAt = :now',
        ConditionExpression: 'attribute_not_exists(#status) OR #status = :idle OR turnStartedAt < :stale',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: {
          ':thinking': 'thinking',
          ':idle': 'idle',
          ':turn': turnId,
          ':now': now.toISOString(),
          ':stale': new Date(now.getTime() - STALE_TURN_MS).toISOString(),
        },
      }));
      return true;
    } catch (err) {
      if (conditionFailed(err)) return false;
      throw err;
    }
  }

  /** Ends the reply it started; a later turn that took over is left alone. */
  async endTurn(sub: string, turnId: string): Promise<void> {
    try {
      await this.client.send(new UpdateCommand({
        TableName: this.tableName,
        Key: stateKey(sub),
        UpdateExpression: 'SET #status = :idle REMOVE turnStartedAt',
        ConditionExpression: 'turnId = :turn',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: { ':idle': 'idle', ':turn': turnId },
      }));
    } catch (err) {
      if (!conditionFailed(err)) throw err;
    }
  }

  /** A fresh conversation: what came before stays on record, but is no longer shown or sent. */
  async clear(sub: string, now = new Date()): Promise<boolean> {
    try {
      await this.client.send(new UpdateCommand({
        TableName: this.tableName,
        Key: stateKey(sub),
        UpdateExpression: 'SET clearedAt = :now',
        ConditionExpression: 'attribute_not_exists(#status) OR #status = :idle OR turnStartedAt < :stale',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: { ':now': now.toISOString(), ':idle': 'idle', ':stale': new Date(now.getTime() - STALE_TURN_MS).toISOString() },
      }));
      return true;
    } catch (err) {
      if (conditionFailed(err)) return false;
      throw err;
    }
  }

  async put(message: ChatMessage): Promise<void> {
    const { id: _ownId, ...stored } = message;
    await this.client.send(new PutCommand({ TableName: this.tableName, Item: { ...stored, id: PK, dataType: PK } }));
  }

  async findMessage(sub: string, sk: string): Promise<ChatMessage | null> {
    if (!sk.startsWith(messagePrefix(sub))) return null;
    const { Item } = await this.client.send(new GetCommand({ TableName: this.tableName, Key: { id: PK, sk } }));
    return Item ? this.getEntity(Item) : null;
  }

  /** The latest messages since the conversation was last cleared, oldest first. */
  async recent(sub: string, since: string | undefined, limit: number): Promise<ChatMessage[]> {
    const prefix = messagePrefix(sub);
    const { Items } = await this.client.send(new QueryCommand({
      TableName: this.tableName,
      KeyConditionExpression: 'id = :pk AND sk BETWEEN :from AND :to',
      ExpressionAttributeValues: { ':pk': PK, ':from': `${prefix}${since ?? ''}`, ':to': `${prefix}~` },
      ScanIndexForward: false,
      Limit: limit,
    }));
    return (Items ?? []).map((i) => this.getEntity(i)).reverse();
  }

  async setTranscript(message: ChatMessage, transcript: string | null): Promise<void> {
    await this.client.send(new UpdateCommand({
      TableName: this.tableName,
      Key: { id: PK, sk: message.sk },
      UpdateExpression: transcript === null ? 'SET audio.failed = :yes' : 'SET audio.transcript = :text',
      ExpressionAttributeValues: transcript === null ? { ':yes': true } : { ':text': transcript },
    }));
  }

  /**
   * Moves one card on, only from the status it is expected to be in. The card
   * is found by its position and checked by its id: a message never changes
   * its list of cards once written, so the position holds.
   */
  async moveAction(
    message: ChatMessage,
    actionId: string,
    from: ActionStatus,
    to: ActionStatus,
    extra: Partial<Pick<AssistantAction, 'result' | 'error' | 'decidedAt'>> = {},
  ): Promise<boolean> {
    const index = (message.actions ?? []).findIndex((a) => a.id === actionId);
    if (index < 0) return false;
    const sets = ['#a.#status = :to', ...Object.keys(extra).map((k) => `#a.#${k} = :${k}`)];
    try {
      await this.client.send(new UpdateCommand({
        TableName: this.tableName,
        Key: { id: PK, sk: message.sk },
        UpdateExpression: `SET ${sets.join(', ').replace(/#a\./g, `actions[${index}].`)}`,
        ConditionExpression: `actions[${index}].id = :id AND actions[${index}].#status = :from`,
        ExpressionAttributeNames: { '#status': 'status', ...Object.fromEntries(Object.keys(extra).map((k) => [`#${k}`, k])) },
        ExpressionAttributeValues: {
          ':id': actionId,
          ':from': from,
          ':to': to,
          ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [`:${k}`, v])),
        },
      }));
      return true;
    } catch (err) {
      if (conditionFailed(err)) return false;
      throw err;
    }
  }
}
