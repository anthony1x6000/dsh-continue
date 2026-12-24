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
 * A subagent session is continued too, but through subagent delivery: the host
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
 * A continue that produces no response or times out is retried, with
 * exponential backoff, up to `maxAttempts` (default 4: one try plus three
 * retries). Every other failure stops at once, and a turn that never reports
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
  maxAttempts: 4,
  retryBackoffMs: 1_000,
  rateLimitBackoffMs: 5_000,
  rateLimitMaxAttempts: 12,
  settleTimeoutMinutes: 30,
  continueSubagents: true,
  maxSubagentSessions: 3,
  continueGoals: true,
}

/** Backoff ceiling for one retry delay. */
const RETRY_CEILING_MS = 30_000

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
    continueSubagents: config.continueSubagents !== false,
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

const wait = (ms) => {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/**
 * Delay before retrying a no-response attempt: exponential, jittered, capped.
 * @param {number} baseMs - configured base delay.
 * @param {number} attempt - the attempt that just failed (1-based).
 * @returns milliseconds to wait.
 */
export function retryDelay(baseMs, attempt) {
  if (!(baseMs > 0)) return 0
  const ceiling = Math.min(baseMs * 2 ** Math.max(0, attempt - 1), RETRY_CEILING_MS)
  return Math.round(ceiling / 2 + (Math.random() * ceiling) / 2)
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

/** Live listener state for one mounted plugin instance, keyed by its context. */
const liveStates = new WeakMap()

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
function watchTurn(ctx, id, timeoutMs) {
  let resolve
  const done = new Promise((settle) => {
    resolve = settle
  })
  let finished = false
  let off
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
  timer = setTimeout(() => finish(undefined), Math.max(0, timeoutMs))
  timer?.unref?.()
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
 * Send the first continue prompt of a session and start watching its turn.
 * @param {object} ctx - host context.
 * @param {ReturnType<typeof normalizeConfig>} options - normalized options.
 * @param {string} id - session to continue.
 * @param {'session'|'subagent'} route - which entry point owns the session.
 * @param {number} [rateLimitRetries] - rate-limit retries already sent for this turn.
 * @returns the pending continue, or undefined when the prompt failed.
 */
async function startContinue(ctx, options, id, route, rateLimitRetries = 0) {
  const settle = watchTurn(ctx, id, options.settleTimeoutMs)
  try {
    await deliver(ctx, options, id, route)
  } catch (error) {
    settle.cancel()
    ctx.logger?.warn?.(`dsh-continue: could not continue session ${id}: ${messageOf(error)}`)
    return undefined
  }
  return { id, route, settle, attempt: 1, rateLimitRetries }
}

/**
 * Wait for one started continue's turn to settle, retrying a no-response turn
 * with exponential backoff and a rate-limited turn on the linear 5s/10s/15s...
 * schedule.
 *
 * Every session is settled at once (the caller collects the pending continues
 * first): a scan that awaited each turn in send order let one long turn starve
 * every session behind it, which is how `session-ab9cce6c` was missed.
 * @param {object} ctx - host context.
 * @param {ReturnType<typeof normalizeConfig>} options - normalized options.
 * @param {{id: string, route: 'session'|'subagent', settle: {done: Promise<object|undefined>}, attempt: number, rateLimitRetries?: number}} started - the pending continue.
 * @param {(next: object) => void} [onStart] - called when a retry starts a new turn to watch.
 * @returns whether the continued turn produced an answer.
 */
async function settleContinue(ctx, options, started, onStart) {
  let { settle, attempt } = started
  let rateLimitRetries = started.rateLimitRetries ?? 0
  for (;;) {
    const reason = await settle.done
    if (reason === undefined) {
      ctx.logger?.warn?.(`dsh-continue: session ${started.id} did not report a finished turn; not retrying`)
      return false
    }
    if (!isNoResponseFailure(reason)) {
      if (reason.kind === 'error') {
        ctx.logger?.warn?.(
          `dsh-continue: continued session ${started.id} ended with ${reason.error?.code ?? reason.error?.message ?? 'an error'}`,
        )
        return false
      }
      ctx.logger?.info?.(`dsh-continue: continued interrupted session ${started.id}`)
      return true
    }
    if (isRateLimitFailure(reason)) {
      if (rateLimitRetries >= options.rateLimitMaxAttempts) {
        ctx.logger?.warn?.(`dsh-continue: session ${started.id} still rate limited after ${rateLimitRetries} retries; giving up`)
        return false
      }
      const retry = rateLimitRetries + 1
      const delay = rateLimitDelay(options.rateLimitBackoffMs, retry)
      ctx.logger?.warn?.(
        `dsh-continue: session ${started.id} rate limited (retry ${retry}/${options.rateLimitMaxAttempts}); retrying in ${delay}ms`,
      )
      await wait(delay)
      if (liveStates.get(ctx)?.disposed) return false
      if (isRunning(ctx, started.id)) return false
      if (!(await stillParked(ctx, started.id, isRateLimitFailure))) {
        ctx.logger?.info?.(`dsh-continue: session ${started.id} moved on before its rate-limit retry; not retrying`)
        return false
      }
      rateLimitRetries = retry
      attempt += 1
      const next = await startContinue(ctx, options, started.id, started.route, rateLimitRetries)
      if (next === undefined) return false
      onStart?.(next)
      settle = next.settle
      continue
    }
    ctx.logger?.warn?.(
      `dsh-continue: session ${started.id} produced no response or timed out (attempt ${attempt}/${options.maxAttempts})`
      + (attempt < options.maxAttempts ? '; retrying' : '; giving up'),
    )
    if (attempt >= options.maxAttempts) return false
    await wait(retryDelay(options.retryBackoffMs, attempt))
    if (liveStates.get(ctx)?.disposed) return false
    // Real state first: a turn that started in the meantime already owns the
    // session, and a second prompt would queue on top of it.
    if (isRunning(ctx, started.id)) return false
    if (!(await stillParked(ctx, started.id, isNoResponseFailure))) {
      ctx.logger?.info?.(`dsh-continue: session ${started.id} moved on before its retry; not retrying`)
      return false
    }
    attempt += 1
    const next = await startContinue(ctx, options, started.id, started.route, rateLimitRetries)
    if (next === undefined) return false
    onStart?.(next)
    settle = next.settle
  }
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
 * Whether the durable log still ends on a failure the retry is meant to fix —
 * not a manual turn or a completed one that moved on while the timer waited.
 * @param {object} ctx - host context.
 * @param {string} id - session id.
 * @param {(reason: object|undefined) => boolean} matches - failure predicate.
 * @returns true when a retry prompt is still appropriate.
 */
async function stillParked(ctx, id, matches) {
  const events = await readEvents(ctx, id)
  if (events === undefined) return false
  const turn = lastTurnState(events)
  if (turn === undefined) return false
  if (turn.open) return true
  return matches(turn.reason)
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
  const live = liveStates.get(ctx)
  if (live?.disposed) return []
  const records = await ctx.sessionQuery.listSessions()
  const parents = []
  const children = []
  // Every header, resumable or not: a child's tree root is found by walking
  // `parentSession` edges, and an edge may pass through a cwd-less record.
  const headersById = new Map()
  for (const record of records) {
    if (record?.header?.id !== undefined) headersById.set(record.header.id, record.header)
  }
  for (const record of records) {
    const header = record?.header
    if (!isResumableHeader(header)) continue
    if (isSubagentHeader(header)) children.push(record)
    else parents.push(record)
  }

  const pending = []
  // Sessions continued in scan order, and which of them only a goal re-arm
  // (no prompt of ours) counts as continued.
  const continuedIds = []
  const goalResumed = new Set()
  for (const record of parents) {
    if (continuedIds.length >= options.maxSessions) break
    if (live?.disposed) break
    const id = record.header.id
    // Live means loaded, not busy. After a restart the browser reopens the
    // session it was showing, so the killed thread is usually live by the time
    // this scan runs. Only a running agent has real work in flight to protect.
    if (isRunning(ctx, id)) continue
    // A live rate-limit chain already owns this session's next prompt.
    if (live?.managed.has(id) || live?.chains.has(id)) continue
    const events = await readEvents(ctx, id)
    if (events === undefined) continue
    const rawTurn = inFlightTurn(events)
    const newest = events.at(-1)?.time
    const fresh = rawTurn !== undefined && typeof newest === 'number' && now - newest <= options.maxAgeMs
    const turn = fresh ? rawTurn : undefined
    if (rawTurn !== undefined && turn === undefined) {
      const ageMinutes = typeof newest === 'number' ? Math.round((now - newest) / MINUTE_MS) : 'unknown'
      ctx.logger?.info?.(
        `dsh-continue: skipped ${rawTurn.kind} session ${id} (age ${ageMinutes}m exceeds maxAgeMinutes ${Math.round(options.maxAgeMs / MINUTE_MS)}m)`,
      )
    }
    // An active goal is durable intent to keep working, so it is continued
    // regardless of the interrupted-turn age window above.
    const goal = options.continueGoals ? inProgressGoal(events) : undefined
    if (turn === undefined && goal === undefined) continue
    // Already loaded and idle with an in-progress goal: re-arming is enough —
    // the round driver queues the next round itself, and no ordinary prompt
    // of ours needs to compete with it.
    if (turn === undefined && goal !== undefined && resumeGoal(ctx, id, goal)) {
      continuedIds.push(id)
      goalResumed.add(id)
      await wait(options.staggerMs)
      continue
    }
    live?.managed.add(id)
    const started = await startContinue(ctx, options, id, 'session')
    if (started !== undefined) {
      pending.push(started)
      continuedIds.push(id)
      // The prompt loaded the agent; re-arm its goal so automatic rounds
      // continue after this recovery turn instead of stalling disarmed.
      if (goal !== undefined && resumeGoal(ctx, id, goal)) goalResumed.add(id)
    } else {
      live?.managed.delete(id)
    }
    await wait(options.staggerMs)
  }

  if (options.continueSubagents) {
    await wakeChildren(ctx, options, children, headersById, pending, now)
  }
  // Settle every continued turn at once. Waiting for them in send order let one
  // long turn starve the sessions behind it, which is how session-ab9cce6c was
  // missed on a restart that also continued a long-running session.
  let outcomes
  try {
    outcomes = await Promise.all(pending.map((started) => settleContinue(ctx, options, started)))
  } finally {
    for (const started of pending) live?.managed.delete(started.id)
  }
  const outcomeById = new Map(pending.map((started, index) => [started.id, outcomes[index]]))
  const continued = continuedIds.filter((id) => goalResumed.has(id) || outcomeById.get(id) === true)
  // Subagent children settled through `pending` keep their place in the
  // result, after the top-level sessions that were sent first.
  for (const started of pending) {
    if (!continuedIds.includes(started.id) && outcomeById.get(started.id) === true) continued.push(started.id)
  }
  return continued
}

/**
 * Wake the interrupted subagent children of this boot.
 *
 * A child is restarted even when its parent was continued in the same boot:
 * delegation is background-async (the tool returns once the child starts), so
 * the parent's continue turn carries no dangling delegation to redo — without
 * this wake the child would sit parked with an open turn. The wake runs after
 * the parent prompts and re-reads the child's log, so a child a racing parent
 * turn already resumed (running, or its log moved on) is left alone.
 * @param {object} ctx - host context.
 * @param {ReturnType<typeof normalizeConfig>} options - normalized options.
 * @param {object[]} children - subagent session records, in corpus order.
 * @param {Map<string, object>} headersById - every stored session header by id.
 * @param {object[]} pending - collected continues, appended in place.
 * @param {number} now - boot timestamp; tests pin it.
 */
async function wakeChildren(ctx, options, children, headersById, pending, now) {
  const live = liveStates.get(ctx)
  let woken = 0
  const rootLoads = new Map()
  for (const record of children) {
    if (woken >= options.maxSubagentSessions) break
    if (live?.disposed) break
    const { header } = record
    const id = header.id
    if (live?.managed.has(id) || live?.chains.has(id)) continue
    const events = await readEvents(ctx, id)
    if (events === undefined) continue
    const mode = subagentMode(events)
    // One-shot children refuse cold resume by host design (out-of-process
    // backends, mirrored transcripts): the parent's next delegation owns
    // them, and a prompt here would only fail.
    if (mode === 'one-shot') {
      ctx.logger?.info?.(`dsh-continue: subagent ${id} is one-shot and cannot be cold-resumed; leaving it to its parent`)
      continue
    }
    // A mirrored transcript with no descriptor and no model request of its
    // own is owned by the driver mirroring it. A continuable child killed
    // before its first request header carries a descriptor, so it passes.
    if (mode === undefined && !events.some((event) => event?.type === 'request/header')) continue
    if (isRunning(ctx, id)) continue
    if (isFreshInFlight(events, { now, maxAgeMs: options.maxAgeMs }) === undefined) continue
    // Cold restore runs under the live tree root: load it (idle, unprompted)
    // when neither the parent loop above nor the browser already did.
    await ensureSubagentRoot(ctx, subagentRootId(headersById, header), rootLoads)
    // Loading the root may have raced a parent turn that resumed this very
    // child; never queue a continue behind work already running.
    if (isRunning(ctx, id)) continue
    live?.managed.add(id)
    const started = await startContinue(ctx, options, id, 'subagent')
    if (started !== undefined) {
      woken += 1
      pending.push(started)
    } else {
      live?.managed.delete(id)
    }
    await wait(options.staggerMs)
  }
}

/**
 * Send one live rate-limit retry after its scheduled delay, then keep the
 * linear schedule until a turn succeeds, gives up, or the plugin disposes.
 * @param {object} ctx - host context.
 * @param {ReturnType<typeof normalizeConfig>} options - normalized options.
 * @param {object} live - mounted plugin's live state.
 * @param {string} id - rate-limited session.
 * @param {object} chain - this session's retry chain.
 */
async function runRateLimitRetry(ctx, options, live, id, chain) {
  const end = () => {
    if (live.chains.get(id) === chain) live.chains.delete(id)
  }
  if (live.disposed || chain.cancelled) return end()
  if (isRunning(ctx, id)) return end()
  if (!(await stillParked(ctx, id, isRateLimitFailure))) {
    ctx.logger?.info?.(`dsh-continue: session ${id} moved on before its rate-limit retry; not retrying`)
    return end()
  }
  if (live.disposed || chain.cancelled) return end()
  if (isRunning(ctx, id)) return end()
  const started = await startContinue(ctx, options, id, chain.route, chain.retry)
  if (started === undefined) return end()
  chain.cancel = () => started.settle.cancel()
  try {
    await settleContinue(ctx, options, started, (next) => {
      chain.cancel = () => next.settle.cancel()
    })
  } finally {
    end()
  }
}

/**
 * Register the plugin: one delayed boot scan plus a live rate-limit watcher,
 * both disposed with the plugin.
 * @param {object} ctx - Cordis context.
 * @param {object} [config] - raw plugin config.
 * @returns a disposer that cancels the scan and every armed retry.
 */
export function apply(ctx, config = {}) {
  const options = normalizeConfig(config ?? {})
  if (!options.enabled) return () => {}
  const live = { disposed: false, managed: new Set(), chains: new Map() }
  liveStates.set(ctx, live)
  let timer

  const dropChain = (id) => {
    const chain = live.chains.get(id)
    if (chain === undefined) return
    if (chain.timer !== undefined) clearTimeout(chain.timer)
    chain.timer = undefined
    chain.cancelled = true
    chain.cancel?.()
    live.chains.delete(id)
  }

  const armRateLimitChain = (id, route) => {
    const chain = { route, retry: 1, timer: undefined, cancelled: false, cancel: undefined }
    live.chains.set(id, chain)
    const delay = rateLimitDelay(options.rateLimitBackoffMs, chain.retry)
    ctx.logger?.info?.(
      `dsh-continue: session ${id} rate limited; retrying in ${delay}ms (retry ${chain.retry}/${options.rateLimitMaxAttempts})`,
    )
    chain.timer = setTimeout(() => {
      chain.timer = undefined
      if (live.disposed || chain.cancelled) return
      void runRateLimitRetry(ctx, options, live, id, chain).catch((error) => {
        ctx.logger?.warn?.(`dsh-continue: rate-limit retry for session ${id} failed: ${messageOf(error)}`)
        if (live.chains.get(id) === chain) live.chains.delete(id)
      })
    }, delay)
    chain.timer.unref?.()
  }

  const offEvent = typeof ctx.on === 'function'
    ? ctx.on('session/event', (session, event) => {
      if (live.disposed) return
      const id = sessionIdOf(session)
      if (id === undefined) return
      if (event?.type === 'turn/start') {
        const chain = live.chains.get(id)
        // A manual turn supersedes an armed retry; a chain's own turn/start
        // arrives only after its timer already cleared.
        if (chain !== undefined && chain.timer !== undefined) {
          ctx.logger?.info?.(`dsh-continue: session ${id} moved on before its rate-limit retry; not retrying`)
          dropChain(id)
        }
        return
      }
      if (event?.type !== 'turn/end') return
      if (!isRateLimitFailure(event.data?.reason)) return
      if (live.managed.has(id) || live.chains.has(id)) return
      if (options.rateLimitMaxAttempts <= 0) return
      const route = isSubagentHeader(session?.header) ? 'subagent' : 'session'
      armRateLimitChain(id, route)
    })
    : undefined

  const run = () => {
    timer = undefined
    void runContinue(ctx, options).catch((error) => {
      ctx.logger?.warn?.(`dsh-continue: scan failed: ${messageOf(error)}`)
    })
  }
  timer = setTimeout(run, options.startupDelayMs)
  timer.unref?.()
  const dispose = () => {
    live.disposed = true
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    try {
      offEvent?.()
    } catch {
      // A feed that already dropped the listener must not block disposal.
    }
    for (const id of [...live.chains.keys()]) dropChain(id)
    if (liveStates.get(ctx) === live) liveStates.delete(ctx)
  }
  return dispose
}
