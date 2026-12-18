import type { Problem, ResponseMeta } from "./types";

/** The base of every error of this package. */
export class TargaError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** The API could not be reached. */
export class APIConnectionError extends TargaError {}

/** The API did not answer in time. */
export class APITimeoutError extends APIConnectionError {}

/** A webhook delivery is not signed by Targa, or is too old or too new. */
export class WebhookVerificationError extends TargaError {}

export interface APIErrorFields {
  status: number;
  code: string | null;
  title: string | null;
  detail: string | null;
  pointer: string | null;
  requestId: string | null;
  type: string | null;
  body: Problem;
  meta: ResponseMeta;
}

/** The API answered with an error. */
export class APIError extends TargaError implements APIErrorFields {
  /** The HTTP status. */
  readonly status: number;
  /** The machine code, such as `rate_limited`. `null` when the answer carried none. */
  readonly code: string | null;
  /** The fixed title of the code. */
  readonly title: string | null;
  /** What went wrong this time. */
  readonly detail: string | null;
  /** The field at fault, as a JSON pointer. */
  readonly pointer: string | null;
  /** The id of the request. Quote it to support. */
  readonly requestId: string | null;
  /** The address of the kind of error. */
  readonly type: string | null;
  /** The whole problem body, unknown fields included. */
  readonly body: Problem;
  /** The response headers. */
  readonly meta: ResponseMeta;

  constructor(message: string, fields: APIErrorFields) {
    super(message);
    this.status = fields.status;
    this.code = fields.code;
    this.title = fields.title;
    this.detail = fields.detail;
    this.pointer = fields.pointer;
    this.requestId = fields.requestId;
    this.type = fields.type;
    this.body = fields.body;
    this.meta = fields.meta;
  }

  /** Seconds to wait, when the answer said so. */
  get retryAfter(): number | null {
    return this.meta.retryAfter;
  }
}

/** `unauthorized`: no key, or a key that does not exist or was revoked. */
export class AuthenticationError extends APIError {}
/** `forbidden`: the key may not do this. */
export class PermissionDeniedError extends APIError {}
/** `tier_required`: a setting, a tier or a mode the account's tier does not have. */
export class TierRequiredError extends PermissionDeniedError {}
/** `not_found`: the thing named does not exist. */
export class NotFoundError extends APIError {}
/** `rate_limited`: too many calls per second or in progress. */
export class RateLimitedError extends APIError {}
/** `allowance_exhausted`: the free allowance for the day or the month is used up. */
export class AllowanceExhaustedError extends APIError {
  /** When the allowance is whole again, when the answer said so. */
  get resetsAt(): Date | undefined {
    const at = typeof this.body.resets_at === "string" ? new Date(this.body.resets_at) : null;
    return at === null || Number.isNaN(at.getTime()) ? undefined : at;
  }
}
/** `payment_required`: no credit left. */
export class PaymentRequiredError extends APIError {}
/** 400: `invalid_request` or `time_out_of_range`. Fix the request; never retried. */
export class BadRequestError extends APIError {}
/**
 * 409: what the call collides with. On its own: `idempotency_conflict`, the
 * idempotency key was used with a different request.
 */
export class ConflictError extends APIError {}
/**
 * 409 `idempotency_in_progress`: a call with the same idempotency key is still
 * running. Retried like a 503, after `Retry-After`.
 */
export class IdempotencyInProgressError extends ConflictError {}
/**
 * 409 `event_in_progress`: the first call for this event is still running.
 * Retried after `Retry-After`; `check` never fails open on it.
 */
export class EventInProgressError extends ConflictError {}
/**
 * 409 `event_id_conflict`: the event id was used before in the space with a
 * different body. Never retried.
 */
export class EventIdConflictError extends ConflictError {}
/**
 * 409 `space_deleting`: the space is being deleted. Retried after
 * `Retry-After`; `check` never fails open on it.
 */
export class SpaceDeletingError extends ConflictError {}
/**
 * 409 `space_deleted`: an event for a space deleted in the last 24 hours.
 * Never retried: set or update the space to open it again.
 */
export class SpaceDeletedError extends ConflictError {}
/** 413: `text_too_long`, `batch_too_large` or `body_too_large`. */
export class PayloadTooLargeError extends APIError {}
/** A 5xx answer. Safe to retry. */
export class ServerError extends APIError {}
/**
 * The answer is not one the Targa API gives: not JSON, or not the shape the
 * call returns. Usually a wrong `baseUrl`. Never retried, and `check` never
 * fails open on it.
 */
export class UnexpectedResponseError extends APIError {}

type ErrorClass = new (message: string, fields: APIErrorFields) => APIError;

const BY_CODE = new Map<string | null, ErrorClass>([
  ["unauthorized", AuthenticationError],
  ["forbidden", PermissionDeniedError],
  ["tier_required", TierRequiredError],
  ["not_found", NotFoundError],
  ["rate_limited", RateLimitedError],
  ["allowance_exhausted", AllowanceExhaustedError],
  ["payment_required", PaymentRequiredError],
  ["invalid_request", BadRequestError],
  ["time_out_of_range", BadRequestError],
  ["idempotency_conflict", ConflictError],
  ["idempotency_in_progress", IdempotencyInProgressError],
  ["event_in_progress", EventInProgressError],
  ["event_id_conflict", EventIdConflictError],
  ["space_deleting", SpaceDeletingError],
  ["space_deleted", SpaceDeletedError],
  ["text_too_long", PayloadTooLargeError],
  ["batch_too_large", PayloadTooLargeError],
  ["body_too_large", PayloadTooLargeError],
]);

const BY_STATUS = new Map<number, ErrorClass>([
  [400, BadRequestError],
  [401, AuthenticationError],
  [403, PermissionDeniedError],
  [404, NotFoundError],
  [409, ConflictError],
  [413, PayloadTooLargeError],
]);

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** Parses JSON text; `null` when it is not a JSON object. */
export function parseObject(source: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    return null;
  }
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}

/** Builds the typed error for an answer of status 400 or more. */
export function errorFromResponse(status: number, meta: ResponseMeta, body: string): APIError {
  const problem: Problem = parseObject(body) ?? {};
  const code = text(problem.code);
  const title = text(problem.title);
  const detail = text(problem.detail);
  const ErrorType =
    BY_CODE.get(code) ?? BY_STATUS.get(status) ?? (status >= 500 ? ServerError : APIError);
  const summary = [status, code, title].filter(Boolean).join(" ");
  return new ErrorType(detail ? `${summary}: ${detail}` : summary, {
    status,
    code,
    title,
    detail,
    pointer: text(problem.pointer),
    requestId: text(problem.request_id) ?? meta.requestId,
    type: text(problem.type),
    body: problem,
    meta,
  });
}
