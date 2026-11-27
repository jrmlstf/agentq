// Tests for the platform readers' parsers (fixtures, so they run on any OS) and for the current platform's live readers.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const platform = require('../lib/platform');

test('parsePs reads pid, parent, RSS, start time and the whole command line', () => {
    const text = [
        '    1     0  18800 Sun Nov 22 22:10:26 2026     /sbin/launchd',
        '74297 70868 565760 Thu Nov  5 09:01:02 2026     /Applications/Visual Studio Code.app/Contents/MacOS/Code Helper (Plugin) --type=utility',
        'garbage',
    ].join('\n');
    const [launchd, helper] = platform.parsePs(text);
    assert.deepEqual(launchd, { pid: '1', ppid: '0', rss: 18800 * 1024, start: 'Sun Nov 22 22:10:26 2026', argv: ['/sbin/launchd'] });
    assert.equal(helper.start, 'Thu Nov 5 09:01:02 2026', 'padded day collapses to one space');
    assert.deepEqual(helper.argv, ['/Applications/Visual Studio Code.app/Contents/MacOS/Code Helper (Plugin) --type=utility']);
    assert.equal(platform.parsePs(text).length, 2);
});

test('parseSysctl takes the kernel free share of the RAM', () => {
    assert.deepEqual(platform.parseSysctl('17179869184\n46\n'), { total: 17179869184, available: Math.round(17179869184 * 0.46) });
    assert.deepEqual(platform.parseSysctl('17179869184\n'), { total: 17179869184, available: 0 }, 'no level: the caller falls back to vm_stat');
    assert.deepEqual(platform.parseSysctl(''), { total: 0, available: 0 });
});

test('parseVmStat counts free, inactive and speculative pages', () => {
    const text = [
        'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
        'Pages free:                                4652.',
        'Pages active:                            226318.',
        'Pages inactive:                          224819.',
        'Pages speculative:                          241.',
    ].join('\n');
    assert.equal(platform.parseVmStat(text), (4652 + 224819 + 241) * 16384);
});

test('parseLsof maps each pid to its working directory', () => {
    const map = platform.parseLsof('p12\nfcwd\nn/Users/u/dev/app\np34\nfcwd\nn/tmp/with space\n');
    assert.deepEqual(
        [...map],
        [
            ['12', '/Users/u/dev/app'],
            ['34', '/tmp/with space'],
        ],
    );
});

test('parseMeminfo reads MemTotal and MemAvailable', () => {
    assert.deepEqual(platform.parseMeminfo('MemTotal: 1024 kB\nMemFree: 1 kB\nMemAvailable: 512 kB\n'), {
        total: 1024 * 1024,
        available: 512 * 1024,
    });
});

test('subtreeRss sums a process and its descendants only', () => {
    const parents = [
        ['2', '1'],
        ['3', '2'],
        ['4', '1'],
    ];
    const rss = { 1: 1, 2: 10, 3: 100, 4: 1000 };
    assert.equal(
        platform.subtreeRss('2', parents, (pid) => rss[pid]),
        110,
    );
});

test('the current platform reads real memory and processes', { skip: !platform.current() && 'unsupported platform' }, () => {
    const p = platform.current();
    const mem = p.memory();
    assert.ok(mem.total > 0 && mem.available > 0 && mem.available <= mem.total, JSON.stringify(mem));
    const self = String(process.pid);
    assert.ok(p.startsOf([self]).get(self), 'finds its own start time');
    assert.equal(p.startsOf(['999999999']).size, 0, 'a missing pid has none');
    assert.ok(p.treeRss(process.pid) > 0);
    assert.equal(p.cwds([self]).get(self), process.cwd());
    assert.ok(p.processes().some((q) => q.pid === self));
});
