# Changelog

## 0.1.1

- VS Code gauge: shows the used share of the RAM (`RAM 58%`), like every system monitor, instead of the free share
  with a `free` suffix. Colours and tooltip unchanged.

## 0.1.0

First public release.

- Memory-gated FIFO queue, one heavy task per session, learned peaks per command, journal and `agentq stats`.
- Claude Code `PreToolUse` hook, with `agentq install` / `agentq uninstall`.
- Linux (earlyoom-aware reserve) and macOS (`kern.memorystatus_level`, `ps`, `lsof`).
- VS Code status bar extension, English and French.
