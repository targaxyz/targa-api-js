import { Targa, type TargaOptions } from "../src/index";

export const KEY = `tg_test_${"k".repeat(40)}`;

export const VERDICT = {
  id: "vd_1",
  scope: "event",
  space_id: "s1",
  event_id: "e1",
  actor_id: "a1",
  level: "red",
  confidence: "high",
  recommended: "remove",
  reason: { category: "scam", basis: "targa", text: "Promises a guaranteed profit." },
  automated: true,
  final: true,
  mode: "live",
  tier: "rules",
  ruleset: "2027.02.1",
  memory: { events: 0, reach_hours: 0 },
  created_at: "2027-02-01T10:00:00Z",
} as const;

const { event_id: _event, actor_id: _actor, ...shared } = VERDICT;
export const CONVERSATION = {
  ...shared,
  id: "vd_2",
  scope: "conversation",
  case_id: "cs_1",
  events: [
    { id: "e1", part: "part", recommended: "remove" },
    { id: "e2", part: "bystander", recommended: "allow" },
  ],
  actors: [
    { id: "a1", part: "lead", recommended: "ban" },
    { id: "a2", part: "partner", recommended: "restrict" },
  ],
} as const;

export const EVENT = { id: "e1", space: "s1", actor: "a1", text: "hello" };

export interface Sent {
  method: string;
  url: string;
  /** Method, path and query, as sent. */
  target: string;
  headers: Record<string, string>;
  body: unknown;
  rawBody: string | undefined;
}

type Answer = (() => Response) | Error | ((url: string, init: RequestInit) => Promise<Response>);

/** One answer of the mock: a status, a JSON body, headers. */
export function reply(status = 200, body?: unknown, headers: Record<string, string> = {}): Answer {
  return () =>
    new Response(body === undefined ? null : JSON.stringify(body), {
      status,
      headers: {
        ...(body === undefined
          ? {}
          : { "content-type": status >= 400 ? "application/problem+json" : "application/json" }),
        ...headers,
      },
    });
}

export const NDJSON = { "content-type": "application/x-ndjson" };

/** A JSON `Response`, as the API sends it. */
export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** An answer with a body that is not JSON. */
export function raw(
  status: number,
  body: BodyInit | null,
  headers: Record<string, string> = {},
): Answer {
  return () => new Response(body, { status, headers });
}

export function problem(code: string, status: number, extra: Record<string, unknown> = {}) {
  return {
    type: `https://targa.dev/api/docs/errors#${code}`,
    title: `Title of ${code}`,
    status,
    code,
    ...extra,
  };
}

export function fail(
  code: string,
  status: number,
  headers: Record<string, string> = {},
  extra: Record<string, unknown> = {},
): Answer {
  return reply(status, problem(code, status, extra), headers);
}

/** A fake `fetch`. Answers in order; the last answer repeats. Never touches the network. */
export class Mock {
  answers: Answer[];
  requests: Sent[] = [];
  delays: number[] = [];

  constructor(...answers: Answer[]) {
    this.answers = answers.length ? answers : [reply(200, {})];
  }

  fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(init.headers as Record<string, string>)) {
      headers[name.toLowerCase()] = value;
    }
    const rawBody = init.body as string | undefined;
    this.requests.push({
      method: init.method as string,
      url,
      target: `${init.method} ${url.replace(/^https?:\/\/[^/]+/, "")}`,
      headers,
      body: rawBody === undefined ? undefined : JSON.parse(rawBody),
      rawBody,
    });
    const answer = this.answers[Math.min(this.requests.length, this.answers.length) - 1] as Answer;
    if (answer instanceof Error) throw answer;
    return answer.length === 0 ? (answer as () => Response)() : answer(url, init);
  };

  sleep = async (ms: number): Promise<void> => {
    this.delays.push(ms);
  };

  get last(): Sent {
    return this.requests[this.requests.length - 1] as Sent;
  }

  client(options: TargaOptions = {}): Targa {
    return new Targa(KEY, { fetch: this.fetch, sleep: this.sleep, ...options });
  }
}

/** A `fetch` that answers after `ms`, or rejects as a real one does when aborted first. */
export function slow(ms: number, answer: () => Response) {
  return (_url: string, init: RequestInit): Promise<Response> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(answer()), ms);
      (init.signal as AbortSignal).addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new DOMException("This operation was aborted", "AbortError"));
      });
    });
}

export async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
  const all: T[] = [];
  for await (const item of items) all.push(item);
  return all;
}

/** The rejection of a promise, or a failure when it resolves. */
export async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}
