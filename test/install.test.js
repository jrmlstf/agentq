// Tests for `agentq install` / `agentq uninstall` on a throwaway settings file.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { install, uninstall, withoutAgentq } = require('../lib/install');

const AGENTQ = path.join(__dirname, '..', 'bin', 'agentq.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentq-install-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

test('install adds one Bash hook and keeps the other settings', () => {
    const file = path.join(tmp, 'a', 'settings.json');
    fs.mkdirSync(path.dirname(file));
    const other = { matcher: 'Bash', hooks: [{ type: 'command', command: 'my-guard' }] };
    fs.writeFileSync(file, JSON.stringify({ model: 'x', hooks: { PreToolUse: [other], Stop: [{ hooks: [] }] } }));
    const { command } = install({ settingsFile: file, home: path.join(tmp, 'a', 'home') });
    assert.match(command, /^".+" ".+agentq\.js" hook$/);
    const settings = read(file);
    assert.equal(settings.model, 'x');
    assert.deepEqual(settings.hooks.Stop, [{ hooks: [] }]);
    assert.deepEqual(settings.hooks.PreToolUse[0], other);
    assert.deepEqual(settings.hooks.PreToolUse[1], { matcher: 'Bash', hooks: [{ type: 'command', command, timeout: 10 }] });
    assert.equal(read(path.join(tmp, 'a', 'home', 'install.json')).script, fs.realpathSync(AGENTQ));
});

test('install is idempotent and uninstall removes only agentq', () => {
    const file = path.join(tmp, 'b.json');
    fs.writeFileSync(file, JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'my-guard' }] }] } }));
    install({ settingsFile: file });
    install({ settingsFile: file });
    assert.equal(read(file).hooks.PreToolUse.length, 2, 'a second install replaces the first');
    uninstall({ settingsFile: file });
    assert.deepEqual(read(file), { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'my-guard' }] }] } });
});

test('install creates a missing file, uninstall leaves no empty hooks behind', () => {
    const file = path.join(tmp, 'c', 'settings.json');
    install({ settingsFile: file });
    assert.equal(read(file).hooks.PreToolUse.length, 1);
    uninstall({ settingsFile: file });
    assert.deepEqual(read(file), {});
    assert.deepEqual(withoutAgentq({}), {});
});

test('install refuses a settings file that is not JSON, without touching it', () => {
    const file = path.join(tmp, 'd.json');
    fs.writeFileSync(file, '{ "hooks": ');
    assert.throws(() => install({ settingsFile: file }), /not valid JSON/);
    assert.equal(fs.readFileSync(file, 'utf8'), '{ "hooks": ');
});

test('the CLI installs into the given settings file', () => {
    const file = path.join(tmp, 'e.json');
    const env = { ...process.env, AGENTQ_HOME: path.join(tmp, 'e-home') };
    const out = spawnSync(process.execPath, [AGENTQ, 'install', '--settings', file], { env, encoding: 'utf8' });
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /hook added to/);
    assert.equal(read(file).hooks.PreToolUse.length, 1);
    assert.equal(spawnSync(process.execPath, [AGENTQ, 'uninstall', '--settings', file], { env, encoding: 'utf8' }).status, 0);
    assert.deepEqual(read(file), {});
});
