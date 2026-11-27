'use strict';
// `agentq install` and `agentq uninstall`: add or remove agentq's PreToolUse hook in a Claude Code settings file, and
// record where agentq lives so that tools such as the VS Code extension find it without configuration.
const fs = require('fs');
const os = require('os');
const path = require('path');

const BIN = path.join(__dirname, '..', 'bin', 'agentq.js');
const MARKER = /agentq(?:\.js)?"?\s+hook\s*$/;

const realpath = (file) => {
    try {
        return fs.realpathSync(file);
    } catch {
        return file;
    }
};
const quoted = (file) => `"${file.replace(/(["\\$`])/g, '\\$1')}"`;

function readSettings(file) {
    if (!fs.existsSync(file)) return {};
    const text = fs.readFileSync(file, 'utf8');
    if (!text.trim()) return {};
    try {
        return JSON.parse(text);
    } catch (error) {
        throw new Error(`${file} is not valid JSON (${error.message}); fix it, then run agentq install again`);
    }
}

function writeSettings(file, settings) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`);
    fs.renameSync(tmp, file);
}

// The settings without any agentq hook; matcher groups left empty are dropped.
function withoutAgentq(settings) {
    const groups = settings.hooks?.PreToolUse;
    if (!Array.isArray(groups)) return settings;
    const kept = groups
        .map((group) => ({ ...group, hooks: (group.hooks || []).filter((h) => !(typeof h.command === 'string' && MARKER.test(h.command))) }))
        .filter((group) => group.hooks.length);
    const hooks = { ...settings.hooks, PreToolUse: kept };
    if (!kept.length) delete hooks.PreToolUse;
    const result = { ...settings, hooks };
    if (!Object.keys(hooks).length) delete result.hooks;
    return result;
}

// The node binary and the script by their real paths: a version manager's per-shell link (fnm, nvm) would vanish.
function hookCommand({ node = process.execPath, script = BIN } = {}) {
    return `${quoted(realpath(node))} ${quoted(realpath(script))} hook`;
}

function install({ settingsFile = path.join(os.homedir(), '.claude', 'settings.json'), home, node, script } = {}) {
    const settings = withoutAgentq(readSettings(settingsFile));
    const command = hookCommand({ node, script });
    const hooks = { ...(settings.hooks || {}) };
    hooks.PreToolUse = [...(hooks.PreToolUse || []), { matcher: 'Bash', hooks: [{ type: 'command', command, timeout: 10 }] }];
    writeSettings(settingsFile, { ...settings, hooks });
    if (home) {
        fs.mkdirSync(home, { recursive: true });
        fs.writeFileSync(
            path.join(home, 'install.json'),
            `${JSON.stringify({ script: realpath(script || BIN), node: realpath(node || process.execPath) }, null, 2)}\n`,
        );
    }
    return { settingsFile, command };
}

function uninstall({ settingsFile = path.join(os.homedir(), '.claude', 'settings.json'), home } = {}) {
    if (fs.existsSync(settingsFile)) writeSettings(settingsFile, withoutAgentq(readSettings(settingsFile)));
    if (home) fs.rmSync(path.join(home, 'install.json'), { force: true });
    return { settingsFile };
}

module.exports = { install, uninstall, hookCommand, withoutAgentq, MARKER };
