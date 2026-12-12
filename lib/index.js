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
 *   (`PI_AI_ERROR` / `EMPTY_RESPONSE`): nothing was answered, so the thread is
 *   still waiting for its turn.
 *
 * A subagent session is continued too, but through subagent delivery: the host
 * owns those sessions and refuses an ordinary prompt (`session/agent-busy`).
 * A child whose parent is continued in the same boot is left to that parent,
 * which redoes its own delegation, and a mirrored transcript with no model
 * request of its own is never prompted.
 *
 * A continue that produces no response is retried, with exponential backoff,
 * up to `maxAttempts` (default 4: one try plus three retries). Every other
 * failure stops at once, and a turn that never reports how it ended is left
 * alone rather than prompted blind.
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
  settleTimeoutMinutes: 30,
  continueSubagents: true,
  maxSubagentSessions: 3,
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
    settleTimeoutMs: number(config.settleTimeoutMinutes, DEFAULTS.settleTimeoutMinutes, 0) * MINUTE_MS,
    continueSubagents: config.continueSubagents !== false,
    maxSubagentSessions: Math.floor(number(config.maxSubagentSessions, DEFAULTS.maxSubagentSessions, 0)),
  }
}

/** Error codes that mean the model produced nothing at all. */
const NO_RESPONSE_CODES = new Set(['PI_AI_ERROR', 'EMPTY_RESPONSE'])

/** Text some routes use instead of a dedicated code. */
const NO_RESPONSE_TEXT = /failed to generate a response|empty (?:response|completion)|no content generated/i

/**
 * Whether a turn failed because the model produced no response at all.
 * @param {{kind?: string, error?: {message?: string, code?: string}}} reason - the turn-end reason.
 * @returns true for a no-generation failure, which is retryable.
 */
export function isNoResponseFailure(reason) {
  if (reason?.kind !== 'error') return false
  const error = reason.error ?? {}
  if (typeof error.code === 'string' && NO_RESPONSE_CODES.has(error.code)) return true
  return NO_RESPONSE_TEXT.test(String(error.message ?? ''))
}

/**
 * Classify the log's last turn.
 * @param {readonly object[]} events - the session's committed event log.
 * @returns `{kind: 'open'}` for a turn nobody closed, `{kind: 'shutdown'}` for
 *   one the harness closed while disposing, `{kind: 'no-response'}` for one the
 *   model answered with nothing, otherwise undefined.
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
  if (reason?.kind === 'aborted' && reason?.reason?.kind === 'disposed') return { kind: 'shutdown' }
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
 * @returns the pending continue, or undefined when the prompt failed.
 */
async function startContinue(ctx, options, id, route) {
  const settle = watchTurn(ctx, id, options.settleTimeoutMs)
  try {
    await deliver(ctx, options, id, route)
  } catch (error) {
    settle.cancel()
    ctx.logger?.warn?.(`dsh-continue: could not continue session ${id}: ${messageOf(error)}`)
    return undefined
  }
  return { id, route, settle, attempt: 1 }
}

/**
 * Wait for one started continue's turn to settle, retrying a no-response turn
 * with exponential backoff.
 *
 * Every session is settled at once (the caller collects the pending continues
 * first): a scan that awaited each turn in send order let one long turn starve
 * every session behind it, which is how `session-ab9cce6c` was missed.
 * @param {object} ctx - host context.
 * @param {ReturnType<typeof normalizeConfig>} options - normalized options.
 * @param {{id: string, route: 'session'|'subagent', settle: {done: Promise<object|undefined>}, attempt: number}} started - the pending continue.
 * @returns whether the continued turn produced an answer.
 */
async function settleContinue(ctx, options, started) {
  let { settle, attempt } = started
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
    ctx.logger?.warn?.(
      `dsh-continue: session ${started.id} produced no response (attempt ${attempt}/${options.maxAttempts})`
      + (attempt < options.maxAttempts ? '; retrying' : '; giving up'),
    )
    if (attempt >= options.maxAttempts) return false
    await wait(retryDelay(options.retryBackoffMs, attempt))
    // Real state first: a turn that started in the meantime already owns the
    // session, and a second prompt would queue on top of it.
    if (isRunning(ctx, started.id)) return false
    attempt += 1
    const next = await startContinue(ctx, options, started.id, started.route)
    if (next === undefined) return false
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
 * Scan every stored session once and continue the threads killed mid-turn.
 * @param {object} ctx - Cordis context carrying `sessionController`, `sessionQuery`, `agents`, and `logger`.
 * @param {ReturnType<typeof normalizeConfig>} options - normalized options.
 * @param {number} [now] - boot timestamp; tests pin it.
 * @returns the ids that accepted the prompt, in send order.
 */
export async function runContinue(ctx, options, now = Date.now()) {
  if (!options.enabled) return []
  const records = await ctx.sessionQuery.listSessions()
  const parents = []
  const children = []
  for (const record of records) {
    const header = record?.header
    if (!isResumableHeader(header)) continue
    if (isSubagentHeader(header)) children.push(record)
    else parents.push(record)
  }

  const pending = []
  const continuedParents = new Set()
  for (const record of parents) {
    if (pending.length >= options.maxSessions) break
    const id = record.header.id
    // Live means loaded, not busy. After a restart the browser reopens the
    // session it was showing, so the killed thread is usually live by the time
    // this scan runs. Only a running agent has real work in flight to protect.
    if (isRunning(ctx, id)) continue
    const events = await readEvents(ctx, id)
    if (events === undefined) continue
    if (isFreshInFlight(events, { now, maxAgeMs: options.maxAgeMs }) === undefined) continue
    const started = await startContinue(ctx, options, id, 'session')
    if (started !== undefined) {
      pending.push(started)
      continuedParents.add(id)
    }
    await wait(options.staggerMs)
  }

  if (options.continueSubagents) {
    await wakeChildren(ctx, options, children, continuedParents, pending, now)
  }
  // Settle every continued turn at once. Waiting for them in send order let one
  // long turn starve the sessions behind it, which is how session-ab9cce6c was
  // missed on a restart that also continued a long-running session.
  const outcomes = await Promise.all(pending.map((started) => settleContinue(ctx, options, started)))
  return pending.filter((_started, index) => outcomes[index]).map((started) => started.id)
}

/**
 * Wake the interrupted subagent children of this boot.
 * @param {object} ctx - host context.
 * @param {ReturnType<typeof normalizeConfig>} options - normalized options.
 * @param {object[]} children - subagent session records, in corpus order.
 * @param {Set<string>} continuedParents - parents already continued in this boot.
 * @param {object[]} pending - collected continues, appended in place.
 * @param {number} now - boot timestamp; tests pin it.
 */
async function wakeChildren(ctx, options, children, continuedParents, pending, now) {
  let woken = 0
  for (const record of children) {
    if (woken >= options.maxSubagentSessions) break
    const { header } = record
    const id = header.id
    // A parent continued in this boot redoes its own delegation; waking the
    // child in parallel would duplicate that work.
    if (header.parentSession !== undefined && continuedParents.has(header.parentSession)) continue
    if (isRunning(ctx, id)) continue
    const events = await readEvents(ctx, id)
    if (events === undefined) continue
    // A mirrored Claude subagent transcript carries no model request of its
    // own; prompting it would start a fresh agent inside someone else's log.
    if (!events.some((event) => event?.type === 'request/header')) continue
    if (isFreshInFlight(events, { now, maxAgeMs: options.maxAgeMs }) === undefined) continue
    const started = await startContinue(ctx, options, id, 'subagent')
    if (started !== undefined) {
      woken += 1
      pending.push(started)
    }
    await wait(options.staggerMs)
  }
}

/**
 * Register the plugin: one delayed scan per boot, disposed with the plugin.
 * @param {object} ctx - Cordis context.
 * @param {object} [config] - raw plugin config.
 * @returns a disposer that cancels a scan that has not started yet.
 */
export function apply(ctx, config = {}) {
  const options = normalizeConfig(config ?? {})
  if (!options.enabled) return () => {}
  let timer
  const run = () => {
    timer = undefined
    void runContinue(ctx, options).catch((error) => {
      ctx.logger?.warn?.(`dsh-continue: scan failed: ${messageOf(error)}`)
    })
  }
  timer = setTimeout(run, options.startupDelayMs)
  timer.unref?.()
  const dispose = () => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }
  ctx.on?.('dispose', dispose)
  return dispose
}
