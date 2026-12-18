import {
  AllowanceExhaustedError,
  APIConnectionError,
  APIError,
  APITimeoutError,
  errorFromResponse,
  EventInProgressError,
  IdempotencyInProgressError,
  parseObject,
  PaymentRequiredError,
  RateLimitedError,
  ServerError,
  SpaceDeletingError,
  type TargaError,
  UnexpectedResponseError,
} from "./errors";
import type {
  BatchMode,
  BatchResponse,
  EventInput,
  FeedbackInput,
  Health,
  KeyView,
  ListDeleted,
  ListEntries,
  ListEntry,
  ListEntryInput,
  ListKind,
  OnLimit,
  OnUnreachable,
  Page,
  Policy,
  ReplayQueued,
  ResponseMeta,
  SettingsPatch,
  Space,
  SpaceConfig,
  SpaceConfigPatch,
  SpaceSummary,
  StoredEvent,
  Time,
  Usage,
  Verdict,
  VerdictPage,
  WebhookConfig,
  WebhookTestResult,
  WebhookView,
  WithMeta,
} from "./types";
import { VERSION } from "./version";

export const DEFAULT_BASE_URL = "https://api.targa.dev";
export const USER_AGENT = `targa-api-js/${VERSION}`;

/** The first wait between tries, in milliseconds; it doubles on every try. */
const INITIAL_BACKOFF_MS = 250;
/** The longest wait this package picks itself. */
const MAX_BACKOFF_MS = 8000;
/** The longest `Retry-After` waited out by default. A longer one fails the call at once. */
export const MAX_RETRY_AFTER_MS = 30_000;
/** Milliseconds one try of `batch` may take by default: 1000 events may take the server 30 s. */
export const BATCH_TIMEOUT_MS = 60_000;
/** Milliseconds one try of `spaces.delete` may take by default: a delete may hold its call a minute. */
export const SPACE_DELETE_TIMEOUT_MS = 90_000;

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface TargaOptions {
  /** Default `https://api.targa.dev`. */
  baseUrl?: string;
  /** Milliseconds one try may take. Default 2000. */
  timeoutMs?: number;
  /**
   * Tries after the first, on network errors, `rate_limited`, 5xx and the
   * 409s that pass by themselves (`idempotency_in_progress`,
   * `event_in_progress`, `space_deleting`). Default 2.
   */
  maxRetries?: number;
  /**
   * The longest `Retry-After` waited out, in milliseconds. A longer one fails
   * the call at once, with the wait in `error.retryAfter`. Default 30000.
   */
  maxRetryAfterMs?: number;
  /**
   * What `check` does when Targa cannot be reached. `"allow"` (the default)
   * resolves to a local green verdict marked `degraded: "unreachable"`;
   * `"raise"` rejects.
   */
  onUnreachable?: OnUnreachable;
  /**
   * What `check` does when the free allowance is used up
   * (`allowance_exhausted`) or no credit is left (`payment_required`).
   * `"allow"` (the default) resolves to a local green verdict marked
   * `degraded: "allowance_exhausted"` or `"payment_required"`; `"raise"`
   * rejects. `check` takes it per call too.
   */
  onLimit?: OnLimit;
  /**
   * Called with the error and the event each time `check` fails open: log or
   * count it. An `AllowanceExhaustedError` says when the allowance is whole
   * again in `resetsAt`.
   */
  onFailOpen?: (error: TargaError, event: Record<string, unknown>) => void;
  /**
   * Sent as `Targa-Ruleset`. One ruleset runs at a time, so any value but
   * the one in force is refused.
   */
  ruleset?: string;
  /** The `fetch` to use. Default: the global one. */
  fetch?: FetchLike;
  /** How to wait between tries. Default: a timer. */
  sleep?: (ms: number) => Promise<void>;
}

/** Options of one call; they override the client's for that call. */
export interface RequestOptions {
  /** Milliseconds one try may take. */
  timeoutMs?: number;
  /** Tries after the first. */
  maxRetries?: number;
}

/** Options of `check`. */
export interface CheckOptions extends RequestOptions {
  /** Overrides the client's `onLimit` for this call. */
  onLimit?: OnLimit;
}

/** Options of a call that reads a list. */
export interface ListOptions extends RequestOptions {
  /** Where to start: the `cursor` of a pager, or a page's `next_cursor`. */
  cursor?: string | null;
  /** The page size, 1 to 500. The API's default is 100. */
  limit?: number;
}

/** Options of `laterVerdicts` and `iterLaterVerdicts`. */
export interface LaterVerdictsOptions extends ListOptions {
  /** Keep to one space's verdicts. */
  space?: string;
  /** Keep to one event's verdicts. Needs `space`. */
  eventId?: string;
}

/** Options of a `PUT`, `PATCH`, `DELETE` or `feedback` call. */
export interface IdempotentOptions extends RequestOptions {
  /**
   * The `Idempotency-Key`, 1 to 255 characters. Default: a new UUID per call,
   * reused on every retry. Keep your own and pass it again when you try again
   * yourself: the server then replays the saved answer.
   */
  idempotencyKey?: string;
}

type RetryRule = (error: TargaError) => boolean;

/** How one call is made. @internal */
interface Call {
  timeoutMs: number;
  maxRetries: number;
  idempotencyKey?: string;
  retry: RetryRule;
}

interface SendOptions {
  query?: Record<string, string | number | undefined | null>;
  body?: unknown;
  stream?: boolean;
  /** The fields a JSON answer must have. */
  required?: string[];
  call: Call;
}

interface Answer {
  response: Response;
  meta: ResponseMeta;
  text: string;
  /** Aborts the call; for a stream, to end it when it stalls. */
  controller: AbortController;
}

function numberOf(value: string | null): number | null {
  const parsed = value === null || value.trim() === "" ? Number.NaN : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Reads the headers of an answer. */
export function metaFrom(status: number, headers: Headers): ResponseMeta {
  const all: Record<string, string> = {};
  headers.forEach((value, name) => {
    all[name.toLowerCase()] = value;
  });
  return {
    status,
    requestId: headers.get("targa-request-id"),
    ruleset: headers.get("targa-ruleset"),
    replayed: headers.get("targa-replayed")?.toLowerCase() === "true",
    rateLimit: {
      limit: numberOf(headers.get("ratelimit-limit")),
      remaining: numberOf(headers.get("ratelimit-remaining")),
      reset: numberOf(headers.get("ratelimit-reset")),
    },
    retryAfter: numberOf(headers.get("retry-after")),
    deprecation: headers.get("targa-deprecation"),
    headers: all,
  };
}

const LOCAL_META: ResponseMeta = {
  status: null,
  requestId: null,
  ruleset: null,
  replayed: false,
  rateLimit: { limit: null, remaining: null, reset: null },
  retryAfter: null,
  deprecation: null,
  headers: {},
};

function withMeta<T extends object>(value: T, meta: ResponseMeta): WithMeta<T> {
  return Object.defineProperty(value, "meta", { value: meta, enumerable: false }) as WithMeta<T>;
}

/** Marks a verdict as read from the API (or made locally) and gives it its headers. */
function asVerdict(verdict: Verdict, meta: ResponseMeta, isLocal = false): WithMeta<Verdict> {
  Object.defineProperty(verdict, "isLocal", { value: isLocal, enumerable: false });
  return withMeta(verdict, meta);
}

function allowOrRaise<T extends string>(name: string, value: T): T {
  if (value !== "allow" && value !== "raise") {
    throw new TypeError(`${name} is "allow" or "raise"`);
  }
  return value;
}

function seg(value: string): string {
  return encodeURIComponent(value);
}

function queryString(query: SendOptions["query"] = {}): string {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(query)) {
    if (value !== undefined && value !== null) params.set(name, String(value));
  }
  const text = params.toString();
  return text ? `?${text}` : "";
}

/** The body of an event: the input with its defaults filled in. */
export function buildEvent(input: EventInput): Record<string, unknown> {
  const { wait_ms: waitMs, ...body } = input as EventInput & Record<string, unknown>;
  body.kind ??= "message";
  body.time ??= new Date().toISOString();
  if (typeof body.space === "string") body.space = { id: body.space };
  if (typeof body.actor === "string") body.actor = { id: body.actor };
  if (waitMs !== undefined) body.options = { ...body.options, wait_ms: waitMs };
  for (const name of ["id", "space", "actor"]) {
    if (!body[name]) throw new TypeError(`an event needs "${name}"`);
  }
  return body;
}

type LocalDegraded = "unreachable" | "allowance_exhausted" | "payment_required";

const LOCAL_REASONS: Record<LocalDegraded, string> = {
  unreachable: "Targa could not be reached, so the event was allowed.",
  allowance_exhausted: "The free allowance is used up, so the event was allowed unread.",
  payment_required: "No credit is left, so the event was allowed unread.",
};

/** The verdict `check` makes itself when it fails open: green, not final, marked local. */
function localVerdict(event: Record<string, unknown>, degraded: LocalDegraded): WithMeta<Verdict> {
  const verdict: Verdict = {
    id: "local",
    scope: "event",
    space_id: (event.space as { id: string }).id,
    event_id: event.id as string,
    actor_id: (event.actor as { id: string }).id,
    level: "green",
    confidence: "low",
    recommended: "allow",
    reason: { category: "none", basis: "targa", text: LOCAL_REASONS[degraded] },
    automated: true,
    final: false,
    mode: "live",
    tier: "rules",
    ruleset: "local",
    memory: { events: 0, reach_hours: 0 },
    degraded,
    created_at: new Date().toISOString(),
  };
  return asVerdict(verdict, LOCAL_META, true);
}

function rateLimited(error: TargaError): boolean {
  return (
    error instanceof RateLimitedError ||
    (error instanceof APIError && error.status === 429 && error.code === null)
  );
}

/**
 * Network errors, 5xx, `rate_limited` and the 409s that pass by themselves
 * (`idempotency_in_progress`, `event_in_progress`, `space_deleting`) are
 * tried again; nothing else is.
 */
function shouldRetry(error: TargaError): boolean {
  return (
    error instanceof APIConnectionError ||
    error instanceof ServerError ||
    error instanceof IdempotencyInProgressError ||
    error instanceof EventInProgressError ||
    error instanceof SpaceDeletingError ||
    rateLimited(error)
  );
}

/** What `check` marks its local verdict with after this error; `null` when it must reject. */
function failOpenAs(
  error: unknown,
  onUnreachable: OnUnreachable,
  onLimit: OnLimit,
): LocalDegraded | null {
  if (error instanceof APIConnectionError || error instanceof ServerError) {
    return onUnreachable === "allow" ? "unreachable" : null;
  }
  if (onLimit !== "allow") return null;
  if (error instanceof AllowanceExhaustedError) return "allowance_exhausted";
  return error instanceof PaymentRequiredError ? "payment_required" : null;
}

/** For `batch`: a try that timed out may still be running on the server. */
function retryUnlessTimedOut(error: TargaError): boolean {
  return shouldRetry(error) && !(error instanceof APITimeoutError);
}

/**
 * Milliseconds to wait before the next try: `Retry-After` when the server
 * sent one, else exponential backoff with jitter.
 */
export function retryDelay(attempt: number, retryAfter: number | null): number {
  if (retryAfter !== null) {
    return Math.max(retryAfter * 1000, 0);
  }
  const backoff = Math.min(INITIAL_BACKOFF_MS * 2 ** attempt, MAX_BACKOFF_MS);
  return backoff * (0.5 + Math.random() / 2);
}

/**
 * The base URL without its trailing `/`. Throws unless it is an absolute
 * `http` or `https` URL, so a typo fails at once and is never mistaken for
 * Targa being unreachable.
 */
export function checkBaseUrl(baseUrl: string): string {
  let url: URL | null = null;
  try {
    url = new URL(baseUrl);
  } catch {
    url = null;
  }
  if (
    url === null ||
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    !url.hostname ||
    url.search ||
    url.hash
  ) {
    throw new TypeError(
      `baseUrl must be an absolute http or https URL such as "${DEFAULT_BASE_URL}", not "${baseUrl}"`,
    );
  }
  return baseUrl.replace(/\/+$/, "");
}

function positive(name: string, value: number): number {
  if (!(value > 0)) throw new TypeError(`${name} must be more than 0`);
  return value;
}

function retries(value: number): number {
  // A NaN or a fraction (say, read from the environment) would retry for ever.
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError("maxRetries must be a whole number, not negative");
  }
  return value;
}

function notNegative(name: string, value: number): number {
  if (!(value >= 0 && value < Number.POSITIVE_INFINITY)) {
    throw new TypeError(`${name} must be a number of milliseconds, not negative`);
  }
  return value;
}

/** An idempotency key goes in a header: 1 to 255 printable ASCII characters. */
function goodKey(key: string): boolean {
  return key.length > 0 && key.length <= 255 && /^[\x20-\x7e]+$/.test(key);
}

function notTarga(answer: { status: number; meta: ResponseMeta }, why: string) {
  return new UnexpectedResponseError(
    `${answer.status}: ${why}; this is not an answer of the Targa API (is baseUrl right?)`,
    {
      status: answer.status,
      code: null,
      title: null,
      detail: null,
      pointer: null,
      requestId: answer.meta.requestId,
      type: null,
      body: {},
      meta: answer.meta,
    },
  );
}

function mediaType(meta: ResponseMeta): string {
  return (meta.headers["content-type"] ?? "").replace(/;.*$/s, "").trim().toLowerCase();
}

function isJson(meta: ResponseMeta): boolean {
  const media = mediaType(meta);
  return media === "application/json" || media.endsWith("+json");
}

function timerSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** A client of the Targa API. */
export class Targa {
  readonly baseUrl: string;
  readonly timeoutMs: number;
  readonly maxRetries: number;
  readonly maxRetryAfterMs: number;
  readonly onUnreachable: OnUnreachable;
  readonly onLimit: OnLimit;
  readonly onFailOpen: TargaOptions["onFailOpen"];
  readonly ruleset: string | undefined;

  readonly spaces: Spaces;
  readonly actors: Actors;
  readonly events: Events;
  readonly policies: Policies;
  readonly lists: Lists;
  readonly webhook: Webhook;

  readonly #apiKey: string;
  readonly #fetch: FetchLike;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(apiKey: string, options: TargaOptions = {}) {
    if (!apiKey) throw new TypeError("an API key is needed");
    const onUnreachable = allowOrRaise("onUnreachable", options.onUnreachable ?? "allow");
    const onLimit = allowOrRaise("onLimit", options.onLimit ?? "allow");
    const maxRetries = retries(options.maxRetries ?? 2);
    const fetchFn = options.fetch ?? globalThis.fetch;

    this.#apiKey = apiKey;
    // Called through a plain function: a bare `fetch` must not get this client as `this`.
    this.#fetch = (input, init) => fetchFn(input, init);
    this.#sleep = options.sleep ?? timerSleep;
    this.baseUrl = checkBaseUrl(options.baseUrl ?? DEFAULT_BASE_URL);
    this.timeoutMs = positive("timeoutMs", options.timeoutMs ?? 2000);
    this.maxRetries = maxRetries;
    this.maxRetryAfterMs = notNegative(
      "maxRetryAfterMs",
      options.maxRetryAfterMs ?? MAX_RETRY_AFTER_MS,
    );
    this.onUnreachable = onUnreachable;
    this.onLimit = onLimit;
    this.onFailOpen = options.onFailOpen;
    this.ruleset = options.ruleset;

    this.spaces = new Spaces(this);
    this.actors = new Actors(this);
    this.events = new Events(this);
    this.policies = new Policies(this);
    this.lists = new Lists(this);
    this.webhook = new Webhook(this);
  }

  // -- transport --------------------------------------------------------------

  /** The settings of one call: what the caller passed, else the client's. @internal */
  call(
    options: IdempotentOptions = {},
    extra: { defaultTimeoutMs?: number; extraTimeoutMs?: number; retry?: RetryRule } = {},
  ): Call {
    const key = options.idempotencyKey;
    if (key !== undefined && !goodKey(key)) {
      throw new TypeError("idempotencyKey must be 1 to 255 printable ASCII characters");
    }
    const base = options.timeoutMs ?? extra.defaultTimeoutMs ?? this.timeoutMs;
    return {
      timeoutMs: positive("timeoutMs", base) + (extra.extraTimeoutMs ?? 0),
      maxRetries: options.maxRetries === undefined ? this.maxRetries : retries(options.maxRetries),
      idempotencyKey: key,
      retry: extra.retry ?? shouldRetry,
    };
  }

  /** Makes one call, with retries. Resolves to an answer below 400 or rejects. @internal */
  async send(method: string, path: string, options: SendOptions): Promise<Answer> {
    const { call } = options;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.#apiKey}`,
      "User-Agent": USER_AGENT,
    };
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    if (this.ruleset) headers["Targa-Ruleset"] = this.ruleset;
    if (
      method === "PUT" ||
      method === "PATCH" ||
      method === "DELETE" ||
      path === "/v1/feedback"
    ) {
      // Made once and reused on every retry.
      headers["Idempotency-Key"] = call.idempotencyKey ?? crypto.randomUUID();
    }
    const url = this.baseUrl + path + queryString(options.query);
    const body = options.body === undefined ? undefined : JSON.stringify(options.body);

    for (let attempt = 0; ; attempt += 1) {
      let error: TargaError;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), call.timeoutMs);
      try {
        const response = await this.#fetch(url, {
          method,
          headers,
          body,
          signal: controller.signal,
        });
        const meta = metaFrom(response.status, response.headers);
        if (options.stream && response.status < 400) {
          return { response, meta, text: "", controller };
        }
        const text = await response.text();
        if (response.status < 400) return { response, meta, text, controller };
        error = errorFromResponse(response.status, meta, text);
      } catch (cause) {
        error = controller.signal.aborted
          ? new APITimeoutError(`no answer within ${call.timeoutMs} ms`, { cause })
          : new APIConnectionError(`the API could not be reached: ${String(cause)}`, { cause });
      } finally {
        clearTimeout(timer);
      }
      if (attempt >= call.maxRetries || !call.retry(error) || this.#tooLongToWait(error)) {
        throw error;
      }
      await this.#sleep(retryDelay(attempt, error instanceof APIError ? error.retryAfter : null));
    }
  }

  /**
   * `true` (and the error says why) when the server asked for a longer wait
   * than this client may spend: the call fails at once instead of retrying early.
   */
  #tooLongToWait(error: TargaError): boolean {
    const retryAfter = error instanceof APIError ? error.retryAfter : null;
    if (retryAfter === null || retryAfter * 1000 <= this.maxRetryAfterMs) return false;
    error.message +=
      `; not tried again: Retry-After is ${retryAfter} s,` +
      ` longer than maxRetryAfterMs (${this.maxRetryAfterMs} ms)`;
    return true;
  }

  /** A call that answers with a JSON object. @internal */
  async json<T extends object>(
    method: string,
    path: string,
    options: SendOptions & { required: string[] },
  ): Promise<WithMeta<T>> {
    // Every JSON answer names a field it must have: a wrong baseUrl never passes.
    return decode<T>(await this.send(method, path, options), options.required);
  }

  /** A call that answers with one verdict. @internal */
  async verdictOf(path: string, options: RequestOptions): Promise<WithMeta<Verdict>> {
    const verdict = await this.json<Verdict>("GET", path, {
      call: this.call(options),
      required: VERDICT_FIELDS,
    });
    return asVerdict(verdict, verdict.meta);
  }

  /** One page of a list, each item with the headers of the page. @internal */
  async page<T extends object>(
    path: string,
    query: SendOptions["query"],
    options: RequestOptions,
  ): Promise<WithMeta<Page<T>>> {
    const page = await this.json<Page<T>>("GET", path, {
      query,
      call: this.call(options),
      required: ["data", "has_more"],
    });
    for (const item of page.data) withMeta(item, page.meta);
    return page;
  }

  /** A pager over a list that ends: its cursor is `null` after the last page. @internal */
  pager<T extends object>(path: string, options: ListOptions): Pager<WithMeta<T>> {
    return new Pager<WithMeta<T>>(
      (cursor) => this.page<T>(path, { cursor, limit: options.limit }, options),
      options.cursor,
    );
  }

  /** A call that answers with no body. @internal */
  async empty(method: string, path: string, options: SendOptions): Promise<ResponseMeta> {
    return (await this.send(method, path, options)).meta;
  }

  // -- events and verdicts ----------------------------------------------------

  /** What the key that calls is: its project, scope, tier, limits and ruleset (`GET /v1/key`). */
  async key(options: RequestOptions = {}): Promise<WithMeta<KeyView>> {
    return this.json<KeyView>("GET", "/v1/key", {
      call: this.call(options),
      required: ["project_id", "scope"],
    });
  }

  /**
   * Sends one event and resolves to its verdict (`POST /v1/events`).
   * `kind` defaults to `"message"` and `time` to now.
   *
   * When Targa cannot be reached, or the free allowance or the credit is used
   * up, it resolves to a local verdict instead (see `onUnreachable` and
   * `onLimit`): green, `isLocal: true`, `final: false`, and `degraded` says why.
   */
  async check(event: EventInput, options: CheckOptions = {}): Promise<WithMeta<Verdict>> {
    const body = buildEvent(event);
    const onLimit = allowOrRaise("onLimit", options.onLimit ?? this.onLimit);
    const waitMs = (body.options as { wait_ms?: number } | undefined)?.wait_ms ?? 0;
    const call = this.call(options, { extraTimeoutMs: waitMs });
    let answer: Answer;
    try {
      answer = await this.send("POST", "/v1/events", { body, call });
    } catch (error) {
      const degraded = failOpenAs(error, this.onUnreachable, onLimit);
      if (degraded === null) throw error;
      this.onFailOpen?.(error as TargaError, body);
      return localVerdict(body, degraded);
    }
    const verdict = decode<Verdict>(answer, VERDICT_FIELDS);
    return asVerdict(verdict, verdict.meta);
  }

  /**
   * Sends up to 1000 events, oldest first (`POST /v1/events/batch`).
   * `mode: "backfill"` loads history into memory and returns no verdicts.
   * A try may take `BATCH_TIMEOUT_MS` (60 s) or the client's timeout,
   * whichever is longer. A try that timed out is not sent again: the server
   * may still be working on it, and sending the batch again returns each
   * verdict already made.
   */
  async batch(
    events: Iterable<EventInput>,
    mode: BatchMode = "judge",
    options: RequestOptions = {},
  ): Promise<WithMeta<BatchResponse>> {
    const body = { mode, events: Array.from(events, (event) => buildEvent(event)) };
    const call = this.call(options, {
      defaultTimeoutMs: Math.max(this.timeoutMs, BATCH_TIMEOUT_MS),
      retry: retryUnlessTimedOut,
    });
    const batch = await this.json<BatchResponse>("POST", "/v1/events/batch", {
      body,
      call,
      required: ["results"],
    });
    for (const result of batch.results) {
      if (result.verdict) asVerdict(result.verdict, batch.meta);
    }
    return batch;
  }

  /**
   * One page of later verdicts, oldest first (`GET /v1/verdicts`): those that
   * were not the direct answer of a call. `space` keeps to one space, and
   * `eventId` (with `space`) to one event. The page's `next_cursor` is never
   * `null`: pass it back to read on, also after an empty page.
   */
  async laterVerdicts(options: LaterVerdictsOptions = {}): Promise<WithMeta<VerdictPage>> {
    if (options.eventId !== undefined && options.space === undefined) {
      throw new TypeError("eventId needs space");
    }
    const page = await this.page<Verdict>(
      "/v1/verdicts",
      {
        cursor: options.cursor,
        limit: options.limit ?? 100,
        space: options.space,
        event_id: options.eventId,
      },
      options,
    );
    for (const verdict of page.data) asVerdict(verdict, page.meta);
    return page as WithMeta<VerdictPage>;
  }

  /**
   * Every later verdict from the cursor on, page after page, until none is
   * waiting. The pager's `cursor` is where to start next time: save it after
   * the loop and pass it back to read on without reading a verdict twice.
   *
   * ```ts
   * const pager = targa.iterLaterVerdicts({ cursor: saved });
   * for await (const verdict of pager) handle(verdict);
   * saved = pager.cursor;
   * ```
   */
  iterLaterVerdicts(options: LaterVerdictsOptions = {}): Pager<WithMeta<Verdict>> {
    return new Pager(
      (cursor) => this.laterVerdicts({ ...options, cursor }),
      options.cursor,
      true,
    );
  }

  /** Any verdict kept, direct or later, by its id (`GET /v1/verdicts/{id}`). */
  async getVerdict(id: string, options: RequestOptions = {}): Promise<WithMeta<Verdict>> {
    return this.verdictOf(`/v1/verdicts/${seg(id)}`, options);
  }

  /** Says something about a verdict or a case (`POST /v1/feedback`). */
  async feedback(feedback: FeedbackInput, options: IdempotentOptions = {}): Promise<ResponseMeta> {
    if (feedback.verdict_id === undefined && feedback.case_id === undefined) {
      throw new TypeError("feedback needs a verdict_id or a case_id");
    }
    return this.empty("POST", "/v1/feedback", { body: feedback, call: this.call(options) });
  }

  /** Tells Targa a moderator reversed a case: feedback of kind `undone`. */
  async undo(
    caseId: string,
    note?: string,
    options: IdempotentOptions = {},
  ): Promise<ResponseMeta> {
    return this.feedback({ case_id: caseId, kind: "undone", note }, options);
  }

  /** A month of use; `period` is `YYYY-MM` (`GET /v1/usage`). */
  async usage(period?: string, options: RequestOptions = {}): Promise<WithMeta<Usage>> {
    return this.json<Usage>("GET", "/v1/usage", {
      query: { period },
      call: this.call(options),
      required: ["period"],
    });
  }

  /** Whether the API is up, and the ruleset in force (`GET /v1/health`). */
  async health(options: RequestOptions = {}): Promise<WithMeta<Health>> {
    return this.json<Health>("GET", "/v1/health", {
      call: this.call(options),
      required: ["status"],
    });
  }
}

/** The fields an answer must have to be a verdict. */
const VERDICT_FIELDS = ["id", "level", "recommended"];

/**
 * Parses a JSON object answer. Anything else rejects with
 * `UnexpectedResponseError`: another content type, a body that is not a JSON
 * object, or one without the `required` fields.
 */
function decode<T extends object>(answer: Answer, required: string[]): WithMeta<T> {
  const where = { status: answer.response.status, meta: answer.meta };
  if (!isJson(answer.meta)) {
    const kind = answer.meta.headers["content-type"] || "none";
    throw notTarga(where, `the answer is not JSON (content type ${kind})`);
  }
  const data = parseObject(answer.text);
  if (data === null) throw notTarga(where, "the answer is not a JSON object");
  const missing = required.filter((name) => !(name in data));
  if (missing.length) throw notTarga(where, `the answer has no ${missing.join(", ")}`);
  return withMeta(data as T, answer.meta);
}

/**
 * Pages through a list, one item at a time (`for await`). `cursor` is where
 * to start next time: it moves on once every item of a page has been taken.
 * After the last page it is `null`, except on the feed of later verdicts,
 * which can be tailed: there it stays where the feed ended.
 */
export class Pager<T> implements AsyncIterableIterator<T> {
  /** Pass this back to read on from here. */
  cursor: string | null;
  readonly #page: (
    cursor: string | null,
  ) => Promise<{ data: T[]; next_cursor?: string | null; has_more?: boolean }>;
  readonly #tailable: boolean;
  #items: T[] = [];
  #next: string | null = null;
  #fetched = false;
  #done = false;

  /** @internal */
  constructor(
    page: (
      cursor: string | null,
    ) => Promise<{ data: T[]; next_cursor?: string | null; has_more?: boolean }>,
    cursor?: string | null,
    tailable = false,
  ) {
    this.#page = page;
    this.cursor = cursor ?? null;
    this.#tailable = tailable;
  }

  [Symbol.asyncIterator](): this {
    return this;
  }

  async next(): Promise<IteratorResult<T, undefined>> {
    while (this.#items.length === 0) {
      if (this.#fetched) {
        this.#fetched = false;
        // A feed that can be tailed keeps its place when a page names none.
        if (this.#next !== null || !this.#tailable) this.cursor = this.#next;
      }
      if (this.#done) return { done: true, value: undefined };
      const page = await this.#page(this.cursor);
      this.#fetched = true;
      this.#items.push(...page.data);
      this.#next = page.next_cursor || null;
      // A page that says more are waiting but gives no cursor would loop.
      this.#done = !(page.has_more === true && this.#next);
    }
    return { done: false, value: this.#items.shift() as T };
  }
}

/** The fields an answer must have to be a space. */
const SPACE_FIELDS = ["id", "resolved"];

/** Calls about spaces: `targa.spaces`. */
export class Spaces {
  readonly #client: Targa;
  constructor(client: Targa) {
    this.#client = client;
  }

  /**
   * Every space of the project, in order of id, page after page
   * (`GET /v1/spaces`). `limit` is the page size.
   */
  list(options: ListOptions = {}): Pager<WithMeta<SpaceSummary>> {
    return this.#client.pager<SpaceSummary>("/v1/spaces", options);
  }

  /**
   * One space: what was set (`config`) and the settings in force
   * (`resolved`) (`GET /v1/spaces/{id}`).
   */
  async get(id: string, options: RequestOptions = {}): Promise<WithMeta<Space>> {
    return this.#client.json<Space>("GET", `/v1/spaces/${seg(id)}`, {
      call: this.#client.call(options),
      required: SPACE_FIELDS,
    });
  }

  /**
   * Sets a space's tier, policy, overrides and staff (`PUT /v1/spaces/{id}`).
   * Replaces the whole configuration: what is left out goes back to its default.
   */
  async set(
    id: string,
    config: SpaceConfig,
    options: IdempotentOptions = {},
  ): Promise<WithMeta<Space>> {
    return this.#client.json<Space>("PUT", `/v1/spaces/${seg(id)}`, {
      body: config,
      call: this.#client.call(options),
      required: SPACE_FIELDS,
    });
  }

  /**
   * Changes only what is sent (`PATCH /v1/spaces/{id}`). A field sent as
   * `null` goes back to its default; a field left out stays. A list (`staff`,
   * `official_domains`, `settings.content_rules`) replaces the one kept.
   */
  async update(
    id: string,
    patch: SpaceConfigPatch,
    options: IdempotentOptions = {},
  ): Promise<WithMeta<Space>> {
    return this.#client.json<Space>("PATCH", `/v1/spaces/${seg(id)}`, {
      body: patch,
      call: this.#client.call(options),
      required: SPACE_FIELDS,
    });
  }

  /**
   * Erases the space's memory, verdicts and settings (`DELETE /v1/spaces/{id}`).
   * The delete waits for the work under way in the space, up to a minute, so
   * a try may take `SPACE_DELETE_TIMEOUT_MS` (90 s) or the client's timeout,
   * whichever is longer. For 24 hours after, events for the id are refused
   * with `SpaceDeletedError`, unless you set or update the space again.
   */
  async delete(id: string, options: IdempotentOptions = {}): Promise<ResponseMeta> {
    return this.#client.empty("DELETE", `/v1/spaces/${seg(id)}`, {
      call: this.#client.call(options, {
        defaultTimeoutMs: Math.max(this.#client.timeoutMs, SPACE_DELETE_TIMEOUT_MS),
      }),
    });
  }

  /**
   * Every stored event of the space, one at a time, in order of event time
   * (`GET /v1/spaces/{id}/export`, read as a stream, line by line as it arrives). `timeoutMs` also bounds
   * each wait for more of the stream: a stream that stalls longer rejects
   * with `APITimeoutError`.
   */
  async *export(
    id: string,
    options: RequestOptions = {},
  ): AsyncGenerator<WithMeta<StoredEvent>, void, undefined> {
    const call = this.#client.call(options);
    const answer = await this.#client.send("GET", `/v1/spaces/${seg(id)}/export`, {
      stream: true,
      call,
    });
    const { response, meta, controller } = answer;
    const where = { status: response.status, meta };
    const media = mediaType(meta);
    if (media !== "application/x-ndjson" && !isJson(meta)) {
      await response.body?.cancel().catch(() => undefined);
      const kind = meta.headers["content-type"] || "none";
      throw notTarga(where, `the export is not NDJSON (content type ${kind})`);
    }
    if (!response.body) return;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    // An idle timer: the stream must send something every timeoutMs.
    const read = () => {
      const timer = setTimeout(() => controller.abort(), call.timeoutMs);
      return reader.read().then(
        (result) => {
          clearTimeout(timer);
          return result;
        },
        (cause: unknown) => {
          clearTimeout(timer);
          throw controller.signal.aborted
            ? new APITimeoutError(`the export stalled: nothing for ${call.timeoutMs} ms`, { cause })
            : new APIConnectionError(`the export was cut off: ${String(cause)}`, { cause });
        },
      );
    };
    try {
      for (;;) {
        const { done, value } = await read();
        buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = done ? "" : (lines.pop() as string);
        for (const line of lines) {
          if (!line.trim()) continue;
          const row = parseObject(line);
          if (row === null) throw notTarga(where, "a line of the export is not a JSON object");
          yield withMeta(row as StoredEvent, meta);
        }
        if (done) return;
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }
}

/** Calls about actors: `targa.actors`. */
export class Actors {
  readonly #client: Targa;
  constructor(client: Targa) {
    this.#client = client;
  }

  /** Erases one actor's memory in every space (`DELETE /v1/actors/{id}`). */
  async delete(id: string, options: IdempotentOptions = {}): Promise<ResponseMeta> {
    return this.#client.empty("DELETE", `/v1/actors/${seg(id)}`, {
      call: this.#client.call(options),
    });
  }
}

/** Calls about stored events: `targa.events`. */
export class Events {
  readonly #client: Targa;
  constructor(client: Targa) {
    this.#client = client;
  }

  /**
   * The event's latest verdict: the final one once it exists, else the one
   * its call answered with (`GET /v1/spaces/{space}/events/{id}/verdict`).
   */
  async verdict(
    space: string,
    id: string,
    options: RequestOptions = {},
  ): Promise<WithMeta<Verdict>> {
    return this.#client.verdictOf(`/v1/spaces/${seg(space)}/events/${seg(id)}/verdict`, options);
  }

  /** Erases one stored event (`DELETE /v1/spaces/{space}/events/{id}`). */
  async delete(space: string, id: string, options: IdempotentOptions = {}): Promise<ResponseMeta> {
    return this.#client.empty("DELETE", `/v1/spaces/${seg(space)}/events/${seg(id)}`, {
      call: this.#client.call(options),
    });
  }
}

/** Calls about policies: `targa.policies`. */
export class Policies {
  readonly #client: Targa;
  constructor(client: Targa) {
    this.#client = client;
  }

  /**
   * Every policy, starter policies first, then the project's own by name,
   * page after page (`GET /v1/policies`).
   */
  list(options: ListOptions = {}): Pager<WithMeta<Policy>> {
    return this.#client.pager<Policy>("/v1/policies", options);
  }

  /** One policy, a starter policy or one of the project's own (`GET /v1/policies/{name}`). */
  async get(name: string, options: RequestOptions = {}): Promise<WithMeta<Policy>> {
    return this.#client.json<Policy>("GET", `/v1/policies/${seg(name)}`, {
      call: this.#client.call(options),
      required: ["name"],
    });
  }

  /** Creates or replaces a policy (`PUT /v1/policies/{name}`). */
  async set(
    name: string,
    settings: SettingsPatch,
    options: IdempotentOptions = {},
  ): Promise<WithMeta<Policy>> {
    return this.#client.json<Policy>("PUT", `/v1/policies/${seg(name)}`, {
      body: settings,
      call: this.#client.call(options),
      required: ["name"],
    });
  }

  /** Deletes a policy (`DELETE /v1/policies/{name}`). */
  async delete(name: string, options: IdempotentOptions = {}): Promise<ResponseMeta> {
    return this.#client.empty("DELETE", `/v1/policies/${seg(name)}`, {
      call: this.#client.call(options),
    });
  }
}

/** Calls about the project's lists: `targa.lists`. */
export class Lists {
  readonly #client: Targa;
  constructor(client: Targa) {
    this.#client = client;
  }

  /**
   * Every entry of a list from the cursor on, in order of value, page after
   * page (`GET /v1/lists/{kind}`). `limit` is the page size. The pager's
   * `cursor` is where to read on from.
   */
  list(kind: ListKind, options: ListOptions = {}): Pager<WithMeta<ListEntry>> {
    return this.#client.pager<ListEntry>(`/v1/lists/${seg(kind)}`, options);
  }

  /** Adds or updates an entry (`PUT /v1/lists/{kind}/{value}`). */
  async add(
    kind: ListKind,
    value: string,
    note?: string,
    options: IdempotentOptions = {},
  ): Promise<WithMeta<ListEntry>> {
    return this.#client.json<ListEntry>("PUT", `/v1/lists/${seg(kind)}/${seg(value)}`, {
      body: { note },
      call: this.#client.call(options),
      required: ["value"],
    });
  }

  /** Removes an entry (`DELETE /v1/lists/{kind}/{value}`). */
  async remove(
    kind: ListKind,
    value: string,
    options: IdempotentOptions = {},
  ): Promise<ResponseMeta> {
    return this.#client.empty("DELETE", `/v1/lists/${seg(kind)}/${seg(value)}`, {
      call: this.#client.call(options),
    });
  }

  /**
   * Adds or updates up to 1000 entries in one call
   * (`POST /v1/lists/{kind}/entries`): all of them, or none when one is not
   * valid. Resolves to the entries as stored. The values travel in the body,
   * so this also suits values a proxy might rewrite in a path.
   */
  async addMany(
    kind: ListKind,
    entries: Iterable<ListEntryInput>,
    options: RequestOptions = {},
  ): Promise<WithMeta<ListEntries>> {
    return this.#client.json<ListEntries>("POST", `/v1/lists/${seg(kind)}/entries`, {
      body: { entries: Array.from(entries) },
      call: this.#client.call(options),
      required: ["entries"],
    });
  }

  /**
   * Removes up to 1000 values in one call
   * (`POST /v1/lists/{kind}/entries/delete`). `deleted` is how many of them
   * were there: fewer than you sent when some were gone already, as after a
   * try whose answer was lost.
   */
  async removeMany(
    kind: ListKind,
    values: Iterable<string>,
    options: RequestOptions = {},
  ): Promise<WithMeta<ListDeleted>> {
    return this.#client.json<ListDeleted>("POST", `/v1/lists/${seg(kind)}/entries/delete`, {
      body: { values: Array.from(values) },
      call: this.#client.call(options),
      required: ["deleted"],
    });
  }
}

/** Calls about the project's webhook: `targa.webhook`. */
export class Webhook {
  readonly #client: Targa;
  constructor(client: Targa) {
    this.#client = client;
  }

  /**
   * The webhook's address and how its deliveries fare; never the secret
   * (`GET /v1/webhook`). Rejects with `NotFoundError` when none is set.
   */
  async get(options: RequestOptions = {}): Promise<WithMeta<WebhookView>> {
    return this.#client.json<WebhookView>("GET", "/v1/webhook", {
      call: this.#client.call(options),
      required: ["url", "pending"],
    });
  }

  /**
   * Sets the address (`PUT /v1/webhook`). The secret is shown once, when the
   * webhook is created; `secret` is `null` when it already existed. Keep the
   * `idempotencyKey` and pass it again if you try again yourself: a lost
   * answer then comes back with its secret.
   */
  async set(url: string, options: IdempotentOptions = {}): Promise<WithMeta<WebhookConfig>> {
    return this.#client.json<WebhookConfig>("PUT", "/v1/webhook", {
      body: { url },
      call: this.#client.call(options),
      required: ["url"],
    });
  }

  /**
   * Makes a new secret (`POST /v1/webhook/rotate`); the old one stays valid
   * 24 hours. Not idempotent: tried again only after `rate_limited`, since a
   * second rotation would end the old secret at once.
   */
  async rotate(options: RequestOptions = {}): Promise<WithMeta<WebhookConfig>> {
    return this.#client.json<WebhookConfig>("POST", "/v1/webhook/rotate", {
      call: this.#client.call(options, { retry: rateLimited }),
      required: ["url"],
    });
  }

  /** Removes the webhook (`DELETE /v1/webhook`). */
  async delete(options: IdempotentOptions = {}): Promise<ResponseMeta> {
    return this.#client.empty("DELETE", "/v1/webhook", { call: this.#client.call(options) });
  }

  /**
   * Sends one signed `webhook.test` delivery to the address now and resolves
   * to what came back (`POST /v1/webhook/test`). Tried again only after
   * `rate_limited`, so a lost answer does not send a second test.
   */
  async test(options: RequestOptions = {}): Promise<WithMeta<WebhookTestResult>> {
    return this.#client.json<WebhookTestResult>("POST", "/v1/webhook/test", {
      call: this.#client.call(options, { retry: rateLimited }),
      required: ["envelope_id", "delivered"],
    });
  }

  /**
   * Sends later verdicts again (`POST /v1/webhook/replay`): those after
   * `cursor`, or those made at or after `since`. Name exactly one. Tried
   * again only after `rate_limited`, so deliveries are not queued twice.
   */
  async replay(
    from: { cursor: string; since?: undefined } | { since: Time; cursor?: undefined },
    options: RequestOptions = {},
  ): Promise<WithMeta<ReplayQueued>> {
    const { cursor, since } = (from ?? {}) as { cursor?: string | null; since?: Time | null };
    const hasCursor = cursor !== undefined && cursor !== null;
    const hasSince = since !== undefined && since !== null;
    if (hasCursor === hasSince) {
      throw new TypeError("replay needs a cursor or a since, one of them");
    }
    return this.#client.json<ReplayQueued>("POST", "/v1/webhook/replay", {
      body: hasCursor ? { cursor } : { since },
      call: this.#client.call(options, { retry: rateLimited }),
      required: ["queued"],
    });
  }
}
