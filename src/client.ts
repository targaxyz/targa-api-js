import {
  APIConnectionError,
  APIError,
  APITimeoutError,
  errorFromResponse,
  IdempotencyInProgressError,
  parseObject,
  RateLimitedError,
  ServerError,
  type TargaError,
  UnexpectedResponseError,
} from "./errors";
import type {
  BatchMode,
  BatchResponse,
  EventInput,
  FeedbackInput,
  Health,
  ListEntry,
  ListKind,
  OnUnreachable,
  Policy,
  ReplayQueued,
  ResponseMeta,
  SettingsPatch,
  SettingsView,
  SpaceConfig,
  StoredEvent,
  Usage,
  Verdict,
  VerdictPage,
  WebhookConfig,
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

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface TargaOptions {
  /** Default `https://api.targa.dev`. */
  baseUrl?: string;
  /** Milliseconds one try may take. Default 2000. */
  timeoutMs?: number;
  /**
   * Tries after the first, on network errors, `rate_limited`,
   * `idempotency_in_progress` and 5xx. Default 2.
   */
  maxRetries?: number;
  /**
   * The longest `Retry-After` waited out, in milliseconds. A longer one fails
   * the call at once, with the wait in `error.retryAfter`. Default 30000.
   */
  maxRetryAfterMs?: number;
  /**
   * What `check` does when Targa cannot be reached. `"allow"` (the default)
   * resolves to a green verdict marked `degraded: "unreachable"`; `"raise"` rejects.
   */
  onUnreachable?: OnUnreachable;
  /** Called with the error and the event each time `check` fails open: log or count it. */
  onFailOpen?: (error: TargaError, event: Record<string, unknown>) => void;
  /** Pin a ruleset (`Targa-Ruleset`). */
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

/** Options of a `PUT`, `DELETE` or `feedback` call. */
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

/** The verdict returned when Targa cannot be reached and the client fails open. */
function localVerdict(event: Record<string, unknown>): WithMeta<Verdict> {
  const verdict: Verdict = {
    id: "local",
    scope: "event",
    space_id: (event.space as { id: string }).id,
    event_id: event.id as string,
    actor_id: (event.actor as { id: string }).id,
    level: "green",
    confidence: "low",
    recommended: "allow",
    reason: {
      category: "none",
      basis: "targa",
      text: "Targa could not be reached, so the event was allowed.",
    },
    automated: true,
    final: true,
    mode: "live",
    tier: "rules",
    ruleset: "local",
    memory: { events: 0, reach_hours: 0 },
    degraded: "unreachable",
    created: new Date().toISOString(),
  };
  return withMeta(verdict, LOCAL_META);
}

function rateLimited(error: TargaError): boolean {
  return (
    error instanceof RateLimitedError ||
    (error instanceof APIError && error.status === 429 && error.code === null)
  );
}

/**
 * Network errors, 5xx, `rate_limited` and `idempotency_in_progress` are tried
 * again; nothing else is.
 */
function shouldRetry(error: TargaError): boolean {
  return (
    error instanceof APIConnectionError ||
    error instanceof ServerError ||
    error instanceof IdempotencyInProgressError ||
    rateLimited(error)
  );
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
    const onUnreachable = options.onUnreachable ?? "allow";
    if (onUnreachable !== "allow" && onUnreachable !== "raise") {
      throw new TypeError('onUnreachable is "allow" or "raise"');
    }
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
    if (method === "PUT" || method === "DELETE" || path === "/v1/feedback") {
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

  /** A call that answers with no body. @internal */
  async empty(method: string, path: string, options: SendOptions): Promise<ResponseMeta> {
    return (await this.send(method, path, options)).meta;
  }

  // -- events and verdicts ----------------------------------------------------

  /**
   * Sends one event and resolves to its verdict (`POST /v1/events`).
   * `kind` defaults to `"message"` and `time` to now.
   */
  async check(event: EventInput, options: RequestOptions = {}): Promise<WithMeta<Verdict>> {
    const body = buildEvent(event);
    const waitMs = (body.options as { wait_ms?: number } | undefined)?.wait_ms ?? 0;
    const call = this.call(options, { extraTimeoutMs: waitMs });
    let answer: Answer;
    try {
      answer = await this.send("POST", "/v1/events", { body, call });
    } catch (error) {
      const unreachable = error instanceof APIConnectionError || error instanceof ServerError;
      if (!unreachable || this.onUnreachable !== "allow") throw error;
      this.onFailOpen?.(error, body);
      return localVerdict(body);
    }
    return decode<Verdict>(answer, ["id", "level", "recommended"]);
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
      if (result.verdict) withMeta(result.verdict, batch.meta);
    }
    return batch;
  }

  /** One page of later verdicts, oldest first (`GET /v1/verdicts`). */
  async verdicts(
    options: { cursor?: string | null; limit?: number } & RequestOptions = {},
  ): Promise<WithMeta<VerdictPage>> {
    const page = await this.json<VerdictPage>("GET", "/v1/verdicts", {
      query: { cursor: options.cursor, limit: options.limit ?? 100 },
      call: this.call(options),
      required: ["verdicts"],
    });
    for (const verdict of page.verdicts) withMeta(verdict, page.meta);
    return page;
  }

  /**
   * Every later verdict from the cursor on, page after page, until none is
   * waiting. The pager's `cursor` is where to start next time: save it after
   * the loop and pass it back to read on without reading a verdict twice.
   *
   * ```ts
   * const pager = targa.iterVerdicts({ cursor: saved });
   * for await (const verdict of pager) handle(verdict);
   * saved = pager.cursor;
   * ```
   */
  iterVerdicts(
    options: { cursor?: string | null; limit?: number } & RequestOptions = {},
  ): VerdictPager {
    return new VerdictPager(this, options);
  }

  /** Says something about a verdict or a case (`POST /v1/feedback`). */
  async feedback(feedback: FeedbackInput, options: IdempotentOptions = {}): Promise<ResponseMeta> {
    if (feedback.verdict_id === undefined && feedback.case === undefined) {
      throw new TypeError("feedback needs a verdict_id or a case");
    }
    return this.empty("POST", "/v1/feedback", { body: feedback, call: this.call(options) });
  }

  /** Tells Targa a moderator reversed a case: feedback of kind `undone`. */
  async undo(
    caseId: string,
    note?: string,
    options: IdempotentOptions = {},
  ): Promise<ResponseMeta> {
    return this.feedback({ case: caseId, kind: "undone", note }, options);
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
 * Pages through a list, one item at a time. `cursor` is where to start next
 * time: it moves on once every item of a page has been taken.
 */
abstract class Pager<T> implements AsyncIterableIterator<T> {
  /** Pass this back to read on from here. */
  cursor: string | null;
  /** Whether the cursor goes back to `null` after the last page. */
  protected resetAtEnd = false;
  #items: T[] = [];
  #next: string | null = null;
  #fetched = false;
  #done = false;

  constructor(cursor: string | null | undefined) {
    this.cursor = cursor ?? null;
  }

  protected abstract page(
    cursor: string | null,
  ): Promise<{ items: T[]; next: string | null; more: boolean }>;

  [Symbol.asyncIterator](): this {
    return this;
  }

  async next(): Promise<IteratorResult<T, undefined>> {
    while (this.#items.length === 0) {
      if (this.#fetched) {
        this.#fetched = false;
        if (this.#next !== null || this.resetAtEnd) this.cursor = this.#next;
      }
      if (this.#done) return { done: true, value: undefined };
      const { items, next, more } = await this.page(this.cursor);
      this.#fetched = true;
      this.#items.push(...items);
      this.#next = next;
      // A page that says more are waiting but gives no cursor would loop.
      this.#done = !(more && next);
    }
    return { done: false, value: this.#items.shift() as T };
  }
}

/** What `iterVerdicts` returns: later verdicts, with the `cursor` to resume from. */
export class VerdictPager extends Pager<WithMeta<Verdict>> {
  readonly #client: Targa;
  readonly #options: { limit?: number } & RequestOptions;

  constructor(client: Targa, options: { cursor?: string | null; limit?: number } & RequestOptions) {
    super(options.cursor);
    this.#client = client;
    this.#options = options;
  }

  protected async page(cursor: string | null) {
    const page = await this.#client.verdicts({ ...this.#options, cursor });
    return { items: page.verdicts, next: page.next_cursor ?? null, more: page.has_more === true };
  }
}

/**
 * What `lists.list` returns: the entries, with the `cursor` to resume from
 * (`null` once the last page has been read).
 */
export class ListPager extends Pager<WithMeta<ListEntry>> {
  protected override resetAtEnd = true;
  readonly #client: Targa;
  readonly #kind: ListKind;
  readonly #options: { limit?: number } & RequestOptions;

  constructor(
    client: Targa,
    kind: ListKind,
    options: { cursor?: string | null; limit?: number } & RequestOptions,
  ) {
    super(options.cursor);
    this.#client = client;
    this.#kind = kind;
    this.#options = options;
  }

  protected async page(cursor: string | null) {
    const page = await this.#client.json<{ entries: ListEntry[]; next_cursor?: string | null }>(
      "GET",
      `/v1/lists/${seg(this.#kind)}`,
      {
        query: { cursor, limit: this.#options.limit },
        call: this.#client.call(this.#options),
        required: ["entries"],
      },
    );
    const next = page.next_cursor || null;
    return { items: page.entries.map((entry) => withMeta(entry, page.meta)), next, more: !!next };
  }
}

/** Calls about spaces: `targa.spaces`. */
export class Spaces {
  readonly #client: Targa;
  constructor(client: Targa) {
    this.#client = client;
  }

  /** Sets a space's level, policy, overrides and staff (`PUT /v1/spaces/{id}`). */
  async set(
    id: string,
    config: SpaceConfig,
    options: IdempotentOptions = {},
  ): Promise<WithMeta<SettingsView>> {
    return this.#client.json<SettingsView>("PUT", `/v1/spaces/${seg(id)}`, {
      body: config,
      call: this.#client.call(options),
      required: ["space_id"],
    });
  }

  /** The settings in force (`GET /v1/spaces/{id}/settings`). */
  async settings(id: string, options: RequestOptions = {}): Promise<WithMeta<SettingsView>> {
    return this.#client.json<SettingsView>("GET", `/v1/spaces/${seg(id)}/settings`, {
      call: this.#client.call(options),
      required: ["space_id"],
    });
  }

  /** Erases the space's memory and settings (`DELETE /v1/spaces/{id}`). */
  async delete(id: string, options: IdempotentOptions = {}): Promise<ResponseMeta> {
    return this.#client.empty("DELETE", `/v1/spaces/${seg(id)}`, {
      call: this.#client.call(options),
    });
  }

  /**
   * Every stored event of the space, one at a time
   * (`GET /v1/spaces/{id}/export`, read as a stream). `timeoutMs` also bounds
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

  /** Erases one stored event (`DELETE /v1/events/{id}?space=`). */
  async delete(id: string, space: string, options: IdempotentOptions = {}): Promise<ResponseMeta> {
    return this.#client.empty("DELETE", `/v1/events/${seg(id)}`, {
      query: { space },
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

  /** Every policy, starter policies first (`GET /v1/policies`). */
  async list(options: RequestOptions = {}): Promise<WithMeta<Policy[]>> {
    const answer = await this.#client.json<{ policies: Policy[] }>("GET", "/v1/policies", {
      call: this.#client.call(options),
      required: ["policies"],
    });
    return withMeta(answer.policies, answer.meta);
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

/** Calls about the tenant's lists: `targa.lists`. */
export class Lists {
  readonly #client: Targa;
  constructor(client: Targa) {
    this.#client = client;
  }

  /**
   * Every entry of a list from the cursor on, page after page
   * (`GET /v1/lists/{kind}`). `limit` is the page size. The pager's `cursor`
   * is where to read on from.
   */
  list(
    kind: ListKind,
    options: { limit?: number; cursor?: string | null } & RequestOptions = {},
  ): ListPager {
    return new ListPager(this.#client, kind, options);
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
}

/** Calls about the webhook: `targa.webhook`. */
export class Webhook {
  readonly #client: Targa;
  constructor(client: Targa) {
    this.#client = client;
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
   * Sends the later verdicts after the cursor again; without one, every
   * verdict kept (`POST /v1/webhook/replay`). Tried again only after
   * `rate_limited`, so deliveries are not queued twice.
   */
  async replay(
    cursor?: string | null,
    options: RequestOptions = {},
  ): Promise<WithMeta<ReplayQueued>> {
    return this.#client.json<ReplayQueued>("POST", "/v1/webhook/replay", {
      body: cursor === undefined || cursor === null ? undefined : { cursor },
      call: this.#client.call(options, { retry: rateLimited }),
      required: ["queued"],
    });
  }
}
