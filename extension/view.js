'use strict';
// What the status bar shows of `agentq status --json`: a short text, a level and a Markdown tooltip. Pure apart from
// sessionNames, so it runs under node --test without VS Code.
const fs = require('fs');
const path = require('path');

const GiB = 1024 ** 3;

const MESSAGES = {
    en: {
        decimal: '.',
        used: (percent) => `RAM ${percent}%`,
        memory: (available, total, reserve, source, margin) =>
            `**Memory**: ${available} available of ${total}; reserve ${reserve} (${source} + margin ${margin}%)`,
        noEarlyoom: (percent) => `no earlyoom, ${percent}%`,
        earlyoom: (percent) => `earlyoom ${percent}%`,
        underReserve: 'Under the reserve: no heavy task starts.',
        nearReserve: (gib) => `Less than ${gib} GiB above the reserve: a never-measured task would wait.`,
        emptyQueue: '**agentq queue**: empty',
        running: (n) => `**$(play) Running (${n})**`,
        waiting: (n) => `**$(watch) Waiting (${n})**`,
        largest: '**Largest processes**',
        noSession: 'no session',
        session: (name) => `session ${name}`,
        since: (minutes) => `for ${minutes}`,
        reasons: {
            memory: (missing) => `${missing} missing`,
            session: () => 'its session already runs a task',
            queued: (ahead) => `${ahead} ahead`,
            starting: () => 'starting',
        },
    },
    fr: {
        decimal: ',',
        used: (percent) => `RAM ${percent} %`,
        memory: (available, total, reserve, source, margin) =>
            `**Mémoire** : ${available} disponibles sur ${total} ; réserve ${reserve} (${source} + marge ${margin} %)`,
        noEarlyoom: (percent) => `sans earlyoom, ${percent} %`,
        earlyoom: (percent) => `earlyoom ${percent} %`,
        underReserve: 'Sous la réserve : aucune tâche lourde ne démarre.',
        nearReserve: (gib) => `Moins de ${gib} GiB au-dessus de la réserve : une tâche jamais mesurée attendrait.`,
        emptyQueue: '**File agentq** : vide',
        running: (n) => `**$(play) En cours (${n})**`,
        waiting: (n) => `**$(watch) En attente (${n})**`,
        largest: '**Plus gros processus**',
        noSession: 'hors session',
        session: (name) => `session ${name}`,
        since: (minutes) => `depuis ${minutes}`,
        reasons: {
            memory: (missing) => `manque ${missing}`,
            session: () => 'sa session a déjà une tâche',
            queued: (ahead) => `${ahead} devant`,
            starting: () => 'démarre',
        },
    },
};

const messagesFor = (language = 'en') => MESSAGES[String(language).slice(0, 2)] ?? MESSAGES.en;

// A command with its executables' folders dropped; an Nx worker shows its parent (`nx serve client`).
function shortCommand(process) {
    const command = /\/nx\/bin\/run-executor\.js/.test(process.command) && process.parent ? process.parent : process.command;
    return command
        .split(' ')
        .map((token) => (token.startsWith('/') ? path.basename(token) : token))
        .join(' ')
        .slice(0, 70);
}

// Who owns a process: a Claude session by its name, VS Code, else the worktree (or folder) it runs in.
// `worktreeFolders` are the folders that hold worktrees (`<repo>/<folder>/<name>/…`).
function ownerLabel(process, names, worktreeFolders = ['.claude/worktrees', '.worktrees'], t = MESSAGES.en) {
    if (process.owner === 'claude-session') return t.session(names.byPid.get(String(process.pid)) ?? process.pid);
    if (process.owner === 'vscode') return 'VS Code';
    if (/playwright/i.test(process.command)) return 'Playwright';
    if (!process.cwd || process.cwd === '?' || process.cwd.startsWith('/proc/')) return '?';
    for (const folder of worktreeFolders) {
        const marker = `/${folder.replace(/^\/+|\/+$/g, '')}/`;
        const at = process.cwd.indexOf(marker);
        if (at >= 0) return process.cwd.slice(at + marker.length).split('/')[0];
    }
    return path.basename(process.cwd) || '?';
}

// The view of a report. `options.language` picks the messages (en, fr); `options.worktreeFolders` names worktrees.
function summarize(report, names = { byId: new Map(), byPid: new Map() }, now = Date.now(), options = {}) {
    const t = messagesFor(options.language);
    const worktreeFolders = options.worktreeFolders ?? ['.claude/worktrees', '.worktrees'];
    const number = (value) => value.toFixed(1).replace('.', t.decimal);
    const gib = (bytes) => `${number(bytes / GiB)} GiB`;
    // The tooltip's moving figures go by half GiB, so it changes only when something does: VS Code redraws an open
    // tooltip on every change, and tenths of a GiB would move at each poll.
    const halfGib = (bytes, round = Math.round) => `≈ ${number(round((bytes / GiB) * 2) / 2)} GiB`;
    const minutes = (ms) => `${Math.max(0, Math.round(ms / 60_000))} min`;
    const code = (text) => `\`${String(text).replace(/`/g, "'")}\``;
    const sessionLabel = (id) => (id ? (names.byId.get(id) ?? id.slice(0, 8)) : t.noSession);
    const reason = (job) => {
        if (job.reason === 'memory') return t.reasons.memory(halfGib(job.missing, Math.ceil));
        if (job.reason === 'queued') return t.reasons.queued(job.position - 1);
        return (t.reasons[job.reason] ?? (() => job.reason))();
    };

    const { memory, reserve, running, waiting, largest } = report;
    // A job agentq has never measured is expected to peak at its default (4 GiB unless configured).
    const newJobGiB = (options.defaultPeakGiB ?? 4) * GiB;
    const level = memory.available < reserve.bytes ? 'error' : waiting.length || memory.available < reserve.bytes + newJobGiB ? 'warning' : 'ok';
    // Running and waiting jobs are counted apart, as icons: ▶ running, ⌚ waiting; the tooltip names them in words.
    const queueText = [running.length && `$(play) ${running.length}`, waiting.length && `$(watch) ${waiting.length}`].filter(Boolean).join(' ');
    const text = `$(pulse) ${t.used(Math.round(((memory.total - memory.available) / memory.total) * 100))}`;

    const source = reserve.earlyoomPercent === null ? t.noEarlyoom(reserve.fallbackPercent) : t.earlyoom(reserve.earlyoomPercent);
    const lines = [
        t.memory(halfGib(memory.available), gib(memory.total), gib(reserve.bytes), source, reserve.marginPercent),
        '',
        level === 'error' ? t.underReserve : level === 'warning' && !waiting.length ? t.nearReserve(options.defaultPeakGiB ?? 4) : '',
        '',
        ...(running.length + waiting.length ? [] : [t.emptyQueue]),
        ...(running.length ? [t.running(running.length)] : []),
        ...running.map(
            (job) =>
                `- ${sessionLabel(job.session)} · ${code(shortCommand(job))} · ${halfGib(job.rss)} / ${gib(job.expectedPeak)} · ${minutes(now - (job.startedAt ?? now))}`,
        ),
        '',
        ...(waiting.length ? [t.waiting(waiting.length)] : []),
        ...waiting.map(
            (job) =>
                `- #${job.position} ${sessionLabel(job.session)} · ${code(shortCommand(job))} · ${reason(job)} · ${t.since(minutes(now - job.enqueuedAt))}`,
        ),
        '',
        t.largest,
        // Sorted on the rounded figure, then the label: processes of near sizes swapping rank leave it unchanged.
        ...largest
            .map((p) => ({
                half: Math.round((p.rss / GiB) * 2),
                line: `${halfGib(p.rss)} · ${ownerLabel(p, names, worktreeFolders, t)} · ${code(shortCommand(p))}`,
            }))
            .sort((x, y) => y.half - x.half || x.line.localeCompare(y.line))
            .map((p) => `- ${p.line}`),
    ];
    return { text, queueText, level, tooltip: lines.filter((line, i, all) => line !== '' || all[i - 1] !== '').join('\n') };
}

// Claude Code session names from ~/.claude/sessions/<pid>.json, by session id and by pid.
function sessionNames(home) {
    const byId = new Map();
    const byPid = new Map();
    const dir = path.join(home, '.claude', 'sessions');
    let files = [];
    try {
        files = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
    } catch {}
    for (const file of files) {
        try {
            const session = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
            if (!session.name) continue;
            if (session.sessionId) byId.set(session.sessionId, session.name);
            byPid.set(String(session.pid ?? file.slice(0, -'.json'.length)), session.name);
        } catch {}
    }
    return { byId, byPid };
}

module.exports = { summarize, shortCommand, ownerLabel, sessionNames, messagesFor };
