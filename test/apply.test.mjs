// End-to-end behaviour against a fake host: which sessions get a "continue",
// which stay parked, and what one attempt costs when the provider is down.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply, normalizeConfig, runContinue } from '../lib/index.js'

const MINUTE = 60_000
const NOW = 1_000_000_000

const header = (id, extra = {}) => ({ id, cwd: '/repo', createdAt: NOW - 60 * MINUTE, isSeeded: false, ...extra })
const openTurn = (time) => [
  { type: 'turn/start', time, data: { turn: 1 } },
  { type: 'user/message', time, data: {} },
]
const closedTurn = (time) => [
  { type: 'turn/start', time, data: { turn: 1 } },
  { type: 'turn/end', time, data: { turn: 1, reason: { kind: 'completed' } } },
]

function fakeHost(entries, { live = [], failing = [] } = {}) {
  const prompts = []
  const logs = { info: [], warn: [] }
  const byId = new Map(entries.map((entry) => [entry.header.id, entry.events]))
  const ctx = {
    logger: {
      info: (line) => logs.info.push(String(line)),
      warn: (line) => logs.warn.push(String(line)),
    },
    sessions: { get: (id) => (live.includes(id) ? { id } : undefined) },
    agents: { get: (id) => (live.includes(id) ? { id } : undefined) },
    sessionQuery: {
      listSessions: async () => entries.map((entry) => ({ header: entry.header, live: live.includes(entry.header.id), persisted: true })),
      readSession: async (id) => ({ header: entries.find((entry) => entry.header.id === id).header, events: byId.get(id) }),
    },
    sessionController: {
      // Real signature: the host session controller requires a cancellation
      // signal as its second argument and aborts the call through it.
      prompt: async (request, signal) => {
        signal.throwIfAborted()
        if (failing.includes(request.sessionId)) throw new Error('provider down')
        prompts.push(request)
        return { accepted: true }
      },
    },
  }
  return { ctx, prompts, logs }
}

const options = (overrides = {}) => normalizeConfig({ staggerMs: 0, maxSessions: 5, ...overrides })

test('a session killed mid-turn gets one "continue", a finished one stays parked', async () => {
  const host = fakeHost([
    { header: header('s-open'), events: openTurn(NOW - 5 * MINUTE) },
    { header: header('s-done'), events: closedTurn(NOW - 5 * MINUTE) },
    { header: header('s-stale'), events: openTurn(NOW - 3 * 60 * MINUTE) },
  ])

  await runContinue(host.ctx, options(), NOW)

  assert.deepEqual(host.prompts.map((prompt) => prompt.sessionId), ['s-open'])
  assert.equal(host.prompts[0].mode, 'queue')
  assert.deepEqual(host.prompts[0].content, [{ type: 'text', text: 'continue' }])
  assert.ok(host.prompts[0].requestId.length > 0, 'every prompt carries its own request id')
})

test('subagents and sessions that are already live are never continued', async () => {
  const host = fakeHost([
    { header: header('s-sub', { origin: 'subagent', delegationDepth: 1 }), events: openTurn(NOW - 2 * MINUTE) },
    { header: header('s-live'), events: openTurn(NOW - 2 * MINUTE) },
  ], { live: ['s-live'] })

  await runContinue(host.ctx, options(), NOW)

  assert.deepEqual(host.prompts, [])
})

test('one shot: a failed continue is not retried and does not stop the others', async () => {
  const host = fakeHost([
    { header: header('s-a'), events: openTurn(NOW - 2 * MINUTE) },
    { header: header('s-b'), events: openTurn(NOW - 1 * MINUTE) },
  ], { failing: ['s-a'] })

  await runContinue(host.ctx, options(), NOW)

  assert.deepEqual(host.prompts.map((prompt) => prompt.sessionId), ['s-b'], 's-a fails once, s-b still runs')
  assert.equal(host.logs.warn.length, 1)
  assert.match(host.logs.warn[0], /s-a/)
})

test('maxSessions caps one boot and leaves the rest for the next one', async () => {
  const host = fakeHost([
    { header: header('s1'), events: openTurn(NOW - 4 * MINUTE) },
    { header: header('s2'), events: openTurn(NOW - 3 * MINUTE) },
    { header: header('s3'), events: openTurn(NOW - 2 * MINUTE) },
  ])

  await runContinue(host.ctx, options({ maxSessions: 2 }), NOW)

  assert.equal(host.prompts.length, 2)
  assert.equal(host.prompts[0].content[0].text, 'continue')
})

test('a custom message is sent verbatim, and disabled plugins do nothing', async () => {
  const host = fakeHost([{ header: header('s-open'), events: openTurn(NOW - 2 * MINUTE) }])

  await runContinue(host.ctx, options({ message: 'keep going' }), NOW)
  assert.deepEqual(host.prompts[0].content, [{ type: 'text', text: 'keep going' }])

  await runContinue(host.ctx, options({ enabled: false }), NOW)
  assert.equal(host.prompts.length, 1)
})

test('apply schedules the scan and clears its timer on dispose', async () => {
  const host = fakeHost([{ header: header('s-open'), events: openTurn(Date.now() - 2 * MINUTE) }])
  const dispose = apply(host.ctx, { startupDelayMs: 5, staggerMs: 0 })
  await new Promise((resolve) => setTimeout(resolve, 40))
  dispose()
  assert.deepEqual(host.prompts.map((prompt) => prompt.sessionId), ['s-open'])
})
