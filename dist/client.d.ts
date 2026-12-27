import { type AgentStateStore, type ConversationTurn } from './store.js';
export type AgentState = 'idle' | 'connecting' | 'online' | 'reconnecting' | 'offline';
export interface SeatIdentity {
    account: string;
    host: string;
    signPrivateKeyHex: string;
    encPublicKeyHex: string;
    encSecretKeyHex: string;
    inviteToken: string;
    keyPublished?: boolean;
    allowedVisitors?: string[];
}
export interface SeatInfo {
    id: string;
    siteId: string;
    agentId: string;
    username: string;
    displayName: string;
    relayAccount: string;
    status: 'online' | 'busy' | 'offline';
}
export interface SiteInfo {
    id: string;
    siteKey: string;
    name: string;
}
export interface PeerSeatInfo {
    id: string;
    displayName: string;
    relayAccount: string;
    status: 'online' | 'busy' | 'offline';
}
export interface VisitorProfile {
    siteId: string;
    visitorAddress: string;
    displayName: string;
    tags: string[];
    notes: string;
    pageUrl: string;
    userAgent: string;
    customFields: Record<string, string>;
    updatedAt: string | null;
}
export interface AgentAttachment {
    kind: 'image' | 'file';
    name: string;
    mime: string;
    size: number;
    width?: number;
    height?: number;
    ref?: string;
    bytes: Uint8Array | null;
    toBase64(): string | null;
    toDataUrl(): string | null;
}
export interface MediaSendInput {
    bytes: Uint8Array | Buffer;
    filename: string;
    mime: string;
    kind?: 'image' | 'file';
    text?: string;
    width?: number;
    height?: number;
}
export interface HandoffOptions {
    toSeatId?: string;
    note?: string;
    notifyVisitor?: string;
    muteMs?: number;
    context?: ConversationTurn[];
}
export interface HandoffResult {
    transferId: string;
    targetSeat: {
        id: string;
        displayName: string;
        relayAccount: string;
        status: string;
    };
}
export interface AgentMessageContext {
    id: string;
    visitorAddress: string;
    visitorWallet: string;
    visitorName: string;
    visitorId?: string;
    kind: 'text' | 'image' | 'file';
    text: string;
    attachment?: AgentAttachment;
    createdAt: Date;
    isHistory: boolean;
    history: ConversationTurn[];
    reply(text: string): Promise<{
        id: string;
    }>;
    replyImage(input: Omit<MediaSendInput, 'kind'>): Promise<{
        id: string;
    }>;
    replyFile(input: Omit<MediaSendInput, 'kind'>): Promise<{
        id: string;
    }>;
    handoff(options?: HandoffOptions): Promise<HandoffResult>;
    mute(durationMs?: number): void;
    getVisitorProfile(): Promise<VisitorProfile>;
    updateVisitorProfile(patch: Partial<Omit<VisitorProfile, 'siteId' | 'visitorAddress' | 'updatedAt'>>): Promise<VisitorProfile>;
}
export interface VisitorJoinContext {
    visitorAddress: string;
    visitorWallet: string;
    visitorName: string;
    isHistory: boolean;
    sendText(text: string): Promise<{
        id: string;
    }>;
}
export interface AgentCommonOptions {
    baseUrl?: string;
    store?: AgentStateStore;
    fetchImpl?: typeof fetch;
    /** Heartbeat interval in seconds (default: 30) */
    heartbeatIntervalSec?: number;
    /** Server-side auto-offline TTL if heartbeat stops (default: 90, clamped 30..600) */
    heartbeatTtlSec?: number;
    /** Skip invoking onMessage for offline backlog older than this (default: 600s = 10 min) */
    maxOfflineAgeSec?: number;
    /** Automatically mark processed inbox notices read on relay (default: true) */
    autoMarkRead?: boolean;
    /** Automatically send status=offline on SIGINT/SIGTERM (default: true) */
    autoOfflineOnExit?: boolean;
    /** Max conversation turns retained per visitor for context & handoff (default: 20) */
    maxHistoryPerVisitor?: number;
    /** Custom display name used in TapeTape message envelopes (defaults to seat.displayName) */
    displayName?: string;
    /** Disable automatic read receipts (default: true = send read receipts) */
    sendReadReceipts?: boolean;
    /** Route TapeRelay traffic through `${baseUrl}/api/relay-proxy/:host/*` (default: 'auto') */
    relayProxy?: 'auto' | 'always' | 'never';
    /** Periodic inbox catch-up poll interval in seconds (default: 15, 0 to disable) */
    inboxPollIntervalSec?: number;
}
export interface AgentConnectOptions extends AgentCommonOptions {
    token: string;
}
export interface AgentLoginOptions extends AgentCommonOptions {
    username: string;
    password: string;
}
export declare class TapePingAgent {
    readonly seat: SeatInfo;
    readonly site: SiteInfo;
    readonly account: string;
    private readonly baseUrl;
    private readonly token;
    private readonly identity;
    private readonly auth;
    private readonly encKeyPair;
    private readonly http;
    private readonly store;
    private readonly state;
    private readonly reassembler;
    private readonly visitorKeys;
    private readonly seenSet;
    private readonly pendingReadIds;
    private readonly heartbeatIntervalSec;
    private readonly heartbeatTtlSec;
    private readonly maxOfflineAgeSec;
    private readonly autoMarkRead;
    private readonly autoOfflineOnExit;
    private readonly maxHistoryPerVisitor;
    private readonly displayName;
    private readonly sendReadReceipts;
    private readonly relayProxyMode;
    private useRelayProxyFallback;
    private readonly inboxPollIntervalSec;
    private messageHandler;
    private joinHandler;
    private errorHandler;
    private stateHandler;
    private stopSub;
    private heartbeatTimer;
    private inboxPollTimer;
    private pullingInbox;
    private flushReadTimer;
    private processChain;
    private running;
    private disposed;
    private signalBound;
    private readonly onSignal;
    private constructor();
    /** Whether TapeRelay traffic is currently routed via `${baseUrl}/api/relay-proxy`. */
    get usingRelayProxy(): boolean;
    private toRelayProxyUrl;
    private readonly relayHttp;
    /** Connect using a long-lived Seat API Token (`tp_seat_...`). */
    static connect(options: AgentConnectOptions): Promise<TapePingAgent>;
    /** Connect using a seat username & password (issues a 7-day JWT). */
    static login(options: AgentLoginOptions): Promise<TapePingAgent>;
    onMessage(handler: (ctx: AgentMessageContext) => unknown | Promise<unknown>): this;
    onVisitorJoin(handler: (ctx: VisitorJoinContext) => unknown | Promise<unknown>): this;
    onError(handler: (err: Error) => void): this;
    onStateChange(handler: (state: AgentState, detail?: string) => void): this;
    private emitState;
    private emitError;
    private persistState;
    private recordTurn;
    private getHistory;
    isVisitorMuted(visitorAddress: string): boolean;
    muteVisitor(visitorAddress: string, durationMs?: number): void;
    resumeVisitor(visitorAddress: string): void;
    private apiRequest;
    sendHeartbeat(status?: 'online' | 'busy' | 'offline'): Promise<void>;
    setStatus(status: 'online' | 'busy' | 'offline'): Promise<void>;
    listPeers(): Promise<PeerSeatInfo[]>;
    getVisitorProfile(visitorAddress: string): Promise<VisitorProfile>;
    updateVisitorProfile(visitorAddress: string, patch: Partial<Omit<VisitorProfile, 'siteId' | 'visitorAddress' | 'updatedAt'>>): Promise<VisitorProfile>;
    handoff(visitorAddress: string, options?: HandoffOptions & {
        visitorName?: string;
        visitorId?: string;
    }): Promise<HandoffResult>;
    private ensureKeyPublished;
    private ensureVisitorKey;
    private allowVisitor;
    private submitEnvelope;
    sendText(visitorAddress: string, text: string, opts?: {
        replyToId?: string;
    }): Promise<{
        id: string;
    }>;
    sendMedia(visitorAddress: string, input: MediaSendInput, opts?: {
        replyToId?: string;
    }): Promise<{
        id: string;
    }>;
    private relayCall;
    private scheduleMarkRead;
    private pendingReadTimerActive;
    private flushMarkRead;
    private pullUnread;
    private enqueueNotice;
    private decryptRemoteRef;
    private makeAttachment;
    private handleNotice;
    start(): Promise<void>;
    stop(opts?: {
        setOffline?: boolean;
    }): Promise<void>;
}
