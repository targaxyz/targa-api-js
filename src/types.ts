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
export type OnLimit = "allow" | "raise";
export type KeyScope = "events" | "manage";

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

export type Platform = "community" | "classifieds" | "dating" | "jobs" | "rentals" | "gaming" | "support_chat";
/** What users may do with something that is not harmful by itself. */
export type May = "allow" | "flag" | "remove";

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
  platform?: Platform;
  may_share_contacts?: May;
  may_move_app?: May;
  may_ask_money?: May;
  may_pay_outside?: May;
  may_ask_documents?: May;
  may_post_links?: May;
  may_advertise?: May;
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

/**
 * The body of `spaces.update`: only what is sent changes. `null` puts a field
 * back to its default; a list replaces the one kept.
 */
export interface SpaceConfigPatch {
  tier?: Tier | null;
  policy?: string | null;
  settings?: { [K in keyof SettingsPatch]: SettingsPatch[K] | null } | null;
  staff?: StaffMember[] | null;
  official_domains?: string[] | null;
  [key: string]: unknown;
}

/** One entry of `lists.addMany`. */
export interface ListEntryInput {
  value: string;
  note?: string;
}

/** The body of `feedback`: name a verdict or a case. */
export interface FeedbackInput {
  verdict_id?: string;
  case_id?: string;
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
  /** The case the verdict belongs to. */
  case_id?: string;
  signals?: Signal[];
  memory: { events: number; reach_hours: number; [key: string]: unknown };
  /**
   * Set when the verdict comes from a lower tier than the space is on.
   * From the API: `spend_limit`, `no_credit` or `reader_unavailable`.
   * On a verdict this package made locally (the API never sends these):
   * `unreachable`, `allowance_exhausted` or `payment_required`.
   * More values may come.
   */
  degraded?: string;
  /**
   * On a later verdict of an event: the id of the `final: false` verdict the
   * event's call answered with, which this one finishes.
   */
  supersedes?: string;
  events?: CaseEvent[];
  actors?: CaseActor[];
  /** When the verdict was made. */
  created_at: string;
  /**
   * `true` on a verdict `check` made locally because it could not get one,
   * `false` on a verdict the client read from the API. Not enumerable, so not
   * in JSON; absent on a verdict you parsed yourself, as from a webhook.
   */
  readonly isLocal?: boolean;
  [key: string]: unknown;
}

/** One page of a list. Pass `next_cursor` back as `cursor` to read on. */
export interface Page<T> {
  data: WithMeta<T>[];
  /** `null` on the last page. */
  next_cursor: string | null;
  has_more: boolean;
  [key: string]: unknown;
}

/** One page of later verdicts. Its `next_cursor` is never `null`: the feed can be tailed. */
export interface VerdictPage extends Page<Verdict> {
  next_cursor: string;
}

export interface Problem {
  type?: string;
  title?: string;
  status?: number;
  code?: string;
  detail?: string;
  pointer?: string;
  request_id?: string;
  /** On `allowance_exhausted`: when the allowance is whole again (RFC 3339). */
  resets_at?: string;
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

/** A space: what was set (`config`) and what holds (`resolved`). */
export interface Space {
  id: string;
  config: SpaceConfig;
  resolved: SettingsView;
  created_at: string;
  [key: string]: unknown;
}

/** A space, as `spaces.list` gives it. `tier` and `policy` are absent when not set. */
export interface SpaceSummary {
  id: string;
  tier?: Tier | Other;
  policy?: string;
  created_at: string;
  [key: string]: unknown;
}

/** The answer of `key`: what the key that called is. */
export interface KeyView {
  project_id: string;
  /** `true` for a test key. */
  test: boolean;
  scope: KeyScope | Other;
  /** The highest tier the account may use. */
  max_tier: Tier | Other;
  limits: {
    calls_per_second: number;
    calls_in_progress: number;
    /** `null` when no daily cap applies. */
    events_per_day: number | null;
    [key: string]: unknown;
  };
  /** The end of the key, to tell keys apart. */
  key_hint: string;
  ruleset: string;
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

/** The answer of `webhook.get`. It never holds the secret. */
export interface WebhookView {
  url: string;
  created_at: string;
  secret_rotated_at: string | null;
  last_success_at: string | null;
  /** The last delivery that failed; `status` is `null` when nothing answered. */
  last_failure: { at: string; status: number | null; [key: string]: unknown } | null;
  /** Deliveries waiting to be sent. */
  pending: number;
  [key: string]: unknown;
}

/** The answer of `webhook.test`: what came back from your address. */
export interface WebhookTestResult {
  envelope_id: string;
  /** Whether the answer was a 2xx. */
  delivered: boolean;
  /** `null` when nothing answered. */
  status: number | null;
  [key: string]: unknown;
}

/** The answer of `lists.addMany`: the entries as stored. */
export interface ListEntries {
  entries: ListEntry[];
  [key: string]: unknown;
}

/** The answer of `lists.removeMany`: how many of the values were there. */
export interface ListDeleted {
  deleted: number;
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

/** A delivery that carries a later verdict. */
export interface VerdictCreatedEnvelope {
  id: string;
  type: "verdict.created";
  /** When the verdict was first queued (RFC 3339), the same on every retry. */
  timestamp: string;
  /**
   * The verdict's place in the feed: `laterVerdicts` and `webhook.replay`
   * with it give the verdicts after this one.
   */
  cursor: string;
  data: Verdict;
  [key: string]: unknown;
}

/** The delivery `webhook.test` sends. */
export interface WebhookTestEnvelope {
  id: string;
  type: "webhook.test";
  timestamp: string;
  data: { url: string; [key: string]: unknown };
  [key: string]: unknown;
}

/**
 * What a delivery carries. More types may come: `verify` passes one it does
 * not know through as it came, so give your code a branch for it.
 */
export type WebhookEnvelope = VerdictCreatedEnvelope | WebhookTestEnvelope;

/** A stored event, as one line of an export. */
export interface StoredEvent {
  id: string;
  actor_id: string;
  time: string;
  kind: EventKind | Other;
  /** `null` for events without text, or once it has left memory. */
  text?: string | null;
  reply_to?: string | null;
  thread?: string | null;
  level?: Level;
  category?: Category;
  case_id?: string | null;
  [key: string]: unknown;
}
