/**
 * DreamWeave front door, round 3: the signed-in "Game files" screen, Play at the top of the select list, the
 * DreamWeave mark and the Discord / website links in the header, and the game-folder picker.
 *
 * Everything but the folder picker's own unit cases drives the real DOM (happy-dom) through a mounted front door.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import type { ListOutcome } from '../packages/renderer/src/dreamweave/onboarding/headlessSession.js';
import { createFrontDoor, instantClock, type FrontDoor } from '../packages/renderer/src/dreamweave/frontdoor/frontDoor.js';
import { FilesFlow, type FilesClientLike } from '../packages/renderer/src/dreamweave/frontdoor/filesFlow.js';
import { ENTRY_BUDGET, MAX_DEPTH, pickFromFolderList, pickGameFolder, type FolderPick } from '../packages/renderer/src/dreamweave/frontdoor/folderPicker.js';
import { HEADER_COPY, START_COPY, SELECT_COPY, TODO_COPY, fill } from '../packages/renderer/src/dreamweave/frontdoor/copy.js';
import { createStore } from '../packages/renderer/src/dreamweave/frontdoor/state.js';
import type { FolderRouteDeps } from '../packages/renderer/src/dreamweave/files/folderRoute.js';
import type { FolderBindingV1, FolderDirHandle } from '../packages/renderer/src/dreamweave/files/folderBinding.js';
import type { QuickCheckResult } from '../packages/renderer/src/dreamweave/files/datSource.js';
import { FRONT_DOOR_ROOT_ID } from '../packages/renderer/src/dreamweave/frontdoor/kit.js';
import { DAT_FILE_NAMES, REQUIRED_ROLES } from '../packages/renderer/src/dreamweave/files/pins.js';
import { resetEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { resetReturnWiring } from '../packages/renderer/src/dreamweave/return/wiring.js';

afterEach(() => { resetReturnWiring(); resetEdition(); });

const tick = () => new Promise<void>((r) => setTimeout(r, 0));
const ticks = async (n = 6) => { for (let i = 0; i < n; i++) await tick(); };
const NAMES = REQUIRED_ROLES.map((r) => DAT_FILE_NAMES[r]);

// -- folder picker: the unit cases ---------------------------------------------------------------------------

type Tree = { [name: string]: Tree | string };
function dirHandle(name: string, tree: Tree, opened: string[], path = ''): unknown {
  return {
    kind: 'directory', name,
    async *values() {
      for (const [n, v] of Object.entries(tree)) {
        if (typeof v === 'string') yield { kind: 'file', name: n, getFile: async () => { opened.push(`${path}${n}`); return new File([v], n); } };
        else yield dirHandle(n, v, opened, `${path}${n}/`);
      }
    },
  };
}
const winWith = (tree: Tree, opened: string[]) => ({ showDirectoryPicker: async () => dirHandle('Root', tree, opened) });
const fileAt = (rel: string): File => { const f = new File(['x'], rel.split('/').pop()!); Object.defineProperty(f, 'webkitRelativePath', { value: rel }); return f; };

describe('the folder picker (showDirectoryPicker)', () => {
  it('finds the three names case-insensitively, opens ONLY those three, and returns them in role order', async () => {
    const opened: string[] = [];
    const r = await pickGameFolder(winWith({ 'CLIENT_PORTAL.DAT': 'a', 'client_Cell_1.dat': 'b', 'Client_Local_English.dat': 'c', 'client_highres.dat': 'd', 'notes.txt': 'e', 'save.sav': 'f' }, opened));
    expect(r.kind).toBe('files');
    expect((r as Extract<FolderPick, { kind: 'files' }>).files.map((f) => f.name)).toEqual(['CLIENT_PORTAL.DAT', 'client_Cell_1.dat', 'Client_Local_English.dat'].sort((a, b) => NAMES.findIndex((n) => n.toLowerCase() === a.toLowerCase()) - NAMES.findIndex((n) => n.toLowerCase() === b.toLowerCase())));
    expect(opened.sort()).toEqual(['CLIENT_PORTAL.DAT', 'Client_Local_English.dat', 'client_Cell_1.dat']); // highres and the others never opened
  });

  it(`looks at most ${MAX_DEPTH} levels down: two is found, three is not`, async () => {
    const two = await pickGameFolder(winWith({ a: { b: { 'client_portal.dat': '1', 'client_cell_1.dat': '2', 'client_local_English.dat': '3' } } }, []));
    expect(two.kind).toBe('files');
    const three = await pickGameFolder(winWith({ a: { b: { c: { 'client_portal.dat': '1', 'client_cell_1.dat': '2', 'client_local_English.dat': '3' } } } }, []));
    expect(three).toEqual({ kind: 'missing', missing: NAMES });
  });

  it('takes the shallowest copy of a name', async () => {
    const opened: string[] = [];
    await pickGameFolder(winWith({ old: { 'client_portal.dat': 'deep' }, 'client_portal.dat': 'top', 'client_cell_1.dat': 'c', 'client_local_English.dat': 'l' }, opened));
    expect(opened).toContain('client_portal.dat');
    expect(opened).not.toContain('old/client_portal.dat');
  });

  it('names exactly the missing files; a cancelled picker is cancelled; no picker is unsupported; a throw is failed', async () => {
    expect(await pickGameFolder(winWith({ 'client_portal.dat': 'a' }, []))).toEqual({ kind: 'missing', missing: ['client_cell_1.dat', 'client_local_English.dat'] });
    expect(await pickGameFolder({ showDirectoryPicker: async () => { throw Object.assign(new Error('x'), { name: 'AbortError' }); } })).toEqual({ kind: 'cancelled' });
    expect(await pickGameFolder({})).toEqual({ kind: 'unsupported' });
    expect(await pickGameFolder({ showDirectoryPicker: async () => { throw new Error('denied'); } })).toEqual({ kind: 'failed' });
  });
});

describe('the folder input list (webkitdirectory fallback)', () => {
  it('filters by name, case-insensitively, within the same depth, and ignores everything else', () => {
    const list = [fileAt('Game/CLIENT_PORTAL.DAT'), fileAt('Game/Client_Cell_1.dat'), fileAt('Game/sub/client_local_English.dat'), fileAt('Game/client_highres.dat'), fileAt('Game/readme.txt')];
    const r = pickFromFolderList(list) as Extract<FolderPick, { kind: 'files' }>;
    expect(r.kind).toBe('files');
    expect(r.files).toHaveLength(3);
    expect(r.files).not.toContain(list[3]);
  });
  it('too deep, partial and empty lists', () => {
    expect(pickFromFolderList([fileAt('G/a/b/c/client_portal.dat'), fileAt('G/client_cell_1.dat'), fileAt('G/client_local_English.dat')])).toEqual({ kind: 'missing', missing: ['client_portal.dat'] });
    expect(pickFromFolderList([fileAt('G/x.txt')])).toEqual({ kind: 'missing', missing: NAMES });
    expect(pickFromFolderList([])).toEqual({ kind: 'empty' });
  });
});

// -- FilesFlow.chooseFolder ----------------------------------------------------------------------------------

function fakeClient() {
  return {
    start: vi.fn(async (_req: unknown) => ({ ok: true, status: 'complete', files: [], perFile: [], state: null })),
    cancel: vi.fn(async () => ({ ok: true })),
    readState: vi.fn(async () => null),
    onProgress: () => () => undefined,
  };
}
/** A folder route whose check passes and whose saves are recorded (the real quickCheck is tested in the folder-source and folder-route files). */
function passingRoute(): FolderRouteDeps & { saved: FolderBindingV1[]; session: FolderBindingV1[] } {
  const saved: FolderBindingV1[] = [];
  const session: FolderBindingV1[] = [];
  const ok = { ok: true, roles: {}, refreshed: {} } as unknown as QuickCheckResult;
  return { saved, session, check: async () => ok, save: async (b) => { saved.push(b); }, saveSession: (b) => { session.push(b); } };
}
const fakeDir = { kind: 'directory', name: 'Game', getFileHandle: async () => { throw new Error('unused'); } } as unknown as FolderDirHandle;
const picked = (files: File[]): FolderPick => ({ kind: 'files', files, dir: fakeDir, folderName: 'Game', highres: null });

describe('FilesFlow: the folder', () => {
  const three = NAMES.map((n) => new File(['x'], n));
  it('all three: binds the folder in place (no copy, files ready); unsupported: opens the fallback; missing: says which; cancelled: nothing', async () => {
    const client = fakeClient();
    let next: FolderPick = picked(three);
    const store = createStore();
    const route = passingRoute();
    const flow = new FilesFlow(store, { client: () => client as unknown as FilesClientLike, pick: async () => [], pickFolder: async () => next, route });
    const fallback = vi.fn();
    await flow.chooseFolder(fallback);
    expect(client.start).not.toHaveBeenCalled();
    expect(route.saved).toHaveLength(1);
    expect(store.get().files.kind).toBe('ready');
    expect(fallback).not.toHaveBeenCalled();

    const s2 = createStore();
    const f2 = new FilesFlow(s2, { client: () => client as unknown as FilesClientLike, pick: async () => [], pickFolder: async () => next });
    next = { kind: 'unsupported' };
    await f2.chooseFolder(fallback);
    expect(fallback).toHaveBeenCalledTimes(1);
    next = { kind: 'missing', missing: ['client_cell_1.dat', 'client_portal.dat'] };
    await f2.chooseFolder(fallback);
    expect(s2.get().files).toEqual({ kind: 'choose', consent: false, error: fill(TODO_COPY.folderMissing, { names: 'client_cell_1.dat, client_portal.dat' }) });
    expect(route.saved).toHaveLength(1);
    next = { kind: 'cancelled' };
    client.start.mockClear();
    await f2.chooseFolder(fallback);
    expect(client.start).not.toHaveBeenCalled();
    expect(fallback).toHaveBeenCalledTimes(1);
  });
});

// -- the rendered door ---------------------------------------------------------------------------------------

const LISTED: ListOutcome = { kind: 'listed', accountName: 'lanternrunner', slotCount: 11, characters: [{ guid: 1, name: 'Aerin', deleted: false }, { guid: 2, name: 'Bram', deleted: false }] };

async function rig(o: { pickFolder?: () => Promise<FolderPick>; route?: FolderRouteDeps; client?: ReturnType<typeof fakeClient>; creatorView?: boolean } = {}) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const win: any = await loadDomWindow({ innerWidth: 1280, innerHeight: 900 });
  const doc = win.document as Document;
  const client = o.client ?? fakeClient();
  const door: FrontDoor = createFrontDoor({
    doc, clock: instantClock(),
    account: { server: 'dreamweave', bridgeUrl: 'wss://relay.test/relay', welcomeDelayMs: 0, list: async () => LISTED, save: async () => undefined, getStored: async () => null },
    files: { client: () => client as unknown as FilesClientLike, pick: async () => [], pickFolder: o.pickFolder, route: o.route },
    prefill: async () => null,
  });
  await ticks(2);
  const q = <T extends Element>(sel: string): T => doc.querySelector<T>(sel) as T;
  const qa = <T extends Element>(sel: string): T[] => [...doc.querySelectorAll<T>(sel)];
  const type = (id: string, v: string): void => { const i = doc.getElementById(id) as HTMLInputElement; i.value = v; i.dispatchEvent(new win.Event('input', { bubbles: true })); };
  const signIn = async (): Promise<void> => {
    type('dwfd-acct', 'lanternrunner'); type('dwfd-pw', 'hunter2hunter2');
    q<HTMLFormElement>('form').dispatchEvent(new win.Event('submit', { cancelable: true, bubbles: true }));
    await ticks(10);
  };
  const text = (): string => doc.getElementById(FRONT_DOOR_ROOT_ID)!.textContent ?? '';
  return { win, doc, door, client, q, qa, signIn, text };
}
type Rig = Awaited<ReturnType<typeof rig>>;
const filesEntry = (r: Rig) => r.q<HTMLButtonElement>('[data-role="files-entry"]');
const dsLinks = (r: Rig) => r.qa<HTMLAnchorElement>('.dwfd-header .dwfd-nav a');

describe('the header', () => {
  it('shows the DreamWeave mark (not the old infinity) on every screen', async () => {
    const r = await rig();
    const mark = (): string => r.q('.dwfd-brand svg').outerHTML;
    expect(mark()).toContain('dwfd-mark-g');
    expect(mark()).toContain('rotate(45 32 32)');
    await r.signIn();
    expect(r.door.state().view).toBe('character');
    expect(mark()).toContain('dwfd-mark-g');
    r.door.show('creator');
    expect(mark()).toContain('dwfd-mark-g');
  });

  it('carries the Discord and website links, in a new tab, on the Start, select and creator screens', async () => {
    const r = await rig();
    const check = (): void => {
      const byText = new Map(dsLinks(r).map((a) => [a.textContent || a.getAttribute('aria-label'), a])); // Discord is an icon link: its name is the aria-label
      for (const [label, href] of [[HEADER_COPY.website, HEADER_COPY.websiteHref], [HEADER_COPY.discord, HEADER_COPY.discordHref]] as const) {
        const a = byText.get(label)!;
        expect(a.getAttribute('href')).toBe(href);
        expect(a.getAttribute('target')).toBe('_blank');
        expect(a.getAttribute('rel')).toBe('noopener noreferrer');
      }
    };
    check();
    await r.signIn();
    check();
    r.door.show('creator');
    check();
    expect(HEADER_COPY.discordHref).toBe('https://discord.gg/p2h3yca4BD');
    expect(HEADER_COPY.websiteHref).toBe('https://acdreamweave.com');
  });
});

describe('Game files after sign-in', () => {
  it('is not offered before sign-in, and is offered next to the files status once signed in', async () => {
    const r = await rig();
    expect(filesEntry(r)).toBeNull();
    await r.signIn();
    expect(filesEntry(r).textContent).toBe(HEADER_COPY.manageFiles);
    r.door.markFilesReady();
    expect(r.q('.dwfd-header-right').textContent).toContain(HEADER_COPY.filesReadyChip);
    expect(r.q('.dwfd-header-right').textContent).toContain(HEADER_COPY.manageFiles);
  });

  it('opens the files panel without signing out, and Back returns to the same character screen', async () => {
    const r = await rig();
    await r.signIn();
    r.q<HTMLButtonElement>('.dwfs-card[data-guid="2"]').click(); // pick the second character
    const before = r.q('.dwfs');
    filesEntry(r).click();
    expect(r.door.state().filesPanel).toBe(true);
    expect(r.door.state().session?.username).toBe('lanternrunner');
    expect(r.q('.dwfd-files-screen')).not.toBeNull();
    expect(r.q('.dwfd-files-screen .dwfd-option')).not.toBeNull(); // the real dat-management UI (choose state)
    // A modal over the view: the view stays mounted and visible behind it, the page is inert, the dialog is labelled.
    expect((r.q('.dwfs') as HTMLElement).style.display).toBe('');
    expect(r.q('.dwfd-page').hasAttribute('inert')).toBe(true);
    expect(r.q('.dwfd-files-screen').getAttribute('role')).toBe('dialog');
    expect(r.q('.dwfd-files-screen').getAttribute('aria-modal')).toBe('true');
    expect(filesEntry(r).getAttribute('aria-pressed')).toBe('true');
    [...r.qa<HTMLButtonElement>('.dwfd-files-screen button')].find((b) => b.textContent === HEADER_COPY.backFromFiles)!.click();
    expect(r.door.state().filesPanel).toBe(false);
    expect(r.q('.dwfd-files-screen')).toBeNull();
    expect(r.q('.dwfs')).toBe(before); // the same mounted view, not rebuilt
    expect(r.q('.dwfd-page').hasAttribute('inert')).toBe(false);
    expect((r.q('.dwfs') as HTMLElement).style.display).toBe('');
    expect(r.q('.dwfs-card[data-guid="2"]').getAttribute('aria-checked')).toBe('true'); // selection kept
    expect(r.door.state().view).toBe('character');
  });

  it('the header entry toggles; the same screen shows Use different files when ready, and sign out closes it', async () => {
    const r = await rig();
    await r.signIn();
    r.door.markFilesReady();
    filesEntry(r).click();
    expect(r.q('.dwfd-files-screen .dwfd-ready-title')).not.toBeNull();
    filesEntry(r).click();
    expect(r.q('.dwfd-files-screen')).toBeNull();
    filesEntry(r).click();
    r.qa<HTMLButtonElement>('.dwfd-header .dwfd-linkbtn').find((b) => b.textContent === HEADER_COPY.signOut)!.click();
    expect(r.door.state().filesPanel).toBe(false);
    expect(r.door.state().view).toBe('start');
    expect(r.q('.dwfd-files-screen')).toBeNull();
    await r.signIn();
    expect(r.q('.dwfd-files-screen')).toBeNull(); // signing in again does not reopen it
  });

  it('works from the creator screen too, and Back returns to the creator view', async () => {
    const r = await rig();
    await r.signIn();
    r.door.show('creator');
    filesEntry(r).click();
    expect(r.q('.dwfd-files-screen')).not.toBeNull();
    r.qa<HTMLButtonElement>('.dwfd-files-screen button').find((b) => b.textContent === HEADER_COPY.backFromFiles)!.click();
    expect(r.door.state().view).toBe('creator');
  });
});

describe('Play at the top of the character list', () => {
  it('sits in the list column above the character cards, and keeps its disabled / waiting / Cancel states', async () => {
    const r = await rig();
    await r.signIn();
    const list = r.q('.dwfs-list');
    const box = r.q('.dwfs-playbox');
    expect(box.parentElement).toBe(list);
    expect(list.firstElementChild).toBe(box);
    expect(box.compareDocumentPosition(r.q('.dwfs-cards')) & 4).toBe(4); // the cards FOLLOW the play box
    expect(r.q('.dwfs-stage').contains(box)).toBe(false);
    const play = r.q<HTMLButtonElement>('.dwfs-play');
    expect(play.textContent).toBe(fill(SELECT_COPY.play, { name: 'Aerin' }));
    play.click(); // files not ready: waiting
    expect(r.door.state().play?.phase).toBe('waiting');
    expect(play.disabled).toBe(true);
    expect(r.q('.dwfs-live').textContent).toBe(SELECT_COPY.waitingForFiles);
    const cancel = r.qa<HTMLButtonElement>('.dwfs-wait button').find((b) => b.textContent === SELECT_COPY.cancelWait)!;
    expect(cancel.hidden).toBe(false);
    cancel.click();
    expect(r.door.state().play).toBeNull();
  });
});

describe('Choose game folder (the Start screen and the Game files screen)', () => {
  const folderBtn = (r: Rig) => r.qa<HTMLButtonElement>('.dwfd-option button').find((b) => b.textContent === START_COPY.chooseFolderButton)!;
  const filesBtn = (r: Rig) => r.qa<HTMLButtonElement>('.dwfd-option button').find((b) => b.textContent === START_COPY.copyFilesButton)!;

  it('offers the folder first and the individual files as the secondary option', async () => {
    const r = await rig();
    expect(folderBtn(r)).toBeDefined();
    expect(filesBtn(r).textContent).toBe('Copy files');
    expect(r.q('input[webkitdirectory]')).not.toBeNull();
  });

  it('a folder with all three is bound in one step: no copy is started and the files are ready', async () => {
    const three = NAMES.map((n) => new File(['x'], n));
    const route = passingRoute();
    const r = await rig({ pickFolder: async () => picked(three), route });
    folderBtn(r).click();
    await ticks();
    expect(r.client.start).not.toHaveBeenCalled();
    expect(route.saved).toHaveLength(1);
    expect(r.door.state().files.kind).toBe('ready');
  });

  it('a folder missing files names them on screen and imports nothing; the player can pick again', async () => {
    const r = await rig({ pickFolder: async () => ({ kind: 'missing', missing: ['client_cell_1.dat'] }) });
    folderBtn(r).click();
    await ticks();
    expect(r.client.start).not.toHaveBeenCalled();
    expect(r.text()).toContain(fill(TODO_COPY.folderMissing, { names: 'client_cell_1.dat' }));
    expect(folderBtn(r)).toBeDefined();
  });

  it('without a directory picker, the folder input opens, and its list is filtered to the three names', async () => {
    const route = passingRoute();
    const r = await rig({ pickFolder: async () => ({ kind: 'unsupported' }), route });
    const input = r.q<HTMLInputElement>('input[webkitdirectory]');
    const clicked = vi.fn();
    input.click = clicked;
    folderBtn(r).click();
    await ticks();
    expect(clicked).toHaveBeenCalledTimes(1);
    const list = [...NAMES.map((n) => fileAt(`Game/${n}`)), fileAt('Game/other.bin')];
    Object.defineProperty(input, 'files', { value: list, configurable: true });
    input.dispatchEvent(new r.win.Event('change', { bubbles: true }));
    await ticks();
    // The list has no storable handle: a session-only binding over exactly the three names, nothing saved, nothing copied.
    expect(r.client.start).not.toHaveBeenCalled();
    expect(route.saved).toHaveLength(0);
    expect(route.session).toHaveLength(1);
    expect(r.door.state().files.kind).toBe('ready');
  });

  it('works from the Game files screen after sign-in, too', async () => {
    const three = NAMES.map((n) => new File(['x'], n));
    const route = passingRoute();
    const r = await rig({ pickFolder: async () => picked(three), route });
    await r.signIn();
    filesEntry(r).click();
    r.qa<HTMLButtonElement>('.dwfd-files-screen .dwfd-option button').find((b) => b.textContent === START_COPY.chooseFolderButton)!.click();
    await ticks();
    expect(r.client.start).not.toHaveBeenCalled();
    expect(route.saved).toHaveLength(1);
  });
});

// -- round 3 review: scan bounds, duplicates, focus, in-place header ---------------------------------------------

/** A directory whose entries come from a generator, counting how many were pulled. */
function countingDir(name: string, gen: () => Iterable<{ kind: 'file' | 'directory'; name: string; getFile?: () => Promise<File>; values?: unknown }>, pulled: { n: number }): unknown {
  return { kind: 'directory', name, async *values() { for (const e of gen()) { pulled.n++; yield e; } } };
}
const fileEntry = (n: string) => ({ kind: 'file' as const, name: n, getFile: async () => new File(['x'], n) });

describe('the scan is bounded', () => {
  it('a folder with the three files then 10^6 more entries is bounded by the budget, and not chosen silently', async () => {
    const pulled = { n: 0 };
    const gen = function* () { for (const n of NAMES) yield fileEntry(n); for (let i = 0; i < 1_000_000; i++) yield fileEntry(`junk${i}.bin`); };
    const r = await pickGameFolder({ showDirectoryPicker: async () => countingDir('Root', gen, pulled) });
    expect(r).toEqual({ kind: 'missing', missing: [], truncated: true });
    expect(pulled.n).toBeLessThanOrEqual(ENTRY_BUDGET + 1);
  });

  it('a case-variant duplicate in the SAME folder is caught (the folder is listed to its end)', async () => {
    const root = { kind: 'directory', name: 'Root', async *values() { yield fileEntry('client_portal.dat'); yield fileEntry('client_cell_1.dat'); yield fileEntry('client_local_English.dat'); yield fileEntry('Client_Portal.DAT'); } };
    expect(await pickGameFolder({ showDirectoryPicker: async () => root })).toEqual({ kind: 'duplicate', name: 'client_portal.dat', folders: ['Root', 'Root'] });
  });

  it('cut by the budget with unscanned folders at the best depth: not chosen silently; the same tree uncut is chosen', async () => {
    const tree = (): unknown => ({ kind: 'directory', name: 'Root', async *values() {
      yield { kind: 'directory', name: 'a', async *values() { for (const n of NAMES) yield fileEntry(n); } };
      yield { kind: 'directory', name: 'b', async *values() { yield fileEntry('readme.txt'); } };
    } });
    expect(await pickGameFolder({ showDirectoryPicker: async () => tree() }, { entryBudget: 5 })).toEqual({ kind: 'missing', missing: [], truncated: true });
    expect((await pickGameFolder({ showDirectoryPicker: async () => tree() }, { entryBudget: 100 })).kind).toBe('files');
  });

  it('a listing that never answers is given up by the timer (the scan ends, the timer is cleared)', async () => {
    const hung = { kind: 'directory', name: 'Root', values() { return { [Symbol.asyncIterator]() { return { next: () => new Promise<never>(() => undefined) }; } }; } };
    const timers: Array<{ fn: () => void; ms: number }> = [];
    const cleared: unknown[] = [];
    const p = pickGameFolder({ showDirectoryPicker: async () => hung }, { setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimer: (t) => { cleared.push(t); } });
    await ticks();
    expect(timers).toHaveLength(1);
    expect(timers[0].ms).toBeGreaterThan(5000); // deadline plus slack
    timers[0].fn();
    expect(await p).toEqual({ kind: 'missing', missing: NAMES, truncated: true });
    expect(cleared).toEqual([1]);
  });

  it('a scan that finishes clears its timer', async () => {
    const cleared: unknown[] = [];
    await pickGameFolder(winWith({ 'client_portal.dat': 'a' }, []), { setTimer: () => 7, clearTimer: (t) => { cleared.push(t); } });
    expect(cleared).toEqual([7]);
  });

  it(`gives up at ${ENTRY_BUDGET} entries when the files are not there`, async () => {
    const pulled = { n: 0 };
    const gen = function* () { for (let i = 0; i < 1_000_000; i++) yield fileEntry(`junk${i}.bin`); };
    const r = await pickGameFolder({ showDirectoryPicker: async () => countingDir('Root', gen, pulled) });
    expect(r).toEqual({ kind: 'missing', missing: NAMES, truncated: true });
    expect(pulled.n).toBeLessThanOrEqual(ENTRY_BUDGET + 1);
  });

  it('gives up at the deadline (an injected clock)', async () => {
    const pulled = { n: 0 };
    let t = 0;
    const gen = function* () { for (let i = 0; i < 1_000_000; i++) yield fileEntry(`junk${i}.bin`); };
    const r = await pickGameFolder({ showDirectoryPicker: async () => countingDir('Root', gen, pulled) }, { now: () => (t += 1000) });
    expect(r).toMatchObject({ kind: 'missing', truncated: true });
    expect(pulled.n).toBeLessThan(10);
  });

  it('reports the scan start to the caller after the folder is chosen', async () => {
    const onScan = vi.fn();
    await pickGameFolder(winWith({}, []), { onScan });
    expect(onScan).toHaveBeenCalledTimes(1);
    await pickGameFolder({ showDirectoryPicker: async () => { throw Object.assign(new Error('x'), { name: 'AbortError' }); } }, { onScan });
    expect(onScan).toHaveBeenCalledTimes(1); // a cancelled dialog never started a scan
  });
});

describe('unreadable subfolders and duplicates', () => {
  const bad = { kind: 'directory', name: 'locked', values() { return { [Symbol.asyncIterator]() { return { next: async () => { throw new Error('denied'); } }; } }; } };
  it('skips an unreadable subfolder: two found, the rest missing', async () => {
    const root = { kind: 'directory', name: 'Root', async *values() { yield fileEntry('client_portal.dat'); yield fileEntry('client_cell_1.dat'); yield bad; } };
    expect(await pickGameFolder({ showDirectoryPicker: async () => root })).toEqual({ kind: 'missing', missing: ['client_local_English.dat'] });
  });
  it('an unreadable chosen folder is a failure', async () => {
    expect(await pickGameFolder({ showDirectoryPicker: async () => bad })).toEqual({ kind: 'failed' });
  });
  it('a name twice at its best depth is an error naming the folders, in name order', async () => {
    const opened: string[] = [];
    const r = await pickGameFolder(winWith({ zeta: { 'client_portal.dat': 'z' }, alpha: { 'client_portal.dat': 'a' }, 'client_cell_1.dat': 'c', 'client_local_English.dat': 'l' }, opened));
    expect(r).toEqual({ kind: 'duplicate', name: 'client_portal.dat', folders: ['Root/alpha', 'Root/zeta'] });
    expect(opened).toEqual([]); // nothing was opened
  });
  it('a shallower copy beats a deeper one without complaint; the list fallback follows the same rule', () => {
    const ok = pickFromFolderList([fileAt('G/client_portal.dat'), fileAt('G/old/client_portal.dat'), fileAt('G/client_cell_1.dat'), fileAt('G/client_local_English.dat')]);
    expect(ok.kind).toBe('files');
    expect(pickFromFolderList([fileAt('G/b/client_portal.dat'), fileAt('G/a/client_portal.dat')])).toEqual({ kind: 'duplicate', name: 'client_portal.dat', folders: ['G/a', 'G/b'] });
  });
});

describe('the panel: scanning, errors, folder input', () => {
  const folderBtn = (r: Rig) => r.qa<HTMLButtonElement>('.dwfd-option button').find((b) => b.textContent === START_COPY.chooseFolderButton)!;
  const filesBtn = (r: Rig) => r.qa<HTMLButtonElement>('.dwfd-option button').find((b) => b.textContent === START_COPY.copyFilesButton)!;

  it('while scanning both choose buttons are disabled and a "looking" line shows; both clear afterwards', async () => {
    let release!: (p: FolderPick) => void;
    let scanStarted!: () => void;
    const r = await rig({ pickFolder: ((o: { onScan(): void }) => new Promise<FolderPick>((res) => { release = res; scanStarted = o.onScan; })) as never });
    folderBtn(r).click();
    scanStarted();
    expect(folderBtn(r).disabled).toBe(true);
    expect(filesBtn(r).disabled).toBe(true);
    expect(r.text()).toContain(TODO_COPY.folderScanning);
    expect(r.q<HTMLElement>('.dwfd-scanning').hidden).toBe(false);
    release({ kind: 'missing', missing: ['client_portal.dat'] });
    await ticks();
    expect(folderBtn(r).disabled).toBe(false);
    expect(filesBtn(r).disabled).toBe(false);
    expect(r.q<HTMLElement>('.dwfd-scanning').hidden).toBe(true);
  });

  it('the Game files screen shows the folder-missing, failed, duplicate and too-big errors', async () => {
    const cases: Array<[FolderPick, string]> = [
      [{ kind: 'missing', missing: ['client_cell_1.dat', 'client_portal.dat'] }, fill(TODO_COPY.folderMissing, { names: 'client_cell_1.dat, client_portal.dat' })],
      [{ kind: 'failed' }, TODO_COPY.folderFailed],
      [{ kind: 'duplicate', name: 'client_portal.dat', folders: ['A/x', 'A/y'] }, fill(TODO_COPY.folderDuplicate, { name: 'client_portal.dat', folders: 'A/x, A/y' })],
      [{ kind: 'missing', missing: ['client_portal.dat'], truncated: true }, TODO_COPY.folderTooBig],
    ];
    for (const [pick, expected] of cases) {
      const r = await rig({ pickFolder: async () => pick });
      await r.signIn();
      filesEntry(r).click();
      r.qa<HTMLButtonElement>('.dwfd-files-screen .dwfd-option button').find((b) => b.textContent === START_COPY.chooseFolderButton)!.click();
      await ticks();
      expect(r.q('.dwfd-files-screen').textContent).toContain(expected);
      expect(r.client.start).not.toHaveBeenCalled();
    }
  });

  it('an empty list from the folder input says the folder had no files; the input is reset after each change', async () => {
    const r = await rig({ pickFolder: async () => ({ kind: 'unsupported' }) });
    const input = r.q<HTMLInputElement>('input[webkitdirectory]');
    Object.defineProperty(input, 'files', { value: [], configurable: true });
    input.dispatchEvent(new r.win.Event('change', { bubbles: true }));
    await ticks();
    expect(r.text()).toContain(TODO_COPY.folderEmpty);
    expect(r.client.start).not.toHaveBeenCalled();
  });
});

describe('focus, Escape and the header while the panel opens and closes', () => {
  it('opening focuses the screen; Back and Escape close it and focus the header entry', async () => {
    const r = await rig();
    await r.signIn();
    filesEntry(r).click();
    expect(r.doc.activeElement).toBe(r.q('.dwfd-files-screen'));
    expect(r.q('.dwfd-files-screen').getAttribute('tabindex')).toBe('-1');
    r.qa<HTMLButtonElement>('.dwfd-files-screen button').find((b) => b.textContent === HEADER_COPY.backFromFiles)!.click();
    expect(r.q('.dwfd-files-screen')).toBeNull();
    expect(r.doc.activeElement).toBe(filesEntry(r));

    filesEntry(r).click();
    expect(r.doc.activeElement).toBe(r.q('.dwfd-files-screen'));
    r.q('.dwfd-files-screen').dispatchEvent(new r.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(r.door.state().filesPanel).toBe(false);
    expect(r.q('.dwfd-files-screen')).toBeNull();
    expect(r.doc.activeElement).toBe(filesEntry(r));
  });

  it('Escape does nothing while the panel is closed, and other keys do not close it; keys still never reach the page', async () => {
    const r = await rig();
    await r.signIn();
    const seen = vi.fn();
    r.doc.addEventListener('keydown', seen);
    r.q('.dwfs').dispatchEvent(new r.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(r.door.state().filesPanel).toBeFalsy();
    filesEntry(r).click();
    r.q('.dwfd-files-screen').dispatchEvent(new r.win.KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true }));
    expect(r.door.state().filesPanel).toBe(true);
    r.q('.dwfd-files-screen').dispatchEvent(new r.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(seen).not.toHaveBeenCalled();
  });

  it('opening and closing does not rebuild the header; progress patches the chip in place', async () => {
    let listener: ((p: unknown) => void) | null = null;
    const client = { ...fakeClient(), start: vi.fn(() => new Promise(() => undefined)), onProgress: (cb: (p: unknown) => void) => { listener = cb; return () => undefined; } };
    const r = await rig({ client: client as never });
    await r.signIn();
    const header = r.q('.dwfd-header');
    const entry = filesEntry(r);
    filesEntry(r).click();
    expect(r.q('.dwfd-header')).toBe(header);
    expect(filesEntry(r)).toBe(entry);
    expect(entry.getAttribute('aria-pressed')).toBe('true');
    // start a download from the panel and feed progress
    const consent = r.q<HTMLInputElement>('.dwfd-files-screen .dwfd-option[data-primary] input');
    consent.checked = true;
    consent.dispatchEvent(new r.win.Event('change', { bubbles: true }));
    r.q<HTMLButtonElement>('.dwfd-files-screen .dwfd-option[data-primary] button').click();
    await ticks();
    const progress = (done: number) => ({ source: 'mega', status: 'downloading', bytesDone: done, bytesTotal: 100, perFile: [], rateBps: 0, etaSeconds: 30, networkBytes: 0, resumedBytes: 0 });
    listener!(progress(10));
    const chip = r.q('.dwfd-chip');
    const sameHeader = r.q('.dwfd-header');
    expect(chip.textContent).toContain('10%');
    expect(chip.textContent).not.toContain(HEADER_COPY.filesChip); // status only: the word is the button beside it
    listener!(progress(55));
    expect(r.q('.dwfd-chip')).toBe(chip);
    expect(r.q('.dwfd-header')).toBe(sameHeader);
    expect(chip.textContent).toContain('55%');
    expect((r.q('.dwfd-chip-fill') as HTMLElement).style.width).toBe('55%');
    expect(r.q('.dwfd-chip-bar').getAttribute('aria-valuenow')).toBe('55');
    expect(filesEntry(r).textContent).toBe(HEADER_COPY.manageFiles);
  });

  it('the mark is decorative: hidden from assistive tech, no role or label', async () => {
    const r = await rig();
    const svg = r.q('.dwfd-brand svg');
    expect(svg.getAttribute('aria-hidden')).toBe('true');
    expect(svg.getAttribute('role')).toBeNull();
    expect(svg.getAttribute('aria-label')).toBeNull();
  });
});

describe('Play and the Game files screen', () => {
  it('clearing the files while signed in re-gates Play', async () => {
    const r = await rig();
    await r.signIn();
    r.door.markFilesReady();
    filesEntry(r).click();
    r.qa<HTMLButtonElement>('.dwfd-files-screen button').find((b) => b.textContent === START_COPY.useDifferent)!.click();
    expect(r.door.state().files.kind).toBe('choose');
    r.qa<HTMLButtonElement>('.dwfd-files-screen button').find((b) => b.textContent === HEADER_COPY.backFromFiles)!.click();
    r.q<HTMLButtonElement>('.dwfs-play').click();
    expect(r.door.state().play?.phase).toBe('waiting'); // not handed off
  });

  it('a waiting Play with nothing on its way offers a link that opens the Game files screen; Play stays waiting', async () => {
    const r = await rig();
    await r.signIn();
    r.q<HTMLButtonElement>('.dwfs-play').click();
    const link = r.qa<HTMLButtonElement>('.dwfs-wait button').find((b) => b.textContent === SELECT_COPY.openFiles)!;
    expect(link.hidden).toBe(false);
    link.click();
    expect(r.q('.dwfd-files-screen')).not.toBeNull();
    expect(r.door.state().play?.phase).toBe('waiting');
    r.door.markFilesReady(); // files arrive while the screen is open: Play fires
    expect(r.door.state().play?.phase).toBe('handed');
    expect(r.q('.dwfd-files-screen')).toBeNull();
  });

  it('the link is hidden when not waiting, and while a download is running', async () => {
    const client = { ...fakeClient(), start: vi.fn(() => new Promise(() => undefined)) };
    const r = await rig({ client: client as never });
    await r.signIn();
    const link = () => r.qa<HTMLButtonElement>('.dwfs-wait button').find((b) => b.textContent === SELECT_COPY.openFiles)!;
    expect(link().hidden).toBe(true);
    r.q<HTMLButtonElement>('.dwfs-play').click();
    expect(link().hidden).toBe(false);
    filesEntry(r).click();
    const consent = r.q<HTMLInputElement>('.dwfd-files-screen .dwfd-option[data-primary] input');
    consent.checked = true;
    consent.dispatchEvent(new r.win.Event('change', { bubbles: true }));
    r.q<HTMLButtonElement>('.dwfd-files-screen .dwfd-option[data-primary] button').click();
    await ticks();
    expect(link().hidden).toBe(true);
  });

  it('creator in-progress edits survive opening and closing the panel (the view is hidden, not rebuilt)', async () => {
    const r = await rig();
    await r.signIn();
    let built = 0; let disposed = 0;
    r.door.setView('creator', ({ doc }) => {
      built++;
      const el = doc.createElement('div'); el.id = 'fake-creator';
      const input = doc.createElement('input'); input.id = 'fake-name'; el.append(input);
      return { el, update: () => undefined, dispose: () => { disposed++; } };
    });
    r.door.show('creator');
    const input = r.doc.getElementById('fake-name') as HTMLInputElement;
    input.value = 'Half typed';
    filesEntry(r).click();
    expect(r.doc.querySelector('.dwfd-page')!.hasAttribute('inert')).toBe(true); // the view stays visible behind the modal, inert
    r.qa<HTMLButtonElement>('.dwfd-files-screen button').find((b) => b.textContent === HEADER_COPY.backFromFiles)!.click();
    expect(r.doc.getElementById('fake-name')).toBe(input);
    expect(input.value).toBe('Half typed');
    expect(built).toBe(1);
    expect(disposed).toBe(0);
    expect(r.door.state().view).toBe('creator');
  });
});
