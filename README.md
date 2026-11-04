# dsh-continue

Finish the threads DSH was killed in the middle of.

When the harness process dies mid-turn — SIGKILL, crash, OOM, host reboot, or a
plain `systemctl restart dsh-web` — that session keeps an open turn and nobody
finishes it. This plugin scans stored sessions once per boot and sends one
ordinary prompt (default `continue`) to each session that was in flight, so the
model picks its work back up instead of the thread sitting dead until you open
it by hand.

## What counts as interrupted

Read from the durable session log, never from process state:

| Last turn | Meaning | Continued |
| --- | --- | --- |
| never closed | process was killed | yes |
| `aborted` + cause `disposed` | harness shut down mid-turn | yes |
| `aborted` + cause `user` | you pressed stop | no |
| `completed` / `error` / `max-tokens` | finished business | no |

Only sessions whose newest event is younger than `maxAgeMinutes` (default 60)
are continued, newest first, at most `maxSessions` per boot. Subagent children
(`origin: subagent`, `delegationDepth > 0`), cwd-less records, and sessions
that are already live are skipped.

Each session is attempted **once** per boot. A provider error is logged and
never retried — a boot loop must not hammer a broken route.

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
        message: continue       # prompt sent to each interrupted session
        maxAgeMinutes: 60       # ignore threads older than this
        maxSessions: 5          # cap one boot, newest first
        staggerMs: 1500         # pause between two continues
        startupDelayMs: 5000    # wait for the server to settle after boot
        enabled: true
```

Set `enabled: false` (or remove the row) to park every thread instead.

## Notes

- The prompt is a normal user message attributed to the local host, so it
  appears in the session exactly like a typed one.
- Resuming a session in another workspace is fine: the agent is composed from
  the persisted session header (`cwd`, agent preset).
- A thread killed during a tool call gets synthetic recovery results from the
  harness first; the `continue` turn then decides what to redo.

## Tests

```sh
node --test test/*.test.mjs
```

No dependencies, no build step: the plugin is plain ESM.
