# V-LLM (VitaCode) Provider Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A provider kind `vitacode` that calls V-LLM with an access token it gets from a VitaCode server on this
computer, refreshed by itself, with reasoning shown in the panel.

**Architecture:** `src/llm/vitacode.ts` holds the token source and an authorising `fetch`; `createModel` builds the
model with `@ai-sdk/openai-compatible` through that fetch; `listModels`, `readModelInfo`, the catalogue, the Settings
card and the locales learn the new kind, following the AWS Bedrock change (commit 6c4c080).

**Tech Stack:** TypeScript 6, AI SDK 7 (`@ai-sdk/openai-compatible` 3.0.77), Vitest, React 18, WXT.

## Global Constraints

- Branch `feat/vitacode-provider`, on top of `deps/openai-compatible` (PR #1).
- `src/llm/` knows nothing about browsers: `fetch` only, no `chrome.*`, no i18n.
- The VitaCode password is the provider's key in `nb.keys`: never logged, never sent anywhere but to the VitaCode
  address on the card.
- Default VitaCode address `http://127.0.0.1:47100`. Basic auth user `opencode`.
- `VLLM_BASE_URL = 'https://api.vita-uat.vsf.services/suite/ai/code/v1'`.
- Refresh when less than 5 minutes are left (`REFRESH_MARGIN_MS = 300_000`).
- Run-time errors are English like every provider's; Settings maps their `code` to the three locales.
- Prettier: 2 spaces, single quotes, semicolons, trailing commas, width 120. `import type` for types.
- Commands run with Node 24 and `corepack pnpm --config.engine-strict=false` on this machine (Node 24.21).

---

### Task 1: Token source and authorising fetch

**Files:**

- Create: `src/llm/vitacode.ts`
- Test: `src/llm/__tests__/vitacode.test.ts`

**Interfaces:**

- Produces:
  - `const VLLM_BASE_URL: string`, `const VITACODE_DEFAULT_ADDRESS = 'http://127.0.0.1:47100'`
  - `type VitacodeErrorCode = 'vitacode-unreachable' | 'vitacode-password' | 'vitacode-signin'`
  - `class VitacodeError extends Error { code: VitacodeErrorCode; status?: number }`
  - `function vitacodeToken(address: string, password: string, fetchFn?: typeof fetch): Promise<{ token: string; expiresAt: number }>`
  - `function tokenSource(address: string, password: string, fetchFn?: typeof fetch, now?: () => number): { get(): Promise<string>; drop(): void }`
  - `function vitacodeFetch(source: { get(): Promise<string>; drop(): void }, fetchFn?: typeof fetch): typeof fetch`
  - `const GATEWAY_REFUSED: string` (the English WAF message)

- [ ] **Step 1: Write the failing tests** (`src/llm/__tests__/vitacode.test.ts`)

```ts
import { describe, expect, it, vi } from 'vitest';
import { GATEWAY_REFUSED, tokenSource, VitacodeError, vitacodeFetch, vitacodeToken } from '../vitacode';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('vitacodeToken', () => {
  it('posts to /auth/sso/refresh with Basic opencode:<password>', async () => {
    const fetchFn = vi.fn(async () => json({ access_token: 'tok', expires_at: 2_000_000 }));
    const result = await vitacodeToken('http://127.0.0.1:47100/', 'pw', fetchFn);
    expect(result).toEqual({ token: 'tok', expiresAt: 2_000_000 });
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:47100/auth/sso/refresh');
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('authorization')).toBe(`Basic ${btoa('opencode:pw')}`);
  });

  it('reads expires_at in seconds as milliseconds', async () => {
    const fetchFn = vi.fn(async () => json({ access_token: 'tok', expires_at: 1_800_000_000 }));
    expect((await vitacodeToken('http://x', 'pw', fetchFn)).expiresAt).toBe(1_800_000_000_000);
  });

  it('names an unreachable server', async () => {
    const fetchFn = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    await expect(vitacodeToken('http://127.0.0.1:47100', 'pw', fetchFn)).rejects.toMatchObject({
      code: 'vitacode-unreachable',
    });
  });

  it('names a refused password', async () => {
    const fetchFn = vi.fn(async () => json({ _tag: 'UnauthorizedError', message: 'Authentication required' }, 401));
    await expect(vitacodeToken('http://x', 'bad', fetchFn)).rejects.toMatchObject({ code: 'vitacode-password' });
  });

  it('names an ended SSO session', async () => {
    const fetchFn = vi.fn(async () => json({ _tag: 'SsoError', message: 'refresh token expired' }, 400));
    await expect(vitacodeToken('http://x', 'pw', fetchFn)).rejects.toMatchObject({ code: 'vitacode-signin' });
  });
});

describe('tokenSource', () => {
  it('keeps the token until five minutes before it expires', async () => {
    let now = 0;
    const fetchFn = vi.fn(async () => json({ access_token: `t${fetchFn.mock.calls.length}`, expires_at: 3_600_000 }));
    const source = tokenSource('http://x', 'pw', fetchFn, () => now);
    expect(await source.get()).toBe('t1');
    now = 3_600_000 - 300_001;
    expect(await source.get()).toBe('t1');
    now = 3_600_000 - 299_999;
    expect(await source.get()).toBe('t2');
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('shares one refresh among concurrent callers', async () => {
    const fetchFn = vi.fn(async () => json({ access_token: 'tok', expires_at: 9e15 }));
    const source = tokenSource('http://x', 'pw', fetchFn, () => 0);
    expect(await Promise.all([source.get(), source.get(), source.get()])).toEqual(['tok', 'tok', 'tok']);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('refreshes after drop, and after a failed refresh', async () => {
    let fail = true;
    const fetchFn = vi.fn(async () => {
      if (fail) throw new TypeError('Failed to fetch');
      return json({ access_token: 'tok', expires_at: 9e15 });
    });
    const source = tokenSource('http://x', 'pw', fetchFn, () => 0);
    await expect(source.get()).rejects.toBeInstanceOf(VitacodeError);
    fail = false;
    expect(await source.get()).toBe('tok');
    source.drop();
    await source.get();
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });
});

describe('vitacodeFetch', () => {
  const source = (tokens: string[]) => {
    let i = 0;
    return { get: vi.fn(async () => tokens[Math.min(i, tokens.length - 1)]), drop: vi.fn(() => void i++) };
  };

  it('sends the token as a bearer and keeps the other headers', async () => {
    const send = vi.fn(async () => json({ ok: true }));
    await vitacodeFetch(source(['a']), send)('https://v/chat', { method: 'POST', headers: { 'x-k': '1' } });
    const headers = new Headers((send.mock.calls[0] as unknown as [string, RequestInit])[1].headers);
    expect(headers.get('authorization')).toBe('Bearer a');
    expect(headers.get('x-k')).toBe('1');
  });

  it('refreshes once on a 401 and sends the request again', async () => {
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json({}, 401))
      .mockResolvedValueOnce(json({ ok: true }));
    const s = source(['old', 'new']);
    const response = await vitacodeFetch(s, send)('https://v/chat', { method: 'POST', body: '{}' });
    expect(response.status).toBe(200);
    expect(s.drop).toHaveBeenCalledTimes(1);
    const second = new Headers((send.mock.calls[1] as unknown as [string, RequestInit])[1].headers);
    expect(second.get('authorization')).toBe('Bearer new');
  });

  it('returns a second 401 as it is', async () => {
    const send = vi.fn(async () => json({}, 401));
    const response = await vitacodeFetch(source(['a', 'b']), send)('https://v/chat', {});
    expect(response.status).toBe(401);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("turns the gateway's HTML 403 into a JSON error that says why", async () => {
    const send = vi.fn(
      async () =>
        new Response('<html><head><title>403 Forbidden</title></head></html>', {
          status: 403,
          headers: { 'content-type': 'text/html' },
        }),
    );
    const response = await vitacodeFetch(source(['a']), send)('https://v/chat', {});
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: { message: GATEWAY_REFUSED } });
  });
});
```

- [ ] **Step 2: Run the tests to see them fail**

Run: `corepack pnpm --config.engine-strict=false exec vitest run src/llm/__tests__/vitacode.test.ts`
Expected: FAIL, "Failed to resolve import ../vitacode".

- [ ] **Step 3: Write `src/llm/vitacode.ts`**

```ts
// V-LLM through VitaCode: V-LLM takes an SSO access token that lasts about 9 hours. A VitaCode server on this computer,
// started with a fixed password, hands out a fresh one from its own SSO session (`POST /auth/sso/refresh`), so the
// extension never stores a token, only the server's password.

/** V-LLM's chat-completions endpoint. VitaCode's provider route was not used: it answers depending on loaded locations. */
export const VLLM_BASE_URL = 'https://api.vita-uat.vsf.services/suite/ai/code/v1';

export const VITACODE_DEFAULT_ADDRESS = 'http://127.0.0.1:47100';

/** A token is refreshed when less than this is left of it. */
const REFRESH_MARGIN_MS = 300_000;

/** What V-LLM's gateway is told to say instead of its HTML page when it refuses a request. */
export const GATEWAY_REFUSED =
  "V-LLM's gateway refused the request. Pages on localhost or a private address can't be sent to V-LLM.";

export type VitacodeErrorCode = 'vitacode-unreachable' | 'vitacode-password' | 'vitacode-signin';

const MESSAGES: Record<VitacodeErrorCode, (address: string) => string> = {
  'vitacode-unreachable': address => `Can't reach VitaCode at ${address}. Start its service.`,
  'vitacode-password': () => 'VitaCode refused the password.',
  'vitacode-signin': () => 'VitaCode is signed out of V-LLM. Run `vitacode login`.',
};

export class VitacodeError extends Error {
  readonly code: VitacodeErrorCode;
  /** As in listModels' errors: a refused password reads as a refused key. */
  readonly status?: number;
  readonly originRefused = false;
  constructor(code: VitacodeErrorCode, address: string, status?: number) {
    super(MESSAGES[code](address));
    this.name = 'VitacodeError';
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

/** Asks VitaCode for a fresh access token. `expires_at` in seconds is read as milliseconds. */
export async function vitacodeToken(
  address: string,
  password: string,
  fetchFn: typeof fetch = (input, init) => globalThis.fetch(input, init),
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
 * The token, kept in memory and refreshed when less than five minutes are left; one refresh is shared by concurrent
 * callers, and a failed one is not kept. A service worker restart loses it, and the next call refreshes.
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
  fetchFn: typeof fetch = (input, init) => globalThis.fetch(input, init),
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
```

- [ ] **Step 4: Run the tests to see them pass**

Run: `corepack pnpm --config.engine-strict=false exec vitest run src/llm/__tests__/vitacode.test.ts`
Expected: PASS, 12 tests.

- [ ] **Step 5: Commit**

```bash
git add src/llm/vitacode.ts src/llm/__tests__/vitacode.test.ts
git commit -m "Add a token source for V-LLM through VitaCode"
```

### Task 2: The `vitacode` kind in src/llm

**Files:**

- Modify: `src/llm/providers.ts` (`ProviderKind`, `createModel`), `src/llm/connection.ts` (`listModels`),
  `src/llm/model-info.ts` (`readModelInfo`), `src/llm/catalogue.ts` (one row)
- Test: `src/llm/__tests__/providers.test.ts`, `src/llm/__tests__/connection.test.ts`

**Interfaces:**

- Consumes: Task 1's `VLLM_BASE_URL`, `tokenSource`, `vitacodeFetch`, `vitacodeToken`.
- Produces: `ProviderKind` includes `'vitacode'`; `createModel({ kind: 'vitacode', apiKey: password, baseUrl: address })`;
  `listModels({ kind: 'vitacode', apiKey, baseUrl })`.

- [ ] **Step 1: Write the failing tests.** In `providers.test.ts`:

```ts
it('vitacode: gets a token from VitaCode, calls V-LLM with it, and sends the effort as VitaCode does', async () => {
  const calls: Array<{ url: string; auth: string | null; body: Record<string, unknown> | null }> = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push({
      url,
      auth: new Headers(init?.headers).get('authorization'),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
    });
    if (url.endsWith('/auth/sso/refresh')) return Response.json({ access_token: 'tok', expires_at: 9e15 });
    return Response.json({
      id: 'c',
      object: 'chat.completion',
      created: 0,
      model: 'v-llm-v1-xlarge',
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'pong', reasoning: 'r' } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  };
  const chat = createModel(
    { kind: 'vitacode', modelName: 'v-llm-v1-xlarge', apiKey: 'pw', baseUrl: 'http://127.0.0.1:47100' },
    { fetch: fetchFn },
  );
  const result = await generateText({ model: chat.model, prompt: 'ping', reasoning: 'high', providerOptions: chat.providerOptions });
  expect(result.text).toBe('pong');
  expect(result.reasoningText).toBe('r');
  expect(calls[0]).toMatchObject({ url: 'http://127.0.0.1:47100/auth/sso/refresh', auth: `Basic ${btoa('opencode:pw')}` });
  expect(calls[1]!.url).toBe('https://api.vita-uat.vsf.services/suite/ai/code/v1/chat/completions');
  expect(calls[1]!.auth).toBe('Bearer tok');
  expect(calls[1]!.body).toMatchObject({ reasoning_effort: 'high', chat_template_kwargs: { reasoning_effort: 'high' } });
});
```

In `connection.test.ts`:

```ts
it('lists V-LLM models with a token from VitaCode', async () => {
  const fetchFn: typeof fetch = async input =>
    String(input).endsWith('/auth/sso/refresh')
      ? Response.json({ access_token: 'tok', expires_at: 9e15 })
      : Response.json({ data: [{ id: 'v-llm-v1-xlarge', created: 0 }, { id: 'v-llm-v1-medium', created: 0 }] });
  const list = await listModels({ kind: 'vitacode', apiKey: 'pw', baseUrl: 'http://127.0.0.1:47100' }, fetchFn);
  expect(list.models.sort()).toEqual(['v-llm-v1-medium', 'v-llm-v1-xlarge']);
});

it('says VitaCode is not running when it cannot be reached', async () => {
  const fetchFn: typeof fetch = async () => {
    throw new TypeError('Failed to fetch');
  };
  await expect(listModels({ kind: 'vitacode', apiKey: 'pw', baseUrl: 'http://127.0.0.1:47100' }, fetchFn)).rejects.toMatchObject({
    code: 'vitacode-unreachable',
  });
});
```

Run: `corepack pnpm --config.engine-strict=false exec vitest run src/llm/__tests__/providers.test.ts src/llm/__tests__/connection.test.ts`
Expected: FAIL (type error / unknown kind).

- [ ] **Step 2: `providers.ts`.** Add `'vitacode'` to `ProviderKind`. Import
  `import { createOpenAICompatible } from '@ai-sdk/openai-compatible';` and
  `import { tokenSource, VITACODE_DEFAULT_ADDRESS, vitacodeFetch, VLLM_BASE_URL } from './vitacode';`. Add before
  `default:` in `createModel`:

```ts
    case 'vitacode': {
      // The key is the VitaCode server's password; the token comes from that server and is refreshed by itself.
      const source = tokenSource(spec.baseUrl?.trim() || VITACODE_DEFAULT_ADDRESS, apiKey ?? '', fetch);
      const vllm = createOpenAICompatible({
        name: 'vitacode',
        baseURL: VLLM_BASE_URL,
        includeUsage: true,
        fetch: vitacodeFetch(source, fetch),
        // VitaCode sends the effort in the chat template's arguments; the top-level field stays for other servers.
        transformRequestBody: body =>
          typeof body.reasoning_effort === 'string'
            ? { ...body, chat_template_kwargs: { reasoning_effort: body.reasoning_effort } }
            : body,
      });
      return { spec, model: vllm.chatModel(modelName) };
    }
```

- [ ] **Step 3: `connection.ts`.** Import `vitacodeToken, VITACODE_DEFAULT_ADDRESS, VLLM_BASE_URL` from `./vitacode`
  and add before `default:` in `listModels`:

```ts
    case 'vitacode': {
      const { token } = await vitacodeToken(spec.baseUrl?.trim() || VITACODE_DEFAULT_ADDRESS, spec.apiKey ?? '', fetchFn);
      const body = await get(`${VLLM_BASE_URL}/models`, { authorization: `Bearer ${token}` });
      entries = ((body.data as ListEntry[]) ?? []).map((m): [string, ListEntry] => [String(m.id), m]);
      break;
    }
```

- [ ] **Step 4: `model-info.ts`.** The card's address and key are VitaCode's, never V-LLM's: add `case 'vitacode':`
  next to `case 'openai':` so it returns `null`.

- [ ] **Step 5: `catalogue.ts`.** Add after the gpt-oss rows:

```ts
  { id: 'v-llm', match: /^v-llm-/, kinds: ['vitacode'], ...cloud(1_048_576), reasoning: 'optional', checked: '2026-12-07', source: 'VitaCode GET /api/model (limit.context 1048576, input text and image, variants low to high)' },
```

- [ ] **Step 6: Run the llm tests, type-check.** `exec vitest run src/llm` and `type-check`. Expected: PASS. Fix every
  `Record<ProviderKind, …>` the compiler names (add the `vitacode` entry).

- [ ] **Step 7: Commit** `git commit -am "Add V-LLM through VitaCode as a provider kind in src/llm"`.

### Task 3: Settings, analytics, locales, docs

**Files:**

- Modify: `src/options/ProvidersSection.tsx`, `src/options/model-test.ts` (`listProblem`),
  `src/extension/analytics-payload.ts`, `src/ui/locales/{en,zh_CN,zh_TW}.json`, `README.md`, `PRIVACY.md`
- Test: `src/options/__tests__/model-test.test.ts` (create if missing)

- [ ] **Step 1: Failing test for `listProblem`:**

```ts
import { describe, expect, it } from 'vitest';
import { VitacodeError } from '@src/llm/vitacode';
import { listProblem } from '../model-test';

describe('listProblem', () => {
  it('names each VitaCode problem in the UI language', () => {
    expect(listProblem(new VitacodeError('vitacode-password', 'http://x', 401), false).message).toBe(
      'VitaCode refused the password. Check it and save it again.',
    );
    expect(listProblem(new VitacodeError('vitacode-unreachable', 'http://x'), false).message).toContain('vitacode serve');
  });
});
```

- [ ] **Step 2: `listProblem`** maps `code` first:

```ts
export function listProblem(error: unknown, local: boolean): { message: string; originRefused: boolean } {
  const e = error as Error & { status?: number; originRefused?: boolean; code?: string };
  if (e.code === 'vitacode-unreachable') return { originRefused: false, message: t('models.vitacode.unreachable') };
  if (e.code === 'vitacode-password') return { originRefused: false, message: t('models.vitacode.password') };
  if (e.code === 'vitacode-signin') return { originRefused: false, message: t('models.vitacode.signin') };
  return { originRefused: !!e.originRefused && local, message: e.status === 401 ? t('models.keyRefused') : e.message };
}
```

- [ ] **Step 3: Locales.** Add to `en.json` (and the same keys, translated, to `zh_CN.json` and `zh_TW.json`):

```json
  "models.vitacodeAddress": "VitaCode address",
  "models.vitacodePassword": "VitaCode password",
  "models.vitacodeHint": "Start VitaCode for Nanobrowser with a password of your own: VITACODE_SERVER_PASSWORD=<password> vitacode serve --port 47100. Sign in with vitacode login.",
  "models.vitacode.unreachable": "Can't reach VitaCode at this address. Start it with vitacode serve --port 47100.",
  "models.vitacode.password": "VitaCode refused the password. Check it and save it again.",
  "models.vitacode.signin": "VitaCode is signed out of V-LLM. Run vitacode login, then list the models again.",
```

- [ ] **Step 4: `ProvidersSection.tsx`.**
  - `KINDS`: `{ kind: 'vitacode', label: 'V-LLM (VitaCode)', needsKey: true, baseUrl: VITACODE_DEFAULT_ADDRESS }` after
    AWS Bedrock.
  - `keyLabel`: `provider.kind === 'vitacode' ? t('models.vitacodePassword') : …`.
  - Under the key field: `provider.kind === 'vitacode'` shows `t('models.vitacodeHint')` like Bedrock's hint.
  - Address line shown for `local || provider.kind === 'bedrock' || provider.kind === 'vitacode'`; label
    `t('models.vitacodeAddress')` and placeholder `VITACODE_DEFAULT_ADDRESS` for vitacode.
- [ ] **Step 5: `analytics-payload.ts`**: add `'vitacode'` to `PROVIDER_KINDS`.
- [ ] **Step 6: Docs.** `README.md` provider table: add "V-LLM (through VitaCode)" to Cloud. `PRIVACY.md`: one
  paragraph: with V-LLM (VitaCode), conversations and page content go to V-LLM at `api.vita-uat.vsf.services`; the
  VitaCode server on this computer receives only token requests and the password.
- [ ] **Step 7: Run everything.** `prettier --check .`, `lint`, `type-check`, `test`, `build`. Expected: all pass.
- [ ] **Step 8: Commit** `git commit -am "Settings: V-LLM (VitaCode) card, its messages and docs"`.

### Task 4: By hand, then the pull request

- [ ] Start `VITACODE_SERVER_PASSWORD=<pw> vitacode serve --port 47100` in the background.
- [ ] Build, reload the unpacked extension; Settings → Add a provider → V-LLM (VitaCode); save the password; List models
      shows three models; Test models passes for `v-llm-v1-xlarge`.
- [ ] Panel on a public page: a task shows reasoning while the model thinks.
- [ ] Stop the 47100 server: List models says VitaCode can't be reached.
- [ ] Push `feat/vitacode-provider`, open a pull request based on `deps/openai-compatible`.
