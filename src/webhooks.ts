import { parseObject, WebhookVerificationError } from "./errors";
import type {
  CaseActor,
  CaseEvent,
  Verdict,
  WebhookEnvelope,
  WebhookTestEnvelope,
} from "./types";

const SECRET_PREFIX = "whsec_";
/** Seconds a delivery's timestamp may be off. */
export const DEFAULT_TOLERANCE = 300;

/** A `Headers` object, or a plain record as Node gives (names in any case). */
export type HeadersLike =
  | { get(name: string): string | null }
  | Record<string, string | string[] | undefined>;

export interface VerifyOptions {
  /** Seconds the timestamp may be off. Default 300. */
  tolerance?: number;
  /** The current time, as seconds since 1970 or a `Date`. Default: the clock. */
  now?: number | Date;
}

const encoder = new TextEncoder();

function header(headers: HeadersLike, name: string): string {
  let value: string | string[] | null | undefined;
  if (typeof headers.get === "function") {
    value = (headers as { get(name: string): string | null }).get(name);
  } else {
    const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === name);
    value = entry?.[1] as string | string[] | undefined;
  }
  if (value === null || value === undefined) {
    throw new WebhookVerificationError(`the header ${name} is missing`);
  }
  return Array.isArray(value) ? value.join(" ") : value;
}

function fromBase64(value: string): Uint8Array | null {
  try {
    return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

async function importKey(secret: string): Promise<CryptoKey> {
  const bytes = fromBase64(
    secret.startsWith(SECRET_PREFIX) ? secret.slice(SECRET_PREFIX.length) : secret,
  );
  if (bytes === null) {
    throw new WebhookVerificationError("the webhook secret is not valid base64");
  }
  return crypto.subtle.importKey("raw", bytes as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

function toBytes(body: string | Uint8Array | ArrayBuffer): Uint8Array {
  if (typeof body === "string") return encoder.encode(body);
  return body instanceof Uint8Array ? body : new Uint8Array(body);
}

function signedContent(id: string, timestamp: string | number, body: Uint8Array): Uint8Array {
  const prefix = encoder.encode(`${id}.${timestamp}.`);
  const content = new Uint8Array(prefix.length + body.length);
  content.set(prefix);
  content.set(body, prefix.length);
  return content;
}

/** The `v1,…` signature of a delivery. Useful in a caller's own tests. */
export async function sign(
  secret: string,
  id: string,
  timestamp: string | number,
  rawBody: string | Uint8Array | ArrayBuffer,
): Promise<string> {
  const key = await importKey(secret);
  const content = signedContent(id, timestamp, toBytes(rawBody));
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, content as BufferSource));
  return `v1,${btoa(String.fromCharCode(...digest))}`;
}

/**
 * Checks a delivery and returns its envelope, or throws
 * `WebhookVerificationError`.
 *
 * The envelope's `type` says what `data` is: a verdict for
 * `verdict.created` (with its `cursor` in the feed), the address for
 * `webhook.test`. An envelope of a type this version does not know is
 * returned as it came.
 *
 * `secret` is one secret or several (during a rotation). `rawBody` is the
 * body exactly as received. Signatures are compared in constant time.
 */
export async function verify(
  secret: string | readonly string[],
  headers: HeadersLike,
  rawBody: string | Uint8Array | ArrayBuffer,
  options: VerifyOptions = {},
): Promise<WebhookEnvelope> {
  const secrets = typeof secret === "string" ? [secret] : secret;
  if (secrets.length === 0) {
    throw new WebhookVerificationError("no webhook secret was given");
  }
  const id = header(headers, "webhook-id");
  const timestampText = header(headers, "webhook-timestamp");
  const signatures = header(headers, "webhook-signature");

  if (!/^\d+$/.test(timestampText)) {
    throw new WebhookVerificationError("the webhook timestamp is not a number");
  }
  const timestamp = Number(timestampText);
  const tolerance = options.tolerance ?? DEFAULT_TOLERANCE;
  const given = options.now ?? Date.now() / 1000;
  const now = given instanceof Date ? given.getTime() / 1000 : given;
  if (timestamp < now - tolerance) {
    throw new WebhookVerificationError("the webhook timestamp is too old");
  }
  if (timestamp > now + tolerance) {
    throw new WebhookVerificationError("the webhook timestamp is too far in the future");
  }

  const body = toBytes(rawBody);
  const content = signedContent(id, timestampText, body);
  const keys = await Promise.all(secrets.map(importKey));
  let matched = false;
  for (const candidate of signatures.split(" ")) {
    const signature = candidate.startsWith("v1,") ? fromBase64(candidate.slice(3)) : null;
    if (signature === null) continue;
    for (const key of keys) {
      // No early exit: every pair is checked, each in constant time by Web Crypto.
      const ok = await crypto.subtle.verify(
        "HMAC",
        key,
        signature as BufferSource,
        content as BufferSource,
      );
      matched = matched || ok;
    }
  }
  if (!matched) {
    throw new WebhookVerificationError("no signature matches");
  }

  const envelope = parseObject(new TextDecoder().decode(body));
  if (envelope === null) {
    throw new WebhookVerificationError("the webhook body is not a JSON object");
  }
  return envelope as WebhookEnvelope;
}

export type EventVerdictHandler = (verdict: Verdict) => unknown;
export type ConversationVerdictHandler = (
  verdict: Verdict,
  events: CaseEvent[],
  actors: CaseActor[],
) => unknown;
/** Gets the `webhook.test` envelope; `envelope.data.url` is the address tested. */
export type TestHandler = (envelope: WebhookTestEnvelope) => unknown;

/**
 * Routes verified deliveries to handlers.
 *
 * The event handler gets the verdict; the conversation handler gets the
 * verdict, its events and its actors; the test handler gets the envelope
 * `webhook.test` sent. `dispatch` resolves to what the
 * handler returned, or `undefined` when no handler applies.
 */
export class WebhookDispatcher {
  readonly secret: string | readonly string[];
  readonly tolerance: number;
  private eventHandler?: EventVerdictHandler;
  private conversationHandler?: ConversationVerdictHandler;
  private testHandler?: TestHandler;

  constructor(secret: string | readonly string[] = [], options: { tolerance?: number } = {}) {
    this.secret = secret;
    this.tolerance = options.tolerance ?? DEFAULT_TOLERANCE;
  }

  onEventVerdict(handler: EventVerdictHandler): this {
    this.eventHandler = handler;
    return this;
  }

  onConversationVerdict(handler: ConversationVerdictHandler): this {
    this.conversationHandler = handler;
    return this;
  }

  /** Called for the delivery `webhook.test` sends. */
  onTest(handler: TestHandler): this {
    this.testHandler = handler;
    return this;
  }

  /**
   * Calls the handler for an envelope that was already verified. A type or
   * scope this version does not know is ignored.
   */
  async dispatch(envelope: { type?: unknown; data?: unknown }): Promise<unknown> {
    if (envelope.type === "webhook.test") {
      return this.testHandler?.(envelope as WebhookTestEnvelope);
    }
    const verdict = envelope.data as Verdict | undefined;
    if (envelope.type !== "verdict.created" || typeof verdict !== "object" || verdict === null) {
      return undefined;
    }
    const scope = verdict.scope ?? "event";
    if (scope === "event" && this.eventHandler) {
      return this.eventHandler(verdict);
    }
    if (scope === "conversation" && this.conversationHandler) {
      return this.conversationHandler(verdict, verdict.events ?? [], verdict.actors ?? []);
    }
    return undefined;
  }

  /** Verifies a delivery with the dispatcher's secret, then dispatches it. */
  async handle(
    headers: HeadersLike,
    rawBody: string | Uint8Array | ArrayBuffer,
    options: { now?: number | Date } = {},
  ): Promise<unknown> {
    const envelope = await verify(this.secret, headers, rawBody, {
      tolerance: this.tolerance,
      now: options.now,
    });
    return this.dispatch(envelope);
  }
}
