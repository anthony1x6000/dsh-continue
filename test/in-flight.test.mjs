// What counts as an interrupted thread: the session log's last turn either
// never closed (the process was killed) or closed because the harness itself
// was going down (`aborted` + `disposed`, a graceful restart). A turn the human
// stopped, or one that failed on its own, is finished business.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { inFlightTurn, isFreshInFlight, isResumableHeader } from '../lib/index.js'

const at = (time) => ({ time })
const turnStart = (time) => ({ type: 'turn/start', ...at(time), data: { turn: 1 } })
const turnEnd = (time, reason) => ({ type: 'turn/end', ...at(time), data: { turn: 1, reason } })
const user = (time) => ({ type: 'user/message', ...at(time), data: {} })

test('an open turn is in flight (the process was killed)', () => {
  assert.deepEqual(inFlightTurn([turnStart(1), user(2)]), { kind: 'open' })
})

test('a turn closed by harness disposal is in flight (graceful restart)', () => {
  const events = [turnStart(1), user(2), turnEnd(3, { kind: 'aborted', reason: { kind: 'disposed' } })]
  assert.deepEqual(inFlightTurn(events), { kind: 'shutdown' })
})

test('a turn the human stopped is not in flight', () => {
  const events = [turnStart(1), turnEnd(2, { kind: 'aborted', reason: { kind: 'user' } })]
  assert.equal(inFlightTurn(events), undefined)
})

test('a completed, failed, or turn-less session is not in flight', () => {
  assert.equal(inFlightTurn([turnStart(1), turnEnd(2, { kind: 'completed' })]), undefined)
  assert.equal(inFlightTurn([turnStart(1), turnEnd(2, { kind: 'error', error: { message: '400' } })]), undefined)
  assert.equal(inFlightTurn([user(1)]), undefined)
  assert.equal(inFlightTurn([]), undefined)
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

test('subagent children and cwd-less records are never continued', () => {
  assert.equal(isResumableHeader({ id: 's1', cwd: '/repo' }), true)
  assert.equal(isResumableHeader({ id: 's2', cwd: '/repo', origin: 'subagent' }), false)
  assert.equal(isResumableHeader({ id: 's3', cwd: '/repo', delegationDepth: 1 }), false)
  assert.equal(isResumableHeader({ id: 's4' }), false)
})
