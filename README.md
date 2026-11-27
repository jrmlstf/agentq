# agentq

A memory-gated queue for the heavy commands of coding agents.

Run three or four Claude Code sessions in parallel on one machine and they will, sooner or later, all start a build,
a test run and a dev server at the same time. The machine swaps, the OOM killer picks a victim (often the editor),
and every session loses its work. agentq makes heavy commands take turns: each one waits until there is room for
its expected memory peak, then runs.

- **Admission by memory**, not by a fixed concurrency: a job starts when
  `available memory − remaining peaks of the running tasks − its own expected peak ≥ reserve`.
- **Learned peaks**: agentq samples the resident memory of each job's whole process tree every second and keeps the
  last peaks per command; a command it has never seen is assumed to peak at 4 GiB.
- **Fair**: strict FIFO, and one heavy task at a time per session, so one agent cannot starve the others.
- **Transparent to the agent**: a Claude Code `PreToolUse` hook wraps matching Bash commands. A command that must wait
  moves to the background (beyond the Bash tool's 10-minute limit), and the agent is notified when it finishes.
- **Fails open**: if the hook breaks, the command runs unqueued. A job that cannot start gives up with exit code 75
  and names the largest processes, so the agent can ask whoever holds the memory to release it.
- **Zero dependencies**, Node ≥ 20, Linux (WSL included) and macOS.

## Install

```bash
npm install -g agentq
agentq install            # adds the hook to ~/.claude/settings.json
```

Restart the running Claude Code sessions; new ones pick the hook up. `agentq uninstall` removes it.
`agentq install --settings .claude/settings.json` installs it for one project instead.

The hook command uses the real paths of `node` and of the script, so a version manager's per-shell links (fnm,
nvm) do not break it. Run `agentq install` again after moving or upgrading Node.

## What gets queued

The default patterns (in [`lib/defaults.json`](lib/defaults.json)) catch:

| Kind     | Commands                                                                                                                                                                                                          |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `task`   | `nx build/test/lint/e2e/typecheck/affected/run-many/run <project>:<target>` through npx, pnpm, yarn, bunx or a path; `npm test`, `npm run build/test/lint/e2e/ci…`, `pnpm`/`yarn`/`bun` `build/test/lint/e2e/ci…` |
| `server` | `nx serve`, `nx run <project>:serve…`, `nx run-many -t serve`                                                                                                                                                     |

A **task** holds its place until it exits. A **server** only waits for room to start, then leaves the queue (a dev
server never exits on its own).

Because the whole command line is wrapped, a heavy command may only be combined with `cd` and output filters
(`tail`, `grep`, `tee`, `head`…), plus `VAR=value` and `timeout N` prefixes. Anything else is denied with a request
to run it in a separate call, so nothing hides inside the wrapper. The hook returns no permission decision for the
commands it wraps: your permission rules still apply.

## Configuration

Optional, in `~/.config/agentq/config.json` (or `$XDG_CONFIG_HOME/agentq/config.json`, or the file named by
`AGENTQ_CONFIG`). Every key is optional; `patterns.task` and `patterns.server` each replace the default list.

```json
{
  "marginPercent": 10,
  "fallbackReservePercent": 10,
  "defaultPeakGiB": 4,
  "idleTimeoutMin": 2,
  "maxWaitMin": 60,
  "patterns": {
    "task": ["(?:pnpm\\s+)?nx\\s+(?:build|test|lint)(?=\\s|$)", "make\\s+test(?=\\s|$)"]
  }
}
```

| Key                      | Meaning                                                                                                 |
| ------------------------ | ------------------------------------------------------------------------------------------------------- |
| `marginPercent`          | Added to the reserve, in percent of the RAM.                                                            |
| `fallbackReservePercent` | The reserve when earlyoom is not running (always on macOS).                                             |
| `defaultPeakGiB`         | Expected peak of a command agentq has never measured.                                                   |
| `idleTimeoutMin`         | Give up after this long when no queued task runs: the memory is held by something else.                 |
| `maxWaitMin`             | Give up after this long in any case.                                                                    |
| `patterns`               | Regular expressions matched at the start of each command segment, after `VAR=value`/`timeout` prefixes. |

**The reserve.** On Linux, when [earlyoom](https://github.com/rfjakob/earlyoom) runs, the reserve is its SIGTERM
threshold plus the margin: agentq never starts a job that would make earlyoom kill something. Without earlyoom, and
on macOS, it is `fallbackReservePercent` plus the margin (20 % of the RAM by default). Swap never counts as headroom.

**Available memory.** Linux: `MemAvailable` from `/proc/meminfo`. macOS: the kernel's free share
(`kern.memorystatus_level`, the figure behind Activity Monitor's memory pressure), else free + inactive +
speculative pages from `vm_stat`.

State (queue, learned peaks, journal) lives in `~/.cache/agentq`, or `$AGENTQ_HOME`.

## Commands

```text
agentq run [--session <id>] [--kind task|server] [--key <key>] [--peak <bytes>] -- <command…>
agentq check [--session <id>] [--kind task|server] [-- <command…>]   exit 0 when a job would start at once
agentq status [--json]                                              memory, reserve, running and waiting jobs
agentq stats [--days <n>]                                           time spent waiting, and how much the margin caused
agentq install | uninstall [--settings <file>]
```

`agentq stats` reads the journal to tell how much of the waiting the margin alone caused, so you can tune
`marginPercent` on figures rather than by feel.

`agentq status --json` is a stable contract for other tools: fields are only ever added. Its shape is documented at
the top of [`lib/agentq.js`](lib/agentq.js) and pinned by a test.

## VS Code extension

[`extension/`](extension/) adds a status bar gauge: the free share of the RAM, green, amber when a new job would
wait, red under the reserve; the running and waiting jobs; and a tooltip with why each job waits and the five largest
processes with their owner (a Claude Code session by its name, VS Code, Playwright, else the worktree). English and
French.

Download the `.vsix` from the [releases](https://github.com/jrmlstf/agentq/releases), then
`code --install-extension agentq-<version>.vsix`. It finds agentq through `agentq install`; set `agentq.path`
otherwise.

## Development

```bash
npm test                                   # node --test, no dependencies
cd extension && npx @vscode/vsce package   # build the .vsix
```

## License

[MIT](LICENSE)
