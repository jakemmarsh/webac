/**
 * DreamWeave fork, step F3: boot from the player's local game files.
 *
 * - planEraDats picks `{ kind: 'local' }` in the DreamWeave edition and never a URL (upstream unchanged).
 * - The boot gate sweeps first, then decides from state.json readiness (never file presence), and routes
 *   every not-ready state to the first-run screen.
 * - readLocalDat refuses a file that exists but state.json does not vouch for.
 * - The first-run screen makes no request and starts no worker before consent.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { EOR_ERA_ID, ERA_PROFILES, eraProfile } from '../packages/renderer/src/era/EraProfiles.js';
import { loadDatFromSource, planEraDats, rangedSplashUrl } from '../packages/renderer/src/era/EraBoot.js';
import { LOCAL_GAME_FILES_DAMAGED_TEXT, patchFailureText } from '../packages/renderer/src/ui/PatchScreen.js';
import { dreamweaveBootGate } from '../packages/renderer/src/dreamweave/files/bootEntry.js';
import { BUSY_MESSAGE } from '../packages/renderer/src/dreamweave/files/workerCore.js';
import { resolveRuntimeConfig } from '../packages/renderer/src/config/RuntimeConfig.js';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { runBootGate } from '../packages/renderer/src/dreamweave/files/bootGate.js';
import { LocalGameFileError, damagedLocalFiles, readLocalDat, type LocalDatDir, type SharedLockManager } from '../packages/renderer/src/dreamweave/files/localSource.js';
import { FIRST_RUN_COPY, progressLine, showFirstRunScreen } from '../packages/renderer/src/dreamweave/files/firstRun.js';
import { GameFilesClient, type WorkerLike } from '../packages/renderer/src/dreamweave/files/GameFilesClient.js';
import { bootReadiness, emptyState, serializeDatState, type DatFileStateV1, type DatStateV1 } from '../packages/renderer/src/dreamweave/files/state.js';
import { DAT_FILE_NAMES, DAT_PINS, DATS_LOCK_NAME, OPFS_DATS_DIR, STATE_FILE_NAME, type DatRole } from '../packages/renderer/src/dreamweave/files/pins.js';
import type { FromWorker, ToWorker } from '../packages/renderer/src/dreamweave/files/protocol.js';
import type { AcquisitionProgress } from '../packages/renderer/src/dreamweave/files/types.js';

const cfg = () => resolveRuntimeConfig(null, '');
const noProbe = { headOk: async () => { throw new Error('a DreamWeave plan must not probe a URL'); } };

afterEach(() => resetEdition());
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('planEraDats in the DreamWeave edition', () => {
  const eor = eraProfile(EOR_ERA_ID)!;

  it('plans every end-of-retail role as a local source and never a URL', async () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    const plan = await planEraDats(eor, cfg(), noProbe); // edition comes from setEdition, not an argument
    expect('sources' in plan && plan.sources).toEqual({
      portal: { kind: 'local', role: 'portal' },
      cell: { kind: 'local', role: 'cell' },
      local: { kind: 'local', role: 'local' },
      highres: { kind: 'local', role: 'highres' },
    });
    expect(JSON.stringify(plan)).not.toMatch(/"url"|https?:|"kind":"url"/);
  });

  it('a non-end-of-retail era has no local files: its own roles are missing, with no probe', async () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    const plan = await planEraDats(ERA_PROFILES['classic-dereth'], cfg(), noProbe);
    expect(plan).toMatchObject({ missing: expect.arrayContaining(['portal']) });
    expect('sources' in plan).toBe(false);
  });

  it('the upstream edition is unchanged: URL sources', async () => {
    setEdition({ edition: 'webac', features: { automation: true } });
    const plan = await planEraDats(eor, cfg(), noProbe);
    expect('sources' in plan && plan.sources.portal).toEqual({ kind: 'url', url: '/client_portal.dat' });
    expect('sources' in plan && plan.sources.highres).toEqual({ kind: 'url', url: '/client_highres.dat' });
  });
});

// ── state fixtures ──
const file = (role: DatRole, over: Partial<DatFileStateV1> = {}): DatFileStateV1 => {
  const pin = DAT_PINS[role];
  return {
    name: DAT_FILE_NAMES[role], size: pin?.size ?? 1000, sha256: pin?.sha256 ?? 'a'.repeat(64), pinned: !!pin,
    source: 'local', complete: true, resume: null, error: null, ...over,
  };
};
const stateOf = (files: Partial<Record<DatRole, DatFileStateV1>>): DatStateV1 => ({ ...emptyState(), files });
const READY = (): DatStateV1 => stateOf({ portal: file('portal'), cell: file('cell'), local: file('local') });

describe('the boot gate', () => {
  const notReady: Array<[string, DatStateV1 | null]> = [
    ['no state.json', null],
    ['an empty state', stateOf({})],
    ['a download still incomplete', stateOf({ portal: file('portal', { complete: false, sha256: null }), cell: file('cell'), local: file('local') })],
    ['a failed hash (complete false, error recorded)', stateOf({ portal: file('portal', { complete: false, sha256: null, error: 'hash mismatch' }), cell: file('cell'), local: file('local') })],
    ['a missing required file (local absent)', stateOf({ portal: file('portal'), cell: file('cell') })],
    ['only the optional highres present', stateOf({ highres: file('highres') })],
  ];

  for (const [name, state] of notReady) {
    it(`routes ${name} to the first-run screen, then re-checks readiness`, async () => {
      let current: DatStateV1 | null = state;
      let shown = 0;
      const r = await runBootGate({
        sweep: async () => ({ ok: true }), verifyFiles: async () => [],
        readState: async () => current,
        showFirstRun: async () => { shown++; current = READY(); },
      });
      expect(shown).toBe(1);
      expect(r.firstRun).toBe(true);
    });
  }

  it('goes straight on to the launcher when ready, without the first-run screen', async () => {
    let shown = 0;
    const r = await runBootGate({ sweep: async () => ({ ok: true }), verifyFiles: async () => [], readState: async () => READY(), showFirstRun: async () => { shown++; } });
    expect(shown).toBe(0);
    expect(r.firstRun).toBe(false);
  });

  it('sweeps before it reads readiness', async () => {
    const order: string[] = [];
    await runBootGate({
      sweep: async () => { order.push('sweep'); return { ok: true }; }, verifyFiles: async () => [],
      readState: async () => { order.push('read'); return READY(); },
      showFirstRun: async () => { order.push('first-run'); },
    });
    expect(order).toEqual(['sweep', 'read']);
  });

  it('a throwing sweep does not block boot; readiness still decides', async () => {
    const r = await runBootGate({ sweep: async () => { throw new Error('boom'); }, verifyFiles: async () => [], readState: async () => READY(), showFirstRun: async () => { throw new Error('unreachable'); } });
    expect(r.firstRun).toBe(false);
  });

  it('a first-run screen that reports done without the state agreeing is shown again', async () => {
    let shown = 0;
    let current: DatStateV1 | null = null;
    await runBootGate({
      sweep: async () => ({ ok: true }), verifyFiles: async () => [], readState: async () => current,
      showFirstRun: async () => { shown++; if (shown === 2) current = READY(); },
    });
    expect(shown).toBe(2);
  });
});


describe('the boot gate: disk check and failures', () => {
  const gate = (over: Partial<Parameters<typeof runBootGate>[0]>, onShow: () => void) => runBootGate({
    sweep: async () => ({ ok: true }), readState: async () => READY(), verifyFiles: async () => [],
    showFirstRun: async () => { onShow(); },
    ...over,
  });

  it('a state that says ready but whose files are damaged on disk goes to first-run, then re-verifies', async () => {
    let shown = 0;
    let damaged: DatRole[] = ['portal'];
    const r = await gate({ verifyFiles: async () => damaged, showFirstRun: async () => { shown++; damaged = []; } }, () => undefined);
    expect(shown).toBe(1);
    expect(r.firstRun).toBe(true);
  });

  it('a readState that throws is "not ready", never a boot crash', async () => {
    let shown = 0;
    let fail = true;
    const r = await gate({ readState: async () => { if (fail) throw new Error('worker died'); return READY(); }, showFirstRun: async () => { shown++; fail = false; } }, () => undefined);
    expect(shown).toBe(1);
    expect(r.firstRun).toBe(true);
  });

  it('a verifyFiles that throws is "not ready"', async () => {
    let shown = 0;
    let fail = true;
    await gate({ verifyFiles: async () => { if (fail) throw new Error('opfs gone'); return []; }, showFirstRun: async () => { shown++; fail = false; } }, () => undefined);
    expect(shown).toBe(1);
  });

  it('complete state + a missing or wrong-sized file on a (fake) OPFS goes to first-run', async () => {
    const cases: Array<[string, Record<string, { size: number }>]> = [
      ['missing portal', { [DAT_FILE_NAMES.cell]: { size: DAT_PINS.cell!.size }, [DAT_FILE_NAMES.local]: { size: DAT_PINS.local!.size } }],
      ['wrong-sized local', { [DAT_FILE_NAMES.portal]: { size: DAT_PINS.portal!.size }, [DAT_FILE_NAMES.cell]: { size: DAT_PINS.cell!.size }, [DAT_FILE_NAMES.local]: { size: DAT_PINS.local!.size - 1 } }],
    ];
    for (const [name, files] of cases) {
      let shown = 0;
      const root = fakeOpfs(READY(), files);
      await runBootGate({
        sweep: async () => ({ ok: true }), readState: async () => READY(),
        verifyFiles: (st) => damagedLocalFiles(st, root),
        showFirstRun: async () => { shown++; throw new Error('stop'); },
      }).catch(() => undefined);
      expect(shown, name).toBe(1);
    }
  });

  it('complete state + files of the recorded sizes on a (fake) OPFS goes straight on; a damaged OPTIONAL highres is not checked', async () => {
    const full = { [DAT_FILE_NAMES.portal]: { size: DAT_PINS.portal!.size }, [DAT_FILE_NAMES.cell]: { size: DAT_PINS.cell!.size }, [DAT_FILE_NAMES.local]: { size: DAT_PINS.local!.size } };
    expect(await damagedLocalFiles(READY(), fakeOpfs(READY(), full))).toEqual([]);
    const withHighres = { ...READY(), files: { ...READY().files, highres: file('highres', { size: 500 }) } };
    expect(await damagedLocalFiles(withHighres, fakeOpfs(withHighres, full))).toEqual([]);
  });

  it('a damaged highres with the three required files intact: the boot continues, no first-run', async () => {
    const full = { [DAT_FILE_NAMES.portal]: { size: DAT_PINS.portal!.size }, [DAT_FILE_NAMES.cell]: { size: DAT_PINS.cell!.size }, [DAT_FILE_NAMES.local]: { size: DAT_PINS.local!.size } };
    const withHighres = { ...READY(), files: { ...READY().files, highres: file('highres', { size: 500 }) } };
    // highres complete in state.json, on disk a wrong size.
    const root = fakeOpfs(withHighres, { ...full, [DAT_FILE_NAMES.highres]: { size: 499 } });
    let shown = 0;
    const r = await runBootGate({
      sweep: async () => ({ ok: true }), readState: async () => withHighres,
      verifyFiles: (st) => damagedLocalFiles(st, root),
      showFirstRun: async () => { shown++; },
    });
    expect(shown).toBe(0);
    expect(r.firstRun).toBe(false);
  });
});

// ── a fake OPFS holding the layout F2 writes ──
function fakeOpfs(stateFile: DatStateV1 | null, files: Record<string, { size: number; bytes?: Uint8Array }>, hold?: Promise<void>): LocalDatDir {
  const mkFile = (name: string) => {
    if (name === STATE_FILE_NAME && stateFile) {
      const text = serializeDatState(stateFile);
      return { size: text.length, text: async () => text, arrayBuffer: async () => new TextEncoder().encode(text).buffer as ArrayBuffer };
    }
    const f = files[name];
    if (!f) return null;
    return { size: f.size, text: async () => '', arrayBuffer: async () => { await hold; return (f.bytes ?? new Uint8Array(f.size)).buffer as ArrayBuffer; } };
  };
  const dir = (path: string[]): LocalDatDir => ({
    async getDirectoryHandle(name) {
      const next = [...path, name];
      if (!OPFS_DATS_DIR.join('/').startsWith(next.join('/'))) throw new Error(`NotFoundError: ${next.join('/')}`);
      return dir(next);
    },
    async getFileHandle(name) {
      if (path.join('/') !== OPFS_DATS_DIR.join('/')) throw new Error('NotFoundError');
      const f = mkFile(name);
      if (!f) throw new Error(`NotFoundError: ${name}`);
      return { getFile: async () => f };
    },
  });
  return dir([]);
}

describe('readLocalDat: readiness, not existence', () => {
  it('reads a file state.json vouches for', async () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const state = stateOf({ local: file('local', { size: 4 }) });
    // size 4 would not match the pin, so this record is unpinned local (parse would reject pinned:true).
    state.files.local!.pinned = false;
    const root = fakeOpfs(state, { [DAT_FILE_NAMES.local]: { size: 4, bytes } });
    expect(new Uint8Array(await readLocalDat('local', root))).toEqual(bytes);
  });

  it('refuses a file that EXISTS but whose state says incomplete (still writing / failed hash)', async () => {
    const state = stateOf({ local: file('local', { complete: false, sha256: null, error: 'hash mismatch' }) });
    const root = fakeOpfs(state, { [DAT_FILE_NAMES.local]: { size: DAT_PINS.local!.size } });
    await expect(readLocalDat('local', root)).rejects.toThrow(/not a complete game file/);
  });

  it('refuses a file on disk when there is no state.json at all', async () => {
    const root = fakeOpfs(null, { [DAT_FILE_NAMES.local]: { size: DAT_PINS.local!.size } });
    await expect(readLocalDat('local', root)).rejects.toThrow(/not a complete game file/);
  });

  it('refuses a complete record whose file on disk is a different size', async () => {
    const root = fakeOpfs(READY(), { [DAT_FILE_NAMES.local]: { size: DAT_PINS.local!.size - 1 } });
    await expect(readLocalDat('local', root)).rejects.toThrow(/game-file record says/);
  });
});


describe('readLocalDat: typed error and the shared lock', () => {
  it('every refusal is a LocalGameFileError, and patchFailureText words it for the player', async () => {
    const root = fakeOpfs(null, {});
    const err = await readLocalDat('portal', root, null).catch((e) => e);
    expect(err).toBeInstanceOf(LocalGameFileError);
    expect(patchFailureText(err)).toBe('Your game files are missing or damaged. Reload to set them up again.');
    expect(LOCAL_GAME_FILES_DAMAGED_TEXT).toBe('Your game files are missing or damaged. Reload to set them up again.');
    // A file that vanished behind a complete record is the same error, not a raw NotFoundError.
    const vanished = await readLocalDat('portal', fakeOpfs(READY(), {}), null).catch((e) => e);
    expect(vanished).toBeInstanceOf(LocalGameFileError);
    // Unrelated errors keep their generic text.
    expect(patchFailureText(new Error('boom'))).not.toBe(LOCAL_GAME_FILES_DAMAGED_TEXT);
  });

  it('reads under the SHARED lock "dreamweave-dats-v1", and an exclusive ifAvailable request is refused while it runs', async () => {
    let shared = 0;
    const calls: Array<{ name: string; mode: string }> = [];
    const locks: SharedLockManager & { tryExclusive(): boolean } = {
      async request(name, opts, cb) { calls.push({ name, mode: opts.mode }); shared++; try { return await cb(null); } finally { shared--; } },
      tryExclusive: () => shared === 0,
    };
    let release!: () => void;
    const gateOpen = new Promise<void>((r) => { release = r; });
    const root = fakeOpfs(READY(), { [DAT_FILE_NAMES.local]: { size: DAT_PINS.local!.size } }, gateOpen);
    const p = readLocalDat('local', root, locks);
    await tick();
    expect(locks.tryExclusive(), 'F2 exclusive work is refused mid-read').toBe(false);
    release();
    await p;
    expect(locks.tryExclusive()).toBe(true);
    expect(calls).toEqual([{ name: DATS_LOCK_NAME, mode: 'shared' }]);
  });

  it('N2: an exclusive holder that outlasts the wait aborts the request with the busy LocalGameFileError, which patchFailureText words', async () => {
    const locks: SharedLockManager = {
      request: (_n, opts) => new Promise((_res, rej) => { opts.signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError'))); }),
    };
    const root = fakeOpfs(READY(), { [DAT_FILE_NAMES.local]: { size: DAT_PINS.local!.size } });
    const err = await readLocalDat('local', root, locks, { timeoutMs: 20 }).catch((e) => e);
    expect(err).toBeInstanceOf(LocalGameFileError);
    expect(err.kind).toBe('busy');
    expect(err.message).toBe('Your game files are being updated in another tab. Close the other DreamWeave tab or wait, then reload.');
    expect(patchFailureText(err)).toBe('Your game files are being updated in another tab. Close the other DreamWeave tab or wait, then reload.');
  });

  it('N2: the boot\'s own abort signal also ends the wait', async () => {
    const ctl = new AbortController();
    const locks: SharedLockManager = {
      request: (_n, opts) => new Promise((_res, rej) => { opts.signal?.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError'))); }),
    };
    const p = readLocalDat('local', fakeOpfs(READY(), {}), locks, { signal: ctl.signal, timeoutMs: 60_000 });
    ctl.abort();
    await expect(p).rejects.toBeInstanceOf(LocalGameFileError);
  });

  it('N2: a lock that is granted is never cut short by the timeout (the signal only bounds the wait)', async () => {
    const locks: SharedLockManager = { request: async (_n, _o, cb) => { await new Promise((r) => setTimeout(r, 40)); return cb(null); } };
    const root = fakeOpfs(READY(), { [DAT_FILE_NAMES.local]: { size: DAT_PINS.local!.size } });
    expect((await readLocalDat('local', root, locks, { timeoutMs: 10 })).byteLength).toBe(DAT_PINS.local!.size);
  });

  it('N4: PatchScreen reaches the error class through its own tiny module', async () => {
    const mod = await import('../packages/renderer/src/dreamweave/files/localGameFileError.js');
    expect(mod.LocalGameFileError).toBe(LocalGameFileError);
  });

  it('DATS_LOCK_NAME is the lock F2 writers take', () => {
    expect(DATS_LOCK_NAME).toBe('dreamweave-dats-v1');
  });
});

describe('loadDatFromSource (the loadEraDat dispatch)', () => {
  it('a local source is read from OPFS and fetchDat is NEVER called', async () => {
    const fetchDat = vi.fn(async () => new ArrayBuffer(0));
    const readLocal = vi.fn(async () => new ArrayBuffer(8));
    const buf = await loadDatFromSource({ kind: 'local', role: 'portal' }, { readLocalDat: readLocal, fetchDat });
    expect(buf.byteLength).toBe(8);
    expect(readLocal).toHaveBeenCalledWith('portal');
    expect(fetchDat).not.toHaveBeenCalled();
  });
  it('a url source goes to fetchDat and never touches OPFS', async () => {
    const readLocal = vi.fn(async () => new ArrayBuffer(0));
    const fetchDat = vi.fn(async () => new ArrayBuffer(4));
    await loadDatFromSource({ kind: 'url', url: '/client_portal.dat' }, { readLocalDat: readLocal, fetchDat });
    expect(fetchDat).toHaveBeenCalledOnce();
    expect(readLocal).not.toHaveBeenCalled();
  });
  it('the ranged splash has a URL only for a url source', () => {
    expect(rangedSplashUrl({ kind: 'local', role: 'portal' })).toBeNull();
    expect(rangedSplashUrl({ kind: 'url', url: '/client_portal.dat' })).toBe('/client_portal.dat');
  });
});

// ── bootEntry, and F4: the gate makes no non-same-origin request ──
class FakeWorker implements WorkerLike {
  posted: ToWorker[] = [];
  handlers: Record<string, Array<(e: never) => void>> = {};
  /** Answer state reads and sweeps like a real worker. */
  state: DatStateV1 | null = null;
  auto = true;
  postMessage(m: ToWorker): void {
    this.posted.push(m);
    if (!this.auto) return;
    if (m.type === 'read-state') queueMicrotask(() => this.emit({ type: 'state', id: m.id, state: this.state }));
    if (m.type === 'sweep') queueMicrotask(() => this.emit({ type: 'result', id: m.id, result: { ok: true } as never }));
  }
  addEventListener(type: string, cb: (e: never) => void): void { (this.handlers[type] ??= []).push(cb); }
  terminate(): void { /* nothing */ }
  emit(m: FromWorker): void { for (const cb of this.handlers.message ?? []) cb({ data: m } as never); }
}
const sameOrigin = (u: string) => !/^[a-z][a-z0-9+.-]*:/i.test(u) || u.startsWith('http://127.0.0.1') || u.startsWith('blob:') || u.startsWith('data:');

describe('dreamweaveBootGate (bootEntry)', () => {
  const fakeClient = (state: DatStateV1 | null, order: string[] = []) => ({
    sweep: async () => { order.push('sweep'); return { ok: true as const }; },
    readState: async () => { order.push('read'); return state; },
    dispose: () => { order.push('dispose'); },
  });

  it('ready: sweep, read, verify, no first-run, and the client is disposed', async () => {
    const order: string[] = [];
    let shown = 0;
    const r = await dreamweaveBootGate({ makeClient: () => fakeClient(READY(), order), verifyFiles: async () => { order.push('verify'); return []; }, showFirstRun: async () => { shown++; } });
    expect(r.firstRun).toBe(false);
    expect(shown).toBe(0);
    expect(order).toEqual(['sweep', 'read', 'verify', 'dispose']);
  });

  it('not ready: shows first-run with the same client, disposes it after', async () => {
    const order: string[] = [];
    let state: DatStateV1 | null = null;
    const client = fakeClient(null, order);
    client.readState = async () => { order.push('read'); return state; };
    const r = await dreamweaveBootGate({
      makeClient: () => client, verifyFiles: async () => [],
      showFirstRun: async (c) => { expect(c).toBe(client); order.push('first-run'); state = READY(); },
    });
    expect(r.firstRun).toBe(true);
    expect(order).toEqual(['sweep', 'read', 'first-run', 'read', 'dispose']);
  });

  it('disposes the client even when the first-run screen throws', async () => {
    const order: string[] = [];
    await dreamweaveBootGate({ makeClient: () => fakeClient(null, order), showFirstRun: async () => { throw new Error('boom'); } }).catch(() => undefined);
    expect(order.at(-1)).toBe('dispose');
  });

  it('F4: with a real client over a fake worker, the gate and the first-run screen make no request to any non-same-origin host', async () => {
    const fetchSpy = vi.fn(async () => { throw new Error('no fetch expected'); });
    vi.stubGlobal('fetch', fetchSpy);
    const WorkerSpy = vi.fn();
    vi.stubGlobal('Worker', WorkerSpy);
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const win: any = await loadDomWindow({ innerWidth: 1280, innerHeight: 720 });
      const worker = new FakeWorker();
      const client = new GameFilesClient(() => worker, async () => true);
      let shownDoc: Document | null = null;
      const gate = dreamweaveBootGate({
        makeClient: () => client,
        verifyFiles: async () => [],
        showFirstRun: async (c) => { shownDoc = win.document; void showFirstRunScreen(c, { doc: win.document, doneDelayMs: 0 }); await new Promise(() => undefined); },
      });
      await tick(); await tick();
      expect(shownDoc).not.toBeNull();
      expect(win.document.getElementById('dreamweave-first-run')).not.toBeNull();
      expect(worker.posted.map((m) => m.type)).toEqual(['sweep', 'read-state']);
      const urls = (fetchSpy.mock.calls as unknown[][]).map((c) => String(c[0]));
      expect(urls.filter((u) => !sameOrigin(u))).toEqual([]);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(WorkerSpy).not.toHaveBeenCalled();
      void gate;
    } finally { vi.unstubAllGlobals(); }
  });
});

// ── the first-run screen ──
const ev = (win: { Event: typeof Event }, el: Element, type: string) => el.dispatchEvent(new win.Event(type));

async function screen(opts: { pick?: () => Promise<File[] | null>; busyPollMs?: number; doneDelayMs?: number; lockHeld?: () => Promise<boolean | null> } = {}) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const win: any = await loadDomWindow({ innerWidth: 1280, innerHeight: 720 });
  const doc = win.document as Document;
  const workers: FakeWorker[] = [];
  const client = new GameFilesClient(() => { const w = new FakeWorker(); workers.push(w); return w; }, async () => true);
  const done = showFirstRunScreen(client, { doc, ...{ doneDelayMs: 0, busyPollMs: 5 }, ...opts });
  let finished = false;
  void done.then(() => { finished = true; });
  const q = <T extends HTMLElement>(sel: string) => doc.querySelector(sel) as T;
  const tick2 = async () => { await tick(); await tick(); };
  const consent = () => { const b = q<HTMLInputElement>('.first-run-consent-box'); b.checked = true; ev(win, b, 'change'); };
  const startMega = async () => { consent(); q<HTMLButtonElement>('.first-run-start').click(); await tick2(); return workers[0]; };
  const resultOf = (w: FakeWorker, result: unknown) => w.emit({ type: 'result', id: (w.posted.find((m) => m.type === 'start-mega' || m.type === 'import-local') as { id: number }).id, result } as never);
  return { win, doc, client, workers, done, q, tick2, consent, startMega, resultOf, isFinished: () => finished };
}

const OK = (persisted: boolean | null) => ({ ok: true, status: 'complete', perFile: [], state: { ...READY(), storagePersisted: persisted } });

describe('the first-run screen: owner copy pinned as literals', () => {
  it('shows every string exactly', async () => {
    const { doc, q } = await screen();
    const text = doc.getElementById('dreamweave-first-run')!.textContent!;
    for (const lit of [
      'Get the game files',
      'DreamWeave plays in your browser using the original Asheron\'s Call game files. They are not part of DreamWeave, so you either download them once or use a copy you already have.',
      'Download them for me',
      'About 500 MB from the community archive of the original game files, hosted on mega.nz, not by DreamWeave. You need about 1.7 GB of free disk space while it downloads, and 1.3 GB once it is done.',
      'Download the original game files from the community archive on mega.nz.',
      'Start download',
      'Use my own files',
      'Choose your Asheron\'s Call folder. This browser can\'t remember folders, so you will choose it again each visit. To keep a copy in this browser instead, choose Copy files.',
      'Choose folder',
      'Copy files',
    ]) expect(text).toContain(lit);
    expect(q('.first-run-persist-note').textContent).toBe('Your browser may clear these files if your disk gets full.');
    expect(FIRST_RUN_COPY.pause).toBe('Pause');
    expect(FIRST_RUN_COPY.resume).toBe('Resume');
    expect(FIRST_RUN_COPY.cancel).toBe('Cancel');
    expect(FIRST_RUN_COPY.done).toBe('Game files ready.');
    expect(FIRST_RUN_COPY.continueButton).toBe('Continue');
  });

  it('the progress line is "Downloading game files: {percent}% ({done} of {total}), about {eta} left."', () => {
    const p = { source: 'mega', status: 'downloading', bytesDone: 250 * 1048576, bytesTotal: 500 * 1048576, perFile: [], rateBps: 1, etaSeconds: 240, networkBytes: 0, resumedBytes: 0 } as AcquisitionProgress;
    expect(progressLine(p)).toBe('Downloading game files: 50% (250 MB of 500 MB), about 4 minutes left.');
    expect(progressLine({ ...p, bytesDone: 0, etaSeconds: null })).toBe('Downloading game files: 0% (0 MB of 500 MB).');
  });
});

describe('the first-run screen: consent', () => {
  it('makes no request and starts no worker before consent; Start is disabled until the box is ticked', async () => {
    const fetchSpy = vi.fn(async () => { throw new Error('no network before consent'); });
    vi.stubGlobal('fetch', fetchSpy);
    const WorkerSpy = vi.fn();
    vi.stubGlobal('Worker', WorkerSpy);
    try {
      const { q, workers, consent, tick2 } = await screen();
      const start = q<HTMLButtonElement>('.first-run-start');
      expect(start.disabled).toBe(true);
      start.click();
      await tick2();
      expect(workers).toHaveLength(0);
      consent(); // ticking alone is not the request
      await tick2();
      expect(start.disabled).toBe(false);
      expect(workers).toHaveLength(0);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(WorkerSpy).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it('starts the mega download only after the tick and the click, with consent: true', async () => {
    const { startMega } = await screen();
    const w = await startMega();
    expect(w.posted.find((m) => m.type === 'start-mega')).toMatchObject({ type: 'start-mega', options: { consent: true } });
  });
});

describe('the first-run screen: progress, pause, cancel, failure, success', () => {
  it('shows the progress line from worker progress', async () => {
    const { startMega, q } = await screen();
    const w = await startMega();
    w.emit({ type: 'progress', progress: { source: 'mega', status: 'downloading', bytesDone: 250 * 1048576, bytesTotal: 500 * 1048576, perFile: [], rateBps: 1e6, etaSeconds: 240, networkBytes: 0, resumedBytes: 0 } });
    expect(q('.first-run-progress-line').textContent).toBe('Downloading game files: 50% (250 MB of 500 MB), about 4 minutes left.');
  });

  it('Pause posts pause and flips to Resume; Resume posts resume', async () => {
    const { startMega, q } = await screen();
    const w = await startMega();
    q<HTMLButtonElement>('.first-run-pause').click();
    expect(w.posted.at(-1)).toMatchObject({ type: 'pause' });
    expect(q('.first-run-pause').textContent).toBe('Resume');
    q<HTMLButtonElement>('.first-run-pause').click();
    expect(w.posted.at(-1)).toMatchObject({ type: 'resume' });
    expect(q('.first-run-pause').textContent).toBe('Pause');
  });

  it('Cancel posts cancel; the cancelled result returns to the choice with no error, Start usable again', async () => {
    const { startMega, q, resultOf, tick2, doc } = await screen();
    const w = await startMega();
    q<HTMLButtonElement>('.first-run-cancel').click();
    expect(w.posted.at(-1)).toMatchObject({ type: 'cancel' });
    resultOf(w, { ok: false, status: 'cancelled', perFile: [], state: null });
    await tick2();
    expect(q<HTMLElement>('.first-run-choice').style.display).toBe('');
    expect(doc.querySelectorAll('.first-run-error')).toHaveLength(0);
    expect(q<HTMLButtonElement>('.first-run-start').disabled).toBe(false);
  });

  it('an on-screen mega failure shows F2\'s message as-is and returns to the choice', async () => {
    const { startMega, q, resultOf, tick2, doc } = await screen();
    const w = await startMega();
    resultOf(w, { ok: false, status: 'error', error: 'The download source did not answer. Try again.', perFile: [], state: null });
    await tick2();
    expect([...doc.querySelectorAll('.first-run-error')].map((e) => e.textContent)).toEqual(['The download source did not answer. Try again.']);
    expect(q<HTMLElement>('.first-run-choice').style.display).toBe('');
  });

  it('success with persist granted: "Game files ready." then closes by itself, no Continue button', async () => {
    const { startMega, resultOf, tick2, doc, done, q } = await screen({ doneDelayMs: 60 });
    const w = await startMega();
    resultOf(w, OK(true));
    await tick2();
    expect(q('.first-run-done').textContent).toBe('Game files ready.');
    await done;
    expect(doc.getElementById('dreamweave-first-run')).toBeNull();
    expect(doc.querySelector('.first-run-continue')).toBeNull();
  });

  it('F3: success with persist REFUSED keeps the screen, shows the note and a Continue button, and waits for the click', async () => {
    const { startMega, resultOf, tick2, doc, q, isFinished, done } = await screen();
    const w = await startMega();
    resultOf(w, OK(false));
    await tick2();
    await new Promise((r) => setTimeout(r, 30)); // longer than doneDelayMs (0): it must NOT have closed
    expect(isFinished()).toBe(false);
    expect(doc.getElementById('dreamweave-first-run')).not.toBeNull();
    expect(q<HTMLElement>('.first-run-persist-note').style.display).toBe('');
    const go = q<HTMLButtonElement>('.first-run-continue');
    expect(go.textContent).toBe('Continue');
    expect(doc.activeElement).toBe(go);
    go.click();
    await done;
    expect(doc.getElementById('dreamweave-first-run')).toBeNull();
  });
});

describe('the first-run screen: own files', () => {
  it('picker cancel ([]) imports nothing and does not open the fallback input', async () => {
    const { q, workers, tick2 } = await screen({ pick: async () => [] });
    const input = q<HTMLInputElement>('.first-run-file-input');
    input.click = vi.fn();
    q<HTMLButtonElement>('.first-run-choose').click();
    await tick2();
    expect(workers).toHaveLength(0);
    expect(input.click).not.toHaveBeenCalled();
  });

  it('no native picker (null) falls back to the file input', async () => {
    const { q, tick2 } = await screen({ pick: async () => null });
    const input = q<HTMLInputElement>('.first-run-file-input');
    input.click = vi.fn();
    q<HTMLButtonElement>('.first-run-choose').click();
    await tick2();
    expect(input.click).toHaveBeenCalledOnce();
  });

  it('F8: a local import shows Cancel (the importer honours abort) and no Pause', async () => {
    const f = new File([new Uint8Array(4)], 'client_portal.dat');
    const { q, workers, tick2 } = await screen({ pick: async () => [f] });
    q<HTMLButtonElement>('.first-run-choose').click();
    await tick2();
    expect(workers[0].posted.find((m) => m.type === 'import-local')).toBeDefined();
    expect(q<HTMLElement>('.first-run-cancel').style.display).not.toBe('none');
    expect(q<HTMLElement>('.first-run-pause').style.display).toBe('none');
    q<HTMLButtonElement>('.first-run-cancel').click();
    expect(workers[0].posted.at(-1)).toMatchObject({ type: 'cancel' });
  });

  it('shows F2 errors as-is, per file', async () => {
    const f = new File([new Uint8Array(4)], 'client_portal.dat');
    const { q, workers, resultOf, tick2, doc } = await screen({ pick: async () => [f] });
    q<HTMLButtonElement>('.first-run-choose').click();
    await tick2();
    resultOf(workers[0], {
      ok: false, status: 'error', perFile: [], state: { ...emptyState(), storagePersisted: true }, ignored: [], error: 'summary',
      files: [
        { role: 'portal', status: 'invalid', fileName: 'client_portal.dat', error: 'client_portal.dat: truncated' },
        { role: 'cell', status: 'missing', error: 'client_cell_1.dat is required and was not chosen' },
        { role: 'highres', status: 'absent' },
      ],
    });
    await tick2();
    expect([...doc.querySelectorAll('.first-run-error')].map((e) => e.textContent)).toEqual(['client_portal.dat: truncated', 'client_cell_1.dat is required and was not chosen']);
    expect(q<HTMLElement>('.first-run-persist-note').style.display).toBe('none');
  });
});

describe('the first-run screen: another tab holds the files (busy)', () => {
  it('F5: shows the busy message, polls readState, and continues by itself when it turns ready', async () => {
    const { startMega, resultOf, tick2, doc, q, workers, done } = await screen({ busyPollMs: 5 });
    const w = await startMega();
    resultOf(w, { ok: false, status: 'error', error: BUSY_MESSAGE, busy: true, perFile: [], state: null });
    await tick2();
    expect([...doc.querySelectorAll('.first-run-error')].map((e) => e.textContent)).toEqual([BUSY_MESSAGE]);
    // Not ready yet: polls keep coming and the screen stays.
    workers[0].state = null;
    await new Promise((r) => setTimeout(r, 40));
    expect(workers[0].posted.filter((m) => m.type === 'read-state').length).toBeGreaterThan(1);
    expect(doc.getElementById('dreamweave-first-run')).not.toBeNull();
    // The other tab finishes.
    workers[0].state = READY();
    await done;
    expect(doc.getElementById('dreamweave-first-run')).toBeNull();
    expect(q('.first-run-done')).toBeNull(); // closed
  });

  it('N5: not ready and no lock held any more: stops polling and clears the busy message back to the choice', async () => {
    let held: boolean | null = true;
    const { startMega, resultOf, tick2, doc, q, workers } = await screen({ busyPollMs: 5, lockHeld: async () => held });
    const w = await startMega();
    resultOf(w, { ok: false, status: 'error', error: BUSY_MESSAGE, busy: true, perFile: [], state: null });
    await tick2();
    expect(doc.querySelectorAll('.first-run-error')).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 30));
    expect(doc.querySelectorAll('.first-run-error')).toHaveLength(1); // still held: keeps waiting
    held = false;
    await new Promise((r) => setTimeout(r, 30));
    expect(doc.querySelectorAll('.first-run-error')).toHaveLength(0);
    expect(q<HTMLElement>('.first-run-choice').style.display).toBe('');
    const n = workers[0].posted.filter((m) => m.type === 'read-state').length;
    await new Promise((r) => setTimeout(r, 30));
    expect(workers[0].posted.filter((m) => m.type === 'read-state').length).toBe(n); // polling stopped
    expect(doc.getElementById('dreamweave-first-run')).not.toBeNull();
  });

  it('N5: a browser that cannot say (null) keeps waiting', async () => {
    const { startMega, resultOf, tick2, doc } = await screen({ busyPollMs: 5, lockHeld: async () => null });
    const w = await startMega();
    resultOf(w, { ok: false, status: 'error', error: BUSY_MESSAGE, busy: true, perFile: [], state: null });
    await tick2();
    await new Promise((r) => setTimeout(r, 40));
    expect(doc.querySelectorAll('.first-run-error')).toHaveLength(1);
  });

  it('a new Start stops the polling', async () => {
    const { startMega, resultOf, tick2, q, workers } = await screen({ busyPollMs: 5 });
    const w = await startMega();
    resultOf(w, { ok: false, status: 'error', error: BUSY_MESSAGE, busy: true, perFile: [], state: null });
    await tick2();
    q<HTMLButtonElement>('.first-run-start').click();
    await tick2();
    const n = workers[0].posted.filter((m) => m.type === 'read-state').length;
    await new Promise((r) => setTimeout(r, 40));
    expect(workers[0].posted.filter((m) => m.type === 'read-state').length).toBe(n);
  });
});

describe('the first-run screen: keyboard and focus (F8)', () => {
  it('initial focus is the consent checkbox', async () => {
    const { doc, q } = await screen();
    expect(doc.activeElement).toBe(q('.first-run-consent-box'));
  });

  it('focus moves to Pause on the progress view and back to Start after a failure', async () => {
    const { startMega, q, doc, resultOf, tick2 } = await screen();
    const w = await startMega();
    expect(doc.activeElement).toBe(q('.first-run-pause'));
    resultOf(w, { ok: false, status: 'error', error: 'x', perFile: [], state: null });
    await tick2();
    expect(doc.activeElement).toBe(q('.first-run-start'));
  });

  it('focus returns to Choose files after a failed import', async () => {
    const f = new File([new Uint8Array(4)], 'client_portal.dat');
    const { q, doc, workers, resultOf, tick2 } = await screen({ pick: async () => [f] });
    q<HTMLButtonElement>('.first-run-choose').click();
    await tick2();
    resultOf(workers[0], { ok: false, status: 'error', error: 'x', perFile: [], state: null, ignored: [], files: [] });
    await tick2();
    expect(doc.activeElement).toBe(q('.first-run-choose'));
  });

  it('Space / Enter keydown shows the pressed face and keyup clears it', async () => {
    const { q, win } = await screen();
    const b = q<HTMLButtonElement>('.first-run-choose');
    for (const key of [' ', 'Enter']) {
      b.dispatchEvent(new win.KeyboardEvent('keydown', { key }));
      expect(b.dataset.pressed).toBe('1');
      b.dispatchEvent(new win.KeyboardEvent('keyup', { key }));
      expect(b.dataset.pressed).toBe('0');
    }
  });
});
