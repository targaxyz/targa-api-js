# targa-api

The JavaScript and TypeScript client for the [Targa API](https://targa.dev/api/docs). Send what
happens in your community (messages, joins, edits, reports) and get a verdict back: green, amber
or red, with a recommended action and a reason.

```
npm install targa-api
```

No dependencies. Uses the global `fetch` and Web Crypto, so it runs on Node 20+, Deno, Bun,
Cloudflare Workers and in browsers. Ships ESM, CommonJS and type declarations.

## Quickstart

```ts
import { Targa } from "targa-api";

const targa = new Targa("tg_test_...");
const verdict = await targa.check({ id: "msg-1", space: "room-1", actor: "user-1", text: "targa-test-red" });
console.log(verdict.level, verdict.recommended, verdict.reason.text);
```

## The client

```ts
new Targa(apiKey, {
  baseUrl: "https://api.targa.dev", // an absolute http(s) URL, checked at once
  timeoutMs: 2000,          // per try
  maxRetries: 2,
  maxRetryAfterMs: 30_000,  // the longest Retry-After waited out; a longer one rejects at once
  onUnreachable: "allow",   // or "raise"
  onFailOpen: (error, event) => {}, // called each time check() fails open
  fetch,                    // your own fetch, if you need one
});
```

Every call takes a last `options` argument, `{ timeoutMs, maxRetries }`, that overrides the
client's for that call; `PUT`, `DELETE` and `feedback` calls also take `idempotencyKey`.
`batch` gets 60 seconds per try by default (or the client's timeout, if longer): a batch of
1000 events may take the server 30 seconds.

| Call | Does |
|---|---|
| `check(event)` | Sends one event, resolves to its `Verdict` |
| `batch(events, mode = "judge")` | Up to 1000 events; `"backfill"` loads history |
| `verdicts({ cursor, limit })` | One page of later verdicts |
| `iterVerdicts({ cursor, limit })` | Every later verdict, page after page (`for await`); `.cursor` says where to read on |
| `health()` | Whether the API is up, and the ruleset in force |
| `feedback({ verdict_id or case, kind, note })`, `undo(case)` | Tells Targa a verdict was wrong, undone or confirmed |
| `spaces.set(id, config)`, `spaces.settings(id)`, `spaces.delete(id)`, `spaces.export(id)` | A space's settings, erasure and export (`for await`) |
| `actors.delete(id)`, `events.delete(id, space)` | Erasure |
| `policies.list()`, `policies.set(name, settings)`, `policies.delete(name)` | Named sets of settings |
| `lists.list(kind, { cursor, limit })`, `lists.add(kind, value, note)`, `lists.remove(kind, value)` | Trusted and blocked actors and domains (`list` is `for await`) |
| `usage(period)` | A month of use |
| `webhook.set(url)`, `webhook.rotate()`, `webhook.delete()`, `webhook.replay(cursor?)` | The webhook; `replay` resolves to how many deliveries were `queued` |

An event needs `id`, `space` and `actor`. `kind` defaults to `"message"` and `time` to now.
`space` and `actor` take an id or an object (`{ id, name, ... }`). Field names inside bodies are
the names of the API (`reply_to`, `wait_ms`).

Answers are the parsed JSON, so fields and values this version does not know are kept as they
came. `answer.meta` holds the request id, the ruleset, whether the answer was a replay, and the
rate-limit headers; it is not enumerable, so it stays out of `JSON.stringify`. Calls that return
no body resolve to that `ResponseMeta`.

## Reading later verdicts and polling

`iterVerdicts` returns a pager. Its `cursor` is where to start next time: save it and pass it
back, and no verdict is read twice (a page you stopped half-way through is read again).

```ts
const pager = targa.iterVerdicts({ cursor: await loadCursor() });
for await (const verdict of pager) await handle(verdict);
await saveCursor(pager.cursor);
```

`lists.list` works the same way; its `cursor` is `null` once the last page has been read.

## Retries and idempotency

Calls are tried again after a timeout, a network error, `rate_limited`,
`idempotency_in_progress` or a 5xx answer, waiting longer each time and following
`Retry-After` in full. A `Retry-After` longer than `maxRetryAfterMs` rejects the call at once,
with the wait in `error.retryAfter`.

Each `PUT`, `DELETE` and `feedback` call carries an `Idempotency-Key`, the same on every retry.
Pass `{ idempotencyKey }` (1 to 255 printable ASCII characters) to choose it yourself and keep it: if every try fails, call again with
the same key and the server replays the saved answer. This matters for `webhook.set`, whose
secret is shown only in the answer that created the webhook.

`batch` is not tried again after a timeout, because the server may still be working on it.
`webhook.rotate` and `webhook.replay` are not idempotent: they are tried again only after
`rate_limited`, so a lost answer never rotates the secret twice. `spaces.export` rejects with
`APITimeoutError` when the stream sends nothing for `timeoutMs`.

## When Targa cannot be reached

If `check` still fails because Targa cannot be reached (a timeout, a network error or a 5xx
answer), the default is to **fail open**: it resolves to a green verdict with `id: "local"` and
`degraded: "unreachable"`, so your product keeps working. Pass `onUnreachable: "raise"` to get
the error instead, and `onFailOpen` to log or count each time it happens. Errors in the request
(4xx) always reject. An answer that is not the Targa API's (not JSON, or not a verdict, as from
a wrong `baseUrl`) rejects with `UnexpectedResponseError` and never fails open.

## Errors

```ts
import { APIError, RateLimitedError } from "targa-api";

try {
  await targa.spaces.settings("room-1");
} catch (error) {
  if (error instanceof RateLimitedError) console.log(error.retryAfter);
  else if (error instanceof APIError)
    console.log(error.status, error.code, error.title, error.detail, error.pointer, error.requestId);
}
```

| Error | Status | Codes |
|---|---|---|
| `BadRequestError` | 400 | `invalid_request`, `time_out_of_range` |
| `AuthenticationError` | 401 | `unauthorized` |
| `PaymentRequiredError`, `SpendLimitReachedError` | 402 | `payment_required`, `spend_limit_reached` |
| `PermissionDeniedError` | 403 | `forbidden`, `level_required` |
| `NotFoundError` | 404 | `not_found` |
| `ConflictError` | 409 | `idempotency_conflict` |
| `IdempotencyInProgressError` (a `ConflictError`) | 409 | `idempotency_in_progress` (retried) |
| `PayloadTooLargeError` | 413 | `text_too_long`, `batch_too_large`, `body_too_large` |
| `RateLimitedError`, `AllowanceExhaustedError` | 429 | `rate_limited`, `allowance_exhausted` |
| `ServerError` | 5xx | `internal`, `unavailable` |
| `UnexpectedResponseError` | any | not an answer of the Targa API |

All extend `APIError`; an unknown code is typed by its status. `APIConnectionError` and
`APITimeoutError` mean no answer came.

## Webhooks

`verify` needs no client. Give it the body exactly as received.

```ts
import { WebhookDispatcher, WebhookVerificationError } from "targa-api";

const hooks = new WebhookDispatcher("whsec_...") // or an array of secrets during a rotation
  .onEventVerdict((verdict) => { /* ... */ })
  .onConversationVerdict((verdict, events, actors) => { /* ... */ });

export default {
  async fetch(request: Request): Promise<Response> {
    try {
      await hooks.handle(request.headers, await request.text());
      return new Response(null, { status: 204 });
    } catch (error) {
      if (error instanceof WebhookVerificationError) return new Response(null, { status: 400 });
      throw error;
    }
  },
};
```

`verify(secret, headers, rawBody, { tolerance: 300 })` resolves to the envelope without
dispatching.

## Development

```
npm install
npm run typecheck
npm test          # fails below 100% line, branch, function and statement coverage
npm run build     # ESM + CommonJS + type declarations in dist/
npm run smoke     # loads both built bundles
```

## License

MIT
