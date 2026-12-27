import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { basename, extname, join } from 'node:path';
import type {
  AgentMessageContext,
  AgentState,
  HandoffOptions,
  HandoffResult,
  PeerSeatInfo,
  TapePingAgent,
  VisitorProfile,
} from './client.js';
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

function guessExt(mime: string, name: string): string {
  const fromName = extname(name || '').toLowerCase();
  if (/^\.[a-z0-9]{1,8}$/.test(fromName)) return fromName;
  if (mime.includes('png')) return '.png';
  if (mime.includes('jpeg') || mime.includes('jpg')) return '.jpg';
  if (mime.includes('webp')) return '.webp';
  if (mime.includes('gif')) return '.gif';
  if (mime.includes('pdf')) return '.pdf';
  return '.bin';
}

export function guessMime(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.pdf') return 'application/pdf';
  if (ext === '.txt') return 'text/plain';
  return 'application/octet-stream';
}

export class AgentBridgeRuntime {
  private readonly mediaDir: string;
  private readonly pending: PendingVisitorMessage[] = [];
  private readonly waiters = new Set<() => void>();
  private state: AgentState = 'idle';
  private lastError: string | null = null;
  private lastHeartbeatAt: string | null = null;
  private readonly onMessageCmd?: string;

  constructor(
    readonly agent: TapePingAgent,
    opts?: { dataDir?: string; onMessageCmd?: string }
  ) {
    const baseDir = opts?.dataDir || join(process.cwd(), '.data');
    this.mediaDir = join(baseDir, 'media');
    this.onMessageCmd = opts?.onMessageCmd;

    agent.onStateChange((next, detail) => {
      this.state = next;
      if (next === 'online') {
        this.lastHeartbeatAt = new Date().toISOString();
      }
      if (detail) this.lastError = detail;
    });

    agent.onError((err) => {
      this.lastError = err.message;
    });

    agent.onMessage(async (ctx) => {
      const item = this.captureMessage(ctx);
      this.pending.push(item);
      if (this.pending.length > 200) {
        this.pending.splice(0, this.pending.length - 200);
      }
      this.notifyWaiters();
      if (this.onMessageCmd) {
        this.spawnWakeHook(item);
      }
    });
  }

  private captureMessage(ctx: AgentMessageContext): PendingVisitorMessage {
    let attachment: PendingVisitorMessage['attachment'];
    if (ctx.attachment) {
      let filePath: string | undefined;
      if (ctx.attachment.bytes && ctx.attachment.bytes.byteLength > 0) {
        try {
          mkdirSync(this.mediaDir, { recursive: true });
          const safeId = ctx.id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || Date.now().toString(36);
          const ext = guessExt(ctx.attachment.mime, ctx.attachment.name);
          filePath = join(this.mediaDir, `${safeId}${ext}`);
          writeFileSync(filePath, ctx.attachment.bytes);
        } catch {
          filePath = undefined;
        }
      }
      attachment = {
        kind: ctx.attachment.kind,
        name: ctx.attachment.name,
        mime: ctx.attachment.mime,
        size: ctx.attachment.size,
        ...(filePath ? { filePath } : {}),
      };
    }

    return {
      id: ctx.id,
      visitorAddress: ctx.visitorAddress,
      visitorWallet: ctx.visitorWallet,
      visitorName: ctx.visitorName,
      visitorId: ctx.visitorId,
      kind: ctx.kind,
      text: ctx.text,
      createdAt: ctx.createdAt.toISOString(),
      history: ctx.history.slice(-12),
      ...(attachment ? { attachment } : {}),
    };
  }

  private notifyWaiters() {
    for (const resolve of Array.from(this.waiters)) {
      this.waiters.delete(resolve);
      resolve();
    }
  }

  private spawnWakeHook(item: PendingVisitorMessage) {
    if (!this.onMessageCmd) return;
    try {
      const child = spawn(this.onMessageCmd, {
        shell: true,
        stdio: 'ignore',
        detached: true,
        env: {
          ...process.env,
          TAPEPING_EVENT_JSON: JSON.stringify(item),
        },
      });
      child.unref();
    } catch {
      // ignore wakeup hook spawn errors
    }
  }

  getStatus(): AgentRuntimeStatus {
    return {
      state: this.state,
      seatId: this.agent.seat.id,
      seatName: this.agent.seat.displayName,
      account: this.agent.account,
      siteId: this.agent.site.id,
      siteName: this.agent.site.name,
      usingRelayProxy: this.agent.usingRelayProxy,
      pendingCount: this.pending.length,
      lastHeartbeatAt: this.lastHeartbeatAt,
      lastError: this.lastError,
    };
  }

  getPendingMessages(opts?: { visitorAddress?: string; peek?: boolean }): PendingVisitorMessage[] {
    const filterAddr = opts?.visitorAddress?.trim().toLowerCase();
    const list = filterAddr
      ? this.pending.filter((m) => m.visitorAddress.toLowerCase() === filterAddr)
      : [...this.pending];
    if (!opts?.peek && list.length > 0 && !filterAddr) {
      // Keep items until explicitly replied/handed off or cleared? Returning copy is safer
      // so the Agent never loses context if a tool call retries; clear on reply/handoff.
    }
    return list;
  }

  async waitForMessages(timeoutMs = 25_000): Promise<PendingVisitorMessage[]> {
    if (this.pending.length > 0) return [...this.pending];
    const bounded = Math.max(1000, Math.min(120_000, timeoutMs));
    await new Promise<void>((resolve) => {
      const onWake = () => {
        clearTimeout(timer);
        this.waiters.delete(onWake);
        resolve();
      };
      const timer = setTimeout(() => {
        this.waiters.delete(onWake);
        resolve();
      }, bounded);
      if (typeof timer.unref === 'function') timer.unref();
      this.waiters.add(onWake);
    });
    return [...this.pending];
  }

  clearVisitorPending(visitorAddress: string) {
    const lower = visitorAddress.trim().toLowerCase();
    for (let i = this.pending.length - 1; i >= 0; i--) {
      if (this.pending[i].visitorAddress.toLowerCase() === lower) {
        this.pending.splice(i, 1);
      }
    }
  }

  async reply(visitorAddress: string, text: string): Promise<{ id: string }> {
    const out = await this.agent.sendText(visitorAddress, text);
    this.clearVisitorPending(visitorAddress);
    return out;
  }

  async replyImage(
    visitorAddress: string,
    filePath: string,
    caption?: string
  ): Promise<{ id: string }> {
    const bytes = readFileSync(filePath);
    const mime = guessMime(filePath);
    const out = await this.agent.sendMedia(visitorAddress, {
      bytes,
      filename: basename(filePath),
      mime,
      kind: 'image',
      ...(caption ? { text: caption } : {}),
    });
    this.clearVisitorPending(visitorAddress);
    return out;
  }

  async replyFile(
    visitorAddress: string,
    filePath: string,
    caption?: string
  ): Promise<{ id: string }> {
    const bytes = readFileSync(filePath);
    const mime = guessMime(filePath);
    const out = await this.agent.sendMedia(visitorAddress, {
      bytes,
      filename: basename(filePath),
      mime,
      kind: 'file',
      ...(caption ? { text: caption } : {}),
    });
    this.clearVisitorPending(visitorAddress);
    return out;
  }

  async handoff(visitorAddress: string, opts?: HandoffOptions): Promise<HandoffResult> {
    const res = await this.agent.handoff(visitorAddress, opts);
    this.clearVisitorPending(visitorAddress);
    return res;
  }

  listPeers(): Promise<PeerSeatInfo[]> {
    return this.agent.listPeers();
  }

  getVisitorProfile(visitorAddress: string): Promise<VisitorProfile> {
    return this.agent.getVisitorProfile(visitorAddress);
  }

  updateVisitorProfile(
    visitorAddress: string,
    patch: Partial<Omit<VisitorProfile, 'siteId' | 'visitorAddress' | 'updatedAt'>>
  ): Promise<VisitorProfile> {
    return this.agent.updateVisitorProfile(visitorAddress, patch);
  }
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw) as Record<string, unknown>);
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

export async function startLocalControlServer(
  runtime: AgentBridgeRuntime,
  opts: { host?: string; port: number; dataDir: string; onStop?: () => Promise<void> }
): Promise<{ host: string; port: number; secret: string; metaPath: string; close: () => Promise<void> }> {
  const host = opts.host || '127.0.0.1';
  const secret = randomBytes(24).toString('hex');
  mkdirSync(opts.dataDir, { recursive: true });
  const metaPath = join(opts.dataDir, 'daemon.json');

  const server = createServer(async (req, res) => {
    const auth = req.headers.authorization || '';
    if (auth !== `Bearer ${secret}`) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }
    const u = new URL(req.url || '/', `http://${host}:${opts.port}`);
    const method = (req.method || 'GET').toUpperCase();

    try {
      if (method === 'GET' && u.pathname === '/status') {
        return sendJson(res, 200, runtime.getStatus());
      }
      if (method === 'GET' && u.pathname === '/inbox') {
        const visitorAddress = u.searchParams.get('visitor') || undefined;
        return sendJson(res, 200, { messages: runtime.getPendingMessages({ visitorAddress }) });
      }
      if (method === 'GET' && u.pathname === '/wait') {
        const timeoutSec = Number(u.searchParams.get('timeoutSec') || 25);
        const messages = await runtime.waitForMessages(timeoutSec * 1000);
        return sendJson(res, 200, { messages });
      }
      if (method === 'GET' && u.pathname === '/peers') {
        return sendJson(res, 200, { peers: await runtime.listPeers() });
      }
      if (method === 'GET' && u.pathname === '/profile') {
        const addr = u.searchParams.get('visitor') || '';
        if (!addr) return sendJson(res, 400, { error: 'Missing visitor query param' });
        return sendJson(res, 200, { profile: await runtime.getVisitorProfile(addr) });
      }
      if (method === 'PUT' && u.pathname === '/profile') {
        const body = await readJsonBody(req);
        const addr = String(body.visitorAddress || '');
        if (!addr) return sendJson(res, 400, { error: 'Missing visitorAddress' });
        const profile = await runtime.updateVisitorProfile(addr, {
          ...(body.displayName !== undefined ? { displayName: String(body.displayName) } : {}),
          ...(Array.isArray(body.tags) ? { tags: body.tags.map(String) } : {}),
          ...(body.notes !== undefined ? { notes: String(body.notes) } : {}),
        });
        return sendJson(res, 200, { profile });
      }
      if (method === 'POST' && u.pathname === '/reply') {
        const body = await readJsonBody(req);
        const addr = String(body.visitorAddress || '');
        const text = String(body.text || '');
        if (!addr || !text) return sendJson(res, 400, { error: 'visitorAddress and text are required' });
        return sendJson(res, 200, await runtime.reply(addr, text));
      }
      if (method === 'POST' && u.pathname === '/reply-image') {
        const body = await readJsonBody(req);
        const addr = String(body.visitorAddress || '');
        const filePath = String(body.filePath || '');
        if (!addr || !filePath) return sendJson(res, 400, { error: 'visitorAddress and filePath are required' });
        if (!existsSync(filePath)) return sendJson(res, 400, { error: `File not found: ${filePath}` });
        return sendJson(
          res,
          200,
          await runtime.replyImage(addr, filePath, body.caption ? String(body.caption) : undefined)
        );
      }
      if (method === 'POST' && u.pathname === '/handoff') {
        const body = await readJsonBody(req);
        const addr = String(body.visitorAddress || '');
        if (!addr) return sendJson(res, 400, { error: 'visitorAddress is required' });
        const result = await runtime.handoff(addr, {
          ...(body.toSeatId ? { toSeatId: String(body.toSeatId) } : {}),
          ...(body.note ? { note: String(body.note) } : {}),
          ...(body.notifyVisitor ? { notifyVisitor: String(body.notifyVisitor) } : {}),
          ...(typeof body.muteMs === 'number' ? { muteMs: body.muteMs } : {}),
        });
        return sendJson(res, 200, result);
      }
      if (method === 'POST' && u.pathname === '/stop') {
        sendJson(res, 200, { ok: true });
        setTimeout(() => {
          void (opts.onStop ? opts.onStop() : runtime.agent.stop({ setOffline: true })).finally(() => {
            server.close();
          });
        }, 50);
        return;
      }
      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      return sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, host, () => resolve());
  });
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : opts.port;

  const meta: DaemonMeta = {
    pid: process.pid,
    host,
    port: actualPort,
    secret,
    account: runtime.agent.account,
    seatName: runtime.agent.seat.displayName,
    startedAt: new Date().toISOString(),
  };
  writeFileSync(metaPath, JSON.stringify(meta, null, 2) + '\n', { mode: 0o600 });

  return {
    host,
    port: actualPort,
    secret,
    metaPath,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

export function loadDaemonMeta(dataDir: string): DaemonMeta {
  const metaPath = join(dataDir, 'daemon.json');
  if (!existsSync(metaPath)) {
    throw new Error(
      `TapePing agent daemon is not running (missing ${metaPath}). Start it with: npx tapeping-agent daemon`
    );
  }
  return JSON.parse(readFileSync(metaPath, 'utf8')) as DaemonMeta;
}
