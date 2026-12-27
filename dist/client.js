import * as taperelayClient from '@taperelay/client';
import { fetchSelfKey, fromHex, makeSelfNotice, nodeOf, openSelfNotice, publishSelfKey, selfAuth, serverUrl, signedHeaders, signSelfNotice, submitSelfNotice, subscribeNotices, updateSenders, } from '@taperelay/client';
import { FrameReassembler, MAX_INLINE_BLOB, buildHelloOkEnvelope, buildMediaEnvelope, buildReadEnvelope, buildTextEnvelope, decodeFileRef, encodeFrames, extractVisitorMeta, extractWallet, normalizeAddress, } from './protocol.js';
import { MemoryStateStore, } from './store.js';
export class TapePingAgent {
    seat;
    site;
    account;
    baseUrl;
    token;
    identity;
    auth;
    encKeyPair;
    http;
    store;
    state;
    reassembler = new FrameReassembler();
    visitorKeys = new Map();
    seenSet;
    pendingReadIds = [];
    heartbeatIntervalSec;
    heartbeatTtlSec;
    maxOfflineAgeSec;
    autoMarkRead;
    autoOfflineOnExit;
    maxHistoryPerVisitor;
    displayName;
    sendReadReceipts;
    relayProxyMode;
    useRelayProxyFallback;
    inboxPollIntervalSec;
    messageHandler = null;
    joinHandler = null;
    errorHandler = null;
    stateHandler = null;
    stopSub = null;
    heartbeatTimer = null;
    inboxPollTimer = null;
    pullingInbox = false;
    flushReadTimer = null;
    processChain = Promise.resolve();
    running = false;
    disposed = false;
    signalBound = false;
    onSignal = () => {
        void this.stop({ setOffline: true }).finally(() => process.exit(0));
    };
    constructor(session, token, opts) {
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
    get usingRelayProxy() {
        return this.useRelayProxyFallback;
    }
    toRelayProxyUrl(input) {
        try {
            const u = new URL(input);
            if (!/^[a-z0-9-]+\.taperelay\.com$/i.test(u.hostname))
                return null;
            const host = u.port ? `${u.hostname}:${u.port}` : u.hostname;
            return `${this.baseUrl}/api/relay-proxy/${host}${u.pathname}${u.search}`;
        }
        catch {
            return null;
        }
    }
    relayHttp = async (input, init) => {
        const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const proxyUrl = this.relayProxyMode === 'never' ? null : this.toRelayProxyUrl(urlStr);
        if (proxyUrl && this.useRelayProxyFallback) {
            return this.http(proxyUrl, init);
        }
        try {
            const res = await this.http(input, init);
            if (proxyUrl &&
                this.relayProxyMode === 'auto' &&
                (res.status === 407 || res.status === 502 || res.status === 503 || res.status === 504)) {
                try {
                    await res.body?.cancel();
                }
                catch {
                    // ignore body cancel errors
                }
                this.useRelayProxyFallback = true;
                return this.http(proxyUrl, init);
            }
            return res;
        }
        catch (err) {
            if (proxyUrl && this.relayProxyMode === 'auto' && !init?.signal?.aborted) {
                this.useRelayProxyFallback = true;
                return this.http(proxyUrl, init);
            }
            throw err;
        }
    };
    /** Connect using a long-lived Seat API Token (`tp_seat_...`). */
    static async connect(options) {
        if (!options.token?.trim()) {
            throw new Error('TapePing seat token is required');
        }
        const baseUrl = (options.baseUrl || 'https://tapeping.com').replace(/\/$/, '');
        const http = options.fetchImpl || globalThis.fetch;
        const res = await http(`${baseUrl}/api/seat/me`, {
            method: 'GET',
            headers: { Authorization: `Bearer ${options.token.trim()}` },
        });
        const data = (await res.json().catch(() => ({})));
        if (!res.ok || !data.deskIdentity || !data.seat || !data.site) {
            throw new Error(data.error || `Failed to connect seat (HTTP ${res.status})`);
        }
        return new TapePingAgent(data, options.token.trim(), options);
    }
    /** Connect using a seat username & password (issues a 7-day JWT). */
    static async login(options) {
        const baseUrl = (options.baseUrl || 'https://tapeping.com').replace(/\/$/, '');
        const http = options.fetchImpl || globalThis.fetch;
        const res = await http(`${baseUrl}/api/auth/seat-login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: options.username, password: options.password }),
        });
        const data = (await res.json().catch(() => ({})));
        if (!res.ok || !data.token || !data.deskIdentity || !data.seat || !data.site) {
            throw new Error(data.error || `Seat login failed (HTTP ${res.status})`);
        }
        return new TapePingAgent(data, data.token, options);
    }
    onMessage(handler) {
        this.messageHandler = handler;
        return this;
    }
    onVisitorJoin(handler) {
        this.joinHandler = handler;
        return this;
    }
    onError(handler) {
        this.errorHandler = handler;
        return this;
    }
    onStateChange(handler) {
        this.stateHandler = handler;
        return this;
    }
    emitState(state, detail) {
        this.stateHandler?.(state, detail);
    }
    emitError(err) {
        const normalized = err instanceof Error ? err : new Error(String(err));
        this.errorHandler?.(normalized);
    }
    persistState() {
        this.store.save({
            allowedVisitors: this.state.allowedVisitors,
            seenIds: Array.from(this.seenSet).slice(-5000),
            historyByVisitor: this.state.historyByVisitor,
            mutedUntilByVisitor: this.state.mutedUntilByVisitor,
        });
    }
    recordTurn(visitorAddress, turn) {
        const norm = normalizeAddress(visitorAddress);
        const list = this.state.historyByVisitor[norm] ?? [];
        list.push(turn);
        this.state.historyByVisitor[norm] = list.slice(-this.maxHistoryPerVisitor);
        this.persistState();
    }
    getHistory(visitorAddress) {
        const norm = normalizeAddress(visitorAddress);
        return [...(this.state.historyByVisitor[norm] ?? [])];
    }
    isVisitorMuted(visitorAddress) {
        const norm = normalizeAddress(visitorAddress);
        const until = this.state.mutedUntilByVisitor[norm] ?? 0;
        if (!until)
            return false;
        if (Date.now() >= until) {
            delete this.state.mutedUntilByVisitor[norm];
            this.persistState();
            return false;
        }
        return true;
    }
    muteVisitor(visitorAddress, durationMs = 30 * 60_000) {
        const norm = normalizeAddress(visitorAddress);
        this.state.mutedUntilByVisitor[norm] = Date.now() + Math.max(1000, durationMs);
        this.persistState();
    }
    resumeVisitor(visitorAddress) {
        const norm = normalizeAddress(visitorAddress);
        delete this.state.mutedUntilByVisitor[norm];
        this.persistState();
    }
    async apiRequest(path, init = {}) {
        const headers = {
            Authorization: `Bearer ${this.token}`,
            ...(init.body && !(init.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
            ...(init.headers || {}),
        };
        const res = await this.http(`${this.baseUrl}${path}`, { ...init, headers });
        const data = (await res.json().catch(() => ({})));
        if (!res.ok) {
            throw new Error(data.error || `TapePing API error (HTTP ${res.status})`);
        }
        return data;
    }
    async sendHeartbeat(status = 'online') {
        await this.apiRequest('/api/seat/heartbeat', {
            method: 'POST',
            body: JSON.stringify({ status, ttlSeconds: this.heartbeatTtlSec }),
        });
    }
    async setStatus(status) {
        await this.apiRequest('/api/seat/status', {
            method: 'PATCH',
            body: JSON.stringify({ status }),
        });
    }
    async listPeers() {
        const data = await this.apiRequest(`/api/sites/${encodeURIComponent(this.site.id)}/transfers`);
        return data.peers || [];
    }
    async getVisitorProfile(visitorAddress) {
        const norm = normalizeAddress(visitorAddress);
        const data = await this.apiRequest(`/api/sites/${encodeURIComponent(this.site.id)}/visitors/${encodeURIComponent(norm)}`);
        return data.profile;
    }
    async updateVisitorProfile(visitorAddress, patch) {
        const norm = normalizeAddress(visitorAddress);
        const data = await this.apiRequest(`/api/sites/${encodeURIComponent(this.site.id)}/visitors/${encodeURIComponent(norm)}`, {
            method: 'PUT',
            body: JSON.stringify(patch),
        });
        return data.profile;
    }
    async handoff(visitorAddress, options = {}) {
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
        const res = await this.apiRequest(`/api/sites/${encodeURIComponent(this.site.id)}/transfers`, {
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
    async ensureKeyPublished() {
        try {
            const { key } = await fetchSelfKey(this.relayHttp, this.account);
            if (Buffer.from(key).toString('hex') === this.identity.encPublicKeyHex.toLowerCase()) {
                return;
            }
        }
        catch {
            // Proceed to publish
        }
        await publishSelfKey(this.relayHttp, this.auth, this.encKeyPair.publicKey, {
            now: Math.floor(Date.now() / 1000),
        });
    }
    async ensureVisitorKey(visitorAddress) {
        const norm = normalizeAddress(visitorAddress);
        const hit = this.visitorKeys.get(norm);
        if (hit && Date.now() - hit.at < 10 * 60_000)
            return hit.key;
        const { key } = await fetchSelfKey(this.relayHttp, norm);
        this.visitorKeys.set(norm, { key, at: Date.now() });
        return key;
    }
    async allowVisitor(visitorAddress) {
        const norm = normalizeAddress(visitorAddress);
        if (this.state.allowedVisitors.includes(norm))
            return;
        await updateSenders(this.relayHttp, this.auth, {
            allow: [norm],
            now: Math.floor(Date.now() / 1000),
        }).catch(() => { });
        this.state.allowedVisitors.push(norm);
        this.persistState();
    }
    async submitEnvelope(to, env, blob) {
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
    async sendText(visitorAddress, text, opts) {
        const nowMs = Date.now();
        const env = buildTextEnvelope(this.account, this.displayName, text, {
            reply: opts?.replyToId,
            ts: nowMs,
        });
        const out = await this.submitEnvelope(visitorAddress, env);
        this.recordTurn(visitorAddress, { direction: 'outgoing', text, createdAt: nowMs });
        return out;
    }
    async sendMedia(visitorAddress, input, opts) {
        const bytes = input.bytes instanceof Uint8Array
            ? new Uint8Array(input.bytes.buffer, input.bytes.byteOffset, input.bytes.byteLength)
            : new Uint8Array(input.bytes);
        const mime = input.mime || 'application/octet-stream';
        const kind = input.kind || (mime.startsWith('image/') ? 'image' : 'file');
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
            if (input.width)
                form.append('width', String(input.width));
            if (input.height)
                form.append('height', String(input.height));
            form.append('file', new Blob([bytes], { type: mime }), input.filename);
            const uploadData = await this.apiRequest('/api/widget/upload', { method: 'POST', body: form });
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
    async relayCall(method, path, query = '', jsonBody) {
        const server = nodeOf(this.auth.account);
        const body = jsonBody === undefined ? undefined : new TextEncoder().encode(JSON.stringify(jsonBody));
        const headers = await signedHeaders(this.auth, {
            server,
            method,
            path,
            query,
            body,
            now: Math.floor(Date.now() / 1000),
        });
        if (body)
            headers['Content-Type'] = 'application/json';
        return this.relayHttp(`${serverUrl(server)}${path}${query ? `?${query}` : ''}`, {
            method,
            headers,
            body,
        });
    }
    scheduleMarkRead(noticeId) {
        if (!this.autoMarkRead || !noticeId)
            return;
        this.pendingReadIds.push(noticeId);
        if (this.pendingReadTimerActive())
            return;
        this.flushReadTimer = setTimeout(() => {
            this.flushReadTimer = null;
            void this.flushMarkRead();
        }, 500);
    }
    pendingReadTimerActive() {
        return this.flushReadTimer !== null;
    }
    async flushMarkRead() {
        if (!this.pendingReadIds.length)
            return;
        const ids = this.pendingReadIds.splice(0);
        const path = `/v1/inbox/${this.account}/read`;
        for (let i = 0; i < ids.length; i += 100) {
            await this.relayCall('POST', path, '', { ids: ids.slice(i, i + 100) }).catch((err) => this.emitError(err));
        }
    }
    async pullUnread(isInitial) {
        if (this.pullingInbox || this.disposed)
            return 0;
        this.pullingInbox = true;
        const path = `/v1/inbox/${this.account}`;
        let cursor = null;
        let count = 0;
        const seenCursors = new Set();
        try {
            while (!this.disposed) {
                const query = cursor ? `cursor=${encodeURIComponent(cursor)}&limit=100` : 'limit=100';
                const res = await this.relayCall('GET', path, query);
                if (res.status !== 200)
                    break;
                const page = (await res.json().catch(() => null));
                for (const item of page?.items || []) {
                    if (item.read === true)
                        continue;
                    const opened = openSelfNotice(item, this.encKeyPair, { me: this.account });
                    const noticeId = typeof item.id === 'string' ? item.id : opened.ok ? opened.id : '';
                    if (opened.ok) {
                        this.enqueueNotice({ ...opened, id: noticeId || opened.id }, isInitial);
                    }
                    else if (noticeId) {
                        this.scheduleMarkRead(noticeId);
                    }
                    count++;
                }
                if (!page?.next || seenCursors.has(page.next))
                    break;
                seenCursors.add(page.next);
                cursor = page.next;
            }
        }
        catch (err) {
            this.emitError(err);
        }
        finally {
            this.pullingInbox = false;
        }
        return count;
    }
    enqueueNotice(notice, isHistory) {
        this.processChain = this.processChain
            .then(async () => {
            if (this.disposed)
                return;
            await this.handleNotice(notice, isHistory);
            this.scheduleMarkRead(notice.id);
        })
            .catch((err) => this.emitError(err));
    }
    async decryptRemoteRef(refStr) {
        const ref = decodeFileRef(refStr);
        if (!ref)
            return null;
        const api = taperelayClient;
        if (!api.createClient || !api.readEncryptedFile)
            return null;
        const client = api.createClient({ fetch: this.relayHttp });
        for (const envSha of ref.envelopes) {
            try {
                const opened = await api.readEncryptedFile(client, ref.servers, envSha, [this.encKeyPair]);
                if (opened?.bytes) {
                    return { bytes: opened.bytes, contentType: opened.manifest?.contentType };
                }
            }
            catch {
                // try next envelope
            }
        }
        return null;
    }
    makeAttachment(kind, name, mime, size, bytes, extra) {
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
    async handleNotice(notice, isHistory) {
        if (this.seenSet.has(notice.id))
            return;
        this.seenSet.add(notice.id);
        const rawBytes = notice.message instanceof Uint8Array
            ? notice.message
            : new TextEncoder().encode(notice.text ?? '');
        const decoded = this.reassembler.decode(notice.from, rawBytes);
        if (!decoded)
            return;
        const { env, blob } = decoded;
        if (env.from && normalizeAddress(env.from) !== normalizeAddress(notice.from))
            return;
        if (env.type === 'hello') {
            if (env.token && env.token === this.identity.inviteToken) {
                await this.allowVisitor(notice.from);
                await this.submitEnvelope(notice.from, buildHelloOkEnvelope(this.account, this.displayName, Date.now())).catch((err) => this.emitError(err));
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
        if (env.type === 'hello_ok' ||
            env.type === 'profile' ||
            env.type === 'read' ||
            env.type === 'timer' ||
            env.type === 'reaction') {
            return;
        }
        if (env.type !== 'text' && env.type !== 'media')
            return;
        const tsMs = typeof env.ts === 'number' && env.ts > 0 ? env.ts : notice.createdAt * 1000;
        const normVisitor = normalizeAddress(notice.from);
        const ageSec = (Date.now() - tsMs) / 1000;
        const isStaleBacklog = isHistory && this.maxOfflineAgeSec > 0 && ageSec > this.maxOfflineAgeSec;
        await this.allowVisitor(normVisitor);
        let kind = 'text';
        let cleanText = '';
        let visitorName = env.name || '';
        let visitorId;
        let attachment;
        if (env.type === 'media') {
            let mime = env.mime || (env.kind === 'image' ? 'image/jpeg' : 'application/octet-stream');
            kind = env.kind === 'image' || mime.startsWith('image/') ? 'image' : 'file';
            const fname = env.fname || (kind === 'image' ? 'image.jpg' : 'file');
            let mediaBytes = blob.byteLength > 0 ? blob : null;
            if (!mediaBytes && typeof env.ref === 'string' && env.ref) {
                const remote = await this.decryptRemoteRef(env.ref);
                if (remote) {
                    mediaBytes = remote.bytes;
                    if (remote.contentType)
                        mime = remote.contentType;
                    kind = kind === 'image' || mime.startsWith('image/') ? 'image' : 'file';
                }
            }
            const meta = extractVisitorMeta(String(env.text || ''));
            cleanText = meta.cleanText || `[${kind}] ${fname}`;
            visitorName = meta.visitorName || visitorName;
            visitorId = meta.visitorId;
            attachment = this.makeAttachment(kind, fname, mime, env.size || mediaBytes?.byteLength || 0, mediaBytes, {
                width: typeof env.w === 'number' ? env.w : undefined,
                height: typeof env.h === 'number' ? env.h : undefined,
                ref: typeof env.ref === 'string' ? env.ref : undefined,
            });
        }
        else {
            const meta = extractVisitorMeta(String(env.text || ''));
            cleanText = meta.cleanText;
            visitorName = meta.visitorName || visitorName;
            visitorId = meta.visitorId;
            if (!cleanText)
                return;
        }
        if (this.sendReadReceipts) {
            this.submitEnvelope(normVisitor, buildReadEnvelope(this.account, [env.id])).catch(() => { });
        }
        const priorHistory = this.getHistory(normVisitor);
        this.recordTurn(normVisitor, { direction: 'incoming', text: cleanText, createdAt: tsMs });
        if (isStaleBacklog || this.isVisitorMuted(normVisitor) || !this.messageHandler) {
            return;
        }
        const ctx = {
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
            replyImage: (input) => this.sendMedia(normVisitor, { ...input, kind: 'image' }, { replyToId: env.id }),
            replyFile: (input) => this.sendMedia(normVisitor, { ...input, kind: 'file' }, { replyToId: env.id }),
            handoff: (options) => this.handoff(normVisitor, { ...options, visitorName, visitorId }),
            mute: (durationMs) => this.muteVisitor(normVisitor, durationMs),
            getVisitorProfile: () => this.getVisitorProfile(normVisitor),
            updateVisitorProfile: (patch) => this.updateVisitorProfile(normVisitor, patch),
        };
        await this.messageHandler(ctx);
    }
    async start() {
        if (this.running)
            return;
        this.disposed = false;
        this.running = true;
        this.emitState('connecting');
        await this.ensureKeyPublished();
        await this.sendHeartbeat('online').catch((err) => this.emitError(err));
        this.heartbeatTimer = setInterval(() => {
            if (this.disposed)
                return;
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
                if (this.disposed)
                    return;
                this.enqueueNotice(notice, false);
            },
            onError: (err) => {
                if (this.disposed)
                    return;
                const msg = err?.message || (err instanceof Error ? err.message : String(err));
                this.emitState('reconnecting', msg);
                this.emitError(msg);
                void this.pullUnread(false);
            },
        });
        if (this.inboxPollIntervalSec > 0) {
            this.inboxPollTimer = setInterval(() => {
                if (this.disposed)
                    return;
                void this.pullUnread(false);
            }, this.inboxPollIntervalSec * 1000);
            if (typeof this.inboxPollTimer.unref === 'function') {
                this.inboxPollTimer.unref();
            }
        }
        this.emitState('online');
    }
    async stop(opts) {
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
        await this.flushMarkRead().catch(() => { });
        if (opts?.setOffline !== false) {
            await this.setStatus('offline').catch(() => { });
        }
        this.persistState();
        this.emitState('offline');
    }
}
