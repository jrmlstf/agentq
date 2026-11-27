'use strict';
// Claude Code PreToolUse hook (matcher Bash) that routes heavy commands through agentq.
// A command line whose segments match a `task` pattern of the config runs as `agentq run --kind task`, one matching
// a `server` pattern as `agentq run --kind server`, with the session id. When the job could not start at once, the
// call also moves to the background, beyond the Bash tool's 10-minute limit; the agent is notified when it ends. The
// hook returns no permission decision: the user's permission rules still apply to the call.
// The whole command line is wrapped, so its other segments may only be `cd` and output filters (FILTERS): any other
// command is denied, with a request to run it in a separate call, so that nothing hides inside the wrapper.
// Quoted text and heredoc bodies are blanked before matching, so text mentioning a command does not count.
const path = require('path');
const agentq = require('./agentq');

const BIN = path.join(__dirname, '..', 'bin', 'agentq.js');
const FILTERS = [
    'cd',
    'tail',
    'head',
    'grep',
    'egrep',
    'sed',
    'awk',
    'tee',
    'cat',
    'wc',
    'sort',
    'uniq',
    'cut',
    'tr',
    'echo',
    'printf',
    'true',
    'pwd',
    'date',
    'sleep',
];
// Command position prefixes: VAR=value assignments, `timeout [opts] N`, `time`.
const PREFIX = String.raw`(?:[A-Za-z_]\w*=\S*\s+)*(?:timeout\s+(?:-\S+\s+)*\S+\s+)?(?:time\s+)?`;

const quote = (text) => `'${String(text).replace(/'/g, `'\\''`)}'`;
const blank = (text) => text.replace(/[^\n]/g, ' ');

function shellCode(text) {
    return text
        .replace(/(<<-?\s*(['"]?)(\w+)\2[^\n]*\n)([\s\S]*?\n\s*\3)(?=\n|$)/g, (m, head, q, tag, body) => head + blank(body))
        .replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, blank);
}

// Kind of job the command line holds ('task' wins over 'server'), whether its other segments are allowed beside it,
// and the first segment that is not.
function classify(command, patterns) {
    const compile = (list) => (list || []).map((p) => new RegExp(`^\\s*${PREFIX}(?:${p})`));
    const task = compile(patterns.task);
    const server = compile(patterns.server);
    const segments = shellCode(command)
        .replace(/\d*[<>]&\d*-?|&>>?/g, ' ')
        .split(/&&|\|\||[;|&\n]/)
        .map((s) => s.trim())
        .filter(Boolean);
    let kind = null;
    let stray = null;
    for (const segment of segments) {
        if (task.some((re) => re.test(segment))) kind = 'task';
        else if (server.some((re) => re.test(segment))) kind = kind || 'server';
        else {
            const word = segment.replace(new RegExp(`^${PREFIX}`), '').split(/\s+/)[0];
            if (!FILTERS.includes(path.basename(word)) && stray === null) stray = segment;
        }
    }
    return { kind, stray };
}

// The hook's answer to one PreToolUse event, or null to let the call through untouched.
function decide(input, cfg = agentq.settings()) {
    const toolInput = input.tool_input || {};
    const command = toolInput.command || '';
    if (!cfg.platform) return null;
    if (/(?:^|[\s;&|(])\S*agentq(?:\.js)?'?\s+(?:run|check|status)\b/.test(shellCode(command))) return null;
    const { kind, stray } = classify(command, cfg.patterns || {});
    if (!kind) return null;
    if (stray !== null) {
        // An `export` would not outlive a separate call: its variables belong inline, before the command.
        const advice = /^export\s/.test(stray)
            ? `Put the variables inline instead, before the command: "${stray.replace(/^export\s+/, '').slice(0, 60)} <command>".`
            : `Run "${stray.slice(0, 80)}" in a separate call.`;
        return {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: `agentq queues this heavy command, so its command line may only add cd, output filters (${FILTERS.join(', ')}) and VAR=value prefixes. ${advice}`,
        };
    }
    const session = input.session_id ? ` --session ${quote(input.session_id)}` : '';
    const updatedInput = { ...toolInput, command: `${quote(process.execPath)} ${quote(BIN)} run --kind ${kind}${session} -- ${quote(command)}` };
    if (!toolInput.run_in_background) {
        const verdict = agentq.wouldStart(cfg, { kind, key: agentq.keyOf(command), session: input.session_id || null });
        if (!verdict.ok) {
            updatedInput.run_in_background = true;
            updatedInput.description = `${toolInput.description || 'Heavy command'} (queued by agentq)`;
        }
    }
    return { hookEventName: 'PreToolUse', updatedInput };
}

// Reads the event on stdin, writes the answer on stdout. A broken hook must never block the agent: on any error the
// command runs unqueued.
function main(stdin) {
    try {
        const output = decide(JSON.parse(stdin || '{}'));
        if (output) process.stdout.write(JSON.stringify({ hookSpecificOutput: output }));
    } catch (error) {
        process.stderr.write(`agentq hook: ${error.message}\n`);
    }
}

module.exports = { classify, shellCode, decide, main, FILTERS };
