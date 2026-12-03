/**
 * The shop's own API, called as the person talking to the assistant.
 *
 * Every lookup and every confirmed operation goes through the endpoints the
 * dashboard uses, with that person's own token. So the assistant sees exactly
 * what their role lets them see — a counter worker's assistant gets no purchase
 * price and no margin, because the endpoint leaves them out — and an operation
 * is checked, validated and written to the journal as if it were done by hand.
 */

export type ApiCaller = {
  /** https://<api host>, taken from the request the person made. */
  base: string;
  /** Their access token, exactly as the dashboard sent it. */
  token: string;
};

export type ApiResult<T = any> = { ok: boolean; status: number; data?: T; message?: string };

type Query = Record<string, string | number | boolean | undefined>;

export async function callApi<T = any>(
  caller: ApiCaller,
  method: 'GET' | 'POST',
  path: string,
  options: { query?: Query; body?: unknown } = {},
): Promise<ApiResult<T>> {
  const url = new URL(path, caller.base);
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value !== undefined && value !== '') url.searchParams.set(key, String(value));
  }
  try {
    const response = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${caller.token}`, 'Content-Type': 'application/json' },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: AbortSignal.timeout(25_000),
    });
    let json: { data?: T; message?: string } | null = null;
    try {
      json = (await response.json()) as { data?: T; message?: string };
    } catch {
      json = null;
    }
    return { ok: response.ok, status: response.status, data: json?.data, message: json?.message };
  } catch (err) {
    return { ok: false, status: 0, message: `Le serveur n'a pas répondu (${(err as Error).name})` };
  }
}
