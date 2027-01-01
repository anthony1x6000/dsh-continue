/**
 * dsh-continue — finish the threads DSH was killed in the middle of.
 *
 * When the harness process dies mid-turn — SIGKILL, crash, OOM, a host reboot —
 * that session is left with an open turn and nobody to finish it. This plugin
 * scans every stored session once per boot and sends one ordinary prompt (by
 * default "continue") to each session that was in flight, so the model picks
 * its work back up instead of the thread sitting dead until it is opened by
 * hand.
 *
 * "In flight" is read from the durable log, not from process state:
 * - the last turn never closed (the process was killed), or
 * - the last turn closed as `aborted` with cause `disposed` (the harness itself
 *   was going down), or
 * - the last turn ended because the model produced no response at all
 *   (`PI_AI_ERROR` / `EMPTY_RESPONSE`), the model request timed out
 *   (`TIMEOUT`), or the stream was terminated mid-response (`terminated`,
 *   code `UNKNOWN`): nothing was answered, so the thread is still waiting for
 *   its turn.
 *
 * Only main sessions are continued by default. With `continueSubagents: true` a
 * subagent session is continued too, but through subagent delivery: the host
 * owns those sessions and refuses an ordinary prompt (`session/agent-busy`).
 * Delegation is background-async — the tool returns as soon as the child
 * starts — so a continued parent never redoes the child's run: an interrupted
 * continuable child is restarted itself, under its live tree root (loaded
 * idle, unprompted, when this boot has not loaded it). One-shot children
 * refuse cold resume by host design and stay with their parent, and a
 * mirrored transcript with no model request of its own is never prompted.
 *
 * A session whose goal is still in progress (durable phase `active`) is
 * continued too, even when its last turn closed normally: goal activation
 * is process-local and starts disarmed on every boot, so without a re-arm
 * the round driver never queues another round and the goal parks forever.
 * The scan re-arms it through the goals service — resume-only when the
 * session is already loaded and idle, prompt-then-resume otherwise.
 * Paused, blocked, and complete goals are left exactly as they are.
 *
 * A turn that drops with no response (timeout, `terminated`, ...) is continued
 * at once, then after 5s, 10s, 15s, ... up to `maxAttempts` sends (default 12),
 * both at boot and while DSH is running. Every other failure stops at once, and a turn that never reports
 * how it ended is left alone rather than prompted blind.
 *
 * @module dsh-continue
 */

import { randomUUID } from 'node:crypto'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'continue-inflight'

/**
 * The host services the scan needs: the session corpus, the prompt entry point,
 * and the agent registry it consults to leave a session that is already running
 * alone. Cordis throws on `ctx.agents` unless it is injected, so it must be
 * listed even though the check uses optional chaining.
 */
export const inject = ['sessionPersistence', 'sessionController', 'sessionQuery', 'agents']

const MINUTE_MS = 60_000

/** Documented defaults; every field is overridable from the profile patch. */
const DEFAULTS = {
  message: 'continue',
  maxAgeMinutes: 60,
  maxSessions: 5,
  staggerMs: 1_500,
  startupDelayMs: 5_000,
  maxAttempts: 12,
  retryBackoffMs: 5_000,
  rateLimitBackoffMs: 5_000,
  rateLimitMaxAttempts: 12,
  settleTimeoutMinutes: 30,
  continueSubagents: false,
  maxSubagentSessions: 3,
  continueGoals: true,
}

/**
 * Normalize profile config into the values the scan uses.
 * @param {object} [config] - raw plugin config from the Cordis patch.
 * @returns normalized options, including the age window in milliseconds.
 */
export function normalizeConfig(config = {}) {
  const number = (value, fallback, min) => (typeof value === 'number' && Number.isFinite(value) && value >= min ? value : fallback)
  const message = typeof config.message === 'string' && config.message.trim().length > 0 ? config.message : DEFAULTS.message
  return {
    enabled: config.enabled !== false,
    message,
    maxAgeMs: number(config.maxAgeMinutes, DEFAULTS.maxAgeMinutes, 0) * MINUTE_MS,
    maxSessions: Math.floor(number(config.maxSessions, DEFAULTS.maxSessions, 0)),
    staggerMs: number(config.staggerMs, DEFAULTS.staggerMs, 0),
    startupDelayMs: number(config.startupDelayMs, DEFAULTS.startupDelayMs, 0),
    maxAttempts: Math.max(1, Math.floor(number(config.maxAttempts, DEFAULTS.maxAttempts, 1))),
    retryBackoffMs: number(config.retryBackoffMs, DEFAULTS.retryBackoffMs, 0),
    rateLimitBackoffMs: number(config.rateLimitBackoffMs, DEFAULTS.rateLimitBackoffMs, 0),
    rateLimitMaxAttempts: Math.floor(number(config.rateLimitMaxAttempts, DEFAULTS.rateLimitMaxAttempts, 0)),
    settleTimeoutMs: number(config.settleTimeoutMinutes, DEFAULTS.settleTimeoutMinutes, 0) * MINUTE_MS,
    continueSubagents: config.continueSubagents === true,
    continueGoals: config.continueGoals !== false,
    maxSubagentSessions: Math.floor(number(config.maxSubagentSessions, DEFAULTS.maxSubagentSessions, 0)),
  }
}

/** Error codes that mean the model produced nothing at all or hit a transient timeout/drop. */
const NO_RESPONSE_CODES = new Set([
  'PI_AI_ERROR',
  'EMPTY_RESPONSE',
  'ETIMEDOUT',
  'TIMEOUT',
  'ECONNRESET',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'TRANSPORT',
])

/**
 * Text some routes use instead of a dedicated code. A dropped model stream
 * arrives as `terminated` with code `UNKNOWN` (session-5f660027).
 */
const NO_RESPONSE_TEXT = /failed to generate a response|empty (?:response|completion)|no content generated|request timed out|\betimedout\b|connect timeout|headers? timeout|body timeout|socket hang up|\beconnreset\b|fetch failed|transport error|network error|\bterminated\b/i

/**
 * Provider wording or status for a rate-limited request. DSH classifies a
 * 429 as `RATE_LIMIT`, and the provider's JSON error can reach the turn end
 * only inside the message.
 */
const RATE_LIMIT_TEXT = /rate[_\s-]?limit|\btoo many requests\b|\b429\b/i

/**
 * Whether a turn failed because the provider rate-limited the request.
 * @param {{kind?: string, error?: {message?: string, code?: string, status?: number}}} reason - the turn-end reason.
 * @returns true for an HTTP 429 / provider rate-limit failure.
 */
export function isRateLimitFailure(reason) {
  if (reason?.kind !== 'error') return false
  const error = reason.error ?? {}
  if (error.code === 'RATE_LIMIT' || error.status === 429) return true
  return RATE_LIMIT_TEXT.test(String(error.message ?? ''))
}

/**
 * Whether a turn failed without a usable model response: no generation at all,
 * a request timeout, a terminated stream, a transient transport drop, or a
 * provider rate limit.
 * @param {{kind?: string, error?: {message?: string, code?: string, status?: number}}} reason - the turn-end reason.
 * @returns true for a retryable no-response, timeout, or transient-drop failure.
 */
export function isNoResponseFailure(reason) {
  if (reason?.kind !== 'error') return false
  if (isRateLimitFailure(reason)) return true
  const error = reason.error ?? {}
  if (typeof error.code === 'string' && NO_RESPONSE_CODES.has(error.code)) return true
  return NO_RESPONSE_TEXT.test(String(error.message ?? ''))
}

/**
 * Classify the log's last turn.
 * @param {readonly object[]} events - the session's committed event log.
 * @returns `{kind: 'open'}` for a turn nobody closed, `{kind: 'shutdown'}` for
 *   one the harness closed while disposing/interrupting, `{kind: 'no-response'}`
 *   for one the model answered with nothing, a timeout, or a transient drop,
 *   otherwise undefined.
 */
export function inFlightTurn(events) {
  let lastStart = -1
  let lastEnd = -1
  for (let index = 0; index < events.length; index += 1) {
    const type = events[index]?.type
    if (type === 'turn/start') lastStart = index
    else if (type === 'turn/end') lastEnd = index
  }
  if (lastStart < 0) return undefined
  if (lastStart > lastEnd) return { kind: 'open' }
  const reason = events[lastEnd]?.data?.reason
  if (reason?.kind === 'aborted' && (reason?.reason?.kind === 'disposed' || reason?.reason?.kind === 'interrupted')) return { kind: 'shutdown' }
  if (isNoResponseFailure(reason)) return { kind: 'no-response' }
  return undefined
}

/**
 * In-flight classification plus the age window, measured from the newest event.
 * @param {readonly object[]} events - the session's committed event log.
 * @param {{now: number, maxAgeMs: number}} window - boot time and allowed age.
 * @returns the {@link inFlightTurn} classification when the thread is fresh.
 */
export function isFreshInFlight(events, { now, maxAgeMs }) {
  const turn = inFlightTurn(events)
  if (turn === undefined) return undefined
  const newest = events.at(-1)?.time
  if (typeof newest !== 'number' || now - newest > maxAgeMs) return undefined
  return turn
}

/**
 * Whether a header describes a subagent session, which is driven by the host's
 * subagent routing rather than the top-level prompt entry point.
 * @param {object} header - the session header from the corpus.
 * @returns true when the session is a subagent child.
 */
export function isSubagentHeader(header) {
  if (header === undefined || header === null) return false
  if (header.origin === 'subagent') return true
  return (header.delegationDepth ?? 0) > 0
}

/**
 * The mode a subagent child's durable descriptor declares. The host
 * cold-resumes only `continuable` children; a `one-shot` child (an
 * out-of-process backend's run, a mirrored transcript) refuses restoration by
 * design, so the scan never wastes a prompt on one. The first descriptor is
 * authoritative, exactly like the host's fold; a missing or malformed one
 * yields undefined and the host decides.
 * @param {readonly object[]} events - the session's committed event log.
 * @returns `'continuable'`, `'one-shot'`, or undefined.
 */
export function subagentMode(events) {
  for (const event of events) {
    if (event?.type !== 'subagent/descriptor') continue
    const mode = event.data?.mode
    return mode === 'continuable' || mode === 'one-shot' ? mode : undefined
  }
  return undefined
}

/**
 * Whether a stored session is a thread this plugin may wake: one with a working
 * directory. Subagent children qualify too; they are woken through subagent
 * delivery instead of the top-level prompt entry point.
 * @param {object} header - the session header from the corpus.
 * @returns true when the session is continuable.
 */
export function isResumableHeader(header) {
  if (header === undefined || header === null) return false
  if (header.cwd === undefined) return false
  return true
}


/**
 * The durable goal this log ends with, when one is still in progress.
 * Folds `goal/change` snapshots like the goal projection does — the latest
 * snapshot wins, a `clear` tombstone ends it — but leniently: this scan must
 * never die on a payload it does not understand, so malformed entries are
 * skipped. Only phase `active` counts; paused/blocked/complete stay parked.
 * @param {readonly object[]} events - the session's committed event log.
 * @returns `{id, revision, phase, roundsStarted, maxGoalRounds}` or undefined.
 */
export function inProgressGoal(events) {
  let current
  for (const event of events) {
    if (event?.type !== 'goal/change') continue
    const data = event.data
    if (data === null || typeof data !== 'object' || data.kind !== 'goal/change') continue
    if (data.operation === 'clear') {
      current = undefined
      continue
    }
    const goal = data.goal
    if (goal === null || typeof goal !== 'object') continue
    if (typeof goal.id !== 'string' || goal.id.length === 0) continue
    if (!Number.isSafeInteger(goal.revision) || goal.revision < 1) continue
    if (typeof goal.phase !== 'string') continue
    current = {
      id: goal.id,
      revision: goal.revision,
      phase: goal.phase,
      roundsStarted: Number.isSafeInteger(data.roundsStarted) ? data.roundsStarted : 0,
      maxGoalRounds: Number.isSafeInteger(goal.maxGoalRounds) ? goal.maxGoalRounds : undefined,
    }
  }
  return current?.phase === 'active' ? current : undefined
}

/** The last provider/model route recorded in a session log. */
export function routeFromEvents(events) {
  let route
  for (const event of events) {
    if (event?.type === 'request/header') {
      const config = event.data?.header?.config ?? event.data?.config
      if (typeof config?.provider === 'string' && typeof config?.model === 'string') {
        route = { provider: config.provider, model: config.model }
      }
    } else if (event?.type === 'request/context') {
      if (typeof event.data?.provider === 'string' && typeof event.data?.model === 'string') {
        route = { provider: event.data.provider, model: event.data.model }
      }
    } else if (event?.type === 'model/selection') {
      if (typeof event.data?.provider === 'string' && typeof event.data?.model === 'string') {
        route = { provider: event.data.provider, model: event.data.model }
      }
    }
  }
  return route
}

/**
 * The goals service, when this profile provides one. Read through `ctx.get`
 * (no inject requirement, like the subagent runtime) so a profile without
 * goals still scans instead of failing to mount; the goal re-arm then
 * degrades to the ordinary prompt alone.
 */
function goalsService(ctx) {
  try {
    return ctx?.get?.('goals')
  } catch {
    return undefined
  }
}

/**
 * Re-arm one loaded session's active goal so the round driver resumes it.
 * The live view wins over the durable fold when both are available, so the
 * compare-and-set ref is never stale. Returns true when the goal will be
 * driven afterwards (resumed now, or already armed); failures log once.
 * @param {object} ctx - host context carrying `agents` and the goals service.
 * @param {string} id - session to re-arm.
 * @param {ReturnType<typeof inProgressGoal>} goal - the durable active goal.
 * @returns {boolean} whether the goal is armed afterwards.
 */
function resumeGoal(ctx, id, goal) {
  const goals = goalsService(ctx)
  if (goals === null || typeof goals !== 'object' || typeof goals.resume !== 'function') return false
  const agent = ctx.agents?.get?.(id)
  if (agent === undefined || agent === null) return false
  let ref = { id: goal.id, revision: goal.revision }
  try {
    const view = typeof goals.get === 'function' ? goals.get(agent) : undefined
    if (view !== undefined && view !== null) {
      if (view.phase !== 'active') return false
      if (view.activation === 'armed') return true
      ref = { id: view.id, revision: view.revision }
    }
  } catch {
    // A stale live view must not block the resume attempt on the fold ref.
  }
  try {
    goals.resume(agent, ref)
  } catch (error) {
    ctx.logger?.warn?.(`dsh-continue: could not resume goal on session ${id}: ${messageOf(error)}`)
    return false
  }
  ctx.logger?.info?.(`dsh-continue: resumed in-progress goal on session ${id}`)
  return true
}

function delay(ms, signal) {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    let timer
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const onAbort = () => {
      cleanup()
      resolve()
    }
    timer = setTimeout(() => {
      cleanup()
      resolve()
    }, ms)
    timer?.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Delay before one rate-limit retry: linear, 5s then 10s then 15s, ...
 * @param {number} baseMs - configured first retry delay.
 * @param {number} retry - the retry number about to be sent (1-based).
 * @returns milliseconds to wait.
 */
export function rateLimitDelay(baseMs, retry) {
  if (!(baseMs > 0)) return 0
  return Math.round(baseMs * Math.max(1, retry))
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Session id of a `session/event` payload. */
function sessionIdOf(session) {
  return session?.header?.id ?? session?.id
}

/** Whether the host already has live work for this session. */
function isRunning(ctx, id) {
  return ctx.agents?.get?.(id)?.status === 'running'
}

/** The prompt content every continue sends. */
function messageContent(options) {
  return [{ type: 'text', text: options.message }]
}

/**
 * The subagent runtime, or undefined in a composition that mounts none.
 * Read through `ctx.get` so a profile without subagents still scans the
 * top-level sessions instead of failing to mount.
 */
function subagentRuntime(ctx) {
  try {
    return ctx.get?.('subagents')
  } catch {
    return undefined
  }
}

/**
 * The top-level root of a subagent child's tree, walked over the corpus
 * headers' `parentSession` edges. Undefined when the chain leaves the corpus
 * (or cycles) above a subagent session: no root this boot can load.
 * @param {Map<string, object>} headersById - every stored session header by id.
 * @param {object} header - the child's header.
 * @returns the root session id, or undefined.
 */
function subagentRootId(headersById, header) {
  let current = header
  const seen = new Set([header.id])
  while (current?.parentSession !== undefined && !seen.has(current.parentSession)) {
    const parent = headersById.get(current.parentSession)
    if (parent === undefined) break
    seen.add(parent.id)
    current = parent
  }
  return current !== undefined && !isSubagentHeader(current) ? current.id : undefined
}

/**
 * Make a subagent tree root live without prompting it. The host cold-restores
 * a child only under its live root (`subagent tree root is not live`
 * otherwise), and a background child's root may have finished its own turn
 * before the kill, so nothing else in this boot loaded it. `resolveAgent`
 * resumes the root's agent idle; the child's settlement notice wakes it when
 * the child finishes. Best-effort and once per root: failures log once and
 * the delivery attempt still proceeds.
 * @param {object} ctx - host context carrying `agents` and `sessionController`.
 * @param {string|undefined} rootId - the tree root to load.
 * @param {Map<string, Promise<void>>} cache - in-flight loads, per boot scan.
 */
async function ensureSubagentRoot(ctx, rootId, cache) {
  if (rootId === undefined) return
  if (ctx.agents?.get?.(rootId) !== undefined) return
  let loading = cache.get(rootId)
  if (loading === undefined) {
    loading = (async () => {
      try {
        const found = await ctx.sessionController?.resolveAgent?.(rootId)
        if (found?.error !== undefined) {
          ctx.logger?.warn?.(`dsh-continue: could not load subagent root ${rootId}: ${messageOf(found.error)}`)
        }
      } catch (error) {
        ctx.logger?.warn?.(`dsh-continue: could not load subagent root ${rootId}: ${messageOf(error)}`)
      }
    })()
    cache.set(rootId, loading)
  }
  await loading
}

/**
 * Watch the session for the turn end its continue produces.
 *
 * The listener is installed before the prompt so the immediate turn cannot be
 * missed, and a synthetic `interrupted` end (the repair DSH appends when a
 * crash-open turn is entered) is ignored: it closes the dead turn, not ours.
 * @param {object} ctx - host context carrying the session event feed.
 * @param {string} id - session being continued.
 * @param {number} timeoutMs - how long to wait for a verdict; 0 returns at once.
 * @returns `{done, cancel}`; `done` resolves with the turn-end reason, or
 *   undefined when no end was observed.
 */
function watchTurn(ctx, id, timeoutMs, abortSignal) {
  let resolve
  const done = new Promise((settle) => {
    resolve = settle
  })
  let finished = false
  let off
  let offAbort
  let timer
  const finish = (reason) => {
    if (finished) return
    finished = true
    if (timer !== undefined) clearTimeout(timer)
    try {
      off?.()
    } catch {
      // A feed that already dropped the listener must not fail the scan.
    }
    try {
      offAbort?.()
    } catch {
      // An already-disposed abort signal is harmless.
    }
    resolve(reason)
  }
  if (typeof ctx.on === 'function') {
    off = ctx.on('session/event', (session, event) => {
      if (sessionIdOf(session) !== id) return
      if (event?.type !== 'turn/end') return
      const reason = event.data?.reason
      if (reason?.kind === 'interrupted') return
      finish(reason)
    })
  }
  if (abortSignal !== undefined) {
    if (abortSignal.aborted) finish(undefined)
    else {
      const onAbort = () => finish(undefined)
      abortSignal.addEventListener('abort', onAbort, { once: true })
      offAbort = () => abortSignal.removeEventListener('abort', onAbort)
    }
  }
  if (!finished) {
    timer = setTimeout(() => finish(undefined), Math.max(0, timeoutMs))
    timer?.unref?.()
  }
  return { done, cancel: () => finish(undefined) }
}

/**
 * Send one continue prompt.
 * @param {object} ctx - host context.
 * @param {ReturnType<typeof normalizeConfig>} options - normalized options.
 * @param {string} id - session to prompt.
 * @param {'session'|'subagent'} route - which entry point owns the session.
 */
async function deliver(ctx, options, id, route) {
  const signal = new AbortController().signal
  if (route === 'subagent') {
    const runtime = subagentRuntime(ctx)
    if (runtime === undefined || typeof runtime.prompt !== 'function') {
      throw new Error('the subagent runtime is not mounted')
    }
    // `delivery` is required by the host's control schema; 'queue' is the
    // ordinary next-turn delivery, same as the top-level prompt mode.
    await runtime.prompt({
      requestId: randomUUID(),
      childSessionId: id,
      delivery: 'queue',
      content: messageContent(options),
    }, signal)
    return
  }
  await ctx.sessionController.prompt({
    requestId: randomUUID(),
    sessionId: id,
    mode: 'queue',
    content: messageContent(options),
  }, signal)
}

/**
 * Read one session's durable log.
 * @param {object} ctx - host context.
 * @param {string} id - session id.
 * @returns the committed events, or undefined when the log cannot be read.
 */
async function readEvents(ctx, id) {
  try {
    // sessionQuery returns the replay view, which repairs an open tail turn
    // with a synthetic `turn/end: interrupted`. Reading persistence directly
    // keeps the crash signature the scan exists to detect.
    const handle = await ctx.sessionPersistence.open(id, 'read')
    try {
      return (await handle.read()).events
    } finally {
      await handle.close()
    }
  } catch (error) {
    ctx.logger?.warn?.(`dsh-continue: could not read session ${id}: ${messageOf(error)}`)
    return undefined
  }
}

/**
 * The last turn's state in a durable log: open when its start has no end, or
 * closed with the turn-end reason.
 * @param {readonly object[]} events - the session's committed event log.
 * @returns `{open: true}`, `{open: false, reason}`, or undefined with no turn.
 */
function lastTurnState(events) {
  let lastStart = -1
  let lastEnd = -1
  for (let index = 0; index < events.length; index += 1) {
    const type = events[index]?.type
    if (type === 'turn/start') lastStart = index
    else if (type === 'turn/end') lastEnd = index
  }
  if (lastStart < 0) return undefined
  if (lastStart > lastEnd) return { open: true }
  return { open: false, reason: events[lastEnd]?.data?.reason }
}

/**
 * Whether the durable log still ends on a failure a retry is meant to fix —
 * not a manual turn or a completed one that moved on while the timer waited.
 * @param {readonly object[]} events - the session's committed event log.
 * @param {(reason: object|undefined) => boolean} matches - failure predicate.
 * @returns true when a retry prompt is still appropriate.
 */
function lastTurnMatches(events, matches) {
  const turn = lastTurnState(events)
  if (turn === undefined) return false
  if (turn.open) return true
  return matches(turn.reason)
}

/**
 * Read the durable log and check it still ends on the expected failure.
 * @param {object} ctx - host context.
 * @param {string} id - session id.
 * @param {(reason: object|undefined) => boolean} matches - failure predicate.
 * @returns true when a retry prompt is still appropriate.
 */
async function stillParked(ctx, id, matches) {
  const events = await readEvents(ctx, id)
  if (events === undefined) return false
  return lastTurnMatches(events, matches)
}

const POLICY_ACTIONS = new Set(['resume', 'defer', 'drop'])

/**
 * Recovery engine: scan durable sessions, ask registered policies whether to
 * resume, defer, or drop each candidate, and settle started continues
 * concurrently. `runContinue` wraps one standalone scan; the plugin exposes a
 * manager through the `continueRecovery` service so companion plugins can hold
 * selected sessions until their own policy allows recovery.
 */
export class RecoveryManager {
  /**
   * @param {object} deps - host context and normalized options.
   * @param {number|(() => number)} [deps.now] - clock used for freshness.
   * @param {object} [deps.live] - shared live state for `apply`'s listeners.
   */
  constructor({ ctx, options, now = Date.now, live }) {
    this.ctx = ctx
    this.options = options
    this.now = typeof now === 'function' ? now : () => now
    this.live = live
    this.policies = new Map()
    this.pending = new Map()
    this.headersById = new Map()
    this.abort = new AbortController()
    this.disposed = false
    this.scanning = false
    this.pendingRefresh = false
    this.active = 0
  }

  /**
   * Register a recovery policy. It receives a candidate and returns
   * `'resume'`, `'defer'`, `'drop'`, or undefined to leave the decision to
   * the default scan. Multiple policies combine conservatively: drop wins
   * over defer, which wins over resume. The returned disposer unregisters the
   * policy; any session held only by that policy is dropped.
   * @param {string} id - unique policy id.
   * @param {(candidate: object) => ('resume'|'defer'|'drop'|undefined)} decide - policy callback.
   * @returns {() => void} unregister function.
   */
  registerPolicy(id, decide) {
    if (this.disposed) throw new Error('recovery manager is disposed')
    if (typeof id !== 'string' || id.length === 0) throw new TypeError('recovery policy id must be a non-empty string')
    if (typeof decide !== 'function') throw new TypeError('recovery policy must be a function')
    if (this.policies.has(id)) throw new Error(`recovery policy "${id}" is already registered`)
    this.policies.set(id, decide)
    return () => {
      if (this.policies.get(id) !== decide) return
      this.policies.delete(id)
      for (const [candidateId, entry] of this.pending) {
        if (!entry.by.delete(id)) continue
        if (entry.by.size === 0) this.pending.delete(candidateId)
      }
    }
  }

  /** How many sessions are deferred, optionally for one policy id. */
  pendingCount(policyId) {
    if (policyId === undefined) return this.pending.size
    let count = 0
    for (const entry of this.pending.values()) {
      if (entry.by.has(policyId)) count += 1
    }
    return count
  }

  activeCount() {
    return this.active
  }

  logSkippedAge(candidate, now) {
    const newest = candidate.events.at(-1)?.time
    const ageMinutes = typeof newest === 'number' ? Math.round((now - newest) / MINUTE_MS) : 'unknown'
    this.ctx.logger?.info?.(
      `dsh-continue: skipped ${candidate.turn.kind} session ${candidate.id} (age ${ageMinutes}m exceeds maxAgeMinutes ${Math.round(this.options.maxAgeMs / MINUTE_MS)}m)`,
    )
  }

  candidateOf(header, events, now, routeOverride) {
    const turn = inFlightTurn(events)
    const goal = this.options.continueGoals ? inProgressGoal(events) : undefined
    if (turn === undefined && goal === undefined) return undefined
    const newest = events.at(-1)?.time
    const fresh = turn !== undefined && typeof newest === 'number' && now - newest <= this.options.maxAgeMs
    const subagent = isSubagentHeader(header)
    return {
      id: header.id,
      header,
      events,
      turn,
      fresh,
      goal,
      subagent,
      mode: subagent ? subagentMode(events) : undefined,
      route: routeOverride ?? routeFromEvents(events),
    }
  }

  decide(candidate) {
    const deferring = new Set()
    let resume = false
    for (const [id, policy] of this.policies) {
      let action
      try {
        action = policy(candidate)
      } catch (error) {
        this.ctx.logger?.warn?.(`dsh-continue: recovery policy ${id} failed: ${messageOf(error)}`)
        continue
      }
      if (action === undefined || action === null) continue
      if (!POLICY_ACTIONS.has(action)) {
        this.ctx.logger?.warn?.(`dsh-continue: recovery policy ${id} returned ${String(action)}; ignoring`)
        continue
      }
      if (action === 'drop') return { action, policies: new Set() }
      if (action === 'defer') deferring.add(id)
      else resume = true
    }
    if (deferring.size > 0) return { action: 'defer', policies: deferring }
    if (resume) return { action: 'resume', policies: deferring }
    return { action: undefined, policies: deferring }
  }

  queuePending(candidate, policyIds) {
    this.pending.set(candidate.id, {
      header: candidate.header,
      route: candidate.route,
      by: new Set(policyIds),
    })
  }

  delay(ms) {
    return delay(ms, this.abort.signal)
  }

  async startContinue(candidate, rateLimitRetries = 0) {
    const route = candidate.subagent ? 'subagent' : 'session'
    this.live?.managed.add(candidate.id)
    const settle = watchTurn(this.ctx, candidate.id, this.options.settleTimeoutMs, this.abort.signal)
    try {
      await deliver(this.ctx, this.options, candidate.id, route)
    } catch (error) {
      settle.cancel()
      this.live?.managed.delete(candidate.id)
      this.ctx.logger?.warn?.(`dsh-continue: could not continue session ${candidate.id}: ${messageOf(error)}`)
      return undefined
    }
    return { id: candidate.id, route, header: candidate.header, candidate, settle, attempt: 1, rateLimitRetries }
  }

  async retryCandidate(started, matches, label = 'retry') {
    const events = await readEvents(this.ctx, started.id)
    if (events === undefined) return { action: 'drop' }
    if (!lastTurnMatches(events, matches)) {
      this.ctx.logger?.info?.(`dsh-continue: session ${started.id} moved on before its ${label}; not retrying`)
      return { action: 'drop' }
    }
    if (this.policies.size === 0) return { action: 'resume', candidate: started.candidate }
    const route = routeFromEvents(events) ?? started.candidate.route
    const candidate = this.candidateOf(started.header, events, this.now(), route)
    if (candidate === undefined) return { action: 'drop' }
    const decision = this.decide(candidate)
    if (decision.action === 'drop') return { action: 'drop' }
    if (decision.action === 'defer') {
      this.queuePending(candidate, decision.policies)
      return { action: 'defer' }
    }
    return { action: 'resume', candidate }
  }

  async settleContinue(started) {
    let { settle, attempt } = started
    let rateLimitRetries = started.rateLimitRetries ?? 0
    try {
      for (;;) {
        const reason = await settle.done
        if (this.disposed || this.abort.signal.aborted) return false
        if (reason === undefined) {
          this.ctx.logger?.warn?.(`dsh-continue: session ${started.id} did not report a finished turn; not retrying`)
          return false
        }
        if (!isNoResponseFailure(reason)) {
          if (reason.kind === 'error') {
            this.ctx.logger?.warn?.(
              `dsh-continue: continued session ${started.id} ended with ${reason.error?.code ?? reason.error?.message ?? 'an error'}`,
            )
            return false
          }
          this.ctx.logger?.info?.(`dsh-continue: continued interrupted session ${started.id}`)
          return true
        }
        if (isRateLimitFailure(reason)) {
          if (rateLimitRetries >= this.options.rateLimitMaxAttempts) {
            this.ctx.logger?.warn?.(`dsh-continue: session ${started.id} still rate limited after ${rateLimitRetries} retries; giving up`)
            return false
          }
          const retry = rateLimitRetries + 1
          const waitMs = rateLimitDelay(this.options.rateLimitBackoffMs, retry)
          this.ctx.logger?.warn?.(
            `dsh-continue: session ${started.id} rate limited (retry ${retry}/${this.options.rateLimitMaxAttempts}); retrying in ${waitMs}ms`,
          )
          await this.delay(waitMs)
          if (this.disposed || this.abort.signal.aborted) return false
          if (isRunning(this.ctx, started.id)) return false
          const next = await this.retryCandidate(started, isRateLimitFailure, 'rate-limit retry')
          if (next.action !== 'resume') return false
          rateLimitRetries = retry
          attempt += 1
          const startedNext = await this.startContinue(next.candidate, rateLimitRetries)
          if (startedNext === undefined) return false
          settle = startedNext.settle
          continue
        }
        this.ctx.logger?.warn?.(
          `dsh-continue: session ${started.id} produced no response or timed out (attempt ${attempt}/${this.options.maxAttempts})`
          + (attempt < this.options.maxAttempts ? '; retrying' : '; giving up'),
        )
        if (attempt >= this.options.maxAttempts) return false
        const waitMs = rateLimitDelay(this.options.retryBackoffMs, attempt)
        this.ctx.logger?.info?.(`dsh-continue: retrying session ${started.id} in ${waitMs}ms`)
        await this.delay(waitMs)
        if (this.disposed || this.abort.signal.aborted) return false
        if (isRunning(this.ctx, started.id)) return false
        const next = await this.retryCandidate(started, isNoResponseFailure)
        if (next.action !== 'resume') return false
        attempt += 1
        const startedNext = await this.startContinue(next.candidate, rateLimitRetries)
        if (startedNext === undefined) return false
        settle = startedNext.settle
      }
    } finally {
      this.live?.managed.delete(started.id)
    }
  }

  async scan(now) {
    if (this.disposed || !this.options.enabled) return { started: [], continuedIds: [], goalResumed: new Set() }
    this.scanning = true
    const started = []
    const continuedIds = []
    const goalResumed = new Set()
    try {
      const records = await this.ctx.sessionQuery.listSessions()
      const parents = []
      const children = []
      const headersById = new Map()
      for (const record of records) {
        if (record?.header?.id !== undefined) headersById.set(record.header.id, record.header)
      }
      this.headersById = headersById
      for (const record of records) {
        const header = record?.header
        if (!isResumableHeader(header)) continue
        if (isSubagentHeader(header)) children.push(record)
        else parents.push(record)
      }

      let accepted = 0
      for (const record of parents) {
        if (this.disposed) break
        if (accepted >= this.options.maxSessions) break
        const { header } = record
        const id = header.id
        if (isRunning(this.ctx, id)) continue
        if (this.live?.managed.has(id) || this.live?.chains.has(id)) continue
        const events = await readEvents(this.ctx, id)
        if (events === undefined) continue
        const candidate = this.candidateOf(header, events, now)
        if (candidate === undefined) continue
        const decision = this.decide(candidate)
        if (decision.action === 'drop') continue
        if (decision.action === 'defer') {
          this.queuePending(candidate, decision.policies)
          continue
        }
        const eligibleTurn = decision.action === 'resume' ? candidate.turn : (candidate.fresh ? candidate.turn : undefined)
        if (eligibleTurn === undefined && candidate.goal === undefined) {
          if (candidate.turn !== undefined) this.logSkippedAge(candidate, now)
          continue
        }
        if (eligibleTurn === undefined && candidate.goal !== undefined && resumeGoal(this.ctx, id, candidate.goal)) {
          continuedIds.push(id)
          goalResumed.add(id)
          accepted += 1
          await this.delay(this.options.staggerMs)
          continue
        }
        const next = await this.startContinue(candidate)
        if (next !== undefined) {
          started.push(next)
          continuedIds.push(id)
          accepted += 1
          if (candidate.goal !== undefined && resumeGoal(this.ctx, id, candidate.goal)) goalResumed.add(id)
        }
        await this.delay(this.options.staggerMs)
      }

      if (this.options.continueSubagents) {
        let woken = 0
        const rootLoads = new Map()
        for (const record of children) {
          if (this.disposed) break
          if (woken >= this.options.maxSubagentSessions) break
          const { header } = record
          const id = header.id
          if (this.live?.managed.has(id) || this.live?.chains.has(id)) continue
          const events = await readEvents(this.ctx, id)
          if (events === undefined) continue
          const mode = subagentMode(events)
          if (mode === 'one-shot') {
            this.ctx.logger?.info?.(`dsh-continue: subagent ${id} is one-shot and cannot be cold-resumed; leaving it to its parent`)
            continue
          }
          if (mode === undefined && !events.some((event) => event?.type === 'request/header')) continue
          if (isRunning(this.ctx, id)) continue
          const candidate = this.candidateOf(header, events, now)
          if (candidate === undefined) continue
          const decision = this.decide(candidate)
          if (decision.action === 'drop') continue
          if (decision.action === 'defer') {
            this.queuePending(candidate, decision.policies)
            continue
          }
          const eligibleTurn = decision.action === 'resume' ? candidate.turn : (candidate.fresh ? candidate.turn : undefined)
          if (decision.action === undefined && eligibleTurn === undefined) continue
          if (eligibleTurn === undefined && candidate.goal !== undefined && resumeGoal(this.ctx, id, candidate.goal)) {
            continuedIds.push(id)
            goalResumed.add(id)
            woken += 1
            await this.delay(this.options.staggerMs)
            continue
          }
          if (eligibleTurn === undefined && candidate.goal === undefined) continue
          await ensureSubagentRoot(this.ctx, subagentRootId(this.headersById, header), rootLoads)
          if (this.disposed) break
          if (isRunning(this.ctx, id)) continue
          const again = this.decide(candidate)
          if (again.action === 'drop') continue
          if (again.action === 'defer') {
            this.queuePending(candidate, again.policies)
            continue
          }
          const next = await this.startContinue(candidate)
          if (next !== undefined) {
            woken += 1
            started.push(next)
            continuedIds.push(id)
            if (candidate.goal !== undefined && resumeGoal(this.ctx, id, candidate.goal)) goalResumed.add(id)
          }
          await this.delay(this.options.staggerMs)
        }
      }
      return { started, continuedIds, goalResumed }
    } finally {
      this.scanning = false
    }
  }

  async runOnce(now = this.now()) {
    if (this.disposed || !this.options.enabled) return []
    const scan = await this.scan(now)
    if (this.pendingRefresh && !this.disposed) {
      this.pendingRefresh = false
      void this.processPending()
    }
    const { started, continuedIds, goalResumed } = scan
    const outcomes = await Promise.all(started.map((entry) => this.settleContinue(entry)))
    const outcomeById = new Map(started.map((entry, index) => [entry.id, outcomes[index]]))
    const continued = continuedIds.filter((id) => goalResumed.has(id) || outcomeById.get(id) === true)
    for (const entry of started) {
      if (!continuedIds.includes(entry.id) && outcomeById.get(entry.id) === true) continued.push(entry.id)
    }
    return continued
  }

  async processPending() {
    if (this.disposed) return
    if (this.scanning) {
      this.pendingRefresh = true
      return
    }
    if (this.pending.size === 0) return
    const entries = [...this.pending.entries()]
      .filter(([id]) => !this.live?.managed.has(id) && !this.live?.chains.has(id))
    if (entries.length === 0) return
    for (const [id] of entries) this.pending.delete(id)
    await Promise.all(entries.map(([id, entry]) => this.processPendingEntry(id, entry)))
    if (this.pendingRefresh && !this.disposed && !this.scanning) {
      this.pendingRefresh = false
      await this.processPending()
    }
  }

  async processPendingEntry(id, entry) {
    if (this.disposed || !this.options.enabled) return
    if (isRunning(this.ctx, id)) return
    const events = await readEvents(this.ctx, id)
    if (events === undefined || this.disposed) return
    const route = routeFromEvents(events) ?? entry.route
    const candidate = this.candidateOf(entry.header, events, this.now(), route)
    if (candidate === undefined) return
    if (isRunning(this.ctx, id)) return
    const decision = this.decide(candidate)
    if (decision.action === 'drop') return
    if (decision.action === 'defer') {
      this.queuePending(candidate, decision.policies)
      return
    }
    if (candidate.subagent) {
      if (!this.options.continueSubagents) return
      if (candidate.mode === 'one-shot') {
        this.ctx.logger?.info?.(`dsh-continue: subagent ${id} is one-shot and cannot be cold-resumed; leaving it to its parent`)
        return
      }
      if (candidate.mode === undefined && !events.some((event) => event?.type === 'request/header')) return
    }
    if (candidate.turn === undefined && candidate.goal !== undefined && resumeGoal(this.ctx, id, candidate.goal)) return
    if (candidate.subagent) {
      await ensureSubagentRoot(this.ctx, subagentRootId(this.headersById, candidate.header), new Map())
      if (this.disposed || isRunning(this.ctx, id)) return
      const again = this.decide(candidate)
      if (again.action === 'drop') return
      if (again.action === 'defer') {
        this.queuePending(candidate, again.policies)
        return
      }
    }
    let started
    try {
      started = await this.startContinue(candidate)
    } catch (error) {
      this.ctx.logger?.warn?.(`dsh-continue: could not continue session ${id}: ${messageOf(error)}`)
      return
    }
    if (started === undefined) return
    if (candidate.goal !== undefined) resumeGoal(this.ctx, id, candidate.goal)
    this.active += 1
    void this.settleContinue(started).catch((error) => {
      this.ctx.logger?.warn?.(`dsh-continue: settling continued session ${id} failed: ${messageOf(error)}`)
    }).finally(() => {
      this.active -= 1
    })
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.abort.abort()
    this.pending.clear()
    this.policies.clear()
  }
}

/**
 * Send one live retry after its scheduled delay, then settle it through the
 * recovery manager so the linear schedule keeps running.
 * @param {RecoveryManager} manager - the plugin's recovery engine.
 * @param {object} live - shared live state for the mounted plugin.
 * @param {string} id - failed session.
 * @param {object} chain - this session's retry chain.
 */
async function runLiveRetry(manager, live, id, chain) {
  const end = () => {
    if (live.chains.get(id) === chain) live.chains.delete(id)
  }
  if (manager.disposed || live.disposed || chain.cancelled) return end()
  // The agent can still read as running right as its failed turn ends, so the
  // immediate send of a dropped turn queues without an idle check.
  const busy = () => chain.rateLimited && isRunning(manager.ctx, id)
  if (busy()) return end()
  const matches = chain.rateLimited ? isRateLimitFailure : isNoResponseFailure
  if (!(await stillParked(manager.ctx, id, matches))) {
    manager.ctx.logger?.info?.(`dsh-continue: session ${id} moved on before its retry; not retrying`)
    return end()
  }
  if (manager.disposed || live.disposed || chain.cancelled) return end()
  if (busy()) return end()
  const candidate = {
    id,
    header: chain.header ?? { id },
    subagent: chain.route === 'subagent',
    route: chain.route,
  }
  const started = await manager.startContinue(candidate, chain.rateLimited ? 1 : 0)
  if (started === undefined) return end()
  try {
    await manager.settleContinue(started)
  } finally {
    end()
  }
}

/**
 * Scan every stored session once and continue the threads killed mid-turn.
 * @param {object} ctx - Cordis context carrying `sessionController`, `sessionQuery`, `agents`, and `logger`.
 * @param {ReturnType<typeof normalizeConfig>} options - normalized options.
 * @param {number} [now] - boot timestamp; tests pin it.
 * @returns the ids that accepted the prompt, in send order.
 */
export async function runContinue(ctx, options, now = Date.now()) {
  if (!options.enabled) return []
  const manager = new RecoveryManager({ ctx, options, now: () => now })
  try {
    return await manager.runOnce(now)
  } finally {
    manager.dispose()
  }
}

/**
 * Register the plugin: provide the reusable recovery service, schedule one
 * delayed scan per boot, and watch live rate-limited or dropped turns, all disposed with
 * the plugin.
 * @param {object} ctx - Cordis context.
 * @param {object} [config] - raw plugin config.
 * @returns a disposer that cancels the scan, removes listeners, and aborts
 *   active work.
 */
export function apply(ctx, config = {}) {
  const options = normalizeConfig(config ?? {})
  const live = { disposed: false, managed: new Set(), chains: new Map() }
  const manager = new RecoveryManager({ ctx, options, live })
  if (typeof ctx.provide === 'function') {
    ctx.provide('continueRecovery', Object.freeze({
      registerPolicy: (id, decide) => manager.registerPolicy(id, decide),
      processPending: () => manager.processPending(),
      pendingCount: (policyId) => manager.pendingCount(policyId),
    }))
  }
  let timer
  if (options.enabled) {
    timer = setTimeout(() => {
      timer = undefined
      void manager.runOnce().catch((error) => {
        ctx.logger?.warn?.(`dsh-continue: scan failed: ${messageOf(error)}`)
      })
    }, options.startupDelayMs)
    timer.unref?.()
  }

  const dropChain = (id) => {
    const chain = live.chains.get(id)
    if (chain === undefined) return
    if (chain.timer !== undefined) clearTimeout(chain.timer)
    chain.timer = undefined
    chain.cancelled = true
    live.chains.delete(id)
  }

  const armChain = (id, route, header, rateLimited) => {
    const chain = { route, header, rateLimited, timer: undefined, cancelled: false }
    live.chains.set(id, chain)
    const waitMs = rateLimited ? rateLimitDelay(options.rateLimitBackoffMs, 1) : 0
    ctx.logger?.info?.(
      `dsh-continue: session ${id} ${rateLimited ? 'rate limited' : 'turn dropped'}; retrying in ${waitMs}ms`,
    )
    chain.timer = setTimeout(() => {
      chain.timer = undefined
      if (live.disposed || chain.cancelled) return
      void runLiveRetry(manager, live, id, chain).catch((error) => {
        ctx.logger?.warn?.(`dsh-continue: retry for session ${id} failed: ${messageOf(error)}`)
        if (live.chains.get(id) === chain) live.chains.delete(id)
      })
    }, waitMs)
    chain.timer.unref?.()
  }

  const offEvent = options.enabled && typeof ctx.on === 'function'
    ? ctx.on('session/event', (session, event) => {
      if (live.disposed) return
      const id = sessionIdOf(session)
      if (id === undefined) return
      if (event?.type === 'turn/start') {
        const chain = live.chains.get(id)
        // A manual turn supersedes an armed retry; a chain's own turn/start
        // arrives only after its timer already cleared.
        if (chain !== undefined && chain.timer !== undefined) {
          ctx.logger?.info?.(`dsh-continue: session ${id} moved on before its retry; not retrying`)
          dropChain(id)
        }
        return
      }
      if (event?.type !== 'turn/end') return
      const reason = event.data?.reason
      if (!isNoResponseFailure(reason)) return
      const subagent = isSubagentHeader(session?.header)
      if (subagent && !options.continueSubagents) return
      if (live.managed.has(id) || live.chains.has(id)) return
      const rateLimited = isRateLimitFailure(reason)
      if (rateLimited && options.rateLimitMaxAttempts <= 0) return
      const route = subagent ? 'subagent' : 'session'
      armChain(id, route, session?.header, rateLimited)
    })
    : undefined

  return () => {
    live.disposed = true
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    try {
      offEvent?.()
    } catch {
      // A feed that already dropped the listener must not block disposal.
    }
    for (const id of [...live.chains.keys()]) dropChain(id)
    manager.dispose()
  }
}
