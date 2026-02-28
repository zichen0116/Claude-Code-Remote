#!/usr/bin/env node

/**
 * Claude-Code-Remote PTY Bridge Client
 *
 * Runs Claude Code inside a node-pty pseudo-terminal and connects to the
 * relay:pty bridge server.  When the relay receives an email command it
 * forwards it here, and this process writes it directly to the PTY stdin.
 *
 * Usage (from any project directory):
 *   node /path/to/Claude-Code-Remote/bridge-client.js
 *   node /path/to/Claude-Code-Remote/bridge-client.js --dangerously-skip-permissions
 *
 * Environment variables (loaded from Claude-Code-Remote/.env):
 *   BRIDGE_PORT   Port to connect to relay server (default 7878)
 *   BRIDGE_HOST   Host to connect to (default 127.0.0.1)
 *   CLAUDE_CLI_PATH  Path to the claude CLI (default "claude")
 */

const path = require('path');
const fs = require('fs');
const net = require('net');

// Load .env from the Claude-Code-Remote project directory (same dir as this script)
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
    require('dotenv').config({ path: envPath });
}

// Dynamic require for node-pty - must be installed in Claude-Code-Remote
let pty;
try {
    pty = require(path.join(__dirname, 'node_modules', 'node-pty'));
} catch (e) {
    try {
        pty = require('node-pty');
    } catch (e2) {
        console.error('[bridge-client] node-pty not found. Run: npm install in Claude-Code-Remote directory.');
        process.exit(1);
    }
}

const BRIDGE_HOST = process.env.BRIDGE_HOST || '127.0.0.1';
const BRIDGE_PORT = parseInt(process.env.BRIDGE_PORT) || 7878;
const CLAUDE_CMD  = process.env.CLAUDE_CLI_PATH || 'claude';

// Pass through any extra CLI args to claude (e.g. --dangerously-skip-permissions)
const claudeArgs = process.argv.slice(2);

// ─── Spawn Claude Code in a PTY ──────────────────────────────────────────────

const shell = process.platform === 'win32' ? 'cmd.exe' : 'bash';

let ptyProcess;
try {
    ptyProcess = pty.spawn(CLAUDE_CMD, claudeArgs, {
        name: 'xterm-256color',
        cols:  process.stdout.columns  || 220,
        rows:  process.stdout.rows     || 50,
        cwd:   process.cwd(),
        env:   process.env,
    });
} catch (err) {
    console.error(`[bridge-client] Failed to spawn "${CLAUDE_CMD}": ${err.message}`);
    console.error('Make sure "claude" is installed and in your PATH, or set CLAUDE_CLI_PATH in .env');
    process.exit(1);
}

// PTY → terminal
ptyProcess.onData((data) => {
    process.stdout.write(data);
});

ptyProcess.onExit(({ exitCode }) => {
    console.log(`\n[bridge-client] Claude exited (code ${exitCode})`);
    process.exit(exitCode || 0);
});

// Terminal → PTY (user typing)
if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
}
process.stdin.resume();
process.stdin.on('data', (data) => {
    ptyProcess.write(data.toString());
});

// Resize propagation
process.stdout.on('resize', () => {
    ptyProcess.resize(process.stdout.columns || 220, process.stdout.rows || 50);
});

// ─── Connect to relay bridge server ──────────────────────────────────────────

let socket = null;
let socketBuffer = '';
let reconnectTimer = null;
let shuttingDown = false;

function connect() {
    if (shuttingDown) return;

    socket = net.createConnection({ host: BRIDGE_HOST, port: BRIDGE_PORT }, () => {
        console.log(`\r[bridge-client] Connected to relay bridge at ${BRIDGE_HOST}:${BRIDGE_PORT}`);

        // Register this bridge with our cwd so the relay can match by session
        send({ type: 'register', cwd: process.cwd(), pid: process.pid });

        // Clear reconnect timer on successful connect
        if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }
    });

    socket.setEncoding('utf8');

    socket.on('data', (chunk) => {
        socketBuffer += chunk;
        const lines = socketBuffer.split('\n');
        socketBuffer = lines.pop();
        for (const line of lines) {
            if (!line.trim()) continue;
            try {
                handleRelayMessage(JSON.parse(line));
            } catch (e) {
                // ignore malformed
            }
        }
    });

    socket.on('error', (err) => {
        if (err.code === 'ECONNREFUSED') {
            process.stderr.write(
                `\r[bridge-client] Relay not running on port ${BRIDGE_PORT} — will retry every 5 s\r\n`
            );
        } else {
            process.stderr.write(`\r[bridge-client] Socket error: ${err.message}\r\n`);
        }
    });

    socket.on('close', () => {
        if (!shuttingDown) {
            reconnectTimer = setTimeout(connect, 5000);
        }
    });
}

function send(obj) {
    try {
        if (socket && !socket.destroyed) {
            socket.write(JSON.stringify(obj) + '\n');
        }
    } catch (e) {
        // ignore
    }
}

function handleRelayMessage(msg) {
    if (msg.type === 'registered') {
        // Server confirmed registration
        return;
    }

    if (msg.type === 'command') {
        const command = msg.data || '';
        // Write command text + Enter to PTY stdin
        ptyProcess.write(command.endsWith('\n') ? command : command + '\r');
        // Acknowledge
        send({ type: 'ack', id: msg.id });
    }
}

// Start connecting (relay may not be running yet — that's OK, we retry)
connect();

// ─── Graceful shutdown ────────────────────────────────────────────────────────

function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    if (socket) socket.destroy();
    try { ptyProcess.kill(); } catch (_) {}
    process.exit(0);
}

process.on('SIGINT',  shutdown);
process.on('SIGTERM', shutdown);
process.on('exit',    shutdown);
