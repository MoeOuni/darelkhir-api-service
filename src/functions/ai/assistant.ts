import { Context } from 'aws-lambda';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { ExtendedEvent } from '@libs/middleware';
import { getConfig } from '@libs/config';
import { AuthorizationError, NotFoundError, ValidationError } from '@libs/errors';
import { resolveGrant } from '@libs/auth/authorize';
import { IdGenerator } from '@/utils/IdGenerator';
import { AssistantRepository, STALE_TURN_MS } from '@/repositories/AssistantRepository';
import { callApi, type ApiCaller } from '@libs/assistant/api';
import { TURN_JOB, type TurnJob } from '@libs/assistant/turn';
import type { AssistantAction, ChatMessage } from '@libs/assistant/types';
import type { AssistantActionInput, SendAssistantMessageInput } from '@/schemas/assistant.schema';

/**
 * The shop assistant.
 *
 * The dashboard sends a message — typed, a photo, a voice note — and polls the
 * conversation; the reply is written in the background, in this same function,
 * because a model that looks several things up takes longer than the API
 * gateway's thirty seconds.
 *
 * The assistant never writes. It prepares cards; a card is carried out here,
 * when the person taps Confirmer, by calling the shop's own endpoint with their
 * own token — the same permission check, validation and journal entry as if
 * they had done it by hand.
 */

const s3 = new S3Client({});
const lambda = new LambdaClient({});
const repo = () => new AssistantRepository();

const ok = (message: string, data: unknown, statusCode = 200) => ({ statusCode, body: JSON.stringify({ message, data }) });
const conflict = (message: string) => ({ statusCode: 409, body: JSON.stringify({ message }) });

export async function loadObject(key: string): Promise<Uint8Array> {
  const object = await s3.send(new GetObjectCommand({ Bucket: getConfig().s3BucketName, Key: key }));
  return object.Body!.transformToByteArray();
}

const sign = (key: string) => getSignedUrl(s3, new GetObjectCommand({ Bucket: getConfig().s3BucketName, Key: key }), { expiresIn: 3600 });

/** Photos and voice notes come back with links the dashboard can show and play. */
async function withLinks(message: ChatMessage) {
  const { sub: _sub, ...rest } = message;
  return {
    ...rest,
    imageUrls: message.images?.length ? await Promise.all(message.images.map(sign)) : undefined,
    audioUrl: message.audio ? await sign(message.audio.key) : undefined,
  };
}

/** The shop's API as this person: its address, from the request itself, and their token. */
export function callerOf(event: ExtendedEvent): ApiCaller {
  const header = event.headers?.authorization ?? event.headers?.Authorization ?? '';
  const domain = (event.requestContext as { domainName?: string } | undefined)?.domainName;
  if (!domain) throw new ValidationError('Unknown API address');
  return { base: `https://${domain}`, token: header.replace(/^Bearer\s+/i, '') };
}

/** Anyone on the staff with a role; an account switched off or without one has nothing to ask about. */
export async function staffGrant(event: ExtendedEvent) {
  const grant = await resolveGrant(event.user!);
  if (!grant.isOwner && grant.permissions.length === 0) throw new AuthorizationError("Ce compte n'a pas accès à l'assistant");
  return grant;
}

const ownKey = (sub: string, key: string) => key.startsWith(`assistant/${sub}/`);

// ── A message, and the reply it starts ───────────────────────────────────
export const sendMessage = async (event: ExtendedEvent, context: Context) => {
  const grant = await staffGrant(event);
  const sub = event.user!.sub;
  const input = event.body as SendAssistantMessageInput;
  const keys = [...(input.images ?? []), ...(input.audio ? [input.audio.key] : [])];
  if (keys.some((key) => !ownKey(sub, key))) throw new ValidationError('Fichier inconnu');

  const turnId = IdGenerator.generate();
  if (!(await repo().startTurn(sub, turnId))) return conflict("L'assistant répond encore au message précédent.");

  const at = new Date().toISOString();
  const id = IdGenerator.generate();
  const message: ChatMessage = {
    id,
    sk: AssistantRepository.messageKey(sub, at, id),
    sub,
    role: 'user',
    at,
    ...(input.text ? { text: input.text } : {}),
    ...(input.images?.length ? { images: input.images } : {}),
    ...(input.audio ? { audio: { key: input.audio.key, seconds: input.audio.seconds } } : {}),
  };

  try {
    await repo().put(message);
    const job: TurnJob = { job: TURN_JOB, sub, turnId, messageSk: message.sk, name: grant.displayName, api: callerOf(event) };
    await lambda.send(new InvokeCommand({ FunctionName: context.functionName, InvocationType: 'Event', Payload: Buffer.from(JSON.stringify(job)) }));
  } catch (err) {
    await repo().endTurn(sub, turnId);
    throw err;
  }
  return ok('Message sent', { status: 'thinking', message: await withLinks(message) }, 202);
};

// ── The conversation, polled while a reply is being written ─────────────
export const getThread = async (event: ExtendedEvent) => {
  await staffGrant(event);
  const sub = event.user!.sub;
  const state = await repo().state(sub);
  const stuck = state.status === 'thinking' && (!state.turnStartedAt || Date.now() - Date.parse(state.turnStartedAt) > STALE_TURN_MS);
  const messages = await repo().recent(sub, state.clearedAt, 60);
  return ok('Conversation', { status: stuck ? 'idle' : state.status, messages: await Promise.all(messages.map(withLinks)) });
};

/** The number to quote once a card is carried out. */
function resultOf(action: AssistantAction, data: any): AssistantAction['result'] {
  if (action.kind === 'sale') {
    const order = data?.order ?? {};
    return { id: order.id, invoiceNumber: order.invoiceNumber, reference: order.invoiceNumber ? `invoice ${order.invoiceNumber}` : `order ${order.orderNumber ?? ''}`.trim() };
  }
  if (action.kind === 'payment') {
    const balance = data?.clientBalance?.balance;
    return { id: data?.id, reference: typeof balance === 'number' ? `balance now ${balance} DT` : undefined };
  }
  return { id: data?.id };
}

// ── Confirming or cancelling a card, or starting afresh ─────────────────
export const act = async (event: ExtendedEvent) => {
  await staffGrant(event);
  const sub = event.user!.sub;
  const input = event.body as AssistantActionInput;
  const repository = repo();

  if (input.type === 'clear') {
    if (!(await repository.clear(sub))) return conflict("Attendez la fin de la réponse avant d'effacer la conversation.");
    return ok('Conversation cleared', { cleared: true });
  }

  const message = await repository.findMessage(sub, input.messageSk);
  const action = message?.actions?.find((a) => a.id === input.actionId);
  if (!message || !action) throw new NotFoundError('Carte introuvable');
  const decidedAt = new Date().toISOString();

  if (input.type === 'cancel') {
    if (!(await repository.moveAction(message, action.id, 'proposed', 'cancelled', { decidedAt }))) return conflict('Cette carte a déjà été traitée.');
  } else {
    // The condition lets one confirmation through: a second tap finds the card
    // no longer "proposed" and records nothing.
    if (!(await repository.moveAction(message, action.id, 'proposed', 'confirming'))) return conflict('Cette carte a déjà été traitée.');
    const res = await callApi(callerOf(event), 'POST', action.request.path, { body: action.request.body });
    if (res.ok) {
      await repository.moveAction(message, action.id, 'confirming', 'done', { result: resultOf(action, res.data), decidedAt });
    } else {
      // A refusal is final for this card: the person asks again with the change.
      const error = res.status === 403 ? "Votre compte n'a pas le droit de faire cette opération." : res.message || `Erreur ${res.status}`;
      await repository.moveAction(message, action.id, 'confirming', 'failed', { error, decidedAt });
    }
  }

  const updated = await repository.findMessage(sub, message.sk);
  return ok('Card updated', await withLinks(updated!));
};
