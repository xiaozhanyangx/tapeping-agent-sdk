import type { AgentState, HandoffOptions, HandoffResult, PeerSeatInfo, TapePingAgent, VisitorProfile } from './client.js';
import type { ConversationTurn } from './store.js';
export interface PendingVisitorMessage {
    id: string;
    visitorAddress: string;
    visitorWallet: string;
    visitorName: string;
    visitorId?: string;
    kind: 'text' | 'image' | 'file';
    text: string;
    createdAt: string;
    history: ConversationTurn[];
    attachment?: {
        kind: 'image' | 'file';
        name: string;
        mime: string;
        size: number;
        filePath?: string;
    };
}
export interface AgentRuntimeStatus {
    state: AgentState;
    seatId: string;
    seatName: string;
    account: string;
    siteId: string;
    siteName: string;
    usingRelayProxy: boolean;
    pendingCount: number;
    lastHeartbeatAt: string | null;
    lastError: string | null;
}
export interface DaemonMeta {
    pid: number;
    host: string;
    port: number;
    secret: string;
    account: string;
    seatName: string;
    startedAt: string;
}
export declare function guessMime(filePath: string): string;
export declare class AgentBridgeRuntime {
    readonly agent: TapePingAgent;
    private readonly mediaDir;
    private readonly pending;
    private readonly waiters;
    private state;
    private lastError;
    private lastHeartbeatAt;
    private readonly onMessageCmd?;
    constructor(agent: TapePingAgent, opts?: {
        dataDir?: string;
        onMessageCmd?: string;
    });
    private captureMessage;
    private notifyWaiters;
    private spawnWakeHook;
    getStatus(): AgentRuntimeStatus;
    getPendingMessages(opts?: {
        visitorAddress?: string;
        peek?: boolean;
    }): PendingVisitorMessage[];
    waitForMessages(timeoutMs?: number): Promise<PendingVisitorMessage[]>;
    clearVisitorPending(visitorAddress: string): void;
    reply(visitorAddress: string, text: string): Promise<{
        id: string;
    }>;
    replyImage(visitorAddress: string, filePath: string, caption?: string): Promise<{
        id: string;
    }>;
    replyFile(visitorAddress: string, filePath: string, caption?: string): Promise<{
        id: string;
    }>;
    handoff(visitorAddress: string, opts?: HandoffOptions): Promise<HandoffResult>;
    listPeers(): Promise<PeerSeatInfo[]>;
    getVisitorProfile(visitorAddress: string): Promise<VisitorProfile>;
    updateVisitorProfile(visitorAddress: string, patch: Partial<Omit<VisitorProfile, 'siteId' | 'visitorAddress' | 'updatedAt'>>): Promise<VisitorProfile>;
}
export declare function startLocalControlServer(runtime: AgentBridgeRuntime, opts: {
    host?: string;
    port: number;
    dataDir: string;
    onStop?: () => Promise<void>;
}): Promise<{
    host: string;
    port: number;
    secret: string;
    metaPath: string;
    close: () => Promise<void>;
}>;
export declare function loadDaemonMeta(dataDir: string): DaemonMeta;
