'use strict';
// agentq: a memory-gated FIFO queue for the heavy commands of coding agents.
//
// A job starts when available memory − (the remaining peaks of the running tasks) − its expected peak ≥ the reserve.
// The reserve is earlyoom's SIGTERM threshold (read from its command line, Linux) or a fixed share of the RAM, plus a
// margin; swap never counts as headroom. The queue is strict FIFO, and a session runs at most one task at a time. A
// task holds its place until it exits; a server (a dev server) only waits for room to start. The expected peak of a
// command is the highest of its last measured peaks (the RSS of its whole process tree, sampled every second), or a
// default for a new command. A job that cannot start gives up with exit code 75 after `idleTimeoutMin` when no queued
// task runs (dev servers or other programs hold the memory: waiting rarely frees it), or after `maxWaitMin` in any
// case. It then names the largest processes, and marks those only the user can stop.
//
// The `status --json` report is a public contract (test "the --json report keeps the fields its consumers read"):
// tools read it, so its fields are only ever added:
//   version, platform,
//   memory {available, total}, reserve {bytes, earlyoomPercent, marginPercent, fallbackPercent},
//   running[] and waiting[]: {pid, session, kind, command, key, cwd, expectedPeak, enqueuedAt}
//     + running: {rss, startedAt}; + waiting: {position, reason: memory|session|queued|starting, missing},
//   largest[]: {pid, rss, cwd, command, parent, owner}. Bytes and epoch milliseconds.
//
// Environment: AGENTQ_HOME (state, default ~/.cache/agentq), AGENTQ_CONFIG (default ~/.config/agentq/config.json),
// AGENTQ_MEMINFO (a meminfo-format file read instead of the system's figures), AGENTQ_PROC (a procfs root searched
// for earlyoom instead of /proc), AGENTQ_POLL_MS (default 2000).
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const platformModule = require('./platform');
const { version } = require('../package.json');

const GiB = 1024 ** 3;
const DEFAULTS = require('./defaults.json');
const EX_TEMPFAIL = 75;
const { readText } = platformModule;

function configPath(env = process.env) {
    if (env.AGENTQ_CONFIG) return env.AGENTQ_CONFIG;
    const base = env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
    return path.join(base, 'agentq', 'config.json');
}

// The defaults, overridden by the user's config file; `patterns` merges per kind, so a config may replace the task
// patterns and keep the default server ones.
function settings(env = process.env) {
    let config = {};
    try {
        config = JSON.parse(fs.readFileSync(configPath(env), 'utf8'));
    } catch {}
    return {
        ...DEFAULTS,
        ...config,
        patterns: { ...DEFAULTS.patterns, ...(config.patterns || {}) },
        home: env.AGENTQ_HOME || path.join(os.homedir(), '.cache', 'agentq'),
        proc: env.AGENTQ_PROC || null,
        meminfo: env.AGENTQ_MEMINFO || null,
        pollMs: Number(env.AGENTQ_POLL_MS || 2000),
        platform: platformModule.current(),
    };
}

const gib = (bytes) => `${(bytes / GiB).toFixed(1)} GiB`;

function readMemory(cfg) {
    if (cfg.meminfo) return platformModule.parseMeminfo(readText(cfg.meminfo));
    return cfg.platform ? cfg.platform.memory() : { total: 0, available: 0 };
}

// earlyoom's SIGTERM threshold on available memory, in percent of MemTotal: `-m PERCENT[,KILL]` or
// `-M SIZE_KiB[,KILL]`, the higher when both are given; 10 with its defaults; null when earlyoom does not run (always
// on macOS, which has no earlyoom).
function earlyoomPercent(cfg, total) {
    const root = cfg.proc || (process.platform === 'linux' ? '/proc' : null);
    if (!root) return null;
    const proc = platformModule.procfs(root);
    for (const pid of proc.pids()) {
        const argv = proc.argv(pid);
        if (!argv.length || path.basename(argv[0]) !== 'earlyoom') continue;
        let percent = null;
        let sizePercent = null;
        for (let i = 1; i < argv.length; i++) {
            const flag = argv[i].slice(0, 2);
            if (flag !== '-m' && flag !== '-M') continue;
            const value = parseFloat(argv[i].length > 2 ? argv[i].slice(2) : argv[++i]);
            if (Number.isNaN(value)) continue;
            if (flag === '-m') percent = value;
            else if (total) sizePercent = ((value * 1024) / total) * 100;
        }
        if (percent === null && sizePercent === null) return 10;
        return Math.max(percent ?? 0, sizePercent ?? 0);
    }
    return null;
}

function reserveOf(cfg, total) {
    const earlyoom = earlyoomPercent(cfg, total);
    const percent = (earlyoom ?? cfg.fallbackReservePercent) + cfg.marginPercent;
    return { bytes: (percent / 100) * total, earlyoom, percent };
}

// A stable key for the peak history: no leading `cd`, no output redirection, no pipe to a filter.
function keyOf(command) {
    return command
        .replace(/^\s*cd\s+\S+\s*&&\s*/, '')
        .replace(/\s+\d*>&\d+|\s+(?:\d|&)?>>?\s*\S+/g, '')
        .split('|')[0]
        .replace(/\s+/g, ' ')
        .trim();
}

function readPeaks(cfg) {
    try {
        return JSON.parse(readText(path.join(cfg.home, 'peaks.json')) || '{}');
    } catch {
        return {};
    }
}

function expectedPeakOf(cfg, key) {
    const peaks = readPeaks(cfg)[key];
    return peaks && peaks.length ? Math.max(...peaks) : cfg.defaultPeakGiB * GiB;
}

function recordPeak(cfg, key, peak) {
    withLock(cfg, () => {
        const peaks = readPeaks(cfg);
        peaks[key] = [...(peaks[key] || []), peak].slice(-cfg.peaksKept);
        writeAtomic(path.join(cfg.home, 'peaks.json'), JSON.stringify(peaks, null, 1));
    });
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function writeAtomic(file, text) {
    fs.writeFileSync(`${file}.${process.pid}.tmp`, text);
    fs.renameSync(`${file}.${process.pid}.tmp`, file);
}

// Mutual exclusion between agentq processes: an atomic mkdir; a lock older than 10 s is left by a dead process.
function withLock(cfg, fn) {
    const lock = path.join(cfg.home, 'lock');
    fs.mkdirSync(path.join(cfg.home, 'queue'), { recursive: true });
    for (;;) {
        try {
            fs.mkdirSync(lock);
            break;
        } catch (error) {
            if (error.code !== 'EEXIST') throw error;
            try {
                if (Date.now() - fs.statSync(lock).mtimeMs > 10_000) fs.rmSync(lock, { recursive: true, force: true });
            } catch {}
            sleepSync(20);
        }
    }
    try {
        return fn();
    } finally {
        fs.rmSync(lock, { recursive: true, force: true });
    }
}

const ticketFile = (cfg, id) => path.join(cfg.home, 'queue', `${id}.json`);
const writeTicket = (cfg, ticket) => writeAtomic(ticketFile(cfg, ticket.id), JSON.stringify(ticket));
const removeTicket = (cfg, ticket) => fs.rmSync(ticketFile(cfg, ticket.id), { force: true });

// The tickets of live processes, in arrival order; the tickets of dead processes are removed. A ticket is alive when
// its pid still runs and still has the start time it had when queued (a reused pid does not count). Call under the lock.
function liveTickets(cfg) {
    const dir = path.join(cfg.home, 'queue');
    const all = [];
    for (const name of fs
        .readdirSync(dir)
        .filter((n) => n.endsWith('.json'))
        .sort()) {
        try {
            all.push({ name, ticket: JSON.parse(readText(path.join(dir, name))) });
        } catch {}
    }
    const starts = all.length && cfg.platform ? cfg.platform.startsOf(all.map(({ ticket }) => ticket.pid)) : new Map();
    const tickets = [];
    for (const { name, ticket } of all) {
        if (ticket.start && starts.get(String(ticket.pid)) === ticket.start) tickets.push(ticket);
        else fs.rmSync(path.join(dir, name), { force: true });
    }
    return tickets;
}

// Whether `ticket` may start now, given the live tickets (which include it) and the memory figures.
// A task whose session already runs a task waits for it without holding the head of the queue: the jobs behind it
// go first. Otherwise the order is strict: no job overtakes a head that waits for memory.
function evaluate(tickets, ticket, mem, reserve) {
    const running = tickets.filter((t) => t.state === 'running');
    const sessionBusy = (t) => t.kind === 'task' && Boolean(t.session) && running.some((r) => r.session === t.session);
    const reserved = running.reduce((sum, t) => sum + Math.max(0, t.expectedPeak - (t.rss || 0)), 0);
    const left = mem.available - reserved - ticket.expectedPeak;
    const figures = { available: mem.available, reserved, expected: ticket.expectedPeak, reserve, left, running: running.length };
    const eligible = tickets.filter((t) => t.state === 'waiting' && !sessionBusy(t));
    const index = eligible.findIndex((t) => t.id === ticket.id);
    const position = index < 0 ? eligible.length + 1 : index + 1;
    if (sessionBusy(ticket)) return { ok: false, reason: 'session', position, figures };
    if (position > 1) return { ok: false, reason: 'queued', position, figures };
    if (left < reserve) return { ok: false, reason: 'memory', position, missing: reserve - left, figures };
    return { ok: true, position, figures };
}

// Whether a new job would start at once (for the hook, which moves a job that must wait to the background).
function wouldStart(cfg, { kind = 'task', key, session = null }) {
    const mem = readMemory(cfg);
    const reserve = reserveOf(cfg, mem.total).bytes;
    const tickets = withLock(cfg, () => liveTickets(cfg));
    return evaluate(tickets, { id: '~', kind, session, expectedPeak: expectedPeakOf(cfg, key), state: 'waiting' }, mem, reserve);
}

function describe(verdict) {
    const f = verdict.figures;
    const why =
        verdict.reason === 'queued'
            ? `${verdict.position - 1} job(s) ahead`
            : verdict.reason === 'session'
              ? 'this session already runs a heavy task'
              : `${gib(verdict.missing)} of memory missing`;
    return `${why} (available ${gib(f.available)}, reserved by running tasks ${gib(f.reserved)}, expected peak ${gib(f.expected)}, reserve ${gib(f.reserve)})`;
}

// Processes no other session can stop: a Claude Code session itself, and the editor with its extensions (language
// servers, such as Angular's), which only the user can restart or close.
const CLAUDE_SESSION = [/\/extensions\/anthropic\.claude-code-/, /\/@anthropic-ai\/claude-code\//];
const EDITOR = [/\/\.vscode(?:-server)?(?:-insiders)?\/(?:extensions|bin)\//, /\/Visual Studio Code[^/]*\.app\//, /\/Cursor\.app\//];
const ownerOf = (argv) => {
    const program = argv.join(' ');
    if (CLAUDE_SESSION.some((re) => re.test(program))) return 'claude-session';
    if (EDITOR.some((re) => re.test(program))) return 'vscode';
    return null;
};
const OWNER_NOTES = {
    'claude-session': '  [Claude Code session: ask it, or the user to close it]',
    vscode: '  [VS Code extension: only the user can restart or close it]',
};
const ownerNote = (argv) => OWNER_NOTES[ownerOf(argv)] ?? '';

function largestProcessList(cfg, count) {
    if (!cfg.platform) return [];
    const processes = cfg.platform.processes();
    const byPid = new Map(processes.map((p) => [p.pid, p]));
    const top = processes
        .filter((p) => p.rss > 0)
        .sort((a, b) => b.rss - a.rss)
        .slice(0, count);
    const cwds = cfg.platform.cwds(top.map((p) => p.pid));
    return top.map((p) => ({
        pid: Number(p.pid),
        rss: p.rss,
        cwd: cwds.get(p.pid) ?? '?',
        command: p.argv.join(' ').slice(0, 300),
        // A worker's command (`nx/bin/run-executor.js`) rarely says what it runs; its parent's usually does.
        parent: (byPid.get(p.ppid)?.argv ?? []).join(' ').slice(0, 300),
        owner: ownerOf(p.argv),
    }));
}

const largestProcesses = (cfg, count) =>
    largestProcessList(cfg, count).map((p) => `  ${p.pid}  ${gib(p.rss)}  ${p.cwd}  ${p.command.slice(0, 100)}${OWNER_NOTES[p.owner] ?? ''}`);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The journal: one line per finished or abandoned job in runs.jsonl, so the margin can be tuned on figures.
// marginWaitMs is the memory wait a reserve without the margin would have spared, halfMarginWaitMs the part half the
// margin would have spared. The file keeps its newest half when it passes journalMaxBytes.
function appendRun(cfg, entry) {
    const file = path.join(cfg.home, 'runs.jsonl');
    try {
        fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
        if (fs.statSync(file).size > cfg.journalMaxBytes) {
            const lines = readText(file).trim().split('\n');
            writeAtomic(file, `${lines.slice(Math.floor(lines.length / 2)).join('\n')}\n`);
        }
    } catch {}
}

function readRuns(cfg, sinceMs = 0) {
    return readText(path.join(cfg.home, 'runs.jsonl'))
        .split('\n')
        .filter(Boolean)
        .map((line) => {
            try {
                return JSON.parse(line);
            } catch {
                return null;
            }
        })
        .filter((r) => r && r.endedAt >= sinceMs);
}

async function run(cfg, opts, args) {
    if (!args.length) throw new Error('agentq run: no command after --');
    if (!cfg.platform) throw new Error(`agentq: unsupported platform ${process.platform} (Linux and macOS only)`);
    const command = args.join(' ');
    const key = opts.key || keyOf(command);
    const self = String(process.pid);
    const ticket = withLock(cfg, () => {
        const seqFile = path.join(cfg.home, 'seq');
        const seq = Number(readText(seqFile) || 0) + 1;
        writeAtomic(seqFile, String(seq));
        const t = {
            id: `${String(seq).padStart(10, '0')}-${self}`,
            pid: self,
            start: cfg.platform.startsOf([self]).get(self),
            session: opts.session || null,
            kind: opts.kind || 'task',
            cwd: process.cwd(),
            command: command.slice(0, 300),
            key,
            expectedPeak: opts.peak ? Number(opts.peak) : expectedPeakOf(cfg, key),
            state: 'waiting',
            enqueuedAt: Date.now(),
        };
        writeTicket(cfg, t);
        return t;
    });
    process.on('exit', () => removeTicket(cfg, ticket));
    let child = null;
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
        process.on(signal, () => (child ? child.kill(signal) : process.exit(128 + os.constants.signals[signal])));
    }

    let idleSince = null;
    let lastReport = 0;
    const margin = (readMemory(cfg).total * cfg.marginPercent) / 100;
    const waits = { memoryWaitMs: 0, marginWaitMs: 0, halfMarginWaitMs: 0, maxMissing: 0 };
    let lastCheck = Date.now();
    const journal = (extra) =>
        appendRun(cfg, {
            id: ticket.id,
            session: ticket.session,
            kind: ticket.kind,
            key,
            expectedPeak: ticket.expectedPeak,
            enqueuedAt: ticket.enqueuedAt,
            startedAt: ticket.startedAt ?? null,
            endedAt: Date.now(),
            waitedMs: (ticket.startedAt ?? Date.now()) - ticket.enqueuedAt,
            ...waits,
            margin,
            ...extra,
        });
    for (;;) {
        const verdict = withLock(cfg, () => {
            const mem = readMemory(cfg);
            const v = evaluate(liveTickets(cfg), ticket, mem, reserveOf(cfg, mem.total).bytes);
            if (v.ok) {
                ticket.state = 'running';
                ticket.startedAt = Date.now();
                if (ticket.kind === 'task') writeTicket(cfg, ticket);
                else removeTicket(cfg, ticket);
            }
            return v;
        });
        if (verdict.ok) break;
        const now = Date.now();
        if (verdict.reason === 'memory') {
            const dt = now - lastCheck;
            waits.memoryWaitMs += dt;
            if (verdict.missing <= margin) waits.marginWaitMs += dt;
            if (verdict.missing <= margin / 2) waits.halfMarginWaitMs += dt;
            waits.maxMissing = Math.max(waits.maxMissing, verdict.missing);
        }
        lastCheck = now;
        idleSince = verdict.reason === 'memory' && verdict.figures.running === 0 ? (idleSince ?? now) : null;
        const idle = idleSince !== null && now - idleSince >= cfg.idleTimeoutMin * 60_000;
        if (idle || now - ticket.enqueuedAt >= cfg.maxWaitMin * 60_000) {
            const minutes = ((now - ticket.enqueuedAt) / 60_000).toFixed(1);
            process.stderr.write(
                `agentq: gave up after ${minutes} min: ${describe(verdict)}.\n` +
                    (idle ? 'No queued task runs, so the memory is held by other programs, such as dev servers.\n' : '') +
                    `Largest processes (pid, resident memory, directory, command):\n${largestProcesses(cfg, 5).join('\n')}\n` +
                    'Ask the session that owns them to stop what it no longer needs; for a VS Code extension, tell the user. Then run the command again.\n',
            );
            journal({ gaveUp: true, exitCode: EX_TEMPFAIL, peak: 0 });
            process.exit(EX_TEMPFAIL);
        }
        if (now - lastReport >= cfg.reportEverySec * 1000) {
            const first = lastReport === 0 && idleSince !== null;
            process.stderr.write(
                `agentq: waiting, ${describe(verdict)}\n` +
                    (first
                        ? `No queued task runs; giving up in ${cfg.idleTimeoutMin} min unless memory frees. Largest processes:\n${largestProcesses(cfg, 5).join('\n')}\n`
                        : ''),
            );
            lastReport = now;
        }
        await sleep(cfg.pollMs);
    }

    child = args.length === 1 ? spawn('bash', ['-c', args[0]], { stdio: 'inherit' }) : spawn(args[0], args.slice(1), { stdio: 'inherit' });
    let peak = 0;
    const sample = () => {
        const rss = cfg.platform.treeRss(child.pid);
        peak = Math.max(peak, rss);
        if (ticket.kind === 'task') {
            ticket.rss = rss;
            try {
                writeTicket(cfg, ticket);
            } catch {}
        }
    };
    const timer = setInterval(sample, 1000);
    const code = await new Promise((resolve) => {
        child.on('error', (error) => {
            process.stderr.write(`agentq: ${error.message}\n`);
            resolve(127);
        });
        child.on('exit', (exitCode, signal) => resolve(exitCode ?? 128 + (os.constants.signals[signal] || 0)));
    });
    clearInterval(timer);
    if (peak > 0) recordPeak(cfg, key, peak);
    journal({ gaveUp: false, exitCode: code, peak });
    process.exit(code);
}

// The queue and the memory figures, with why each waiting job waits and the largest processes (`top` of them).
function report(cfg, top = 5) {
    const mem = readMemory(cfg);
    const reserve = reserveOf(cfg, mem.total);
    const tickets = withLock(cfg, () => liveTickets(cfg));
    const job = (t) => ({
        pid: Number(t.pid),
        session: t.session,
        kind: t.kind,
        command: t.command,
        key: t.key,
        cwd: t.cwd,
        expectedPeak: t.expectedPeak,
        enqueuedAt: t.enqueuedAt,
    });
    return {
        version,
        platform: process.platform,
        memory: { available: mem.available, total: mem.total },
        reserve: {
            bytes: reserve.bytes,
            earlyoomPercent: reserve.earlyoom,
            marginPercent: cfg.marginPercent,
            fallbackPercent: cfg.fallbackReservePercent,
        },
        running: tickets.filter((t) => t.state === 'running').map((t) => ({ ...job(t), rss: t.rss || 0, startedAt: t.startedAt })),
        waiting: tickets
            .filter((t) => t.state === 'waiting')
            .map((t) => {
                const v = evaluate(tickets, t, mem, reserve.bytes);
                return { ...job(t), position: v.position, reason: v.ok ? 'starting' : v.reason, missing: v.missing ?? 0 };
            }),
        largest: top > 0 ? largestProcessList(cfg, top) : [],
    };
}

function status(cfg, json = false) {
    if (json) return process.stdout.write(`${JSON.stringify(report(cfg))}\n`);
    const r = report(cfg, 0);
    const source =
        r.reserve.earlyoomPercent === null ? `no earlyoom, fallback ${cfg.fallbackReservePercent}%` : `earlyoom ${r.reserve.earlyoomPercent}%`;
    const lines = [
        `memory: ${gib(r.memory.available)} available of ${gib(r.memory.total)}; reserve ${gib(r.reserve.bytes)} (${source} + margin ${cfg.marginPercent}%)`,
    ];
    const { running, waiting } = r;
    lines.push(`running (${running.length}):`);
    for (const t of running)
        lines.push(`  ${t.pid}  ${gib(t.rss || 0)} of ${gib(t.expectedPeak)} expected  session ${t.session || '-'}  ${t.command}  (${t.cwd})`);
    lines.push(`waiting (${waiting.length}):`);
    waiting.forEach((t, i) =>
        lines.push(`  #${i + 1}  ${t.pid}  ${t.kind}  ${gib(t.expectedPeak)} expected  session ${t.session || '-'}  ${t.command}  (${t.cwd})`),
    );
    process.stdout.write(`${lines.join('\n')}\n`);
}

function stats(cfg, days) {
    const runs = readRuns(cfg, Date.now() - days * 86_400_000);
    const sum = (field, list = runs) => list.reduce((total, r) => total + (r[field] || 0), 0);
    const min = (ms) => `${(ms / 60_000).toFixed(1)} min`;
    const waited = runs.filter((r) => r.memoryWaitMs > 0);
    const lines = [
        `last ${days} day(s): ${runs.length} job(s), ${runs.filter((r) => r.gaveUp).length} gave up`,
        `waited for memory: ${waited.length} job(s), ${min(sum('memoryWaitMs'))} in all`,
        `  of which the margin alone (${gib(runs[0]?.margin ?? 0)}): ${min(sum('marginWaitMs'))}; half the margin: ${min(sum('halfMarginWaitMs'))}`,
        `  gave up although the margin alone was missing: ${runs.filter((r) => r.gaveUp && r.maxMissing > 0 && r.maxMissing <= r.margin).length}`,
    ];
    process.stdout.write(`${lines.join('\n')}\n`);
}

module.exports = {
    GiB,
    EX_TEMPFAIL,
    version,
    settings,
    configPath,
    readMemory,
    earlyoomPercent,
    reserveOf,
    keyOf,
    evaluate,
    wouldStart,
    describe,
    expectedPeakOf,
    ownerOf,
    ownerNote,
    report,
    readRuns,
    run,
    status,
    stats,
};
