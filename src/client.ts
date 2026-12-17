import {
  APIConnectionError,
  APIError,
  APITimeoutError,
  errorFromResponse,
  parseObject,
  RateLimitedError,
  ServerError,
  type TargaError,
} from "./errors";
import type {
  BatchMode,
  BatchResponse,
  EventInput,
  FeedbackInput,
  ListEntry,
  ListKind,
  OnUnreachable,
  Policy,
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
/** The longest `Retry-After` that is waited out in full. */
const MAX_RETRY_AFTER_MS = 30_000;

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface TargaOptions {
  /** Default `https://api.targa.dev`. */
  baseUrl?: string;
  /** Milliseconds one try may take. Default 2000. */
  timeoutMs?: number;
  /** Tries after the first, on network errors, `rate_limited` and 5xx. Default 2. */
  maxRetries?: number;
  /**
   * What `check` does when Targa cannot be reached. `"allow"` (the default)
   * resolves to a green verdict marked `degraded: "unreachable"`; `"raise"` rejects.
   */
  onUnreachable?: OnUnreachable;
  /** Pin a ruleset (`Targa-Ruleset`). */
  ruleset?: string;
  /** The `fetch` to use. Default: the global one. */
  fetch?: FetchLike;
  /** How to wait between tries. Default: a timer. */
  sleep?: (ms: number) => Promise<void>;
}

interface SendOptions {
  query?: Record<string, string | number | undefined | null>;
  body?: unknown;
  stream?: boolean;
  extraTimeoutMs?: number;
}

interface Answer {
  response: Response;
  meta: ResponseMeta;
  text: string;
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

/** Network errors, 5xx and `rate_limited` are tried again; nothing else is. */
function shouldRetry(error: TargaError): boolean {
  return (
    error instanceof APIConnectionError ||
    error instanceof ServerError ||
    error instanceof RateLimitedError ||
    (error instanceof APIError && error.status === 429 && error.code === null)
  );
}

/**
 * Milliseconds to wait before the next try: `Retry-After` when the server
 * sent one, else exponential backoff with jitter.
 */
export function retryDelay(attempt: number, retryAfter: number | null): number {
  if (retryAfter !== null) {
    return Math.min(Math.max(retryAfter * 1000, 0), MAX_RETRY_AFTER_MS);
  }
  const backoff = Math.min(INITIAL_BACKOFF_MS * 2 ** attempt, MAX_BACKOFF_MS);
  return backoff * (0.5 + Math.random() / 2);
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
  readonly onUnreachable: OnUnreachable;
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
    const maxRetries = options.maxRetries ?? 2;
    if (maxRetries < 0) throw new TypeError("maxRetries must not be negative");
    const fetchFn = options.fetch ?? globalThis.fetch;

    this.#apiKey = apiKey;
    // Called through a plain function: a bare `fetch` must not get this client as `this`.
    this.#fetch = (input, init) => fetchFn(input, init);
    this.#sleep = options.sleep ?? timerSleep;
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? 2000;
    this.maxRetries = maxRetries;
    this.onUnreachable = onUnreachable;
    this.ruleset = options.ruleset;

    this.spaces = new Spaces(this);
    this.actors = new Actors(this);
    this.events = new Events(this);
    this.policies = new Policies(this);
    this.lists = new Lists(this);
    this.webhook = new Webhook(this);
  }

  // -- transport --------------------------------------------------------------

  /** Makes one call, with retries. Resolves to an answer below 400 or rejects. @internal */
  async send(method: string, path: string, options: SendOptions): Promise<Answer> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.#apiKey}`,
      "User-Agent": USER_AGENT,
    };
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    if (this.ruleset) headers["Targa-Ruleset"] = this.ruleset;
    if (method === "PUT" || method === "DELETE" || path === "/v1/feedback") {
      // Made once and reused on every retry.
      headers["Idempotency-Key"] = crypto.randomUUID();
    }
    const url = this.baseUrl + path + queryString(options.query);
    const body = options.body === undefined ? undefined : JSON.stringify(options.body);
    const timeoutMs = this.timeoutMs + (options.extraTimeoutMs ?? 0);

    for (let attempt = 0; ; attempt += 1) {
      let error: TargaError;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await this.#fetch(url, {
          method,
          headers,
          body,
          signal: controller.signal,
        });
        const meta = metaFrom(response.status, response.headers);
        if (options.stream && response.status < 400) return { response, meta, text: "" };
        const text = await response.text();
        if (response.status < 400) return { response, meta, text };
        error = errorFromResponse(response.status, meta, text);
      } catch (cause) {
        error = controller.signal.aborted
          ? new APITimeoutError(`no answer within ${timeoutMs} ms`, { cause })
          : new APIConnectionError(`the API could not be reached: ${String(cause)}`, { cause });
      } finally {
        clearTimeout(timer);
      }
      if (attempt >= this.maxRetries || !shouldRetry(error)) throw error;
      await this.#sleep(retryDelay(attempt, error instanceof APIError ? error.retryAfter : null));
    }
  }

  /** A call that answers with a JSON object. @internal */
  async json<T extends object>(
    method: string,
    path: string,
    options: SendOptions = {},
  ): Promise<WithMeta<T>> {
    return decode<T>(await this.send(method, path, options));
  }

  /** A call that answers with no body. @internal */
  async empty(method: string, path: string, options: SendOptions = {}): Promise<ResponseMeta> {
    return (await this.send(method, path, options)).meta;
  }

  // -- events and verdicts ----------------------------------------------------

  /**
   * Sends one event and resolves to its verdict (`POST /v1/events`).
   * `kind` defaults to `"message"` and `time` to now.
   */
  async check(event: EventInput): Promise<WithMeta<Verdict>> {
    const body = buildEvent(event);
    const waitMs = (body.options as { wait_ms?: number } | undefined)?.wait_ms ?? 0;
    try {
      return await this.json<Verdict>("POST", "/v1/events", { body, extraTimeoutMs: waitMs });
    } catch (error) {
      const unreachable = error instanceof APIConnectionError || error instanceof ServerError;
      if (unreachable && this.onUnreachable === "allow") return localVerdict(body);
      throw error;
    }
  }

  /**
   * Sends up to 1000 events, oldest first (`POST /v1/events/batch`).
   * `mode: "backfill"` loads history into memory and returns no verdicts.
   */
  async batch(
    events: Iterable<EventInput>,
    mode: BatchMode = "judge",
  ): Promise<WithMeta<BatchResponse>> {
    const body = { mode, events: Array.from(events, buildEvent) };
    const batch = await this.json<BatchResponse>("POST", "/v1/events/batch", { body });
    batch.results ??= [];
    for (const result of batch.results) {
      if (result.verdict) withMeta(result.verdict, batch.meta);
    }
    return batch;
  }

  /** One page of later verdicts, oldest first (`GET /v1/verdicts`). */
  async verdicts(
    options: { cursor?: string | null; limit?: number } = {},
  ): Promise<WithMeta<VerdictPage>> {
    const page = await this.json<VerdictPage>("GET", "/v1/verdicts", {
      query: { cursor: options.cursor, limit: options.limit ?? 100 },
    });
    page.verdicts ??= [];
    for (const verdict of page.verdicts) withMeta(verdict, page.meta);
    return page;
  }

  /** Every later verdict from the cursor on, page after page, until none is waiting. */
  async *iterVerdicts(
    options: { cursor?: string | null; limit?: number } = {},
  ): AsyncGenerator<WithMeta<Verdict>, void, undefined> {
    let cursor = options.cursor;
    for (;;) {
      const page = await this.verdicts({ cursor, limit: options.limit });
      yield* page.verdicts;
      if (!page.has_more) return;
      cursor = page.next_cursor;
    }
  }

  /** Says something about a verdict or a case (`POST /v1/feedback`). */
  async feedback(feedback: FeedbackInput): Promise<ResponseMeta> {
    if (feedback.verdict_id === undefined && feedback.case === undefined) {
      throw new TypeError("feedback needs a verdict_id or a case");
    }
    return this.empty("POST", "/v1/feedback", { body: feedback });
  }

  /** Tells Targa a moderator reversed a case: feedback of kind `undone`. */
  async undo(caseId: string, note?: string): Promise<ResponseMeta> {
    return this.feedback({ case: caseId, kind: "undone", note });
  }

  /** A month of use; `period` is `YYYY-MM` (`GET /v1/usage`). */
  async usage(period?: string): Promise<WithMeta<Usage>> {
    return this.json<Usage>("GET", "/v1/usage", { query: { period } });
  }
}

function decode<T extends object>(answer: Answer): WithMeta<T> {
  const data = parseObject(answer.text);
  if (data === null) {
    throw new APIError(`${answer.meta.status}: the answer is not a JSON object`, {
      status: answer.response.status,
      code: null,
      title: null,
      detail: null,
      pointer: null,
      requestId: answer.meta.requestId,
      type: null,
      body: {},
      meta: answer.meta,
    });
  }
  return withMeta(data as T, answer.meta);
}

/** Calls about spaces: `targa.spaces`. */
export class Spaces {
  readonly #client: Targa;
  constructor(client: Targa) {
    this.#client = client;
  }

  /** Sets a space's level, policy, overrides and staff (`PUT /v1/spaces/{id}`). */
  async set(id: string, config: SpaceConfig): Promise<WithMeta<SettingsView>> {
    return this.#client.json<SettingsView>("PUT", `/v1/spaces/${seg(id)}`, { body: config });
  }

  /** The settings in force (`GET /v1/spaces/{id}/settings`). */
  async settings(id: string): Promise<WithMeta<SettingsView>> {
    return this.#client.json<SettingsView>("GET", `/v1/spaces/${seg(id)}/settings`);
  }

  /** Erases the space's memory and settings (`DELETE /v1/spaces/{id}`). */
  async delete(id: string): Promise<ResponseMeta> {
    return this.#client.empty("DELETE", `/v1/spaces/${seg(id)}`);
  }

  /**
   * Every stored event of the space, one at a time
   * (`GET /v1/spaces/{id}/export`, read as a stream).
   */
  async *export(id: string): AsyncGenerator<WithMeta<StoredEvent>, void, undefined> {
    const { response, meta } = await this.#client.send("GET", `/v1/spaces/${seg(id)}/export`, {
      stream: true,
    });
    if (!response.body) return;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { done, value } = await reader.read().catch((cause: unknown) => {
          throw new APIConnectionError(`the export was cut off: ${String(cause)}`, { cause });
        });
        buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = done ? "" : (lines.pop() as string);
        for (const line of lines) {
          if (line.trim()) yield withMeta(JSON.parse(line) as StoredEvent, meta);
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
  async delete(id: string): Promise<ResponseMeta> {
    return this.#client.empty("DELETE", `/v1/actors/${seg(id)}`);
  }
}

/** Calls about stored events: `targa.events`. */
export class Events {
  readonly #client: Targa;
  constructor(client: Targa) {
    this.#client = client;
  }

  /** Erases one stored event (`DELETE /v1/events/{id}?space=`). */
  async delete(id: string, space: string): Promise<ResponseMeta> {
    return this.#client.empty("DELETE", `/v1/events/${seg(id)}`, { query: { space } });
  }
}

/** Calls about policies: `targa.policies`. */
export class Policies {
  readonly #client: Targa;
  constructor(client: Targa) {
    this.#client = client;
  }

  /** Every policy, starter policies first (`GET /v1/policies`). */
  async list(): Promise<WithMeta<Policy[]>> {
    const answer = await this.#client.json<{ policies?: Policy[] }>("GET", "/v1/policies");
    return withMeta(answer.policies ?? [], answer.meta);
  }

  /** Creates or replaces a policy (`PUT /v1/policies/{name}`). */
  async set(name: string, settings: SettingsPatch): Promise<WithMeta<Policy>> {
    return this.#client.json<Policy>("PUT", `/v1/policies/${seg(name)}`, { body: settings });
  }

  /** Deletes a policy (`DELETE /v1/policies/{name}`). */
  async delete(name: string): Promise<ResponseMeta> {
    return this.#client.empty("DELETE", `/v1/policies/${seg(name)}`);
  }
}

/** Calls about the tenant's lists: `targa.lists`. */
export class Lists {
  readonly #client: Targa;
  constructor(client: Targa) {
    this.#client = client;
  }

  /**
   * Every entry of a list, page after page (`GET /v1/lists/{kind}`).
   * `limit` is the page size.
   */
  async *list(
    kind: ListKind,
    options: { limit?: number } = {},
  ): AsyncGenerator<WithMeta<ListEntry>, void, undefined> {
    let cursor: string | null | undefined;
    for (;;) {
      const page = await this.#client.json<{ entries?: ListEntry[]; next_cursor?: string | null }>(
        "GET",
        `/v1/lists/${seg(kind)}`,
        { query: { cursor, limit: options.limit } },
      );
      for (const entry of page.entries ?? []) yield withMeta(entry, page.meta);
      cursor = page.next_cursor;
      if (!cursor) return;
    }
  }

  /** Adds or updates an entry (`PUT /v1/lists/{kind}/{value}`). */
  async add(kind: ListKind, value: string, note?: string): Promise<WithMeta<ListEntry>> {
    return this.#client.json<ListEntry>("PUT", `/v1/lists/${seg(kind)}/${seg(value)}`, {
      body: { note },
    });
  }

  /** Removes an entry (`DELETE /v1/lists/{kind}/{value}`). */
  async remove(kind: ListKind, value: string): Promise<ResponseMeta> {
    return this.#client.empty("DELETE", `/v1/lists/${seg(kind)}/${seg(value)}`);
  }
}

/** Calls about the webhook: `targa.webhook`. */
export class Webhook {
  readonly #client: Targa;
  constructor(client: Targa) {
    this.#client = client;
  }

  /** Sets the address (`PUT /v1/webhook`). The secret is shown once. */
  async set(url: string): Promise<WithMeta<WebhookConfig>> {
    return this.#client.json<WebhookConfig>("PUT", "/v1/webhook", { body: { url } });
  }

  /** Makes a new secret (`POST /v1/webhook/rotate`); the old one stays valid 24 hours. */
  async rotate(): Promise<WithMeta<WebhookConfig>> {
    return this.#client.json<WebhookConfig>("POST", "/v1/webhook/rotate");
  }

  /** Removes the webhook (`DELETE /v1/webhook`). */
  async delete(): Promise<ResponseMeta> {
    return this.#client.empty("DELETE", "/v1/webhook");
  }

  /** Sends the later verdicts after the cursor again (`POST /v1/webhook/replay`). */
  async replay(cursor: string): Promise<ResponseMeta> {
    return this.#client.empty("POST", "/v1/webhook/replay", { body: { cursor } });
  }
}
