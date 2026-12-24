// What counts as an interrupted thread: the session log's last turn either
// never closed (the process was killed) or closed because the harness itself
// was going down (`aborted` + `disposed`, a graceful restart). A turn the human
// stopped, or one that failed on its own, is finished business.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  inFlightTurn, inProgressGoal, isFreshInFlight, isRateLimitFailure, isResumableHeader,
  rateLimitDelay, routeFromEvents, subagentMode, isSubagentHeader,
} from '../lib/index.js'

const at = (time) => ({ time })
const turnStart = (time) => ({ type: 'turn/start', ...at(time), data: { turn: 1 } })
const turnEnd = (time, reason) => ({ type: 'turn/end', ...at(time), data: { turn: 1, reason } })
const user = (time) => ({ type: 'user/message', ...at(time), data: {} })

test('an open turn is in flight (the process was killed)', () => {
  assert.deepEqual(inFlightTurn([turnStart(1), user(2)]), { kind: 'open' })
})

test('a turn closed by harness disposal or interruption is in flight (graceful restart)', () => {
  const events = [turnStart(1), user(2), turnEnd(3, { kind: 'aborted', reason: { kind: 'disposed' } })]
  assert.deepEqual(inFlightTurn(events), { kind: 'shutdown' })
  const interrupted = [turnStart(1), user(2), turnEnd(3, { kind: 'aborted', reason: { kind: 'interrupted' } })]
  assert.deepEqual(inFlightTurn(interrupted), { kind: 'shutdown' })
})

test('a turn the human stopped is not in flight', () => {
  const events = [turnStart(1), turnEnd(2, { kind: 'aborted', reason: { kind: 'user' } })]
  assert.equal(inFlightTurn(events), undefined)
})

test('a completed, failed, or turn-less session is not in flight', () => {
  assert.equal(inFlightTurn([turnStart(1), turnEnd(2, { kind: 'completed' })]), undefined)
  assert.equal(inFlightTurn([turnStart(1), turnEnd(2, { kind: 'error', error: { message: '400', code: 'AUTH' } })]), undefined)
  assert.equal(inFlightTurn([user(1)]), undefined)
  assert.equal(inFlightTurn([]), undefined)
})

test('a turn the model failed to answer is in flight again', () => {
  // "The model failed to generate a response" (PI_AI_ERROR) and an explicit
  // EMPTY_RESPONSE both mean no work happened: the thread still needs its
  // answer, so the scan continues it like a crash.
  const failed = (error) => [turnStart(1), turnEnd(2, { kind: 'error', error })]
  assert.deepEqual(inFlightTurn(failed({ message: 'The model failed to generate a response.', code: 'PI_AI_ERROR' })), { kind: 'no-response' })
  assert.deepEqual(inFlightTurn(failed({ message: 'empty completion', code: 'EMPTY_RESPONSE' })), { kind: 'no-response' })
  assert.deepEqual(inFlightTurn([turnStart(1), turnEnd(2, { kind: 'error', error: { message: 'The model failed to generate a response.' } })]), { kind: 'no-response' })
  assert.deepEqual(inFlightTurn(failed({ message: 'Request timed out.: AggregateError (ETIMEDOUT)' })), { kind: 'no-response' })
  assert.deepEqual(inFlightTurn(failed({ message: 'timed out', code: 'ETIMEDOUT' })), { kind: 'no-response' })
  assert.deepEqual(inFlightTurn(failed({ message: 'gateway timeout', code: 'TIMEOUT' })), { kind: 'no-response' })
  assert.deepEqual(inFlightTurn(failed({ message: 'reset by peer', code: 'ECONNRESET' })), { kind: 'no-response' })
  assert.deepEqual(inFlightTurn(failed({ message: 'dns temporary failure', code: 'EAI_AGAIN' })), { kind: 'no-response' })
  assert.deepEqual(inFlightTurn(failed({ message: 'upstream dropped', code: 'TRANSPORT' })), { kind: 'no-response' })
  assert.deepEqual(inFlightTurn(failed({ message: 'headers timeout', code: 'UND_ERR_HEADERS_TIMEOUT' })), { kind: 'no-response' })
  assert.deepEqual(inFlightTurn(failed({ message: 'fetch failed' })), { kind: 'no-response' })
  assert.deepEqual(inFlightTurn(failed({ message: 'socket hang up' })), { kind: 'no-response' })
  // Real DSH shape from session-5f660027: a dropped model stream ends the turn
  // with `message: "terminated", code: "UNKNOWN"` (rendered as "This turn failed").
  assert.deepEqual(inFlightTurn(failed({ message: 'terminated', code: 'UNKNOWN' })), { kind: 'no-response' })
  assert.equal(inFlightTurn(failed({ message: 'context window exceeded', code: 'CONTEXT' })), undefined)
  assert.equal(inFlightTurn(failed({ message: 'The model said no', code: 'SERVER' })), undefined)
})

test('a turn whose model request timed out is in flight again', () => {
  // Real DSH shape: the provider request timed out and the turn ended with
  // code TIMEOUT and "Request timed out.: AggregateError (ETIMEDOUT)".
  const failed = (error) => [turnStart(1), turnEnd(2, { kind: 'error', error })]
  const message = 'Request timed out.: AggregateError (ETIMEDOUT)'
  assert.deepEqual(inFlightTurn(failed({ message, code: 'TIMEOUT' })), { kind: 'no-response' })
  assert.deepEqual(inFlightTurn(failed({ message })), { kind: 'no-response' })
})

test('a rate-limited turn is in flight again', () => {
  // Real DSH shape: "This turn failed" over
  // `429: {"type":"rate_limit_error","message":"Rate limit exceeded. Please try again later."}`.
  const failed = (error) => [turnStart(1), turnEnd(2, { kind: 'error', error })]
  const real = {
    message: '429: {"type":"rate_limit_error","message":"Rate limit exceeded. Please try again later."}',
    code: 'RATE_LIMIT',
    status: 429,
    providerRetryAfterMs: 36000,
  }
  assert.deepEqual(inFlightTurn(failed(real)), { kind: 'no-response' })
  assert.equal(isRateLimitFailure({ kind: 'error', error: real }), true)
  assert.equal(isRateLimitFailure({ kind: 'error', error: { message: 'rate_limit_error: Rate limit exceeded.' } }), true)
  assert.equal(isRateLimitFailure({ kind: 'error', error: { message: 'unauthorized', code: 'AUTH', status: 401 } }), false)
  assert.equal(isRateLimitFailure({ kind: 'completed' }), false)
  assert.equal(isRateLimitFailure(undefined), false)
})

test('rate-limit retries follow a linear 5s, 10s, 15s, ... schedule', () => {
  assert.equal(rateLimitDelay(5000, 1), 5000)
  assert.equal(rateLimitDelay(5000, 2), 10000)
  assert.equal(rateLimitDelay(5000, 3), 15000)
  assert.equal(rateLimitDelay(5000, 5), 25000)
  assert.equal(rateLimitDelay(0, 2), 0)
})

test('a finished turn stays finished even when later log-only events land', () => {
  const events = [turnStart(1), turnEnd(2, { kind: 'completed' }), { type: 'goal/change', ...at(3), data: {} }]
  assert.equal(inFlightTurn(events), undefined)
})

test('only in-flight turns inside the age window are continued', () => {
  const now = 10_000_000
  const minute = 60_000
  assert.deepEqual(isFreshInFlight([turnStart(now - 5 * minute)], { now, maxAgeMs: 60 * minute }), { kind: 'open' })
  assert.equal(isFreshInFlight([turnStart(now - 61 * minute)], { now, maxAgeMs: 60 * minute }), undefined)
  assert.equal(isFreshInFlight([], { now, maxAgeMs: 60 * minute }), undefined)
})

test('subagent children are continuable, cwd-less records are not', () => {
  assert.equal(isResumableHeader({ id: 's1', cwd: '/repo' }), true)
  assert.equal(isResumableHeader({ id: 's2', cwd: '/repo', origin: 'subagent' }), true)
  assert.equal(isResumableHeader({ id: 's3', cwd: '/repo', delegationDepth: 1, parentSession: 's1' }), true)
  assert.equal(isResumableHeader({ id: 's4' }), false)
  assert.equal(isResumableHeader(undefined), false)
})

test('a subagent header is recognised even without its origin flag', () => {
  assert.equal(isSubagentHeader({ id: 'c1', cwd: '/repo', origin: 'subagent', delegationDepth: 1 }), true)
  assert.equal(isSubagentHeader({ id: 'c2', cwd: '/repo', delegationDepth: 2 }), true)
  assert.equal(isSubagentHeader({ id: 'p1', cwd: '/repo' }), false)
  assert.equal(isSubagentHeader(undefined), false)
})

test('a subagent descriptor folds to its mode; the first descriptor wins', () => {
  // The host cold-resumes only `continuable` children: a `one-shot` child
  // (out-of-process backend, mirrored transcript) refuses restoration, so the
  // scan must not waste a prompt on it. The first descriptor is authoritative,
  // exactly like the host's fold.
  const descriptor = (mode) => ({ type: 'subagent/descriptor', time: 1, data: { version: 3, mode, provider: 'spawn' } })
  assert.equal(subagentMode([descriptor('continuable')]), 'continuable')
  assert.equal(subagentMode([descriptor('one-shot')]), 'one-shot')
  assert.equal(subagentMode([descriptor('one-shot'), descriptor('continuable')]), 'one-shot')
  assert.equal(subagentMode([user(1)]), undefined)
  assert.equal(subagentMode([{ type: 'subagent/descriptor', time: 1, data: { version: 3, provider: 'spawn' } }]), undefined)
  assert.equal(subagentMode([]), undefined)
})

test('an active-phase goal is in progress; paused/blocked/complete are not', () => {
  const goalChange = (time, phase, revision = 1) => ({
    type: 'goal/change', time,
    data: {
      kind: 'goal/change', version: 1, operation: phase === 'active' ? 'create' : 'pause',
      goal: { id: 'g1', revision, objective: 'ship it', phase, maxGoalRounds: 10 },
      roundsStarted: 2, createdAt: 1, updatedAt: time,
    },
  })
  assert.deepEqual(inProgressGoal([goalChange(1, 'active')]), {
    id: 'g1', revision: 1, phase: 'active', roundsStarted: 2, maxGoalRounds: 10,
  })
  assert.equal(inProgressGoal([goalChange(1, 'paused')]), undefined)
  assert.equal(inProgressGoal([goalChange(1, 'blocked')]), undefined)
  assert.equal(inProgressGoal([goalChange(1, 'complete')]), undefined)
  // A later snapshot supersedes, and a clear tombstone ends the goal.
  assert.equal(inProgressGoal([goalChange(1, 'active'), goalChange(2, 'paused', 2)]), undefined)
  assert.deepEqual(
    inProgressGoal([goalChange(1, 'paused'), goalChange(2, 'active', 3)]),
    { id: 'g1', revision: 3, phase: 'active', roundsStarted: 2, maxGoalRounds: 10 },
  )
  const cleared = { type: 'goal/change', time: 3, data: { kind: 'goal/change', version: 1, operation: 'clear', cleared: { id: 'g1', revision: 4 }, clearedAt: 3 } }
  assert.equal(inProgressGoal([goalChange(1, 'active'), cleared]), undefined)
  // Malformed or foreign goal/change payloads are ignored, never fatal.
  assert.equal(inProgressGoal([{ type: 'goal/change', time: 1, data: {} }]), undefined)
  assert.equal(inProgressGoal([user(1)]), undefined)
  assert.equal(inProgressGoal([]), undefined)
})

test('the last provider/model route is folded across header, context, and selection events', () => {
  const route = (event) => ({ ...event, time: 1 })
  assert.deepEqual(routeFromEvents([
    route({ type: 'request/header', data: { header: { config: { provider: 'p', model: 'm' } } } }),
  ]), { provider: 'p', model: 'm' })
  assert.equal(routeFromEvents([route({ type: 'turn/start' })]), undefined)
  assert.deepEqual(routeFromEvents([
    route({ type: 'request/header', data: { header: { config: { provider: 'p', model: 'm' } } } }),
    route({ type: 'request/context', data: { provider: 'q', model: 'n' } }),
    route({ type: 'model/selection', data: { provider: 'r', model: 's' } }),
  ]), { provider: 'r', model: 's' })
})
