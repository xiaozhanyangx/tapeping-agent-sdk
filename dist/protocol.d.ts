export declare const TAPETAPE_VERSION = 1;
export declare const FRAME_SINGLE = 33;
export declare const FRAME_PART = 34;
export declare const FRAME_FILE = 35;
export declare const MAX_INLINE_BLOB: number;
export declare const MAX_INLINE_PLAINTEXT = 2800;
export interface TapeEnvelope {
    v: number;
    id: string;
    ts: number;
    from: string;
    name?: string;
    type: string;
    text?: string;
    token?: string;
    kind?: string;
    mime?: string;
    fname?: string;
    size?: number;
    w?: number;
    h?: number;
    ref?: string;
    reply?: string;
    targets?: string[];
    [key: string]: unknown;
}
export declare function newRandomToken(byteLen?: number): string;
export declare function normalizeAddress(raw: string): string;
export declare function extractWallet(account: string): string;
export declare function encodeInner(env: TapeEnvelope, blob?: Uint8Array): Uint8Array;
export declare function decodeInner(inner: Uint8Array): {
    env: TapeEnvelope;
    blob: Uint8Array;
} | null;
export declare function brotliPack(inner: Uint8Array): Buffer;
export declare function brotliUnpack(packed: Uint8Array): Uint8Array;
export declare function encodeFrames(env: TapeEnvelope, blob?: Uint8Array): Uint8Array[];
export type ParsedFrame = {
    kind: 'single';
    packed: Uint8Array;
} | {
    kind: 'part';
    msgId: string;
    index: number;
    total: number;
    chunk: Uint8Array;
} | {
    kind: 'file';
} | {
    kind: 'unknown';
};
export declare function parseFrame(payload: Uint8Array): ParsedFrame;
export declare class FrameReassembler {
    private readonly ttlMs;
    private pending;
    constructor(ttlMs?: number);
    decode(from: string, rawPayload: Uint8Array): {
        env: TapeEnvelope;
        blob: Uint8Array;
    } | null;
}
export declare function buildHelloEnvelope(from: string, name: string, token: string, ts?: number): TapeEnvelope;
export declare function buildHelloOkEnvelope(from: string, name: string, ts?: number): TapeEnvelope;
export declare function buildReadEnvelope(from: string, targets: string[], ts?: number): TapeEnvelope;
export declare function buildTextEnvelope(from: string, name: string, text: string, opts?: {
    reply?: string;
    ts?: number;
}): TapeEnvelope;
export declare function buildMediaEnvelope(params: {
    from: string;
    name: string;
    kind: 'image' | 'file';
    mime: string;
    fname: string;
    size: number;
    w?: number;
    h?: number;
    text?: string;
    ref?: string;
    reply?: string;
    ts?: number;
}): TapeEnvelope;
export declare function decodeFileRef(refBase64Url: string): {
    envelopes: string[];
    servers: string[];
} | null;
export declare function extractVisitorMeta(raw: string): {
    cleanText: string;
    visitorName?: string;
    visitorId?: string;
};
