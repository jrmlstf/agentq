'use strict';
// agentq's status bar gauge: the free memory against agentq's reserve, the running and waiting jobs, and in the
// tooltip why jobs wait and who holds the memory. Fed by `agentq status --json`; read-only. See view.js.
const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { summarize, sessionNames } = require('./view');

const POLL_MS = 5000;
// The free memory's colour: green with room for a new job, amber when one would wait, red under the reserve.
const LEVEL_COLORS = { ok: 'charts.green', warning: 'charts.yellow', error: 'charts.red' };
const expand = (p) => (p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p);
const setting = (key) => vscode.workspace.getConfiguration('agentq').get(key);

// The agentq script: the `agentq.path` setting, else where `agentq install` recorded it.
function findScript(state) {
    const configured = setting('path');
    if (configured) return expand(configured);
    try {
        return JSON.parse(fs.readFileSync(path.join(state, 'install.json'), 'utf8')).script;
    } catch {
        return null;
    }
}

function activate(context) {
    const channel = vscode.window.createOutputChannel('agentq');
    const log = (line) => channel.appendLine(`${new Date().toISOString()} ${line}`);
    const state = expand(setting('stateFolder') || '~/.cache/agentq');
    const script = findScript(state);
    if (!script || !fs.existsSync(script)) {
        log(`agentq not found (${script || 'run agentq install, or set agentq.path'}): gauge hidden`);
        context.subscriptions.push(channel);
        return;
    }
    const item = vscode.window.createStatusBarItem('agentq.gauge', vscode.StatusBarAlignment.Left, 100);
    item.name = vscode.l10n.t('Free memory (agentq)');
    item.command = 'agentq.refresh';
    // Just right of the memory: a lower priority sits further right on the left side.
    const queue = vscode.window.createStatusBarItem('agentq.queue', vscode.StatusBarAlignment.Left, 99.9);
    queue.name = vscode.l10n.t('agentq queue');
    queue.command = 'agentq.refresh';
    let busy = false;
    let lastError = '';
    let shownTooltip = null;
    let shownLevel = null;
    const refresh = () => {
        if (busy) return;
        busy = true;
        // VS Code's own runtime runs the script as Node, so the gauge needs no node on the PATH.
        const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', AGENTQ_HOME: state };
        execFile(process.execPath, [script, 'status', '--json'], { timeout: 10_000, env }, (err, stdout) => {
            busy = false;
            try {
                if (err) throw err;
                const view = summarize(JSON.parse(stdout), sessionNames(os.homedir()), Date.now(), {
                    language: vscode.env.language,
                    worktreeFolders: setting('worktreeFolders'),
                });
                // Assign only what changed: each assignment sends the item to VS Code again, and a changed tooltip
                // redraws while open.
                if (item.text !== view.text) item.text = view.text;
                if (queue.text !== view.queueText) queue.text = view.queueText;
                if (shownTooltip !== view.tooltip) {
                    shownTooltip = view.tooltip;
                    item.tooltip = queue.tooltip = new vscode.MarkdownString(view.tooltip, true);
                }
                if (shownLevel !== view.level) {
                    shownLevel = view.level;
                    item.color = new vscode.ThemeColor(LEVEL_COLORS[view.level]);
                }
                item.show();
                if (view.queueText) queue.show();
                else queue.hide();
                lastError = '';
            } catch (error) {
                if (String(error) !== lastError) log(`agentq status failed: ${error}`);
                lastError = String(error);
                item.hide();
                queue.hide();
            }
        });
    };
    let watcher = null;
    try {
        let pending = null;
        fs.mkdirSync(path.join(state, 'queue'), { recursive: true });
        watcher = fs.watch(path.join(state, 'queue'), () => {
            clearTimeout(pending);
            pending = setTimeout(refresh, 300);
        });
    } catch {}
    const timer = setInterval(refresh, POLL_MS);
    refresh();
    context.subscriptions.push(channel, item, queue, vscode.commands.registerCommand('agentq.refresh', refresh), {
        dispose: () => (clearInterval(timer), watcher?.close()),
    });
    log(`activated, agentq ${script}`);
}

function deactivate() {}

module.exports = { activate, deactivate };
