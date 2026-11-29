/**
 * Abuse limits for the public bridge (RELEASE Phase 2): token buckets for
 * per-session message/byte rates, a sliding-window counter for per-IP new
 * connections, keyed concurrency counters (per IP, per target server), and
 * the client-IP resolution that honours X-Forwarded-For only behind a
 * trusted proxy.
 */
import * as net from 'net';
import { normalizeAddress } from './bridgeUtil.js';
import { sppAddressBytes } from './spp.js';

/** Classic token bucket: `ratePerSec` tokens refill continuously up to `burst`. */
export class TokenBucket {
  private tokens: number;
  private last: number;
  constructor(
    private readonly ratePerSec: number,
    private readonly burst: number,
    private readonly now: () => number = Date.now,
  ) {
    this.tokens = burst;
    this.last = now();
  }
  /** Take `cost` tokens if available. Returns false (and takes nothing) otherwise. */
  tryTake(cost = 1): boolean {
    const t = this.now();
    const elapsed = Math.max(0, t - this.last) / 1000;
    this.last = t;
    this.tokens = Math.min(this.burst, this.tokens + elapsed * this.ratePerSec);
    if (this.tokens < cost) return false;
    this.tokens -= cost;
    return true;
  }
}

/** Per-key "at most `limit` hits per `windowMs`" (exact sliding window). */
export class SlidingWindowCounter {
  private readonly hits = new Map<string, number[]>();
  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}
  /** Record a hit for `key`; true if it is within the limit. Rejected hits are
   *  not recorded, so a client hammering a closed door does not extend its ban. */
  hit(key: string): boolean {
    const t = this.now();
    const cutoff = t - this.windowMs;
    const list = (this.hits.get(key) ?? []).filter(x => x > cutoff);
    if (list.length >= this.limit) { this.hits.set(key, list); return false; }
    list.push(t);
    this.hits.set(key, list);
    return true;
  }
  /** Drop keys with no hits inside the window (call periodically). */
  sweep(): void {
    const cutoff = this.now() - this.windowMs;
    for (const [k, list] of this.hits) {
      if (list.every(x => x <= cutoff)) this.hits.delete(k);
    }
  }
  get size(): number { return this.hits.size; }
}

/** Concurrency counter per key (sessions per IP, sessions per server). */
export class KeyedCounter {
  private readonly counts = new Map<string, number>();
  get(key: string): number { return this.counts.get(key) ?? 0; }
  inc(key: string): number { const n = this.get(key) + 1; this.counts.set(key, n); return n; }
  dec(key: string): number {
    const n = Math.max(0, this.get(key) - 1);
    if (n === 0) this.counts.delete(key); else this.counts.set(key, n);
    return n;
  }
  entries(): [string, number][] { return [...this.counts.entries()]; }
}

/**
 * Closes a session only on SUSTAINED abuse: a few dropped messages (a burst
 * over the token bucket) are tolerated; more than `maxDrops` drops inside
 * `windowMs` means the peer is flooding and should be cut off.
 */
export class AbuseMeter {
  private drops: number[] = [];
  constructor(
    private readonly maxDrops: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}
  /** Record one dropped message; true when the session should be closed. */
  recordDrop(): boolean {
    const t = this.now();
    const cutoff = t - this.windowMs;
    this.drops = this.drops.filter(x => x > cutoff);
    this.drops.push(t);
    return this.drops.length > this.maxDrops;
  }
}

/**
 * The client's IP. Without a trusted proxy this is the socket peer address —
 * X-Forwarded-For is ignored, since any client can send it. With
 * `trustProxyHops` = N (BRIDGE_TRUST_PROXY), the Nth entry from the RIGHT of
 * X-Forwarded-For is used: each trusted proxy appends the address it saw, so
 * the rightmost N entries are written by our own proxies and anything to
 * their left is client-controlled. Falls back to the peer address when the
 * header is missing or shorter than N.
 */
export function clientIp(
  remoteAddress: string | undefined,
  headers: Record<string, string | string[] | undefined>,
  trustProxyHops: number,
  /** BRIDGE_CLIENT_IP_HEADER: a single-value header the edge proxy overwrites
   *  with the connecting client (the AWS host's nginx: x-real-ip). Wins when present. */
  clientIpHeader?: string,
): string {
  const peer = normalizeAddress(remoteAddress ?? 'unknown');
  if (trustProxyHops <= 0) return peer;
  if (clientIpHeader) {
    const h = headers[clientIpHeader.toLowerCase()];
    const v = (Array.isArray(h) ? h[0] : h)?.trim();
    if (v && net.isIP(v) !== 0) return normalizeAddress(v);
  }
  const raw = headers['x-forwarded-for'];
  const value = Array.isArray(raw) ? raw.join(',') : raw;
  if (!value) return peer;
  const parts = value.split(',').map(s => s.trim()).filter(s => s.length > 0);
  if (parts.length < trustProxyHops) return peer;
  return normalizeAddress(parts[parts.length - trustProxyHops]);
}

/**
 * Guard B's check (server.ts): the client address a trusted proxy's single-value header carries, or null when it is
 * absent or unusable under SPP. Usable = a real IP (net.isIP, and still one after IPv4-mapped normalisation), and
 * by its 16 SPP bytes (spp.ts) not all-zero, not ::1 in any spelling, not ff00::/8, and, as IPv4 or IPv4-mapped,
 * not 0.x, 127.x or 224-255.x (so 255.255.255.255 goes too). clientIp's own header branch stays the plain
 * net.isIP check so a bridge without SPP behaves as upstream.
 */
export function trustedClientIpHeader(
  headers: Record<string, string | string[] | undefined>,
  clientIpHeader: string,
): string | null {
  const h = headers[clientIpHeader.toLowerCase()];
  const v = (Array.isArray(h) ? h[0] : h)?.trim();
  if (!v || net.isIP(v) === 0) return null;
  const a = normalizeAddress(v);
  if (net.isIP(a) === 0) return null; // e.g. ::ffff:7f00:1 and ::ffff:0:0 lose their prefix and stop being addresses
  const b = sppAddressBytes(a);
  if (b.every((x) => x === 0)) return null; // unspecified (::, ::0, 0.0.0.0, 0000::0)
  if (b.subarray(0, 15).every((x) => x === 0) && b[15] === 1) return null; // ::1, ::0001, 0000::1, ...
  if (b[0] === 0xff) return null; // ff00::/8 multicast
  const mapped = b.subarray(0, 10).every((x) => x === 0) && b[10] === 0xff && b[11] === 0xff;
  if (mapped && (b[12] === 0 || b[12] === 127 || b[12] >= 224)) return null; // IPv4 0/8, loopback, multicast and above
  return a;
}

/** Loopback peers (local dev tools, the dev client) skip per-IP limits. */
export function isLoopbackAddress(ip: string): boolean {
  const a = normalizeAddress(ip);
  return a === '::1' || a.startsWith('127.');
}
