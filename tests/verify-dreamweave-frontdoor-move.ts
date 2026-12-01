/**
 * DreamWeave "Move to a folder" on the front door (owner decision: front door only, Chromium only): files/moveRoute.ts
 * and the files panel's ready card.
 *
 * - Offered only with a directory picker, a complete browser copy (state.json) and no usable folder bound.
 * - "Move to a folder" opens the picker FIRST, inside the click; then the busy check; then GameFilesClient.moveToFolder.
 * - Progress shows "Moving game files: {percent}%."; success shows moveDone with the size, then "Remove browser copy".
 * - Each typed refusal shows the download's copy; the move's own codes show the engine's message.
 * - "Remove browser copy" calls removeBrowserCopy; a refusal keeps the card with its reason.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { FOLDER_COPY } from '../packages/renderer/src/dreamweave/files/folderCopy.js';
import { moveOffered, moveProgressLine, startMove, type MoveRouteDeps } from '../packages/renderer/src/dreamweave/files/moveRoute.js';
import type { ActiveSource } from '../packages/renderer/src/dreamweave/files/datSource.js';
import type { FolderTargetHandle } from '../packages/renderer/src/dreamweave/files/outputTarget.js';
import { DAT_PINS, type DatRole } from '../packages/renderer/src/dreamweave/files/pins.js';
import type { DatStateV1 } from '../packages/renderer/src/dreamweave/files/state.js';
import type { AcquisitionProgress, MoveResult, RemoveCopyResult } from '../packages/renderer/src/dreamweave/files/types.js';
import { FilesFlow, type FilesClientLike } from '../packages/renderer/src/dreamweave/frontdoor/filesFlow.js';
import { createFilesPanel } from '../packages/renderer/src/dreamweave/frontdoor/filesPanel.js';
import { START_COPY, fill } from '../packages/renderer/src/dreamweave/frontdoor/copy.js';
import { createStore, filesPlayable } from '../packages/renderer/src/dreamweave/frontdoor/state.js';
import { createFrontDoor, instantClock } from '../packages/renderer/src/dreamweave/frontdoor/frontDoor.js';
import type { ListOutcome } from '../packages/renderer/src/dreamweave/onboarding/headlessSession.js';

afterEach(() => { vi.restoreAllMocks(); });
const tick = () => new Promise<void>((r) => setTimeout(r, 0));
const ticks = async (n = 10) => { for (let i = 0; i < n; i++) await tick(); };
const domErr = (name: string) => new DOMException(name, name);

const complete = (): DatStateV1 => ({
  v: 1, updatedAt: '2026-12-01T00:00:00.000Z', storagePersisted: true,
  files: Object.fromEntries((['portal', 'cell', 'local'] as DatRole[]).map((r) => [r, {
    name: r, size: DAT_PINS[r]!.size, sha256: DAT_PINS[r]!.sha256, pinned: true, source: 'mega', complete: true, resume: null, error: null,
  }])) as DatStateV1['files'],
});
const opfs: ActiveSource = { kind: 'opfs', folder: null };
const folderActive = { kind: 'folder' } as unknown as ActiveSource;
const handle = (name = 'Shared Files'): FolderTargetHandle => ({ kind: 'directory', name, getFileHandle: async () => { throw domErr('NotFoundError'); } }) as unknown as FolderTargetHandle;
const moved = (bytes = 1_288_000_000): MoveResult => ({ ok: true, status: 'complete', perFile: [], moved: ['portal', 'cell', 'local'], kept: [], browserCopyBytes: bytes });
const refusedMove = (errorCode: MoveResult['errorCode'], error = `engine says ${errorCode}`): MoveResult => ({ ok: false, status: 'error', error, errorCode, perFile: [], moved: [], kept: [], browserCopyBytes: 0 });

function pickerWin(log: string[], answers: Array<FolderTargetHandle | Error>) {
  return {
    showDirectoryPicker: vi.fn(function (this: unknown, _o: unknown) {
      log.push('picker');
      const a = answers.shift();
      return a instanceof Error ? Promise.reject(a) : Promise.resolve(a);
    }),
  };
}

function fakeClient(log: string[], o: { state?: DatStateV1 | null; moves?: MoveResult[]; removes?: RemoveCopyResult[] } = {}) {
  let listener: ((p: AcquisitionProgress) => void) | null = null;
  let releaseMove: (() => void) | null = null;
  const holdMove = { on: false };
  let cancelled = false;
  let releaseRemove: (() => void) | null = null;
  const holdRemove = { on: false };
  const client = {
    start: vi.fn(),
    // The worker's cancel: the held move then ends as cancelled.
    cancel: vi.fn(async () => { log.push('cancel'); cancelled = true; releaseMove?.(); releaseRemove?.(); return { ok: true }; }),
    readState: vi.fn(async () => { log.push('readState'); return o.state === undefined ? complete() : o.state; }),
    onProgress: (cb: (p: AcquisitionProgress) => void) => { listener = cb; return () => { listener = null; }; },
    moveToFolder: vi.fn(async (_x: { handle: FolderTargetHandle }) => {
      log.push('move');
      if (holdMove.on) await new Promise<void>((r) => { releaseMove = r; });
      if (cancelled) { cancelled = false; return { ...refusedMove(undefined), status: 'cancelled', error: 'The move was stopped.' }; }
      return o.moves?.shift() ?? moved();
    }),
    removeBrowserCopy: vi.fn(async (): Promise<RemoveCopyResult> => {
      log.push('remove');
      if (holdRemove.on) await new Promise<void>((r) => { releaseRemove = r; });
      if (cancelled) { cancelled = false; return { ok: false, cancelled: true, error: 'The check was stopped. The browser copy was kept.' }; }
      return o.removes?.shift() ?? { ok: true, removed: [] };
    }),
  };
  const progress = (bytesDone: number, bytesTotal: number, status: AcquisitionProgress['status'] = 'moving') => listener?.({ source: 'move', status, bytesDone, bytesTotal, perFile: [], rateBps: 0, etaSeconds: null, networkBytes: 0, resumedBytes: 0 });
  return { client, progress, holdMove, holdRemove, release: () => { releaseMove?.(); releaseRemove?.(); } };
}

async function readyPanel(o: { win?: unknown; state?: DatStateV1 | null; resolve?: ActiveSource; moves?: MoveResult[]; removes?: RemoveCopyResult[]; busy?: boolean; log?: string[] } = {}) {
  const log = o.log ?? [];
  const fc = fakeClient(log, o);
  const store = createStore();
  const move: MoveRouteDeps = {
    resolve: async () => o.resolve ?? opfs,
    inProgress: async () => { log.push('busy-check'); return !!o.busy; },
  };
  const flow = new FilesFlow(store, { client: () => fc.client as unknown as FilesClientLike, pick: async () => [], win: o.win ?? {}, move });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const win: any = await loadDomWindow({ innerWidth: 1280, innerHeight: 900 });
  const panel = createFilesPanel(win.document as Document, flow);
  store.subscribe((s) => panel.update(s.files));
  panel.update(store.get().files);
  flow.markReady();
  await ticks();
  const section = () => panel.el.querySelector('.dwfd-move') as HTMLElement;
  const btn = (label: string) => [...section().querySelectorAll('button')].find((b) => b.textContent === label) as HTMLButtonElement;
  const shown = (el: Element | null) => !!el && !(el as HTMLElement).hidden;
  return { ...fc, log, store, flow, panel, section, btn, shown };
}

describe('moveRoute: when the move is offered', () => {
  it('needs a directory picker, a complete browser copy and no usable folder', async () => {
    const win = { showDirectoryPicker: () => undefined };
    const c = (state: DatStateV1 | null) => ({ readState: async () => state });
    expect(await moveOffered(c(complete()), win, { resolve: async () => opfs })).toBe(true);
    expect(await moveOffered(c(complete()), {}, { resolve: async () => opfs })).toBe(false); // no picker (Firefox, Safari)
    expect(await moveOffered(c(null), win, { resolve: async () => opfs })).toBe(false); // nothing in the browser
    const partial = complete(); delete partial.files.cell;
    expect(await moveOffered(c(partial), win, { resolve: async () => opfs })).toBe(false);
    expect(await moveOffered(c(complete()), win, { resolve: async () => folderActive })).toBe(false); // a usable folder is bound
    // A bound folder that is NOT usable (needs permission, a file missing) does not hide the offer.
    expect(await moveOffered(c(complete()), win, { resolve: async () => ({ kind: 'opfs', folder: { status: 'prompt', mode: 'dreamweave', folderName: 'x' } }) })).toBe(true);
    expect(await moveOffered({ readState: async () => { throw new Error('worker gone'); } }, win, { resolve: async () => opfs })).toBe(false);
  });

  it('the copy is verbatim', () => {
    expect(FOLDER_COPY.moveFolderFailed).toBe('Your browser could not open that folder. Choose another folder.');
    expect(moveProgressLine({ bytesDone: 50, bytesTotal: 200 })).toBe('Moving game files: 25%.');
    expect(START_COPY.moveButton).toBe('Move to a folder');
  });

  it('startMove maps the folder codes to the download\'s copy and the move\'s own codes to the engine\'s message', async () => {
    const h = handle('Games');
    const run = async (r: MoveResult) => startMove({ moveToFolder: async () => r }, h, { deps: { inProgress: async () => false } });
    expect(await run(refusedMove('folder-permission'))).toMatchObject({ kind: 'problem', text: 'Your browser did not allow saving to "Games".' });
    expect(await run(refusedMove('folder-has-game-files'))).toMatchObject({ kind: 'problem', text: '"Games" already has game files.' });
    expect(await run(refusedMove('folder-busy'))).toMatchObject({ kind: 'problem', text: fill(FOLDER_COPY.folderBusy, { name: 'Games' }) });
    expect(await run(refusedMove('folder-io'))).toMatchObject({ kind: 'problem', text: 'engine says folder-io' });
    expect(await run(refusedMove('folder-binding'))).toMatchObject({ kind: 'problem', text: 'engine says folder-binding' });
    expect(await run(refusedMove('no-browser-copy'))).toMatchObject({ kind: 'problem', text: 'engine says no-browser-copy' });
    expect(await run(refusedMove('browser-copy-mismatch'))).toMatchObject({ kind: 'problem', text: 'engine says browser-copy-mismatch' });
    expect(await run({ ...refusedMove(undefined), status: 'cancelled' })).toEqual({ kind: 'cancelled' });
    expect(await run(moved(1_288_490_189))).toMatchObject({ kind: 'moved', text: 'Game files moved. This browser still keeps its own copy; you can remove it to free 1.2 GB.' });
  });
});

describe('the front door: Move to a folder', () => {
  it('a browser without a directory picker never sees it (and nothing is even read for it)', async () => {
    const r = await readyPanel({ win: {} });
    expect(r.section().hidden).toBe(true);
    expect(r.log).not.toContain('readState');
    expect(r.panel.el.querySelector('.dwfd-ready-title')).not.toBeNull(); // the ready card itself is unchanged
    expect(r.panel.el.querySelector('.dwfd-option')).toBeNull();
  });

  it('a usable folder already bound: not offered', async () => {
    const r = await readyPanel({ win: pickerWin([], []), resolve: folderActive });
    expect(r.section().hidden).toBe(true);
  });

  it('offered on the ready card: heading, text and button; the picker opens first, inside the click', async () => {
    const log: string[] = [];
    const h = handle();
    const r = await readyPanel({ win: pickerWin(log, [h]), log });
    expect(r.shown(r.section())).toBe(true);
    expect(r.section().textContent).toContain(FOLDER_COPY.moveHeading);
    expect(r.section().textContent).toContain(FOLDER_COPY.moveText);
    expect(r.shown(r.btn(FOLDER_COPY.removeCopyButton))).toBe(false);
    log.length = 0;
    r.btn(FOLDER_COPY.moveButton).click();
    expect(log).toEqual(['picker']); // synchronously, from the click
    await ticks();
    expect(log).toEqual(['picker', 'busy-check', 'move']);
    expect(r.client.moveToFolder).toHaveBeenCalledWith({ handle: h });
  });

  it('shows the move\'s progress, then moveDone with the size, then offers Remove browser copy', async () => {
    const r = await readyPanel({ win: pickerWin([], [handle()]), moves: [moved(300 * 1024 * 1024)] });
    r.holdMove.on = true;
    r.btn(FOLDER_COPY.moveButton).click();
    await ticks();
    expect(r.section().querySelector('.dwfd-move-line')!.textContent).toBe('Moving game files: 0%.');
    expect(r.shown(r.btn(FOLDER_COPY.moveButton))).toBe(false);
    expect(([...r.panel.el.querySelectorAll('button')].find((b) => b.textContent === START_COPY.useDifferent) as HTMLButtonElement).disabled).toBe(true);
    r.progress(3, 4);
    expect(r.section().querySelector('.dwfd-move-line')!.textContent).toBe('Moving game files: 75%.');
    r.release();
    await ticks();
    expect(r.section().querySelector('.dwfd-move-line')!.textContent).toBe('Game files moved. This browser still keeps its own copy; you can remove it to free 300 MB.');
    expect(r.shown(r.btn(FOLDER_COPY.removeCopyButton))).toBe(true);
    expect(r.store.get().files.kind).toBe('ready');
  });

  it('Remove browser copy calls removeBrowserCopy; done, copyRemoved naming the folder stands in place of the section', async () => {
    const r = await readyPanel({ win: pickerWin([], [handle()]) });
    r.btn(FOLDER_COPY.moveButton).click();
    await ticks();
    r.btn(FOLDER_COPY.removeCopyButton).click();
    await ticks();
    expect(r.client.removeBrowserCopy).toHaveBeenCalledTimes(1);
    expect(FOLDER_COPY.copyRemoved).toBe('Browser copy removed. This browser now reads the game files from "{name}".');
    const line = 'Browser copy removed. This browser now reads the game files from "Shared Files".';
    expect(r.store.get().files).toEqual({ kind: 'ready', persistWarning: false, move: { phase: 'removed', text: line } });
    expect(r.shown(r.section())).toBe(true);
    expect(r.section().querySelector('.dwfd-move-line')!.textContent).toBe(line);
    // Only that line: no heading, no text, no buttons.
    expect(r.shown(r.section().querySelector('h3'))).toBe(false);
    expect([...r.section().querySelectorAll('button, p:not(.dwfd-move-line)')].filter((e) => r.shown(e))).toEqual([]);
  });

  it('Remove browser copy refused: the reason shows, the card stays, nothing else happens', async () => {
    const r = await readyPanel({ win: pickerWin([], [handle()]), removes: [{ ok: false, errorCode: 'not-vouched', error: 'The browser copy was kept: no game folder is bound.' }] });
    r.btn(FOLDER_COPY.moveButton).click();
    await ticks();
    r.btn(FOLDER_COPY.removeCopyButton).click();
    await ticks();
    expect(r.section().textContent).toContain('The browser copy was kept: no game folder is bound.');
    expect(r.shown(r.btn(FOLDER_COPY.removeCopyButton))).toBe(true);
    expect(r.btn(FOLDER_COPY.removeCopyButton).disabled).toBe(false);
  });

  it('Remove browser copy is never offered before a move succeeded', async () => {
    const r = await readyPanel({ win: pickerWin([], [handle()]), moves: [refusedMove('folder-permission')] });
    await r.flow.removeBrowserCopy();
    r.btn(FOLDER_COPY.moveButton).click();
    await ticks();
    await r.flow.removeBrowserCopy();
    expect(r.client.removeBrowserCopy).not.toHaveBeenCalled();
    expect(r.shown(r.btn(FOLDER_COPY.removeCopyButton))).toBe(false);
  });

  const cases: Array<[MoveResult['errorCode'], string]> = [
    ['folder-permission', 'Your browser did not allow saving to "Shared Files".'],
    ['folder-has-game-files', '"Shared Files" already has game files.'],
    ['folder-busy', 'Another browser is already downloading into "Shared Files". Wait for it to finish, then try again.'],
    ['folder-io', 'engine says folder-io'],
    ['no-browser-copy', 'engine says no-browser-copy'],
  ];
  for (const [code, text] of cases) {
    it(`${code} shows its line and keeps the button for a retry from a click`, async () => {
      const r = await readyPanel({ win: pickerWin([], [handle(), handle()]), moves: [refusedMove(code), moved()] });
      r.btn(FOLDER_COPY.moveButton).click();
      await ticks();
      expect(r.section().textContent).toContain(text);
      expect(r.shown(r.btn(FOLDER_COPY.moveButton))).toBe(true);
      r.btn(FOLDER_COPY.moveButton).click();
      await ticks();
      expect(r.client.moveToFolder).toHaveBeenCalledTimes(2);
      expect(r.shown(r.btn(FOLDER_COPY.removeCopyButton))).toBe(true);
    });
  }

  it('a folder another browser is writing into is refused before the move starts', async () => {
    const r = await readyPanel({ win: pickerWin([], [handle()]), busy: true });
    r.btn(FOLDER_COPY.moveButton).click();
    await ticks();
    expect(r.client.moveToFolder).not.toHaveBeenCalled();
    expect(r.section().textContent).toContain(fill(FOLDER_COPY.folderBusy, { name: 'Shared Files' }));
  });

  it('a picker that cannot open shows moveFolderFailed; a cancelled one changes nothing', async () => {
    const r = await readyPanel({ win: pickerWin([], [domErr('SecurityError'), domErr('AbortError')]) });
    r.btn(FOLDER_COPY.moveButton).click();
    await ticks();
    expect(r.section().textContent).toContain(FOLDER_COPY.moveFolderFailed);
    expect(r.store.get().files).toMatchObject({ move: { phase: 'offer', error: FOLDER_COPY.moveFolderFailed } });
    const before = r.store.get().files;
    r.btn(FOLDER_COPY.moveButton).click();
    await ticks();
    expect(r.store.get().files).toEqual(before);
    expect(r.client.moveToFolder).not.toHaveBeenCalled();
  });

  it('Cancel move shows only while moving, calls client.cancel(), and the Move button returns', async () => {
    expect(FOLDER_COPY.cancelMoveButton).toBe('Cancel move');
    const r = await readyPanel({ win: pickerWin([], [handle()]) });
    expect(r.shown(r.btn(FOLDER_COPY.cancelMoveButton))).toBe(false);
    r.holdMove.on = true;
    r.btn(FOLDER_COPY.moveButton).click();
    await ticks();
    expect(r.shown(r.btn(FOLDER_COPY.cancelMoveButton))).toBe(true);
    r.btn(FOLDER_COPY.cancelMoveButton).click();
    expect(r.btn(FOLDER_COPY.cancelMoveButton).disabled).toBe(true); // one cancel per click
    await ticks();
    expect(r.client.cancel).toHaveBeenCalledTimes(1);
    expect(r.store.get().files).toMatchObject({ kind: 'ready', move: { phase: 'offer' } });
    expect(r.shown(r.btn(FOLDER_COPY.moveButton))).toBe(true);
    expect(r.shown(r.btn(FOLDER_COPY.cancelMoveButton))).toBe(false);
    expect(r.shown(r.btn(FOLDER_COPY.removeCopyButton))).toBe(false);
  });

  it('a cancelled move goes back to the offer without a line', async () => {
    const r = await readyPanel({ win: pickerWin([], [handle()]), moves: [{ ...refusedMove(undefined), status: 'cancelled', error: 'The move was stopped.' }] });
    r.btn(FOLDER_COPY.moveButton).click();
    await ticks();
    expect(r.store.get().files).toMatchObject({ kind: 'ready', move: { phase: 'offer' } });
    expect(r.section().textContent).not.toContain('The move was stopped.');
  });
});

describe('the front door: the check before Remove browser copy (review fix)', () => {
  it('shows removeChecking with its percent; Cancel move stops it and Remove browser copy returns, nothing removed', async () => {
    expect(FOLDER_COPY.removeChecking).toBe('Checking the folder before removing the browser copy: {percent}%.');
    const r = await readyPanel({ win: pickerWin([], [handle()]) });
    r.btn(FOLDER_COPY.moveButton).click();
    await ticks();
    r.holdRemove.on = true;
    r.btn(FOLDER_COPY.removeCopyButton).click();
    await ticks();
    expect(r.store.get().files).toMatchObject({ move: { phase: 'verifying' } });
    expect(r.section().querySelector('.dwfd-move-line')!.textContent).toBe('Checking the folder before removing the browser copy: 0%.');
    r.progress(1, 2, 'verifying');
    expect(r.section().querySelector('.dwfd-move-line')!.textContent).toBe('Checking the folder before removing the browser copy: 50%.');
    expect(r.shown(r.btn(FOLDER_COPY.removeCopyButton))).toBe(false);
    expect(r.shown(r.btn(FOLDER_COPY.cancelMoveButton))).toBe(true);
    r.btn(FOLDER_COPY.cancelMoveButton).click();
    await ticks();
    expect(r.client.cancel).toHaveBeenCalledTimes(1);
    expect(r.store.get().files).toMatchObject({ move: { phase: 'moved' } });
    expect((r.store.get().files as { move: { error?: string } }).move.error).toBeUndefined();
    expect(r.shown(r.btn(FOLDER_COPY.removeCopyButton))).toBe(true);
    expect(r.shown(r.btn(FOLDER_COPY.cancelMoveButton))).toBe(false);
  });
});

describe('the front door: Play waits while a move or its removal check runs (review fix)', () => {
  const listed: ListOutcome = { kind: 'listed', accountName: 'lanternrunner', slotCount: 11, characters: [{ guid: 0x50000001, name: 'Aerin Vale', deleted: false }], summaries: null };

  async function door(phase: 'moving' | 'verifying') {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const win: any = await loadDomWindow({ innerWidth: 1920, innerHeight: 940 });
    const doc = win.document as Document;
    const fc = fakeClient([]);
    const plays: number[] = [];
    const d = createFrontDoor({
      doc, clock: instantClock(),
      account: { server: 'dreamweave', bridgeUrl: 'wss://relay.test/relay', welcomeDelayMs: 0, list: async () => listed, save: async () => undefined, getStored: async () => null },
      files: { client: () => fc.client as unknown as FilesClientLike, pick: async () => [], win: pickerWin([], [handle()]), move: { resolve: async () => opfs, inProgress: async () => false } },
      onPlay: (slot) => { plays.push(slot.guid); },
    });
    await ticks(2);
    d.markFilesReady();
    await ticks();
    const moveBtn = () => [...doc.querySelectorAll<HTMLButtonElement>('.dwfd-move button')].find((b) => b.textContent === FOLDER_COPY.moveButton)!;
    if (phase === 'moving') {
      fc.holdMove.on = true;
      moveBtn().click();
    } else {
      moveBtn().click();
      await ticks();
      fc.holdRemove.on = true;
      [...doc.querySelectorAll<HTMLButtonElement>('.dwfd-move button')].find((b) => b.textContent === FOLDER_COPY.removeCopyButton)!.click();
    }
    await ticks();
    expect(d.state().files).toMatchObject({ kind: 'ready', move: { phase } });
    // Sign in and press Play while it runs.
    const set = (id: string, v: string): void => { const i = doc.getElementById(id) as HTMLInputElement; i.value = v; i.dispatchEvent(new win.Event('input', { bubbles: true })); };
    set('dwfd-acct', 'lanternrunner'); set('dwfd-pw', 'hunter2hunter2');
    doc.querySelector('form')!.dispatchEvent(new win.Event('submit', { cancelable: true, bubbles: true }));
    await ticks(12);
    return { d, doc, fc, plays };
  }

  for (const phase of ['moving', 'verifying'] as const) {
    it(`Play during ${phase === 'moving' ? 'a move' : 'the removal check'} waits, and hands off once it ends`, async () => {
      const r = await door(phase);
      r.doc.querySelector<HTMLButtonElement>('.dwfs-play')!.click();
      await ticks(4);
      expect(r.plays).toEqual([]);
      expect(r.d.state().play).toEqual({ guid: 0x50000001, phase: 'waiting' });
      r.fc.release();
      await ticks(8);
      expect(r.plays).toEqual([0x50000001]);
    });
  }

  it('filesPlayable: ready without a running move or check only', () => {
    expect(filesPlayable({ kind: 'ready', persistWarning: false })).toBe(true);
    expect(filesPlayable({ kind: 'ready', persistWarning: false, move: { phase: 'offer' } })).toBe(true);
    expect(filesPlayable({ kind: 'ready', persistWarning: false, move: { phase: 'moved', text: '', folderName: '' } })).toBe(true);
    expect(filesPlayable({ kind: 'ready', persistWarning: false, move: { phase: 'moving', line: '' } })).toBe(false);
    expect(filesPlayable({ kind: 'ready', persistWarning: false, move: { phase: 'verifying', line: '', text: '', folderName: '' } })).toBe(false);
    expect(filesPlayable({ kind: 'choose', consent: false, error: null })).toBe(false);
  });
});
