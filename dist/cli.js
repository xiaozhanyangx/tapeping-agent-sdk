#!/usr/bin/env node
import { join } from 'node:path';
import { AgentBridgeRuntime, loadDaemonMeta, startLocalControlServer } from './bridge.js';
import { TapePingAgent } from './client.js';
import { runMcpStdioServer } from './mcp.js';
import { FileStateStore } from './store.js';
function parseFlags(args) {
    const flags = {};
    const positional = [];
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg.startsWith('--')) {
            const key = arg.slice(2);
            const next = args[i + 1];
            if (next && !next.startsWith('--')) {
                flags[key] = next;
                i++;
            }
            else {
                flags[key] = 'true';
            }
        }
        else {
            positional.push(arg);
        }
    }
    return { flags, positional };
}
async function daemonCall(dataDir, method, path, body) {
    const meta = loadDaemonMeta(dataDir);
    const res = await fetch(`http://${meta.host}:${meta.port}${path}`, {
        method,
        headers: {
            Authorization: `Bearer ${meta.secret}`,
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (!res.ok) {
        throw new Error(`Daemon HTTP ${res.status}: ${text}`);
    }
    console.log(text);
}
async function connectRuntime(flags) {
    const token = flags.token || process.env.TAPEPING_SEAT_TOKEN || '';
    if (!token) {
        throw new Error('Missing TAPEPING_SEAT_TOKEN environment variable (or --token flag).');
    }
    const baseUrl = flags.url || process.env.TAPEPING_URL || 'https://tapeping.com';
    const dataDir = flags['data-dir'] || process.env.TAPEPING_DATA_DIR || './.data';
    const rawProxy = (flags['relay-proxy'] || process.env.TAPEPING_RELAY_PROXY || 'auto').toLowerCase();
    const relayProxy = rawProxy === 'always' || rawProxy === 'never' ? rawProxy : 'auto';
    const onMessageCmd = flags['on-message-cmd'] || process.env.TAPEPING_ON_MESSAGE_CMD;
    const agent = await TapePingAgent.connect({
        baseUrl,
        token,
        store: new FileStateStore(join(dataDir, 'agent-state.json')),
        relayProxy,
        heartbeatIntervalSec: Number(process.env.TAPEPING_HEARTBEAT_SEC || 30),
        heartbeatTtlSec: Number(process.env.TAPEPING_HEARTBEAT_TTL_SEC || 90),
        maxOfflineAgeSec: Number(process.env.TAPEPING_MAX_OFFLINE_AGE_SEC || 600),
        autoOfflineOnExit: true,
    });
    const runtime = new AgentBridgeRuntime(agent, { dataDir, onMessageCmd });
    return { agent, runtime, dataDir };
}
function printUsage() {
    console.error(`Usage: tapeping-agent <command> [options]

Commands (NO third-party LLM API key required):
  mcp                                   Run stdio MCP Server for Claude/OpenClaw/Cursor/Agents
  daemon [--port 4399] [--data-dir dir] Run persistent E2EE seat daemon with localhost control API
  status                                Check daemon & seat online status
  inbox                                 List unread visitor messages (incl. saved screenshot filePath)
  wait [--timeout 30]                   Block until a visitor message arrives
  reply <visitorAddress> <text...>      Send E2EE text reply to visitor
  reply-image <visitor> <file> [cap...] Send E2EE image reply to visitor
  handoff <visitorAddress> [note...]    Transfer visitor to online human seat & mute AI
  peers                                 List peer seats and online statuses
  stop                                  Stop daemon and set seat offline

Env vars:
  TAPEPING_SEAT_TOKEN    Required for mcp/daemon (tp_seat_...)
  TAPEPING_URL           Default https://tapeping.com
  TAPEPING_DATA_DIR      Default ./.data
  TAPEPING_DAEMON_PORT   Default 4399
  TAPEPING_RELAY_PROXY   auto | always | never (default auto)
  TAPEPING_ON_MESSAGE_CMD Optional shell command invoked on new visitor message`);
}
async function main() {
    const [, , cmd, ...rest] = process.argv;
    const { flags, positional } = parseFlags(rest);
    const dataDir = flags['data-dir'] || process.env.TAPEPING_DATA_DIR || './.data';
    switch (cmd) {
        case 'mcp': {
            const { agent, runtime } = await connectRuntime(flags);
            agent.onError((err) => console.error(`[tapeping-agent] ${err.message}`));
            await agent.start();
            console.error(`[tapeping-agent] MCP server ready · seat=${agent.seat.displayName} proxy=${agent.usingRelayProxy}`);
            runMcpStdioServer(runtime);
            return;
        }
        case 'daemon': {
            const port = Number(flags.port || process.env.TAPEPING_DAEMON_PORT || 4399);
            const { agent, runtime } = await connectRuntime(flags);
            agent.onError((err) => console.error(`[tapeping-agent] ${err.message}`));
            await agent.start();
            const ctrl = await startLocalControlServer(runtime, {
                port,
                dataDir,
                onStop: async () => {
                    await agent.stop({ setOffline: true });
                    process.exit(0);
                },
            });
            console.log(JSON.stringify({
                ok: true,
                seat: agent.seat.displayName,
                account: agent.account,
                usingRelayProxy: agent.usingRelayProxy,
                controlUrl: `http://${ctrl.host}:${ctrl.port}`,
                metaPath: ctrl.metaPath,
            }));
            return;
        }
        case 'status':
            await daemonCall(dataDir, 'GET', '/status');
            return;
        case 'inbox':
            await daemonCall(dataDir, 'GET', '/inbox');
            return;
        case 'wait': {
            const timeoutSec = Number(flags.timeout || 30);
            await daemonCall(dataDir, 'GET', `/wait?timeoutSec=${encodeURIComponent(String(timeoutSec))}`);
            return;
        }
        case 'peers':
            await daemonCall(dataDir, 'GET', '/peers');
            return;
        case 'reply': {
            const [visitorAddress, ...textParts] = positional;
            if (!visitorAddress || !textParts.length) {
                throw new Error('Usage: tapeping-agent reply <visitorAddress> <text...>');
            }
            await daemonCall(dataDir, 'POST', '/reply', {
                visitorAddress,
                text: textParts.join(' '),
            });
            return;
        }
        case 'reply-image': {
            const [visitorAddress, filePath, ...captionParts] = positional;
            if (!visitorAddress || !filePath) {
                throw new Error('Usage: tapeping-agent reply-image <visitorAddress> <filePath> [caption...]');
            }
            await daemonCall(dataDir, 'POST', '/reply-image', {
                visitorAddress,
                filePath,
                caption: captionParts.join(' ') || undefined,
            });
            return;
        }
        case 'handoff': {
            const [visitorAddress, ...noteParts] = positional;
            if (!visitorAddress) {
                throw new Error('Usage: tapeping-agent handoff <visitorAddress> [note...]');
            }
            await daemonCall(dataDir, 'POST', '/handoff', {
                visitorAddress,
                note: noteParts.join(' ') || 'Transferred by AI Agent',
            });
            return;
        }
        case 'stop':
            await daemonCall(dataDir, 'POST', '/stop');
            return;
        default:
            printUsage();
            process.exitCode = cmd ? 1 : 0;
    }
}
main().catch((err) => {
    console.error(`[tapeping-agent] Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
});
