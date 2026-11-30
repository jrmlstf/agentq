# agentq for VS Code

A status bar gauge for [agentq](https://github.com/jrmlstf/agentq), the memory-gated queue for the heavy commands
of coding agents.

- **Text**: `RAM n%`, the used share of the RAM like any system monitor, green with room for a new job, amber when a never-measured job or a waiting one would not
  start, red under the reserve; then `▶ n` running and `⌚ n` waiting, shown only when agentq has jobs. A click
  refreshes them.
- **Tooltip**: the memory and the reserve; the running and waiting jobs with their Claude Code session names and why
  each waits; the five largest processes with their owner. Its figures move by half GiB, so an open tooltip changes
  only when something does.
- **Feed**: `agentq status --json` every 5 s and on each change in agentq's `queue/` folder. Read-only. Hidden when
  agentq is not found.

Settings: `agentq.path` (empty: the script `agentq install` recorded), `agentq.stateFolder`,
`agentq.worktreeFolders` (a process in `<repo>/<folder>/<name>/` shows as `<name>`).

English and French.
