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
 *   was going down).
 *
 * A turn the human stopped, a turn that failed on its own, and every thread
 * older than `maxAgeMinutes` stay parked. Each session is attempted once per
 * boot: a provider error is logged and never retried, because a boot loop must
 * not hammer a broken route.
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
  }
}

/**
 * Classify the log's last turn.
 * @param {readonly object[]} events - the session's committed event log.
 * @returns `{kind: 'open'}` for a turn nobody closed, `{kind: 'shutdown'}` for
 *   one the harness closed while disposing, otherwise undefined.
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
 * Whether a stored session is a thread this plugin may wake: a top-level session
 * with a working directory. Subagent children belong to their parent's turn.
 * @param {object} header - the session header from the corpus.
 * @returns true when the session is continuable.
 */
export function isResumableHeader(header) {
  if (header === undefined || header === null) return false
  if (header.cwd === undefined) return false
  if (header.origin === 'subagent') return false
  if ((header.delegationDepth ?? 0) > 0) return false
  return true
}

const wait = (ms) => {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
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
  const continued = []
  for (const record of records) {
    if (continued.length >= options.maxSessions) break
    const header = record?.header
    if (!isResumableHeader(header)) continue
    const id = header.id
    // Live means loaded, not busy. After a restart the browser reopens the
    // session it was showing, so the killed thread is usually live by the time
    // this scan runs. Only a running agent has real work in flight to protect.
    if (ctx.agents?.get?.(id)?.status === 'running') continue
    let events
    try {
      // sessionQuery returns the replay view, which repairs an open tail turn
      // with a synthetic `turn/end: interrupted`. Reading persistence directly
      // keeps the crash signature the scan exists to detect.
      const handle = await ctx.sessionPersistence.open(id, 'read')
      try {
        events = (await handle.read()).events
      } finally {
        await handle.close()
      }
    } catch (error) {
      ctx.logger?.warn?.(`dsh-continue: could not read session ${id}: ${messageOf(error)}`)
      continue
    }
    if (isFreshInFlight(events, { now, maxAgeMs: options.maxAgeMs }) === undefined) continue
    try {
      // The host controller takes its own cancellation signal, not the scan's.
      await ctx.sessionController.prompt({
        requestId: randomUUID(),
        sessionId: id,
        mode: 'queue',
        content: [{ type: 'text', text: options.message }],
      }, new AbortController().signal)
      continued.push(id)
      ctx.logger?.info?.(`dsh-continue: continued interrupted session ${id}`)
    } catch (error) {
      ctx.logger?.warn?.(`dsh-continue: could not continue session ${id}: ${messageOf(error)}`)
    }
    await wait(options.staggerMs)
  }
  return continued
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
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
