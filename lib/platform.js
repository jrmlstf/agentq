'use strict';
// Where agentq reads the memory and the processes: procfs on Linux (WSL included), ps, sysctl and lsof on macOS.
// Every function returns an empty value rather than throwing, so a missing tool degrades a report instead of
// blocking a command.
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const readText = (file) => {
    try {
        return fs.readFileSync(file, 'utf8');
    } catch {
        return '';
    }
};

const exec = (command, args) => {
    try {
        return execFileSync(command, args, {
            encoding: 'utf8',
            env: { ...process.env, LC_ALL: 'C' },
            stdio: ['ignore', 'pipe', 'ignore'],
            timeout: 5000,
            maxBuffer: 16 * 1024 * 1024,
        });
    } catch {
        return '';
    }
};

// `/proc/meminfo`: MemTotal and MemAvailable, in bytes.
function parseMeminfo(text) {
    const bytes = {};
    for (const line of text.split('\n')) {
        const m = line.match(/^(\w+):\s+(\d+)\s*kB/);
        if (m) bytes[m[1]] = Number(m[2]) * 1024;
    }
    return { total: bytes.MemTotal || 0, available: bytes.MemAvailable || 0 };
}

// The resident memory of a process and all its descendants, given each process's parent and a way to read its RSS.
// Shared pages count once per process, which errs on the safe side for an admission estimate.
function subtreeRss(root, parents, rssOf) {
    const children = new Map();
    for (const [pid, ppid] of parents) children.set(ppid, [...(children.get(ppid) || []), pid]);
    let total = 0;
    const stack = [String(root)];
    const seen = new Set();
    while (stack.length) {
        const pid = stack.pop();
        if (seen.has(pid)) continue;
        seen.add(pid);
        total += rssOf(pid);
        stack.push(...(children.get(pid) || []));
    }
    return total;
}

// procfs, rooted at `root` (tests pass a fake one for earlyoom's command line).
function procfs(root = '/proc') {
    const pids = () => {
        try {
            return fs.readdirSync(root).filter((p) => /^\d+$/.test(p));
        } catch {
            return [];
        }
    };
    const argv = (pid) =>
        readText(path.join(root, String(pid), 'cmdline'))
            .split('\0')
            .filter(Boolean);
    // `pid (comm) state ppid … starttime`: the fields after the last parenthesis, starttime being field 22.
    const stat = (pid) => {
        const text = readText(path.join(root, String(pid), 'stat'));
        if (!text) return null;
        const fields = text.slice(text.lastIndexOf(')') + 2).split(' ');
        return { ppid: fields[1], start: fields[19] };
    };
    const rss = (pid) => Number((readText(path.join(root, String(pid), 'status')).match(/^VmRSS:\s+(\d+)/m) || [])[1] || 0) * 1024;
    return {
        name: 'procfs',
        pids,
        argv,
        startsOf: (list) => new Map(list.map((pid) => [String(pid), stat(pid)?.start]).filter(([, start]) => start)),
        memory: () => parseMeminfo(readText(path.join(root, 'meminfo'))),
        processes: () =>
            pids()
                .map((pid) => {
                    const s = stat(pid);
                    return s && { pid, ppid: s.ppid, start: s.start, rss: rss(pid), argv: argv(pid) };
                })
                .filter(Boolean),
        treeRss: (root) =>
            subtreeRss(
                root,
                pids()
                    .map((pid) => [pid, stat(pid)?.ppid])
                    .filter(([, ppid]) => ppid),
                rss,
            ),
        cwds: (list) => {
            const result = new Map();
            for (const pid of list) {
                try {
                    result.set(String(pid), fs.readlinkSync(path.join(root, String(pid), 'cwd')));
                } catch {}
            }
            return result;
        },
    };
}

// `ps -axo pid=,ppid=,rss=,lstart=,command=` under LC_ALL=C: rss in KiB, lstart as five words
// (`Thu Nov 27 09:50:12 2026`), then the command line as one string (macOS gives no argv boundaries).
function parsePs(text) {
    const processes = [];
    for (const line of text.split('\n')) {
        const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+\d+:\d+:\d+\s+\d+)\s+(.*)$/);
        if (m) processes.push({ pid: m[1], ppid: m[2], rss: Number(m[3]) * 1024, start: m[4].replace(/\s+/g, ' '), argv: [m[5]] });
    }
    return processes;
}

// `sysctl -n hw.memsize kern.memorystatus_level`: the RAM in bytes, then the share of it the kernel counts as free
// (the figure behind Activity Monitor's memory pressure: free, purgeable and reclaimable pages).
function parseSysctl(text) {
    const [total, level] = text.trim().split('\n').map(Number);
    if (!total) return { total: 0, available: 0 };
    return { total, available: Number.isFinite(level) ? Math.round((total * level) / 100) : 0 };
}

// `vm_stat`, when kern.memorystatus_level is missing: free, inactive and speculative pages.
function parseVmStat(text) {
    const pageSize = Number((text.match(/page size of (\d+) bytes/) || [])[1] || 4096);
    const pages = (name) => Number((text.match(new RegExp(`^Pages ${name}:\\s+(\\d+)`, 'm')) || [])[1] || 0);
    return (pages('free') + pages('inactive') + pages('speculative')) * pageSize;
}

// `lsof -a -d cwd -p <pids> -Fpn`: `p<pid>` then `n<path>` lines.
function parseLsof(text) {
    const result = new Map();
    let pid = null;
    for (const line of text.split('\n')) {
        if (line.startsWith('p')) pid = line.slice(1);
        else if (line.startsWith('n') && pid) result.set(pid, line.slice(1));
    }
    return result;
}

function darwin() {
    // One ps run serves every lookup made within the same half second (a lock holder checks several tickets).
    let cache = { at: 0, list: [], byPid: new Map() };
    const snapshot = () => {
        if (Date.now() - cache.at > 500) {
            const list = parsePs(exec('ps', ['-axo', 'pid=,ppid=,rss=,lstart=,command=']));
            cache = { at: Date.now(), list, byPid: new Map(list.map((p) => [p.pid, p])) };
        }
        return cache;
    };
    return {
        name: 'darwin',
        pids: () => snapshot().list.map((p) => p.pid),
        argv: (pid) => snapshot().byPid.get(String(pid))?.argv ?? [],
        // A fresh look: a ticket's own process must find itself, and a dead one must be seen as dead.
        startsOf: (list) => {
            cache.at = 0;
            const { byPid } = snapshot();
            return new Map(list.map((pid) => [String(pid), byPid.get(String(pid))?.start]).filter(([, start]) => start));
        },
        memory: () => {
            const mem = parseSysctl(exec('sysctl', ['-n', 'hw.memsize', 'kern.memorystatus_level']));
            if (mem.total && !mem.available) mem.available = parseVmStat(exec('vm_stat', []));
            return mem;
        },
        processes: () => {
            cache.at = 0;
            return snapshot().list;
        },
        treeRss: (root) => {
            cache.at = 0;
            const { list, byPid } = snapshot();
            return subtreeRss(
                root,
                list.map((p) => [p.pid, p.ppid]),
                (pid) => byPid.get(pid)?.rss || 0,
            );
        },
        cwds: (list) => (list.length ? parseLsof(exec('lsof', ['-a', '-d', 'cwd', '-p', list.join(','), '-Fpn'])) : new Map()),
    };
}

function current() {
    if (process.platform === 'linux') return procfs('/proc');
    if (process.platform === 'darwin') return darwin();
    return null;
}

module.exports = { current, procfs, subtreeRss, parseMeminfo, parsePs, parseSysctl, parseVmStat, parseLsof, readText };
