#!/usr/bin/env node

/**
 * PTY Bridge Server
 * TCP server that receives commands from relay-pty and forwards them
 * to connected bridge-client instances via a JSON newline protocol.
 *
 * Protocol (newline-delimited JSON):
 *   bridge → server:  {"type":"register","cwd":"/project","pid":1234}
 *   server → bridge:  {"type":"command","id":"uuid","data":"hello"}
 *   bridge → server:  {"type":"ack","id":"uuid"}
 */

const net = require('net');
const { EventEmitter } = require('events');

class PtyBridgeServer extends EventEmitter {
    constructor(logger, port) {
        super();
        this.log = logger || console;
        this.port = port || parseInt(process.env.BRIDGE_PORT) || 7878;
        this.server = null;
        // Map of cwd → Set of bridge connections
        this.bridges = new Map();
    }

    start() {
        return new Promise((resolve, reject) => {
            this.server = net.createServer((socket) => {
                this._handleConnection(socket);
            });

            this.server.on('error', (err) => {
                this.log.error({ err: err.message }, 'Bridge server error');
                reject(err);
            });

            this.server.listen(this.port, '127.0.0.1', () => {
                this.log.info({ port: this.port }, 'PTY bridge server listening');
                resolve();
            });
        });
    }

    stop() {
        if (this.server) {
            this.server.close();
            this.server = null;
        }
        this.bridges.clear();
    }

    _handleConnection(socket) {
        let buffer = '';
        let bridgeCwd = null;
        let bridgePid = null;

        this.log.info({ remote: `${socket.remoteAddress}:${socket.remotePort}` }, 'Bridge client connected');

        socket.setEncoding('utf8');

        socket.on('data', (chunk) => {
            buffer += chunk;
            const lines = buffer.split('\n');
            buffer = lines.pop(); // keep incomplete line
            for (const line of lines) {
                if (!line.trim()) continue;
                try {
                    const msg = JSON.parse(line);
                    this._handleMessage(msg, socket, (cwd, pid) => {
                        bridgeCwd = cwd;
                        bridgePid = pid;
                    });
                } catch (e) {
                    this.log.warn({ line, err: e.message }, 'Failed to parse bridge message');
                }
            }
        });

        socket.on('close', () => {
            if (bridgeCwd) {
                const set = this.bridges.get(bridgeCwd);
                if (set) {
                    set.delete(socket);
                    if (set.size === 0) this.bridges.delete(bridgeCwd);
                }
                this.log.info({ cwd: bridgeCwd, pid: bridgePid }, 'Bridge client disconnected');
            }
        });

        socket.on('error', (err) => {
            this.log.warn({ err: err.message }, 'Bridge socket error');
        });
    }

    _handleMessage(msg, socket, onRegister) {
        if (msg.type === 'register') {
            const { cwd, pid } = msg;
            if (!cwd) return;

            onRegister(cwd, pid);

            if (!this.bridges.has(cwd)) {
                this.bridges.set(cwd, new Set());
            }
            this.bridges.get(cwd).add(socket);

            this.log.info({ cwd, pid }, 'Bridge registered');
            this._send(socket, { type: 'registered', cwd });

        } else if (msg.type === 'ack') {
            this.log.debug({ id: msg.id }, 'Bridge ack received');
        }
    }

    _send(socket, obj) {
        try {
            if (!socket.destroyed) {
                socket.write(JSON.stringify(obj) + '\n');
            }
        } catch (e) {
            this.log.warn({ err: e.message }, 'Failed to send to bridge');
        }
    }

    /**
     * Inject a command into the bridge client with matching cwd.
     * Falls back to any available bridge if no exact cwd match.
     * @param {string} cwd - working directory to match
     * @param {string} command - command text to inject
     * @returns {Promise<boolean>}
     */
    async injectCommand(cwd, command) {
        // Normalise path separators for cross-platform matching
        const normalise = (p) => (p || '').replace(/\\/g, '/').toLowerCase();
        const normCwd = normalise(cwd);

        let targets = null;

        // Exact match
        for (const [key, sockets] of this.bridges) {
            if (normalise(key) === normCwd && sockets.size > 0) {
                targets = sockets;
                break;
            }
        }

        // Fallback: any connected bridge
        if (!targets && this.bridges.size > 0) {
            const [, firstSet] = this.bridges.entries().next().value;
            if (firstSet.size > 0) {
                targets = firstSet;
                this.log.warn(
                    { requestedCwd: cwd, bridges: [...this.bridges.keys()] },
                    'No exact cwd match, injecting to first available bridge'
                );
            }
        }

        if (!targets || targets.size === 0) {
            this.log.warn({ cwd }, 'No bridge clients connected');
            return false;
        }

        const id = Date.now().toString(36);
        const msg = { type: 'command', id, data: command };
        let sent = false;

        for (const socket of targets) {
            this._send(socket, msg);
            sent = true;
        }

        this.log.info({ cwd, command: command.slice(0, 60) }, 'Command sent to bridge');
        return sent;
    }

    /** How many bridge clients are currently connected */
    get connectionCount() {
        let total = 0;
        for (const set of this.bridges.values()) total += set.size;
        return total;
    }
}

module.exports = PtyBridgeServer;
