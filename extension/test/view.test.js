// Tests for the status bar view, without VS Code. Run: npm test
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { summarize, shortCommand, ownerLabel } = require('../view');

const GiB = 1024 ** 3;
const reserve = { bytes: 4.7 * GiB, earlyoomPercent: 10, marginPercent: 10, fallbackPercent: 10 };
const names = { byId: new Map([['s-1', '42-feat-login']]), byPid: new Map([['42', 'Tooling']]) };
const worker = {
    pid: 7,
    rss: 4.4 * GiB,
    cwd: '/r/.claude/worktrees/42-feat-login/apps/web',
    command: '/n/bin/node /r/node_modules/nx/bin/run-executor.js',
    parent: 'node /r/node_modules/.bin/nx serve web',
    owner: null,
};
const fr = { language: 'fr' };

test('under the reserve the gauge is red and names the queue, the waiting cause and the owners', () => {
    const report = {
        memory: { available: 4 * GiB, total: 23.5 * GiB },
        reserve,
        running: [],
        waiting: [{ session: 's-1', command: 'npx nx serve api', position: 1, reason: 'memory', missing: 1.7 * GiB, enqueuedAt: 0 }],
        largest: [
            worker,
            { pid: 42, rss: 0.4 * GiB, cwd: '/r', command: '/x/claude --output-format stream-json', parent: '', owner: 'claude-session' },
        ],
    };
    const en = summarize(report, names, 3 * 60_000);
    assert.equal(en.level, 'error');
    assert.equal(en.text, '$(pulse) RAM 83%', 'the used share of the RAM, like every system monitor, coloured by level');
    assert.equal(en.queueText, '$(watch) 1');
    assert.match(en.tooltip, /#1 42-feat-login · `npx nx serve api` · ≈ 2\.0 GiB missing · for 3 min/);
    assert.match(en.tooltip, /- ≈ 4\.5 GiB · 42-feat-login · `node nx serve web`/);
    assert.match(en.tooltip, /- ≈ 0\.5 GiB · session Tooling · /);
    const french = summarize(report, names, 3 * 60_000, fr);
    assert.equal(french.text, '$(pulse) RAM 83 %');
    assert.match(french.tooltip, /#1 42-feat-login · `npx nx serve api` · manque ≈ 2,0 GiB · depuis 3 min/);
});

test('with room for a new job and an empty queue the gauge is green and alone', () => {
    const report = { memory: { available: 12 * GiB, total: 23.5 * GiB }, reserve, running: [], waiting: [], largest: [] };
    const { text, queueText, level, tooltip } = summarize(report, names, 0);
    assert.equal(level, 'ok');
    assert.equal(queueText, '', 'an empty queue hides its item');
    assert.match(tooltip, /\*\*agentq queue\*\*: empty/);
    assert.doesNotMatch(tooltip, /Running|Waiting/, 'empty sections are left out');
    assert.equal(text, '$(pulse) RAM 49%');
    assert.match(summarize(report, names, 0, fr).tooltip, /\*\*File agentq\*\* : vide/);
    assert.equal(summarize(report, names, 0, { language: 'de' }).text, text, 'an unknown language falls back to English');
});

test('an Nx worker shows its parent command; other commands lose their folders', () => {
    assert.equal(shortCommand(worker), 'node nx serve web');
    assert.equal(shortCommand({ command: '/usr/bin/node /a/tsserver.js --x', parent: 'p' }), 'node tsserver.js --x');
    assert.equal(ownerLabel({ command: '/opt/chrome --user-data-dir=/tmp/playwright_x', cwd: '/proc/9/fdinfo' }, names), 'Playwright');
    assert.equal(ownerLabel({ command: 'x', cwd: '/proc/9/fdinfo' }, names), '?');
    assert.equal(ownerLabel({ command: 'x', cwd: '?' }, names), '?');
});

test('memory moving by tenths of a GiB leaves the tooltip unchanged, so an open tooltip does not flicker', () => {
    const report = (available, rss) => ({
        memory: { available, total: 23.5 * GiB },
        reserve,
        running: [],
        waiting: [],
        largest: [{ ...worker, rss }],
    });
    const a = summarize(report(17.0 * GiB, 4.4 * GiB), names, 0);
    const b = summarize(report(17.1 * GiB, 4.3 * GiB), names, 0);
    assert.equal(a.tooltip, b.tooltip);
    assert.deepEqual([a.text, b.text], ['$(pulse) RAM 28%', '$(pulse) RAM 27%'], 'the status bar text keeps the percent');
});

test('processes of near sizes swapping rank leave the tooltip unchanged', () => {
    const vs = { pid: 9, rss: 0.52 * GiB, cwd: '/x', command: '/b/node tsserver.js', parent: '', owner: 'vscode' };
    const wk = { ...worker, rss: 0.5 * GiB };
    const report = (largest) => ({ memory: { available: 12 * GiB, total: 23.5 * GiB }, reserve, running: [], waiting: [], largest });
    assert.equal(
        summarize(report([vs, wk]), names, 0).tooltip,
        summarize(
            report([
                { ...wk, rss: 0.53 * GiB },
                { ...vs, rss: 0.49 * GiB },
            ]),
            names,
            0,
        ).tooltip,
    );
});

test('the status bar names running and waiting jobs apart', () => {
    const job = {
        session: 's-1',
        command: 'npm run ci',
        expectedPeak: 4 * GiB,
        rss: GiB,
        startedAt: 0,
        enqueuedAt: 0,
        position: 1,
        reason: 'queued',
        missing: 0,
    };
    const report = (running, waiting) => ({ memory: { available: 12 * GiB, total: 23.5 * GiB }, reserve, running, waiting, largest: [] });
    assert.equal(summarize(report([job], []), names, 0).queueText, '$(play) 1');
    assert.equal(summarize(report([job], [job, job]), names, 0).queueText, '$(play) 1 $(watch) 2');
});

test('worktree folders are a setting', () => {
    assert.equal(ownerLabel({ command: 'x', cwd: '/r/.worktrees/feat-a/src' }, names), 'feat-a', 'both defaults are known');
    assert.equal(ownerLabel({ command: 'x', cwd: '/r/wt/feat-a/src' }, names, ['wt']), 'feat-a');
    assert.equal(ownerLabel({ command: 'x', cwd: '/r/wt/feat-a/src' }, names), 'src', 'another folder: the cwd basename');
});
