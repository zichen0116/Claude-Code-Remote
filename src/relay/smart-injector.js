#!/usr/bin/env node

/**
 * Smart Command Injector - Cross-platform fallback injection methods
 *
 * Used only when both PTY bridge and tmux injection are unavailable.
 * Copies the command to the system clipboard and shows a notification
 * asking the user to paste it manually.  Never throws unhandled errors.
 */

const { exec, spawn } = require('child_process');
const fs   = require('fs');
const path = require('path');
const os   = require('os');

const PLATFORM = process.platform; // 'win32' | 'darwin' | 'linux'

class SmartInjector {
    constructor(logger) {
        this.log = logger || console;
        this.tempDir = path.join(__dirname, '../temp');
        this._ensureTempDir();
    }

    _ensureTempDir() {
        if (!fs.existsSync(this.tempDir)) {
            fs.mkdirSync(this.tempDir, { recursive: true });
        }
    }

    /**
     * Best-effort injection.  Copies command to clipboard and shows a
     * system notification.  Returns true if clipboard copy succeeded.
     */
    async injectCommand(token, command) {
        this.log.info({ command: command.slice(0, 80) }, 'SmartInjector fallback: copying to clipboard');

        const copied = await this._copyToClipboard(command);

        if (copied) {
            this.log.info('Command copied to clipboard — please paste (Ctrl+V / Cmd+V) in Claude Code');
            await this._notify(
                'Claude-Code-Remote',
                `Command copied to clipboard — paste it in Claude Code\n${command.slice(0, 60)}`
            );
            return true;
        }

        this.log.warn('Clipboard copy failed — command written to temp file');
        return this._writeToTempFile(token, command);
    }

    // ─── Clipboard ────────────────────────────────────────────────────────────

    async _copyToClipboard(text) {
        return new Promise((resolve) => {
            try {
                if (PLATFORM === 'win32') {
                    // Windows: pipe to clip.exe
                    const child = spawn('clip', [], { stdio: ['pipe', 'ignore', 'ignore'], shell: false });
                    child.stdin.on('error', () => resolve(false));
                    child.on('error', () => resolve(false));
                    child.on('close', (code) => resolve(code === 0));
                    child.stdin.write(text, 'utf8');
                    child.stdin.end();

                } else if (PLATFORM === 'darwin') {
                    // macOS: pbcopy
                    const child = spawn('pbcopy', [], { stdio: ['pipe', 'ignore', 'ignore'] });
                    child.stdin.on('error', () => resolve(false));
                    child.on('error', () => resolve(false));
                    child.on('close', (code) => resolve(code === 0));
                    child.stdin.write(text, 'utf8');
                    child.stdin.end();

                } else {
                    // Linux: try xclip, fall back to xsel
                    const child = spawn('xclip', ['-selection', 'clipboard'], {
                        stdio: ['pipe', 'ignore', 'ignore'],
                    });
                    child.stdin.on('error', () => {
                        // try xsel
                        const sel = spawn('xsel', ['--clipboard', '--input'], {
                            stdio: ['pipe', 'ignore', 'ignore'],
                        });
                        sel.stdin.on('error', () => resolve(false));
                        sel.on('error', () => resolve(false));
                        sel.on('close', (c) => resolve(c === 0));
                        sel.stdin.write(text, 'utf8');
                        sel.stdin.end();
                    });
                    child.on('error', () => resolve(false));
                    child.on('close', (code) => resolve(code === 0));
                    child.stdin.write(text, 'utf8');
                    child.stdin.end();
                }
            } catch (err) {
                this.log.warn({ err: err.message }, 'Clipboard copy exception');
                resolve(false);
            }
        });
    }

    // ─── System notifications ─────────────────────────────────────────────────

    async _notify(title, message) {
        return new Promise((resolve) => {
            try {
                if (PLATFORM === 'win32') {
                    // PowerShell toast notification
                    const safeTitle   = title.replace(/'/g, "''").replace(/`/g, '``');
                    const safeMessage = message.replace(/'/g, "''").replace(/`/g, '``');
                    const ps = [
                        "[Windows.UI.Notifications.ToastNotificationManager,",
                        " Windows.UI.Notifications, ContentType=WindowsRuntime] | Out-Null;",
                        "$t = [Windows.UI.Notifications.ToastNotificationManager]::",
                        "GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02);",
                        `$t.GetElementsByTagName('text')[0].InnerText = '${safeTitle}';`,
                        `$t.GetElementsByTagName('text')[1].InnerText = '${safeMessage}';`,
                        "$n = [Windows.UI.Notifications.ToastNotification]::new($t);",
                        "[Windows.UI.Notifications.ToastNotificationManager]::",
                        "CreateToastNotifier('Claude-Code-Remote').Show($n)",
                    ].join('');
                    exec(`powershell.exe -NoProfile -NonInteractive -Command "${ps}"`,
                        { timeout: 5000 }, () => resolve());

                } else if (PLATFORM === 'darwin') {
                    const safe = message.replace(/"/g, '\\"');
                    const t    = title.replace(/"/g, '\\"');
                    exec(`osascript -e 'display notification "${safe}" with title "${t}" sound name "Ping"'`,
                        { timeout: 5000 }, () => resolve());

                } else {
                    // Linux: notify-send
                    exec(`notify-send "${title.replace(/"/g, '\\"')}" "${message.replace(/"/g, '\\"')}"`,
                        { timeout: 5000 }, () => resolve());
                }
            } catch (_) {
                resolve(); // notification is best-effort
            }
        });
    }

    // ─── Last-resort: write to temp file ─────────────────────────────────────

    _writeToTempFile(token, command) {
        try {
            const filePath = path.join(this.tempDir, `command-${token}.txt`);
            fs.writeFileSync(filePath, command, 'utf8');
            this.log.info({ filePath }, 'Command written to temp file — copy contents manually');
            return true;
        } catch (err) {
            this.log.error({ err: err.message }, 'Failed to write temp file');
            return false;
        }
    }

    // ─── Cleanup old temp files ───────────────────────────────────────────────

    cleanup() {
        try {
            if (!fs.existsSync(this.tempDir)) return;
            const now  = Date.now();
            const hour = 60 * 60 * 1000;
            for (const file of fs.readdirSync(this.tempDir)) {
                const fp  = path.join(this.tempDir, file);
                const age = now - fs.statSync(fp).mtime.getTime();
                if (age > hour) fs.unlinkSync(fp);
            }
        } catch (err) {
            this.log.warn({ err: err.message }, 'Cleanup error');
        }
    }
}

module.exports = SmartInjector;
