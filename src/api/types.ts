// --- Shared types ---

/**
 * One money amount on the price wire. Current backends send the nested
 * `{ value, currency }` shape (same as every other money field — cost,
 * billing); pre-2026-07 backends sent a bare dollar number with a top-level
 * `currency`. The CLI accepts BOTH so it renders correctly against any
 * backend version (rendering `[object Object]` was the failure mode when
 * only the old shape was understood).
 */
export type MonetaryAmount = { value: number; currency: string };

/**
 * A price `amount` on the wire. Historically a bare dollar number or a nested
 * `{ value, currency }`. Newer backends may send a *nested price structure*
 * where `amount` is itself a priced sub-expression — e.g. a `PER_UNIT_MATRIX`
 * whose `amount` is a `PER_TOKEN` price (`{ type, amount, per }`). The type is
 * therefore recursive: any `amount` may be a number, a `{value,currency}`, or
 * another `NestedPrice`. Renderers must recurse and degrade gracefully for
 * unknown shapes (never emit `[object Object]`).
 */
export type PriceAmount = number | MonetaryAmount | NestedPrice;

/**
 * A priced sub-expression carried inside a `PriceAmount` — on the current
 * wire this is a LEAF price (`PER_CALL | PER_RESULT | METERED |
 * PER_TOKEN`), THE SAME shape wherever it appears: a `PER_UNIT_MATRIX`
 * cell (`variants[].price`), a `TIERED` tier (`tiers[].price`), and the
 * top-level `default` of both. Intentionally minimal and open for forward
 * compat.
 *
 * `per` is a plain divisor count for PER_TOKEN (e.g. 1_000_000 → "per 1M
 * tokens") but the `{unit,count}` `PricePeriod` for a METERED leaf —
 * renderers must handle both.
 */
export interface NestedPrice {
  type: string;
  amount: PriceAmount;
  /** PER_TOKEN: divisor count (1000000 → "per 1M"); METERED: {unit,count}. */
  per?: number | PricePeriod;
  /** PER_TOKEN: the counted unit — "token" (default) or "character". */
  unit?: string;
  flatFee?: PriceAmount;
  period?: PricePeriod;
}

/** A `{unit, count}` billing period — BY_PERIOD's `period`, METERED's `per`. */
export interface PricePeriod {
  unit: string;
  count: number;
}

/** Gate / cell coordinates — request dot-paths to expected values. */
export type PriceWhen = Record<string, string | number | boolean>;

/** One PER_UNIT_MATRIX row. Current wire carries the typed leaf under
 *  `price`; pre-2026-07 backends sent it under `amount` — accept BOTH. */
export interface PriceVariant {
  /** Cell coordinates. Absent on an uncoordinated cell — renderers must
   *  tolerate it (see `PriceTier.when`). */
  when?: PriceWhen;
  /** Current wire: the typed leaf price for this cell. */
  price?: PriceAmount;
  /** Old wire shape only. */
  amount?: PriceAmount;
  label?: string;
}

/** One TIERED gated add-on tier — SUMMED on top of the price `default`
 *  when its `when` gate matches the request. */
export interface PriceTier {
  label: string;
  /** The gate that switches this tier on. ABSENT on an ungated tier — one
   *  that always applies and is metered purely by its `selector` (e.g. exa
   *  `/search` charges per result above 10 with no `when` on the wire).
   *  Optional because the wire omits it; renderers must tolerate it. */
  when?: PriceWhen;
  /** WHERE the metered quantity lives; absent ⇒ quantity 1. */
  selector?: { label: string; key: string; in: string };
  /** The add-on's leaf price (× the metered quantity). */
  price: PriceAmount;
}

export interface Price {
  /** PER_CALL | PER_RESULT | BY_PERIOD | METERED | PER_UNIT_MATRIX |
   *  TIERED (open for forward compat — unknown types render as a bare
   *  amount). */
  type: string;
  /** Current wire: ALWAYS plain money — PER_UNIT_MATRIX: the cheapest
   *  published cell (a "from"); TIERED: the `default` leaf's nominal
   *  amount ($0 when the card has none). Old wire could carry a nested
   *  price here — renderers recurse either way. */
  amount: PriceAmount;
  flatFee?: PriceAmount;
  /** Old wire shape only (new shape carries currency inside each amount). */
  currency?: string;
  /** BY_PERIOD: the recurring billing period (e.g. {unit:"MONTH",count:1}). */
  period?: PricePeriod;
  /** METERED: the metering quantum (e.g. {unit:"MINUTE",count:1}) — the unit
   *  `billedUnits` counts. */
  per?: PricePeriod;
  /** TIERED: the typed DEFAULT leaf (the card's always-on base charge) —
   *  its `type` names the unit ("per call" / "per result" / a token rate);
   *  absent ⇒ the price is entirely gate-dependent ("varies"). A
   *  PER_UNIT_MATRIX has no default on the current wire; older backends
   *  sent one as its unmatched fallback, so renderers still tolerate it. */
  default?: NestedPrice;
  /** PER_UNIT_MATRIX: displayable price table. */
  selectors?: { label: string; key: string; in: string }[];
  variants?: PriceVariant[];
  /** TIERED: gated add-on tiers, SUMMED on top of `default` when matched. */
  tiers?: PriceTier[];
  notes?: string[];
}

export interface Cost {
  value: number;
  currency: string;
}

export interface RunError {
  source: 'provider' | 'platform';
  message: string;
}

export interface ProviderResponse {
  httpStatus: number;
  /** Not sent by the API today (its wire schema strips it; the body is the top-level `output`). Tolerated. */
  data?: Record<string, unknown>;
  /** The provider's error body on a 4xx/5xx; the run's `output` is then `null`. */
  error?: Record<string, unknown>;
}

/** Optional, free-form hints map that any response may carry on the top level. */
export type Hints = Record<string, unknown>;

// --- Endpoint Metrics (health) ---

/**
 * Server-computed operational verdict for an endpoint.
 *
 * Two evidence horizons are combined server-side — a FRESH one ("is it working
 * right now?") and a LONG one ("has it been any good lately?") — in the
 * severity order `outage > degraded > healthy > stable > unknown`:
 *
 *  - `healthy`  confirmed working within the last few minutes.
 *  - `stable`   nothing from the last few minutes, but a strong track record
 *               over a longer history.
 *  - `degraded` unstable, or trending that way — still works in most cases.
 *               NOT "expect failures": it is a caution, not a rejection.
 *  - `outage`   known not to be working. Filtered out of discover
 *               server-side unless the request opts in via
 *               `includeUnavailable`.
 *  - `unknown`  not enough data to reach a verdict. Never a negative signal.
 *
 * `healthy` and `stable` are both good news; they differ only in how recently
 * it was confirmed.
 *
 * The `(string & {})` tail keeps literal autocomplete while still accepting
 * values a future backend may add, so a new verdict does not require a CLI
 * release to render (same forward-compat posture as `Price.type`).
 */
export type EndpointHealthStatus =
  | 'healthy'
  | 'stable'
  | 'degraded'
  | 'outage'
  | 'unknown'
  | (string & {});

/**
 * Recent operational health of an endpoint, carried by BOTH `discover` (per
 * result) and `inspect` — the backend emits one shared projection for the two
 * surfaces, so they are contractually identical here.
 *
 * The whole block is optional: it is omitted when analytics is unavailable for
 * the request. Its absence means "no data", NEVER "healthy" — renderers must
 * not substitute a positive default.
 *
 * The lookback windows behind these numbers are deliberately not serialized
 * (they are server-side hints, not a contract), so nothing here may imply a
 * specific measurement period.
 */
export interface EndpointMetrics {
  status: EndpointHealthStatus;
  /**
   * End-to-end run time percentiles. Independent of `status` — an endpoint too
   * sparsely sampled for a verdict can still have timings. Absent when no
   * window had enough measured runs; `p50` and `p95` are each individually
   * optional, and the block is never emitted empty.
   */
  runTimeMs?: { p50?: number; p95?: number };
}

/** @deprecated Renamed to `Hints`. Kept for backward compatibility. */
export type Usage = Hints;

export type RunStatus =
  | 'READY'
  | 'RUNNING'
  | 'STOPPING'
  | 'COMPLETED'
  | 'FAILED'
  | 'BLOCKED'
  | 'STOPPED'
  | 'TIMED_OUT';

/** Terminal run statuses (mirrors the server) — polling stops on any of these. */
export const TERMINAL_RUN_STATUSES: ReadonlySet<RunStatus> = new Set<RunStatus>([
  'COMPLETED',
  'FAILED',
  'BLOCKED',
  'STOPPED',
  'TIMED_OUT',
]);

export function isTerminalRunStatus(status: RunStatus): boolean {
  return TERMINAL_RUN_STATUSES.has(status);
}

/**
 * Whether a run succeeded: its `status` (did it finish?) and the provider's
 * answer (did the provider succeed?) combined into one verdict.
 */
export type RunOutcome = 'PENDING' | 'SUCCEEDED' | 'FAILED';

/**
 * The run's outcome: the API's own `outcome` when it sent one, else the same
 * rule computed here, for an API that predates the field.
 *
 * - PENDING: the run has not finished (READY, RUNNING, STOPPING).
 * - SUCCEEDED: COMPLETED, with no provider error body and no HTTP status of
 *   400 or above.
 * - FAILED: everything else, that is a COMPLETED run whose provider failed,
 *   and every FAILED, TIMED_OUT, BLOCKED or STOPPED run.
 */
export function runOutcome(run: {
  status: RunStatus;
  outcome?: RunOutcome;
  providerResponse?: { httpStatus?: number; error?: unknown };
}): RunOutcome {
  if (run.outcome) return run.outcome;
  if (!isTerminalRunStatus(run.status)) return 'PENDING';
  if (run.status !== 'COMPLETED') return 'FAILED';
  const providerFailed =
    Boolean(run.providerResponse?.error) || (run.providerResponse?.httpStatus ?? 0) >= 400;
  return providerFailed ? 'FAILED' : 'SUCCEEDED';
}

// --- Control Snapshots ---
//
// The API serializes every control amount as a plain USD number (dollars)
// before it reaches a client; the raw `{ value, currency }` objects never do.
// See services/api/routes/_shared/control-runs.ts (serializeControlSnapshotForApi).

export type WorkspaceBudgetPeriod = string;

export interface BudgetControlSnapshot {
  type: 'WORKSPACE_BUDGET';
  period: WorkspaceBudgetPeriod;
  /** USD. */
  limitAmount: number;
  /** USD, floored at 0 by the API. */
  availableAmount: number;
  /** USD. */
  heldAmount: number;
  /** USD. */
  spentAmount: number;
  windowStart: string;
}

export interface WalletBalanceControlSnapshot {
  type: 'WORKSPACE_WALLET_BALANCE';
  /** USD — the workspace balance the gate compared against. */
  limitAmount: number;
  /** USD, floored at 0 by the API. */
  availableAmount: number;
  /** USD. */
  heldAmount: number;
  syncedAt?: string;
}

export interface RunCapControlSnapshot {
  type: 'WORKSPACE_RUN_CAP';
  /** USD. */
  limitAmount: number;
}

export type ControlSnapshot =
  | BudgetControlSnapshot
  | WalletBalanceControlSnapshot
  | RunCapControlSnapshot;

/** A control snapshot that contributed to blocking a run. */
export interface RunControl {
  controlId: string;
  /** Same as `snapshot.type`, lifted to the top level by the API. */
  controlType?: string;
  /** USD — what the run needed (the gate's cost hold/estimate). */
  requiredAmount?: number;
  snapshot: ControlSnapshot;
}

// --- Offers / alternatives ---

/**
 * Another member of an endpoint's GROUP: the regular endpoint and its
 * offers (free tiers, promotions) share a provider, input and output, and
 * differ only in price and limits. Only what differs is sent.
 */
export interface Alternative {
  /** Same provider, e.g. `/free/search`. */
  endpoint: string;
  /** Short text: "Free tier", "50% off", "Regular price". */
  label: string;
  /** Public tags: `free`, `promotion`, `no-markup`. */
  tags: string[];
  price: Price;
  /** Per-workspace rate limits and any other limitations. */
  limits?: string;
}

/** Present only on an OFFER (a free tier or a promotion). */
export interface OfferBlock {
  /** "Free tier", "50% off", … */
  label: string;
  /** The regular endpoint this is an offer of. Absent when it is not sold. */
  regularEndpoint?: string;
  /** Per-workspace rate limits and any other limitations. */
  limits?: string;
  /** The regular price — promotions only. */
  listPrice?: Price;
}

/**
 * Present on an endpoint whose runs use the workspace's OWN vendor
 * credentials (BYOK): Monid charges nothing for a call on them and the
 * vendor bills the workspace's own account. Absent when runs use Monid's
 * key. The page hint `your own credentials` (discover) and the first entry
 * of `notes` (inspect) say what it means for the price.
 */
export interface EndpointByok {
  /** Always true: the field is absent otherwise. */
  enabled: true;
  /**
   * The workspace's fallback setting for this provider: whether a call the
   * vendor refuses with a key or account problem can be made once more on
   * Monid's key, estimated from `price` and charged as any run on it.
   */
  fallback: boolean;
}

/** `GET /public/v1/tags`: the public tags and what each one means. */
export interface TagsResponse {
  tags: Array<{ tag: string; description: string }>;
}

// --- Discover ---

export interface DiscoverResult {
  provider: string;
  providerName: string;
  endpoint: string;
  description: string;
  price: Price;
  /** Runs on the workspace's own vendor credentials. Absent otherwise. */
  byok?: EndpointByok;
  score: number;
  tags: string[];
  /** Present when this result is ITSELF an offer: its short text. */
  label?: string;
  /** With `label`: the offer's per-workspace limits. */
  limits?: string;
  /** The other members of this result's group. */
  alternatives?: Alternative[];
  /** Recent health. Absent ⇒ no data (never "healthy"). */
  metrics?: EndpointMetrics;
  /** The endpoint's own workflow hints + pointers to its offers. */
  hints?: Hints;
}

export interface DiscoverResponse {
  results: DiscoverResult[];
  query: string;
  count: number;
  hints?: Hints;
  /** @deprecated Use `hints` instead. */
  usage?: Usage;
}

// --- Endpoint Input (structured) ---

export interface EndpointInput {
  pathParams?: Record<string, unknown>;
  queryParams?: Record<string, unknown>;
  body?: Record<string, unknown>;
  bodyType?: string;
}

// --- Inspect ---

export interface InspectResponse {
  id: string;
  provider: string;
  providerName: string;
  endpoint: string;
  description: string;
  summary?: string;
  /** Structured input — JSON Schema per param location (path, query, body). Preferred over inputSchema. */
  input?: EndpointInput;
  /** Legacy flat input schema. Used as fallback when `input` is absent. */
  inputSchema?: Record<string, unknown>;
  price: Price;
  /** Runs on the workspace's own vendor credentials. Absent otherwise. */
  byok?: EndpointByok;
  tags?: string[];
  /** Present only on an offer (free tier / promotion). */
  offer?: OfferBlock;
  /** The other members of this endpoint's group. */
  alternatives?: Alternative[];
  docUrl?: string;
  notes?: string[];
  /** Recent health. Absent ⇒ no data (never "healthy"). */
  metrics?: EndpointMetrics;
  hints?: Hints;
  /** @deprecated Use `hints` instead. */
  usage?: Usage;
}

// --- Run ---

/**
 * The quota a `POST /v1/run` left, from its `RateLimit-*` headers: the
 * binding (least headroom) limit's size, the calls still allowed now, and
 * the seconds until more quota. Only the values the server sent are present.
 */
export interface RunRateLimit {
  limit?: number;
  remaining?: number;
  reset?: number;
}

export interface RunResponse {
  runId: string;
  provider: string;
  endpoint: string;
  status: RunStatus;
  /** Absent on an older API: read it through `runOutcome()`. */
  outcome?: RunOutcome;
  price: Price;
  cost?: Cost | null;
  createdAt: string;
  /**
   * The provider's body on a synchronous COMPLETED / TIMED_OUT run; `null`
   * when there is none (e.g. a provider error, whose body is in
   * `providerResponse.error`). Absent on BLOCKED and still-running runs.
   */
  output?: Record<string, unknown> | null;
  providerResponse?: ProviderResponse;
  /** Control snapshots that blocked the run (present when status is BLOCKED). */
  controls?: RunControl[];
  hints?: Hints;
  /** @deprecated Use `hints` instead. */
  usage?: Usage;
  /** Set by the CLI on a `monid run` answer (not an API field). */
  rateLimit?: RunRateLimit;
}

export interface RunDetailResponse {
  runId: string;
  caller: string;
  provider: string;
  providerName?: string;
  endpoint: string;
  status: RunStatus;
  /** Absent on an older API: read it through `runOutcome()`. */
  outcome?: RunOutcome;
  input?: EndpointInput;
  /** The provider's body; `null` when there is none (see `RunResponse.output`). */
  output?: Record<string, unknown> | null;
  error?: RunError | string;
  /** Whether the run can currently be stopped via `monid runs stop`. Present on run detail. */
  stoppable?: boolean;
  providerResponse?: ProviderResponse;
  price: Price;
  cost?: Cost | null;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  /** Control snapshots that blocked the run (present when status is BLOCKED). */
  controls?: RunControl[];
  hints?: Hints;
  /** @deprecated Use `hints` instead. */
  usage?: Usage;
  /** Set by the CLI on a `monid run` answer (not an API field). */
  rateLimit?: RunRateLimit;
}

// --- Run Stop ---

export interface RunStopResponse {
  runId: string;
  status: RunStatus;
  message?: string;
}

// --- Runs List ---

export interface RunListItem {
  runId: string;
  caller: string;
  provider: string;
  providerName?: string;
  endpoint: string;
  status: RunStatus;
  /** Absent on an older API: read it through `runOutcome()`. */
  outcome?: RunOutcome;
  error?: RunError | string;
  providerResponse?: ProviderResponse;
  price: Price;
  cost?: Cost | null;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  /** Control snapshots that blocked the run (present when status is BLOCKED). */
  controls?: RunControl[];
}

export interface RunsListResponse {
  items: RunListItem[];
  cursor: string | null;
  hints?: Hints;
  /** @deprecated Use `hints` instead. */
  usage?: Usage;
}

// --- Balance ---

/** Where to fund the wallet — the same shape the 402 and the balance carry. */
export interface TopupHints {
  /** Checkout-session creator (POST, origin-relative); only for a key with
   *  `topups:create`. */
  stripe?: string;
  /** The dashboard wallet page. */
  dashboard?: string;
  docs?: string;
}

export interface BalanceResponse {
  balance: {
    value: number;
    currency: string;
  };
  /** Reserved by runs and resources in progress. */
  held?: {
    value: number;
    currency: string;
  };
  topup?: TopupHints;
  hints?: Hints;
  /** @deprecated Use `hints` instead. */
  usage?: Usage;
}

// --- Promo codes ---

/** One redeemed promo code (`GET /v1/wallet/promo-codes`). */
export interface RedeemedPromoCode {
  /** The code, upper-case. The signup credit is `MONID-SIGNUP`. */
  code: string;
  /** `signup_credit` = the workspace's one signup credit. */
  kind: 'signup_credit' | 'promo';
  /** Credited amount in dollars. */
  amount: number;
  currency: string;
  redeemedAt: string;
}

export interface PromoCodesListResponse {
  items: RedeemedPromoCode[];
  cursor?: string;
  /** Added by the CLI (not the API) when no signup credit is listed. */
  notes?: string[];
}

export interface RedeemPromoCodeResponse {
  /** Credited amount in dollars. */
  amount: number;
  currency: string;
  balance: { value: number; currency: string };
}

// --- Auth ---

export interface AuthUser {
  userId: string;
  username: string;
  email?: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface AuthWorkspace {
  workspaceId: string;
  name: string;
  slug: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface WhoamiResponse {
  user: AuthUser;
  /** Absent when the caller is not part of a workspace. */
  workspace?: AuthWorkspace;
  hints?: Hints;
  usage?: Usage;
}

export interface WorkspaceListItem {
  workspaceId: string;
  slug: string | null;
}

export interface WorkspaceListResponse {
  workspaces: WorkspaceListItem[];
  hints?: Hints;
  usage?: Usage;
}

// --- Resources ---

export type ResourceState =
  | 'READY'
  | 'PROVISIONING'
  | 'ACTIVE'
  | 'EXPIRING'
  | 'SUSPENDED'
  | 'RELEASED'
  | 'PROVISION_FAILED';

/** Summary of an external link on a resource (from `Resource.externalResources`). */
export interface ExternalResourceSummary {
  kind: string;
  displayName: string;
  label?: string;
}

/** Live external detail fetched from `/v1/resources/{id}/external/{kind}`. */
export interface ExternalResourceDetail {
  kind: string;
  displayName: string;
  label?: string;
  data: Record<string, unknown>;
}

export interface ResourceRenewal {
  price: Price;
  /** How long before `currentPeriodEnd` charging starts. */
  renewLead: { unit: string; count: number };
  startedAt: string;
  currentPeriodStart: string;
  currentPeriodEnd: string;
  renewAttemptAt: string;
  cycle: number;
  lastAttempt?: {
    at: string;
    outcome: 'SUCCEEDED' | 'FAILED';
    reason?: string;
  };
  cancelledAt?: string;
}

export interface Resource {
  resourceId: string;
  provider: string;
  resourceSlug: string;
  resourceType: string;
  externalId: string;
  identifier: string;
  state: ResourceState;
  provisionedBy: string;
  releasedBy?: string;
  renewal?: ResourceRenewal;
  createdAt: string;
  updatedAt: string;
  releasedAt?: string;
  releaseReasonCode?: string;
  releaseReason?: string;
  phoneNumber?: string;
  country?: string;
  numberType?: string;
  externalResources?: ExternalResourceSummary[];
  syncedAt?: string;
  hints?: Hints;
  usage?: Usage;
}

/** `resources get` output: the base resource plus joined live external detail. */
export interface ResourceWithExternal extends Resource {
  /** Live external detail, fetched per `externalResources[].kind` and joined in. */
  externalDetails?: ResourceExternalJoin[];
}

/** One joined external link — either its live detail or a per-link fetch error. */
export interface ResourceExternalJoin {
  kind: string;
  displayName: string;
  label?: string;
  data?: Record<string, unknown>;
  /** Present when the live fetch failed (e.g. provider unreachable). */
  error?: string;
}

export interface ResourceListResponse {
  items: Resource[];
  cursor?: string | null;
  hints?: Hints;
  usage?: Usage;
}

export interface ResourceEvent {
  eventId: string;
  type: string;
  cycle?: number;
  amount?: { value: number; currency: string };
  reason?: string;
  at: string;
}

export interface ResourceEventsResponse {
  items: ResourceEvent[];
  cursor?: string | null;
  hints?: Hints;
  usage?: Usage;
}

export interface ResourceReleaseResponse {
  resourceId: string;
  state: 'EXPIRING';
  message: string;
  hints?: Hints;
  usage?: Usage;
}

// --- Feedback ---

export interface FeedbackResponse {
  feedbackId: string;
  createdAt: string;
}

// --- Dispute ---

export interface DisputeContext {
  /** The user's intent, in their words. */
  userQuery: string;
  /** Request bodies as sent to `POST /v1/discover/endpoints`. */
  discoverRequests?: Array<{ q: string; [key: string]: unknown }>;
  /** Every run the agent knows about for this intent, disputed ones included. */
  runIds?: string[];
}

export interface DisputeRequest {
  runIds: string[];
  reason: string;
  context: DisputeContext;
}

export interface DisputeResponse {
  disputeId: string;
  createdAt: string;
}

// --- Public Telemetry ---

export interface SetupTelemetryRequest {
  source: 'cli';
  client?: string;
  email?: string;
}

// --- API Error ---

export interface ApiErrorResponse {
  error?: {
    message?: string;
    code?: string;
  };
  message?: string;
  /** Documented machine code from the ApiErrorCode registry (e.g. `WALLET_INSUFFICIENT_FUNDS`). */
  errorCode?: string;
  /** @deprecated Funding links on a 402 `WALLET_INSUFFICIENT_FUNDS`; `hints["top up the wallet"]` replaces them. */
  topup?: TopupHints;
  /** Next steps for this error, already rendered for the CLI (`monid …`). */
  hints?: Record<string, unknown>;
}

// --- Top-up ---

/**
 * `GET /v1/wallet/topup` — amounts in dollars. Only the fields the CLI uses;
 * the response also carries promotion tiers, presets and auto-reload info.
 */
export interface TopupConfigResponse {
  minAmount: number;
  /** Omitted when no cap is configured. */
  maxAmount?: number;
  currency: string;
  processingFee?: {
    type?: string;
    rate: number;
    description: string;
  };
}

export interface TopupSessionResponse {
  paymentProcessor: string;
  sessionId: string;
  /** Hosted checkout page — open it to pay. */
  url: string;
}

// --- Usage (GET /v1/usage) ---

export interface UsageProvider {
  provider: string;
  providerName?: string;
  runs: number;
  cost: number;
}

export interface UsageEndpoint extends UsageProvider {
  endpoint: string;
}

/**
 * `GET /v1/usage`: amounts in dollars. Only the fields the CLI renders;
 * the response also carries `grain`, `buckets` and `series` (which `-j` prints as sent).
 */
export interface UsageResponse {
  range: string;
  from: string;
  to: string;
  currency: string;
  top?: string;
  totals: { runs: number; cost: number };
  providerCount: number;
  endpointCount: number;
  providers: UsageProvider[];
  endpoints: UsageEndpoint[];
}
