// V-LLM through VitaCode. V-LLM takes an SSO access token that lasts about 9 hours. A VitaCode server on this computer,
// started with a fixed password, hands out a fresh one from its own SSO session (`POST /auth/sso/refresh`), so the
// extension never stores a token, only that server's password.

/** V-LLM's chat-completions endpoint. VitaCode's provider route was not used: it answers depending on loaded locations. */
export const VLLM_BASE_URL = 'https://api.vita-uat.vsf.services/suite/ai/code/v1';

export const VITACODE_DEFAULT_ADDRESS = 'http://127.0.0.1:47100';

/** A token is refreshed when less than this is left of it. */
const REFRESH_MARGIN_MS = 300_000;

/** What V-LLM's gateway is made to say instead of its HTML page when it refuses a request. */
export const GATEWAY_REFUSED =
  "V-LLM's gateway refused the request. Pages on localhost or a private address can't be sent to V-LLM.";

export type VitacodeErrorCode = 'vitacode-unreachable' | 'vitacode-password' | 'vitacode-signin';

const MESSAGES: Record<VitacodeErrorCode, (address: string) => string> = {
  'vitacode-unreachable': address => `Can't reach VitaCode at ${address}. Start its service.`,
  'vitacode-password': () => 'VitaCode refused the password.',
  'vitacode-signin': () => 'VitaCode is signed out of V-LLM. Run `vitacode login`.',
};

/** A problem with the VitaCode server, in English for a run; Settings shows its `code` in the UI language. */
export class VitacodeError extends Error {
  readonly code: VitacodeErrorCode;
  readonly status?: number;
  /** Read by Settings like a list error's: VitaCode's refusals are never the browser's origin. */
  readonly originRefused = false;
  constructor(code: VitacodeErrorCode, address: string, status?: number) {
    super(MESSAGES[code](address));
    this.name = 'VitacodeError';
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

/** The global fetch, looked up at each call as the SDK does when it is given none. */
const globalFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);

/** Asks VitaCode for a fresh access token. An `expires_at` in seconds is read as milliseconds. */
export async function vitacodeToken(
  address: string,
  password: string,
  fetchFn: typeof fetch = globalFetch,
): Promise<{ token: string; expiresAt: number }> {
  const server = address.trim().replace(/\/+$/, '');
  let response: Response;
  try {
    response = await fetchFn(`${server}/auth/sso/refresh`, {
      method: 'POST',
      headers: { authorization: `Basic ${btoa(`opencode:${password}`)}` },
    });
  } catch {
    throw new VitacodeError('vitacode-unreachable', server);
  }
  if (response.status === 401) throw new VitacodeError('vitacode-password', server, 401);
  if (!response.ok) throw new VitacodeError('vitacode-signin', server, response.status);
  const body = (await response.json().catch(() => null)) as { access_token?: unknown; expires_at?: unknown } | null;
  if (typeof body?.access_token !== 'string' || !body.access_token) throw new VitacodeError('vitacode-signin', server);
  const at = typeof body.expires_at === 'number' && Number.isFinite(body.expires_at) ? body.expires_at : 0;
  return { token: body.access_token, expiresAt: at > 0 && at < 1e12 ? at * 1000 : at };
}

/**
 * The token, kept in memory and refreshed when less than five minutes are left of it. Concurrent callers share one
 * refresh, and a failed one is not kept. A service worker restart loses the token, and the next call refreshes.
 */
export function tokenSource(
  address: string,
  password: string,
  fetchFn?: typeof fetch,
  now: () => number = Date.now,
): { get(): Promise<string>; drop(): void } {
  let current: { token: string; expiresAt: number } | undefined;
  let pending: Promise<string> | undefined;
  return {
    get() {
      if (current && current.expiresAt - now() > REFRESH_MARGIN_MS) return Promise.resolve(current.token);
      pending ??= vitacodeToken(address, password, fetchFn)
        .then(next => {
          current = next;
          return next.token;
        })
        .finally(() => (pending = undefined));
      return pending;
    },
    drop() {
      current = undefined;
    },
  };
}

/**
 * A fetch that sends the token as a bearer. A 401 from V-LLM drops the token and sends the same request once more with
 * a fresh one: the request was refused, so nothing ran twice. The gateway's HTML 403 becomes a JSON error that says why.
 */
export function vitacodeFetch(
  source: { get(): Promise<string>; drop(): void },
  fetchFn: typeof fetch = globalFetch,
): typeof fetch {
  const send = async (input: RequestInfo | URL, init: RequestInit | undefined) => {
    const headers = new Headers(init?.headers);
    headers.set('authorization', `Bearer ${await source.get()}`);
    return fetchFn(input, { ...init, headers });
  };
  return async (input, init) => {
    let response = await send(input, init);
    if (response.status === 401) {
      source.drop();
      response = await send(input, init);
    }
    if (response.status === 403 && (response.headers.get('content-type') ?? '').includes('text/html')) {
      return new Response(JSON.stringify({ error: { message: GATEWAY_REFUSED } }), {
        status: 403,
        statusText: 'Forbidden',
        headers: { 'content-type': 'application/json' },
      });
    }
    return response;
  };
}
