# dsh-continue

Finish the threads DSH was killed in the middle of.

When the harness process dies mid-turn — SIGKILL, crash, OOM, host reboot, or a
plain `systemctl restart dsh-web` — that session keeps an open turn and nobody
finishes it. This plugin scans stored sessions once per boot and sends one
ordinary prompt (default `continue`) to each session that was in flight, so the
model picks its work back up instead of the thread sitting dead until you open
it by hand.

Only main sessions are continued. Subagent sessions are left alone, both after a
restart and when a live turn hits a rate limit, because every failed retry of a
child wakes its parent with a failure notice. Set `continueSubagents: true` to
cover them too: a child killed mid-delegation is then restarted through the host's subagent delivery, because the host owns those sessions and
refuses an ordinary prompt for them. And a continue whose model answers with
nothing or times out is retried, so a thread that hit `The model failed to
generate a response.` or `Request timed out.: AggregateError (ETIMEDOUT)` gets
up to 12 tries, immediately and then 5s, 10s, 15s, ... apart. A live turn that hits a provider
rate limit (`429: {"type":"rate_limit_error","message":"Rate limit exceeded.
Please try again later."}`) is continued automatically after 5 seconds, then
10, then 15, and so on. Sessions with a goal still in progress are covered too
— see [In-progress goals](#in-progress-goals).

## What counts as interrupted

Read from the durable session log, never from process state:

| Last turn | Meaning | Continued |
| --- | --- | --- |
| never closed | process was killed | yes |
| `aborted` + cause `disposed` / `interrupted` | harness shut down or interrupted mid-turn | yes |
| `error` `PI_AI_ERROR` / `EMPTY_RESPONSE` / transient timeout or transport (`ETIMEDOUT`, `TIMEOUT`, `ECONNRESET`, `EAI_AGAIN`, `UND_ERR_*_TIMEOUT`, `TRANSPORT`, `fetch failed`, `socket hang up`, `terminated` with `UNKNOWN`) | the model produced nothing, timed out (`Request timed out.: AggregateError (ETIMEDOUT)`), or dropped before finishing | yes |
| `error` `RATE_LIMIT` / status 429 / message contains `rate_limit_error` | the provider rate-limited the request | yes |
| `aborted` + cause `user` | you pressed stop | no |
| `error` (any other code) / `completed` / `max-tokens` | finished business | no |
| last turn closed, goal phase `active` | goal in progress, disarmed by the restart | yes (re-arm) |
| goal phase `paused` / `blocked` / `complete`, or cleared | you stopped it, it needs you, or it is done | no |

Interrupted turns are continued only when their newest event is younger than
`maxAgeMinutes` (default 60); in-progress goals are continued regardless of
age — an active goal is durable intent to keep working. At most `maxSessions`
top-level sessions are continued per boot; cwd-less records and sessions
whose agent is currently **running** are skipped. A session that is merely
loaded — the one your browser had open when the server restarted — is not
running: it is exactly the thread that needs continuing.

## In-progress goals

Goal activation is process-local: after a restart every goal starts
`disarmed`, so a session whose last goal round completed normally before the
restart has no open turn to continue — and the round driver never queues
another round, because driving requires an armed goal. The scan folds the
durable `goal/change` state and, for a goal still in phase `active`, re-arms
it through the goals service (`resume`):

- **already loaded and idle** — the re-arm alone is enough; the round driver
  queues the next round itself, with no `continue` prompt competing.
- **not loaded, or killed mid-turn** — the usual prompt loads the session,
  and the goal is re-armed right after it, so rounds continue once the
  recovery turn ends.

Paused, blocked, and complete goals are never touched. Without a `goals`
service in the profile the scan degrades to the prompt alone. A resume that
fails (for example the goal exhausted its round budget) is logged once and
never retried that boot. Set `continueGoals: false` to park in-progress
goals after a restart while still continuing interrupted turns.

**Added in 0.3.0** — in-progress goal continuation (above).

## Recovery service for companion plugins

`apply()` provides the Cordis service `continueRecovery` so companion plugins
such as `dsh-peak-hours` can reuse this scan instead of carrying a copied
scanner. The service is provided even when this plugin's own scan is disabled,
but no recovery happens while `enabled: false`.

- `registerPolicy(id, decide)` registers a callback that receives each
  candidate (`id`, `header`, `events`, `turn`, `fresh`, `goal`, `subagent`,
  `mode`, and the last `route`). It returns `'resume'`, `'defer'`, `'drop'`, or
  `undefined` to leave the candidate to the default scan. Policies combine
  conservatively: drop wins over defer, which wins over resume. A `resume` or
  `defer` also claims a candidate outside `maxAgeMinutes`; deferred sessions do
  not consume `maxSessions`/`maxSubagentSessions` and wait until a policy asks
  for them again.
- `processPending()` re-reads deferred sessions and resumes those no policy
  defers anymore. `pendingCount(policyId?)` reports how many sessions are held,
  overall or for one policy.
- Policies are evaluated again on every queued-session wake and before each
  retry, so a retry can be deferred back to the queue or dropped.
  Unregistering a policy drops sessions held only by that policy.

## Subagent children

Off by default. This section describes `continueSubagents: true`.

A subagent session (`origin: subagent`, or `delegationDepth > 0`) killed
mid-turn is restarted through `subagents.prompt(...)` — the child-session
delivery path the host requires for them; `sessionController.prompt` answers
`session/agent-busy` for those ids. At most `maxSubagentSessions` (default 3)
children are woken per boot, after the top-level sessions.

Delegation is background-async — the `subagent` tool returns as soon as the
child starts — so a parent continued in the same boot does **not** redo its
child's run: that continue turn has no dangling delegation to resume. The scan
therefore restarts the interrupted child itself, even when its parent was
continued, and re-reads the child's log first so a child a racing parent turn
already resumed is left alone. Cold restore also runs under the child's live
tree root, so when neither the parent loop nor an open browser has loaded the
root, the scan loads it idle (`sessionController.resolveAgent`) — unprompted —
once per root; the child's settlement notice wakes the root when it finishes.

Two kinds of child are still left alone:

- **one-shot children** — a durable `subagent/descriptor` with mode `one-shot`
  (out-of-process backends, mirrored transcripts) refuses cold resume by host
  design, so the child belongs to its parent's next delegation, not to a
  prompt that would only fail;
- **a mirrored transcript with no descriptor and no model request of its
  own** — the Claude driver mirrors its in-process subagents into child
  sessions, and prompting one would start a fresh agent inside a transcript
  the driver owns. (A continuable child killed before its first request
  header carries a descriptor, so this guard does not park it.)

With the default `continueSubagents: false` every child session stays parked and
its parent decides whether to message it again.

**Fixed in 0.3.1** — interrupted subagents were not restarted: the scan
skipped every child whose parent it had continued (relying on a delegation
redo that background-async delegation never performs), and it prompted
children whose tree root was never loaded, which the host's cold restore
refuses. Children are now restarted regardless of their parent, under a root
the scan loads when needed.

## Dropped-turn auto-continue

A turn that ends with `PI_AI_ERROR` / `EMPTY_RESPONSE` / `TIMEOUT` / a
transport drop (including `terminated` with code `UNKNOWN`, which the UI shows
as "This turn failed") left the thread waiting. The plugin sends `continue`
immediately, then after 5, 10, 15, ... seconds (linear steps of
`retryBackoffMs`), up to `maxAttempts` sends (default 12), then logs the
give-up. This applies live, while DSH is running, and to the boot scan.

**Added in 0.6.0** — live dropped-turn auto-continue.

## Rate-limit auto-continue

A turn that ends over `429: {"type":"rate_limit_error","message":"Rate limit
exceeded. Please try again later."}` (code `RATE_LIMIT`, status 429) is a
waiting thread, not finished business. The plugin watches `session/event`
live and continues such a session automatically: the first retry 5 seconds
after the hit, then 10, then 15, then 20, ... seconds — linear steps of
`rateLimitBackoffMs` (default `5000`) — until a turn succeeds or
`rateLimitMaxAttempts` retries (default 12) have failed, when it logs the
give-up. The boot scan covers a rate-limited session from before a restart
too, and a rate-limit hit during a boot-continue retry uses the same linear
schedule. Before each retry it re-reads the durable log: a session whose turn
already moved on (you typed, pressed stop, or it completed) is not prompted
again. Manual turns and the plugin's own `turn/start` do not queue a second
continue.

**Added in 0.4.0** — live rate-limit auto-continue (above).

Every other failure — auth, context overflow, a provider error after DSH's own
retries — stops immediately: a boot loop must not hammer a broken route. The
verdict comes from the session's own `turn/end` event, observed for
`settleTimeoutMinutes` (default 30); a turn that never reports how it ended is
left alone rather than prompted blind, and the next boot scans it again.

**Fixed in 0.1.3** — a restart while you were watching a session never
continued it. Reconnecting the browser loads that session (and an idle agent)
within seconds of boot, and the scan treated any loaded session as busy and
skipped it. It now skips only a session whose agent reports `status ===
'running'`; the loaded-but-idle thread is continued like any other crash.

**Fixed in 0.1.2** — two bugs that each made the scan do nothing on a real
host, both invisible to the fake-host tests:

- The scan reads `ctx.sessions`/`ctx.agents` to skip live sessions, but neither
  was in the plugin's Cordis `inject` list. On a real host that throws
  `cannot get property "sessions" without inject` on the first candidate,
  aborting the whole scan before any prompt. Both services are injected now.
- The scan classified turns from `sessionQuery.readSession()`, which returns
  the **replay view**: DSH repairs a crash-open turn with a synthetic
  `turn/end: interrupted` before anyone reads it. A killed session therefore
  looked finished, and only `aborted`+`disposed` shutdowns could ever be
  continued. The scan now reads the durable log through
  `sessionPersistence.open(id, 'read')`, where the open turn still exists.

## Install

```sh
dsh plugin --profile web add "github:anthony1x6000/dsh-continue#main"
```

The profile picks the bundle up from the package's `dsh.bundle.patch`. Restart
the server once to mount it:

```sh
systemctl --user restart dsh-web
```

## Config

Every field is optional; the patch below is the default installed by
`cordis.patch.yml`.

```yaml
- insert:
    - id: continue-inflight
      name: 'dsh-continue'
      config:
        message: continue          # prompt sent to each interrupted session
        maxAgeMinutes: 60          # ignore threads older than this
        maxSessions: 5             # cap top-level sessions per boot
        staggerMs: 1500            # pause between two continues
        startupDelayMs: 5000       # wait for the server to settle after boot
        maxAttempts: 12            # sends before giving up on a dropped turn
        retryBackoffMs: 5000       # dropped-turn retry steps: now, 5s, 10s, ...
        rateLimitBackoffMs: 5000   # linear rate-limit retry steps: 5s, 10s, 15s, ...
        rateLimitMaxAttempts: 12   # rate-limit retries before giving up
        settleTimeoutMinutes: 30   # how long to wait for the turn end verdict
        continueSubagents: false   # true: wake interrupted subagent children too
        continueGoals: true        # re-arm goals whose phase is still 'active'
        maxSubagentSessions: 3     # cap subagent children per boot
        enabled: true
```

Set `enabled: false` (or remove the row) to park every thread instead.

## Notes

- The prompt is a normal user message attributed to the local host, so it
  appears in the session exactly like a typed one.
- Resuming a session in another workspace is fine: the agent is composed from
  the persisted session header (`cwd`, agent preset). A subagent child is
  reconstructed by the host's continuation path, which also enforces the
  configured `maxActiveSubagents` capacity.
- A thread killed during a tool call gets synthetic recovery results from the
  harness first; the `continue` turn then decides what to redo.

**Added in 0.5.0** — reusable `continueRecovery` policy service (`registerPolicy`,
`processPending`, `pendingCount`) for companion recovery plugins.

## Tests

```sh
node --test test/*.test.mjs
```

No dependencies, no build step: the plugin is plain ESM.

Continues are settled concurrently: a long-running continue no longer blocks later sessions in the boot scan.
