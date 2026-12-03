/**
 * The shop assistant.
 *
 * It answers from the shop's own API, as the person talking, and it never
 * writes: it prepares cards, and a card is carried out once, when confirmed,
 * through the same endpoint the dashboard would call.
 */

// ── The shop's API, as the assistant reaches it ─────────────────────────
type Call = { method: string; path: string; query: Record<string, string>; body?: any; auth?: string };
const calls: Call[] = [];
let routes: Record<string, (call: Call) => { status: number; data?: any; message?: string }> = {};

beforeEach(() => {
  calls.length = 0;
  routes = {};
  (global as any).fetch = jest.fn(async (url: URL, init: any) => {
    const u = new URL(url);
    const call: Call = { method: init.method, path: u.pathname, query: Object.fromEntries(u.searchParams), body: init.body ? JSON.parse(init.body) : undefined, auth: init.headers?.Authorization };
    calls.push(call);
    const route = routes[`${call.method} ${call.path}`];
    const { status, data, message } = route ? route(call) : { status: 404, message: 'Not found' };
    return { ok: status < 400, status, json: async () => ({ data, message }) };
  });
});

// ── Storage, in memory ───────────────────────────────────────────────────
const stored = new Map<string, any>();
let state: any = { status: 'idle' };
jest.mock('@/repositories/AssistantRepository', () => {
  class AssistantRepository {
    static messageKey = (sub: string, at: string, id: string) => `ASSISTANT#MSG#${sub}#${at}#${id}`;
    state = async () => ({ ...state });
    startTurn = async (_sub: string, turnId: string) => {
      if (state.status === 'thinking') return false;
      state = { ...state, status: 'thinking', turnId };
      return true;
    };
    endTurn = async (_sub: string, turnId: string) => {
      if (state.turnId === turnId) state = { ...state, status: 'idle' };
    };
    clear = async () => true;
    put = async (m: any) => void stored.set(m.sk, structuredClone(m));
    findMessage = async (sub: string, sk: string) => (sk.startsWith(`ASSISTANT#MSG#${sub}#`) && stored.has(sk) ? structuredClone(stored.get(sk)) : null);
    recent = async () => [...stored.values()].sort((a, b) => a.sk.localeCompare(b.sk)).map((m) => structuredClone(m));
    setTranscript = async (m: any, t: string | null) => {
      const s = stored.get(m.sk);
      if (t === null) s.audio.failed = true;
      else s.audio.transcript = t;
    };
    moveAction = async (m: any, actionId: string, from: string, to: string, extra: any = {}) => {
      const s = stored.get(m.sk);
      const a = s.actions.find((x: any) => x.id === actionId);
      if (!a || a.status !== from) return false;
      Object.assign(a, { status: to, ...extra });
      return true;
    };
  }
  return { AssistantRepository, STALE_TURN_MS: 300000 };
});
jest.mock('@libs/auth/authorize', () => ({ resolveGrant: jest.fn(async () => ({ isOwner: true, permissions: [], displayName: 'Bilel', roleId: 'owner', roleName: '' })) }));
const invoked: any[] = [];
jest.mock('@aws-sdk/client-lambda', () => ({
  LambdaClient: class { send = async (cmd: any) => invoked.push(JSON.parse(Buffer.from(cmd.input.Payload).toString())); },
  InvokeCommand: class { constructor(public input: any) {} },
}));
jest.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: jest.fn(async (_c: any, cmd: any) => `https://signed/${cmd.input.Key}`) }));

import { runTool, toolParams, tunisianPhone, type ToolContext } from '@libs/assistant/tools';
import { describeAction, runTurn, toClaudeMessages, type TurnDeps, type TurnJob } from '@libs/assistant/turn';
import { contextBlock, SYSTEM_PROMPT } from '@libs/assistant/prompt';
import { act, sendMessage } from '@/functions/ai/assistant';
import { SpeechNotConfiguredError } from '@libs/assistant/listen';

const SUB = '34a8a458-b0b1-70fb-d239-286f9e5dff2c';
const CLIENT = '33333333-3333-4333-8333-333333333333';
const COR60 = '22222222-2222-4222-8222-222222222222';
const api = { base: 'https://api.test', token: 'tok-123' };
let ids = 0;
const ctx = (over: Partial<ToolContext> = {}): ToolContext => ({
  api,
  grant: { isOwner: true, permissions: [] },
  proposals: [],
  today: '2026-12-02',
  newId: () => `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`,
  ...over,
});
const parse = (r: { content: string }) => JSON.parse(r.content);

const corniere = {
  id: COR60,
  code: 'CRD45V4W-S',
  name: { fr: 'Réfrigérateur Condor DF 345 L blanc', ar: 'ثلاجة كوندور 345 لتر' },
  stockAvailable: 12,
  priceHT: 1000,
  priceTTC: 1190,
  discountedPrice: 1150,
  taxRate: 19,
};

beforeEach(() => {
  stored.clear();
  state = { status: 'idle' };
  invoked.length = 0;
});

describe('looking things up, as the person', () => {
  it('reads clients through the API with their own token', async () => {
    routes['GET /clients'] = () => ({ status: 200, data: { items: [{ id: CLIENT, fullName: 'Fathi Salhi', phone: '+21622111333', balance: 1250.5 }], count: 1 } });
    const out = parse(await runTool('search_clients', { query: 'fathi' }, ctx()));
    expect(out.clients).toEqual([{ id: CLIENT, name: 'Fathi Salhi', phone: '+21622111333', balance: 1250.5 }]);
    expect(calls[0]).toMatchObject({ path: '/clients', query: { search: 'fathi', limit: '8' }, auth: 'Bearer tok-123' });
  });

  /** The endpoint decides what a role may see; the assistant passes the refusal on. */
  it('says plainly when the role may not see something', async () => {
    routes['GET /reports/summary'] = () => ({ status: 403, message: 'Not allowed: reports.view_sales' });
    const result = await runTool('sales_summary', {}, ctx());
    expect(result.isError).toBe(true);
    expect(parse(result).error).toContain("role does not allow");
  });

  it('refuses input that does not fit the tool', async () => {
    const result = await runTool('client_account', { clientId: '../../staff' }, ctx());
    expect(result.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });
});

describe('preparing a sale', () => {
  beforeEach(() => {
    routes[`GET /products/${COR60}`] = () => ({ status: 200, data: corniere });
    routes[`GET /clients/${CLIENT}`] = () => ({ status: 200, data: { fullName: 'Fathi Salhi', balance: 100 } });
    routes[`GET /clients/${CLIENT}/prices`] = () => ({ status: 200, data: [] });
    routes['GET /settings'] = () => ({ status: 200, data: { stampTax: 1 } });
  });

  it('prices a sale the way an order does, and writes nothing', async () => {
    const c = ctx();
    const out = parse(await runTool('propose_sale', { clientId: CLIENT, items: [{ productId: COR60, quantity: 2 }], paid: false }, c));
    expect(out.card).toBe('shown');
    const [card] = c.proposals;
    expect(card).toMatchObject({ kind: 'sale', status: 'proposed', request: { path: '/orders/quick-sale', body: { clientId: CLIENT, paid: false, method: 'cash', items: [{ productId: COR60, quantity: 2 }] } } });
    // The promotion price, two fridges, and the stamp.
    expect(card.card).toMatchObject({ kind: 'sale', clientName: 'Fathi Salhi', total: 2301 });
    expect((card.card as any).lines[0]).toMatchObject({ unitTTC: 1150, totalTTC: 2300 });
    expect(calls.every((call) => call.method === 'GET')).toBe(true);
  });

  it("takes the price agreed with the client over the promotion", async () => {
    routes[`GET /clients/${CLIENT}/prices`] = () => ({ status: 200, data: [{ productId: COR60, price: 1100 }] });
    const c = ctx();
    await runTool('propose_sale', { clientId: CLIENT, items: [{ productId: COR60, quantity: 1 }], paid: true }, c);
    expect((c.proposals[0].card as any).lines[0].unitTTC).toBe(1100);
  });

  it('sells only whole pieces, and no more than the stock', async () => {
    expect((await runTool('propose_sale', { items: [{ productId: COR60, quantity: 1.5 }], paid: true }, ctx())).isError).toBe(true);
    const out = await runTool('propose_sale', { items: [{ productId: COR60, quantity: 13 }], paid: true }, ctx());
    expect(out.isError).toBe(true);
    expect(parse(out).error).toContain('Not enough');
  });

  it('will not sell on credit to nobody', async () => {
    const out = await runTool('propose_sale', { items: [{ productId: COR60, quantity: 1 }], paid: false }, ctx());
    expect(parse(out).error).toContain('walk-in');
  });

  it('keeps to what the role may do', async () => {
    const c = ctx({ grant: { isOwner: false, permissions: ['products.view'] } });
    const out = await runTool('propose_sale', { items: [{ productId: COR60, quantity: 1 }], paid: true }, c);
    expect(parse(out).error).toContain('does not allow recording a sale');
    expect(c.proposals).toHaveLength(0);
  });

  it('asks for the number of a cheque', async () => {
    const out = await runTool('propose_payment', { clientId: CLIENT, amount: 500, method: 'check' }, ctx());
    expect(parse(out).error).toContain('cheque needs its number');
  });

  it('shows the balance a payment leaves', async () => {
    const c = ctx();
    await runTool('propose_payment', { clientId: CLIENT, amount: 60, method: 'cash' }, c);
    expect(c.proposals[0].card).toMatchObject({ balanceBefore: 100, balanceAfter: 40 });
  });
});

it('writes Tunisian numbers the one way the client list holds them', () => {
  expect(tunisianPhone('22 111 333')).toBe('+21622111333');
  expect(tunisianPhone('0021622111333')).toBe('+21622111333');
  expect(tunisianPhone('+216 22 111 333')).toBe('+21622111333');
});

it('describes every tool the way the API takes them', () => {
  const params = toolParams();
  expect(params.map((t) => t.name)).toContain('propose_sale');
  const sale = params.find((t) => t.name === 'propose_sale')!;
  expect(sale.input_schema).not.toHaveProperty('$schema');
  // A field with a default is not required of the model.
  expect((sale.input_schema as any).required).not.toContain('method');
});

describe('the conversation sent to Claude', () => {
  const msg = (i: number, over: any) => ({ id: `m${i}`, sk: `ASSISTANT#MSG#${SUB}#2026-12-02T10:0${i}#m${i}`, sub: SUB, at: '', ...over });

  it('alternates, opens with the person, and puts today first in the newest message', async () => {
    const history = [
      msg(0, { role: 'assistant', text: 'orphan' }),
      msg(1, { role: 'user', text: 'قداش يتسالني فتحي؟' }),
      msg(2, { role: 'assistant', text: '1 250,500 DT' }),
      msg(3, { role: 'user', audio: { key: 'a', transcript: 'khalles 500' } }),
      msg(4, { role: 'user', text: 'cash' }),
    ];
    const out = await toClaudeMessages(history as any, '<context>now</context>', async () => new Uint8Array());
    expect(out.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    const last = out[2].content as any[];
    expect(last[0]).toEqual({ type: 'text', text: '<context>now</context>' });
    expect(last[1].text).toContain('automatic transcript');
    expect(last[2].text).toBe('cash');
  });

  it('sends photos only while they are recent', async () => {
    const history = [
      msg(1, { role: 'user', images: ['assistant/x/old.jpg'] }),
      msg(2, { role: 'assistant', text: 'ok' }),
      msg(3, { role: 'user', text: 'a' }),
      msg(4, { role: 'assistant', text: 'b' }),
      msg(5, { role: 'user', images: ['assistant/x/new.jpg'], text: 'w' }),
    ];
    const loaded: string[] = [];
    const out = await toClaudeMessages(history as any, 'c', async (k) => (loaded.push(k), new Uint8Array([1])));
    expect(loaded).toEqual(['assistant/x/new.jpg']);
    expect((out[0].content as any[])[0].text).toContain('no longer attached');
  });

  it('tells Claude what became of each card', () => {
    const line = describeAction({ id: 'a1', kind: 'payment', status: 'done', request: { path: '', body: {} }, card: { kind: 'payment', clientId: CLIENT, clientName: 'Fathi', amount: 500, method: 'cash' }, result: { reference: 'balance now 750 DT' } });
    expect(line).toBe('[card a1 — payment of 500 DT from Fathi (cash) : confirmed, balance now 750 DT]');
  });
});

describe('the prompt', () => {
  it('knows how Tunisians say money', () => {
    expect(SYSTEM_PROMPT).toContain('"خمسين ألف" / "khamsin alf" / "cinquante mille" means 50 dinars');
    expect(SYSTEM_PROMPT).toContain('"مليون" / "malyoun" is 1 000 dinars');
    expect(SYSTEM_PROMPT).toContain('You never write anything yourself');
  });

  it('keeps the date and the person out of the cached prefix', () => {
    const block = contextBlock({ now: new Date('2026-12-02T13:05:00Z'), name: 'Bilel', roleName: '', isOwner: true, abilities: ['record sales'] });
    expect(block).toContain('Bilel (the owner)');
    expect(block).toContain('2026');
    expect(SYSTEM_PROMPT).not.toContain('2026');
  });
});

// ── A whole turn ─────────────────────────────────────────────────────────
describe('a reply', () => {
  const job: TurnJob = { job: 'assistant-turn', sub: SUB, turnId: 't1', messageSk: '', name: 'Bilel', api };
  const userMessage = (over: any = {}) => {
    const m = { id: 'u1', sk: `ASSISTANT#MSG#${SUB}#2026-12-02T10:00:00.000Z#u1`, sub: SUB, role: 'user', at: '2026-12-02T10:00:00.000Z', ...over };
    stored.set(m.sk, m);
    state = { status: 'thinking', turnId: 't1' };
    return { ...job, messageSk: m.sk };
  };
  const usage = { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 5000, cache_creation_input_tokens: 0 };
  const deps = (responses: any[], extra: Partial<TurnDeps> = {}): TurnDeps & { requests: any[] } => {
    const requests: any[] = [];
    let n = 0;
    return {
      requests,
      repo: new (jest.requireMock('@/repositories/AssistantRepository').AssistantRepository)(),
      claude: async () => ({ create: (async (params: any) => (requests.push(structuredClone(params)), responses[n++])) as any }),
      loadObject: async () => new Uint8Array([1, 2]),
      transcribe: jest.fn(async () => ({ text: 'qaddech yetsalni fathi', seconds: 3 })),
      now: () => new Date('2026-12-02T10:00:05.000Z'),
      newId: () => `id-${++ids}`,
      ...extra,
    };
  };

  beforeEach(() => {
    routes['GET /me/permissions'] = () => ({ status: 200, data: { isOwner: true, permissions: [], roleName: 'Propriétaire' } });
    routes['GET /clients'] = () => ({ status: 200, data: { items: [{ id: CLIENT, fullName: 'Fathi Salhi', balance: 1250.5 }], count: 1 } });
  });

  it('looks up, answers, and frees the conversation', async () => {
    const d = deps([
      { stop_reason: 'tool_use', usage, content: [{ type: 'tool_use', id: 'tu1', name: 'search_clients', input: { query: 'Fathi' } }] },
      { stop_reason: 'end_turn', usage, content: [{ type: 'text', text: 'فتحي الصالحي يتسالك 1 250,500 DT' }] },
    ]);
    await runTurn(userMessage({ text: 'قداش يتسالني فتحي؟' }), d);

    const reply = [...stored.values()].find((m) => m.role === 'assistant');
    expect(reply.text).toBe('فتحي الصالحي يتسالك 1 250,500 DT');
    expect(reply.usage).toMatchObject({ calls: 2, input: 2000, output: 400, cacheRead: 10000 });
    expect(state.status).toBe('idle');
    // The tool result went back to Claude, and the cached prefix is marked.
    expect(d.requests[1].messages.at(-1).content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'tu1' });
    expect(d.requests[0]).toMatchObject({ model: 'claude-opus-5-5', thinking: { type: 'adaptive' }, cache_control: { type: 'ephemeral' } });
    expect(d.requests[0].system[0].cache_control).toEqual({ type: 'ephemeral' });
  });

  it('saves the cards it prepared with the reply', async () => {
    routes['GET /charges'] = () => ({ status: 200, data: [] });
    const d = deps([
      { stop_reason: 'tool_use', usage, content: [{ type: 'tool_use', id: 'tu1', name: 'propose_charge', input: { amount: 120, category: 'utilities', description: 'STEG' } }] },
      { stop_reason: 'end_turn', usage, content: [{ type: 'text', text: 'Carte prête : 120 DT STEG.' }] },
    ]);
    await runTurn(userMessage({ text: 'khallast el kahraba 120' }), d);
    const reply = [...stored.values()].find((m) => m.role === 'assistant');
    expect(reply.actions).toHaveLength(1);
    expect(reply.actions[0]).toMatchObject({ kind: 'charge', status: 'proposed', request: { path: '/charges', body: { amount: 120, category: 'utilities', date: '2026-12-02', method: 'cash' } } });
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });

  it('hears a voice note first, and keeps what it heard', async () => {
    const d = deps([{ stop_reason: 'end_turn', usage, content: [{ type: 'text', text: 'ok' }] }]);
    const j = userMessage({ audio: { key: `assistant/${SUB}/n.wav`, seconds: 3 } });
    await runTurn(j, d);
    expect(stored.get(j.messageSk).audio.transcript).toBe('qaddech yetsalni fathi');
    expect(JSON.stringify(d.requests[0].messages)).toContain('qaddech yetsalni fathi');
  });

  it('says so when voice notes are not set up, without calling Claude', async () => {
    const d = deps([], { transcribe: jest.fn(async () => { throw new SpeechNotConfiguredError('x'); }) });
    await runTurn(userMessage({ audio: { key: `assistant/${SUB}/n.wav` } }), d);
    const reply = [...stored.values()].find((m) => m.role === 'assistant');
    expect(reply.text).toContain('pas encore configurés');
    expect(d.requests).toHaveLength(0);
    expect(state.status).toBe('idle');
  });

  it('answers with an apology rather than hang when Claude fails', async () => {
    const d = deps([]);
    d.claude = async () => ({ create: (async () => { throw new Error('overloaded'); }) as any });
    await runTurn(userMessage({ text: 'x' }), d);
    expect([...stored.values()].find((m) => m.role === 'assistant')).toMatchObject({ error: true });
    expect(state.status).toBe('idle');
  });

  it('does nothing for a turn that is no longer the current one', async () => {
    const d = deps([]);
    const j = userMessage({ text: 'x' });
    state = { status: 'thinking', turnId: 'another' };
    await runTurn(j, d);
    expect(d.requests).toHaveLength(0);
  });
});

// ── The routes ───────────────────────────────────────────────────────────
describe('sending and confirming', () => {
  const event = (body: any) => ({ body, user: { sub: SUB }, headers: { authorization: 'Bearer tok-123' }, requestContext: { domainName: 'api.test' } }) as any;
  const context = { functionName: 'omri-api-service-dev-assistant' } as any;

  it('saves the message and starts the reply in the background', async () => {
    const res = await sendMessage(event({ text: 'salam' }), context);
    expect(res.statusCode).toBe(202);
    expect(invoked[0]).toMatchObject({ job: 'assistant-turn', sub: SUB, name: 'Bilel', api: { base: 'https://api.test', token: 'tok-123' } });
  });

  it('refuses a second message while the first is being answered', async () => {
    await sendMessage(event({ text: 'a' }), context);
    const res = await sendMessage(event({ text: 'b' }), context);
    expect(res.statusCode).toBe(409);
  });

  it("refuses someone else's photo", async () => {
    await expect(sendMessage(event({ images: ['assistant/99999999-9999-4999-8999-999999999999/x.jpg'] }), context)).rejects.toThrow('Fichier inconnu');
  });

  const withCard = () => {
    const sk = `ASSISTANT#MSG#${SUB}#2026-12-02T10:00:09.000Z#r1`;
    stored.set(sk, {
      sk, sub: SUB, role: 'assistant', at: '', text: 'Carte prête',
      actions: [{ id: '44444444-4444-4444-8444-444444444444', kind: 'sale', status: 'proposed', request: { path: '/orders/quick-sale', body: { items: [], paid: true } }, card: { kind: 'sale' } }],
    });
    return { sk, actionId: '44444444-4444-4444-8444-444444444444' };
  };

  it('carries a card out once, through the shop endpoint, with the person\'s token', async () => {
    routes['POST /orders/quick-sale'] = () => ({ status: 201, data: { order: { id: 'o1', invoiceNumber: 37, orderNumber: 121 } } });
    const { sk, actionId } = withCard();
    const first = await act(event({ type: 'confirm', messageSk: sk, actionId }));
    const second = await act(event({ type: 'confirm', messageSk: sk, actionId }));

    expect(calls.filter((c) => c.method === 'POST')).toEqual([expect.objectContaining({ path: '/orders/quick-sale', auth: 'Bearer tok-123' })]);
    expect(JSON.parse(first.body).data.actions[0]).toMatchObject({ status: 'done', result: { id: 'o1', invoiceNumber: 37 } });
    expect(second.statusCode).toBe(409);
  });

  it('keeps what the endpoint said when it refuses', async () => {
    routes['POST /orders/quick-sale'] = () => ({ status: 400, message: 'Insufficient stock for CRD45V4W-S' });
    const { sk, actionId } = withCard();
    const res = await act(event({ type: 'confirm', messageSk: sk, actionId }));
    expect(JSON.parse(res.body).data.actions[0]).toMatchObject({ status: 'failed', error: 'Insufficient stock for CRD45V4W-S' });
  });

  it('cancels without calling anything', async () => {
    const { sk, actionId } = withCard();
    await act(event({ type: 'cancel', messageSk: sk, actionId }));
    expect(stored.get(sk).actions[0].status).toBe('cancelled');
    expect(calls).toHaveLength(0);
  });

  it("cannot reach another person's card", async () => {
    const { actionId } = withCard();
    await expect(act(event({ type: 'confirm', messageSk: 'ASSISTANT#MSG#someone-else#x#y', actionId }))).rejects.toThrow('Carte introuvable');
  });
});
