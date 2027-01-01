// End-to-end behaviour against a fake host: which sessions get a "continue",
// which stay parked, how subagents are woken, and what one attempt costs when
// the provider is down.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply, inject, normalizeConfig, rateLimitDelay, RecoveryManager, runContinue } from '../lib/index.js'

const MINUTE = 60_000
const NOW = 1_000_000_000

const header = (id, extra = {}) => ({ id, cwd: '/repo', createdAt: NOW - 60 * MINUTE, isSeeded: false, ...extra })
const request = (time) => [{ type: 'request/header', time, data: { provider: 'deepseek', model: 'deepseek-chat' } }]
const descriptor = (time, mode = 'continuable') => [{ type: 'subagent/descriptor', time, data: { version: 3, mode, provider: 'spawn', label: 'child task' } }]
const openTurn = (time) => [
  { type: 'turn/start', time, data: { turn: 1 } },
  { type: 'user/message', time, data: {} },
]
const closedTurn = (time) => [
  { type: 'turn/start', time, data: { turn: 1 } },
  { type: 'turn/end', time, data: { turn: 1, reason: { kind: 'completed' } } },
]
const noResponseTurn = (time) => [
  { type: 'turn/start', time, data: { turn: 1 } },
  { type: 'turn/end', time, data: { turn: 1, reason: { kind: 'error', error: { message: 'The model failed to generate a response.', code: 'PI_AI_ERROR' } } } },
]
const timeoutTurn = (time) => [
  { type: 'turn/start', time, data: { turn: 1 } },
  { type: 'turn/end', time, data: { turn: 1, reason: { kind: 'error', error: { message: 'Request timed out.: AggregateError (ETIMEDOUT)', code: 'TIMEOUT' } } } },
]
const rateLimitReason = {
  kind: 'error',
  error: {
    message: '429: {"type":"rate_limit_error","message":"Rate limit exceeded. Please try again later."}',
    code: 'RATE_LIMIT',
    status: 429,
    providerRetryAfterMs: 36000,
  },
}
const rateLimitedTurn = (time) => [
  { type: 'turn/start', time, data: { turn: 1 } },
  { type: 'turn/end', time, data: { turn: 1, reason: rateLimitReason } },
]

const goalChange = (time, phase = 'active', revision = 1) => ({
  type: 'goal/change', time,
  data: {
    kind: 'goal/change', version: 1, operation: 'create',
    goal: { id: 'g1', revision, objective: 'ship it', phase, maxGoalRounds: 10 },
    roundsStarted: 2, createdAt: 1, updatedAt: time,
  },
})
const goalTurn = (time, phase = 'active') => [...closedTurn(time), goalChange(time + 1, phase)]

function fakeHost(entries, {
  live = [],
  running = [],
  failing = [],
  repaired = {},
  // sessionId -> turn-end reasons the NEXT continue turns report, in order.
  turns = {},
  // Session ids whose continued turn never reports a finished turn.
  silent = [],
  // Session ids whose turn end the test releases by hand (`host.finish`).
  manual = [],
  subagentFailing = [],
  goals = true,
  resumeFailing = [],
} = {}) {
  const prompts = []
  const resumes = []
  const resolves = []
  const subagentPrompts = []
  const logs = { info: [], warn: [] }
  const provided = new Map()
  const waiters = new Set()
  const notify = () => {
    for (const waiter of [...waiters]) {
      if (!waiter.check()) continue
      waiters.delete(waiter)
      waiter.resolve()
    }
  }
  const waitFor = (check) => new Promise((resolve) => {
    waiters.add({ check, resolve })
    notify()
  })
  const byId = new Map(entries.map((entry) => [entry.header.id, entry.events]))
  const loaded = (id) => live.includes(id) || running.includes(id)
  const listeners = new Map()
  const emit = (event, ...args) => {
    for (const handler of [...listeners.get(event) ?? []]) handler(...args)
  }
  const sessionOf = (id) => ({ header: entries.find((entry) => entry.header.id === id).header, seq: 1 })
  const queued = new Map(Object.entries(turns).map(([id, reasons]) => [id, [...reasons]]))
  const settle = (id) => {
    if (silent.includes(id) || manual.includes(id)) return
    const queue = queued.get(id) ?? []
    const reason = queue.length > 0 ? queue.shift() : { kind: 'completed' }
    // The host publishes the committed turn end; deliver it after the prompt
    // resolves so the watcher installed before the prompt sees it.
    Promise.resolve().then(() => emit('session/event', sessionOf(id), { type: 'turn/end', time: Date.now(), data: { turn: 2, reason } }))
  }
  const ctx = {
    logger: {
      info: (line) => {
        logs.info.push(String(line))
        notify()
      },
      warn: (line) => {
        logs.warn.push(String(line))
        notify()
      },
    },
    sessions: { get: (id) => (loaded(id) ? { id } : undefined) },
    agents: {
      get: (id) => {
        if (running.includes(id)) return { id, status: 'running' }
        return loaded(id) ? { id, status: 'idle' } : undefined
      },
    },
    on(event, handler) {
      const set = listeners.get(event) ?? new Set()
      listeners.set(event, set)
      set.add(handler)
      return () => set.delete(handler)
    },
    provide(name, value) {
      provided.set(name, value)
      return value
    },
    get(name) {
      // Optional via ctx.get: the scan must work when no goals service exists,
      // so `goals: false` removes it and the prompt alone remains.
      if (name === 'goals' && goals) {
        return {
          get: (agent) => ({ id: 'g1', revision: 1, objective: 'ship it', phase: 'active', activation: 'disarmed', roundsStarted: 2, maxGoalRounds: 10, createdAt: 1, updatedAt: 2 }),
          resume: (agent, ref) => {
            if (resumeFailing.includes(agent.id)) throw new Error('goal exhausted 10 rounds')
            resumes.push({ id: agent.id, ref })
            return { id: 'g1', revision: 2, phase: 'active', activation: 'armed' }
          },
        }
      }
      if (name === 'subagents') {
        return {
          async prompt(request) {
            if (subagentFailing.includes(request.childSessionId)) throw new Error('subagent delivery refused')
            // The real host cold-restores a child only under its live tree
            // root ("subagent tree root is not live" otherwise). Mirror that
            // here so a scan that prompts a child without first loading its
            // root fails the way production would.
            const byId = new Map(entries.map((entry) => [entry.header.id, entry.header]))
            let cursor = byId.get(request.childSessionId)
            const seen = new Set()
            while (cursor?.parentSession !== undefined && byId.has(cursor.parentSession) && !seen.has(cursor.id)) {
              seen.add(cursor.id)
              cursor = byId.get(cursor.parentSession)
            }
            if (cursor !== undefined && cursor.id !== request.childSessionId && !loaded(cursor.id)) {
              throw new Error('subagent tree root is not live')
            }
            subagentPrompts.push(request)
            notify()
            settle(request.childSessionId)
            return { messageId: `m-${request.childSessionId}` }
          },
        }
      }
      return undefined
    },
    sessionQuery: {
      listSessions: async () => entries.map((entry) => ({ header: entry.header, live: loaded(entry.header.id), persisted: true })),
      // The replay view: DSH repairs an open tail turn with a synthetic
      // `turn/end: interrupted`, so this view cannot prove a crash.
      readSession: async (id) => ({ header: entries.find((entry) => entry.header.id === id).header, events: repaired[id] ?? byId.get(id) }),
    },
    sessionPersistence: {
      open: async (id) => ({
        id,
        read: async () => ({ events: byId.get(id) }),
        close: async () => {},
      }),
    },
    sessionController: {
      // Load (or resume) a top-level session's agent without prompting it —
      // the primitive a cold child restore needs for its tree root.
      resolveAgent: async (id) => {
        resolves.push(id)
        if (!entries.some((entry) => entry.header.id === id)) return { error: new Error(`session "${id}" not found`) }
        if (!live.includes(id)) live.push(id)
        return { agent: { id, status: 'idle' } }
      },
      // Real signature: the host session controller requires a cancellation
      // signal as its second argument and aborts the call through it.
      prompt: async (request, signal) => {
        signal.throwIfAborted()
        if (failing.includes(request.sessionId)) throw new Error('provider down')
        prompts.push(request)
        notify()
        if (!live.includes(request.sessionId)) live.push(request.sessionId)
        settle(request.sessionId)
        return { accepted: true }
      },
    },
  }
  /** Publish one session's turn end by hand (paired with `manual`). */
  const finish = (id, reason = { kind: 'completed' }) => {
    emit('session/event', sessionOf(id), { type: 'turn/end', time: Date.now(), data: { turn: 2, reason } })
  }
  const waitForPrompts = (count) => waitFor(() => prompts.length >= count)
  const waitForSubagentPrompts = (count) => waitFor(() => subagentPrompts.length >= count)
  const waitForInfo = (pattern) => waitFor(() => logs.info.some((line) => pattern.test(line)))
  const waitForWarn = (pattern) => waitFor(() => logs.warn.some((line) => pattern.test(line)))
  return {
    ctx, prompts, resumes, resolves, subagentPrompts, logs, provided, finish,
    waitForPrompts, waitForSubagentPrompts, waitForInfo, waitForWarn,
  }
}

const options = (overrides = {}) => normalizeConfig({ staggerMs: 0, maxSessions: 5, retryBackoffMs: 0, ...overrides })

test('every service the scan touches is declared in inject', () => {
  // Cordis throws on `ctx.agents` unless it is injected. The fake host below is
  // a plain object, so only this check catches the real host's
  // "cannot get property \"agents\" without inject" crash.
  const declared = new Set(inject)
  for (const service of ['sessionPersistence', 'sessionController', 'sessionQuery', 'agents']) {
    assert.ok(declared.has(service), `${service} must be injected`)
  }
})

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

test('an open turn is detected from the durable log, not the repaired replay view', async () => {
  // DSH appends a synthetic `turn/end: interrupted` whenever a crash-open turn
  // is loaded for replay. A scan that trusts that view can never see a crash.
  const durable = openTurn(NOW - 2 * MINUTE)
  const host = fakeHost([{ header: header('s-crashed'), events: durable }], {
    repaired: {
      's-crashed': [...durable, { type: 'step/end', time: durable.at(-1).time, data: { turn: 1, step: 1 } }, { type: 'turn/end', time: durable.at(-1).time, data: { turn: 1, reason: { kind: 'interrupted' } } }],
    },
  })

  await runContinue(host.ctx, options(), NOW)

  assert.deepEqual(host.prompts.map((prompt) => prompt.sessionId), ['s-crashed'])
})

test('a session whose last turn produced no response is continued', async () => {
  const host = fakeHost([
    { header: header('s-empty'), events: [...request(NOW - 2 * MINUTE), ...noResponseTurn(NOW - 2 * MINUTE)] },
    { header: header('s-failed'), events: [{ type: 'turn/start', time: NOW - 2 * MINUTE, data: { turn: 1 } }, { type: 'turn/end', time: NOW - 2 * MINUTE, data: { turn: 1, reason: { kind: 'error', error: { message: 'unauthorized', code: 'AUTH' } } } }] },
  ])

  await runContinue(host.ctx, options(), NOW)

  assert.deepEqual(host.prompts.map((prompt) => prompt.sessionId), ['s-empty'], 'a real failure stays parked')
})

test('a session whose last turn timed out is continued', async () => {
  const host = fakeHost([
    { header: header('s-timeout'), events: [...request(NOW - 2 * MINUTE), ...timeoutTurn(NOW - 2 * MINUTE)] },
  ])

  await runContinue(host.ctx, options(), NOW)

  assert.deepEqual(host.prompts.map((prompt) => prompt.sessionId), ['s-timeout'])
})

test('a session whose last turn ended terminated is continued', async () => {
  const terminatedTurn = [
    { type: 'turn/start', time: NOW - 2 * MINUTE, data: { turn: 1 } },
    { type: 'turn/end', time: NOW - 2 * MINUTE, data: { turn: 1, reason: { kind: 'error', error: { message: 'terminated', code: 'UNKNOWN' } } } },
  ]
  const host = fakeHost([
    { header: header('s-terminated'), events: [...request(NOW - 2 * MINUTE), ...terminatedTurn] },
  ])

  await runContinue(host.ctx, options(), NOW)

  assert.deepEqual(host.prompts.map((prompt) => prompt.sessionId), ['s-terminated'])
})

test('a subagent child killed mid-turn is continued through subagent delivery', async () => {
  const host = fakeHost([
    { header: header('s-child', { origin: 'subagent', delegationDepth: 1, parentSession: 's-parent' }), events: [...request(NOW - 2 * MINUTE), ...openTurn(NOW - 2 * MINUTE)] },
  ])

  await runContinue(host.ctx, options({ continueSubagents: true }), NOW)

  assert.deepEqual(host.prompts, [], 'a subagent session is never prompted through the top-level controller')
  assert.deepEqual(host.subagentPrompts.map((prompt) => prompt.childSessionId), ['s-child'])
  assert.deepEqual(host.subagentPrompts[0].content, [{ type: 'text', text: 'continue' }])
  assert.equal(host.subagentPrompts[0].delivery, 'queue', 'the host control schema requires a delivery mode')
  assert.ok(host.subagentPrompts[0].requestId.length > 0)
})

test('a subagent child of a session continued in the same boot is still restarted', async () => {
  // Delegation is background-async: the tool returns as soon as the child
  // starts, so the parent's "continue" turn has no dangling delegation to
  // redo — it would have to spawn a duplicate child while the original sits
  // dead. The scan therefore restarts the interrupted child itself, through
  // subagent delivery, even when its parent was continued.
  const host = fakeHost([
    { header: header('s-parent'), events: openTurn(NOW - 3 * MINUTE) },
    { header: header('s-child', { origin: 'subagent', delegationDepth: 1, parentSession: 's-parent' }), events: [...descriptor(NOW - 3 * MINUTE), ...request(NOW - 3 * MINUTE), ...openTurn(NOW - 3 * MINUTE)] },
  ])

  await runContinue(host.ctx, options({ continueSubagents: true }), NOW)

  assert.deepEqual(host.prompts.map((prompt) => prompt.sessionId), ['s-parent'])
  assert.deepEqual(host.subagentPrompts.map((prompt) => prompt.childSessionId), ['s-child'])
  assert.deepEqual(host.resolves, [], 'the continued parent already loaded the root')
})

test('an interrupted child whose root was not continued gets its root loaded first', async () => {
  // The parent finished its turn before the kill (the child ran in the
  // background), so nothing continued the root — and the host refuses a cold
  // child restore whose tree root is not live. The scan loads the root agent
  // (without prompting it) before delivering to the child, once per root.
  const host = fakeHost([
    { header: header('s-root'), events: closedTurn(NOW - 3 * MINUTE) },
    { header: header('s-child-a', { origin: 'subagent', delegationDepth: 1, parentSession: 's-root' }), events: [...descriptor(NOW - 3 * MINUTE), ...request(NOW - 3 * MINUTE), ...openTurn(NOW - 3 * MINUTE)] },
    { header: header('s-child-b', { origin: 'subagent', delegationDepth: 1, parentSession: 's-root' }), events: [...descriptor(NOW - 2 * MINUTE), ...request(NOW - 2 * MINUTE), ...openTurn(NOW - 2 * MINUTE)] },
  ])

  await runContinue(host.ctx, options({ continueSubagents: true }), NOW)

  assert.deepEqual(host.prompts, [], 'the root is loaded, never prompted')
  assert.deepEqual(host.resolves, ['s-root'], 'one load per distinct root')
  assert.deepEqual(host.subagentPrompts.map((prompt) => prompt.childSessionId), ['s-child-a', 's-child-b'])
})

test('a nested interrupted grandchild is restarted under its loaded root', async () => {
  const host = fakeHost([
    { header: header('s-root'), events: closedTurn(NOW - 3 * MINUTE) },
    { header: header('s-child', { origin: 'subagent', delegationDepth: 1, parentSession: 's-root' }), events: [...descriptor(NOW - 3 * MINUTE), ...request(NOW - 3 * MINUTE), ...closedTurn(NOW - 3 * MINUTE)] },
    { header: header('s-grandchild', { origin: 'subagent', delegationDepth: 2, parentSession: 's-child' }), events: [...descriptor(NOW - 3 * MINUTE), ...request(NOW - 3 * MINUTE), ...openTurn(NOW - 3 * MINUTE)] },
  ])

  await runContinue(host.ctx, options({ continueSubagents: true }), NOW)

  assert.deepEqual(host.resolves, ['s-root'])
  assert.deepEqual(host.subagentPrompts.map((prompt) => prompt.childSessionId), ['s-grandchild'])
})

test('a one-shot subagent child is not prompted: the host cannot cold-resume it', async () => {
  // Out-of-process backends and mirrored transcripts record a `one-shot`
  // descriptor; the host's restore path refuses those by design, so the child
  // belongs to its parent's next delegation, not to a doomed prompt. A
  // continuable sibling is still restarted.
  const host = fakeHost([
    { header: header('s-oneshot', { origin: 'subagent', delegationDepth: 1, parentSession: 's-parent' }), events: [...descriptor(NOW - 2 * MINUTE, 'one-shot'), ...request(NOW - 2 * MINUTE), ...openTurn(NOW - 2 * MINUTE)] },
    { header: header('s-child', { origin: 'subagent', delegationDepth: 1, parentSession: 's-parent' }), events: [...descriptor(NOW - 2 * MINUTE), ...request(NOW - 2 * MINUTE), ...openTurn(NOW - 2 * MINUTE)] },
  ])

  await runContinue(host.ctx, options({ continueSubagents: true }), NOW)

  assert.deepEqual(host.subagentPrompts.map((prompt) => prompt.childSessionId), ['s-child'])
})

test('a continuable child killed before its first request header is still restarted', async () => {
  // The descriptor lands inside the initial turn, before the first model
  // request; a kill between the two leaves no request/header behind. The
  // mirrored-transcript guard must not park a child the host can restore.
  const host = fakeHost([
    { header: header('s-child', { origin: 'subagent', delegationDepth: 1, parentSession: 's-parent' }), events: [...descriptor(NOW - 2 * MINUTE), ...openTurn(NOW - 2 * MINUTE)] },
  ])

  await runContinue(host.ctx, options({ continueSubagents: true }), NOW)

  assert.deepEqual(host.subagentPrompts.map((prompt) => prompt.childSessionId), ['s-child'])
})

test('a mirrored child transcript that never talked to a model is left alone', async () => {
  // The Claude driver mirrors its in-process subagents into child sessions; a
  // mirror has no model request of its own, so prompting it would start a new
  // agent inside someone else's transcript.
  const host = fakeHost([
    { header: header('s-mirror', { origin: 'subagent', delegationDepth: 1, parentSession: 's-parent' }), events: openTurn(NOW - 2 * MINUTE) },
  ])

  await runContinue(host.ctx, options({ continueSubagents: true }), NOW)

  assert.deepEqual(host.subagentPrompts, [])
})

test('by default no subagent child is continued at boot', async () => {
  const host = fakeHost([
    { header: header('s-child', { origin: 'subagent', delegationDepth: 1, parentSession: 's-parent' }), events: [...descriptor(NOW - 2 * MINUTE), ...request(NOW - 2 * MINUTE), ...openTurn(NOW - 2 * MINUTE)] },
  ])

  await runContinue(host.ctx, options(), NOW)

  assert.deepEqual(host.subagentPrompts, [])
})

test('by default a live failure continues the main session and never its subagent', async () => {
  const limited = { kind: 'error', error: { message: 'Rate limit exceeded.', code: 'RATE_LIMIT', status: 429 } }
  const dropped = { kind: 'error', error: { message: 'terminated', code: 'UNKNOWN' } }
  for (const reason of [limited, dropped]) {
    const ended = () => [...openTurn(Date.now()), { type: 'turn/end', time: Date.now(), data: { turn: 1, reason } }]
    const host = fakeHost([
      { header: header('s-parent'), events: ended() },
      { header: header('s-child', { origin: 'subagent', delegationDepth: 1, parentSession: 's-parent' }), events: [...descriptor(Date.now()), ...request(Date.now()), ...ended()] },
    ], { live: ['s-parent', 's-child'] })
    const dispose = apply(host.ctx, { startupDelayMs: 60_000, rateLimitBackoffMs: 0, retryBackoffMs: 0 })

    host.finish('s-child', reason)
    host.finish('s-parent', reason)
    await host.waitForPrompts(1)
    dispose()

    assert.deepEqual(host.prompts.map((prompt) => prompt.sessionId), ['s-parent'])
    assert.deepEqual(host.subagentPrompts, [])
    assert.equal(host.logs.info.some((line) => line.includes('s-child') && line.includes('retrying')), false, 'no retry is armed for the child')
  }
})

test('continueSubagents:false parks every child session', async () => {
  const host = fakeHost([
    { header: header('s-child', { origin: 'subagent', delegationDepth: 1, parentSession: 's-parent' }), events: [...request(NOW - 2 * MINUTE), ...openTurn(NOW - 2 * MINUTE)] },
  ])

  await runContinue(host.ctx, options({ continueSubagents: false }), NOW)

  assert.deepEqual(host.subagentPrompts, [])
})

test('a no-response turn is retried up to maxAttempts and then reported', async () => {
  const noResponse = { kind: 'error', error: { message: 'The model failed to generate a response.', code: 'PI_AI_ERROR' } }
  const host = fakeHost([
    { header: header('s-flaky'), events: openTurn(NOW - 2 * MINUTE) },
  ], { turns: { 's-flaky': [noResponse, noResponse, noResponse, noResponse] } })

  await runContinue(host.ctx, options({ maxAttempts: 4 }), NOW)

  assert.equal(host.prompts.length, 4, 'one try plus three retries')
  assert.equal(host.logs.warn.filter((line) => /no response/i.test(line)).length, 4)
})

test('the retries stop as soon as a continued turn produces an answer', async () => {
  const noResponse = { kind: 'error', error: { message: 'The model failed to generate a response.', code: 'PI_AI_ERROR' } }
  const host = fakeHost([
    { header: header('s-recovered'), events: openTurn(NOW - 2 * MINUTE) },
  ], { turns: { 's-recovered': [noResponse, { kind: 'completed' }] } })

  await runContinue(host.ctx, options(), NOW)

  assert.equal(host.prompts.length, 2)
  assert.match(host.logs.info.join('\n'), /continued interrupted session s-recovered/)
})

test('a timed-out continue is retried', async () => {
  const timeout = { kind: 'error', error: { message: 'Request timed out.: AggregateError (ETIMEDOUT)', code: 'TIMEOUT' } }
  const host = fakeHost([
    { header: header('s-timeout-retry'), events: openTurn(NOW - 2 * MINUTE) },
  ], { turns: { 's-timeout-retry': [timeout, { kind: 'completed' }] } })

  await runContinue(host.ctx, options(), NOW)

  assert.equal(host.prompts.length, 2)
  assert.match(host.logs.info.join('\n'), /continued interrupted session s-timeout-retry/)
})

test('rate-limit retry defaults are the linear 5s, 10s, 15s, ... schedule', () => {
  const defaults = normalizeConfig()
  assert.equal(defaults.rateLimitMaxAttempts, 12)
  assert.equal(rateLimitDelay(defaults.rateLimitBackoffMs, 1), 5000)
  assert.equal(rateLimitDelay(defaults.rateLimitBackoffMs, 2), 10000)
  assert.equal(rateLimitDelay(defaults.rateLimitBackoffMs, 3), 15000)
  assert.equal(rateLimitDelay(defaults.rateLimitBackoffMs, 4), 20000)
})

test('a rate-limited session is continued and retried with linear delays', async () => {
  const host = fakeHost([
    { header: header('s-rate-limited'), events: [...request(NOW - 2 * MINUTE), ...rateLimitedTurn(NOW - 2 * MINUTE)] },
  ], { turns: { 's-rate-limited': [rateLimitReason, rateLimitReason, { kind: 'completed' }] } })

  await runContinue(host.ctx, options({ rateLimitBackoffMs: 0 }), NOW)

  assert.equal(host.prompts.length, 3, 'the initial continue plus two rate-limit retries')
  assert.match(host.logs.info.join('\n'), /continued interrupted session s-rate-limited/)
  assert.match(host.logs.warn.join('\n'), /rate limited/i)
})

test('rate-limit retries stop at rateLimitMaxAttempts and report giving up', async () => {
  const host = fakeHost([
    { header: header('s-still-limited'), events: rateLimitedTurn(NOW - 2 * MINUTE) },
  ], { turns: { 's-still-limited': [rateLimitReason, rateLimitReason, rateLimitReason, rateLimitReason] } })

  await runContinue(host.ctx, options({ rateLimitBackoffMs: 0, rateLimitMaxAttempts: 2 }), NOW)

  assert.equal(host.prompts.length, 3, 'the initial continue plus two rate-limit retries')
  assert.match(host.logs.warn.join('\n'), /giving up/i)
})

test('a live rate-limit failure is continued automatically and retried', async () => {
  const host = fakeHost([
    { header: header('s-live-rate-limit'), events: [...request(NOW - 2 * MINUTE), ...rateLimitedTurn(NOW - 2 * MINUTE)] },
  ], { turns: { 's-live-rate-limit': [rateLimitReason, { kind: 'completed' }] } })
  const dispose = apply(host.ctx, { startupDelayMs: 60_000, rateLimitBackoffMs: 0, rateLimitMaxAttempts: 4 })
  try {
    host.finish('s-live-rate-limit', rateLimitReason)
    await host.waitForPrompts(2)
    await host.waitForInfo(/continued interrupted session s-live-rate-limit/)

    assert.deepEqual(host.prompts.map((prompt) => prompt.sessionId), ['s-live-rate-limit', 's-live-rate-limit'])
  } finally {
    dispose()
  }
})

test('a live rate-limit chain gives up at rateLimitMaxAttempts', async () => {
  const host = fakeHost([
    { header: header('s-live-give-up'), events: rateLimitedTurn(NOW - 2 * MINUTE) },
  ], { turns: { 's-live-give-up': Array.from({ length: 5 }, () => rateLimitReason) } })
  const dispose = apply(host.ctx, { startupDelayMs: 60_000, rateLimitBackoffMs: 0, rateLimitMaxAttempts: 2 })
  try {
    host.finish('s-live-give-up', rateLimitReason)
    await host.waitForWarn(/giving up/i)

    assert.equal(host.prompts.length, 2)
  } finally {
    dispose()
  }
})

test('a live rate-limited subagent child is continued through subagent delivery', async () => {
  const host = fakeHost([
    { header: header('s-parent'), events: closedTurn(NOW - 3 * MINUTE) },
    { header: header('s-live-child', { origin: 'subagent', delegationDepth: 1, parentSession: 's-parent' }), events: [...descriptor(NOW - 2 * MINUTE), ...request(NOW - 2 * MINUTE), ...rateLimitedTurn(NOW - 2 * MINUTE)] },
  ], {
    live: ['s-parent'],
    turns: { 's-live-child': [{ kind: 'completed' }] },
  })
  const dispose = apply(host.ctx, { continueSubagents: true, startupDelayMs: 60_000, rateLimitBackoffMs: 0 })
  try {
    host.finish('s-live-child', rateLimitReason)
    await host.waitForSubagentPrompts(1)
    await host.waitForInfo(/continued interrupted session s-live-child/)

    assert.deepEqual(host.prompts, [])
    assert.deepEqual(host.subagentPrompts.map((prompt) => prompt.childSessionId), ['s-live-child'])
  } finally {
    dispose()
  }
})

test('a transient transport failure is retried up to recovery', async () => {
  const dropped = { kind: 'error', error: { message: 'upstream dropped', code: 'TRANSPORT' } }
  const host = fakeHost([
    { header: header('s-dropped'), events: [{ type: 'turn/start', time: NOW - 2 * MINUTE, data: { turn: 1 } }, { type: 'turn/end', time: NOW - 2 * MINUTE, data: { turn: 1, reason: dropped } }] },
  ], { turns: { 's-dropped': [dropped, { kind: 'completed' }] } })

  const continued = await runContinue(host.ctx, options(), NOW)

  assert.equal(host.prompts.length, 2)
  assert.deepEqual(continued, ['s-dropped'])
  assert.match(host.logs.info.join('\n'), /continued interrupted session s-dropped/)
})

test('an in-flight session skipped for age window logs the reason', async () => {
  const host = fakeHost([
    { header: header('s-stale'), events: openTurn(NOW - 3 * 60 * MINUTE) },
  ])

  await runContinue(host.ctx, options(), NOW)

  assert.deepEqual(host.prompts, [])
  assert.ok(host.logs.info.some((line) => line.includes('s-stale') && /age|maxAge/i.test(line)))
})

test('a different failure is not retried', async () => {
  const host = fakeHost([
    { header: header('s-broken'), events: openTurn(NOW - 2 * MINUTE) },
  ], { turns: { 's-broken': [{ kind: 'error', error: { message: 'unauthorized', code: 'AUTH' } }] } })

  await runContinue(host.ctx, options(), NOW)

  assert.equal(host.prompts.length, 1)
  assert.equal(host.logs.info.length, 0)
})

test('a continued turn that never reports an end is not retried', async () => {
  const host = fakeHost([
    { header: header('s-quiet'), events: openTurn(NOW - 2 * MINUTE) },
  ], { silent: ['s-quiet'] })

  await runContinue(host.ctx, options({ settleTimeoutMinutes: 0 }), NOW)

  assert.equal(host.prompts.length, 1)
  assert.match(host.logs.warn.join('\n'), /did not report a finished turn/)
})

test('a subagent delivery refusal is logged and not retried', async () => {
  const host = fakeHost([
    { header: header('s-child', { origin: 'subagent', delegationDepth: 1, parentSession: 's-parent' }), events: [...request(NOW - 2 * MINUTE), ...openTurn(NOW - 2 * MINUTE)] },
  ], { subagentFailing: ['s-child'] })

  await runContinue(host.ctx, options({ continueSubagents: true }), NOW)

  assert.deepEqual(host.subagentPrompts, [])
  assert.match(host.logs.warn.join('\n'), /could not continue session s-child/)
})

test('one slow continue does not starve the rest of the scan', async () => {
  // Regression: the scan used to await each continued turn before prompting the
  // next session, so a long-running continue (session-f219f2a8 ran for minutes)
  // made every later session miss its window (session-ab9cce6c was skipped and
  // had moved on by the time the scan resumed).
  const host = fakeHost([
    { header: header('s-slow'), events: openTurn(NOW - 3 * MINUTE) },
    { header: header('s-fast'), events: openTurn(NOW - 2 * MINUTE) },
  ], { manual: ['s-slow', 's-fast'] })

  const running = runContinue(host.ctx, options(), NOW)
  await new Promise((resolve) => setImmediate(resolve))

  assert.deepEqual(host.prompts.map((prompt) => prompt.sessionId), ['s-slow', 's-fast'], 'every prompt goes out before any turn settles')

  host.finish('s-fast')
  host.finish('s-slow')
  assert.deepEqual(await running, ['s-slow', 's-fast'])
})

test('a session loaded for viewing is continued; its idle agent is not work in flight', async () => {
  // After a restart the browser reopens the session it was showing, and DSH
  // loads that session (and an idle agent) as soon as the client reconnects.
  // That load is what the user wants resumed, not a reason to skip it.
  const host = fakeHost([
    { header: header('s-viewed'), events: openTurn(NOW - 2 * MINUTE) },
  ], { live: ['s-viewed'] })

  await runContinue(host.ctx, options(), NOW)

  assert.deepEqual(host.prompts.map((prompt) => prompt.sessionId), ['s-viewed'])
})

test('a session whose agent is actively running is left alone', async () => {
  const host = fakeHost([
    { header: header('s-busy'), events: openTurn(NOW - 2 * MINUTE) },
    { header: header('s-crashed'), events: openTurn(NOW - 3 * MINUTE) },
  ], { running: ['s-busy'] })

  await runContinue(host.ctx, options(), NOW)

  assert.deepEqual(host.prompts.map((prompt) => prompt.sessionId), ['s-crashed'])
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

test('a finished session with an active goal is prompted, then its goal re-armed', async () => {
  // The restart gap: activation is process-local and starts disarmed, so a
  // goal whose last round completed normally would park forever. The scan
  // loads the session with the usual prompt, then re-arms the goal so the
  // round driver keeps going after that turn.
  const host = fakeHost([{ header: header('s-goal'), events: goalTurn(NOW - 5 * MINUTE) }])

  const continued = await runContinue(host.ctx, options(), NOW)

  assert.deepEqual(host.prompts.map((prompt) => prompt.sessionId), ['s-goal'])
  assert.deepEqual(host.resumes, [{ id: 's-goal', ref: { id: 'g1', revision: 1 } }])
  assert.deepEqual(continued, ['s-goal'])
})

test('an already-loaded idle session with an active goal needs only the resume', async () => {
  const host = fakeHost([{ header: header('s-live'), events: goalTurn(NOW - 5 * MINUTE) }], { live: ['s-live'] })

  const continued = await runContinue(host.ctx, options(), NOW)

  assert.deepEqual(host.prompts, [], 'no ordinary prompt when the round driver can work directly')
  assert.deepEqual(host.resumes.map((resume) => resume.id), ['s-live'])
  assert.deepEqual(continued, ['s-live'])
})

test('paused goals stay parked; goal sessions ignore the interrupted-turn age window', async () => {
  const host = fakeHost([
    { header: header('s-paused'), events: goalTurn(NOW - 5 * MINUTE, 'paused') },
    { header: header('s-old-goal'), events: goalTurn(NOW - 3 * 60 * MINUTE) },
  ])

  await runContinue(host.ctx, options(), NOW)

  assert.deepEqual(host.prompts.map((prompt) => prompt.sessionId), ['s-old-goal'])
  assert.deepEqual(host.resumes.map((resume) => resume.id), ['s-old-goal'])
})

test('continueGoals: false leaves goal sessions parked', async () => {
  const host = fakeHost([{ header: header('s-goal'), events: goalTurn(NOW - 5 * MINUTE) }])

  await runContinue(host.ctx, options({ continueGoals: false }), NOW)

  assert.deepEqual(host.prompts, [])
  assert.deepEqual(host.resumes, [])
})

test('an in-flight turn on a goal session gets one prompt and one resume', async () => {
  const events = [...openTurn(NOW - 2 * MINUTE), goalChange(NOW - MINUTE)]
  const host = fakeHost([{ header: header('s-both'), events }])

  await runContinue(host.ctx, options(), NOW)

  assert.deepEqual(host.prompts.map((prompt) => prompt.sessionId), ['s-both'])
  assert.deepEqual(host.resumes.map((resume) => resume.id), ['s-both'])
})

test('without a goals service an active-goal session still gets the ordinary prompt', async () => {
  const host = fakeHost([{ header: header('s-goal'), events: goalTurn(NOW - 5 * MINUTE) }], { goals: false })

  await runContinue(host.ctx, options(), NOW)

  assert.deepEqual(host.prompts.map((prompt) => prompt.sessionId), ['s-goal'])
  assert.deepEqual(host.resumes, [])
})

test('a failed goal resume is logged once and does not stop the scan', async () => {
  const host = fakeHost([
    { header: header('s-goal'), events: goalTurn(NOW - 5 * MINUTE) },
    { header: header('s-open'), events: openTurn(NOW - 4 * MINUTE) },
  ], { resumeFailing: ['s-goal'] })

  await runContinue(host.ctx, options(), NOW)

  assert.deepEqual(host.prompts.map((prompt) => prompt.sessionId), ['s-goal', 's-open'])
  assert.ok(host.logs.warn.some((line) => line.includes('s-goal') && line.includes('goal')))
})

test('apply provides continueRecovery and a policy can defer and later resume a held session', async () => {
  const host = fakeHost([{ header: header('s-held'), events: openTurn(Date.now() - 2 * MINUTE) }])
  const dispose = apply(host.ctx, { startupDelayMs: 1, staggerMs: 0, retryBackoffMs: 0 })
  const recovery = host.provided.get('continueRecovery')
  assert.ok(recovery)
  let allow = false
  let seen
  const decided = new Promise((resolve) => { seen = resolve })
  const unregister = recovery.registerPolicy('hold-test', (candidate) => {
    seen(candidate)
    return allow ? 'resume' : 'defer'
  })
  const candidate = await decided
  assert.equal(candidate.id, 's-held')
  assert.equal(recovery.pendingCount('hold-test'), 1)
  assert.equal(host.prompts.length, 0)

  allow = true
  await recovery.processPending()
  assert.deepEqual(host.prompts.map((prompt) => prompt.sessionId), ['s-held'])
  assert.equal(recovery.pendingCount(), 0)
  unregister()
  dispose()
})

test('apply still provides continueRecovery when its own scan is disabled', () => {
  const host = fakeHost([{ header: header('s-open'), events: openTurn(Date.now() - 2 * MINUTE) }])
  let listed = 0
  host.ctx.sessionQuery.listSessions = async () => {
    listed += 1
    return []
  }
  const dispose = apply(host.ctx, { enabled: false })
  assert.ok(host.provided.get('continueRecovery'))
  assert.equal(listed, 0)
  dispose()
})

test('a recovery policy can defer a stale in-flight session that the default age window skips', async () => {
  const host = fakeHost([{ header: header('s-old'), events: openTurn(NOW - 3 * 60 * MINUTE) }])
  const manager = new RecoveryManager({ ctx: host.ctx, options: options(), now: () => NOW })
  let allow = false
  manager.registerPolicy('hold', (candidate) => {
    assert.equal(candidate.fresh, false)
    return allow ? 'resume' : 'defer'
  })

  assert.deepEqual(await manager.runOnce(NOW), [])
  assert.equal(manager.pendingCount('hold'), 1)
  assert.equal(host.prompts.length, 0)

  allow = true
  await manager.processPending()
  assert.deepEqual(host.prompts.map((prompt) => prompt.sessionId), ['s-old'])
  manager.dispose()
})

test('policies combine drop over defer over resume, and unregistering drops held sessions', async () => {
  const host = fakeHost([
    { header: header('s-one'), events: openTurn(NOW - 2 * MINUTE) },
    { header: header('s-two'), events: openTurn(NOW - 3 * MINUTE) },
  ])
  const manager = new RecoveryManager({ ctx: host.ctx, options: options(), now: () => NOW })
  const modes = { 's-one': 'defer', 's-two': 'defer' }
  manager.registerPolicy('resume-policy', () => 'resume')
  const unregister = manager.registerPolicy('mode-policy', (candidate) => modes[candidate.id])
  manager.registerPolicy('bad-policy', () => 'nonsense')

  assert.deepEqual(await manager.runOnce(NOW), [])
  assert.equal(manager.pendingCount('mode-policy'), 2)
  assert.match(host.logs.warn.join('\n'), /recovery policy bad-policy returned nonsense/)

  modes['s-one'] = 'drop'
  await manager.processPending()
  assert.equal(manager.pendingCount('mode-policy'), 1)
  assert.equal(host.prompts.length, 0)

  unregister()
  assert.equal(manager.pendingCount(), 0)
  assert.equal(host.prompts.length, 0)
  manager.dispose()
})

test('a policy is re-evaluated before a retry and can requeue the session', async () => {
  const noResponse = { kind: 'error', error: { message: 'The model failed to generate a response.', code: 'PI_AI_ERROR' } }
  const host = fakeHost([
    { header: header('s-retry'), events: openTurn(NOW - 2 * MINUTE) },
  ], { turns: { 's-retry': [noResponse, { kind: 'completed' }] } })
  const manager = new RecoveryManager({ ctx: host.ctx, options: options({ maxAttempts: 3 }), now: () => NOW })
  let calls = 0
  let allow = false
  let reachedRetry
  const retryDeferred = new Promise((resolve) => { reachedRetry = resolve })
  manager.registerPolicy('retry-policy', () => {
    calls += 1
    if (calls === 1) return 'resume'
    reachedRetry()
    return allow ? 'resume' : 'defer'
  })

  const run = manager.runOnce(NOW)
  await retryDeferred
  assert.deepEqual(await run, [])
  assert.equal(host.prompts.length, 1)
  assert.equal(manager.pendingCount('retry-policy'), 1)

  allow = true
  await manager.processPending()
  assert.equal(host.prompts.length, 2)
  assert.equal(manager.pendingCount(), 0)
  manager.dispose()
})

const droppedReason = { kind: 'error', error: { message: 'terminated', code: 'UNKNOWN' } }
const droppedTurn = (time) => [
  { type: 'turn/start', time, data: { turn: 1 } },
  { type: 'turn/end', time, data: { turn: 1, reason: droppedReason } },
]

test('a live terminated turn is continued at once, then on linear steps', async () => {
  const host = fakeHost([
    { header: header('s-live-dropped'), events: droppedTurn(NOW - 2 * MINUTE) },
  ], { turns: { 's-live-dropped': [droppedReason, droppedReason, { kind: 'completed' }] } })
  const dispose = apply(host.ctx, { startupDelayMs: 60_000, retryBackoffMs: 1 })
  try {
    host.finish('s-live-dropped', droppedReason)
    await host.waitForInfo(/continued interrupted session s-live-dropped/)

    assert.equal(host.prompts.length, 3)
    const waits = [...host.logs.info, ...host.logs.warn].join('\n').match(/in \d+ms/g)
    assert.deepEqual(waits.sort(), ['in 0ms', 'in 1ms', 'in 2ms'])
  } finally {
    dispose()
  }
})

test('the immediate continue is sent even while the failed turn still reads as running', async () => {
  const host = fakeHost([
    { header: header('s-still-running'), events: droppedTurn(NOW - 2 * MINUTE) },
  ], { running: ['s-still-running'] })
  const dispose = apply(host.ctx, { startupDelayMs: 60_000 })
  try {
    host.finish('s-still-running', droppedReason)
    await host.waitForPrompts(1)
  } finally {
    dispose()
  }
})

test('a live terminated chain gives up at maxAttempts', async () => {
  const host = fakeHost([
    { header: header('s-dropped-give-up'), events: droppedTurn(NOW - 2 * MINUTE) },
  ], { turns: { 's-dropped-give-up': Array.from({ length: 5 }, () => droppedReason) } })
  const dispose = apply(host.ctx, { startupDelayMs: 60_000, retryBackoffMs: 0, maxAttempts: 2 })
  try {
    host.finish('s-dropped-give-up', droppedReason)
    await host.waitForWarn(/giving up/i)

    assert.equal(host.prompts.length, 2)
  } finally {
    dispose()
  }
})

test('dropped-turn retry defaults are 12 sends on 5s steps', () => {
  const defaults = normalizeConfig()
  assert.equal(defaults.retryBackoffMs, 5000)
  assert.equal(defaults.maxAttempts, 12)
})
