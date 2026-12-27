import * as taperelayClient from '@taperelay/client';
import {
  fetchSelfKey,
  fromHex,
  makeSelfNotice,
  nodeOf,
  openSelfNotice,
  publishSelfKey,
  selfAuth,
  serverUrl,
  signedHeaders,
  signSelfNotice,
  submitSelfNotice,
  subscribeNotices,
  updateSenders,
  type OpenedNoticeEvent,
} from '@taperelay/client';
import {
  FrameReassembler,
  MAX_INLINE_BLOB,
  buildHelloOkEnvelope,
  buildMediaEnvelope,
  buildReadEnvelope,
  buildTextEnvelope,
  decodeFileRef,
  encodeFrames,
  extractVisitorMeta,
  extractWallet,
  normalizeAddress,
  type TapeEnvelope,
} from './protocol.js';
import {
  MemoryStateStore,
  type AgentPersistedState,
  type AgentStateStore,
  type ConversationTurn,
} from './store.js';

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
  reply(text: string): Promise<{ id: string }>;
  replyImage(input: Omit<MediaSendInput, 'kind'>): Promise<{ id: string }>;
  replyFile(input: Omit<MediaSendInput, 'kind'>): Promise<{ id: string }>;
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
  sendText(text: string): Promise<{ id: string }>;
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

interface SessionPayload {
  token?: string;
  seat: SeatInfo;
  deskIdentity: SeatIdentity;
  site: SiteInfo;
}

export class TapePingAgent {
  readonly seat: SeatInfo;
  readonly site: SiteInfo;
  readonly account: string;

  private readonly baseUrl: string;
  private readonly token: string;
  private readonly identity: SeatIdentity;
  private readonly auth: ReturnType<typeof selfAuth>;
  private readonly encKeyPair: { publicKey: Uint8Array; secretKey: Uint8Array };
  private readonly http: typeof fetch;
  private readonly store: AgentStateStore;
  private readonly state: AgentPersistedState;
  private readonly reassembler = new FrameReassembler();
  private readonly visitorKeys = new Map<string, { key: Uint8Array; at: number }>();
  private readonly seenSet: Set<string>;
  private readonly pendingReadIds: string[] = [];

  private readonly heartbeatIntervalSec: number;
  private readonly heartbeatTtlSec: number;
  private readonly maxOfflineAgeSec: number;
  private readonly autoMarkRead: boolean;
  private readonly autoOfflineOnExit: boolean;
  private readonly maxHistoryPerVisitor: number;
  private readonly displayName: string;
  private readonly sendReadReceipts: boolean;
  private readonly relayProxyMode: 'auto' | 'always' | 'never';
  private useRelayProxyFallback: boolean;
  private readonly inboxPollIntervalSec: number;

  private messageHandler: ((ctx: AgentMessageContext) => unknown | Promise<unknown>) | null = null;
  private joinHandler: ((ctx: VisitorJoinContext) => unknown | Promise<unknown>) | null = null;
  private errorHandler: ((err: Error) => void) | null = null;
  private stateHandler: ((state: AgentState, detail?: string) => void) | null = null;

  private stopSub: (() => void) | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private inboxPollTimer: ReturnType<typeof setInterval> | null = null;
  private pullingInbox = false;
  private flushReadTimer: ReturnType<typeof setTimeout> | null = null;
  private processChain: Promise<void> = Promise.resolve();
  private running = false;
  private disposed = false;
  private signalBound = false;
  private readonly onSignal = () => {
    void this.stop({ setOffline: true }).finally(() => process.exit(0));
  };

  private constructor(session: SessionPayload, token: string, opts: AgentCommonOptions) {
    this.baseUrl = (opts.baseUrl || 'https://tapeping.com').replace(/\/$/, '');
    this.token = token;
    this.seat = session.seat;
    this.site = session.site;
    this.identity = session.deskIdentity;
    this.http = opts.fetchImpl || globalThis.fetch;
    this.store = opts.store || new MemoryStateStore();
    this.state = this.store.load();

    // Seed pre-allowed visitors from server identity if missing locally
    for (const addr of session.deskIdentity.allowedVisitors || []) {
      const norm = normalizeAddress(addr);
      if (norm && !this.state.allowedVisitors.includes(norm)) {
        this.state.allowedVisitors.push(norm);
      }
    }
    this.seenSet = new Set(this.state.seenIds);

    this.encKeyPair = {
      publicKey: fromHex(this.identity.encPublicKeyHex),
      secretKey: fromHex(this.identity.encSecretKeyHex),
    };
    this.auth = selfAuth(fromHex(this.identity.signPrivateKeyHex), this.identity.host);
    this.account = this.auth.account;

    this.heartbeatIntervalSec = Math.max(10, opts.heartbeatIntervalSec ?? 30);
    this.heartbeatTtlSec = Math.max(30, Math.min(600, opts.heartbeatTtlSec ?? 90));
    this.maxOfflineAgeSec = Math.max(0, opts.maxOfflineAgeSec ?? 600);
    this.autoMarkRead = opts.autoMarkRead ?? true;
    this.autoOfflineOnExit = opts.autoOfflineOnExit ?? true;
    this.maxHistoryPerVisitor = Math.max(2, Math.min(40, opts.maxHistoryPerVisitor ?? 20));
    this.displayName = opts.displayName || session.seat.displayName || 'AI Support';
    this.sendReadReceipts = opts.sendReadReceipts ?? true;
    this.relayProxyMode = opts.relayProxy ?? 'auto';
    this.useRelayProxyFallback = this.relayProxyMode === 'always';
    this.inboxPollIntervalSec = Math.max(0, opts.inboxPollIntervalSec ?? 15);
  }

  /** Whether TapeRelay traffic is currently routed via `${baseUrl}/api/relay-proxy`. */
  get usingRelayProxy(): boolean {
    return this.useRelayProxyFallback;
  }

  private toRelayProxyUrl(input: string): string | null {
    try {
      const u = new URL(input);
      if (!/^[a-z0-9-]+\.taperelay\.com$/i.test(u.hostname)) return null;
      const host = u.port ? `${u.hostname}:${u.port}` : u.hostname;
      return `${this.baseUrl}/api/relay-proxy/${host}${u.pathname}${u.search}`;
    } catch {
      return null;
    }
  }

  private readonly relayHttp: typeof fetch = async (
    input: string | URL | Request,
    init?: RequestInit
  ): Promise<Response> => {
    const urlStr =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const proxyUrl = this.relayProxyMode === 'never' ? null : this.toRelayProxyUrl(urlStr);
    if (proxyUrl && this.useRelayProxyFallback) {
      return this.http(proxyUrl, init);
    }
    try {
      const res = await this.http(input, init);
      if (
        proxyUrl &&
        this.relayProxyMode === 'auto' &&
        (res.status === 407 || res.status === 502 || res.status === 503 || res.status === 504)
      ) {
        try {
          await res.body?.cancel();
        } catch {
          // ignore body cancel errors
        }
        this.useRelayProxyFallback = true;
        return this.http(proxyUrl, init);
      }
      return res;
    } catch (err) {
      if (proxyUrl && this.relayProxyMode === 'auto' && !init?.signal?.aborted) {
        this.useRelayProxyFallback = true;
        return this.http(proxyUrl, init);
      }
      throw err;
    }
  };

  /** Connect using a long-lived Seat API Token (`tp_seat_...`). */
  static async connect(options: AgentConnectOptions): Promise<TapePingAgent> {
    if (!options.token?.trim()) {
      throw new Error('TapePing seat token is required');
    }
    const baseUrl = (options.baseUrl || 'https://tapeping.com').replace(/\/$/, '');
    const http = options.fetchImpl || globalThis.fetch;
    const res = await http(`${baseUrl}/api/seat/me`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${options.token.trim()}` },
    });
    const data = (await res.json().catch(() => ({}))) as SessionPayload & { error?: string };
    if (!res.ok || !data.deskIdentity || !data.seat || !data.site) {
      throw new Error(data.error || `Failed to connect seat (HTTP ${res.status})`);
    }
    return new TapePingAgent(data, options.token.trim(), options);
  }

  /** Connect using a seat username & password (issues a 7-day JWT). */
  static async login(options: AgentLoginOptions): Promise<TapePingAgent> {
    const baseUrl = (options.baseUrl || 'https://tapeping.com').replace(/\/$/, '');
    const http = options.fetchImpl || globalThis.fetch;
    const res = await http(`${baseUrl}/api/auth/seat-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: options.username, password: options.password }),
    });
    const data = (await res.json().catch(() => ({}))) as SessionPayload & { error?: string };
    if (!res.ok || !data.token || !data.deskIdentity || !data.seat || !data.site) {
      throw new Error(data.error || `Seat login failed (HTTP ${res.status})`);
    }
    return new TapePingAgent(data, data.token, options);
  }

  onMessage(handler: (ctx: AgentMessageContext) => unknown | Promise<unknown>): this {
    this.messageHandler = handler;
    return this;
  }

  onVisitorJoin(handler: (ctx: VisitorJoinContext) => unknown | Promise<unknown>): this {
    this.joinHandler = handler;
    return this;
  }

  onError(handler: (err: Error) => void): this {
    this.errorHandler = handler;
    return this;
  }

  onStateChange(handler: (state: AgentState, detail?: string) => void): this {
    this.stateHandler = handler;
    return this;
  }

  private emitState(state: AgentState, detail?: string) {
    this.stateHandler?.(state, detail);
  }

  private emitError(err: unknown) {
    const normalized = err instanceof Error ? err : new Error(String(err));
    this.errorHandler?.(normalized);
  }

  private persistState() {
    this.store.save({
      allowedVisitors: this.state.allowedVisitors,
      seenIds: Array.from(this.seenSet).slice(-5000),
      historyByVisitor: this.state.historyByVisitor,
      mutedUntilByVisitor: this.state.mutedUntilByVisitor,
    });
  }

  private recordTurn(visitorAddress: string, turn: ConversationTurn) {
    const norm = normalizeAddress(visitorAddress);
    const list = this.state.historyByVisitor[norm] ?? [];
    list.push(turn);
    this.state.historyByVisitor[norm] = list.slice(-this.maxHistoryPerVisitor);
    this.persistState();
  }

  private getHistory(visitorAddress: string): ConversationTurn[] {
    const norm = normalizeAddress(visitorAddress);
    return [...(this.state.historyByVisitor[norm] ?? [])];
  }

  isVisitorMuted(visitorAddress: string): boolean {
    const norm = normalizeAddress(visitorAddress);
    const until = this.state.mutedUntilByVisitor[norm] ?? 0;
    if (!until) return false;
    if (Date.now() >= until) {
      delete this.state.mutedUntilByVisitor[norm];
      this.persistState();
      return false;
    }
    return true;
  }

  muteVisitor(visitorAddress: string, durationMs = 30 * 60_000): void {
    const norm = normalizeAddress(visitorAddress);
    this.state.mutedUntilByVisitor[norm] = Date.now() + Math.max(1000, durationMs);
    this.persistState();
  }

  resumeVisitor(visitorAddress: string): void {
    const norm = normalizeAddress(visitorAddress);
    delete this.state.mutedUntilByVisitor[norm];
    this.persistState();
  }

  private async apiRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      ...(init.body && !(init.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
      ...((init.headers as Record<string, string> | undefined) || {}),
    };
    const res = await this.http(`${this.baseUrl}${path}`, { ...init, headers });
    const data = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) {
      throw new Error(data.error || `TapePing API error (HTTP ${res.status})`);
    }
    return data;
  }

  async sendHeartbeat(status: 'online' | 'busy' | 'offline' = 'online'): Promise<void> {
    await this.apiRequest('/api/seat/heartbeat', {
      method: 'POST',
      body: JSON.stringify({ status, ttlSeconds: this.heartbeatTtlSec }),
    });
  }

  async setStatus(status: 'online' | 'busy' | 'offline'): Promise<void> {
    await this.apiRequest('/api/seat/status', {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    });
  }

  async listPeers(): Promise<PeerSeatInfo[]> {
    const data = await this.apiRequest<{ peers: PeerSeatInfo[] }>(
      `/api/sites/${encodeURIComponent(this.site.id)}/transfers`
    );
    return data.peers || [];
  }

  async getVisitorProfile(visitorAddress: string): Promise<VisitorProfile> {
    const norm = normalizeAddress(visitorAddress);
    const data = await this.apiRequest<{ profile: VisitorProfile }>(
      `/api/sites/${encodeURIComponent(this.site.id)}/visitors/${encodeURIComponent(norm)}`
    );
    return data.profile;
  }

  async updateVisitorProfile(
    visitorAddress: string,
    patch: Partial<Omit<VisitorProfile, 'siteId' | 'visitorAddress' | 'updatedAt'>>
  ): Promise<VisitorProfile> {
    const norm = normalizeAddress(visitorAddress);
    const data = await this.apiRequest<{ profile: VisitorProfile }>(
      `/api/sites/${encodeURIComponent(this.site.id)}/visitors/${encodeURIComponent(norm)}`,
      {
        method: 'PUT',
        body: JSON.stringify(patch),
      }
    );
    return data.profile;
  }

  async handoff(
    visitorAddress: string,
    options: HandoffOptions & { visitorName?: string; visitorId?: string } = {}
  ): Promise<HandoffResult> {
    const norm = normalizeAddress(visitorAddress);
    let targetSeatId = options.toSeatId;
    if (!targetSeatId) {
      const peers = await this.listPeers();
      const others = peers.filter((p) => p.id !== this.seat.id);
      const online = others.find((p) => p.status === 'online');
      const fallback = online || others[0];
      if (!fallback) {
        throw new Error('No other human seat is available for handoff');
      }
      targetSeatId = fallback.id;
    }

    const res = await this.apiRequest<{
      transfer: { id: string };
      targetSeat: { id: string; displayName: string; relayAccount: string; status: string };
    }>(`/api/sites/${encodeURIComponent(this.site.id)}/transfers`, {
      method: 'POST',
      body: JSON.stringify({
        toSeatId: targetSeatId,
        visitorAddress: norm,
        visitorName: options.visitorName || '',
        visitorId: options.visitorId || '',
        note: options.note || '',
        context: options.context || this.getHistory(norm),
      }),
    });

    if (options.notifyVisitor) {
      await this.sendText(norm, options.notifyVisitor).catch((err) => this.emitError(err));
    }

    const muteMs = options.muteMs ?? 30 * 60_000;
    if (muteMs > 0) {
      this.muteVisitor(norm, muteMs);
    }

    return {
      transferId: res.transfer.id,
      targetSeat: res.targetSeat,
    };
  }

  private async ensureKeyPublished() {
    try {
      const { key } = await fetchSelfKey(this.relayHttp, this.account);
      if (Buffer.from(key).toString('hex') === this.identity.encPublicKeyHex.toLowerCase()) {
        return;
      }
    } catch {
      // Proceed to publish
    }
    await publishSelfKey(this.relayHttp, this.auth, this.encKeyPair.publicKey, {
      now: Math.floor(Date.now() / 1000),
    });
  }

  private async ensureVisitorKey(visitorAddress: string): Promise<Uint8Array> {
    const norm = normalizeAddress(visitorAddress);
    const hit = this.visitorKeys.get(norm);
    if (hit && Date.now() - hit.at < 10 * 60_000) return hit.key;
    const { key } = await fetchSelfKey(this.relayHttp, norm);
    this.visitorKeys.set(norm, { key, at: Date.now() });
    return key;
  }

  private async allowVisitor(visitorAddress: string) {
    const norm = normalizeAddress(visitorAddress);
    if (this.state.allowedVisitors.includes(norm)) return;
    await updateSenders(this.relayHttp, this.auth, {
      allow: [norm],
      now: Math.floor(Date.now() / 1000),
    }).catch(() => {});
    this.state.allowedVisitors.push(norm);
    this.persistState();
  }

  private async submitEnvelope(
    to: string,
    env: TapeEnvelope,
    blob?: Uint8Array
  ): Promise<{ id: string }> {
    const norm = normalizeAddress(to);
    await this.allowVisitor(norm);
    const recipientKey = await this.ensureVisitorKey(norm);
    const nowSec = Math.floor(Date.now() / 1000);
    const frames = encodeFrames(env, blob);
    let lastId = env.id;
    for (const frame of frames) {
      const notice = makeSelfNotice({
        from: this.account,
        to: norm,
        message: frame,
        recipientKey,
        ownKey: this.encKeyPair.publicKey,
        createdAt: nowSec,
      });
      const signed = await signSelfNotice(this.auth, notice);
      await submitSelfNotice(this.relayHttp, this.auth, signed, { now: nowSec });
      this.seenSet.add(signed.id);
      lastId = signed.id;
    }
    return { id: lastId };
  }

  async sendText(
    visitorAddress: string,
    text: string,
    opts?: { replyToId?: string }
  ): Promise<{ id: string }> {
    const nowMs = Date.now();
    const env = buildTextEnvelope(this.account, this.displayName, text, {
      reply: opts?.replyToId,
      ts: nowMs,
    });
    const out = await this.submitEnvelope(visitorAddress, env);
    this.recordTurn(visitorAddress, { direction: 'outgoing', text, createdAt: nowMs });
    return out;
  }

  async sendMedia(
    visitorAddress: string,
    input: MediaSendInput,
    opts?: { replyToId?: string }
  ): Promise<{ id: string }> {
    const bytes =
      input.bytes instanceof Uint8Array
        ? new Uint8Array(input.bytes.buffer, input.bytes.byteOffset, input.bytes.byteLength)
        : new Uint8Array(input.bytes);
    const mime = input.mime || 'application/octet-stream';
    const kind: 'image' | 'file' = input.kind || (mime.startsWith('image/') ? 'image' : 'file');
    const nowMs = Date.now();
    const norm = normalizeAddress(visitorAddress);

    if (bytes.byteLength > MAX_INLINE_BLOB) {
      const form = new FormData();
      form.append('siteKey', this.site.siteKey);
      form.append('recipientAddress', norm);
      form.append('visitorPublicKeyHex', this.identity.encPublicKeyHex);
      form.append('originalName', input.filename);
      form.append('originalType', mime);
      form.append('kind', kind);
      if (input.width) form.append('width', String(input.width));
      if (input.height) form.append('height', String(input.height));
      form.append('file', new Blob([bytes], { type: mime }), input.filename);

      const uploadData = await this.apiRequest<{ attachment: { ref?: string } }>(
        '/api/widget/upload',
        { method: 'POST', body: form }
      );
      if (!uploadData.attachment?.ref) {
        throw new Error('Server did not return an encrypted file ref for large media');
      }

      const env = buildMediaEnvelope({
        from: this.account,
        name: this.displayName,
        kind,
        mime,
        fname: input.filename,
        size: bytes.byteLength,
        w: input.width,
        h: input.height,
        text: input.text,
        ref: uploadData.attachment.ref,
        reply: opts?.replyToId,
        ts: nowMs,
      });
      const out = await this.submitEnvelope(norm, env);
      this.recordTurn(norm, {
        direction: 'outgoing',
        text: input.text || `[${kind}] ${input.filename}`,
        createdAt: nowMs,
      });
      return out;
    }

    const env = buildMediaEnvelope({
      from: this.account,
      name: this.displayName,
      kind,
      mime,
      fname: input.filename,
      size: bytes.byteLength,
      w: input.width,
      h: input.height,
      text: input.text,
      reply: opts?.replyToId,
      ts: nowMs,
    });
    const out = await this.submitEnvelope(norm, env, bytes);
    this.recordTurn(norm, {
      direction: 'outgoing',
      text: input.text || `[${kind}] ${input.filename}`,
      createdAt: nowMs,
    });
    return out;
  }

  private async relayCall(method: string, path: string, query = '', jsonBody?: unknown): Promise<Response> {
    const server = nodeOf(this.auth.account);
    const body =
      jsonBody === undefined ? undefined : new TextEncoder().encode(JSON.stringify(jsonBody));
    const headers = await signedHeaders(this.auth, {
      server,
      method,
      path,
      query,
      body,
      now: Math.floor(Date.now() / 1000),
    });
    if (body) headers['Content-Type'] = 'application/json';
    return this.relayHttp(`${serverUrl(server)}${path}${query ? `?${query}` : ''}`, {
      method,
      headers,
      body,
    });
  }

  private scheduleMarkRead(noticeId: string) {
    if (!this.autoMarkRead || !noticeId) return;
    this.pendingReadIds.push(noticeId);
    if (this.pendingReadTimerActive()) return;
    this.flushReadTimer = setTimeout(() => {
      this.flushReadTimer = null;
      void this.flushMarkRead();
    }, 500);
  }

  private pendingReadTimerActive(): boolean {
    return this.flushReadTimer !== null;
  }

  private async flushMarkRead(): Promise<void> {
    if (!this.pendingReadIds.length) return;
    const ids = this.pendingReadIds.splice(0);
    const path = `/v1/inbox/${this.account}/read`;
    for (let i = 0; i < ids.length; i += 100) {
      await this.relayCall('POST', path, '', { ids: ids.slice(i, i + 100) }).catch((err) =>
        this.emitError(err)
      );
    }
  }

  private async pullUnread(isInitial: boolean): Promise<number> {
    if (this.pullingInbox || this.disposed) return 0;
    this.pullingInbox = true;
    const path = `/v1/inbox/${this.account}`;
    let cursor: string | null = null;
    let count = 0;
    const seenCursors = new Set<string>();
    try {
      while (!this.disposed) {
        const query = cursor ? `cursor=${encodeURIComponent(cursor)}&limit=100` : 'limit=100';
        const res = await this.relayCall('GET', path, query);
        if (res.status !== 200) break;
        const page = (await res.json().catch(() => null)) as {
          items?: Array<{ id?: string; read?: boolean; notice?: unknown; signature?: string }>;
          next?: string;
        } | null;
        for (const item of page?.items || []) {
          if (item.read === true) continue;
          const opened = openSelfNotice(item, this.encKeyPair, { me: this.account });
          const noticeId = typeof item.id === 'string' ? item.id : opened.ok ? opened.id : '';
          if (opened.ok) {
            this.enqueueNotice({ ...opened, id: noticeId || opened.id }, isInitial);
          } else if (noticeId) {
            this.scheduleMarkRead(noticeId);
          }
          count++;
        }
        if (!page?.next || seenCursors.has(page.next)) break;
        seenCursors.add(page.next);
        cursor = page.next;
      }
    } catch (err) {
      this.emitError(err);
    } finally {
      this.pullingInbox = false;
    }
    return count;
  }

  private enqueueNotice(notice: OpenedNoticeEvent, isHistory: boolean) {
    this.processChain = this.processChain
      .then(async () => {
        if (this.disposed) return;
        await this.handleNotice(notice, isHistory);
        this.scheduleMarkRead(notice.id);
      })
      .catch((err) => this.emitError(err));
  }

  private async decryptRemoteRef(
    refStr: string
  ): Promise<{ bytes: Uint8Array; contentType?: string } | null> {
    const ref = decodeFileRef(refStr);
    if (!ref) return null;
    const api = taperelayClient as unknown as {
      createClient?: (opts: { fetch: typeof fetch }) => unknown;
      readEncryptedFile?: (
        client: unknown,
        servers: string[],
        envelopeSha: string,
        keyPairs: Array<{ publicKey: Uint8Array; secretKey: Uint8Array }>
      ) => Promise<{ bytes: Uint8Array; manifest?: { contentType?: string } }>;
    };
    if (!api.createClient || !api.readEncryptedFile) return null;
    const client = api.createClient({ fetch: this.relayHttp });
    for (const envSha of ref.envelopes) {
      try {
        const opened = await api.readEncryptedFile(client, ref.servers, envSha, [this.encKeyPair]);
        if (opened?.bytes) {
          return { bytes: opened.bytes, contentType: opened.manifest?.contentType };
        }
      } catch {
        // try next envelope
      }
    }
    return null;
  }

  private makeAttachment(
    kind: 'image' | 'file',
    name: string,
    mime: string,
    size: number,
    bytes: Uint8Array | null,
    extra?: { width?: number; height?: number; ref?: string }
  ): AgentAttachment {
    return {
      kind,
      name,
      mime,
      size,
      width: extra?.width,
      height: extra?.height,
      ref: extra?.ref,
      bytes,
      toBase64: () => (bytes ? Buffer.from(bytes).toString('base64') : null),
      toDataUrl: () => (bytes ? `data:${mime};base64,${Buffer.from(bytes).toString('base64')}` : null),
    };
  }

  private async handleNotice(notice: OpenedNoticeEvent, isHistory: boolean): Promise<void> {
    if (this.seenSet.has(notice.id)) return;
    this.seenSet.add(notice.id);

    const rawBytes =
      notice.message instanceof Uint8Array
        ? notice.message
        : new TextEncoder().encode(notice.text ?? '');
    const decoded = this.reassembler.decode(notice.from, rawBytes);
    if (!decoded) return;

    const { env, blob } = decoded;
    if (env.from && normalizeAddress(env.from) !== normalizeAddress(notice.from)) return;

    if (env.type === 'hello') {
      if (env.token && env.token === this.identity.inviteToken) {
        await this.allowVisitor(notice.from);
        await this.submitEnvelope(
          notice.from,
          buildHelloOkEnvelope(this.account, this.displayName, Date.now())
        ).catch((err) => this.emitError(err));
        if (this.joinHandler) {
          await this.joinHandler({
            visitorAddress: normalizeAddress(notice.from),
            visitorWallet: extractWallet(notice.from),
            visitorName: env.name || '',
            isHistory,
            sendText: (text) => this.sendText(notice.from, text),
          });
        }
      }
      return;
    }

    if (
      env.type === 'hello_ok' ||
      env.type === 'profile' ||
      env.type === 'read' ||
      env.type === 'timer' ||
      env.type === 'reaction'
    ) {
      return;
    }

    if (env.type !== 'text' && env.type !== 'media') return;

    const tsMs = typeof env.ts === 'number' && env.ts > 0 ? env.ts : notice.createdAt * 1000;
    const normVisitor = normalizeAddress(notice.from);
    const ageSec = (Date.now() - tsMs) / 1000;
    const isStaleBacklog = isHistory && this.maxOfflineAgeSec > 0 && ageSec > this.maxOfflineAgeSec;

    await this.allowVisitor(normVisitor);

    let kind: 'text' | 'image' | 'file' = 'text';
    let cleanText = '';
    let visitorName = env.name || '';
    let visitorId: string | undefined;
    let attachment: AgentAttachment | undefined;

    if (env.type === 'media') {
      let mime = env.mime || (env.kind === 'image' ? 'image/jpeg' : 'application/octet-stream');
      kind = env.kind === 'image' || mime.startsWith('image/') ? 'image' : 'file';
      const fname = env.fname || (kind === 'image' ? 'image.jpg' : 'file');
      let mediaBytes: Uint8Array | null = blob.byteLength > 0 ? blob : null;
      if (!mediaBytes && typeof env.ref === 'string' && env.ref) {
        const remote = await this.decryptRemoteRef(env.ref);
        if (remote) {
          mediaBytes = remote.bytes;
          if (remote.contentType) mime = remote.contentType;
          kind = kind === 'image' || mime.startsWith('image/') ? 'image' : 'file';
        }
      }
      const meta = extractVisitorMeta(String(env.text || ''));
      cleanText = meta.cleanText || `[${kind}] ${fname}`;
      visitorName = meta.visitorName || visitorName;
      visitorId = meta.visitorId;
      attachment = this.makeAttachment(
        kind,
        fname,
        mime,
        env.size || mediaBytes?.byteLength || 0,
        mediaBytes,
        {
          width: typeof env.w === 'number' ? env.w : undefined,
          height: typeof env.h === 'number' ? env.h : undefined,
          ref: typeof env.ref === 'string' ? env.ref : undefined,
        }
      );
    } else {
      const meta = extractVisitorMeta(String(env.text || ''));
      cleanText = meta.cleanText;
      visitorName = meta.visitorName || visitorName;
      visitorId = meta.visitorId;
      if (!cleanText) return;
    }

    if (this.sendReadReceipts) {
      this.submitEnvelope(normVisitor, buildReadEnvelope(this.account, [env.id])).catch(() => {});
    }

    const priorHistory = this.getHistory(normVisitor);
    this.recordTurn(normVisitor, { direction: 'incoming', text: cleanText, createdAt: tsMs });

    if (isStaleBacklog || this.isVisitorMuted(normVisitor) || !this.messageHandler) {
      return;
    }

    const ctx: AgentMessageContext = {
      id: notice.id,
      visitorAddress: normVisitor,
      visitorWallet: extractWallet(normVisitor),
      visitorName,
      visitorId,
      kind,
      text: cleanText,
      attachment,
      createdAt: new Date(tsMs),
      isHistory,
      history: priorHistory,
      reply: (replyText) => this.sendText(normVisitor, replyText, { replyToId: env.id }),
      replyImage: (input) =>
        this.sendMedia(normVisitor, { ...input, kind: 'image' }, { replyToId: env.id }),
      replyFile: (input) =>
        this.sendMedia(normVisitor, { ...input, kind: 'file' }, { replyToId: env.id }),
      handoff: (options) =>
        this.handoff(normVisitor, { ...options, visitorName, visitorId }),
      mute: (durationMs) => this.muteVisitor(normVisitor, durationMs),
      getVisitorProfile: () => this.getVisitorProfile(normVisitor),
      updateVisitorProfile: (patch) => this.updateVisitorProfile(normVisitor, patch),
    };

    await this.messageHandler(ctx);
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.disposed = false;
    this.running = true;
    this.emitState('connecting');

    await this.ensureKeyPublished();
    await this.sendHeartbeat('online').catch((err) => this.emitError(err));

    this.heartbeatTimer = setInterval(() => {
      if (this.disposed) return;
      void this.sendHeartbeat('online').catch((err) => this.emitError(err));
    }, this.heartbeatIntervalSec * 1000);
    if (typeof this.heartbeatTimer.unref === 'function') {
      this.heartbeatTimer.unref();
    }

    if (this.autoOfflineOnExit && !this.signalBound && typeof process !== 'undefined') {
      process.once('SIGINT', this.onSignal);
      process.once('SIGTERM', this.onSignal);
      this.signalBound = true;
    }

    await this.pullUnread(true);
    await this.processChain;

    this.stopSub = subscribeNotices(this.relayHttp, this.auth, {
      keyPair: this.encKeyPair,
      now: () => Math.floor(Date.now() / 1000),
      onNotice: (notice) => {
        if (this.disposed) return;
        this.enqueueNotice(notice, false);
      },
      onError: (err) => {
        if (this.disposed) return;
        const msg = err?.message || (err instanceof Error ? err.message : String(err));
        this.emitState('reconnecting', msg);
        this.emitError(msg);
        void this.pullUnread(false);
      },
    });

    if (this.inboxPollIntervalSec > 0) {
      this.inboxPollTimer = setInterval(() => {
        if (this.disposed) return;
        void this.pullUnread(false);
      }, this.inboxPollIntervalSec * 1000);
      if (typeof this.inboxPollTimer.unref === 'function') {
        this.inboxPollTimer.unref();
      }
    }

    this.emitState('online');
  }

  async stop(opts?: { setOffline?: boolean }): Promise<void> {
    this.disposed = true;
    this.running = false;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.inboxPollTimer) {
      clearInterval(this.inboxPollTimer);
      this.inboxPollTimer = null;
    }
    if (this.flushReadTimer) {
      clearTimeout(this.flushReadTimer);
      this.flushReadTimer = null;
    }
    this.stopSub?.();
    this.stopSub = null;
    if (this.signalBound && typeof process !== 'undefined') {
      process.removeListener('SIGINT', this.onSignal);
      process.removeListener('SIGTERM', this.onSignal);
      this.signalBound = false;
    }
    await this.flushMarkRead().catch(() => {});
    if (opts?.setOffline !== false) {
      await this.setStatus('offline').catch(() => {});
    }
    this.persistState();
    this.emitState('offline');
  }
}
