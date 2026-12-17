import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AllowanceExhaustedError,
  APIConnectionError,
  APIError,
  APITimeoutError,
  AuthenticationError,
  DEFAULT_BASE_URL,
  NotFoundError,
  PaymentRequiredError,
  PermissionDeniedError,
  RateLimitedError,
  ServerError,
  SpendLimitReachedError,
  Targa,
  TargaError,
  VERSION,
  type EventInput,
} from "../src/index";
import { metaFrom, retryDelay } from "../src/client";
import {
  collect,
  CONVERSATION,
  EVENT,
  fail,
  KEY,
  Mock,
  raw,
  rejection,
  reply,
  slow,
  VERDICT,
} from "./helpers";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("construction", () => {
  it("has the documented defaults", () => {
    const targa = new Targa(KEY);
    expect(targa.baseUrl).toBe("https://api.targa.dev");
    expect(DEFAULT_BASE_URL).toBe("https://api.targa.dev");
    expect(targa.timeoutMs).toBe(2000);
    expect(targa.maxRetries).toBe(2);
    expect(targa.onUnreachable).toBe("allow");
    expect(targa.ruleset).toBeUndefined();
  });

  it("takes its options", () => {
    const targa = new Targa(KEY, {
      baseUrl: "https://x.test//",
      timeoutMs: 500,
      maxRetries: 0,
      onUnreachable: "raise",
      ruleset: "2027.01.9",
    });
    expect(targa.baseUrl).toBe("https://x.test");
    expect(targa.timeoutMs).toBe(500);
    expect(targa.maxRetries).toBe(0);
    expect(targa.onUnreachable).toBe("raise");
    expect(targa.ruleset).toBe("2027.01.9");
  });

  it("refuses bad options", () => {
    expect(() => new Targa("")).toThrow(/API key/);
    expect(() => new Targa(KEY, { onUnreachable: "maybe" as "allow" })).toThrow(/onUnreachable/);
    expect(() => new Targa(KEY, { maxRetries: -1 })).toThrow(/maxRetries/);
  });

  it("uses the global fetch, called as a bare function", async () => {
    const seen: unknown[] = [];
    vi.stubGlobal("fetch", function (this: unknown, url: string) {
      seen.push(this, url);
      return Promise.resolve(new Response(JSON.stringify({ period: "p" })));
    });
    const usage = await new Targa(KEY).usage();
    expect(usage.period).toBe("p");
    expect(seen).toEqual([undefined, "https://api.targa.dev/v1/usage"]);
  });

  it("has the version of package.json", () => {
    const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    expect(VERSION).toBe(manifest.version);
  });
});

describe("check", () => {
  it("sends the event and resolves to the verdict", async () => {
    const mock = new Mock(
      reply(200, VERDICT, {
        "Targa-Request-Id": "req_1",
        "Targa-Ruleset": "2027.02.1",
        "Targa-Replayed": "true",
        "RateLimit-Limit": "25",
        "RateLimit-Remaining": "24",
        "RateLimit-Reset": "1",
        "Targa-Deprecation": "2028-01-01",
      }),
    );
    const before = Date.now();
    const verdict = await mock.client().check(EVENT);

    expect(mock.last.target).toBe("POST /v1/events");
    expect(mock.last.url).toBe("https://api.targa.dev/v1/events");
    const { time, ...sent } = mock.last.body as Record<string, unknown>;
    expect(Date.parse(time as string)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(time as string)).toBeLessThanOrEqual(Date.now());
    expect(time).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    expect(sent).toEqual({
      id: "e1",
      kind: "message",
      space: { id: "s1" },
      actor: { id: "a1" },
      text: "hello",
    });
    expect(mock.last.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(mock.last.headers["user-agent"]).toBe(`targa-api-js/${VERSION}`);
    expect(mock.last.headers["content-type"]).toBe("application/json");
    expect(mock.last.headers).not.toHaveProperty("idempotency-key");
    expect(mock.last.headers).not.toHaveProperty("targa-ruleset");

    expect(verdict.level).toBe("red");
    expect(verdict.recommended).toBe("remove");
    expect(verdict.reason.category).toBe("scam");
    expect(verdict.final).toBe(true);
    expect(verdict.meta).toEqual({
      status: 200,
      requestId: "req_1",
      ruleset: "2027.02.1",
      replayed: true,
      rateLimit: { limit: 25, remaining: 24, reset: 1 },
      retryAfter: null,
      deprecation: "2028-01-01",
      headers: expect.objectContaining({ "targa-request-id": "req_1" }),
    });
    // The headers ride along without becoming part of the data.
    expect(JSON.parse(JSON.stringify(verdict))).toEqual(VERDICT);
    expect(Object.keys(verdict)).not.toContain("meta");
  });

  it("takes every field", async () => {
    const mock = new Mock(reply(200, { ...VERDICT, final: false }));
    const event: EventInput = {
      id: "e2",
      kind: "report",
      time: new Date("2027-02-01T11:00:00+01:00"),
      space: { id: "s1", kind: "channel" },
      actor: { id: "a1", role: "member", joined_at: new Date("2027-01-01T00:00:00Z") },
      text: "t",
      links: ["https://example.com"],
      reply_to: "e0",
      thread: "th",
      via: "inv",
      target: { event_id: "e0", actor_id: "a0" },
      store: false,
      context: { events: [], actors: [] },
      options: { settings: { strictness: "strict" } },
      wait_ms: 1500,
      later_field: { a: 1 },
    };
    const verdict = await mock.client({ ruleset: "2027.01.9" }).check(event);
    expect(mock.last.body).toEqual({
      id: "e2",
      kind: "report",
      time: "2027-02-01T10:00:00.000Z",
      space: { id: "s1", kind: "channel" },
      actor: { id: "a1", role: "member", joined_at: "2027-01-01T00:00:00.000Z" },
      text: "t",
      links: ["https://example.com"],
      reply_to: "e0",
      thread: "th",
      via: "inv",
      target: { event_id: "e0", actor_id: "a0" },
      store: false,
      context: { events: [], actors: [] },
      options: { settings: { strictness: "strict" }, wait_ms: 1500 },
      later_field: { a: 1 },
    });
    expect(mock.last.headers["targa-ruleset"]).toBe("2027.01.9");
    expect(verdict.final).toBe(false);
    expect(verdict.meta.replayed).toBe(false);
    expect(verdict.meta.rateLimit).toEqual({ limit: null, remaining: null, reset: null });
    expect(event).toHaveProperty("wait_ms", 1500);
    expect(event.space).toEqual({ id: "s1", kind: "channel" });
  });

  it("keeps a time given as text, and options without wait_ms", async () => {
    const mock = new Mock(reply(200, VERDICT));
    await mock.client().check({ ...EVENT, time: "2027-02-01T10:00:00Z", options: {} });
    expect((mock.last.body as { time: string }).time).toBe("2027-02-01T10:00:00Z");
    expect((mock.last.body as { options: unknown }).options).toEqual({});
    await mock.client().check({ ...EVENT, wait_ms: 0 });
    expect((mock.last.body as { options: unknown }).options).toEqual({ wait_ms: 0 });
  });

  it.each(["id", "space", "actor"])("refuses an event without %s", async (missing) => {
    const mock = new Mock();
    const event = { ...EVENT, [missing]: undefined } as unknown as EventInput;
    const error = await rejection(mock.client().check(event));
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toContain(missing);
    expect(mock.requests).toHaveLength(0);
  });

  it("passes unknown fields and enum values through", async () => {
    const answer = {
      ...VERDICT,
      level: "violet",
      recommended: "quarantine",
      tier: "context_max",
      degraded: "something_new",
      reason: { category: "brand_new", basis: "oracle", text: "x", locale: "en" },
      signals: [{ code: "new_signal", actors: ["a1"], weight: 3 }],
      new_field: { nested: [1, { deep: true }] },
    };
    const verdict = await new Mock(reply(200, answer)).client().check(EVENT);
    expect(verdict).toEqual(answer);
    expect(verdict.level).toBe("violet");
    expect(verdict.recommended).toBe("quarantine");
    expect(verdict.tier).toBe("context_max");
    expect(verdict.degraded).toBe("something_new");
    expect(verdict.reason.category).toBe("brand_new");
    expect(verdict.reason.locale).toBe("en");
    expect(verdict.signals?.[0]?.weight).toBe(3);
    expect(verdict.new_field).toEqual({ nested: [1, { deep: true }] });
  });

  it.each(["<html>", "[1, 2]", "null", "7"])(
    "rejects a success that is not a JSON object: %s",
    async (body) => {
      const mock = new Mock(raw(200, body, { "Targa-Request-Id": "req_7" }));
      const error = (await rejection(mock.client().check(EVENT))) as APIError;
      expect(error).toBeInstanceOf(APIError);
      expect(error.message).toBe("200: the answer is not a JSON object");
      expect(error.status).toBe(200);
      expect(error.code).toBeNull();
      expect(error.requestId).toBe("req_7");
      expect(mock.requests).toHaveLength(1);
    },
  );
});

const UNREACHABLE = [
  ["unavailable", fail("unavailable", 503), ServerError],
  ["internal", fail("internal", 500), ServerError],
  ["a gateway page", raw(502, "<html>bad gateway</html>"), ServerError],
  ["a network error", new TypeError("fetch failed"), APIConnectionError],
] as const;

describe("when Targa cannot be reached", () => {
  it.each(UNREACHABLE)("check fails open on %s", async (_name, answer) => {
    const mock = new Mock(answer);
    const before = Date.now();
    const verdict = await mock.client().check({ ...EVENT, space: { id: "s1", kind: "room" } });
    expect(mock.requests).toHaveLength(3);
    expect(verdict).toMatchObject({
      id: "local",
      scope: "event",
      level: "green",
      recommended: "allow",
      final: true,
      automated: true,
      degraded: "unreachable",
      space_id: "s1",
      event_id: "e1",
      actor_id: "a1",
      reason: { category: "none", basis: "targa" },
    });
    expect(Date.parse(verdict.created)).toBeGreaterThanOrEqual(before);
    expect(verdict.meta.status).toBeNull();
    expect(verdict.meta.requestId).toBeNull();
    expect(Object.keys(verdict)).not.toContain("meta");
  });

  it.each(UNREACHABLE)("check rejects on %s when told to", async (_name, answer, type) => {
    const mock = new Mock(answer);
    const error = await rejection(mock.client({ onUnreachable: "raise" }).check(EVENT));
    expect(error).toBeInstanceOf(type);
    expect((error as Error).constructor).toBe(type);
    expect(mock.requests).toHaveLength(3);
  });

  it("a network error carries its cause", async () => {
    const cause = new TypeError("fetch failed");
    const error = (await rejection(new Mock(cause).client().usage())) as APIConnectionError;
    expect(error).toBeInstanceOf(APIConnectionError);
    expect(error).not.toBeInstanceOf(APITimeoutError);
    expect(error.name).toBe("APIConnectionError");
    expect(error.message).toContain("fetch failed");
    expect(error.cause).toBe(cause);
  });

  it("a try that takes too long is a timeout, and is retried", async () => {
    const mock = new Mock(slow(5000, () => new Response("{}")));
    const error = (await rejection(
      mock.client({ timeoutMs: 5, onUnreachable: "raise" }).check(EVENT),
    )) as APITimeoutError;
    expect(error).toBeInstanceOf(APITimeoutError);
    expect(error).toBeInstanceOf(APIConnectionError);
    expect(error.name).toBe("APITimeoutError");
    expect(error.message).toBe("no answer within 5 ms");
    expect((error.cause as Error).name).toBe("AbortError");
    expect(mock.requests).toHaveLength(3);

    const verdict = await new Mock(slow(5000, () => new Response("{}")))
      .client({ timeoutMs: 5, maxRetries: 0 })
      .check(EVENT);
    expect(verdict.degraded).toBe("unreachable");
  });

  it("wait_ms extends the timeout by as much", async () => {
    const answer = () => new Response(JSON.stringify(VERDICT));
    const waited = await new Mock(slow(60, answer))
      .client({ timeoutMs: 10, maxRetries: 0, onUnreachable: "raise" })
      .check({ ...EVENT, wait_ms: 2000 });
    expect(waited.id).toBe("vd_1");

    const error = await rejection(
      new Mock(slow(60, answer))
        .client({ timeoutMs: 10, maxRetries: 0, onUnreachable: "raise" })
        .check(EVENT),
    );
    expect(error).toBeInstanceOf(APITimeoutError);
  });

  it.each([
    ["invalid_request", 400, APIError],
    ["unauthorized", 401, AuthenticationError],
    ["allowance_exhausted", 429, AllowanceExhaustedError],
    ["rate_limited", 429, RateLimitedError],
  ] as const)("%s always rejects, even when failing open", async (code, status, type) => {
    const mock = new Mock(fail(code, status));
    const error = await rejection(mock.client({ onUnreachable: "allow" }).check(EVENT));
    expect(error).toBeInstanceOf(type);
  });

  it("only check fails open", async () => {
    await expect(new Mock(fail("unavailable", 503)).client().batch([EVENT])).rejects.toBeInstanceOf(
      ServerError,
    );
    await expect(new Mock(new TypeError("x")).client().usage()).rejects.toBeInstanceOf(
      APIConnectionError,
    );
  });
});

describe("errors", () => {
  it.each([
    ["invalid_request", 400, APIError],
    ["time_out_of_range", 400, APIError],
    ["unauthorized", 401, AuthenticationError],
    ["payment_required", 402, PaymentRequiredError],
    ["spend_limit_reached", 402, SpendLimitReachedError],
    ["forbidden", 403, PermissionDeniedError],
    ["level_required", 403, PermissionDeniedError],
    ["not_found", 404, NotFoundError],
    ["idempotency_conflict", 409, APIError],
    ["text_too_long", 413, APIError],
    ["rate_limited", 429, RateLimitedError],
    ["allowance_exhausted", 429, AllowanceExhaustedError],
    ["internal", 500, ServerError],
    ["unavailable", 503, ServerError],
    ["code_from_the_future", 422, APIError],
  ] as const)("%s (%i) becomes its typed error", async (code, status, type) => {
    const mock = new Mock(
      fail(
        code,
        status,
        { "Targa-Request-Id": "req_header", "Retry-After": "0" },
        { detail: "What went wrong.", pointer: "/text", request_id: "req_body", extra: "kept" },
      ),
    );
    const error = (await rejection(mock.client({ maxRetries: 0 }).usage())) as APIError;
    expect(error.constructor).toBe(type);
    expect(error).toBeInstanceOf(APIError);
    expect(error).toBeInstanceOf(TargaError);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe(type.name);
    expect(error.code).toBe(code);
    expect(error.status).toBe(status);
    expect(error.title).toBe(`Title of ${code}`);
    expect(error.detail).toBe("What went wrong.");
    expect(error.pointer).toBe("/text");
    expect(error.requestId).toBe("req_body");
    expect(error.type).toBe(`https://targa.dev/api/docs/errors#${code}`);
    expect(error.body.extra).toBe("kept");
    expect(error.meta.status).toBe(status);
    expect(error.retryAfter).toBe(0);
    expect(error.message).toBe(`${status} ${code} Title of ${code}: What went wrong.`);
  });

  it.each([
    [401, AuthenticationError],
    [403, PermissionDeniedError],
    [404, NotFoundError],
    [418, APIError],
  ] as const)("a %i without a problem body is typed by status", async (status, type) => {
    const mock = new Mock(raw(status, "nope", { "Targa-Request-Id": "req_h" }));
    const error = (await rejection(mock.client().usage())) as APIError;
    expect(error.constructor).toBe(type);
    expect(error.code).toBeNull();
    expect(error.title).toBeNull();
    expect(error.detail).toBeNull();
    expect(error.pointer).toBeNull();
    expect(error.type).toBeNull();
    expect(error.requestId).toBe("req_h");
    expect(error.body).toEqual({});
    expect(error.retryAfter).toBeNull();
    expect(error.message).toBe(String(status));
    expect(mock.requests).toHaveLength(1);
  });

  it("a problem with fields of the wrong shape does not break", async () => {
    const mock = new Mock(reply(400, { code: 7, title: ["x"], detail: null }));
    const error = (await rejection(mock.client().usage())) as APIError;
    expect(error.constructor).toBe(APIError);
    expect(error.code).toBeNull();
    expect(error.title).toBeNull();
    expect(error.requestId).toBeNull();
  });
});

describe("retries", () => {
  it("use exponential backoff with jitter", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    let mock = new Mock(fail("unavailable", 503), new TypeError("x"), reply(200, VERDICT));
    await mock.client().check(EVENT);
    expect(mock.requests).toHaveLength(3);
    expect(mock.delays).toEqual([125, 250]);

    vi.spyOn(Math, "random").mockReturnValue(1);
    mock = new Mock(fail("internal", 500));
    await expect(mock.client({ maxRetries: 7 }).usage()).rejects.toBeInstanceOf(ServerError);
    expect(mock.requests).toHaveLength(8);
    expect(mock.delays).toEqual([250, 500, 1000, 2000, 4000, 8000, 8000]);
  });

  it("keep the jitter between half and the whole backoff", () => {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const full = 250 * 2 ** attempt;
      for (let i = 0; i < 50; i += 1) {
        const delay = retryDelay(attempt, null);
        expect(delay).toBeGreaterThanOrEqual(full / 2);
        expect(delay).toBeLessThanOrEqual(full);
      }
    }
  });

  it("honour Retry-After, capped", async () => {
    const mock = new Mock(
      fail("rate_limited", 429, { "Retry-After": "3" }),
      fail("unavailable", 503, { "Retry-After": "0.5" }),
      fail("unavailable", 503, { "Retry-After": "3600" }),
      fail("unavailable", 503, { "Retry-After": "-4" }),
      fail("unavailable", 503, { "Retry-After": "Wed, 21 Oct 2026 07:28:00 GMT" }),
      reply(200, { period: "2027-02" }),
    );
    const usage = await mock.client({ maxRetries: 5 }).usage();
    expect(usage.period).toBe("2027-02");
    expect(mock.delays.slice(0, 4)).toEqual([3000, 500, 30_000, 0]);
    // A date is not read; backoff is used instead.
    expect(mock.delays[4]).toBeGreaterThanOrEqual(1000);
    expect(mock.delays[4]).toBeLessThanOrEqual(4000);
  });

  it("try rate_limited again, then reject", async () => {
    const mock = new Mock(fail("rate_limited", 429, { "Retry-After": "1" }));
    const error = (await rejection(mock.client().usage())) as RateLimitedError;
    expect(error).toBeInstanceOf(RateLimitedError);
    expect(error.retryAfter).toBe(1);
    expect(mock.requests).toHaveLength(3);
    expect(mock.delays).toEqual([1000, 1000]);
  });

  it("try a 429 without a code again", async () => {
    const mock = new Mock(raw(429, "slow down"), reply(200, { period: "p" }));
    expect((await mock.client().usage()).period).toBe("p");
    expect(mock.requests).toHaveLength(2);
  });

  it.each([
    ["allowance_exhausted", 429],
    ["invalid_request", 400],
    ["payment_required", 402],
    ["spend_limit_reached", 402],
    ["not_found", 404],
    ["idempotency_conflict", 409],
  ] as const)("never try %s again", async (code, status) => {
    const mock = new Mock(fail(code, status, { "Retry-After": "1" }));
    await expect(mock.client().spaces.delete("s1")).rejects.toBeInstanceOf(APIError);
    expect(mock.requests).toHaveLength(1);
    expect(mock.delays).toEqual([]);
  });

  it("do not happen when maxRetries is 0", async () => {
    const mock = new Mock(fail("unavailable", 503));
    await expect(mock.client({ maxRetries: 0 }).usage()).rejects.toBeInstanceOf(ServerError);
    expect(mock.requests).toHaveLength(1);
  });

  it("wait on a real timer by default", async () => {
    const mock = new Mock(fail("unavailable", 503, { "Retry-After": "0.02" }), reply(200, {}));
    const started = Date.now();
    await new Targa(KEY, { fetch: mock.fetch }).usage();
    expect(mock.requests).toHaveLength(2);
    expect(Date.now() - started).toBeGreaterThanOrEqual(15);
  });
});

describe("idempotency", () => {
  it("reuses the key across retries and makes a new one per call", async () => {
    const mock = new Mock(
      fail("unavailable", 503),
      new TypeError("x"),
      reply(200, { space_id: "s1" }),
    );
    const targa = mock.client();
    await targa.spaces.set("s1", { policy: "community" });
    const keys = mock.requests.map((request) => request.headers["idempotency-key"]);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(1);
    expect(keys[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

    await targa.spaces.set("s1", { policy: "community" });
    expect(mock.last.headers["idempotency-key"]).not.toBe(keys[0]);
  });

  it("is sent on PUT, DELETE and feedback only", async () => {
    const mock = new Mock(reply(200, {}));
    const targa = mock.client();
    const withKey: Array<() => Promise<unknown>> = [
      () => targa.feedback({ verdict_id: "vd_1", kind: "wrong" }),
      () => targa.actors.delete("a1"),
      () => targa.webhook.set("https://example.com/hook"),
    ];
    for (const call of withKey) {
      await call();
      expect(mock.last.headers).toHaveProperty("idempotency-key");
    }
    const without: Array<[() => Promise<unknown>, string]> = [
      [() => targa.check(EVENT), "POST /v1/events"],
      [() => targa.batch([EVENT]), "POST /v1/events/batch"],
      [() => targa.verdicts(), "GET /v1/verdicts?limit=100"],
      [() => targa.webhook.rotate(), "POST /v1/webhook/rotate"],
      [() => targa.webhook.replay("c"), "POST /v1/webhook/replay"],
    ];
    for (const [call, target] of without) {
      await call();
      expect(mock.last.target).toBe(target);
      expect(mock.last.headers).not.toHaveProperty("idempotency-key");
    }
  });
});

describe("batch and later verdicts", () => {
  it("batch sends every event and reads each result", async () => {
    const mock = new Mock(
      reply(
        200,
        {
          results: [
            { event_id: "e1", verdict: VERDICT },
            { event_id: "e2", error: { code: "text_too_long", status: 413 } },
            { event_id: "e3", stored: true, new: 1 },
          ],
        },
        { "Targa-Request-Id": "req_b" },
      ),
    );
    const batch = await mock
      .client()
      .batch([EVENT, { id: "e2", space: { id: "s1" }, actor: "a2", kind: "join", time: "t" }]);
    expect(mock.last.target).toBe("POST /v1/events/batch");
    const sent = mock.last.body as { mode: string; events: Record<string, unknown>[] };
    expect(sent.mode).toBe("judge");
    expect(sent.events[0]).toMatchObject({ id: "e1", kind: "message", space: { id: "s1" } });
    expect(sent.events[1]).toEqual({
      id: "e2",
      space: { id: "s1" },
      actor: { id: "a2" },
      kind: "join",
      time: "t",
    });
    expect(batch.results[0]?.verdict?.level).toBe("red");
    expect(batch.results[0]?.verdict?.meta.requestId).toBe("req_b");
    expect(batch.results[1]?.error?.code).toBe("text_too_long");
    expect(batch.results[2]).toEqual({ event_id: "e3", stored: true, new: 1 });
    expect(batch.meta.requestId).toBe("req_b");
  });

  it("batch takes backfill mode, any iterable, and an answer without results", async () => {
    const mock = new Mock(reply(200, {}));
    const batch = await mock.client().batch(new Set([EVENT]), "backfill");
    expect((mock.last.body as { mode: string }).mode).toBe("backfill");
    expect(batch.results).toEqual([]);
  });

  it("verdicts reads one page", async () => {
    const mock = new Mock(
      reply(200, { verdicts: [VERDICT, CONVERSATION], next_cursor: "c2", has_more: true }),
    );
    const targa = mock.client();
    const page = await targa.verdicts();
    expect(mock.last.target).toBe("GET /v1/verdicts?limit=100");
    expect(mock.last.rawBody).toBeUndefined();
    expect(mock.last.headers).not.toHaveProperty("content-type");
    expect(page.verdicts.map((verdict) => verdict.scope)).toEqual(["event", "conversation"]);
    expect(page.verdicts[1]?.actors?.[0]?.part).toBe("lead");
    expect(page.verdicts[1]?.meta.status).toBe(200);
    expect(page.next_cursor).toBe("c2");
    expect(page.has_more).toBe(true);
    expect(page.meta.status).toBe(200);

    await targa.verdicts({ cursor: "c 2&x", limit: 5 });
    expect(mock.last.target).toBe("GET /v1/verdicts?cursor=c+2%26x&limit=5");
    await targa.verdicts({ cursor: null });
    expect(mock.last.target).toBe("GET /v1/verdicts?limit=100");
  });

  it("iterVerdicts follows the cursor while more are waiting", async () => {
    const mock = new Mock(
      reply(200, { verdicts: [{ ...VERDICT, id: "v1" }], next_cursor: "c1", has_more: true }),
      reply(200, { verdicts: [], next_cursor: "c2", has_more: true }),
      reply(200, { verdicts: [{ ...VERDICT, id: "v2" }], next_cursor: "c3", has_more: false }),
    );
    const seen = await collect(mock.client().iterVerdicts({ cursor: "c0", limit: 1 }));
    expect(seen.map((verdict) => verdict.id)).toEqual(["v1", "v2"]);
    expect(seen[0]?.meta.status).toBe(200);
    expect(mock.requests.map((request) => request.target)).toEqual([
      "GET /v1/verdicts?cursor=c0&limit=1",
      "GET /v1/verdicts?cursor=c1&limit=1",
      "GET /v1/verdicts?cursor=c2&limit=1",
    ]);
  });

  it("an empty page without fields ends the iteration", async () => {
    const mock = new Mock(reply(200, {}));
    expect(await collect(mock.client().iterVerdicts())).toEqual([]);
    expect(mock.last.target).toBe("GET /v1/verdicts?limit=100");
  });
});

describe("feedback", () => {
  it("names a verdict or a case", async () => {
    const mock = new Mock(reply(204, undefined, { "Targa-Request-Id": "req_f" }));
    const targa = mock.client();
    const meta = await targa.feedback({ verdict_id: "vd_1", kind: "wrong", note: "a regular" });
    expect(mock.last.target).toBe("POST /v1/feedback");
    expect(mock.last.body).toEqual({ verdict_id: "vd_1", kind: "wrong", note: "a regular" });
    expect(meta.status).toBe(204);
    expect(meta.requestId).toBe("req_f");

    await targa.feedback({ case: "cs_1", kind: "confirmed" });
    expect(mock.last.body).toEqual({ case: "cs_1", kind: "confirmed" });

    await targa.undo("cs_1");
    expect(mock.last.body).toEqual({ case: "cs_1", kind: "undone" });
    await targa.undo("cs_1", "our mistake");
    expect(mock.last.body).toEqual({ case: "cs_1", kind: "undone", note: "our mistake" });

    await expect(targa.feedback({ kind: "wrong" })).rejects.toThrow(/verdict_id or a case/);
    expect(mock.requests).toHaveLength(4);
  });
});

const VIEW = {
  space_id: "s1",
  tier: "context",
  policy: "community",
  ruleset: "2027.02.1",
  settings: { strictness: { value: "standard", layer: "ruleset" } },
  idle_checks: ["join_flood"],
};

describe("spaces, actors and events", () => {
  it("spaces.set and spaces.settings", async () => {
    const mock = new Mock(reply(200, VIEW));
    const targa = mock.client();
    const config = {
      tier: "context",
      policy: "community",
      settings: { memory_window: "30d" },
    } as const;
    let view = await targa.spaces.set("room/1 ü?", config);
    expect(mock.last.target).toBe("PUT /v1/spaces/room%2F1%20%C3%BC%3F");
    expect(mock.last.body).toEqual(config);
    expect(view.settings.strictness?.layer).toBe("ruleset");
    expect(view.idle_checks).toEqual(["join_flood"]);

    view = await targa.spaces.settings("s1");
    expect(mock.last.target).toBe("GET /v1/spaces/s1/settings");
    expect(view.policy).toBe("community");
    expect(view.meta.status).toBe(200);
  });

  it("deletes", async () => {
    const mock = new Mock(reply(204));
    const targa = mock.client();
    expect((await targa.spaces.delete("s/1")).status).toBe(204);
    expect(mock.last.target).toBe("DELETE /v1/spaces/s%2F1");
    await targa.actors.delete("a 1");
    expect(mock.last.target).toBe("DELETE /v1/actors/a%201");
    await targa.events.delete("e#1", "s 1");
    expect(mock.last.target).toBe("DELETE /v1/events/e%231?space=s+1");
    await targa.policies.delete("my-policy");
    expect(mock.last.target).toBe("DELETE /v1/policies/my-policy");
    await targa.lists.remove("blocked_domains", "bad.example");
    expect(mock.last.target).toBe("DELETE /v1/lists/blocked_domains/bad.example");
    await targa.webhook.delete();
    expect(mock.last.target).toBe("DELETE /v1/webhook");
    expect(mock.requests.every((request) => request.rawBody === undefined)).toBe(true);
  });

  it("export yields each stored event, whatever the chunking", async () => {
    const text = '{"id":"e1","text":"ü","new":{"x":1}}\n\n{"id":"e2"}\n   \n{"id":"e3"}';
    const bytes = new TextEncoder().encode(text);
    // Cut inside the two-byte "ü" and inside a line.
    const cut = bytes.indexOf(0xc3) + 1;
    const chunks = [bytes.slice(0, cut), bytes.slice(cut, cut + 30), bytes.slice(cut + 30)];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });
    const mock = new Mock(raw(200, body, { "content-type": "application/x-ndjson" }));
    const rows = await collect(mock.client().spaces.export("s/1"));
    expect(mock.last.target).toBe("GET /v1/spaces/s%2F1/export");
    expect(rows).toEqual([{ id: "e1", text: "ü", new: { x: 1 } }, { id: "e2" }, { id: "e3" }]);
    expect(rows[0]?.meta.status).toBe(200);
  });

  it("export of nothing yields nothing", async () => {
    expect(await collect(new Mock(raw(200, null)).client().spaces.export("s1"))).toEqual([]);
    expect(await collect(new Mock(raw(200, "")).client().spaces.export("s1"))).toEqual([]);
  });

  it("export rejects on an error answer and when the stream is cut off", async () => {
    await expect(
      collect(new Mock(fail("not_found", 404)).client().spaces.export("nope")),
    ).rejects.toBeInstanceOf(NotFoundError);

    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls === 1) controller.enqueue(new TextEncoder().encode('{"id":"e1"}\n'));
        else controller.error(new TypeError("connection lost"));
      },
    });
    const seen: string[] = [];
    const error = (await rejection(
      (async () => {
        for await (const row of new Mock(raw(200, body)).client().spaces.export("s1")) {
          seen.push(row.id);
        }
      })(),
    )) as APIConnectionError;
    expect(seen).toEqual(["e1"]);
    expect(error).toBeInstanceOf(APIConnectionError);
    expect(error.message).toContain("cut off");
    expect((error.cause as Error).message).toBe("connection lost");
  });

  it("export closes the stream when the caller stops early", async () => {
    let cancelled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new TextEncoder().encode('{"id":"e1"}\n'));
      },
      cancel() {
        cancelled += 1;
      },
    });
    for await (const row of new Mock(raw(200, body)).client().spaces.export("s1")) {
      expect(row.id).toBe("e1");
      break;
    }
    expect(cancelled).toBe(1);
  });

  it("export is retried before the stream starts", async () => {
    const mock = new Mock(fail("unavailable", 503), raw(200, '{"id":"e1"}\n'));
    expect(await collect(mock.client().spaces.export("s1"))).toEqual([{ id: "e1" }]);
    expect(mock.requests).toHaveLength(2);
  });
});

describe("policies and lists", () => {
  it("policies", async () => {
    const mock = new Mock(
      reply(
        200,
        { policies: [{ name: "community", settings: {} }, { name: "mine", x: 1 }] },
        { "Targa-Request-Id": "req_p" },
      ),
    );
    const targa = mock.client();
    const policies = await targa.policies.list();
    expect(mock.last.target).toBe("GET /v1/policies");
    expect(Array.isArray(policies)).toBe(true);
    expect(policies.map((policy) => policy.name)).toEqual(["community", "mine"]);
    expect(policies[1]?.x).toBe(1);
    expect(policies.meta.requestId).toBe("req_p");

    mock.answers = [reply(200, { name: "mine", settings: { strictness: "strict" } })];
    const policy = await targa.policies.set("mine", { strictness: "strict" });
    expect(mock.last.target).toBe("PUT /v1/policies/mine");
    expect(mock.last.body).toEqual({ strictness: "strict" });
    expect(policy.settings.strictness).toBe("strict");

    mock.answers = [reply(200, {})];
    expect(await targa.policies.list()).toEqual([]);
  });

  it("lists.list pages through every entry", async () => {
    let mock = new Mock(
      reply(200, { entries: [{ value: "a1", note: "n" }], next_cursor: "c1" }),
      reply(200, { entries: [{ value: "a2" }], next_cursor: null }),
    );
    const entries = await collect(mock.client().lists.list("trusted_actors", { limit: 1 }));
    expect(entries).toEqual([{ value: "a1", note: "n" }, { value: "a2" }]);
    expect(entries[0]?.meta.status).toBe(200);
    expect(mock.requests.map((request) => request.target)).toEqual([
      "GET /v1/lists/trusted_actors?limit=1",
      "GET /v1/lists/trusted_actors?cursor=c1&limit=1",
    ]);

    mock = new Mock(reply(200, {}));
    expect(await collect(mock.client().lists.list("blocked_actors"))).toEqual([]);
    expect(mock.last.target).toBe("GET /v1/lists/blocked_actors");
  });

  it("lists.add", async () => {
    const mock = new Mock(reply(200, { value: "bad.example", note: "phish" }));
    const targa = mock.client();
    const entry = await targa.lists.add("blocked_domains", "bad.example", "phish");
    expect(mock.last.target).toBe("PUT /v1/lists/blocked_domains/bad.example");
    expect(mock.last.body).toEqual({ note: "phish" });
    expect(entry.note).toBe("phish");

    await targa.lists.add("blocked_actors", "user/7");
    expect(mock.last.target).toBe("PUT /v1/lists/blocked_actors/user%2F7");
    expect(mock.last.body).toEqual({});
  });
});

describe("usage and webhook", () => {
  it("usage", async () => {
    const mock = new Mock(reply(200, { period: "2027-02", events: 12, limit_micros: null }));
    const targa = mock.client();
    const usage = await targa.usage();
    expect(mock.last.target).toBe("GET /v1/usage");
    expect(usage).toEqual({ period: "2027-02", events: 12, limit_micros: null });
    await targa.usage("2027-01");
    expect(mock.last.target).toBe("GET /v1/usage?period=2027-01");
  });

  it("webhook calls", async () => {
    const mock = new Mock(reply(200, { url: "https://example.com/hook", secret: "whsec_abc" }));
    const targa = mock.client();
    let config = await targa.webhook.set("https://example.com/hook");
    expect(mock.last.target).toBe("PUT /v1/webhook");
    expect(mock.last.body).toEqual({ url: "https://example.com/hook" });
    expect(config.secret).toBe("whsec_abc");

    config = await targa.webhook.rotate();
    expect(mock.last.target).toBe("POST /v1/webhook/rotate");
    expect(mock.last.rawBody).toBeUndefined();
    expect(config.url).toBe("https://example.com/hook");

    mock.answers = [reply(202)];
    const meta = await targa.webhook.replay("c9");
    expect(mock.last.target).toBe("POST /v1/webhook/replay");
    expect(mock.last.body).toEqual({ cursor: "c9" });
    expect(meta.status).toBe(202);
  });
});

describe("response headers", () => {
  it("ignores values it cannot read", () => {
    const meta = metaFrom(
      200,
      new Headers({
        "RateLimit-Limit": "many",
        "RateLimit-Remaining": " ",
        "Retry-After": "soon",
        "Targa-Replayed": "TRUE",
      }),
    );
    expect(meta.rateLimit).toEqual({ limit: null, remaining: null, reset: null });
    expect(meta.retryAfter).toBeNull();
    expect(meta.replayed).toBe(true);
    expect(meta.headers["ratelimit-limit"]).toBe("many");
  });
});
