# dsh-continue

Finish the threads DSH was killed in the middle of.

When the harness process dies mid-turn — SIGKILL, crash, OOM, host reboot, or a
plain `systemctl restart dsh-web` — that session keeps an open turn and nobody
finishes it. This plugin scans stored sessions once per boot and sends one
ordinary prompt (default `continue`) to each session that was in flight, so the
model picks its work back up instead of the thread sitting dead until you open
it by hand.

Subagent sessions are covered too: a child killed mid-delegation is woken
through the host's subagent delivery, because the host owns those sessions and
refuses an ordinary prompt for them. And a continue whose model answers with
nothing is retried, so a thread that hit `The model failed to generate a
response.` gets three more tries before the plugin gives up.

## What counts as interrupted

Read from the durable session log, never from process state:

| Last turn | Meaning | Continued |
| --- | --- | --- |
| never closed | process was killed | yes |
| `aborted` + cause `disposed` | harness shut down mid-turn | yes |
| `error` `PI_AI_ERROR` / `EMPTY_RESPONSE` | the model produced nothing (`The model failed to generate a response.`) | yes |
| `aborted` + cause `user` | you pressed stop | no |
| `error` (any other code) / `completed` / `max-tokens` | finished business | no |

Only sessions whose newest event is younger than `maxAgeMinutes` (default 60)
are continued, at most `maxSessions` per boot; cwd-less records and sessions
whose agent is currently **running** are skipped. A session that is merely
loaded — the one your browser had open when the server restarted — is not
running: it is exactly the thread that needs continuing.

## Subagent children

A subagent session (`origin: subagent`, or `delegationDepth > 0`) is continued
through `subagents.prompt(...)` — the child-session delivery path the host
requires for them; `sessionController.prompt` answers `session/agent-busy` for
those ids. At most `maxSubagentSessions` (default 3) children are woken per
boot, after the top-level sessions. Two children are left alone on purpose:

- **a child whose parent was continued in the same boot** — the parent redoes
  its own delegation, and waking the child in parallel would duplicate the work;
- **a mirrored transcript with no model request of its own** — the Claude
  driver mirrors its in-process subagents into child sessions, and prompting one
  would start a fresh agent inside a transcript the driver owns.

Set `continueSubagents: false` to park every child session.

## No-response retries

A continued turn that ends with `PI_AI_ERROR` / `EMPTY_RESPONSE` (or the text
`The model failed to generate a response.`) produced nothing, so the thread is
still waiting: the plugin sends `continue` again, with exponential backoff and
jitter (`retryBackoffMs`, capped at 30s), up to `maxAttempts` (default 4 — one
try plus three retries) and then logs the give-up and moves on.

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
        maxAttempts: 4             # 1 try + 3 retries when no response arrives
        retryBackoffMs: 1000       # base of the exponential retry backoff
        settleTimeoutMinutes: 30   # how long to wait for the turn end verdict
        continueSubagents: true    # wake interrupted subagent children too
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

## Tests

```sh
node --test test/*.test.mjs
```

No dependencies, no build step: the plugin is plain ESM.

Continues are settled concurrently: a long-running continue no longer blocks later sessions in the boot scan.
