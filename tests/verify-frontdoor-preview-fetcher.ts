/**
 * DreamWeave front door preview: the chargen set fetcher, the intent policy
 * and the preview controller, over a synthetic set served by a fake fetch
 * (no dats). The real-set counts and the coverage walk are in
 * verify-frontdoor-preview-coverage.ts (local only).
 */
import { describe, expect, it, vi } from 'vitest';
import { gzipSync } from 'node:zlib';
import {
  hashBytes, objectPath, packPath, pointerPath, writePack, writePointer, ChargenSetError, type ChargenPackIndex,
} from '../packages/renderer/src/dreamweave/chargenSet/format.js';
import { ChargenSetFetcher, maxStoredFor, type FetchFn } from '../packages/renderer/src/dreamweave/frontdoor/preview/fetcher.js';
import { IntentRest, intentPrefetchAllowed, INTENT_REST_MS } from '../packages/renderer/src/dreamweave/frontdoor/preview/intent.js';
import { PreviewController, SPINNER_DELAY_MS, type ControllerEnv, type PreviewStatus } from '../packages/renderer/src/dreamweave/frontdoor/preview/controller.js';
import { filterLook, lookAppearanceData, lookRoots, type CharacterLook, type PreviewFigures } from '../packages/renderer/src/dreamweave/frontdoor/preview/figure.js';

const bytes = (n: number, seed: number): Uint8Array => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) & 0xff);

/** One heritage + sex: small A (deps X), small B (no deps), big X, big Y (deps Z), big Z. */
interface SetOverrides {
  /** Declared (index) size of X, instead of its real size. */
  xSize?: number;
  /** Declared (pointer) size of the pack, instead of its real size. */
  packSize?: number;
  /** The heritage the pack's own index claims (the pointer still files it under 1). */
  indexHeritage?: number;
}

function syntheticSet(o: SetOverrides = {}) {
  const A = 0x01000001, B = 0x01000002, X = 0x06000001, Y = 0x06000002, Z = 0x06000003;
  const payload = new Map<number, Uint8Array>([[A, bytes(100, 1)], [B, bytes(50, 2)], [X, bytes(9000, 3)], [Y, bytes(8000, 4)], [Z, bytes(7000, 5)]]);
  const e = (id: number) => ({ hash: hashBytes(payload.get(id)!), size: payload.get(id)!.byteLength });
  const index: ChargenPackIndex = {
    v: 1, heritage: o.indexHeritage ?? 1, gender: 1, files: {
      [A]: { ...e(A), deps: [X] }, [B]: e(B), [X]: { ...e(X), size: o.xSize ?? e(X).size, big: true }, [Y]: { ...e(Y), big: true, deps: [Z] }, [Z]: { ...e(Z), big: true },
    },
  };
  const raw = writePack(index, [{ id: A, data: payload.get(A)! }, { id: B, data: payload.get(B)! }]);
  const packHash = hashBytes(raw);
  const packStored = new Uint8Array(gzipSync(raw));
  const { bytes: pointerBytes } = writePointer({ portal: 'a'.repeat(64), chargen: 'b'.repeat(64), packs: [{ heritage: 1, gender: 1, hash: packHash, size: o.packSize ?? raw.byteLength, stored: packStored.byteLength }] });
  const tree = new Map<string, Uint8Array>([[pointerPath(), pointerBytes], [packPath(packHash), packStored]]);
  for (const id of [X, Y, Z]) tree.set(objectPath(e(id).hash), new Uint8Array(gzipSync(payload.get(id)!)));
  return { A, B, X, Y, Z, payload, tree, e, packHash };
}

/** A fake fetch over a path -> body map, recording every request. */
function fakeFetch(tree: Map<string, Uint8Array>, base = '/', contentLength = false) {
  const calls: Array<{ path: string; init?: RequestInit }> = [];
  let fail: ((path: string, n: number) => Response | Error | null) | null = null;
  const fn: FetchFn = async (url, init) => {
    const path = url.slice(base.length);
    calls.push({ path, init });
    const f = fail?.(path, calls.filter((c) => c.path === path).length);
    if (f instanceof Error) throw f;
    if (f) return f;
    const b = tree.get(path);
    if (!b) return new Response('nope', { status: 404 });
    return new Response(b.slice() as BlobPart, { status: 200, headers: contentLength ? { 'content-length': String(b.byteLength) } : {} });
  };
  return { fn, calls, setFail: (f: typeof fail) => { fail = f; } };
}

const noSleep = { sleep: async () => undefined };

describe('chargen set fetcher', () => {
  it('requests nothing on construction', () => {
    const s = syntheticSet();
    const f = fakeFetch(s.tree);
    new ChargenSetFetcher({ fetch: f.fn });
    expect(f.calls).toEqual([]);
  });

  it('first figure: pointer + pack + its big files; one click: one request', async () => {
    const s = syntheticSet();
    const f = fakeFetch(s.tree);
    const fx = new ChargenSetFetcher({ fetch: f.fn, ...noSleep });
    const first = await fx.ensure(1, 1, [s.A, s.B]);
    expect(first.fetched).toEqual([s.X]);
    expect(f.calls.map((c) => c.path)).toEqual([pointerPath(), expect.stringMatching(/^chargen\/v1\/p\//), objectPath(s.e(s.X).hash)]);
    expect(f.calls[0].init?.cache).toBe('no-cache');
    // The pack's small files and the big dep are resident and byte-exact.
    for (const id of [s.A, s.B, s.X]) expect(fx.resident.has(id)).toBe(true);
    expect(new Uint8Array(fx.resident.source().get(s.X)!)).toEqual(s.payload.get(s.X));

    const before = f.calls.length;
    const click = await fx.ensure(1, 1, [s.B]); // already resident: no request at all
    expect(click.fetched).toEqual([]);
    expect(f.calls.length).toBe(before);
    const click2 = await fx.ensure(1, 1, [s.Y]); // a big root with one big dep: one parallel batch
    expect(click2.fetched).toEqual([s.Y, s.Z]);
    expect(f.calls.length - before).toBe(2);
    expect(fx.stats.requests).toBe(5);
  });

  it('dedupes requests in flight and caches by hash', async () => {
    const s = syntheticSet();
    const f = fakeFetch(s.tree);
    const fx = new ChargenSetFetcher({ fetch: f.fn, ...noSleep });
    await Promise.all([fx.ensure(1, 1, [s.A]), fx.ensure(1, 1, [s.A]), fx.ensure(1, 1, [s.Y])]);
    const paths = f.calls.map((c) => c.path);
    expect(new Set(paths).size).toBe(paths.length);
    expect(paths.length).toBe(5); // pointer, pack, X, Y, Z
    fx.resident.forgetForTest([s.X]);
    await fx.ensure(1, 1, [s.A]); // back from the in-memory cache
    expect(f.calls.length).toBe(5);
    expect(fx.resident.has(s.X)).toBe(true);
  });

  it('rejects a hash mismatch, never uses the bytes, and does not retry it', async () => {
    const s = syntheticSet();
    const tampered = new Map(s.tree);
    tampered.set(objectPath(s.e(s.X).hash), new Uint8Array(gzipSync(bytes(9000, 99))));
    const f = fakeFetch(tampered);
    const fx = new ChargenSetFetcher({ fetch: f.fn, ...noSleep });
    await expect(fx.ensure(1, 1, [s.A])).rejects.toBeInstanceOf(ChargenSetError);
    expect(fx.resident.has(s.X)).toBe(false);
    expect(fx.stats.rejected).toBe(1);
    expect(f.calls.filter((c) => c.path === objectPath(s.e(s.X).hash)).length).toBe(1);
    // The same object with the right bytes later: a fresh request, accepted.
    const g = fakeFetch(s.tree);
    const fy = new ChargenSetFetcher({ fetch: g.fn, ...noSleep });
    await fy.ensure(1, 1, [s.A]);
    expect(fy.resident.has(s.X)).toBe(true);
  });

  it('rejects a tampered pack', async () => {
    const s = syntheticSet();
    const t = new Map(s.tree);
    for (const [k] of t) if (k.includes('/p/')) t.set(k, new Uint8Array(gzipSync(bytes(300, 7))));
    const fx = new ChargenSetFetcher({ fetch: fakeFetch(t).fn, ...noSleep });
    await expect(fx.pack(1, 1)).rejects.toThrow(/hash|bytes/);
  });

  it('retries a failed request with exponential backoff', async () => {
    const s = syntheticSet();
    const f = fakeFetch(s.tree);
    const xPath = objectPath(s.e(s.X).hash);
    f.setFail((path, n) => (path === xPath && n === 1 ? new TypeError('network down') : path === xPath && n === 2 ? new Response('', { status: 503 }) : null));
    const sleeps: number[] = [];
    const fx = new ChargenSetFetcher({ fetch: f.fn, backoffMs: 100, sleep: async (ms) => { sleeps.push(ms); } });
    await fx.ensure(1, 1, [s.A]);
    expect(fx.resident.has(s.X)).toBe(true);
    expect(sleeps).toEqual([100, 200]);
    expect(fx.stats.retries).toBe(2);
    expect(f.calls.filter((c) => c.path === xPath).length).toBe(3);
  });

  it('gives up after its attempts, and does not retry a 404', async () => {
    const s = syntheticSet();
    const f = fakeFetch(s.tree);
    const xPath = objectPath(s.e(s.X).hash);
    f.setFail((path) => (path === xPath ? new Response('', { status: 500 }) : null));
    const fx = new ChargenSetFetcher({ fetch: f.fn, attempts: 3, ...noSleep });
    await expect(fx.ensure(1, 1, [s.A])).rejects.toBeInstanceOf(ChargenSetError);
    expect(f.calls.filter((c) => c.path === xPath).length).toBe(3);

    const g = fakeFetch(new Map([...s.tree].filter(([k]) => k !== xPath)));
    const fy = new ChargenSetFetcher({ fetch: g.fn, attempts: 3, ...noSleep });
    await expect(fy.ensure(1, 1, [s.A])).rejects.toThrow(/404/);
    // A 404 is not retried with backoff: one retry of the same URL, then it stands.
    expect(g.calls.filter((c) => c.path === xPath).length).toBe(2);
    // A failed object is asked again on the next ensure (not cached as a failure).
    const h = fakeFetch(s.tree);
    const fz = new ChargenSetFetcher({ fetch: h.fn, attempts: 1, ...noSleep });
    h.setFail((path, n) => (path === xPath && n === 1 ? new Response('', { status: 503 }) : null));
    await expect(fz.ensure(1, 1, [s.A])).rejects.toThrow();
    await fz.ensure(1, 1, [s.A]);
    expect(fz.resident.has(s.X)).toBe(true);
  });

  /** 5 MB of zeros: about 5 KB of gzip. */
  const bomb = () => new Uint8Array(gzipSync(new Uint8Array(5 * 1024 * 1024)));

  it('an object bomb stops at its declared size: rejected, counted, never resident', async () => {
    const s = syntheticSet({ xSize: 100 });
    const t = new Map(s.tree);
    t.set(objectPath(s.e(s.X).hash), bomb());
    const fx = new ChargenSetFetcher({ fetch: fakeFetch(t).fn, ...noSleep });
    await expect(fx.ensure(1, 1, [s.A])).rejects.toThrow(/inflated past the declared 100 bytes/);
    expect(fx.stats.rejected).toBe(1);
    expect(fx.resident.has(s.X)).toBe(false);
  });

  it('a pack bomb stops at the pointer\'s declared size', async () => {
    const s = syntheticSet({ packSize: 100 });
    const t = new Map(s.tree);
    t.set(packPath(s.packHash), bomb());
    const fx = new ChargenSetFetcher({ fetch: fakeFetch(t).fn, ...noSleep });
    await expect(fx.pack(1, 1)).rejects.toThrow(/inflated past the declared 100 bytes/);
    expect(fx.stats.rejected).toBe(1);
    expect(fx.resident.size).toBe(0);
  });

  it('refuses a body whose Content-Length is over the allowance before reading it, and does not retry', async () => {
    const s = syntheticSet({ xSize: 100 });
    const t = new Map(s.tree);
    t.set(objectPath(s.e(s.X).hash), bomb()); // ~5 KB stored, the allowance for 100 bytes is 1125
    const f = fakeFetch(t, '/', true);
    const fx = new ChargenSetFetcher({ fetch: f.fn, ...noSleep });
    await expect(fx.ensure(1, 1, [s.A])).rejects.toThrow(/Content-Length \d+ is over the 1125 bytes allowed/);
    expect(fx.stats.rejected).toBe(1);
    expect(f.calls.filter((c) => c.path === objectPath(s.e(s.X).hash)).length).toBe(1);
    expect(maxStoredFor(100)).toBe(1125);
  });

  it('rejects a pack whose index is for another heritage + sex than the pointer says', async () => {
    const s = syntheticSet({ indexHeritage: 2 });
    const fx = new ChargenSetFetcher({ fetch: fakeFetch(s.tree).fn, ...noSleep });
    await expect(fx.pack(1, 1)).rejects.toThrow(/index is for another heritage \+ sex/);
    expect(fx.resident.size).toBe(0);
  });

  it('a failed pointer load is asked again on the next call', async () => {
    const s = syntheticSet();
    const f = fakeFetch(s.tree);
    f.setFail((path, n) => (path === pointerPath() && n === 1 ? new Response('', { status: 503 }) : null));
    const fx = new ChargenSetFetcher({ fetch: f.fn, attempts: 1, ...noSleep });
    await expect(fx.pointer()).rejects.toThrow(/503/);
    await expect(fx.pointer()).resolves.toMatchObject({ v: 1 });
    expect(f.calls.filter((c) => c.path === pointerPath()).length).toBe(2);
  });

  it('a 404 on a pack re-reads the pointer and follows it to the new pack', async () => {
    const old = syntheticSet();
    const next = syntheticSet({ xSize: undefined });
    // The deployed set changed: the old pointer names a pack that is gone; the new pointer names one that exists.
    const t = new Map(next.tree);
    let pointerReads = 0;
    const stalePointer = writePointer({ portal: 'a'.repeat(64), chargen: 'b'.repeat(64), packs: [{ heritage: 1, gender: 1, hash: 'c'.repeat(64), size: 10, stored: 10 }] }).bytes;
    const fn: FetchFn = async (url) => {
      const path = url.slice(1);
      if (path === pointerPath()) { pointerReads++; return new Response((pointerReads === 1 ? stalePointer : t.get(path)!).slice() as BlobPart); }
      const b = t.get(path);
      return b ? new Response(b.slice() as BlobPart) : new Response('', { status: 404 });
    };
    const fx = new ChargenSetFetcher({ fetch: fn, ...noSleep });
    const pack = await fx.pack(1, 1);
    expect(pointerReads).toBe(2);
    expect(fx.resident.has(old.A)).toBe(true);
    expect(pack.index.heritage).toBe(1);
  });

  it('a 404 on an object retries the same content-hash URL once (no pointer read)', async () => {
    const s = syntheticSet();
    const f = fakeFetch(s.tree);
    const xPath = objectPath(s.e(s.X).hash);
    f.setFail((path, n) => (path === xPath && n === 1 ? new Response('', { status: 404 }) : null));
    const fx = new ChargenSetFetcher({ fetch: f.fn, ...noSleep });
    await fx.ensure(1, 1, [s.A]);
    expect(fx.resident.has(s.X)).toBe(true);
    expect(f.calls.filter((c) => c.path === pointerPath()).length).toBe(1);
    expect(f.calls.filter((c) => c.path === xPath).length).toBe(2);
    // Still missing after the refresh: one retry only, then the 404 stands.
    const g = fakeFetch(new Map([...s.tree].filter(([k]) => k !== xPath)));
    const fy = new ChargenSetFetcher({ fetch: g.fn, ...noSleep });
    await expect(fy.ensure(1, 1, [s.A])).rejects.toThrow(/404/);
    expect(g.calls.filter((c) => c.path === xPath).length).toBe(2);
  });

  it('45 objects failing with 404 together: no pointer read for them, each retried once', async () => {
    const R = 0x01000001;
    const bigIds = Array.from({ length: 45 }, (_, i) => 0x06000100 + i);
    const payload = new Map<number, Uint8Array>([[R, bytes(64, 1)], ...bigIds.map((id, i) => [id, bytes(6000, i + 2)] as [number, Uint8Array])]);
    const e = (id: number) => ({ hash: hashBytes(payload.get(id)!), size: payload.get(id)!.byteLength });
    const files: ChargenPackIndex['files'] = { [R]: { ...e(R), deps: bigIds } };
    for (const id of bigIds) files[id] = { ...e(id), big: true };
    const raw = writePack({ v: 1, heritage: 1, gender: 1, files }, [{ id: R, data: payload.get(R)! }]);
    const stored = new Uint8Array(gzipSync(raw));
    const tree = new Map<string, Uint8Array>([
      [pointerPath(), writePointer({ portal: 'a'.repeat(64), chargen: 'b'.repeat(64), packs: [{ heritage: 1, gender: 1, hash: hashBytes(raw), size: raw.byteLength, stored: stored.byteLength }] }).bytes],
      [packPath(hashBytes(raw)), stored],
    ]);
    for (const id of bigIds) tree.set(objectPath(e(id).hash), new Uint8Array(gzipSync(payload.get(id)!)));
    const f = fakeFetch(tree);
    f.setFail((path, n) => (path.includes('/o/') && n === 1 ? new Response('', { status: 404 }) : null));
    const fx = new ChargenSetFetcher({ fetch: f.fn, ...noSleep });
    await fx.ensure(1, 1, [R]);
    expect(bigIds.every((id) => fx.resident.has(id))).toBe(true);
    expect(f.calls.filter((c) => c.path === pointerPath()).length).toBeLessThanOrEqual(2);
    expect(f.calls.filter((c) => c.path.includes('/o/')).length).toBe(90);
  });

  it('concurrent 404s on two packs share one pointer re-read', async () => {
    const a = syntheticSet();
    const b = syntheticSet({ indexHeritage: 2 });
    // One pointer naming both packs (each set's own entry), first served stale (hashes that 404).
    const own = (t: Map<string, Uint8Array>) => JSON.parse(new TextDecoder().decode(t.get(pointerPath())!)).packs[0];
    const real = [{ ...own(a.tree), heritage: 1 }, { ...own(b.tree), heritage: 2 }];
    const good = writePointer({ portal: 'a'.repeat(64), chargen: 'b'.repeat(64), packs: real }).bytes;
    const stale = writePointer({ portal: 'a'.repeat(64), chargen: 'b'.repeat(64), packs: real.map((x, i) => ({ ...x, hash: (i ? 'd' : 'c').repeat(64) })) }).bytes;
    const t = new Map([...a.tree, ...b.tree]);
    let pointerReads = 0;
    const fn: FetchFn = async (url) => {
      const path = url.slice(1);
      if (path === pointerPath()) { pointerReads++; return new Response((pointerReads === 1 ? stale : good).slice() as BlobPart); }
      const body = t.get(path);
      return body ? new Response(body.slice() as BlobPart) : new Response('', { status: 404 });
    };
    const fx = new ChargenSetFetcher({ fetch: fn, ...noSleep });
    const [p1, p2] = await Promise.all([fx.pack(1, 1), fx.pack(2, 1)]);
    expect([p1.index.heritage, p2.index.heritage]).toEqual([1, 2]);
    expect(pointerReads).toBe(2);
  });

  it('a request in flight at clear() brings nothing back and settles with an error', async () => {
    const s = syntheticSet();
    const gate: Array<() => void> = [];
    const base = fakeFetch(s.tree);
    const xPath = objectPath(s.e(s.X).hash);
    const fn: FetchFn = (url, init) => (url.endsWith(xPath) ? new Promise((r) => gate.push(() => r(base.fn(url, init)))) : base.fn(url, init));
    const fx = new ChargenSetFetcher({ fetch: fn, ...noSleep });
    const pending = fx.ensure(1, 1, [s.A]);
    while (!gate.length) await new Promise((r) => setTimeout(r, 0));
    fx.clear();
    gate[0]();
    await expect(pending).rejects.toThrow(/cleared while this request was in flight/);
    expect(fx.resident.has(s.X)).toBe(false);
    expect(fx.resident.size).toBe(0);
    // A pack in flight at clear() leaves nothing resident either.
    const packGate: Array<() => void> = [];
    const fn2: FetchFn = (url, init) => (url.includes('/p/') ? new Promise((r) => packGate.push(() => r(base.fn(url, init)))) : base.fn(url, init));
    const fy = new ChargenSetFetcher({ fetch: fn2, ...noSleep });
    const pp = fy.pack(1, 1);
    while (!packGate.length) await new Promise((r) => setTimeout(r, 0));
    fy.clear();
    packGate[0]();
    await expect(pp).rejects.toThrow(/cleared/);
    expect(fy.resident.size).toBe(0);
  });

  it('a pack body over maxStoredFor(stored) by Content-Length is refused unread', async () => {
    const s = syntheticSet();
    const t = new Map(s.tree);
    const stored = s.tree.get(packPath(s.packHash))!;
    const big = new Uint8Array(maxStoredFor(stored.byteLength) + 1);
    t.set(packPath(s.packHash), big);
    const fx = new ChargenSetFetcher({ fetch: fakeFetch(t, '/', true).fn, ...noSleep });
    await expect(fx.pack(1, 1)).rejects.toThrow(new RegExp(`Content-Length ${big.byteLength} is over the ${maxStoredFor(stored.byteLength)} bytes allowed`));
    expect(fx.stats.rejected).toBe(1);
  });

  it('clear() forgets everything: the next call starts from the pointer again', async () => {
    const s = syntheticSet();
    const f = fakeFetch(s.tree);
    const fx = new ChargenSetFetcher({ fetch: f.fn, ...noSleep });
    await fx.ensure(1, 1, [s.A]);
    fx.clear();
    expect(fx.resident.size).toBe(0);
    expect(fx.resident.source().has(s.A)).toBe(false);
    await fx.ensure(1, 1, [s.A]);
    expect(f.calls.map((c) => c.path).filter((p) => p === pointerPath()).length).toBe(2);
    expect(fx.resident.has(s.X)).toBe(true);
  });

  it('reports a read of an indexed, non-resident file as a known miss', async () => {
    const s = syntheticSet();
    const fx = new ChargenSetFetcher({ fetch: fakeFetch(s.tree).fn, ...noSleep });
    await fx.pack(1, 1);
    const src = fx.resident.source();
    expect(src.get(s.Y)).toBeNull();
    expect(src.get(0x06999999)).toBeNull();
    expect(src.has(s.Y)).toBe(true);
    expect(fx.resident.takeMisses()).toEqual([{ id: s.Y, known: true }, { id: 0x06999999, known: false }]);
  });

  it('serves the base URL it is given', async () => {
    const s = syntheticSet();
    const f = fakeFetch(s.tree, 'https://cdn.example/dw/');
    const fx = new ChargenSetFetcher({ baseUrl: 'https://cdn.example/dw', fetch: f.fn, ...noSleep });
    await fx.ensure(1, 1, [s.A]);
    expect(f.calls.length).toBe(3);
  });
});

/** Manual timers. */
function manualTimers() {
  let now = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  let next = 1;
  return {
    setTimer: (fn: () => void, ms: number) => { const id = next++; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimer: (h: unknown) => { timers.delete(h as number); },
    advance(ms: number) {
      now += ms;
      for (const [id, t] of [...timers].sort((a, b) => a[1].at - b[1].at)) if (t.at <= now) { timers.delete(id); t.fn(); }
    },
  };
}

describe('intent prefetch policy', () => {
  it('fires after the rest, not before; leaving cancels; another option re-arms', () => {
    const t = manualTimers();
    const fired: string[] = [];
    const r = new IntentRest(() => true, t);
    r.rest('a', () => fired.push('a'));
    t.advance(INTENT_REST_MS - 1);
    expect(fired).toEqual([]);
    t.advance(1);
    expect(fired).toEqual(['a']);
    r.rest('b', () => fired.push('b'));
    t.advance(100);
    r.leave();
    t.advance(500);
    r.rest('c', () => fired.push('c'));
    t.advance(100);
    r.rest('d', () => fired.push('d'));
    t.advance(100);
    expect(fired).toEqual(['a']);
    t.advance(50);
    expect(fired).toEqual(['a', 'd']);
  });

  it('is off on Save-Data and on slow connections', () => {
    expect(intentPrefetchAllowed({})).toBe(true);
    expect(intentPrefetchAllowed({ connection: { effectiveType: '4g' } })).toBe(true);
    expect(intentPrefetchAllowed({ connection: { saveData: true, effectiveType: '4g' } })).toBe(false);
    for (const t of ['slow-2g', '2g', '3g']) expect(intentPrefetchAllowed({ connection: { effectiveType: t } })).toBe(false);
    const tm = manualTimers();
    const fired: string[] = [];
    const r = new IntentRest(() => intentPrefetchAllowed({ connection: { saveData: true } }), tm);
    r.rest('a', () => fired.push('a'));
    tm.advance(1000);
    expect(fired).toEqual([]);
  });
});

/** A stub PreviewFigures: builds resolve as the test says. */
/** A stub look: the outcome the stub's prepare / build report for it. */
interface TestLook { name: string; dropped: number; nullGroup?: boolean }
const testLook = (name: string, dropped = 0, nullGroup = false) => ({ name, dropped, nullGroup }) as unknown as CharacterLook;

function stubFigures() {
  const lookGates: Array<() => void> = [];
  const ensure = vi.fn(async (_h: number, _g: number, roots: Iterable<number>) => ({ fetched: [...roots], unknownRoots: [] }));
  const gates: Array<() => void> = [];
  let failNext = false;
  const figures = {
    fetcher: { pack: vi.fn(async () => ({})), ensure },
    sex: () => ({ hairStyleList: [1] }),
    optionRoots: (_h: number, _g: number, a: { shirtStyle: number }) => [1000 + a.shirtStyle],
    appearanceRoots: () => [1, 2, 3],
    prepareAppearance: vi.fn(() => new Promise<number[]>((res, rej) => { const f = failNext; failNext = false; gates.push(() => (f ? rej(new Error('offline')) : res([]))); })),
    buildAppearance: vi.fn((_h: number, _g: number, a: { shirtStyle: number }) => ({ group: { name: `fig${a.shirtStyle}` }, misses: [], unknownReads: [] })),
    // Looks: `dropped` and `group` come from the look itself, so a test states the outcome it wants.
    prepareLook: vi.fn((look: TestLook) => new Promise<{ look: TestLook; dropped: number; fetched: number[] }>((res) => {
      lookGates.push(() => res({ look, dropped: look.dropped, fetched: [] }));
    })),
    buildLook: vi.fn((look: TestLook) => ({ group: look.nullGroup ? null : { name: look.name }, misses: [], unknownReads: [] })),
    releaseExcept: vi.fn((_live: Iterable<{ name: string }>) => 0),
  };
  return {
    figures: figures as unknown as PreviewFigures, ensure, gates, lookGates, releaseExcept: figures.releaseExcept,
    prepareAppearance: figures.prepareAppearance, buildAppearance: figures.buildAppearance, pack: figures.fetcher.pack,
    failNextPrepare: () => { failNext = true; },
  };
}

const app = (shirtStyle: number) => ({ shirtStyle }) as never;

describe('preview controller', () => {
  function setup(allowed = true) {
    const t = manualTimers();
    const env: ControllerEnv = { ...t, intentAllowed: () => allowed };
    const s = stubFigures();
    const shown: string[] = [];
    const c = new PreviewController(s.figures, (f) => shown.push(f.group.name), env);
    const statuses: PreviewStatus[] = [];
    c.onStatus((x) => statuses.push(x));
    return { t, s, c, shown, statuses };
  }
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it('keeps the last figure while a build is in flight; spinner only after 150 ms; latest wins', async () => {
    const { t, s, c, shown, statuses } = setup();
    const p1 = c.setAppearance(1, 1, app(1));
    s.gates.shift()!(); await p1;
    expect(shown).toEqual(['fig1']);
    expect(statuses).toEqual([{ state: 'ready' }]);

    const p2 = c.setAppearance(1, 1, app(2));
    const p3 = c.setAppearance(1, 1, app(3));
    t.advance(SPINNER_DELAY_MS - 1);
    expect(statuses.length).toBe(1);
    t.advance(1);
    expect(statuses[1]).toEqual({ state: 'loading' });
    // The newer request lands first, the older one late: only the newer is shown.
    s.gates[1](); await p3;
    s.gates[0](); await p2;
    expect(shown).toEqual(['fig1', 'fig3']);
    expect(c.shown?.group.name).toBe('fig3');
  });

  it('every swap releases what the shown figure does not draw (the sampler registry must not grow)', async () => {
    const { s, c } = setup();
    for (const n of [1, 2, 3]) { const p = c.setAppearance(1, 1, app(n)); s.gates.shift()!(); await p; }
    expect(s.releaseExcept.mock.calls.map((args) => [...args[0]].map((g) => g.name))).toEqual([['fig1'], ['fig2'], ['fig3']]);
    // A superseded request never releases (its figure is never shown).
    const a = c.setAppearance(1, 1, app(4)); const b = c.setAppearance(1, 1, app(5));
    s.gates[1](); await b; s.gates[0](); await a;
    expect([...s.releaseExcept.mock.calls.at(-1)![0]].map((g) => g.name)).toEqual(['fig5']);
    expect(s.releaseExcept).toHaveBeenCalledTimes(4);
  });

  it('a warm request never flashes the spinner', async () => {
    const { t, s, c, statuses } = setup();
    const p = c.setAppearance(1, 1, app(1));
    s.gates.shift()!(); await p;
    t.advance(1000);
    expect(statuses).toEqual([{ state: 'ready' }]);
  });

  it('on failure keeps the figure and reports unavailable', async () => {
    const { s, c, shown, statuses } = setup();
    const p1 = c.setAppearance(1, 1, app(1)); s.gates.shift()!(); await p1;
    s.failNextPrepare();
    const p2 = c.setAppearance(1, 1, app(2)); s.gates.shift()!(); await p2;
    expect(shown).toEqual(['fig1']);
    expect(statuses.at(-1)).toEqual({ state: 'unavailable', reason: 'offline' });
  });

  it('a null look (no snapshot yet) draws the heritage + sex default figure as the look', async () => {
    const { s, c, shown, statuses } = setup();
    const p = c.setLook(null, { heritage: 2, gender: 2 });
    await flush(); await flush();
    s.gates.shift()!(); await p;
    expect(shown).toEqual([expect.stringMatching(/^fig/)]);
    expect(c.shown?.kind).toBe('look');
    expect(c.shown?.heritage).toBe(2);
    expect(statuses.at(-1)).toEqual({ state: 'ready' });
  });

  it('after dispose() nothing is prepared, built, shown, emitted or fetched', async () => {
    const { t, s, c, shown, statuses } = setup();
    const p1 = c.setAppearance(1, 1, app(1)); s.gates.shift()!(); await p1;
    const builds = s.buildAppearance.mock.calls.length;
    // In flight at dispose: its prepare resolves later, and nothing follows from it.
    const inflight = c.setAppearance(1, 1, app(2));
    // An intent armed at dispose, and one whose pack fetch is in flight.
    c.prefetchIntent({ shirtStyle: 7 });
    c.dispose();
    s.gates.shift()!(); await inflight;
    t.advance(1000); await flush();
    // Calls after dispose do nothing at all.
    await c.setAppearance(1, 1, app(3));
    await c.setLook(testLook('L'), { heritage: 1, gender: 1 });
    await c.setLook(null, { heritage: 1, gender: 1 });
    c.prefetchIntent({ shirtStyle: 8 }); t.advance(1000); await flush();
    expect(s.prepareAppearance).toHaveBeenCalledTimes(2); // the two before dispose
    expect(s.buildAppearance.mock.calls.length).toBe(builds);
    expect(s.ensure).not.toHaveBeenCalled();
    expect(s.pack).not.toHaveBeenCalled();
    expect(shown).toEqual(['fig1']);
    expect(statuses).toEqual([{ state: 'ready' }]);
    expect(c.stats.intents).toBe(0);
  });

  it('an intent whose pack fetch is in flight at dispose() fetches nothing further', async () => {
    const { t, s, c } = setup();
    const p = c.setAppearance(1, 1, app(1)); s.gates.shift()!(); await p;
    let release!: () => void;
    s.pack.mockImplementationOnce(() => new Promise((r) => { release = () => r({}); }));
    c.prefetchIntent({ shirtStyle: 9 });
    t.advance(INTENT_REST_MS); await flush();
    expect(s.pack).toHaveBeenCalledTimes(1);
    c.dispose();
    release(); await flush(); await flush();
    expect(s.ensure).not.toHaveBeenCalled();
  });

  it('looks: dropped pieces -> partial, none -> ready, no group -> unavailable, a superseded look is never shown', async () => {
    const { s, c, shown, statuses } = setup();
    const owner = { heritage: 1, gender: 1 };
    let p = c.setLook(testLook('A', 0), owner); await flush(); s.lookGates.shift()!(); await p;
    expect(statuses.at(-1)).toEqual({ state: 'ready' });
    p = c.setLook(testLook('B', 3), owner); await flush(); s.lookGates.shift()!(); await p;
    expect(statuses.at(-1)).toEqual({ state: 'partial', dropped: 3 });
    p = c.setLook(testLook('C', 0, true), owner); await flush(); s.lookGates.shift()!(); await p;
    expect(statuses.at(-1)).toEqual({ state: 'unavailable', reason: 'the look has no buildable setup' });
    const older = c.setLook(testLook('D'), owner);
    const newer = c.setLook(testLook('E'), owner);
    await flush();
    s.lookGates[1](); await newer;
    s.lookGates[0](); await older;
    expect(shown).toEqual(['A', 'B', 'E']);
    expect(c.shown?.kind).toBe('look');
  });

  it('intent prefetch fetches only the rested option, after 150 ms, and never on Save-Data', async () => {
    for (const allowed of [true, false]) {
      const { t, s, c } = setup(allowed);
      const p = c.setAppearance(1, 1, app(1)); s.gates.shift()!(); await p;
      s.ensure.mockClear();
      c.prefetchIntent({ shirtStyle: 4 });
      t.advance(149); await flush();
      expect(s.ensure).not.toHaveBeenCalled();
      t.advance(1); await flush(); await flush();
      if (allowed) {
        expect(s.ensure).toHaveBeenCalledTimes(1);
        expect([...s.ensure.mock.calls[0][2]]).toEqual([1004]);
      } else {
        expect(s.ensure).not.toHaveBeenCalled();
      }
      // Passing over an option without resting: nothing.
      s.ensure.mockClear();
      c.prefetchIntent({ shirtStyle: 5 }); t.advance(50); c.prefetchIntent(null); t.advance(500); await flush();
      expect(s.ensure).not.toHaveBeenCalled();
    }
  });
});

/**
 * The golden sample of ACE's character summaries contract v1, byte for byte
 * (ACE Docs/WebClient/character-summaries-v1.md, "Golden sample"; the server's
 * CharacterSummaryBuilderTests.GoldenJson).
 */
const GOLDEN_SUMMARIES = `{"v":1,"enabled":true,"characters":[{"guid":1342177281,"name":"Aerin Vale","level":126,"heritage":1,"gender":1,"template":"Swordsman","town":"Holtburg","indoors":false,"last_played_unix":1794996400,"offline_bonus":{"enabled":true,"multiplier":1,"seconds":4600},"look":{"setup":33554433,"motion":150994945,"palette":67108990,"sub_palettes":[{"id":67113524,"offset":0,"length":24},{"id":67131000,"offset":24,"length":8}],"texture_changes":[{"part":0,"old":83886371,"new":83887190}],"anim_parts":[{"part":16,"model":16779964}]}},{"guid":1342177282,"name":"Tal'mor","level":12,"heritage":2,"gender":2,"template":null,"town":null,"indoors":true,"last_played_unix":null,"offline_bonus":{"enabled":true,"multiplier":1,"seconds":0},"look":null}]}`;

describe('look snapshot (contract v1)', () => {
  const summaries = JSON.parse(GOLDEN_SUMMARIES) as { characters: Array<{ heritage: number; gender: number; look: CharacterLook | null }> };
  const [aerin, talmor] = summaries.characters;
  const look = aerin.look!;

  it('takes the golden look as received: x8 on sub-palette wire bytes, every piece a root', () => {
    expect(lookAppearanceData(look)).toEqual({
      basePalette: 67108990,
      subPalettes: [{ paletteId: 67113524, offset: 0, length: 192 }, { paletteId: 67131000, offset: 192, length: 64 }],
      textureChanges: [{ partIndex: 0, oldTexture: 83886371, newTexture: 83887190 }],
      animPartChanges: [{ partIndex: 16, partId: 16779964 }],
    });
    expect(lookRoots(look, (id) => (id === 33554433 ? [0x01000001, 0x01000002] : null)).sort())
      .toEqual([33554433, 0x01000001, 0x01000002, 67108990, 67113524, 67131000, 83887190, 16779964].sort());
    expect(talmor.look).toBeNull();
  });

  it('drops the pieces the set lacks and counts them', () => {
    expect(filterLook(look, () => true)).toEqual({ look, dropped: 0 });
    const r = filterLook(look, (id) => id !== 67131000 && id !== 16779964);
    expect(r.dropped).toBe(2);
    expect(r.look.anim_parts).toEqual([]);
    expect(r.look.sub_palettes).toEqual([{ id: 67113524, offset: 0, length: 24 }]);
    expect(r.look.texture_changes).toEqual(look.texture_changes);
    // A setup the set does not carry gives way to the heritage + sex's base setup, counted as one dropped.
    expect(filterLook(look, (id) => id !== 33554433, 0x02000004)).toMatchObject({ dropped: 1, look: { setup: 0x02000004, anim_parts: look.anim_parts } });
    expect(filterLook(look, (id) => id !== 33554433)).toMatchObject({ dropped: 0, look: { setup: 33554433 } }); // no base given: kept
    expect(filterLook(look, () => true, 0x02000004).look.setup).toBe(33554433); // carried: never replaced
    // No base palette: its sub-palettes go with it.
    expect(filterLook(look, (id) => id !== 67108990)).toMatchObject({ dropped: 3, look: { palette: 0, sub_palettes: [] } });
  });
});
