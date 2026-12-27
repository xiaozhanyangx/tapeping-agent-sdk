import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPair, hex, makeSelfNotice, newSelfIdentity, publishSelfKey, selfAuth, signSelfNotice } from '@taperelay/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AgentBridgeRuntime,
  FileStateStore,
  FrameReassembler,
  TapePingAgent,
  buildMediaEnvelope,
  buildTextEnvelope,
  createMcpHandler,
  decodeFileRef,
  encodeFrames,
  extractVisitorMeta,
  extractWallet,
  normalizeAddress,
  startLocalControlServer,
} from '../src/index.js';

const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const d of tempDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

function createSeatFixture() {
  const host = 'relay1.taperelay.com:4246';
  const id = newSelfIdentity({ host });
  const kp = generateKeyPair();
  return {
    seatId: 'seat_ai',
    auth: selfAuth(id.privateKey, host),
    encKp: kp,
    deskIdentity: {
      account: id.account,
      host,
      signPrivateKeyHex: hex(id.privateKey),
      encPublicKeyHex: hex(kp.publicKey),
      encSecretKeyHex: hex(kp.secretKey),
      inviteToken: 'inv_tok_123',
      keyPublished: true,
      allowedVisitors: [],
    },
  };
}

function createVisitorFixture() {
  const host = 'relay1.taperelay.com:4246';
  const id = newSelfIdentity({ host });
  const kp = generateKeyPair();
  return {
    account: id.account,
    auth: selfAuth(id.privateKey, host),
    encKp: kp,
  };
}

describe('protocol helpers', () => {
  it('round-trips single, multi-part, and inline media image frames', () => {
    const from = 'key:0x' + '1'.repeat(40) + '@relay1.taperelay.com:4246';
    const reassembler = new FrameReassembler();

    // Single text frame
    const textEnv = buildTextEnvelope(from, 'Alice', 'Hello world');
    const textFrames = encodeFrames(textEnv);
    expect(textFrames).toHaveLength(1);
    const decodedText = reassembler.decode(from, textFrames[0]);
    expect(decodedText?.env.text).toBe('Hello world');

    // Multi-part binary image (random incompressible bytes > 6 KB)
    const imgBytes = new Uint8Array(randomBytes(6400));
    const mediaEnv = buildMediaEnvelope({
      from,
      name: 'Alice',
      kind: 'image',
      mime: 'image/png',
      fname: 'shot.png',
      size: imgBytes.length,
    });
    const mediaFrames = encodeFrames(mediaEnv, imgBytes);
    expect(mediaFrames.length).toBeGreaterThan(1);

    let result = null;
    for (const f of mediaFrames) {
      result = reassembler.decode(from, f);
    }
    expect(result?.env.type).toBe('media');
    expect(result?.env.fname).toBe('shot.png');
    expect(Buffer.from(result!.blob)).toEqual(Buffer.from(imgBytes));
  });

  it('decodes file refs and extracts visitor metadata', () => {
    const envSha = Buffer.alloc(32, 0xab);
    const srv = Buffer.from('relay1.taperelay.com:4246', 'utf8');
    const refBuf = Buffer.concat([Buffer.from([1, 1]), envSha, Buffer.from([1, srv.length]), srv]);
    const ref = decodeFileRef(refBuf.toString('base64url'));
    expect(ref?.envelopes).toEqual(['ab'.repeat(32)]);
    expect(ref?.servers).toEqual(['relay1.taperelay.com:4246']);

    const meta = extractVisitorMeta('[访客资料：小明 | ID: u_99]\n请问怎么退款？');
    expect(meta.visitorName).toBe('小明');
    expect(meta.visitorId).toBe('u_99');
    expect(meta.cleanText).toBe('请问怎么退款？');

    expect(normalizeAddress('0x' + 'A'.repeat(40) + '@relay1.taperelay.com:4246')).toBe(
      'key:0x' + 'a'.repeat(40) + '@relay1.taperelay.com:4246'
    );
    expect(extractWallet('key:0x' + 'a'.repeat(40) + '@relay1.taperelay.com:4246')).toBe(
      '0x' + 'a'.repeat(40)
    );
  });

  it('persists state in FileStateStore across reloads', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tp-sdk-'));
    tempDirs.push(dir);
    const file = join(dir, 'state.json');
    const store = new FileStateStore(file);
    store.save({
      allowedVisitors: ['key:0x' + '1'.repeat(40) + '@relay1.taperelay.com:4246'],
      seenIds: ['msg_1'],
      historyByVisitor: { v1: [{ direction: 'incoming', text: 'hi', createdAt: 1 }] },
      mutedUntilByVisitor: { v1: 123456 },
    });
    const loaded = new FileStateStore(file).load();
    expect(loaded.seenIds).toEqual(['msg_1']);
    expect(loaded.historyByVisitor.v1[0].text).toBe('hi');
    expect(loaded.mutedUntilByVisitor.v1).toBe(123456);
  });
});

describe('TapePingAgent end-to-end mocked lifecycle', () => {
  it('connects with token, heartbeats, receives inline image, replies, hands off & mutes, skips stale backlog, and goes offline on stop', async () => {
    const seat = createSeatFixture();
    const visitor = createVisitorFixture();
    const nowSec = Math.floor(Date.now() / 1000);

    // Prepare 1 fresh inline image message and 1 stale message (2 hours old)
    const imgData = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const freshFrame = encodeFrames(
      buildMediaEnvelope({
        from: visitor.account,
        name: 'Bob',
        kind: 'image',
        mime: 'image/png',
        fname: 'error.png',
        size: imgData.length,
        text: '我要退款',
        ts: Date.now(),
      }),
      imgData
    )[0];
    const freshNotice = await signSelfNotice(
      visitor.auth,
      makeSelfNotice({
        from: visitor.account,
        to: seat.deskIdentity.account,
        message: freshFrame,
        recipientKey: seat.encKp.publicKey,
        ownKey: visitor.encKp.publicKey,
        createdAt: nowSec,
      })
    );

    const staleFrame = encodeFrames(
      buildTextEnvelope(visitor.account, 'Bob', '2小时前的旧消息', {
        ts: Date.now() - 7200 * 1000,
      })
    )[0];
    const staleNotice = await signSelfNotice(
      visitor.auth,
      makeSelfNotice({
        from: visitor.account,
        to: seat.deskIdentity.account,
        message: staleFrame,
        recipientKey: seat.encKp.publicKey,
        ownKey: visitor.encKp.publicKey,
        createdAt: nowSec - 7200,
      })
    );

    // Capture real signed self-key records so @taperelay/client cryptographic verification passes
    const keyRecords = new Map<string, string>();
    const captureKey = async (authObj: ReturnType<typeof selfAuth>, pubKey: Uint8Array) => {
      const captureFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const u = String(input);
        if (init?.method === 'PUT' && u.includes('/v1/keys/')) {
          keyRecords.set(authObj.account, typeof init.body === 'string' ? init.body : new TextDecoder().decode(init.body as Uint8Array));
          return Response.json({ createdAt: nowSec });
        }
        return Response.json({ ok: true });
      }) as unknown as typeof fetch;
      await publishSelfKey(captureFetch, authObj, pubKey, { now: nowSec });
    };
    await captureKey(seat.auth, seat.encKp.publicKey);
    await captureKey(visitor.auth, visitor.encKp.publicKey);

    const calls: Array<{ url: string; method: string; body?: any }> = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method || 'GET';
      const parsedBody =
        typeof init?.body === 'string'
          ? JSON.parse(init.body)
          : init?.body instanceof Uint8Array
            ? JSON.parse(new TextDecoder().decode(init.body))
            : undefined;
      calls.push({ url, method, body: parsedBody });

      if (url.endsWith('/api/seat/me')) {
        return Response.json({
          seat: {
            id: seat.seatId,
            siteId: 'site_1',
            agentId: 'ai_1',
            username: 'ai_bot',
            displayName: 'AI Support',
            relayAccount: seat.deskIdentity.account,
            status: 'online',
          },
          deskIdentity: seat.deskIdentity,
          site: { id: 'site_1', siteKey: 'cc_demo', name: 'Demo' },
        });
      }
      if (url.endsWith('/api/seat/heartbeat')) {
        return Response.json({ ok: true, status: 'online', ttlSeconds: 90 });
      }
      if (url.endsWith('/api/seat/status')) {
        return Response.json({ ok: true, status: parsedBody?.status });
      }
      if (url.includes('/v1/keys/')) {
        const acct = decodeURIComponent(url.split('/v1/keys/')[1].split('?')[0]);
        const record = keyRecords.get(acct);
        if (record) {
          return new Response(record, { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return Response.json({ error: 'not found' }, { status: 404 });
      }
      if (url.includes('/v1/senders')) {
        return Response.json({ ok: true });
      }
      if (url.includes('/v1/inbox/') && method === 'GET') {
        return Response.json({
          items: [
            { id: staleNotice.id, ...JSON.parse(staleNotice.body) },
            { id: freshNotice.id, ...JSON.parse(freshNotice.body) },
          ],
          next: null,
        });
      }
      if (url.includes('/v1/inbox/') && url.endsWith('/read')) {
        return Response.json({ ok: true });
      }
      if (url.includes('/v1/notices') && method === 'POST') {
        return Response.json({ ok: true, id: 'notice_out' });
      }
      if (url.includes('/v1/notices/stream') || url.includes('/v1/events') || url.includes('/v1/subscribe')) {
        // Return a stream that stays open until aborted
        return new Response(new ReadableStream({ start() {} }), {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      if (url.endsWith('/api/sites/site_1/transfers') && method === 'GET') {
        return Response.json({
          transfers: [],
          peers: [
            { id: seat.seatId, displayName: 'AI Support', relayAccount: seat.deskIdentity.account, status: 'online' },
            { id: 'seat_human', displayName: 'Human CS', relayAccount: 'key:0x' + '9'.repeat(40) + '@relay1.taperelay.com:4246', status: 'online' },
          ],
        });
      }
      if (url.endsWith('/api/sites/site_1/transfers') && method === 'POST') {
        return Response.json(
          {
            transfer: { id: 'trf_1' },
            targetSeat: {
              id: 'seat_human',
              displayName: 'Human CS',
              relayAccount: 'key:0x' + '9'.repeat(40) + '@relay1.taperelay.com:4246',
              status: 'online',
            },
          },
          { status: 201 }
        );
      }
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;

    const agent = await TapePingAgent.connect({
      baseUrl: 'https://tapeping.com',
      token: 'tp_seat_' + '1'.repeat(48),
      fetchImpl: mockFetch,
      autoOfflineOnExit: false,
      maxOfflineAgeSec: 600,
    });

    const errors: string[] = [];
    agent.onError((err) => errors.push(err.message));
    const received: Array<{ text: string; kind: string; dataUrl: string | null }> = [];
    agent.onMessage(async (ctx) => {
      received.push({
        text: ctx.text,
        kind: ctx.kind,
        dataUrl: ctx.attachment?.toDataUrl() ?? null,
      });
      await ctx.reply('正在为您处理');
      const res = await ctx.handoff({ note: '用户申请退款' });
      expect(res.targetSeat.id).toBe('seat_human');
    });

    await agent.start();

    // Only the fresh image message triggered onMessage (stale 2h-old message was skipped!)
    expect(received).toHaveLength(1);
    expect(received[0].kind).toBe('image');
    expect(received[0].text).toBe('我要退款');
    expect(received[0].dataUrl).toBe(`data:image/png;base64,${Buffer.from(imgData).toString('base64')}`);

    // Visitor is now muted for AI auto-replies after handoff
    expect(errors).toEqual([]);
    expect(agent.isVisitorMuted(visitor.account)).toBe(true);

    // Heartbeat fired on start
    expect(calls.some((c) => c.url.endsWith('/api/seat/heartbeat'))).toBe(true);

    // Transfer posted to online human seat
    const trfCall = calls.find((c) => c.url.endsWith('/api/sites/site_1/transfers') && c.method === 'POST');
    expect(trfCall?.body.toSeatId).toBe('seat_human');
    expect(trfCall?.body.note).toBe('用户申请退款');

    await agent.stop({ setOffline: true });

    // Graceful stop marks seat offline
    const offCall = calls.find((c) => c.url.endsWith('/api/seat/status') && c.method === 'PATCH');
    expect(offCall?.body.status).toBe('offline');
  });

  it('automatically falls back to 443 /api/relay-proxy when direct :4246 returns HTTP 503', async () => {
    const seat = createSeatFixture();
    const visitor = createVisitorFixture();
    const nowSec = Math.floor(Date.now() / 1000);

    const keyRecords = new Map<string, string>();
    const captureKey = async (authObj: ReturnType<typeof selfAuth>, pubKey: Uint8Array) => {
      const captureFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const u = String(input);
        if (init?.method === 'PUT' && u.includes('/v1/keys/')) {
          keyRecords.set(
            authObj.account,
            typeof init.body === 'string' ? init.body : new TextDecoder().decode(init.body as Uint8Array)
          );
          return Response.json({ createdAt: nowSec });
        }
        return Response.json({ ok: true });
      }) as unknown as typeof fetch;
      await publishSelfKey(captureFetch, authObj, pubKey, { now: nowSec });
    };
    await captureKey(seat.auth, seat.encKp.publicKey);
    await captureKey(visitor.auth, visitor.encKp.publicKey);

    const frame = encodeFrames(buildTextEnvelope(visitor.account, 'Eve', '走 443 代理也能收到吗？'))[0];
    const signedMsg = await signSelfNotice(
      visitor.auth,
      makeSelfNotice({
        from: visitor.account,
        to: seat.deskIdentity.account,
        message: frame,
        recipientKey: seat.encKp.publicKey,
        ownKey: visitor.encKp.publicKey,
        createdAt: nowSec,
      })
    );

    const seenUrls: string[] = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method || 'GET';
      seenUrls.push(url);

      // Simulate cloud PC / outbound proxy returning 503 on direct :4246
      if (url.startsWith('https://relay1.taperelay.com:4246/')) {
        return new Response('Service Unavailable', { status: 503 });
      }
      if (url.endsWith('/api/seat/me')) {
        return Response.json({
          seat: {
            id: seat.seatId,
            siteId: 'site_1',
            agentId: 'ai_1',
            username: 'ai_bot',
            displayName: 'AI Support',
            relayAccount: seat.deskIdentity.account,
            status: 'online',
          },
          deskIdentity: seat.deskIdentity,
          site: { id: 'site_1', siteKey: 'cc_demo', name: 'Demo' },
        });
      }
      if (url.endsWith('/api/seat/heartbeat')) {
        return Response.json({ ok: true, status: 'online', ttlSeconds: 90 });
      }
      if (url.endsWith('/api/seat/status')) {
        return Response.json({ ok: true, status: 'offline' });
      }
      if (url.startsWith('https://tapeping.com/api/relay-proxy/relay1.taperelay.com:4246/v1/keys/')) {
        const acct = decodeURIComponent(url.split('/v1/keys/')[1].split('?')[0]);
        const record = keyRecords.get(acct);
        if (record) {
          return new Response(record, { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return Response.json({ error: 'not found' }, { status: 404 });
      }
      if (url.includes('/api/relay-proxy/') && url.includes('/v1/inbox/') && method === 'GET') {
        return Response.json({
          items: [{ id: signedMsg.id, ...JSON.parse(signedMsg.body) }],
          next: null,
        });
      }
      if (url.includes('/api/relay-proxy/') && (url.includes('/v1/notices/stream') || url.includes('/v1/events') || url.includes('/v1/subscribe'))) {
        return new Response(new ReadableStream({ start() {} }), {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;

    const errors: string[] = [];
    const received: string[] = [];
    const agent = await TapePingAgent.connect({
      baseUrl: 'https://tapeping.com',
      token: 'tp_seat_' + '2'.repeat(48),
      fetchImpl: mockFetch,
      autoOfflineOnExit: false,
      inboxPollIntervalSec: 0,
    });
    agent.onError((e) => errors.push(e.message));
    agent.onMessage(async (ctx) => {
      received.push(ctx.text);
      await ctx.reply('已通过 443 代理回复');
    });

    await agent.start();

    expect(errors).toEqual([]);
    expect(agent.usingRelayProxy).toBe(true);
    expect(received).toEqual(['走 443 代理也能收到吗？']);
    expect(seenUrls.some((u) => u.startsWith('https://tapeping.com/api/relay-proxy/relay1.taperelay.com:4246/v1/keys/'))).toBe(true);
    expect(seenUrls.some((u) => u.startsWith('https://tapeping.com/api/relay-proxy/relay1.taperelay.com:4246/v1/outbox'))).toBe(true);

    await agent.stop({ setOffline: true });
  });

  it('supports direct Agent control via MCP handler and localhost daemon server (no LLM API key)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tp-bridge-'));
    tempDirs.push(dir);
    const seat = createSeatFixture();
    const visitor = createVisitorFixture();
    const nowSec = Math.floor(Date.now() / 1000);

    const keyRecords = new Map<string, string>();
    const captureKey = async (authObj: ReturnType<typeof selfAuth>, pubKey: Uint8Array) => {
      const captureFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const u = String(input);
        if (init?.method === 'PUT' && u.includes('/v1/keys/')) {
          keyRecords.set(
            authObj.account,
            typeof init.body === 'string' ? init.body : new TextDecoder().decode(init.body as Uint8Array)
          );
          return Response.json({ createdAt: nowSec });
        }
        return Response.json({ ok: true });
      }) as unknown as typeof fetch;
      await publishSelfKey(captureFetch, authObj, pubKey, { now: nowSec });
    };
    await captureKey(seat.auth, seat.encKp.publicKey);
    await captureKey(visitor.auth, visitor.encKp.publicKey);

    const imgBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 99, 100]);
    const mediaFrame = encodeFrames(
      buildMediaEnvelope({
        from: visitor.account,
        name: 'Carol',
        kind: 'image',
        mime: 'image/png',
        fname: 'bug.png',
        size: imgBytes.length,
        text: '这是报错截图',
        ts: Date.now(),
      }),
      imgBytes
    )[0];
    const signedMedia = await signSelfNotice(
      visitor.auth,
      makeSelfNotice({
        from: visitor.account,
        to: seat.deskIdentity.account,
        message: mediaFrame,
        recipientKey: seat.encKp.publicKey,
        ownKey: visitor.encKp.publicKey,
        createdAt: nowSec,
      })
    );

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method || 'GET';
      if (url.endsWith('/api/seat/me')) {
        return Response.json({
          seat: {
            id: seat.seatId,
            siteId: 'site_1',
            agentId: 'ai_1',
            username: 'ai_bot',
            displayName: 'Direct AI',
            relayAccount: seat.deskIdentity.account,
            status: 'online',
          },
          deskIdentity: seat.deskIdentity,
          site: { id: 'site_1', siteKey: 'cc_demo', name: 'Demo' },
        });
      }
      if (url.includes('/v1/keys/')) {
        const acct = decodeURIComponent(url.split('/v1/keys/')[1].split('?')[0]);
        const record = keyRecords.get(acct);
        if (record) return new Response(record, { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/v1/inbox/') && method === 'GET') {
        return Response.json({
          items: [{ id: signedMedia.id, ...JSON.parse(signedMedia.body) }],
          next: null,
        });
      }
      if (url.includes('/v1/notices/stream') || url.includes('/v1/events') || url.includes('/v1/subscribe')) {
        return new Response(new ReadableStream({ start() {} }), {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      if (url.endsWith('/api/sites/site_1/transfers') && method === 'GET') {
        return Response.json({
          transfers: [],
          peers: [
            { id: seat.seatId, displayName: 'Direct AI', relayAccount: seat.deskIdentity.account, status: 'online' },
            { id: 'seat_h', displayName: 'Human', relayAccount: 'key:0x' + '8'.repeat(40) + '@relay1.taperelay.com:4246', status: 'online' },
          ],
        });
      }
      if (url.endsWith('/api/sites/site_1/transfers') && method === 'POST') {
        return Response.json(
          {
            transfer: { id: 'trf_mcp' },
            targetSeat: {
              id: 'seat_h',
              displayName: 'Human',
              relayAccount: 'key:0x' + '8'.repeat(40) + '@relay1.taperelay.com:4246',
              status: 'online',
            },
          },
          { status: 201 }
        );
      }
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;

    const agent = await TapePingAgent.connect({
      baseUrl: 'https://tapeping.com',
      token: 'tp_seat_' + '3'.repeat(48),
      fetchImpl: mockFetch,
      autoOfflineOnExit: false,
      inboxPollIntervalSec: 0,
    });
    const runtime = new AgentBridgeRuntime(agent, { dataDir: dir });
    await agent.start();

    // 1. Test MCP initialize, tools/list, pending screenshot saved to disk, reply & clear
    const mcp = createMcpHandler(runtime);
    const initResp = await mcp({ id: 1, method: 'initialize' });
    expect((initResp?.result as any).serverInfo.name).toBe('@tapeping/agent-sdk');

    const toolsResp = await mcp({ id: 2, method: 'tools/list' });
    expect((toolsResp?.result as any).tools.length).toBeGreaterThanOrEqual(9);

    const pendingResp = await mcp({ id: 3, method: 'tools/call', params: { name: 'tapeping_get_pending_messages', arguments: {} } });
    const pendingData = JSON.parse((pendingResp?.result as any).content[0].text);
    expect(pendingData.messages).toHaveLength(1);
    const savedPath = pendingData.messages[0].attachment.filePath as string;
    expect(existsSync(savedPath)).toBe(true);
    expect(new Uint8Array(readFileSync(savedPath))).toEqual(imgBytes);

    // 2. Test localhost daemon control server auth & endpoints (ephemeral port 0)
    const ctrl = await startLocalControlServer(runtime, { port: 0, dataDir: dir });
    try {
      const unauth = await fetch(`http://${ctrl.host}:${ctrl.port}/status`);
      expect(unauth.status).toBe(401);

      const statusRes = await fetch(`http://${ctrl.host}:${ctrl.port}/status`, {
        headers: { Authorization: `Bearer ${ctrl.secret}` },
      });
      expect(statusRes.status).toBe(200);
      expect(((await statusRes.json()) as any).pendingCount).toBe(1);

      // Reply via MCP clears pending queue
      const replyResp = await mcp({
        id: 4,
        method: 'tools/call',
        params: {
          name: 'tapeping_reply',
          arguments: { visitorAddress: visitor.account, text: '我看到你的截图啦，这就帮你解决' },
        },
      });
      expect((replyResp?.result as any).isError).toBeFalsy();
      expect(runtime.getPendingMessages()).toHaveLength(0);

      // Handoff via localhost daemon works and mutes AI
      const handoffRes = await fetch(`http://${ctrl.host}:${ctrl.port}/handoff`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ctrl.secret}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ visitorAddress: visitor.account, note: '转给人工' }),
      });
      expect(handoffRes.status).toBe(200);
      expect(agent.isVisitorMuted(visitor.account)).toBe(true);
    } finally {
      await ctrl.close();
      await agent.stop({ setOffline: true });
    }
  });
});
