import { describe, expect, it, vi } from 'vitest';
import { GATEWAY_REFUSED, tokenSource, VitacodeError, vitacodeFetch, vitacodeToken } from '../vitacode';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('vitacodeToken', () => {
  it('posts to /auth/sso/refresh with Basic opencode:<password>', async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => json({ access_token: 'tok', expires_at: 2_000_000_000_000 }));
    const result = await vitacodeToken('http://127.0.0.1:47100/', 'pw', fetchFn);
    expect(result).toEqual({ token: 'tok', expiresAt: 2_000_000_000_000 });
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe('http://127.0.0.1:47100/auth/sso/refresh');
    expect(init?.method).toBe('POST');
    expect(new Headers(init?.headers).get('authorization')).toBe(`Basic ${btoa('opencode:pw')}`);
  });

  it('reads expires_at in seconds as milliseconds', async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => json({ access_token: 'tok', expires_at: 1_800_000_000 }));
    expect((await vitacodeToken('http://x', 'pw', fetchFn)).expiresAt).toBe(1_800_000_000_000);
  });

  it('names an unreachable server', async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => {
      throw new TypeError('Failed to fetch');
    });
    await expect(vitacodeToken('http://127.0.0.1:47100', 'pw', fetchFn)).rejects.toMatchObject({
      code: 'vitacode-unreachable',
    });
  });

  it('names a refused password', async () => {
    const fetchFn = vi.fn<typeof fetch>(async () =>
      json({ _tag: 'UnauthorizedError', message: 'Authentication required' }, 401),
    );
    await expect(vitacodeToken('http://x', 'bad', fetchFn)).rejects.toMatchObject({ code: 'vitacode-password' });
  });

  it('names an ended SSO session', async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => json({ _tag: 'SsoError', message: 'refresh token expired' }, 400));
    await expect(vitacodeToken('http://x', 'pw', fetchFn)).rejects.toMatchObject({ code: 'vitacode-signin' });
  });
});

describe('tokenSource', () => {
  it('keeps the token until five minutes before it expires', async () => {
    let now = 0;
    let n = 0;
    const fetchFn = vi.fn<typeof fetch>(async () => json({ access_token: `t${++n}`, expires_at: 3_600_000_000_000 }));
    const source = tokenSource('http://x', 'pw', fetchFn, () => now);
    expect(await source.get()).toBe('t1');
    now = 3_600_000_000_000 - 300_001;
    expect(await source.get()).toBe('t1');
    now = 3_600_000_000_000 - 299_999;
    expect(await source.get()).toBe('t2');
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('shares one refresh among concurrent callers', async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => json({ access_token: 'tok', expires_at: 9e15 }));
    const source = tokenSource('http://x', 'pw', fetchFn, () => 0);
    expect(await Promise.all([source.get(), source.get(), source.get()])).toEqual(['tok', 'tok', 'tok']);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('refreshes after drop, and after a failed refresh', async () => {
    let fail = true;
    const fetchFn = vi.fn<typeof fetch>(async () => {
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
    return {
      get: vi.fn(async () => tokens[Math.min(i, tokens.length - 1)]!),
      drop: vi.fn(() => void i++),
    };
  };

  it('sends the token as a bearer and keeps the other headers', async () => {
    const send = vi.fn<typeof fetch>(async () => json({ ok: true }));
    await vitacodeFetch(source(['a']), send)('https://v/chat', { method: 'POST', headers: { 'x-k': '1' } });
    const headers = new Headers(send.mock.calls[0]![1]?.headers);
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
    expect(new Headers(send.mock.calls[1]![1]?.headers).get('authorization')).toBe('Bearer new');
  });

  it('returns a second 401 as it is', async () => {
    const send = vi.fn<typeof fetch>(async () => json({}, 401));
    const response = await vitacodeFetch(source(['a', 'b']), send)('https://v/chat', {});
    expect(response.status).toBe(401);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("turns the gateway's HTML 403 into a JSON error that says why", async () => {
    const send = vi.fn<typeof fetch>(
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
