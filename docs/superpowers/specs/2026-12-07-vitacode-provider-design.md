# V-LLM through VitaCode: a provider that signs in by itself

Status: approved 2026-12-07. Depends on PR #1 (`@ai-sdk/openai-compatible` 3.0.77).

## Problem

V-LLM speaks chat completions, but its access token is an SSO token that expires after about 9 hours. Today the user
copies a token out of VitaCode and pastes it as the API key of an OpenAI-compatible provider, and pastes again when it
expires. The panel also shows no reasoning, because `@ai-sdk/openai` reads neither `reasoning` nor `reasoning_content`.

## Decision

A new provider kind, `vitacode`, named **V-LLM (VitaCode)**. It never holds an SSO token at rest. It asks a VitaCode
server on this computer for a fresh access token, through VitaCode's own `POST /auth/sso/refresh`.

The user runs one VitaCode server for Nanobrowser, with a fixed password:

```
VITACODE_SERVER_PASSWORD=<password> vitacode serve --port 47100
```

It shares VitaCode's SSO session on disk, so `vitacode login` is the only sign-in. Settings → Help gives a systemd user
unit that keeps it running.

Rejected: an OAuth flow inside the extension (needs a client or redirect URI registered by the Vita team), and borrowing
the `vita-code` client with a loopback redirect (uses another application's client).

## Settings

The card has:

- **VitaCode address**, default `http://127.0.0.1:47100` (stored as the provider's `baseUrl`).
- **Server password**, stored in `nb.keys` under the provider id like any API key: never exported, logged or sent
  anywhere but to that VitaCode server.
- **Models**: List models returns V-LLM's `/models`, called with a fresh token.

No manifest change: `<all_urls>` already covers `http://127.0.0.1`.

## Code

### `src/llm/vitacode.ts` (new; `fetch` only, no Chrome API)

- `vitacodeToken(server, password, fetchFn)`: `POST {server}/auth/sso/refresh` with HTTP Basic `opencode:<password>`.
  Returns `{ token, expiresAt }`.
- `VLLM_BASE_URL = 'https://api.vita-uat.vsf.services/suite/ai/code/v1'`: a constant. VitaCode's
  `/api/provider/vitacode-api-v2` was tried as the source and rejected: it answers `ProviderNotFoundError` depending on
  which locations the server has loaded. Moving to production changes this constant.
- `tokenSource(server, password, fetchFn)`: keeps the token in memory, refreshes it when less than 5 minutes are left,
  and shares one refresh among concurrent callers. A service worker restart loses the cache; the next call refreshes.
- `vitacodeFetch(source, fetchFn)`: a `fetch` that sets `Authorization: Bearer <token>`. On a 401 from V-LLM it drops the
  cached token, refreshes once and sends the same request again. The request was refused, so nothing ran twice.

### `createModel`, kind `vitacode`

`createOpenAICompatible({ name: 'vitacode', baseURL: VLLM_BASE_URL, includeUsage: true, fetch: vitacodeFetch(...) })`, then
`.chatModel(modelName)`. `transformRequestBody` copies `reasoning_effort` into
`chat_template_kwargs.reasoning_effort`, which is how VitaCode sends it; the top-level field stays. This provider reads
`reasoning`, but `streamTurn` discards reasoning for every provider today (`src/llm/stream.ts`); showing it live in
the panel is a separate change.

### Other places that switch on the kind (as the Bedrock change did)

`ProviderKind` and `KINDS`; `connection.ts` (list models, test a key); `model-info.ts`; `catalogue.ts` where kinds are
enumerated; `analytics-payload.ts` (kind name only); `ProvidersSection.tsx` (card labels: address and password);
locales in English, Simplified and Traditional Chinese; `README.md` provider list; `PRIVACY.md`.

## Errors

Each is a `VitacodeError` with a `code`. A run shows its English message, as it does every provider's errors; Settings maps the `code` to a message in all three UI languages:

| Cause | Detected by | Message (English) |
| --- | --- | --- |
| VitaCode not running | fetch to the server fails | Can't reach VitaCode at {address}. Start its service. |
| Wrong password | 401 from VitaCode | VitaCode refused the password. |
| SSO session ended | 400 or 401 from `/auth/sso/refresh` with a sign-in error | Sign in again: run `vitacode login`. |
| Gateway WAF | 403 with an HTML body from V-LLM | V-LLM's gateway refused the request. Pages on localhost or private addresses can't be sent to V-LLM. |

## Privacy

`PRIVACY.md`: with this provider, conversations and page content go to V-LLM at `VLLM_BASE_URL`; the
VitaCode server on this computer receives only token requests and the password.

## Testing

- Unit tests with a fake `fetch`: token cached until 5 minutes before expiry; concurrent callers share one refresh; 401
  from V-LLM refreshes once and retries once, a second 401 is returned; each error row above; `createModel` for `vitacode` sends Basic auth to VitaCode, Bearer to V-LLM, and `chat_template_kwargs`.
- By hand: Chrome with the built extension and a real `vitacode serve` on 47100; one task on a public page shows
  reasoning while the model thinks; stop the VitaCode service and see the "can't reach" message.
- Not in CI: no browser check, because the fixture server is not changed in this pull request.

## Out of scope

Claude/Codex-style features (part B) are a separate design. The OpenAI-compatible, Ollama and LM Studio kinds keep
`@ai-sdk/openai` here; moving them to the new provider is its own change.
