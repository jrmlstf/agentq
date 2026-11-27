#!/usr/bin/env node
'use strict';
const fs = require('fs');
const agentq = require('../lib/agentq');

const USAGE = `agentq ${agentq.version}: a memory-gated queue for the heavy commands of coding agents

Usage:
  agentq run [--session <id>] [--kind task|server] [--key <key>] [--peak <bytes>] -- <command…>
                      wait for memory, then run the command; exit code 75 when it gave up
  agentq check [--session <id>] [--kind task|server] [--key <key>] [-- <command…>]
                      exit 0 when a job would start at once
  agentq status [--json]
                      memory, reserve, running and waiting jobs (--json: the report other tools read)
  agentq stats [--days <n>]
                      how long jobs waited for memory, and how much of it the margin alone caused
  agentq install [--settings <file>]
                      add the Claude Code hook (default ~/.claude/settings.json)
  agentq uninstall [--settings <file>]
                      remove it
  agentq hook         the hook itself: a PreToolUse event on stdin, the answer on stdout
  agentq --version

Config: ${agentq.configPath()} (see the README). State: $AGENTQ_HOME, default ~/.cache/agentq.
`;

function parseOptions(argv) {
    const opts = {};
    let i = 0;
    for (; i < argv.length && argv[i] !== '--'; i++) {
        const m = argv[i].match(/^--(session|kind|key|peak)(?:=(.*))?$/);
        if (!m) throw new Error(`agentq: unknown option ${argv[i]}`);
        opts[m[1]] = m[2] ?? argv[++i];
    }
    if (opts.kind && !['task', 'server'].includes(opts.kind)) throw new Error(`agentq: --kind is task or server, not ${opts.kind}`);
    return { opts, rest: argv.slice(i + 1) };
}

const optionValue = (argv, name) => {
    const at = argv.findIndex((a) => a === name || a.startsWith(`${name}=`));
    if (at < 0) return undefined;
    return argv[at].includes('=') ? argv[at].slice(name.length + 1) : argv[at + 1];
};

async function main() {
    const [sub, ...argv] = process.argv.slice(2);
    if (sub === 'hook') return require('../lib/hook').main(fs.readFileSync(0, 'utf8'));
    if (sub === '--version' || sub === '-v') return process.stdout.write(`${agentq.version}\n`);
    if (!sub || sub === 'help' || sub === '--help' || sub === '-h') return process.stdout.write(USAGE);
    const cfg = agentq.settings();
    if (sub === 'install' || sub === 'uninstall') {
        const { install, uninstall } = require('../lib/install');
        const settingsFile = optionValue(argv, '--settings');
        const options = { home: cfg.home, ...(settingsFile ? { settingsFile } : {}) };
        if (sub === 'uninstall') {
            const done = uninstall(options);
            return process.stdout.write(`agentq: hook removed from ${done.settingsFile}\n`);
        }
        if (!cfg.platform)
            process.stderr.write(
                `agentq: warning, ${process.platform} is not supported (Linux and macOS): the hook will let every command through\n`,
            );
        const done = install(options);
        return process.stdout.write(
            `agentq: hook added to ${done.settingsFile}\n  ${done.command}\nNew Claude Code sessions pick it up; restart the running ones.\n`,
        );
    }
    if (sub === 'status') return agentq.status(cfg, argv.includes('--json'));
    if (sub === 'stats') return agentq.stats(cfg, Number(optionValue(argv, '--days')) || 7);
    const { opts, rest } = parseOptions(argv);
    if (sub === 'run') return agentq.run(cfg, opts, rest);
    if (sub === 'check') {
        const verdict = agentq.wouldStart(cfg, { kind: opts.kind, key: opts.key || agentq.keyOf(rest.join(' ')), session: opts.session });
        process.stdout.write(verdict.ok ? 'agentq: would start now\n' : `agentq: would wait, ${agentq.describe(verdict)}\n`);
        process.exit(verdict.ok ? 0 : 1);
    }
    process.stderr.write(USAGE);
    process.exit(2);
}

main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exit(2);
});
