/**
 * Client ID Metadata Documents (an OAuth client_id that is an https URL): the bridge fetches an address a stranger
 * chose, so the fetch is held to what such a document needs. https on the default port, a public DNS name whose every
 * address is public (checked on the address the socket connects to, so a name can't change its answer in between), no
 * redirects, 64 KB, 5 s. Answers are kept an hour, failures a minute.
 */
import { lookup as dnsLookup } from 'node:dns';
import * as https from 'node:https';
import { BlockList, isIP } from 'node:net';

export const METADATA_MAX_BYTES = 64 * 1024;
const TIMEOUT_MS = 5000;
const KEEP_MS = 3_600_000;
const KEEP_FAILED_MS = 60_000;
const KEEP_MAX = 500;

const NOT_PUBLIC = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]] as const) NOT_PUBLIC.addSubnet(net, bits, 'ipv4');
// IPv6: only global unicast (2000::/3) is public, less the documentation, 6to4 and Teredo ranges (they can carry an IPv4 address).
for (const [net, bits] of [['2001:db8::', 32], ['2002::', 16], ['2001::', 32]] as const) NOT_PUBLIC.addSubnet(net, bits, 'ipv6');
const GLOBAL6 = new BlockList();
GLOBAL6.addSubnet('2000::', 3, 'ipv6');

/** Whether an address is on the public internet. */
export function isPublicAddress(address: string): boolean {
  const v = isIP(address);
  if (v === 4) return !NOT_PUBLIC.check(address, 'ipv4');
  if (v === 6) return GLOBAL6.check(address, 'ipv6') && !NOT_PUBLIC.check(address, 'ipv6');
  return false;
}

/** A client_id that may be fetched: https, default port, a dotted name, a path, no credentials or fragment. */
export function metadataUrlAllowed(url: string): boolean {
  if (url.length > 512) return false;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && !u.port && !u.username && !u.password && !u.hash && u.pathname.length > 1
      && u.hostname.includes('.') && !u.hostname.startsWith('[') && !isIP(u.hostname) && !/\.(local|localhost|internal|home|lan)$/i.test(u.hostname);
  } catch { return false; }
}

type Lookup = (host: string, opts: { all: true }, cb: (err: Error | null, addrs: Array<{ address: string; family: number }>) => void) => void;

/** One fetch, as the header says; rejects with why. `lookup` is for tests. */
export function fetchMetadata(url: string, lookup: Lookup = dnsLookup as unknown as Lookup): Promise<unknown> {
  if (!metadataUrlAllowed(url)) return Promise.reject(new Error('not a fetchable client id'));
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      headers: { accept: 'application/json', 'user-agent': 'webAC-connector' },
      agent: false,
      lookup: (host, _o, cb) => lookup(host, { all: true }, (err, addrs) => {
        if (err) { (cb as (e: Error) => void)(err); return; }
        if (!addrs.length || !addrs.every((a) => isPublicAddress(a.address))) { (cb as (e: Error) => void)(new Error('the client id is not on a public address')); return; }
        // Node asks for one address or all of them, depending on autoSelectFamily.
        if ((_o as { all?: boolean }).all) (cb as unknown as (e: null, a: typeof addrs) => void)(null, addrs);
        else (cb as unknown as (e: null, a: string, f: number) => void)(null, addrs[0].address, addrs[0].family);
      }),
    }, (res) => {
      if (res.statusCode !== 200) { res.destroy(); reject(new Error(`the client id answered ${res.statusCode}`)); return; }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => { size += c.length; if (size > METADATA_MAX_BYTES) { res.destroy(); reject(new Error('the client id document is too large')); return; } chunks.push(c); });
      res.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new Error('the client id document is not JSON')); } });
      res.on('error', reject);
    });
    // The whole exchange, not only silence: a server that drips bytes is cut too.
    const timer = setTimeout(() => req.destroy(new Error('the client id did not answer')), TIMEOUT_MS);
    req.on('close', () => clearTimeout(timer));
    req.on('error', reject);
  });
}

/** `fetchMetadata` with its answers kept (oauth.ts fetchJson). */
export function metadataFetcher(now: () => number, fetchOne: (url: string) => Promise<unknown> = fetchMetadata): (url: string) => Promise<unknown> {
  const kept = new Map<string, { until: number; answer: Promise<unknown> }>();
  return (url) => {
    const t = now();
    const had = kept.get(url);
    if (had && had.until > t) return had.answer;
    if (kept.size >= KEEP_MAX) for (const [k, v] of kept) { if (v.until <= t || kept.size >= KEEP_MAX) kept.delete(k); }
    const entry = { until: t + KEEP_MS, answer: fetchOne(url) };
    entry.answer.catch(() => { entry.until = now() + KEEP_FAILED_MS; });
    kept.set(url, entry);
    return entry.answer;
  };
}
