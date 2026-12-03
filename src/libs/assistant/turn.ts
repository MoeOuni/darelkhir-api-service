import Anthropic from '@anthropic-ai/sdk';
import { getJsonSecret } from '@libs/secrets';
import { AssistantRepository } from '@/repositories/AssistantRepository';
import { IdGenerator } from '@/utils/IdGenerator';
import { SpeechNotConfiguredError, transcribe } from './listen';
import { callApi, type ApiCaller } from './api';
import { contextBlock, SYSTEM_PROMPT } from './prompt';
import { ABILITIES, runTool, toolParams, type ToolContext } from './tools';
import type { AssistantAction, ChatMessage, TurnUsage } from './types';
import type { Permission } from '@libs/permissions';

/**
 * One reply of the assistant, run in the background.
 *
 * The person's message is already saved. This hears the voice note if there is
 * one, gives the conversation to Claude with the tools, runs the lookups it
 * asks for, and saves its answer with any cards it prepared.
 *
 * Built on the Messages API with the tool loop here, in the shop's own Lambda:
 * every tool is a call to the shop's own API, so there is no sandbox to host
 * and nothing to keep connected between turns.
 */

export const ASSISTANT_MODEL = 'claude-opus-5-5';
/** List prices in USD per million tokens, for the cost line in the logs. */
const PRICE = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 };
/** How many messages of the conversation are sent each turn. */
export const HISTORY = 30;
/** Photos are sent again only while they are this recent; older ones become a note. */
const PHOTO_WINDOW = 4;
/** A turn that needs more lookups than this is stopped rather than left to run up the bill. */
const MAX_STEPS = 10;

export const TURN_JOB = 'assistant-turn';
export type TurnJob = {
  job: typeof TURN_JOB;
  sub: string;
  turnId: string;
  /** The person's message this turn answers. */
  messageSk: string;
  /** Who is talking, for the context line. */
  name: string;
  api: ApiCaller;
};
export const isTurnJob = (event: unknown): event is TurnJob => !!event && typeof event === 'object' && (event as TurnJob).job === TURN_JOB;

type Messages = Pick<Anthropic['messages'], 'create'>;

export type TurnDeps = {
  repo: Pick<AssistantRepository, 'state' | 'recent' | 'put' | 'endTurn' | 'setTranscript'>;
  claude: () => Promise<Messages>;
  loadObject: (key: string) => Promise<Uint8Array>;
  transcribe: typeof transcribe;
  now: () => Date;
  newId: () => string;
};

let client: Anthropic | undefined;

/** The key is read from Secrets Manager when first needed, never at deploy. */
async function claudeMessages(): Promise<Messages> {
  if (!client) {
    const { apiKey, workspaceId } = await getJsonSecret<{ apiKey?: string; workspaceId?: string }>(process.env.ANTHROPIC_SECRET_NAME ?? '');
    if (!apiKey) throw new Error('The AI key is missing');
    client = new Anthropic({
      apiKey,
      timeout: 120_000,
      maxRetries: 2,
      // A key created against a person must say which workspace it belongs to.
      ...(workspaceId ? { defaultHeaders: { 'anthropic-workspace-id': workspaceId } } : {}),
    });
  }
  return client.messages;
}

const IMAGE_TYPE: Record<string, 'image/jpeg' | 'image/png' | 'image/webp'> = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

const SORRY = "Désolé, je n'ai pas pu répondre. Réessayez dans un instant. — سامحني، ما نجمتش نجاوب. عاود بعد شوية.";

/** How a card reads in the conversation sent back to Claude. */
export function describeAction(a: AssistantAction): string {
  const c = a.card;
  const what =
    c.kind === 'sale'
      ? `sale to ${c.clientName}: ${c.lines.map((l) => `${l.quantity} × ${l.code}`).join(', ')}, total ${c.total} DT, ${c.paid ? 'paid' : 'on credit'}`
      : c.kind === 'payment'
        ? `payment of ${c.amount} DT from ${c.clientName} (${c.method})`
        : c.kind === 'client'
          ? `new client ${c.fullName}${c.phone ? ` ${c.phone}` : ''}`
          : `expense of ${c.amount} DT (${c.category}${c.beneficiary ? `, ${c.beneficiary}` : ''})`;
  const status =
    a.status === 'done'
      ? `confirmed${a.result?.reference ? `, ${a.result.reference}` : ''}`
      : a.status === 'cancelled'
        ? 'cancelled by the person'
        : a.status === 'failed'
          ? `failed: ${a.error ?? 'unknown error'}`
          : a.status === 'confirming'
            ? 'being confirmed'
            : 'waiting for the person to confirm';
  return `[card ${a.id} — ${what} : ${status}]`;
}

/**
 * The stored conversation as the Messages API takes it: turns alternate, the
 * first and last are the person's, photos are sent only while recent, and the
 * newest message starts with today's context.
 */
export async function toClaudeMessages(
  history: ChatMessage[],
  context: string,
  loadObject: TurnDeps['loadObject'],
): Promise<Anthropic.MessageParam[]> {
  const turns: { role: 'user' | 'assistant'; content: Anthropic.ContentBlockParam[] }[] = [];

  for (const [i, m] of history.entries()) {
    const blocks: Anthropic.ContentBlockParam[] = [];
    if (m.role === 'user') {
      if (m.images?.length) {
        if (i >= history.length - PHOTO_WINDOW) {
          for (const key of m.images) {
            const type = IMAGE_TYPE[key.split('.').pop()?.toLowerCase() ?? ''];
            if (!type) continue;
            const bytes = await loadObject(key);
            blocks.push({ type: 'image', source: { type: 'base64', media_type: type, data: Buffer.from(bytes).toString('base64') } });
          }
        } else {
          blocks.push({ type: 'text', text: `[${m.images.length} photo(s) sent earlier, no longer attached]` });
        }
      }
      if (m.audio) {
        blocks.push({
          type: 'text',
          text: m.audio.transcript
            ? `[Voice note — automatic transcript, check numbers and names] ${m.audio.transcript}`
            : '[A voice note that could not be heard]',
        });
      }
      if (m.text?.trim()) blocks.push({ type: 'text', text: m.text.trim() });
    } else {
      const text = [m.text?.trim(), ...(m.actions ?? []).map(describeAction)].filter(Boolean).join('\n');
      if (text) blocks.push({ type: 'text', text });
    }
    if (!blocks.length) continue;

    const last = turns[turns.length - 1];
    if (last && last.role === m.role) last.content.push(...blocks);
    else turns.push({ role: m.role, content: blocks });
  }

  while (turns.length && turns[0].role !== 'user') turns.shift();
  const final = turns[turns.length - 1];
  if (!final || final.role !== 'user') throw new Error('The conversation has no message to answer');
  final.content.unshift({ type: 'text', text: context });
  return turns;
}

const tunisDay = (now: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Tunis' }).format(now);

function addUsage(total: TurnUsage, usage: Anthropic.Usage): void {
  total.input += usage.input_tokens ?? 0;
  total.output += usage.output_tokens ?? 0;
  total.cacheRead += usage.cache_read_input_tokens ?? 0;
  total.cacheWrite += usage.cache_creation_input_tokens ?? 0;
  total.calls += 1;
  total.usd =
    Math.round(
      ((total.input * PRICE.input + total.output * PRICE.output + total.cacheRead * PRICE.cacheRead + total.cacheWrite * PRICE.cacheWrite) / 1_000_000) * 10_000,
    ) / 10_000;
}

export async function runTurn(job: TurnJob, deps: TurnDeps): Promise<void> {
  const state = await deps.repo.state(job.sub);
  if (state.status !== 'thinking' || state.turnId !== job.turnId) return;

  const reply = async (text: string, extra: Partial<ChatMessage> = {}) => {
    const at = deps.now().toISOString();
    const id = deps.newId();
    await deps.repo.put({ id, sk: AssistantRepository.messageKey(job.sub, at, id), sub: job.sub, role: 'assistant', at, text, ...extra });
  };

  try {
    const history = await deps.repo.recent(job.sub, state.clearedAt, HISTORY);
    const current = history.find((m) => m.sk === job.messageSk);
    if (!current) throw new Error('The message to answer is gone');

    // ── The voice note, heard first ──
    if (current.audio && current.audio.transcript === undefined && !current.audio.failed) {
      try {
        const audio = await deps.loadObject(current.audio.key);
        const { text } = await deps.transcribe(audio, 'audio/wav', 'note.wav');
        if (!text) {
          await deps.repo.setTranscript(current, '');
          await reply("Je n'ai rien entendu dans ce message vocal. — ما سمعت شي في الميساج الصوتي.");
          return;
        }
        await deps.repo.setTranscript(current, text);
        current.audio.transcript = text;
      } catch (err) {
        await deps.repo.setTranscript(current, null);
        await reply(
          err instanceof SpeechNotConfiguredError
            ? "Les messages vocaux ne sont pas encore configurés : écrivez votre message pour l'instant. — الميساجات الصوتية مازالت ما تخدمش، اكتب الميساج."
            : "Je n'ai pas pu écouter ce message vocal. Réessayez ou écrivez-le. — ما نجمتش نسمع الميساج الصوتي، عاود ولا اكتبو.",
          { error: true },
        );
        console.error(JSON.stringify({ level: 'ERROR', message: 'Voice note not heard', err: String(err) }));
        return;
      }
    }

    // ── Who is talking, and what their role lets them do ──
    const me = await callApi<{ isOwner: boolean; permissions: string[]; roleName: string }>(job.api, 'GET', '/me/permissions');
    const grant = { isOwner: !!me.data?.isOwner, permissions: me.data?.permissions ?? [] };
    const abilities = Object.entries(ABILITIES)
      .filter(([permission]) => grant.isOwner || grant.permissions.includes(permission as Permission))
      .map(([, line]) => line as string);
    const now = deps.now();
    const context = contextBlock({ now, name: job.name, roleName: me.data?.roleName ?? '', isOwner: grant.isOwner, abilities });

    const messages = await toClaudeMessages(history, context, deps.loadObject);
    const ctx: ToolContext = { api: job.api, grant, proposals: [], today: tunisDay(now), newId: deps.newId };
    const usage: TurnUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0, usd: 0 };
    const claude = await deps.claude();
    const tools = toolParams();

    let text = '';
    let finished = false;
    for (let step = 0; step < MAX_STEPS; step++) {
      const response = await claude.create({
        model: ASSISTANT_MODEL,
        max_tokens: 8000,
        // Instructions and tools never change: one cached prefix for every
        // turn of every person. The conversation's tail is cached as it grows.
        system: [{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }],
        tools,
        messages,
        thinking: { type: 'adaptive' },
        output_config: { effort: 'medium' },
        cache_control: { type: 'ephemeral' },
      });
      addUsage(usage, response.usage);
      text = response.content
        .filter((b): b is Anthropic.TextBlock => b.type === 'text')
        .map((b) => b.text)
        .join('\n')
        .trim();

      if (response.stop_reason === 'tool_use') {
        const uses = response.content.filter((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use');
        messages.push({ role: 'assistant', content: response.content });
        const results: Anthropic.ToolResultBlockParam[] = [];
        for (const use of uses) {
          const result = await runTool(use.name, use.input, ctx);
          results.push({ type: 'tool_result', tool_use_id: use.id, content: result.content, ...(result.isError ? { is_error: true } : {}) });
        }
        messages.push({ role: 'user', content: results });
        continue;
      }
      if (response.stop_reason === 'refusal' && !text) text = 'Je ne peux pas répondre à cette demande. — ما نجمش نجاوب على هذا.';
      finished = true;
      break;
    }
    if (!finished) text = "J'ai dû m'arrêter : la question demandait trop de recherches. Posez-la autrement, plus précisément. — وقفت، السؤال طلب برشا بحث. عاود اسأل بطريقة أوضح.";
    if (!text && !ctx.proposals.length) text = "Je n'ai pas compris. Pouvez-vous reformuler ? — ما فهمتش، تنجم تعاود؟";

    await reply(text, { ...(ctx.proposals.length ? { actions: ctx.proposals } : {}), usage });
    console.log(JSON.stringify({ level: 'INFO', message: 'Assistant turn', sub: job.sub, cards: ctx.proposals.map((a) => a.kind), ...usage }));
  } catch (err) {
    console.error(JSON.stringify({ level: 'ERROR', message: 'Assistant turn failed', err: String(err), stack: (err as Error)?.stack }));
    await reply(SORRY, { error: true }).catch(() => undefined);
  } finally {
    await deps.repo.endTurn(job.sub, job.turnId);
  }
}

export const defaultTurnDeps = (loadObject: TurnDeps['loadObject']): TurnDeps => ({
  repo: new AssistantRepository(),
  claude: claudeMessages,
  loadObject,
  transcribe,
  now: () => new Date(),
  newId: () => IdGenerator.generate(),
});
