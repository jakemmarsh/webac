/**
 * BUG.boot-pointer-stall-hedge — a boot request (the set pointer, an era's
 * HEAD probe) with no answer after BOOT_REQUEST_HEDGE_MS gets one more request
 * beside it; the first answer wins and the other is aborted.
 *
 * Evidence (production telemetry, 2026-12-08 00:12Z): an end-of-retail boot
 * sat at patch_download with `streamOpen=[{"scope":"all","step":"pointer",
 * "ms":18989,"pointerTries":3}]`: the pointer (normally 100-500 ms) stalled on
 * attempt 1 and 2, each waiting the full 8 s, and the player reloaded 3 s into
 * attempt 3; the reloaded page got it at once.
 *
 * Era-independent: the pointer fetch and the HEAD probes are shared by every
 * era (end of retail, Dark Majesty and AC1999 world sets all open through
 * DatStore.open / fetchPointerRetried; the classic and 1999 eras probe their
 * hosted files with headLooksLikeDat), so nothing here takes an era.
 *
 * Drives the real withAttemptTimeout / fetchPointerRetried / DatStore.open /
 * headLooksLikeDat with fake fetchers and fake timers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BOOT_REQUEST_ATTEMPT_TIMEOUT_MS, BOOT_REQUEST_HEDGE_MS, withAttemptTimeout } from '../packages/renderer/src/dat/attemptTimeout.js';
import { DatStore, POINTER_ATTEMPT_TIMEOUT_MS, POINTER_HEDGE_MS, fetchPointerRetried } from '../packages/renderer/src/dat/streaming/DatStore.js';
import { MemoryObjectCache } from '../packages/renderer/src/dat/streaming/ObjectCache.js';
import { headLooksLikeDat, type ProbeFetch } from '../packages/renderer/src/era/EraBoot.js';
import { FakeBucket, buildManifest, buildPack } from './_harness/datSet.js';

const URL_ = 'https://dats.test/v1/sets/test-set.json';
const POINTER = { format: 1 };

/** A controllable fake fetch: each call records its signal; `answer(i)` / `fail(i)` settle call i. */
function controlled<T>() {
  const calls: Array<{ signal?: AbortSignal; resolve: (v: T) => void; reject: (e: unknown) => void }> = [];
  const fn = (_url: string, o?: { signal?: AbortSignal }): Promise<T> => new Promise<T>((resolve, reject) => {
    calls.push({ signal: o?.signal, resolve, reject });
    // A real fetch rejects when its signal aborts.
    o?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  });
  return { fn, calls };
}

let unhandled: unknown[] = [];
const onUnhandled = (e: unknown) => { unhandled.push(e); };
beforeEach(() => {
  unhandled = [];
  process.on('unhandledRejection', onUnhandled);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(() => {
  vi.useRealTimers();
  process.off('unhandledRejection', onUnhandled);
});

describe('the hedge delay comes from the data', () => {
  it('is above a healthy cold-edge pointer (≤ ~2 s) and inside the 8 s attempt', () => {
    expect(BOOT_REQUEST_HEDGE_MS).toBeGreaterThan(2000);
    expect(BOOT_REQUEST_HEDGE_MS).toBeLessThan(BOOT_REQUEST_ATTEMPT_TIMEOUT_MS);
    expect(POINTER_HEDGE_MS).toBe(BOOT_REQUEST_HEDGE_MS);
    // The attempt limit is unchanged: a slow-but-alive pointer is never aborted early.
    expect(POINTER_ATTEMPT_TIMEOUT_MS).toBeGreaterThanOrEqual(5000);
  });
});

describe('fetchPointerRetried: a stalled pointer request is hedged', () => {
  it('the prod shape: request 1 stalls, the hedge at 3 s answers; tries counts both; request 1 aborted', async () => {
    const c = controlled<unknown>();
    const seen: number[] = [];
    const p = fetchPointerRetried(URL_, c.fn, 3, POINTER_ATTEMPT_TIMEOUT_MS, (n) => seen.push(n));
    await vi.advanceTimersByTimeAsync(POINTER_HEDGE_MS - 1);
    expect(c.calls.length).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(c.calls.length).toBe(2);
    c.calls[1].resolve(POINTER);
    const got = await p;
    expect(got).toEqual({ raw: POINTER, tries: 2, bytes: JSON.stringify(POINTER).length });
    expect(seen).toEqual([1, 2]);
    expect(c.calls[0].signal!.aborted).toBe(true);
    expect(c.calls[1].signal!.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0); // (d) nothing left pending
    await vi.advanceTimersByTimeAsync(20_000);
    expect(c.calls.length).toBe(2);
    expect(unhandled).toEqual([]); // the loser's abort rejection is handled
  });

  it('(a) a slow but progressing first request is never aborted by the hedge: it answers at 6 s and wins', async () => {
    const c = controlled<unknown>();
    const p = fetchPointerRetried(URL_, c.fn, 3, POINTER_ATTEMPT_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(POINTER_HEDGE_MS + 100);
    expect(c.calls.length).toBe(2);
    expect(c.calls[0].signal!.aborted).toBe(false); // still alive beside the hedge
    await vi.advanceTimersByTimeAsync(6000 - POINTER_HEDGE_MS - 100);
    c.calls[0].resolve(POINTER);
    const got = await p;
    expect(got.raw).toEqual(POINTER);
    expect(got.tries).toBe(2);
    expect(c.calls[1].signal!.aborted).toBe(true); // the hedge lost and was stopped
    expect(vi.getTimerCount()).toBe(0);
    expect(unhandled).toEqual([]);
  });

  it('(b) at most one extra request per attempt; the 8 s limit still ends the attempt and the retry loop goes on', async () => {
    const c = controlled<unknown>();
    const seen: number[] = [];
    const p = fetchPointerRetried(URL_, c.fn, 1, POINTER_ATTEMPT_TIMEOUT_MS, (n) => seen.push(n));
    await vi.advanceTimersByTimeAsync(POINTER_ATTEMPT_TIMEOUT_MS - 1);
    expect(c.calls.length).toBe(2); // the first + one hedge, never more
    await vi.advanceTimersByTimeAsync(1);
    expect(c.calls[0].signal!.aborted).toBe(true);
    expect(c.calls[1].signal!.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(250); // backoff, then attempt 2
    expect(c.calls.length).toBe(3);
    await vi.advanceTimersByTimeAsync(POINTER_HEDGE_MS);
    expect(c.calls.length).toBe(4);
    c.calls[3].resolve(POINTER);
    const got = await p;
    expect(got.tries).toBe(4);
    expect(seen).toEqual([1, 2, 3, 4]);
    expect(c.calls[2].signal!.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(unhandled).toEqual([]);
  });

  it('(c) a first answer before the hedge delay changes nothing: one request, no hedge timer left', async () => {
    const c = controlled<unknown>();
    const p = fetchPointerRetried(URL_, c.fn, 3, POINTER_ATTEMPT_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(400);
    c.calls[0].resolve(POINTER);
    const got = await p;
    expect(got).toEqual({ raw: POINTER, tries: 1, bytes: JSON.stringify(POINTER).length });
    expect(c.calls[0].signal!.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(c.calls.length).toBe(1);
  });

  it('(c) a first request that fails before the hedge delay fails the attempt at once, as before (backoff, retry)', async () => {
    const c = controlled<unknown>();
    const p = fetchPointerRetried(URL_, c.fn, 3, POINTER_ATTEMPT_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(100);
    c.calls[0].reject(new TypeError('Failed to fetch'));
    await vi.advanceTimersByTimeAsync(250);
    expect(c.calls.length).toBe(2); // attempt 2 at 350 ms, not a hedge at 3 s
    c.calls[1].resolve(POINTER);
    expect((await p).tries).toBe(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a request that fails after the hedge started waits for the other one', async () => {
    const c = controlled<unknown>();
    const p = fetchPointerRetried(URL_, c.fn, 0, POINTER_ATTEMPT_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(POINTER_HEDGE_MS);
    c.calls[0].reject(new TypeError('Failed to fetch'));
    await vi.advanceTimersByTimeAsync(500);
    c.calls[1].resolve(POINTER);
    expect((await p).raw).toEqual(POINTER);
  });

  it('both requests failing rejects the attempt with the last error (no hang until 8 s)', async () => {
    const c = controlled<unknown>();
    const p = fetchPointerRetried(URL_, c.fn, 0, POINTER_ATTEMPT_TIMEOUT_MS);
    const out = p.catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(POINTER_HEDGE_MS);
    c.calls[0].reject(new Error('HTTP 503 #1'));
    c.calls[1].reject(new Error('HTTP 503 #2'));
    await vi.advanceTimersByTimeAsync(0);
    expect(((await out) as Error).message).toBe('HTTP 503 #2');
    expect(vi.getTimerCount()).toBe(0);
    expect(unhandled).toEqual([]);
  });

  it('both answering counts the bytes once (the winner only)', async () => {
    const c = controlled<unknown>();
    const p = fetchPointerRetried(URL_, c.fn, 3, POINTER_ATTEMPT_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(POINTER_HEDGE_MS);
    c.calls[1].resolve({ format: 1, winner: 'hedge' });
    c.calls[0].resolve({ format: 1, winner: 'first, late' });
    const got = await p;
    expect(got.raw).toEqual({ format: 1, winner: 'hedge' });
    expect(got.bytes).toBe(JSON.stringify({ format: 1, winner: 'hedge' }).length);
  });
});

describe('withAttemptTimeout without a hedge is unchanged (only the pointer and HEAD probes opt in)', () => {
  it('a stalled request waits the whole limit and is aborted; nothing else starts', async () => {
    const c = controlled<number>();
    const out = withAttemptTimeout((signal) => c.fn('x', signal ? { signal } : {}), 8000, 'GET x').catch((e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(8000);
    expect(await out).toBe('GET x: no answer in 8000 ms');
    expect(c.calls.length).toBe(1);
    expect(c.calls[0].signal!.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a hedge delay at or past the limit never hedges', async () => {
    const c = controlled<number>();
    const out = withAttemptTimeout((signal) => c.fn('x', signal ? { signal } : {}), 25, 'GET x', { hedgeAfterMs: 25 }).catch(() => 'timeout');
    await vi.advanceTimersByTimeAsync(25);
    expect(await out).toBe('timeout');
    expect(c.calls.length).toBe(1);
  });

  it('a throwing onHedge hook still starts the hedge', async () => {
    const c = controlled<number>();
    const p = withAttemptTimeout((signal) => c.fn('x', signal ? { signal } : {}), 8000, 'GET x', { hedgeAfterMs: 100, onHedge: () => { throw new Error('hook'); } });
    await vi.advanceTimersByTimeAsync(100);
    expect(c.calls.length).toBe(2);
    c.calls[1].resolve(7);
    expect(await p).toBe(7);
  });
});

describe('DatStore.open reports every pointer request in pointerTries / onOpenStep', () => {
  it('a hedged pointer opens the store and says 2 requests', async () => {
    const enc = (s: string) => new TextEncoder().encode(s);
    const bucket = new FakeBucket();
    const pack = bucket.put(buildPack([{ id: 0x06000100, data: enc('boot-texture') }]));
    const manifest = bucket.put(buildManifest({ leaves: { portal: [], highres: [] }, packs: [{ role: 1, ...pack, files: 1 }], bundles: [] }));
    const pointer = {
      format: 1, set: 'test-set', iterations: { portal: 2072, cell: 982, highres: 497, local: 994 },
      manifest: { key: `v1/o/${manifest.hash}`, hash: manifest.hash, size: manifest.size, gzSize: manifest.gzSize },
      packs: { boot: { key: `v1/o/${pack.hash}`, size: pack.size, gzSize: pack.gzSize, files: 1 } },
    };
    const c = controlled<unknown>();
    const steps: Array<[string, number]> = [];
    const opened = DatStore.open({
      pointerUrl: URL_, fetchPointer: c.fn, fetchObject: bucket.fetch, cache: new MemoryObjectCache(), packs: ['boot'],
      onOpenStep: (st, n) => steps.push([st, n]), onError: () => {},
    });
    await vi.advanceTimersByTimeAsync(POINTER_HEDGE_MS);
    expect(c.calls.length).toBe(2);
    c.calls[1].resolve(JSON.parse(JSON.stringify(pointer)));
    vi.useRealTimers(); // the object loads (gzip, hashing) run on real time
    const store = await opened;
    expect(store.openTimings.pointerTries).toBe(2);
    expect(steps.slice(0, 3)).toEqual([['pointer', 1], ['pointer', 2], ['manifest', 2]]);
    expect(c.calls[0].signal!.aborted).toBe(true);
  });
});

describe('headLooksLikeDat (an era probe) is hedged the same way', () => {
  const datHead = () => ({ ok: true, headers: new Headers({ 'content-type': 'application/octet-stream', 'content-length': '900000000' }) });

  it('a stalled HEAD gets a second one at 3 s that answers: the probe succeeds instead of failing at 8 s', async () => {
    const signals: AbortSignal[] = [];
    let n = 0;
    const fetchFn: ProbeFetch = (_u, init) => {
      n++;
      if (init.signal) signals.push(init.signal);
      if (n === 1) return new Promise(() => { /* stalled */ });
      return Promise.resolve(datHead() as unknown as Pick<Response, 'ok' | 'headers'>);
    };
    const out = headLooksLikeDat('/sets/ac1999-retail/portal.dat', { fetchFn });
    await vi.advanceTimersByTimeAsync(BOOT_REQUEST_HEDGE_MS);
    expect(await out).toBe(true);
    expect(n).toBe(2);
    expect(signals[0].aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a HEAD that answers at once sends one request', async () => {
    let n = 0;
    const out = headLooksLikeDat('/x', { fetchFn: async () => { n++; return datHead() as unknown as Pick<Response, 'ok' | 'headers'>; } });
    expect(await out).toBe(true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(n).toBe(1);
  });
});
