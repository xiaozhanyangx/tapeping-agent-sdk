import type { AgentBridgeRuntime } from './bridge.js';
export interface JsonRpcRequest {
    jsonrpc?: string;
    id?: string | number | null;
    method: string;
    params?: Record<string, unknown>;
}
export interface JsonRpcResponse {
    jsonrpc: '2.0';
    id: string | number | null;
    result?: unknown;
    error?: {
        code: number;
        message: string;
    };
}
export declare function createMcpHandler(runtime: AgentBridgeRuntime): (req: JsonRpcRequest) => Promise<JsonRpcResponse | null>;
export declare function runMcpStdioServer(runtime: AgentBridgeRuntime): void;
