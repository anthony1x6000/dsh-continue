/** Types for the dsh-continue Cordis plugin. */

/** Normalized plugin options. */
export interface ContinueOptions {
  /** false disables the scan entirely. */
  enabled: boolean
  /** Prompt text sent to each interrupted session. */
  message: string
  /** Newest-event age beyond which a session is left parked, in milliseconds. */
  maxAgeMs: number
  /** Cap on top-level sessions continued in one boot, newest first. */
  maxSessions: number
  /** Pause between two continues, in milliseconds. */
  staggerMs: number
  /** Delay after boot before the scan starts, in milliseconds. */
  startupDelayMs: number
  /** Total attempts per session when the model produces no response or times out (1 + retries). */
  maxAttempts: number
  /** Base delay of the exponential backoff between no-response/timeout retries. */
  retryBackoffMs: number
  /** First delay of the linear rate-limit retry schedule (5s, 10s, 15s, ...). */
  rateLimitBackoffMs: number
  /** Total retries sent for a rate-limited turn before giving up. */
  rateLimitMaxAttempts: number
  /** How long to wait for the continued turn to report its end; 0 returns at once. */
  settleTimeoutMs: number
  /** Whether interrupted subagent children are continued too. */
  continueSubagents: boolean
  /** Cap on subagent children continued in one boot. */
  maxSubagentSessions: number
  /** false never re-arms in-progress goals (interrupted turns still continue). */
  continueGoals: boolean
}

/** Raw plugin config as written in a Cordis patch. */
export interface ContinueConfig {
  enabled?: boolean
  message?: string
  maxAgeMinutes?: number
  maxSessions?: number
  staggerMs?: number
  startupDelayMs?: number
  maxAttempts?: number
  retryBackoffMs?: number
  rateLimitBackoffMs?: number
  rateLimitMaxAttempts?: number
  settleTimeoutMinutes?: number
  continueSubagents?: boolean
  maxSubagentSessions?: number
  continueGoals?: boolean
}

/** A turn-end reason: what the turn actually ended as. */
export interface TurnEndReason {
  kind?: string
  reason?: { kind?: string }
  error?: { message?: string, code?: string, status?: number, providerRetryAfterMs?: number }
}

/** Why a turn counts as interrupted. */
export type InFlightTurn = { kind: 'open' } | { kind: 'shutdown' } | { kind: 'no-response' }

/** The last provider/model route recorded in a session log. */
export interface SessionRoute {
  provider: string
  model: string
}

/** One session the scan and its policies may recover. */
export interface RecoveryCandidate {
  id: string
  header: unknown
  events: readonly { type?: string, time?: number, data?: unknown }[]
  turn: InFlightTurn | undefined
  /** Whether the turn is inside the configured `maxAgeMinutes` window. */
  fresh: boolean
  goal: InProgressGoal | undefined
  subagent: boolean
  mode: 'one-shot' | 'continuable' | undefined
  route: SessionRoute | undefined
}

/** What a recovery policy tells the engine to do with one candidate. */
export type RecoveryPolicyAction = 'resume' | 'defer' | 'drop' | undefined

/**
 * Reusable recovery engine exposed as the `continueRecovery` service.
 * Policies combine conservatively: drop wins over defer, which wins over resume.
 */
export interface RecoveryService {
  /** Register a policy under a unique id; returns a disposer that drops sessions held only by it. */
  registerPolicy(id: string, decide: (candidate: RecoveryCandidate) => RecoveryPolicyAction): () => void
  /** Re-read deferred sessions and resume those no policy defers anymore. */
  processPending(): Promise<void>
  /** Number of deferred sessions, optionally only those held by one policy id. */
  pendingCount(policyId?: string): number
}

/** Cordis plugin name. */
export declare const name: 'continue-inflight'
/** Required host services. */
export declare const inject: readonly string[]

/** Normalize profile config into {@link ContinueOptions}. */
export declare function normalizeConfig(config?: ContinueConfig): ContinueOptions

/** Whether a turn-end reason means the model produced no response, timed out, ended terminated, hit a transient drop, or was rate limited. */
export declare function isNoResponseFailure(reason: TurnEndReason | undefined): boolean

/** Whether a turn-end reason is a provider rate-limit failure (HTTP 429 / rate_limit_error). */
export declare function isRateLimitFailure(reason: TurnEndReason | undefined): boolean

/** Classify the last turn of a session log. */
export declare function inFlightTurn(events: readonly { type?: string, time?: number, data?: unknown }[]): InFlightTurn | undefined

/** Classify the last turn and apply the age window. */
export declare function isFreshInFlight(
  events: readonly { type?: string, time?: number, data?: unknown }[],
  window: { now: number, maxAgeMs: number },
): InFlightTurn | undefined

/** The durable goal a log ends with, when its phase is still `active`. */
export interface InProgressGoal {
  id: string
  revision: number
  phase: 'active'
  roundsStarted: number
  maxGoalRounds: number | undefined
}

/** Fold the log's goal state; returns the goal only while it is in progress. */
export declare function inProgressGoal(events: readonly { type?: string, time?: number, data?: unknown }[]): InProgressGoal | undefined

/** Whether a session header belongs to a subagent child session. */
export declare function isSubagentHeader(header: { origin?: string, delegationDepth?: number } | undefined | null): boolean

/** Fold a subagent child's durable descriptor to its mode; the first descriptor wins. */
export declare function subagentMode(events: readonly { type?: string, time?: number, data?: unknown }[]): 'one-shot' | 'continuable' | undefined

/** Whether a session header names a thread this plugin may wake. */
export declare function isResumableHeader(header: { cwd?: string, origin?: string, delegationDepth?: number } | undefined | null): boolean

/** Fold the last provider/model route recorded in a session log. */
export declare function routeFromEvents(
  events: readonly { type?: string, time?: number, data?: unknown }[],
): SessionRoute | undefined

/** Delay before retrying a no-response/timeout attempt: exponential, jittered, capped. */
export declare function retryDelay(baseMs: number, attempt: number): number

/** Delay before one rate-limit retry: linear (5s, 10s, 15s, ... for base 5000). */
export declare function rateLimitDelay(baseMs: number, retry: number): number

/** Recovery engine shared by `runContinue`, `apply`, and companion policy plugins. */
export declare class RecoveryManager {
  constructor(deps: { ctx: unknown, options: ContinueOptions, now?: number | (() => number), live?: unknown })
  registerPolicy(id: string, decide: (candidate: RecoveryCandidate) => RecoveryPolicyAction): () => void
  pendingCount(policyId?: string): number
  activeCount(): number
  processPending(): Promise<void>
  runOnce(now?: number): Promise<string[]>
  dispose(): void
}

/** Scan stored sessions once and continue the interrupted ones. */
export declare function runContinue(
  ctx: { sessionQuery: unknown, sessionController: unknown, sessions?: unknown, agents?: unknown, logger?: unknown },
  options: ContinueOptions,
  now?: number,
): Promise<string[]>

/** Cordis plugin entry point; provides the `continueRecovery` service. */
export declare function apply(ctx: unknown, config?: ContinueConfig): () => void
