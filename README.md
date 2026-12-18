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
  onUnreachable: "allow",   // or "raise": what check() does when Targa cannot be reached
  onLimit: "allow",         // or "raise": what check() does when the allowance or the credit is used up
  onFailOpen: (error, event) => {}, // called each time check() fails open
  fetch,                    // your own fetch, if you need one
});
```

Every call takes a last `options` argument, `{ timeoutMs, maxRetries }`, that overrides the
client's for that call; `PUT`, `PATCH`, `DELETE` and `feedback` calls also take `idempotencyKey`.
`batch` gets 60 seconds per try by default and `spaces.delete` 90 seconds (or the client's
timeout, if longer): a batch of 1000 events may take the server 30 seconds, and a delete waits
up to a minute for the work under way in the space.

| Call | Does |
|---|---|
| `check(event, { onLimit })` | Sends one event, resolves to its `Verdict` |
| `batch(events, mode = "judge")` | Up to 1000 events; `"backfill"` loads history |
| `laterVerdicts({ cursor, limit, space, eventId })` | One page of later verdicts: those that were not the direct answer of a call |
| `iterLaterVerdicts({ cursor, limit, space, eventId })` | Every later verdict, page after page (`for await`); `.cursor` says where to read on |
| `getVerdict(id)` | Any verdict kept, direct or later, by its id |
| `events.verdict(space, id)` | An event's latest verdict: the final one once it exists |
| `key()` | What your key is: its project, scope, highest tier, limits and ruleset |
| `health()` | Whether the API is up, and the ruleset in force |
| `feedback({ verdict_id or case_id, kind, note })`, `undo(caseId)` | Tells Targa a verdict was wrong, undone or confirmed |
| `spaces.list({ cursor, limit })`, `spaces.get(id)` | Your spaces (`for await`); one space, as set (`config`) and as it holds (`resolved`) |
| `spaces.set(id, config)`, `spaces.update(id, patch)` | Replaces a space's whole configuration; changes only what is sent |
| `spaces.delete(id)`, `spaces.export(id)` | Erasure; every stored event (`for await`) |
| `actors.delete(id)`, `events.delete(space, id)` | Erasure |
| `policies.list({ cursor, limit })`, `policies.get(name)`, `policies.set(name, settings)`, `policies.delete(name)` | Named sets of settings (`list` is `for await`) |
| `lists.list(kind, { cursor, limit })`, `lists.add(kind, value, note)`, `lists.remove(kind, value)` | Trusted and blocked actors and domains (`list` is `for await`) |
| `lists.addMany(kind, entries)`, `lists.removeMany(kind, values)` | Up to 1000 entries in one call, with the values in the body |
| `usage(period)` | A month of use |
| `webhook.get()`, `webhook.set(url)`, `webhook.rotate()`, `webhook.delete()` | The webhook: how its deliveries fare, its address, its secret |
| `webhook.test()`, `webhook.replay({ cursor })` or `webhook.replay({ since })` | Sends one test delivery now; sends later verdicts again and resolves to how many were `queued` |

An event needs `id`, `space` and `actor`. `kind` defaults to `"message"` and `time` to now.
`space` and `actor` take an id or an object (`{ id, name, ... }`). Field names inside bodies are
the names of the API (`reply_to`, `wait_ms`, `case_id`, `created_at`).

Answers are the parsed JSON, so fields and values this version does not know are kept as they
came. `answer.meta` holds the request id, the ruleset, whether the answer was a replay, and the
rate-limit headers; it is not enumerable, so it stays out of `JSON.stringify`. Calls that return
no body resolve to that `ResponseMeta`.

## Verdicts

`level` is the judgement: green, amber or red. `recommended` is the action your policy maps it
to. `tier` is the tier that answered: `rules`, `context` or `context_plus`.

`final: false` means a deeper reading is still running. The finished verdict comes later, on the
webhook and in `laterVerdicts`; its `supersedes` is the id of the verdict it finishes. To ask for
it yourself, call `events.verdict(space, id)`.

`degraded` is set when the verdict comes from a lower tier than the space is on. The API sends
`spend_limit`, `no_credit` or `reader_unavailable`. This package adds three of its own, on the
verdict it makes locally when `check` could not get one: `unreachable`, `allowance_exhausted`
and `payment_required`. More values may come.

Sending an event again with the same id returns its latest verdict (`meta.replayed` is `true`)
and is free.

## Spaces

```ts
await targa.spaces.set("room-1", { tier: "context", policy: "community" }); // the whole configuration
await targa.spaces.update("room-1", { settings: { strictness: "strict" } }); // only this changes
await targa.spaces.update("room-1", { policy: null });                       // back to the default
const space = await targa.spaces.get("room-1");
console.log(space.config, space.resolved.settings);
```

In `update`, a field you leave out stays as it is and `null` puts it back to its default. A
list (`staff`, `official_domains`, `settings.content_rules`) replaces the one kept: to add one
staff member, read the space, add to `config.staff` and send that list.

After `spaces.delete(id)`, events for the id are refused with `SpaceDeletedError` for 24 hours,
so a late event does not bring the space back. `set` or `update` opens it again at once.

## Reading later verdicts and polling

`iterLaterVerdicts` returns a pager. Its `cursor` is where to start next time: save it and pass
it back, and no verdict is read twice (a page you stopped half-way through is read again). The
feed holds later verdicts only; a verdict a call answered with is read with `getVerdict` or
`events.verdict`.

```ts
const pager = targa.iterLaterVerdicts({ cursor: await loadCursor() });
for await (const verdict of pager) await handle(verdict);
await saveCursor(pager.cursor);
```

Pass `space` to keep to one space, and `eventId` with it to keep to one event.

`spaces.list`, `policies.list` and `lists.list` return the same pager. Every list of the API is
one shape, `{ data, next_cursor, has_more }`. On these three the `cursor` is `null` once the
last page has been read; the feed of later verdicts can be tailed, so its cursor is never `null`.

## Retries and idempotency

Calls are tried again after a timeout, a network error, `rate_limited`, a 5xx answer, or one of
the 409s that pass by themselves (`idempotency_in_progress`, `event_in_progress`,
`space_deleting`), waiting longer each time and following `Retry-After` in full. A `Retry-After`
longer than `maxRetryAfterMs` rejects the call at once, with the wait in `error.retryAfter`.
`event_id_conflict` and `space_deleted` are never tried again.

Each `PUT`, `PATCH`, `DELETE` and `feedback` call carries an `Idempotency-Key`, the same on
every retry. Pass `{ idempotencyKey }` (1 to 255 printable ASCII characters) to choose it
yourself and keep it: if every try fails, call again with the same key and the server replays
the saved answer. This matters for `webhook.set`, whose secret is shown only in the answer that
created the webhook. Events need no key: the event id does this.

`batch` is not tried again after a timeout, because the server may still be working on it.
`webhook.rotate`, `webhook.test` and `webhook.replay` are not idempotent: they are tried again
only after `rate_limited`, so a lost answer never rotates the secret twice. `spaces.export`
reads the events line by line as they arrive, and rejects with `APITimeoutError` when the stream
sends nothing for `timeoutMs`.

## When check cannot get a verdict

`check` never stops your product by default. In two cases it resolves to a **local verdict**
instead of rejecting: green, `id: "local"`, `isLocal: true`, `final: false`, and `degraded`
says why.

| Why | `degraded` | Option |
|---|---|---|
| Targa cannot be reached (a timeout, a network error or a 5xx answer, after the retries) | `unreachable` | `onUnreachable` |
| The free allowance is used up (`allowance_exhausted`) | `allowance_exhausted` | `onLimit` |
| No credit is left (`payment_required`) | `payment_required` | `onLimit` |

Both options are `"allow"` (the default) or `"raise"`, which rejects with the error instead.
`onLimit` can also be passed to one call: `check(event, { onLimit: "raise" })`. A verdict the
API sent has `isLocal: false`.

`onFailOpen` is called each time this happens, with the error and the event: log or count it.
An `AllowanceExhaustedError` says when the allowance is whole again in `error.resetsAt` (a
`Date`).

```ts
const targa = new Targa(key, {
  onFailOpen: (error) => {
    if (error instanceof AllowanceExhaustedError) console.warn("no readings until", error.resetsAt);
  },
});
const verdict = await targa.check(event);
if (verdict.isLocal) queueForLater(event); // not read by Targa
```

Everything else rejects. `rate_limited`, `event_in_progress` and `space_deleting` are tried
again and then reject; they never become a local verdict. Errors in the request (4xx) always
reject. An answer that is not the Targa API's (not JSON, or not a verdict, as from a wrong
`baseUrl`) rejects with `UnexpectedResponseError`.

## Errors

```ts
import { APIError, RateLimitedError } from "targa-api";

try {
  await targa.spaces.get("room-1");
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
| `PaymentRequiredError` | 402 | `payment_required` |
| `PermissionDeniedError` | 403 | `forbidden` |
| `TierRequiredError` (a `PermissionDeniedError`) | 403 | `tier_required`: the account's tier does not have this |
| `NotFoundError` | 404 | `not_found` |
| `ConflictError` | 409 | `idempotency_conflict` |
| `IdempotencyInProgressError` (a `ConflictError`) | 409 | `idempotency_in_progress` (retried) |
| `EventInProgressError` (a `ConflictError`) | 409 | `event_in_progress`: the first call for the event is still running (retried) |
| `EventIdConflictError` (a `ConflictError`) | 409 | `event_id_conflict`: the id was used before with a different body |
| `SpaceDeletingError` (a `ConflictError`) | 409 | `space_deleting` (retried) |
| `SpaceDeletedError` (a `ConflictError`) | 409 | `space_deleted`: set or update the space to open it again |
| `PayloadTooLargeError` | 413 | `text_too_long`, `batch_too_large`, `body_too_large` |
| `RateLimitedError`, `AllowanceExhaustedError` | 429 | `rate_limited`, `allowance_exhausted` (`resetsAt`) |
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
  .onConversationVerdict((verdict, events, actors) => { /* ... */ })
  .onTest((envelope) => { /* webhook.test() reached envelope.data.url */ });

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
dispatching: `{ id, type, timestamp, cursor, data }`.

| `type` | `data` | `cursor` |
|---|---|---|
| `verdict.created` | The `Verdict` | The verdict's place in the feed, such as `vc_1042` |
| `webhook.test` | `{ url }`, sent only by `webhook.test()` | None |

More types may come: the dispatcher ignores one it does not know, and `verify` returns it as it
came. Deliveries arrive at least once and in no promised order. If you missed some, save the
`cursor` of the last one you handled and call `webhook.replay({ cursor })`, or read on with
`iterLaterVerdicts({ cursor })`.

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
