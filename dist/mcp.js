import { createInterface } from 'node:readline';
const MCP_TOOLS = [
    {
        name: 'tapeping_status',
        description: 'Get TapePing AI seat online status, relay proxy fallback state, and pending visitor message count.',
        inputSchema: { type: 'object', properties: {} },
    },
    {
        name: 'tapeping_get_pending_messages',
        description: 'List pending unread visitor messages (including saved local filePath for screenshots/attachments).',
        inputSchema: {
            type: 'object',
            properties: {
                visitorAddress: { type: 'string', description: 'Optional filter by visitor TapeRelay address.' },
            },
        },
    },
    {
        name: 'tapeping_wait_message',
        description: 'Wait up to timeoutSec seconds until at least one visitor message arrives, then return pending messages.',
        inputSchema: {
            type: 'object',
            properties: {
                timeoutSec: { type: 'number', description: 'Seconds to wait (default 25, max 120).' },
            },
        },
    },
    {
        name: 'tapeping_reply',
        description: 'Send an end-to-end encrypted text reply directly to a TapePing website visitor.',
        inputSchema: {
            type: 'object',
            required: ['visitorAddress', 'text'],
            properties: {
                visitorAddress: { type: 'string', description: 'Visitor TapeRelay address from pending messages.' },
                text: { type: 'string', description: 'Reply text to send to the visitor.' },
            },
        },
    },
    {
        name: 'tapeping_reply_image',
        description: 'Send an end-to-end encrypted image file from local disk to a TapePing website visitor.',
        inputSchema: {
            type: 'object',
            required: ['visitorAddress', 'filePath'],
            properties: {
                visitorAddress: { type: 'string' },
                filePath: { type: 'string', description: 'Absolute or relative path to image file.' },
                caption: { type: 'string', description: 'Optional caption text.' },
            },
        },
    },
    {
        name: 'tapeping_handoff',
        description: 'Transfer the visitor conversation (with context & note) to an online human seat and mute AI replies.',
        inputSchema: {
            type: 'object',
            required: ['visitorAddress'],
            properties: {
                visitorAddress: { type: 'string' },
                toSeatId: { type: 'string', description: 'Optional specific human seat ID.' },
                note: { type: 'string', description: 'Internal handoff summary note for the human agent.' },
                notifyVisitor: { type: 'string', description: 'Optional message sent to the visitor before handoff.' },
                muteMs: { type: 'number', description: 'AI mute duration in ms (default 1800000 = 30 min).' },
            },
        },
    },
    {
        name: 'tapeping_list_peers',
        description: 'List all human/AI seats on this site and their real-time heartbeat-aware online status.',
        inputSchema: { type: 'object', properties: {} },
    },
    {
        name: 'tapeping_get_visitor_profile',
        description: 'Read a visitor CRM profile (displayName, tags, internal notes).',
        inputSchema: {
            type: 'object',
            required: ['visitorAddress'],
            properties: { visitorAddress: { type: 'string' } },
        },
    },
    {
        name: 'tapeping_update_visitor_profile',
        description: 'Update a visitor CRM profile (displayName, tags, internal notes).',
        inputSchema: {
            type: 'object',
            required: ['visitorAddress'],
            properties: {
                visitorAddress: { type: 'string' },
                displayName: { type: 'string' },
                tags: { type: 'array', items: { type: 'string' } },
                notes: { type: 'string' },
            },
        },
    },
];
function toolResult(payload) {
    return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    };
}
export function createMcpHandler(runtime) {
    return async function handle(req) {
        const id = req.id ?? null;
        if (req.method === 'notifications/initialized' || req.method.startsWith('notifications/')) {
            return null;
        }
        if (req.method === 'initialize') {
            return {
                jsonrpc: '2.0',
                id,
                result: {
                    protocolVersion: '2024-11-05',
                    capabilities: { tools: {} },
                    serverInfo: {
                        name: '@tapeping/agent-sdk',
                        version: '0.2.0',
                    },
                },
            };
        }
        if (req.method === 'ping') {
            return { jsonrpc: '2.0', id, result: {} };
        }
        if (req.method === 'tools/list') {
            return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
        }
        if (req.method === 'tools/call') {
            const params = req.params || {};
            const name = String(params.name || '');
            const args = (params.arguments || {});
            try {
                switch (name) {
                    case 'tapeping_status':
                        return { jsonrpc: '2.0', id, result: toolResult(runtime.getStatus()) };
                    case 'tapeping_get_pending_messages':
                        return {
                            jsonrpc: '2.0',
                            id,
                            result: toolResult({
                                messages: runtime.getPendingMessages({
                                    visitorAddress: args.visitorAddress ? String(args.visitorAddress) : undefined,
                                }),
                            }),
                        };
                    case 'tapeping_wait_message': {
                        const timeoutSec = Number(args.timeoutSec ?? 25);
                        const messages = await runtime.waitForMessages(timeoutSec * 1000);
                        return { jsonrpc: '2.0', id, result: toolResult({ messages }) };
                    }
                    case 'tapeping_reply':
                        return {
                            jsonrpc: '2.0',
                            id,
                            result: toolResult(await runtime.reply(String(args.visitorAddress || ''), String(args.text || ''))),
                        };
                    case 'tapeping_reply_image':
                        return {
                            jsonrpc: '2.0',
                            id,
                            result: toolResult(await runtime.replyImage(String(args.visitorAddress || ''), String(args.filePath || ''), args.caption ? String(args.caption) : undefined)),
                        };
                    case 'tapeping_handoff':
                        return {
                            jsonrpc: '2.0',
                            id,
                            result: toolResult(await runtime.handoff(String(args.visitorAddress || ''), {
                                ...(args.toSeatId ? { toSeatId: String(args.toSeatId) } : {}),
                                ...(args.note ? { note: String(args.note) } : {}),
                                ...(args.notifyVisitor ? { notifyVisitor: String(args.notifyVisitor) } : {}),
                                ...(typeof args.muteMs === 'number' ? { muteMs: args.muteMs } : {}),
                            })),
                        };
                    case 'tapeping_list_peers':
                        return {
                            jsonrpc: '2.0',
                            id,
                            result: toolResult({ peers: await runtime.listPeers() }),
                        };
                    case 'tapeping_get_visitor_profile':
                        return {
                            jsonrpc: '2.0',
                            id,
                            result: toolResult({
                                profile: await runtime.getVisitorProfile(String(args.visitorAddress || '')),
                            }),
                        };
                    case 'tapeping_update_visitor_profile':
                        return {
                            jsonrpc: '2.0',
                            id,
                            result: toolResult({
                                profile: await runtime.updateVisitorProfile(String(args.visitorAddress || ''), {
                                    ...(args.displayName !== undefined ? { displayName: String(args.displayName) } : {}),
                                    ...(Array.isArray(args.tags) ? { tags: args.tags.map(String) } : {}),
                                    ...(args.notes !== undefined ? { notes: String(args.notes) } : {}),
                                }),
                            }),
                        };
                    default:
                        return {
                            jsonrpc: '2.0',
                            id,
                            error: { code: -32601, message: `Unknown tool: ${name}` },
                        };
                }
            }
            catch (err) {
                return {
                    jsonrpc: '2.0',
                    id,
                    result: {
                        isError: true,
                        content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
                    },
                };
            }
        }
        return {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: ${req.method}` },
        };
    };
}
export function runMcpStdioServer(runtime) {
    const handle = createMcpHandler(runtime);
    const rl = createInterface({ input: process.stdin, terminal: false });
    rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed)
            return;
        let req;
        try {
            req = JSON.parse(trimmed);
        }
        catch {
            process.stdout.write(JSON.stringify({
                jsonrpc: '2.0',
                id: null,
                error: { code: -32700, message: 'Parse error' },
            }) + '\n');
            return;
        }
        void handle(req).then((resp) => {
            if (resp) {
                process.stdout.write(JSON.stringify(resp) + '\n');
            }
        });
    });
    rl.on('close', () => {
        void runtime.agent.stop({ setOffline: true }).finally(() => process.exit(0));
    });
}
