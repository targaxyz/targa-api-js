import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AllowanceExhaustedError,
  APIConnectionError,
  APIError,
  APITimeoutError,
  AuthenticationError,
  BadRequestError,
  ConflictError,
  DEFAULT_BASE_URL,
  IdempotencyInProgressError,
  NotFoundError,
  PayloadTooLargeError,
  PaymentRequiredError,
  PermissionDeniedError,
  RateLimitedError,
  ServerError,
  SpendLimitReachedError,
  Targa,
  TargaError,
  UnexpectedResponseError,
  VERSION,
  type EventInput,
} from "../src/index";
import { metaFrom, retryDelay } from "../src/client";
import {
  collect,
  CONVERSATION,
  EVENT,
  fail,
  jsonResponse,
  KEY,
  Mock,
  NDJSON,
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
    expect(() => new Targa(KEY, { timeoutMs: 0 })).toThrow(/timeoutMs must be more than 0/);
    // A NaN or a fraction, say read from the environment, must not retry for ever.
    for (const bad of [Number.NaN, 1.5, Number.POSITIVE_INFINITY]) {
      expect(() => new Targa(KEY, { maxRetries: bad })).toThrow(
        /maxRetries must be a whole number/,
      );
    }
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new Targa(KEY, { maxRetryAfterMs: bad })).toThrow(
        /maxRetryAfterMs must be a number of milliseconds/,
      );
    }
    expect(new Targa(KEY, { maxRetryAfterMs: 0 }).maxRetryAfterMs).toBe(0);
  });

  it.each(["api.targa.dev", "ftp://api.targa.dev", "https://", "", "https://x.test/?a=1", "https://x.test/#h"])(
    "refuses a base URL that is not absolute http(s): %s",
    (baseUrl) => {
      expect(() => new Targa(KEY, { baseUrl })).toThrow(
        /baseUrl must be an absolute http or https URL/,
      );
    },
  );

  it("uses the global fetch, called as a bare function", async () => {
    const seen: unknown[] = [];
    vi.stubGlobal("fetch", function (this: unknown, url: string) {
      seen.push(this, url);
      return Promise.resolve(jsonResponse({ period: "p" }));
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

  it.each([
    [{}, "<html>", "the answer is not JSON (content type text/plain;charset=UTF-8)"],
    [{ "content-type": "text/html" }, "<html>", "the answer is not JSON (content type text/html)"],
    [{ "content-type": "application/json" }, "<html>", "the answer is not a JSON object"],
    [{ "content-type": "application/json" }, "[1, 2]", "the answer is not a JSON object"],
    [{ "content-type": "application/json" }, "null", "the answer is not a JSON object"],
    [{ "content-type": "application/json" }, "7", "the answer is not a JSON object"],
    [{ "content-type": "application/json" }, "{}", "the answer has no id, level, recommended"],
    [
      { "content-type": "application/json; charset=utf-8" },
      '{"id":"x","level":"green"}',
      "the answer has no recommended",
    ],
  ] as const)(
    "never makes a green verdict of an answer that is not one (%j %s)",
    async (headers, body, why) => {
      for (const onUnreachable of ["allow", "raise"] as const) {
        const mock = new Mock(raw(200, body, { "Targa-Request-Id": "req_7", ...headers }));
        const error = (await rejection(
          mock.client({ onUnreachable }).check(EVENT),
        )) as UnexpectedResponseError;
        expect(error).toBeInstanceOf(UnexpectedResponseError);
        expect(error).toBeInstanceOf(APIError);
        expect(error.message).toBe(
          `200: ${why}; this is not an answer of the Targa API (is baseUrl right?)`,
        );
        expect(error.status).toBe(200);
        expect(error.code).toBeNull();
        expect(error.requestId).toBe("req_7");
        expect(mock.requests).toHaveLength(1);
      }
    },
  );

  it.each([
    ["period", (t: Targa) => t.usage()],
    ["space_id", (t: Targa) => t.spaces.set("s1", {})],
    ["space_id", (t: Targa) => t.spaces.settings("s1")],
    ["name", (t: Targa) => t.policies.set("p", {})],
    ["value", (t: Targa) => t.lists.add("blocked_actors", "a1")],
  ])("needs %s, so any JSON object is not enough", async (field, call) => {
    // Another JSON API behind a wrong baseUrl answers {"ok": true}: not Targa.
    const mock = new Mock(reply(200, { ok: true }));
    await expect(call(mock.client())).rejects.toThrow(`the answer has no ${field}`);
    await expect(call(new Mock(reply(200, { ok: true })).client())).rejects.toBeInstanceOf(
      UnexpectedResponseError,
    );
    expect(mock.requests).toHaveLength(1);
  });

  it("reads a +json answer", async () => {
    const mock = new Mock(raw(200, '{"period":"p"}', { "content-type": "x/y+json" }));
    expect((await mock.client().usage()).period).toBe("p");
    const empty = new Mock(raw(200, "{}", { "content-type": "" }));
    await expect(empty.client().usage()).rejects.toBeInstanceOf(UnexpectedResponseError);
    const none = new Mock(raw(200, null));
    await expect(none.client().usage()).rejects.toThrow(/not JSON \(content type none\)/);
  });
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
    const answer = () => jsonResponse(VERDICT);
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
    ["invalid_request", 400, BadRequestError],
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
    ["invalid_request", 400, BadRequestError],
    ["time_out_of_range", 400, BadRequestError],
    ["unauthorized", 401, AuthenticationError],
    ["payment_required", 402, PaymentRequiredError],
    ["spend_limit_reached", 402, SpendLimitReachedError],
    ["forbidden", 403, PermissionDeniedError],
    ["level_required", 403, PermissionDeniedError],
    ["not_found", 404, NotFoundError],
    ["idempotency_conflict", 409, ConflictError],
    ["idempotency_in_progress", 409, IdempotencyInProgressError],
    ["text_too_long", 413, PayloadTooLargeError],
    ["batch_too_large", 413, PayloadTooLargeError],
    ["body_too_large", 413, PayloadTooLargeError],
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
    [400, BadRequestError],
    [401, AuthenticationError],
    [403, PermissionDeniedError],
    [404, NotFoundError],
    [409, ConflictError],
    [413, PayloadTooLargeError],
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
    expect(error.constructor).toBe(BadRequestError);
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

  it("honour Retry-After in full up to the cap", async () => {
    const mock = new Mock(
      fail("rate_limited", 429, { "Retry-After": "3" }),
      fail("unavailable", 503, { "Retry-After": "0.5" }),
      fail("unavailable", 503, { "Retry-After": "30" }),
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

  it.each([
    [429, "rate_limited"],
    [503, "unavailable"],
  ] as const)("fail at once on a %i whose Retry-After is longer than the cap", async (status, code) => {
    let mock = new Mock(fail(code, status, { "Retry-After": "120" }), reply(200, { period: "p" }));
    const error = (await rejection(mock.client().usage())) as APIError;
    expect(error.code).toBe(code);
    expect(error.retryAfter).toBe(120);
    expect(error.message).toContain(
      "not tried again: Retry-After is 120 s, longer than maxRetryAfterMs (30000 ms)",
    );
    expect(mock.requests).toHaveLength(1);
    expect(mock.delays).toEqual([]);

    mock = new Mock(fail(code, status, { "Retry-After": "120" }), reply(200, { period: "p" }));
    expect((await mock.client({ maxRetryAfterMs: 300_000 }).usage()).period).toBe("p");
    expect(mock.delays).toEqual([120_000]);
  });

  it("a long Retry-After on check still fails open", async () => {
    const mock = new Mock(fail("unavailable", 503, { "Retry-After": "600" }));
    const verdict = await mock.client().check(EVENT);
    expect(verdict.degraded).toBe("unreachable");
    expect(mock.requests).toHaveLength(1);
  });

  it("try idempotency_in_progress again like a 503", async () => {
    const mock = new Mock(
      fail("idempotency_in_progress", 409, { "Retry-After": "1" }),
      reply(200, { url: "https://example.com/hook", secret: "whsec_abc" }),
    );
    const config = await mock
      .client()
      .webhook.set("https://example.com/hook", { idempotencyKey: "k-1" });
    expect(config.secret).toBe("whsec_abc");
    expect(mock.delays).toEqual([1000]);
    expect(mock.requests.map((r) => r.headers["idempotency-key"])).toEqual(["k-1", "k-1"]);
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
    const mock = new Mock(fail("unavailable", 503, { "Retry-After": "0.02" }), reply(200, { period: "p" }));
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

  it("may be chosen by the caller", async () => {
    const mock = new Mock(reply(204));
    const targa = mock.client();
    await targa.feedback({ verdict_id: "vd_1", kind: "wrong" }, { idempotencyKey: "fb-1" });
    await targa.undo("cs_1", undefined, { idempotencyKey: "fb-2" });
    await targa.spaces.delete("s1", { idempotencyKey: "sp-1" });
    await targa.actors.delete("a1", { idempotencyKey: "ac-1" });
    await targa.events.delete("e1", "s1", { idempotencyKey: "ev-1" });
    await targa.policies.delete("p", { idempotencyKey: "po-1" });
    await targa.lists.remove("blocked_actors", "a1", { idempotencyKey: "li-1" });
    await targa.webhook.delete({ idempotencyKey: "wh-1" });
    mock.answers = [reply(200, { url: "u", value: "v", name: "n", space_id: "s" })];
    await targa.spaces.set("s1", {}, { idempotencyKey: "sp-2" });
    await targa.policies.set("p", {}, { idempotencyKey: "po-2" });
    await targa.lists.add("blocked_actors", "a1", undefined, { idempotencyKey: "li-2" });
    await targa.webhook.set("https://example.com/hook", { idempotencyKey: "wh-2" });
    expect(mock.requests.map((r) => r.headers["idempotency-key"])).toEqual([
      "fb-1",
      "fb-2",
      "sp-1",
      "ac-1",
      "ev-1",
      "po-1",
      "li-1",
      "wh-1",
      "sp-2",
      "po-2",
      "li-2",
      "wh-2",
    ]);
    // A key goes in a header: anything but printable ASCII would fail on the wire.
    for (const bad of ["", "k".repeat(256), "clé-1", "k\n1", "k\t1"]) {
      await expect(targa.spaces.delete("s1", { idempotencyKey: bad })).rejects.toThrow(
        /idempotencyKey/,
      );
    }
    expect(mock.requests).toHaveLength(12);
  });

  it("lets a lost answer to webhook.set be replayed with the same key", async () => {
    const mock = new Mock(new TypeError("fetch failed"));
    const targa = mock.client();
    await expect(
      targa.webhook.set("https://example.com/hook", { idempotencyKey: "hook-1" }),
    ).rejects.toBeInstanceOf(APIConnectionError);
    mock.answers = [
      reply(200, { url: "https://example.com/hook", secret: "whsec_abc" }, { "Targa-Replayed": "true" }),
    ];
    const config = await targa.webhook.set("https://example.com/hook", { idempotencyKey: "hook-1" });
    expect(config.secret).toBe("whsec_abc");
    expect(config.meta.replayed).toBe(true);
    expect(new Set(mock.requests.map((r) => r.headers["idempotency-key"]))).toEqual(
      new Set(["hook-1"]),
    );
  });

  it("is sent on PUT, DELETE and feedback only", async () => {
    const mock = new Mock(
      reply(200, {
        ...VERDICT,
        results: [],
        verdicts: [],
        url: "u",
        queued: 0,
        status: "ok",
      }),
    );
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
      [() => targa.health(), "GET /v1/health"],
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

  it("batch takes backfill mode and any iterable, and wants results", async () => {
    const mock = new Mock(reply(200, { results: [] }));
    const batch = await mock.client().batch(new Set([EVENT]), "backfill");
    expect((mock.last.body as { mode: string }).mode).toBe("backfill");
    expect(batch.results).toEqual([]);

    const error = await rejection(new Mock(reply(200, {})).client().batch([EVENT]));
    expect(error).toBeInstanceOf(UnexpectedResponseError);
    expect((error as Error).message).toContain("has no results");
  });

  it("batch gets a timeout that fits the server, and is not sent again after one", async () => {
    vi.useFakeTimers();
    let aborted = 0;
    const hang = (_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        (init.signal as AbortSignal).addEventListener("abort", () => {
          aborted += 1;
          reject(new DOMException("aborted", "AbortError"));
        });
      });
    let mock = new Mock(hang);
    let pending = rejection(mock.client().batch([EVENT]));
    await vi.advanceTimersByTimeAsync(59_999);
    expect(aborted).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    const error = (await pending) as Error;
    expect(error).toBeInstanceOf(APITimeoutError);
    expect(error.message).toBe("no answer within 60000 ms");
    expect(mock.requests).toHaveLength(1);

    mock = new Mock(hang);
    pending = rejection(mock.client({ timeoutMs: 90_000 }).batch([EVENT]));
    await vi.advanceTimersByTimeAsync(90_000);
    expect(((await pending) as Error).message).toBe("no answer within 90000 ms");

    mock = new Mock(hang);
    pending = rejection(mock.client().batch([EVENT], "judge", { timeoutMs: 5, maxRetries: 3 }));
    await vi.advanceTimersByTimeAsync(5);
    expect(((await pending) as Error).message).toBe("no answer within 5 ms");
    expect(mock.requests).toHaveLength(1);
    vi.useRealTimers();

    // Refused before it started: tried again.
    mock = new Mock(
      fail("unavailable", 503, { "Retry-After": "1" }),
      new TypeError("fetch failed"),
      reply(200, { results: [] }),
    );
    expect((await mock.client().batch([EVENT])).results).toEqual([]);
    expect(mock.requests).toHaveLength(3);
  });

  it("every call takes its own timeout and retries", async () => {
    const mock = new Mock(slow(50, () => jsonResponse(VERDICT)));
    const targa = mock.client({ onUnreachable: "raise" });
    const error = (await rejection(targa.check(EVENT, { timeoutMs: 5, maxRetries: 0 }))) as Error;
    expect(error).toBeInstanceOf(APITimeoutError);
    expect(error.message).toBe("no answer within 5 ms");
    expect(mock.requests).toHaveLength(1);
    expect((await targa.check(EVENT, { timeoutMs: 1000 })).id).toBe("vd_1");
    mock.answers = [fail("unavailable", 503)];
    await expect(targa.usage(undefined, { maxRetries: 4 })).rejects.toBeInstanceOf(ServerError);
    expect(mock.requests).toHaveLength(7);
    await expect(targa.usage(undefined, { timeoutMs: 0 })).rejects.toThrow(
      /timeoutMs must be more than 0/,
    );
    await expect(targa.usage(undefined, { maxRetries: -1 })).rejects.toThrow(/maxRetries/);
  });

  it("check calls onFailOpen each time it fails open", async () => {
    const seen: Array<[unknown, unknown]> = [];
    const mock = new Mock(fail("unavailable", 503));
    const verdict = await mock
      .client({ onFailOpen: (error, event) => seen.push([error, event.id]) })
      .check(EVENT);
    expect(verdict.degraded).toBe("unreachable");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.[0]).toBeInstanceOf(ServerError);
    expect(seen[0]?.[1]).toBe("e1");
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

  it("an empty last page ends the iteration and keeps the cursor", async () => {
    const mock = new Mock(reply(200, { verdicts: [], next_cursor: "c5", has_more: false }));
    const pager = mock.client().iterVerdicts();
    expect(pager.cursor).toBeNull();
    expect(await collect(pager)).toEqual([]);
    expect(mock.last.target).toBe("GET /v1/verdicts?limit=100");
    expect(pager.cursor).toBe("c5");
  });

  it("a page without verdicts is not Targa", async () => {
    const error = await rejection(new Mock(reply(200, {})).client().verdicts());
    expect(error).toBeInstanceOf(UnexpectedResponseError);
  });

  it("a page with more but no cursor ends the iteration", async () => {
    const mock = new Mock(reply(200, { verdicts: [VERDICT], has_more: true }));
    const pager = mock.client().iterVerdicts({ cursor: "c0" });
    expect((await collect(pager)).map((v) => v.id)).toEqual(["vd_1"]);
    expect(mock.requests).toHaveLength(1);
    expect(pager.cursor).toBe("c0");
  });

  it("the pager cursor resumes where the caller stopped", async () => {
    const mock = new Mock(
      reply(200, {
        verdicts: [
          { ...VERDICT, id: "v1" },
          { ...VERDICT, id: "v2" },
        ],
        next_cursor: "c1",
        has_more: true,
      }),
      reply(200, { verdicts: [{ ...VERDICT, id: "v3" }], next_cursor: "c2", has_more: false }),
    );
    const targa = mock.client();
    const pager = targa.iterVerdicts({ cursor: "c0", maxRetries: 0 });
    expect((await pager.next()).value?.id).toBe("v1");
    expect(pager.cursor).toBe("c0");
    expect((await pager.next()).value?.id).toBe("v2");
    expect(pager.cursor).toBe("c0");
    expect((await pager.next()).value?.id).toBe("v3");
    expect(pager.cursor).toBe("c1");
    expect((await pager.next()).done).toBe(true);
    expect(pager.cursor).toBe("c2");
    expect(pager[Symbol.asyncIterator]()).toBe(pager);

    mock.answers = [reply(200, { verdicts: [], next_cursor: "c2", has_more: false })];
    const again = targa.iterVerdicts({ cursor: pager.cursor });
    expect(await collect(again)).toEqual([]);
    expect(mock.last.target).toBe("GET /v1/verdicts?cursor=c2&limit=100");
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
    expect(await collect(new Mock(raw(200, null, NDJSON)).client().spaces.export("s1"))).toEqual(
      [],
    );
    expect(await collect(new Mock(raw(200, "", NDJSON)).client().spaces.export("s1"))).toEqual([]);
  });

  it("export of something that is not NDJSON is not Targa", async () => {
    let error = await rejection(
      collect(new Mock(raw(200, "<html>", { "content-type": "text/html" })).client().spaces.export("s1")),
    );
    expect(error).toBeInstanceOf(UnexpectedResponseError);
    expect((error as Error).message).toContain("not NDJSON (content type text/html)");
    error = await rejection(
      collect(new Mock(raw(200, null, { "content-type": "" })).client().spaces.export("s1")),
    );
    expect((error as Error).message).toContain("content type none");
    error = await rejection(
      collect(new Mock(raw(200, '{"id":"e1"}\n[1]\n', NDJSON)).client().spaces.export("s1")),
    );
    expect((error as Error).message).toContain("a line of the export is not a JSON object");
    const rows = await collect(
      new Mock(raw(200, '{"id":"e1"}', { "content-type": "application/json" }))
        .client()
        .spaces.export("s1"),
    );
    expect(rows).toEqual([{ id: "e1" }]);
  });

  it("export rejects with a timeout when the stream stalls", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"id":"e1"}\n'));
      },
    });
    const fetchStalled = (_url: string, init: RequestInit) => {
      // A real fetch errors the body stream when the call is aborted.
      const reader = body.getReader();
      const signal = init.signal as AbortSignal;
      const aborted = new Promise<never>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const { done, value } = await Promise.race([reader.read(), aborted]);
          if (done) controller.close();
          else controller.enqueue(value);
        },
      });
      return Promise.resolve(new Response(stream, { status: 200, headers: NDJSON }));
    };
    const mock = new Mock(fetchStalled);
    const rows = mock.client().spaces.export("s1", { timeoutMs: 30, maxRetries: 0 });
    expect((await rows.next()).value?.id).toBe("e1");
    const started = Date.now();
    const error = (await rejection(rows.next())) as Error;
    expect(error).toBeInstanceOf(APITimeoutError);
    expect(error.message).toBe("the export stalled: nothing for 30 ms");
    expect(Date.now() - started).toBeLessThan(2000);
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
        for await (const row of new Mock(raw(200, body, NDJSON)).client().spaces.export("s1")) {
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
    for await (const row of new Mock(raw(200, body, NDJSON)).client().spaces.export("s1")) {
      expect(row.id).toBe("e1");
      break;
    }
    expect(cancelled).toBe(1);
  });

  it("export is retried before the stream starts", async () => {
    const mock = new Mock(fail("unavailable", 503), raw(200, '{"id":"e1"}\n', NDJSON));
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

    mock.answers = [reply(200, { policies: [] })];
    expect(await targa.policies.list()).toEqual([]);
  });

  it("lists.list pages through every entry", async () => {
    let mock = new Mock(
      reply(200, { entries: [{ value: "a1", note: "n" }], next_cursor: "c1" }),
      reply(200, { entries: [{ value: "a2" }], next_cursor: null }),
    );
    const pager = mock.client().lists.list("trusted_actors", { limit: 1 });
    const entries = await collect(pager);
    expect(pager.cursor).toBeNull();
    expect(entries).toEqual([{ value: "a1", note: "n" }, { value: "a2" }]);
    expect(entries[0]?.meta.status).toBe(200);
    expect(mock.requests.map((request) => request.target)).toEqual([
      "GET /v1/lists/trusted_actors?limit=1",
      "GET /v1/lists/trusted_actors?cursor=c1&limit=1",
    ]);

    mock = new Mock(reply(200, { entries: [], next_cursor: null }));
    expect(await collect(mock.client().lists.list("blocked_actors"))).toEqual([]);
    expect(mock.last.target).toBe("GET /v1/lists/blocked_actors");

    const error = await rejection(collect(new Mock(reply(200, {})).client().lists.list("blocked_actors")));
    expect(error).toBeInstanceOf(UnexpectedResponseError);
  });

  it("lists.list takes a cursor and says where it stopped", async () => {
    const mock = new Mock(
      reply(200, { entries: [{ value: "a3" }, { value: "a4" }], next_cursor: "c4" }),
    );
    const pager = mock.client().lists.list("trusted_actors", { cursor: "c2", maxRetries: 0 });
    expect((await pager.next()).value?.value).toBe("a3");
    expect(pager.cursor).toBe("c2");
    expect((await pager.next()).value?.value).toBe("a4");
    expect(mock.last.target).toBe("GET /v1/lists/trusted_actors?cursor=c2");
    mock.answers = [reply(200, { entries: [], next_cursor: "" })];
    expect((await pager.next()).done).toBe(true);
    expect(pager.cursor).toBeNull();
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

    mock.answers = [reply(200, { url: "https://example.com/new", secret: null })];
    config = await targa.webhook.set("https://example.com/new");
    expect(config.secret).toBeNull();

    mock.answers = [reply(202, { queued: 3 }, { "Targa-Request-Id": "req_r" })];
    const queued = await targa.webhook.replay("c9");
    expect(mock.last.target).toBe("POST /v1/webhook/replay");
    expect(mock.last.body).toEqual({ cursor: "c9" });
    expect(queued.queued).toBe(3);
    expect(queued.meta.status).toBe(202);
    expect(queued.meta.requestId).toBe("req_r");

    for (const cursor of [undefined, null]) {
      await targa.webhook.replay(cursor);
      expect(mock.last.rawBody).toBeUndefined();
      expect(mock.last.headers).not.toHaveProperty("content-type");
    }
  });

  it.each([
    ["unavailable", fail("unavailable", 503)],
    ["internal", fail("internal", 500)],
    ["a gateway page", raw(502, "bad gateway")],
    ["a network error", new TypeError("fetch failed")],
  ] as const)("rotate and replay are never tried again after %s", async (_name, answer) => {
    for (const call of ["rotate", "replay"] as const) {
      const mock = new Mock(answer, reply(200, { url: "u", secret: "whsec_2", queued: 1 }));
      await expect(mock.client().webhook[call]()).rejects.toBeInstanceOf(TargaError);
      expect(mock.requests).toHaveLength(1);
      expect(mock.last.headers).not.toHaveProperty("idempotency-key");
    }
  });

  it("rotate and replay are tried again after rate_limited", async () => {
    for (const call of ["rotate", "replay"] as const) {
      const mock = new Mock(
        fail("rate_limited", 429, { "Retry-After": "1" }),
        raw(429, "slow down"),
        reply(200, { url: "u", secret: "whsec_2", queued: 1 }),
      );
      await mock.client().webhook[call]();
      expect(mock.requests).toHaveLength(3);
    }
  });

  it("a rotate that timed out is not tried again", async () => {
    const mock = new Mock(slow(50, () => jsonResponse({ url: "u", secret: "s" })));
    const error = await rejection(mock.client().webhook.rotate({ timeoutMs: 5 }));
    expect(error).toBeInstanceOf(APITimeoutError);
    expect(mock.requests).toHaveLength(1);
  });

  it("health", async () => {
    const mock = new Mock(
      reply(200, { status: "ok", ruleset: "2027.02.1" }, { "Targa-Ruleset": "2027.02.1" }),
    );
    const health = await mock.client().health();
    expect(mock.last.target).toBe("GET /v1/health");
    expect(health).toEqual({ status: "ok", ruleset: "2027.02.1" });
    expect(health.meta.ruleset).toBe("2027.02.1");
    await expect(new Mock(raw(200, "<html>")).client().health()).rejects.toBeInstanceOf(
      UnexpectedResponseError,
    );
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
