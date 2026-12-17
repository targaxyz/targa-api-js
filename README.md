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
  baseUrl: "https://api.targa.dev",
  timeoutMs: 2000,          // per try
  maxRetries: 2,
  onUnreachable: "allow",   // or "raise"
  fetch,                    // your own fetch, if you need one
});
```

| Call | Does |
|---|---|
| `check(event)` | Sends one event, resolves to its `Verdict` |
| `batch(events, mode = "judge")` | Up to 1000 events; `"backfill"` loads history |
| `verdicts({ cursor, limit })` | One page of later verdicts |
| `iterVerdicts({ cursor, limit })` | Every later verdict, page after page (`for await`) |
| `feedback({ verdict_id or case, kind, note })`, `undo(case)` | Tells Targa a verdict was wrong, undone or confirmed |
| `spaces.set(id, config)`, `spaces.settings(id)`, `spaces.delete(id)`, `spaces.export(id)` | A space's settings, erasure and export (`for await`) |
| `actors.delete(id)`, `events.delete(id, space)` | Erasure |
| `policies.list()`, `policies.set(name, settings)`, `policies.delete(name)` | Named sets of settings |
| `lists.list(kind)`, `lists.add(kind, value, note)`, `lists.remove(kind, value)` | Trusted and blocked actors and domains (`list` is `for await`) |
| `usage(period)` | A month of use |
| `webhook.set(url)`, `webhook.rotate()`, `webhook.delete()`, `webhook.replay(cursor)` | The webhook |

An event needs `id`, `space` and `actor`. `kind` defaults to `"message"` and `time` to now.
`space` and `actor` take an id or an object (`{ id, name, ... }`). Field names inside bodies are
the names of the API (`reply_to`, `wait_ms`).

Answers are the parsed JSON, so fields and values this version does not know are kept as they
came. `answer.meta` holds the request id, the ruleset, whether the answer was a replay, and the
rate-limit headers; it is not enumerable, so it stays out of `JSON.stringify`. Calls that return
no body resolve to that `ResponseMeta`.

## When Targa cannot be reached

`check` tries again after a timeout, a network error, `rate_limited` or a 5xx answer, waiting
longer each time and following `Retry-After`. If it still fails because Targa cannot be
reached, the default is to **fail open**: it resolves to a green verdict with `id: "local"` and
`degraded: "unreachable"`, so your product keeps working. Pass `onUnreachable: "raise"` to get
the error instead. Errors in the request (4xx) always reject.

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

`AuthenticationError`, `PermissionDeniedError`, `NotFoundError`, `RateLimitedError`,
`AllowanceExhaustedError`, `SpendLimitReachedError`, `PaymentRequiredError` and `ServerError`
extend `APIError`. `APIConnectionError` and `APITimeoutError` mean no answer came.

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
