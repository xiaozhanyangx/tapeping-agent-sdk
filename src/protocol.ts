import { createHash, randomBytes } from 'node:crypto';
import { brotliCompressSync, brotliDecompressSync, constants as zlibConstants } from 'node:zlib';

export const TAPETAPE_VERSION = 1;
export const FRAME_SINGLE = 0x21;
export const FRAME_PART = 0x22;
export const FRAME_FILE = 0x23;
export const MAX_INLINE_BLOB = 96 * 1024;
export const MAX_INLINE_PLAINTEXT = 2800;
const PART_HEAD = 21;
const MAX_PARTS = 128;
const MAX_JSON = 128 << 10;
const MAX_ATTACHMENT = 170 << 10;
const MAX_INNER = 4 + MAX_JSON + MAX_ATTACHMENT;
const FAST_ABOVE = 256 << 10;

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

export function newRandomToken(byteLen = 16): string {
  return randomBytes(byteLen).toString('base64url');
}

export function normalizeAddress(raw: string): string {
  const clean = String(raw || '').trim().toLowerCase();
  if (/^0x[0-9a-f]{40}@/.test(clean)) return `key:${clean}`;
  return clean;
}

export function extractWallet(account: string): string {
  const norm = normalizeAddress(account);
  const m = norm.match(/^key:(0x[0-9a-f]{40})@/);
  return m ? m[1] : '';
}

export function encodeInner(env: TapeEnvelope, blob?: Uint8Array): Uint8Array {
  const json = Buffer.from(JSON.stringify(env), 'utf8');
  if (json.length > MAX_JSON) {
    throw new Error(`Envelope JSON too large (${json.length} > ${MAX_JSON})`);
  }
  const extra = blob && blob.byteLength > 0 ? Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength) : null;
  const head = Buffer.allocUnsafe(4);
  head.writeUInt32BE(json.length, 0);
  return extra ? Buffer.concat([head, json, extra]) : Buffer.concat([head, json]);
}

export function decodeInner(inner: Uint8Array): { env: TapeEnvelope; blob: Uint8Array } | null {
  if (inner.byteLength < 4) return null;
  const buf = Buffer.from(inner.buffer, inner.byteOffset, inner.byteLength);
  const jsonLen = buf.readUInt32BE(0);
  if (jsonLen === 0 || 4 + jsonLen > buf.length || jsonLen > MAX_JSON) return null;
  try {
    const env = JSON.parse(buf.subarray(4, 4 + jsonLen).toString('utf8')) as TapeEnvelope;
    if (!env || typeof env !== 'object' || typeof env.type !== 'string') return null;
    const blob = buf.subarray(4 + jsonLen);
    return { env, blob: new Uint8Array(blob.buffer, blob.byteOffset, blob.byteLength) };
  } catch {
    return null;
  }
}

export function brotliPack(inner: Uint8Array): Buffer {
  const input = Buffer.from(inner.buffer, inner.byteOffset, inner.byteLength);
  return brotliCompressSync(input, {
    params: {
      [zlibConstants.BROTLI_PARAM_QUALITY]: input.length > FAST_ABOVE ? 4 : 9,
      [zlibConstants.BROTLI_PARAM_SIZE_HINT]: input.length,
    },
  });
}

export function brotliUnpack(packed: Uint8Array): Uint8Array {
  const input = Buffer.from(packed.buffer, packed.byteOffset, packed.byteLength);
  const out = brotliDecompressSync(input, { maxOutputLength: MAX_INNER + 1 });
  if (out.length > MAX_INNER) throw new Error('Decompressed frame exceeds protocol limit');
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

export function encodeFrames(env: TapeEnvelope, blob?: Uint8Array): Uint8Array[] {
  const inner = encodeInner(env, blob);
  const packed = brotliPack(inner);
  if (packed.length < MAX_INLINE_PLAINTEXT) {
    const single = Buffer.concat([Buffer.from([FRAME_SINGLE]), packed]);
    return [new Uint8Array(single.buffer, single.byteOffset, single.byteLength)];
  }
  const room = MAX_INLINE_PLAINTEXT - PART_HEAD;
  const total = Math.ceil(packed.length / room);
  if (total > MAX_PARTS) {
    throw new Error(`Payload requires ${total} frames (max ${MAX_PARTS})`);
  }
  const msgId = createHash('sha256').update(inner).digest().subarray(0, 16);
  const frames: Uint8Array[] = [];
  for (let i = 0; i < total; i++) {
    const idx = Buffer.allocUnsafe(4);
    idx.writeUInt16BE(i, 0);
    idx.writeUInt16BE(total, 2);
    const chunk = packed.subarray(i * room, Math.min((i + 1) * room, packed.length));
    const frame = Buffer.concat([Buffer.from([FRAME_PART]), msgId, idx, chunk]);
    frames.push(new Uint8Array(frame.buffer, frame.byteOffset, frame.byteLength));
  }
  return frames;
}

export type ParsedFrame =
  | { kind: 'single'; packed: Uint8Array }
  | { kind: 'part'; msgId: string; index: number; total: number; chunk: Uint8Array }
  | { kind: 'file' }
  | { kind: 'unknown' };

export function parseFrame(payload: Uint8Array): ParsedFrame {
  if (!payload.byteLength) return { kind: 'unknown' };
  const buf = Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  const kind = buf[0];
  const rest = buf.subarray(1);
  if (kind === FRAME_SINGLE) {
    return { kind: 'single', packed: new Uint8Array(rest.buffer, rest.byteOffset, rest.byteLength) };
  }
  if (kind === FRAME_FILE) {
    return { kind: 'file' };
  }
  if (kind === FRAME_PART) {
    if (rest.length < PART_HEAD) return { kind: 'unknown' };
    const index = rest.readUInt16BE(16);
    const total = rest.readUInt16BE(18);
    if (!(total > 0 && total <= MAX_PARTS && index < total)) return { kind: 'unknown' };
    const chunk = rest.subarray(20);
    return {
      kind: 'part',
      msgId: rest.subarray(0, 16).toString('hex'),
      index,
      total,
      chunk: new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength),
    };
  }
  return { kind: 'unknown' };
}

export class FrameReassembler {
  private pending = new Map<string, { at: number; total: number; chunks: Map<number, Uint8Array> }>();

  constructor(private readonly ttlMs = 24 * 3600 * 1000) {}

  decode(from: string, rawPayload: Uint8Array): { env: TapeEnvelope; blob: Uint8Array } | null {
    const parsed = parseFrame(rawPayload);
    if (parsed.kind === 'single') {
      try {
        return decodeInner(brotliUnpack(parsed.packed));
      } catch {
        return null;
      }
    }
    if (parsed.kind !== 'part') return null;

    const now = Date.now();
    for (const [k, v] of this.pending) {
      if (now - v.at > this.ttlMs) this.pending.delete(k);
    }
    const key = `${from}/${parsed.msgId}`;
    const slot = this.pending.get(key) ?? {
      at: now,
      total: parsed.total,
      chunks: new Map<number, Uint8Array>(),
    };
    if (slot.total !== parsed.total) return null;
    slot.chunks.set(parsed.index, parsed.chunk);
    this.pending.set(key, slot);
    if (slot.chunks.size < slot.total) return null;
    this.pending.delete(key);

    let totalLen = 0;
    const ordered: Uint8Array[] = [];
    for (let i = 0; i < slot.total; i++) {
      const part = slot.chunks.get(i);
      if (!part) return null;
      ordered.push(part);
      totalLen += part.byteLength;
    }
    const joined = new Uint8Array(totalLen);
    let offset = 0;
    for (const part of ordered) {
      joined.set(part, offset);
      offset += part.byteLength;
    }
    try {
      return decodeInner(brotliUnpack(joined));
    } catch {
      return null;
    }
  }
}

export function buildHelloEnvelope(from: string, name: string, token: string, ts = Date.now()): TapeEnvelope {
  return { v: TAPETAPE_VERSION, id: newRandomToken(16), ts, from, name, type: 'hello', token };
}

export function buildHelloOkEnvelope(from: string, name: string, ts = Date.now()): TapeEnvelope {
  return { v: TAPETAPE_VERSION, id: newRandomToken(16), ts, from, name, type: 'hello_ok' };
}

export function buildReadEnvelope(from: string, targets: string[], ts = Date.now()): TapeEnvelope {
  return { v: TAPETAPE_VERSION, id: newRandomToken(16), ts, from, type: 'read', targets };
}

export function buildTextEnvelope(
  from: string,
  name: string,
  text: string,
  opts?: { reply?: string; ts?: number }
): TapeEnvelope {
  return {
    v: TAPETAPE_VERSION,
    id: newRandomToken(16),
    ts: opts?.ts ?? Date.now(),
    from,
    name,
    type: 'text',
    text,
    ...(opts?.reply ? { reply: opts.reply } : {}),
  };
}

export function buildMediaEnvelope(params: {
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
}): TapeEnvelope {
  return {
    v: TAPETAPE_VERSION,
    id: newRandomToken(16),
    ts: params.ts ?? Date.now(),
    from: params.from,
    name: params.name,
    type: 'media',
    kind: params.kind,
    mime: params.mime,
    fname: params.fname,
    size: params.size,
    ...(params.w ? { w: params.w } : {}),
    ...(params.h ? { h: params.h } : {}),
    ...(params.text ? { text: params.text } : {}),
    ...(params.ref ? { ref: params.ref } : {}),
    ...(params.reply ? { reply: params.reply } : {}),
  };
}

export function decodeFileRef(refBase64Url: string): { envelopes: string[]; servers: string[] } | null {
  try {
    const bytes = Buffer.from(refBase64Url.trim(), 'base64url');
    if (bytes.length < 3 || bytes[0] !== 1) return null;
    let pos = 1;
    const envCount = bytes[pos++];
    if (envCount === 0 || pos + envCount * 32 + 1 > bytes.length) return null;
    const envelopes: string[] = [];
    for (let i = 0; i < envCount; i++) {
      envelopes.push(bytes.subarray(pos, pos + 32).toString('hex'));
      pos += 32;
    }
    const srvCount = bytes[pos++];
    if (srvCount === 0 || srvCount > 8) return null;
    const servers: string[] = [];
    for (let i = 0; i < srvCount; i++) {
      if (pos >= bytes.length) return null;
      const len = bytes[pos++];
      if (len === 0 || pos + len > bytes.length) return null;
      const name = bytes.subarray(pos, pos + len).toString('utf8');
      pos += len;
      if (!/^[a-z0-9.-]+:[1-9][0-9]{0,4}$/.test(name)) return null;
      servers.push(name);
    }
    if (pos !== bytes.length) return null;
    return { envelopes, servers };
  } catch {
    return null;
  }
}

export function extractVisitorMeta(raw: string): {
  cleanText: string;
  visitorName?: string;
  visitorId?: string;
} {
  const m = raw.match(/^\[(?:会员|访客)(?:资料)?[：:]\s*([^\]]+)\]\s*\n?/);
  if (!m) return { cleanText: raw };
  const info = m[1];
  const cleanText = raw.slice(m[0].length);
  const idMatch = info.match(/ID[：:]\s*([^|,，\s]+)/i);
  const namePart = info.replace(/ID[：:][^|,，]+/i, '').replace(/[|,，]+/g, '').trim();
  return {
    cleanText: cleanText || raw,
    visitorName: namePart || undefined,
    visitorId: idMatch?.[1] || undefined,
  };
}
