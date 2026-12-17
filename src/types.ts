/**
 * The bodies of the Targa API. Field names are the names on the wire.
 *
 * Answers keep every field the API sends: each answer type has an index
 * signature, and a value this version does not know reads as a string.
 */

/** Any other string: a value added to the API after this version. */
type Other = string & {};

export type EventKind = "message" | "edit" | "join" | "leave" | "profile" | "report";
export type SpaceKind = "room" | "channel" | "direct";
export type ActorRole = "member" | "staff";
export type BatchMode = "judge" | "backfill";
export type Level = "green" | "amber" | "red" | Other;
export type Confidence = "low" | "medium" | "high" | Other;
export type Action = "allow" | "flag" | "remove" | "restrict" | "eject" | "ban";
/** What a conversation verdict recommends for a partner. */
export type PartnerAction = "flag" | "remove" | "restrict";
export type Category =
  | "none"
  | "spam"
  | "scam"
  | "impersonation"
  | "phishing"
  | "off_platform"
  | "payment"
  | "link"
  | "disguise"
  | "adult"
  | "flood"
  | "coordinated"
  | "your_rule"
  | "reported"
  | Other;
export type Basis = "targa" | "your_rule" | "reports" | Other;
export type Mode = "live" | "observe";
export type Tier = "rules" | "context" | "context_plus";
export type Scope = "event" | "conversation" | Other;
export type Strictness = "relaxed" | "standard" | "strict";
export type PmOffers = "anyone" | "established" | "nobody";
export type MemoryMode = "none" | "facts" | "full";
export type MemoryWindow = "24h" | "7d" | "30d" | "90d";
export type FeedbackKind = "wrong" | "undone" | "confirmed";
export type ListKind = "trusted_actors" | "blocked_actors" | "allowed_domains" | "blocked_domains";
export type OnUnreachable = "allow" | "raise";

/** A time on the wire is RFC 3339 text. A `Date` is converted. */
export type Time = string | Date;

// -- what a caller sends ------------------------------------------------------

export interface SpaceRef {
  id: string;
  kind?: SpaceKind;
}

export interface ActorRef {
  id: string;
  name?: string;
  username?: string;
  bio?: string;
  joined_at?: Time;
  role?: ActorRole;
}

export interface Target {
  event_id?: string;
  actor_id?: string;
}

export interface ContextEvent {
  id: string;
  actor_id: string;
  time: Time;
  text?: string;
  reply_to?: string;
}

export interface ContextActor {
  id: string;
  joined_at?: Time;
  role?: ActorRole;
  events?: number;
}

export interface InlineContext {
  events?: ContextEvent[];
  actors?: ContextActor[];
}

export interface FloodLimit {
  count: number;
  seconds: number;
  action: Action;
}

export interface ContentRule {
  phrase: string;
  action: Action;
}

export interface SettingsPatch {
  mode?: Mode;
  strictness?: Strictness;
  automatic_action?: boolean;
  first_message_links?: boolean;
  newcomer_days?: number;
  flood?: FloodLimit;
  pm_offers?: PmOffers;
  content_rules?: ContentRule[];
  report_threshold?: number;
  memory_mode?: MemoryMode;
  memory_window?: MemoryWindow;
  conversation_enabled?: boolean;
  conversation_observe?: boolean;
  conversation_partner_action?: PartnerAction;
  conversation_case_hours?: number;
  [key: string]: unknown;
}

export interface EventOptions {
  wait_ms?: number;
  settings?: SettingsPatch;
}

/**
 * One thing that happened. `id`, `space` and `actor` are needed; `kind`
 * defaults to `"message"` and `time` to now. `space` and `actor` take an id
 * or an object. `wait_ms` is a shorthand for `options.wait_ms`.
 */
export interface EventInput {
  id: string;
  kind?: EventKind;
  time?: Time;
  space: string | SpaceRef;
  actor: string | ActorRef;
  text?: string;
  links?: string[];
  reply_to?: string;
  thread?: string;
  via?: string;
  target?: Target;
  store?: boolean;
  context?: InlineContext;
  options?: EventOptions;
  wait_ms?: number;
  [key: string]: unknown;
}

export interface StaffMember {
  id?: string;
  name?: string;
  username?: string;
}

export interface SpaceConfig {
  tier?: Tier;
  policy?: string;
  settings?: SettingsPatch;
  staff?: StaffMember[];
  official_domains?: string[];
  [key: string]: unknown;
}

/** The body of `feedback`: name a verdict or a case. */
export interface FeedbackInput {
  verdict_id?: string;
  case?: string;
  kind: FeedbackKind;
  note?: string;
}

// -- what the API answers -----------------------------------------------------

/** What the headers of an answer said. */
export interface ResponseMeta {
  /** The HTTP status. `null` on a verdict made locally. */
  status: number | null;
  /** `Targa-Request-Id`. Quote it to support. */
  requestId: string | null;
  /** `Targa-Ruleset`: the ruleset that answered. */
  ruleset: string | null;
  /** `Targa-Replayed`: a repeated event or a replayed idempotent call. */
  replayed: boolean;
  /** `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset`. */
  rateLimit: { limit: number | null; remaining: number | null; reset: number | null };
  /** `Retry-After`, in seconds. */
  retryAfter: number | null;
  /** `Targa-Deprecation`: a date, when something in the call is going away. */
  deprecation: string | null;
  /** Every header, with lower-case names. */
  headers: Record<string, string>;
}

/** An answer with its response headers in `meta` (not enumerable, so not in JSON). */
export type WithMeta<T> = T & { readonly meta: ResponseMeta };

export interface Reason {
  category: Category;
  basis: Basis;
  text: string;
  [key: string]: unknown;
}

export interface Signal {
  code: string;
  actors?: string[];
  [key: string]: unknown;
}

export interface CaseEvent {
  id: string;
  part: "part" | "bystander" | Other;
  recommended: Action | Other;
  [key: string]: unknown;
}

export interface CaseActor {
  id: string;
  part: "lead" | "partner" | "bystander" | Other;
  recommended: Action | Other;
  [key: string]: unknown;
}

export interface Verdict {
  id: string;
  scope: Scope;
  space_id: string;
  event_id?: string;
  actor_id?: string;
  level: Level;
  confidence: Confidence;
  recommended: Action | Other;
  reason: Reason;
  automated: boolean;
  /** `false` while a deeper reading is still running. */
  final: boolean;
  mode: Mode | Other;
  tier: Tier | Other;
  ruleset: string;
  case?: string;
  signals?: Signal[];
  memory: { events: number; reach_hours: number; [key: string]: unknown };
  /** `spend_limit`, `reader_unavailable`, or `unreachable` on a verdict made locally. */
  degraded?: string;
  events?: CaseEvent[];
  actors?: CaseActor[];
  created: string;
  [key: string]: unknown;
}

export interface VerdictPage {
  verdicts: WithMeta<Verdict>[];
  next_cursor: string;
  has_more: boolean;
  [key: string]: unknown;
}

export interface Problem {
  type?: string;
  title?: string;
  status?: number;
  code?: string;
  detail?: string;
  pointer?: string;
  request_id?: string;
  [key: string]: unknown;
}

export interface BatchItemResult {
  event_id: string;
  verdict?: WithMeta<Verdict>;
  stored?: boolean;
  error?: Problem;
  [key: string]: unknown;
}

export interface BatchResponse {
  results: BatchItemResult[];
  [key: string]: unknown;
}

export interface ResolvedSetting {
  value: unknown;
  layer: "ruleset" | "policy" | "space" | "request" | Other;
  [key: string]: unknown;
}

export interface SettingsView {
  space_id: string;
  tier: Tier | Other;
  policy: string;
  ruleset: string;
  settings: Record<string, ResolvedSetting>;
  idle_checks: string[];
  [key: string]: unknown;
}

export interface Policy {
  name: string;
  settings: SettingsPatch;
  [key: string]: unknown;
}

export interface ListEntry {
  value: string;
  note?: string;
  [key: string]: unknown;
}

export interface UsageDay {
  day: string;
  events: number;
  readings: number;
  held: number;
  [key: string]: unknown;
}

export interface Usage {
  period: string;
  events: number;
  free_events: number;
  free_allowance: number;
  readings: number;
  held_now: number;
  held_average: number;
  spent_micros: number;
  limit_micros: number | null;
  credit_micros: number;
  days: UsageDay[];
  [key: string]: unknown;
}

export interface WebhookConfig {
  url: string;
  /**
   * Shown when the webhook is created and when it is rotated. `null` when
   * `set` changed the address of a webhook that already existed.
   */
  secret: string | null;
  [key: string]: unknown;
}

/** The answer of `webhook.replay`: how many deliveries were queued. */
export interface ReplayQueued {
  queued: number;
  [key: string]: unknown;
}

/** The answer of `health`. */
export interface Health {
  status: "ok" | Other;
  ruleset: string;
  [key: string]: unknown;
}

export interface WebhookEnvelope {
  id: string;
  type: string;
  created: string;
  data: Verdict;
  [key: string]: unknown;
}

/** A stored event, as one line of an export. */
export interface StoredEvent {
  id: string;
  /** The actor's id. */
  actor: string;
  time: string;
  kind: EventKind | Other;
  /** `null` for events without text, or once it has left memory. */
  text?: string | null;
  reply_to?: string | null;
  thread?: string | null;
  level?: Level;
  category?: Category;
  case?: string | null;
  [key: string]: unknown;
}
