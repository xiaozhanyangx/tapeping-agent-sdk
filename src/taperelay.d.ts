declare module '@taperelay/client' {
  export interface SelfIdentity {
    account: string;
    privateKey: Uint8Array;
  }
  export interface SelfAuth {
    account: string;
    sign: (digest: Uint8Array, typedData?: unknown) => Promise<string>;
    delegationHeader: null;
  }
  export interface EncKeyPair {
    publicKey: Uint8Array;
    secretKey: Uint8Array;
  }
  export interface OpenedNoticeEvent {
    id: string;
    from: string;
    to: string;
    createdAt: number;
    message?: Uint8Array;
    text?: string | null;
  }
  export function newSelfIdentity(opts: { host: string; privateKey?: Uint8Array }): SelfIdentity;
  export function selfAuth(privateKey: Uint8Array, host: string): SelfAuth;
  export function nodeOf(account: string): string;
  export function serverUrl(server: string): string;
  export function signedHeaders(
    auth: SelfAuth,
    opts: {
      server: string;
      method: string;
      path: string;
      query?: string;
      body?: Uint8Array;
      now: number;
    }
  ): Promise<Record<string, string>>;
  export function openSelfNotice(
    item: unknown,
    keyPair: EncKeyPair,
    opts?: { me?: string | null; as?: 'recipient' | 'sender' }
  ): ({ ok: true } & OpenedNoticeEvent) | { ok: false; reason: string };
  export function generateKeyPair(): EncKeyPair;
  export function hex(bytes: Uint8Array): string;
  export function fromHex(str: string): Uint8Array;
  export function publishSelfKey(
    http: typeof fetch,
    auth: SelfAuth,
    publicKey: Uint8Array,
    opts: { now: number }
  ): Promise<{ createdAt: number }>;
  export function fetchSelfKey(
    http: typeof fetch,
    account: string
  ): Promise<{ key: Uint8Array; createdAt: number }>;
  export function updateSenders(
    http: typeof fetch,
    auth: SelfAuth,
    opts: { allow?: string[]; deny?: string[]; block?: string[]; unblock?: string[]; now: number }
  ): Promise<unknown>;
  export function makeSelfNotice(opts: {
    from: string;
    to: string;
    message: string | Uint8Array;
    recipientKey: Uint8Array;
    ownKey: Uint8Array;
    createdAt: number;
  }): unknown;
  export function signSelfNotice(
    auth: SelfAuth,
    notice: unknown
  ): Promise<{ id: string; notice: unknown; body: string }>;
  export function submitSelfNotice(
    http: typeof fetch,
    auth: SelfAuth,
    signed: { id: string; body: string },
    opts: { now: number }
  ): Promise<{ id: string; server: string }>;
  export function subscribeNotices(
    http: typeof fetch,
    auth: SelfAuth,
    opts: {
      keyPair: EncKeyPair;
      now: () => number;
      onNotice: (notice: OpenedNoticeEvent) => void;
      onError?: (err: { status?: number; message?: string }) => void;
    }
  ): () => void;
  export const createClient: ((opts: { fetch: typeof fetch }) => unknown) | undefined;
  export const readEncryptedFile:
    | ((
        client: unknown,
        servers: string[],
        envelopeSha: string,
        keyPairs: EncKeyPair[]
      ) => Promise<{ bytes: Uint8Array; manifest?: { contentType?: string } }>)
    | undefined;
}
