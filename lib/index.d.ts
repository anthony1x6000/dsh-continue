/** Types for the dsh-continue Cordis plugin. */

/** Normalized plugin options. */
export interface ContinueOptions {
  /** false disables the scan entirely. */
  enabled: boolean
  /** Prompt text sent to each interrupted session. */
  message: string
  /** Newest-event age beyond which a session is left parked, in milliseconds. */
  maxAgeMs: number
  /** Cap on sessions continued in one boot, newest first. */
  maxSessions: number
  /** Pause between two continues, in milliseconds. */
  staggerMs: number
  /** Delay after boot before the scan starts, in milliseconds. */
  startupDelayMs: number
}

/** Raw plugin config as written in a Cordis patch. */
export interface ContinueConfig {
  enabled?: boolean
  message?: string
  maxAgeMinutes?: number
  maxSessions?: number
  staggerMs?: number
  startupDelayMs?: number
}

/** Why a turn counts as interrupted. */
export type InFlightTurn = { kind: 'open' } | { kind: 'shutdown' }

/** Cordis plugin name. */
export declare const name: 'continue-inflight'
/** Required host services. */
export declare const inject: readonly string[]

/** Normalize profile config into {@link ContinueOptions}. */
export declare function normalizeConfig(config?: ContinueConfig): ContinueOptions

/** Classify the last turn of a session log. */
export declare function inFlightTurn(events: readonly { type?: string, time?: number, data?: unknown }[]): InFlightTurn | undefined

/** Classify the last turn and apply the age window. */
export declare function isFreshInFlight(
  events: readonly { type?: string, time?: number, data?: unknown }[],
  window: { now: number, maxAgeMs: number },
): InFlightTurn | undefined

/** Whether a session header names a thread this plugin may wake. */
export declare function isResumableHeader(header: { cwd?: string, origin?: string, delegationDepth?: number } | undefined | null): boolean

/** Scan stored sessions once and continue the interrupted ones. */
export declare function runContinue(
  ctx: { sessionQuery: unknown, sessionController: unknown, sessions?: unknown, agents?: unknown, logger?: unknown },
  options: ContinueOptions,
  now?: number,
): Promise<string[]>

/** Cordis plugin entry point. */
export declare function apply(ctx: unknown, config?: ContinueConfig): () => void
