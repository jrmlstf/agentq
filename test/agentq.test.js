// Tests for the queue, the CLI and the hook. Run: npm test
// Each test runs in a throwaway state directory, with a fake meminfo and a fake earlyoom process list; the processes
// themselves (liveness, peaks, largest) are the real ones of the platform.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const agentq = require('../lib/agentq');
const { classify } = require('../lib/hook');

const AGENTQ = path.join(__dirname, '..', 'bin', 'agentq.js');
const PATTERNS = require('../lib/defaults.json').patterns;
const { GiB } = agentq;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentq-test-'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Polls until `check` returns true, for at most `ms`: process listings are slower on some platforms than others.
async function until(check, ms = 10_000) {
    const end = Date.now() + ms;
    while (!check() && Date.now() < end) await sleep(50);
}

let count = 0;
function sandbox({ totalGiB = 24, availableGiB = 20, earlyoom = ['/usr/bin/earlyoom', '-p', '-r', '3600'], config = {} } = {}) {
    const dir = path.join(tmp, `s${++count}`);
    fs.mkdirSync(path.join(dir, 'proc', '4242'), { recursive: true });
    if (earlyoom) fs.writeFileSync(path.join(dir, 'proc', '4242', 'cmdline'), `${earlyoom.join('\0')}\0`);
    const meminfo = path.join(dir, 'meminfo');
    const setMem = (gib) => fs.writeFileSync(meminfo, `MemTotal: ${totalGiB * 1048576} kB\nMemFree: 1024 kB\nMemAvailable: ${gib * 1048576} kB\n`);
    setMem(availableGiB);
    const configFile = path.join(dir, 'config.json');
    fs.writeFileSync(configFile, JSON.stringify({ patterns: PATTERNS, reportEverySec: 0, ...config }));
    const env = {
        ...process.env,
        AGENTQ_HOME: path.join(dir, 'home'),
        AGENTQ_CONFIG: configFile,
        AGENTQ_MEMINFO: meminfo,
        AGENTQ_PROC: path.join(dir, 'proc'),
        AGENTQ_POLL_MS: '50',
    };
    return { dir, env, setMem, cfg: agentq.settings(env) };
}

function start(sb, args) {
    const child = spawn(process.execPath, [AGENTQ, ...args], { env: sb.env, stdio: ['ignore', 'pipe', 'pipe'] });
    const result = { stdout: '', stderr: '' };
    child.stdout.on('data', (d) => (result.stdout += d));
    child.stderr.on('data', (d) => (result.stderr += d));
    result.done = new Promise((resolve) => child.on('exit', (code) => resolve({ ...result, code })));
    return result;
}

test('the reserve is earlyoom threshold plus the margin', () => {
    const total = 24 * GiB;
    assert.deepEqual(agentq.reserveOf(sandbox().cfg, total).percent, 20, 'earlyoom defaults: 10 % + 10 %');
    assert.equal(agentq.reserveOf(sandbox({ earlyoom: ['earlyoom', '-m', '15'] }).cfg, total).percent, 25);
    assert.equal(agentq.reserveOf(sandbox({ earlyoom: ['/usr/bin/earlyoom', '-m15,5'] }).cfg, total).percent, 25);
    const size = agentq.reserveOf(sandbox({ earlyoom: ['earlyoom', '-M', String(6 * 1048576)] }).cfg, total);
    assert.equal(size.earlyoom, 25, '-M in KiB, as a share of MemTotal');
    const none = agentq.reserveOf(sandbox({ earlyoom: null }).cfg, total);
    assert.equal(none.earlyoom, null);
    assert.equal(none.percent, 20, 'fallback 10 % + margin 10 %');
    assert.equal(agentq.reserveOf(sandbox().cfg, total).bytes, 0.2 * total);
});

test('admission is FIFO, one task per session, and counts the remaining peaks', () => {
    const mem = { total: 24 * GiB, available: 12 * GiB };
    const reserve = 4 * GiB;
    const t = (id, extra = {}) => ({ id, kind: 'task', session: null, expectedPeak: 4 * GiB, state: 'waiting', ...extra });
    assert.equal(agentq.evaluate([t('1')], t('1'), mem, reserve).ok, true, '12 − 4 = 8 ≥ 4');
    const second = agentq.evaluate([t('1'), t('2')], t('2'), mem, reserve);
    assert.deepEqual([second.ok, second.reason, second.position], [false, 'queued', 2], 'no overtaking, even when it fits');
    const growing = t('0', { state: 'running', expectedPeak: 6 * GiB, rss: 1 * GiB });
    const tight = agentq.evaluate([growing, t('1')], t('1'), mem, reserve);
    assert.equal(tight.reason, 'memory', 'the running task may still grow by 5 GiB: 12 − 5 − 4 = 3 < 4');
    assert.equal(tight.missing, 1 * GiB);
    const busy = t('0', { state: 'running', session: 'A', expectedPeak: 0 });
    assert.equal(agentq.evaluate([busy, t('1', { session: 'A' })], t('1', { session: 'A' }), mem, reserve).reason, 'session');
    assert.equal(agentq.evaluate([busy, t('1', { session: 'B' })], t('1', { session: 'B' }), mem, reserve).ok, true);
    const behind = [busy, t('1', { session: 'A' }), t('2', { session: 'B' })];
    assert.equal(
        agentq.evaluate(behind, t('2', { session: 'B' }), mem, reserve).ok,
        true,
        'a task waiting for its own session does not hold the head',
    );
    assert.equal(
        agentq.evaluate([busy, t('1', { session: 'A', kind: 'server' })], t('1', { session: 'A', kind: 'server' }), mem, reserve).ok,
        true,
        'a server is not a task',
    );
});

test('the peak key drops the cd, the redirections and the filters', () => {
    assert.equal(agentq.keyOf('cd /w/.worktrees/x/app && npx nx test a 2>&1 | tail -50'), 'npx nx test a');
    assert.equal(agentq.keyOf('NX_BASE=develop npm run ci > /tmp/ci.log 2>&1'), 'NX_BASE=develop npm run ci');
    assert.equal(agentq.keyOf('npx   nx  lint a'), 'npx nx lint a');
});

test('run passes the output and the exit code through, and records the peak', () => {
    const sb = sandbox();
    const shell = spawnSync(process.execPath, [AGENTQ, 'run', '--', 'echo hi; exit 3'], { env: sb.env, encoding: 'utf8' });
    assert.equal(shell.status, 3, shell.stderr);
    assert.match(shell.stdout, /^hi$/m);
    const argv = spawnSync(process.execPath, [AGENTQ, 'run', '--', process.execPath, '-e', 'process.exit(4)'], { env: sb.env, encoding: 'utf8' });
    assert.equal(argv.status, 4, 'several arguments run as an argv');
    // 300 MiB written page by page for 3 s, so the pages stay hot: under memory pressure macOS compresses idle ones.
    const hog = path.join(tmp, 'hog.js');
    fs.writeFileSync(
        hog,
        'const b = Buffer.alloc(300 * 1024 * 1024); const end = Date.now() + 3000; for (let i = 0; Date.now() < end; i++) for (let o = 0; o < b.length; o += 4096) b[o] = i & 255;',
    );
    const alloc = `${process.execPath} ${hog}`;
    const measured = spawnSync(process.execPath, [AGENTQ, 'run', '--key', 'alloc', '--', alloc], { env: sb.env, encoding: 'utf8' });
    assert.equal(measured.status, 0, measured.stderr);
    const peak = agentq.expectedPeakOf(sb.cfg, 'alloc');
    assert.ok(peak >= 250 * 1024 * 1024 && peak < 2 * GiB, `peak ${peak}`);
    assert.equal(agentq.expectedPeakOf(sb.cfg, 'never seen'), 4 * GiB, 'default for a new command');
});

test('a job waits for memory, says why, then starts', async () => {
    const sb = sandbox({ availableGiB: 6 }); // 6 − 4 = 2 GiB left, under the 4.8 GiB reserve
    const job = start(sb, ['run', '--', 'echo started']);
    await until(() => /agentq: waiting/.test(job.stderr));
    assert.match(job.stderr, /agentq: waiting, 2\.8 GiB of memory missing/);
    assert.match(spawnSync(process.execPath, [AGENTQ, 'status'], { env: sb.env, encoding: 'utf8' }).stdout, /waiting \(1\):\n {2}#1 /);
    const report = JSON.parse(spawnSync(process.execPath, [AGENTQ, 'status', '--json'], { env: sb.env, encoding: 'utf8' }).stdout);
    assert.equal(report.memory.available, 6 * GiB);
    assert.deepEqual(report.running, []);
    assert.equal(report.waiting.length, 1);
    assert.equal(report.waiting[0].position, 1);
    assert.equal(report.waiting[0].reason, 'memory');
    assert.ok(Math.abs(report.waiting[0].missing - 2.8 * GiB) < 0.1 * GiB, `missing ${report.waiting[0].missing}`);
    assert.ok(Array.isArray(report.largest) && report.largest.every((p) => p.pid && p.rss > 0 && 'parent' in p && 'owner' in p));
    sb.setMem(20);
    const { code, stdout } = await job.done;
    assert.equal(code, 0);
    assert.match(stdout, /started/);
});

test('a job gives up with code 75 and names the largest processes when no queued task runs', () => {
    const sb = sandbox({ availableGiB: 2, config: { idleTimeoutMin: 0.005 } });
    const out = spawnSync(process.execPath, [AGENTQ, 'run', '--', 'echo never'], { env: sb.env, encoding: 'utf8' });
    assert.equal(out.status, agentq.EX_TEMPFAIL);
    assert.doesNotMatch(out.stdout, /never/);
    assert.match(out.stderr, /gave up after/);
    assert.match(out.stderr, /held by other programs/);
    assert.match(out.stderr, /Largest processes/);
});

test('with no queued task running, the first wait report names the processes; VS Code extensions are marked', async () => {
    assert.equal(agentq.settings({ ...process.env, AGENTQ_CONFIG: '/nonexistent' }).idleTimeoutMin, 2, 'gives up after 2 min by default');
    const sb = sandbox({ availableGiB: 6 });
    const job = start(sb, ['run', '--', 'echo started']);
    await until(() => /Largest processes:\n {2}\d+/.test(job.stderr));
    assert.match(job.stderr, /No queued task runs; giving up in 2 min unless memory frees\. Largest processes:\n {2}\d+/);
    sb.setMem(20);
    await job.done;
    const ngServer = [
        '/home/u/.vscode-server-insiders/bin/abc/node',
        '/home/u/.vscode-server-insiders/extensions/angular.ng-template-21.0.0/server/index.js',
    ];
    assert.match(agentq.ownerNote(ngServer), /VS Code extension: only the user can restart or close it/);
    assert.equal(agentq.ownerNote(['node', '/home/u/dev/app/node_modules/.bin/nx', 'serve', 'client']), '');
    assert.match(
        agentq.ownerNote(['/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/Code Helper (Plugin)']),
        /VS Code extension/,
    );
    assert.match(
        agentq.ownerNote(['/Users/u/.vscode/extensions/anthropic.claude-code-2.1.0-darwin-arm64/resources/native-binary/claude']),
        /Claude Code session/,
    );
    assert.match(
        agentq.ownerNote(['/home/u/.vscode-server-insiders/extensions/anthropic.claude-code-2.1.325-linux-x64/resources/native-binary/claude']),
        /Claude Code session/,
    );
});

test('a session waits for its own task, and another session goes past it', async () => {
    const sb = sandbox();
    const log = path.join(sb.dir, 'order.log');
    const release = path.join(sb.dir, 'release');
    const status = () => JSON.parse(spawnSync(process.execPath, [AGENTQ, 'status', '--json'], { env: sb.env, encoding: 'utf8' }).stdout);
    // A runs until the test releases it, once C has written: the order does not depend on the machine's speed.
    const first = start(sb, ['run', '--session', 'S', '--', `while [ ! -f ${release} ]; do sleep 0.05; done; echo A >> ${log}`]);
    await until(() => status().running.length === 1);
    const same = start(sb, ['run', '--session', 'S', '--', `echo B >> ${log}`]);
    await until(() => status().waiting.length === 1);
    const other = start(sb, ['run', '--session', 'T', '--', `echo C >> ${log}`]);
    await until(() => fs.existsSync(log) && fs.readFileSync(log, 'utf8').includes('C'));
    assert.equal(fs.readFileSync(log, 'utf8'), 'C\n', 'C ran while A was running and B waiting for it');
    fs.writeFileSync(release, '');
    const results = await Promise.all([first.done, same.done, other.done]);
    assert.deepEqual(
        results.map((r) => r.code),
        [0, 0, 0],
    );
    assert.equal(fs.readFileSync(log, 'utf8'), 'C\nA\nB\n', 'B only after A');
});

test('the tickets of dead processes are ignored and removed', () => {
    const sb = sandbox();
    const queue = path.join(sb.env.AGENTQ_HOME, 'queue');
    fs.mkdirSync(queue, { recursive: true });
    const stale = { id: '0000000001-999999', pid: '999999', start: '1', kind: 'task', state: 'running', expectedPeak: 100 * GiB, command: 'gone' };
    fs.writeFileSync(path.join(queue, `${stale.id}.json`), JSON.stringify(stale));
    const out = spawnSync(process.execPath, [AGENTQ, 'run', '--', 'echo ok'], { env: sb.env, encoding: 'utf8' });
    assert.equal(out.status, 0, out.stderr);
    assert.deepEqual(
        fs.readdirSync(queue).filter((n) => n.endsWith('.json')),
        [],
    );
});

test('the hook classifies command lines', () => {
    const kinds = {
        'npx nx run-many -t lint,test -p a': 'task',
        'cd /w && npx nx test a 2>&1 | tail -50': 'task',
        'NX_BASE=develop npm run ci': 'task',
        'npm run build:ud': 'task',
        'timeout 580 npx nx build ud-host': 'task',
        'npx nx run b:build': 'task',
        'npx nx serve client': 'server',
        'npx nx run remote:serve-static': 'server',
        'npx nx run client:serve:development': 'server',
        'npx nx run-many -t serve -p a,b': 'server',
        'pnpm nx test a': 'task',
        'pnpm exec nx affected -t lint': 'task',
        'NX_DAEMON=false pnpm nx run-many -t test': 'task',
        'yarn nx build app': 'task',
        'pnpm ci:local': 'task',
        'pnpm test': 'task',
        'pnpm run build': 'task',
        'npm test': 'task',
        'pnpm nx serve web': 'server',
        'pnpm install': null,
        'pnpm nx show projects': null,
        'npx nx show projects': null,
        'grep "nx run-many" ci.log': null,
        "sed -n '/nx build/p' build.log": null,
    };
    for (const [command, kind] of Object.entries(kinds)) assert.equal(classify(command, PATTERNS).kind, kind, command);
    assert.equal(classify('npx nx build a && git push', PATTERNS).stray, 'git push');
    assert.equal(classify('cd /w && npx nx test a > /tmp/t.log 2>&1; echo EXIT=$?', PATTERNS).stray, null);
});

function hook(sb, toolInput) {
    const out = spawnSync(process.execPath, [AGENTQ, 'hook'], {
        input: JSON.stringify({ tool_input: toolInput, session_id: 'S1', cwd: sb.dir }),
        env: sb.env,
        encoding: 'utf8',
    });
    assert.equal(out.status, 0, out.stderr);
    return out.stdout.trim() ? JSON.parse(out.stdout).hookSpecificOutput : null;
}

test('the hook wraps heavy commands, and moves them to the background when they must wait', () => {
    const sb = sandbox();
    const room = hook(sb, { command: 'npx nx test a', description: 'Test a' });
    assert.match(room.updatedInput.command, /agentq\.js' run --kind task --session 'S1' -- 'npx nx test a'$/);
    assert.equal(room.updatedInput.run_in_background, undefined);
    assert.equal(room.permissionDecision, undefined, 'the user permission rules still apply');
    assert.match(hook(sb, { command: 'npx nx serve client', run_in_background: true }).updatedInput.command, /--kind server/);
    assert.equal(hook(sb, { command: 'git status' }), null);
    assert.equal(hook(sb, { command: `node ${AGENTQ} run -- 'npx nx test a'` }), null, 'already queued');
    const denied = hook(sb, { command: 'npx nx build a && git push' });
    assert.equal(denied.permissionDecision, 'deny');
    assert.match(denied.permissionDecisionReason, /Run "git push" in a separate call/);
    const exported = hook(sb, { command: 'export NX_DAEMON=false && npx nx test a' });
    assert.match(exported.permissionDecisionReason, /Put the variables inline instead, before the command: "NX_DAEMON=false <command>"/);
    sb.setMem(2);
    const full = hook(sb, { command: 'npx nx test a', description: 'Test a' });
    assert.equal(full.updatedInput.run_in_background, true);
    assert.equal(full.updatedInput.description, 'Test a (queued by agentq)');
});

test('the wrapped command keeps its quoting', () => {
    const sb = sandbox({ config: { patterns: { task: ['fakeheavy\\b'] } } });
    const bin = path.join(sb.dir, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'fakeheavy'), '#!/bin/sh\nprintf "%s|" "$@"\n', { mode: 0o755 });
    const wrapped = hook(sb, { command: `fakeheavy 'x y' "it's" a\\ b` }).updatedInput.command;
    const out = spawnSync('bash', ['-c', wrapped], { env: { ...sb.env, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8' });
    assert.equal(out.status, 0, out.stderr);
    assert.equal(out.stdout, "x y|it's|a b|");
});

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('the journal records each job, and the memory wait the margin alone caused', async () => {
    const sb = sandbox({ availableGiB: 8 }); // 8 − 4 = 4 GiB left, 0.8 GiB under the 4.8 GiB reserve: the margin (2.4) alone
    const job = start(sb, ['run', '--session', 'S', '--', 'echo journal']);
    await until(() => /agentq: waiting/.test(job.stderr));
    await sleep(200);
    sb.setMem(20);
    assert.equal((await job.done).code, 0);
    const [run] = agentq.readRuns(sb.cfg);
    assert.equal(run.session, 'S');
    assert.equal(run.key, 'echo journal');
    assert.equal(run.gaveUp, false);
    assert.equal(run.exitCode, 0);
    assert.ok(run.memoryWaitMs > 0, 'waited for memory');
    assert.equal(run.marginWaitMs, run.memoryWaitMs, 'the whole wait was within the margin');
    assert.equal(run.halfMarginWaitMs, run.memoryWaitMs, '0.8 GiB missing is under half the margin');
    assert.ok(Math.abs(run.maxMissing - 0.8 * GiB) < 0.05 * GiB);
    assert.match(spawnSync(process.execPath, [AGENTQ, 'stats'], { env: sb.env, encoding: 'utf8' }).stdout, /1 job\(s\), 0 gave up/);
});

// The --json report is agentq's public contract: the VS Code extension and other tools read these fields, and a
// renamed one would silently empty their views instead of failing.
test('the --json report keeps the fields its consumers read', async () => {
    const sb = sandbox();
    const first = start(sb, ['run', '--session', 'S', '--', 'sleep 3']);
    const status = () => JSON.parse(spawnSync(process.execPath, [AGENTQ, 'status', '--json'], { env: sb.env, encoding: 'utf8' }).stdout);
    await until(() => status().running.length === 1);
    const second = start(sb, ['run', '--session', 'S', '--', 'true']);
    await until(() => status().waiting.length === 1);
    const report = status();
    for (const field of ['available', 'total']) assert.equal(typeof report.memory[field], 'number', `memory.${field}`);
    assert.equal(typeof report.reserve.bytes, 'number');
    assert.ok(Array.isArray(report.largest));
    const common = {
        pid: 'number',
        session: 'string',
        command: 'string',
        key: 'string',
        cwd: 'string',
        expectedPeak: 'number',
        enqueuedAt: 'number',
    };
    const expect = (job, fields) =>
        Object.entries(fields).forEach(([f, type]) => assert.equal(typeof job?.[f], type, `${f} of ${JSON.stringify(job)}`));
    assert.equal(report.running.length, 1);
    expect(report.running[0], { ...common, rss: 'number', startedAt: 'number' });
    assert.equal(report.waiting.length, 1);
    expect(report.waiting[0], { ...common, position: 'number', reason: 'string', missing: 'number' });
    await Promise.all([first.done, second.done]);
});
