/**
 * DreamWeave front door, step 5: the hand-off to the game engine (frontdoor/handoff.ts) and the door API it drives
 * (suspend / resume / refresh / idle in frontDoor.ts), plus bootEntry.ts attaching the mounted door.
 *
 * main.ts is not importable in a test, so the engine side is a fake that makes the calls main.ts makes, in its order:
 * runLauncher -> takeLogin -> (connect) -> characterList -> autoEnter -> worldEntered; logout / Exit Game / a refusal
 * -> leaving -> runLauncher -> takeLogin again. main.ts's decisions at each hook are handoff.ts's pure `hook*`
 * functions, tested directly. Time is a manual clock throughout (ACE's termination window is 3 s of it).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import type { HeadlessListOptions, ListOutcome } from '../packages/renderer/src/dreamweave/onboarding/headlessSession.js';
import { createFrontDoor, SESSION_WATCHDOG_MS, type FrontDoor } from '../packages/renderer/src/dreamweave/frontdoor/frontDoor.js';
import {
  ACE_RELEASE_MS, FrontDoorHandoff, hookDropSessionEvent, hookLogOffLeaves, hookPreWorldFailureToDoor, hookSkipsDoor,
  type EngineSlot, type HandoffDoor, type HandoffLogin,
} from '../packages/renderer/src/dreamweave/frontdoor/handoff.js';
import { HANDOFF_COPY, SELECT_COPY } from '../packages/renderer/src/dreamweave/frontdoor/copy.js';
import type { LookPreviewLike } from '../packages/renderer/src/dreamweave/frontdoor/select/selectView.js';
import type { FilesClientLike } from '../packages/renderer/src/dreamweave/frontdoor/filesFlow.js';
import type { CharacterSlot, Session } from '../packages/renderer/src/dreamweave/frontdoor/state.js';
import { dreamweaveBootGate } from '../packages/renderer/src/dreamweave/files/bootEntry.js';
import { emptyState, type DatFileStateV1, type DatStateV1 } from '../packages/renderer/src/dreamweave/files/state.js';
import { DAT_FILE_NAMES, DAT_PINS, type DatRole } from '../packages/renderer/src/dreamweave/files/pins.js';
import { resetEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { isFrontDoorActive, resetReturnWiring } from '../packages/renderer/src/dreamweave/return/wiring.js';

afterEach(() => { resetReturnWiring(); resetEdition(); vi.restoreAllMocks(); });

const AERIN = 1342177281;
const TALMOR = 1342177282;
const GONE = 1342177291;
const tick = () => new Promise<void>((r) => setTimeout(r, 0));
const ticks = async (n = 8) => { for (let i = 0; i < n; i++) await tick(); };

/** A manual clock: `advance` moves time and runs every timer that falls due, in order. */
function fakeClock() {
  let t = 0;
  let next = 1;
  const timers = new Map<number, { fn: () => void; at: number }>();
  const c = {
    now: () => t,
    setTimer: (fn: () => void, ms: number) => { const id = next++; timers.set(id, { fn, at: t + ms }); return id; },
    clearTimer: (id: unknown) => { timers.delete(id as number); },
    sleep: (ms: number) => new Promise<void>((r) => { c.setTimer(r, ms); }),
    async advance(ms: number) {
      const end = t + ms;
      for (;;) {
        await ticks(4);
        const due = [...timers].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        t = Math.max(t, due[1].at);
        due[1].fn();
      }
      t = end;
      await ticks(4);
    },
    pending: () => timers.size,
  };
  return c;
}

class FakeDoor implements HandoffDoor {
  calls: string[] = [];
  resumes: Array<string | null> = [];
  idleGate: Promise<void> = Promise.resolve();
  suspend() { this.calls.push('suspend'); }
  resume(o: { notice: string | null }) { this.calls.push('resume'); this.resumes.push(o.notice); }
  async refresh() { this.calls.push('refresh'); }
  idle() { return this.idleGate; }
  dispose() { this.calls.push('dispose'); }
}

const session = (over: Partial<Session> = {}): Session => ({ username: 'lanternrunner', password: 'hunter2hunter2', accountName: 'lanternrunner', characters: [], slotCount: 11, likelyCreated: false, notice: null, ...over });
const slotOf = (guid: number, name: string): CharacterSlot => ({ guid, name, deleted: false });
const ENGINE_LIST: EngineSlot[] = [{ id: String(AERIN), name: 'Aerin Vale', deleteTime: 0 }, { id: String(TALMOR), name: "Tal'mor", deleteTime: 0 }, { id: String(GONE), name: 'Old Hero', deleteTime: 1800000000 }];

function rig(o: { timeout?: number } = {}) {
  const clock = fakeClock();
  const h = new FrontDoorHandoff({ setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, enterTimeoutMs: o.timeout ?? 100_000 });
  const door = new FakeDoor();
  const aborts: string[] = [];
  h.onAbort((m) => aborts.push(m));
  return { h, door, clock, aborts };
}
/** takeLogin, recording the login when (and if) it resolves. */
function ask(h: FrontDoorHandoff): { got: HandoffLogin | null } {
  const r = { got: null as HandoffLogin | null };
  void h.takeLogin()!.then((l) => { r.got = l; });
  return r;
}
/** Play -> login -> list -> world, then the leave main.ts makes on a logout. */
async function inWorld(o: { timeout?: number } = {}) {
  const r = rig(o);
  r.h.attach(r.door);
  r.h.onPlay(slotOf(TALMOR, "Tal'mor"), session());
  const a = ask(r.h);
  await r.clock.advance(0);
  expect(a.got).not.toBeNull();
  r.h.characterList(ENGINE_LIST, { resuming: false });
  r.h.worldEntered();
  r.door.calls.length = 0;
  return r;
}

// -------------------------------------------------------------------------
describe('the hand-off controller: Play to the world', () => {
  it('Play before the engine asks: takeLogin resolves with the session credentials and the chosen guid (first boot: no wait)', async () => {
    const { h, door, clock } = rig();
    h.attach(door);
    h.onPlay(slotOf(TALMOR, "Tal'mor"), session());
    expect(h.state()).toBe('pending');
    const a = ask(h);
    await clock.advance(0);
    expect(a.got).toEqual({ username: 'lanternrunner', password: 'hunter2hunter2', guid: TALMOR, name: "Tal'mor" });
    expect(h.state()).toBe('connecting');
    expect(h.preWorld()).toBe(true);
    expect(door.calls).toEqual([]); // first boot: the door is already up, nothing to resume
  });

  it('the engine asks first: takeLogin waits for Play', async () => {
    const { h, door, clock } = rig();
    h.attach(door);
    const a = ask(h);
    await clock.advance(5000);
    expect(a.got).toBeNull();
    h.onPlay(slotOf(AERIN, 'Aerin Vale'), session());
    await clock.advance(0);
    expect(a.got).toMatchObject({ guid: AERIN, username: 'lanternrunner' });
  });

  it('the CharacterList enters the chosen character by guid; a list again before the world (a resume of a drop) enters it again', async () => {
    const { h, door, clock } = rig();
    h.attach(door);
    h.onPlay(slotOf(TALMOR, "Tal'mor"), session());
    ask(h);
    await clock.advance(0);
    expect(h.characterList(ENGINE_LIST, { resuming: false })).toEqual({ kind: 'enter', slot: ENGINE_LIST[1] });
    expect(h.state()).toBe('entering');
    expect(h.characterList(ENGINE_LIST, { resuming: true })).toEqual({ kind: 'enter', slot: ENGINE_LIST[1] });
    h.worldEntered();
    expect(door.calls).toEqual(['suspend']);
    expect(h.preWorld()).toBe(false);
  });

  it('while entering, a list that is not the engine\'s resume is dropped (no second enter)', async () => {
    const { h, door, clock } = rig();
    h.attach(door);
    h.onPlay(slotOf(TALMOR, "Tal'mor"), session());
    ask(h);
    await clock.advance(0);
    h.characterList(ENGINE_LIST, { resuming: false });
    expect(h.characterList(ENGINE_LIST, { resuming: false })).toEqual({ kind: 'ignore' });
    expect(h.state()).toBe('entering');
  });

  it('a late game start with no enter of ours under way never hides the door (door up, pending, or after an abort)', async () => {
    const { h, door, clock } = rig();
    h.attach(door);
    h.worldEntered(); // door phase
    expect(door.calls).toEqual([]);
    expect(h.state()).toBe('door');
    h.onPlay(slotOf(TALMOR, "Tal'mor"), session());
    h.worldEntered(); // pending
    expect(door.calls).toEqual([]);
    ask(h);
    await clock.advance(0);
    h.characterList(ENGINE_LIST, { resuming: false });
    h.leaving('refused'); // aborted while entering
    ask(h);
    h.worldEntered(); // the engine's startGame arriving late
    expect(door.calls).toEqual(['resume']);
    expect(h.state()).toBe('door');
    expect(h.holdsScreen()).toBe(true);
  });

  it('no double hand-off: a second Play while one is pending or under way is ignored', async () => {
    const { h, door, clock } = rig();
    h.attach(door);
    h.onPlay(slotOf(TALMOR, "Tal'mor"), session());
    h.onPlay(slotOf(AERIN, 'Aerin Vale'), session({ username: 'other' }));
    const a = ask(h);
    await clock.advance(0);
    expect(a.got).toMatchObject({ guid: TALMOR, username: 'lanternrunner' });
    h.onPlay(slotOf(AERIN, 'Aerin Vale'), session());
    expect(h.state()).toBe('connecting');
  });

  it('one ACE session at a time: the login is handed over only once the door is idle', async () => {
    const { h, door, clock } = rig();
    let release!: () => void;
    door.idleGate = new Promise<void>((r) => { release = r; });
    h.attach(door);
    h.onPlay(slotOf(TALMOR, "Tal'mor"), session());
    const a = ask(h);
    await clock.advance(10_000);
    expect(a.got).toBeNull();
    expect(h.state()).toBe('pending');
    release();
    await clock.advance(0);
    expect(a.got).toMatchObject({ guid: TALMOR });
  });
});

describe('the hand-off controller: ACE\'s termination window', () => {
  it('after the engine left, Play is handed over only ACE_RELEASE_MS after the leave', async () => {
    const { h, door, clock } = await inWorld();
    expect(h.leaving()).toBe('door');
    const a = ask(h);
    await clock.advance(100);
    h.onPlay(slotOf(AERIN, 'Aerin Vale'), session());
    await clock.advance(ACE_RELEASE_MS - 200);
    expect(a.got).toBeNull();
    await clock.advance(100);
    expect(a.got).toMatchObject({ guid: AERIN });
    expect(door.calls).not.toContain('refresh'); // Play inside the delay: the re-list never ran
  });

  it('the re-list after a return runs ACE_RELEASE_MS after the leave, only while the door is up (red-first for the uncancelled timer)', async () => {
    const { h, door, clock } = await inWorld();
    h.leaving();
    ask(h);
    expect(door.calls).toEqual(['resume']);
    await clock.advance(ACE_RELEASE_MS - 1);
    expect(door.calls).toEqual(['resume']);
    await clock.advance(1);
    expect(door.calls).toEqual(['resume', 'refresh']);
  });

  it('Play inside the re-list delay cancels the re-list: no headless login beside the engine\'s', async () => {
    const { h, door, clock } = await inWorld();
    h.leaving();
    ask(h);
    await clock.advance(500);
    h.onPlay(slotOf(AERIN, 'Aerin Vale'), session());
    await clock.advance(60_000);
    expect(door.calls).toEqual(['resume']);
    expect(clock.pending()).toBe(1); // only the enter timeout is left
  });

  it('abandon cancels a pending re-list too', async () => {
    const { h, door, clock } = await inWorld();
    h.leaving();
    ask(h);
    h.abandon();
    await clock.advance(60_000);
    expect(door.calls).toEqual(['resume', 'dispose']);
  });
});

describe('the hand-off controller: failures come back to the door', () => {
  it('the chosen character is gone (absent, or pending deletion): missing, with the banner text', async () => {
    for (const guid of [999, GONE]) {
      const { h, door, clock } = rig();
      h.attach(door);
      h.onPlay(slotOf(guid, 'x'), session());
      ask(h);
      await clock.advance(0);
      expect(h.characterList(ENGINE_LIST, { resuming: false })).toEqual({ kind: 'missing', message: HANDOFF_COPY.characterMissing });
    }
  });

  it('a refusal is the banner the door comes back with; a second leave while the door is up is "already" and changes nothing', async () => {
    const { h, door, clock } = rig();
    h.attach(door);
    h.onPlay(slotOf(TALMOR, "Tal'mor"), session());
    ask(h);
    await clock.advance(0);
    expect(h.leaving('The server refused the login.')).toBe('door');
    ask(h);
    expect(door.resumes).toEqual(['The server refused the login.']);
    expect(h.state()).toBe('door');
    expect(h.leaving('A late second refusal')).toBe('already');
    ask(h);
    expect(door.resumes).toEqual(['The server refused the login.']);
    expect(door.calls.filter((c) => c === 'resume')).toHaveLength(1);
  });

  it('the enter timeout is a no-progress timeout: each step of progress restarts it; silence aborts once', async () => {
    const { h, door, clock, aborts } = rig({ timeout: 1000 });
    h.attach(door);
    h.onPlay(slotOf(TALMOR, "Tal'mor"), session());
    ask(h);
    await clock.advance(0);
    await clock.advance(900);
    h.characterList(ENGINE_LIST, { resuming: false }); // progress
    await clock.advance(900);
    h.progress(); // PlayerCreate, say
    await clock.advance(900);
    expect(aborts).toEqual([]);
    await clock.advance(100);
    expect(aborts).toEqual([HANDOFF_COPY.enterTimedOut]);
  });

  it('no abort once the world is up', async () => {
    const { clock, aborts } = await inWorld({ timeout: 1000 });
    await clock.advance(10_000);
    expect(aborts).toEqual([]);
  });

  it('the timeout covers the pending phase too: the door comes back with the banner by itself (no engine session to end)', async () => {
    const { h, door, clock, aborts } = rig({ timeout: 1000 });
    door.idleGate = new Promise<void>(() => undefined); // a headless session that never ends
    h.attach(door);
    h.onPlay(slotOf(TALMOR, "Tal'mor"), session());
    const a = ask(h);
    await clock.advance(1000);
    expect(aborts).toEqual([]);
    expect(door.resumes).toEqual([HANDOFF_COPY.enterTimedOut]);
    expect(h.state()).toBe('door');
    expect(a.got).toBeNull();
  });
});

describe('the hand-off controller: back from the world', () => {
  it('logout and Exit Game: the door resumes on select with no banner, and Play enters again', async () => {
    const { h, door, clock } = await inWorld();
    expect(h.leaving()).toBe('door');
    const a = ask(h);
    expect(door.resumes).toEqual([null]);
    await clock.advance(ACE_RELEASE_MS);
    h.onPlay(slotOf(AERIN, 'Aerin Vale'), session());
    await clock.advance(0);
    expect(a.got).toEqual({ username: 'lanternrunner', password: 'hunter2hunter2', guid: AERIN, name: 'Aerin Vale' });
  });

  it('a list in the world: the engine\'s resume of a listed character is the engine\'s; a gone character or any other list goes to the door', async () => {
    const { h } = await inWorld();
    expect(h.characterList(ENGINE_LIST, { resuming: true })).toBeNull();
    expect(h.characterList(ENGINE_LIST.filter((s) => s.id !== String(TALMOR)), { resuming: true })).toEqual({ kind: 'door' });
    expect(h.characterList(ENGINE_LIST, { resuming: false })).toEqual({ kind: 'door' });
  });

  it('while the door is up a late list is ignored and the door holds the screen', async () => {
    const { h } = await inWorld();
    expect(h.holdsScreen()).toBe(false);
    h.leaving();
    ask(h);
    expect(h.holdsScreen()).toBe(true);
    expect(h.characterList(ENGINE_LIST, { resuming: false })).toEqual({ kind: 'ignore' });
  });
});

describe('main.ts hook decisions (pure)', () => {
  it('door off: every hook leaves main.ts on its old path', () => {
    const { h, aborts } = rig();
    expect(h.inCharge()).toBe(false);
    expect(h.takeLogin()).toBeNull();
    expect(h.characterList(ENGINE_LIST, { resuming: false })).toBeNull();
    expect(h.leaving('refused')).toBe('old');
    expect(hookDropSessionEvent(false, h)).toBe(false);
    expect(hookDropSessionEvent(true, h)).toBe(true); // the launcher's own guard is unchanged
    expect(hookLogOffLeaves(false, h)).toBe(false);
    expect(hookLogOffLeaves(true, h)).toBe(true);
    expect(hookPreWorldFailureToDoor(h)).toBe(false);
    expect(hookSkipsDoor(true, true, h)).toBe(false);
    h.onPlay(slotOf(TALMOR, "Tal'mor"), session());
    h.progress();
    h.worldEntered();
    expect(h.state()).toBe('door');
    expect(aborts).toEqual([]);
  });

  it('door on: session events are dropped only while the door holds the screen; logoff always leaves; pre-world failures go to the door', async () => {
    const { h, door, clock } = rig();
    h.attach(door);
    const at = () => [hookDropSessionEvent(false, h), hookLogOffLeaves(false, h), hookPreWorldFailureToDoor(h)];
    expect(at()).toEqual([true, true, false]); // door
    h.onPlay(slotOf(TALMOR, "Tal'mor"), session());
    expect(at()).toEqual([true, true, false]); // pending
    ask(h);
    await clock.advance(0);
    expect(at()).toEqual([false, true, true]); // connecting
    h.characterList(ENGINE_LIST, { resuming: false });
    expect(at()).toEqual([false, true, true]); // entering
    h.worldEntered();
    expect(at()).toEqual([false, true, false]); // world
    expect(hookSkipsDoor(false, false, h)).toBe(false);
    expect(hookSkipsDoor(false, true, h)).toBe(true);
    expect(hookSkipsDoor(true, false, h)).toBe(true);
  });

  it('abandon (URL login, era reload): the door is disposed and the controller goes inert', () => {
    const { h, door } = rig();
    h.attach(door);
    h.abandon();
    expect(door.calls).toEqual(['dispose']);
    expect(h.takeLogin()).toBeNull();
    expect(h.characterList(ENGINE_LIST, { resuming: false })).toBeNull();
    expect(h.leaving()).toBe('old');
  });
});

// -------------------------------------------------------------------------
// The real door driven by the real controller, on the same manual clock.

class FakeLookPreview implements LookPreviewLike {
  disposed = 0;
  setLook = async (): Promise<void> => undefined;
  rotate = (): void => undefined;
  onStatus = (): (() => void) => () => undefined;
  dispose = (): void => { this.disposed++; };
}
const listed = (): ListOutcome => ({ kind: 'listed', accountName: 'lanternrunner', slotCount: 11, characters: [slotOf(AERIN, 'Aerin Vale'), slotOf(TALMOR, "Tal'mor")], summaries: null });

async function doorRig(o: { gateList?: boolean; hangFrom?: number } = {}) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const win: any = await loadDomWindow({ innerWidth: 1920, innerHeight: 940 });
  const doc = win.document as Document;
  const lists: HeadlessListOptions[] = [];
  const listEnds: number[] = [];
  const listStarts: number[] = [];
  const previews: FakeLookPreview[] = [];
  const clock = fakeClock();
  let releaseList: () => void = () => undefined;
  const listGate = (): Promise<void> => (o.hangFrom !== undefined && lists.length > o.hangFrom ? new Promise<void>(() => undefined)
    : o.gateList && lists.length > 1 ? new Promise<void>((res) => { releaseList = res; }) : Promise.resolve());
  const watchdogs: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const h = new FrontDoorHandoff({ setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now, enterTimeoutMs: 100_000 });
  const door: FrontDoor = createFrontDoor({
    doc,
    clock: { now: clock.now, sleep: clock.sleep },
    watchdog: { set: (fn, ms) => { const w = { fn, ms, cleared: false }; watchdogs.push(w); return w; }, clear: (w) => { (w as { cleared: boolean }).cleared = true; } },
    account: { server: 'dreamweave', bridgeUrl: 'wss://relay.test/relay', welcomeDelayMs: 0, list: async (opts) => { lists.push(opts); listStarts.push(clock.now()); await listGate(); listEnds.push(clock.now()); return listed(); }, save: async () => undefined, getStored: async () => null },
    files: { client: () => ({ start: () => new Promise(() => undefined), cancel: async () => ({ ok: true }), readState: async () => null, onProgress: () => () => undefined }) as unknown as FilesClientLike, pick: async () => [] },
    creator: { loadCatalog: () => new Promise(() => undefined), create: async () => ({ kind: 'error' as const, message: 'unused' }) },
    selectPreview: () => { const p = new FakeLookPreview(); previews.push(p); return p; },
    onPlay: h.onPlay,
  });
  h.attach(door);
  door.markFilesReady();
  await ticks(2);
  const set = (id: string, v: string): void => { const i = doc.getElementById(id) as HTMLInputElement; i.value = v; i.dispatchEvent(new win.Event('input', { bubbles: true })); };
  const signIn = async (): Promise<void> => {
    set('dwfd-acct', 'lanternrunner'); set('dwfd-pw', 'hunter2hunter2');
    doc.querySelector('form')!.dispatchEvent(new win.Event('submit', { cancelable: true, bubbles: true }));
    await ticks(12);
  };
  await signIn();
  const q = <E extends Element = HTMLElement>(sel: string): E => { const e = doc.querySelector<E>(sel); if (!e) throw new Error(`no ${sel}`); return e; };
  const card = (name: string): HTMLButtonElement => [...doc.querySelectorAll<HTMLButtonElement>('.dwfs-card')].find((b) => b.querySelector('.dwfs-card-name')!.textContent === name)!;
  return { win, doc, door, h, clock, lists, listEnds, listStarts, previews, q, card, signIn, watchdogs, releaseList: () => releaseList() };
}

describe('the door\'s ACE session gate (no two sessions of one account ever overlap)', () => {
  it('a re-list right after the sign-in starts only ACE_RELEASE_MS after the sign-in\'s session ended', async () => {
    const r = await doorRig();
    expect(r.listStarts).toEqual([0]);
    await r.clock.advance(500);
    void r.door.refresh();
    await r.clock.advance(ACE_RELEASE_MS - 500 - 1);
    expect(r.listStarts).toEqual([0]);
    await r.clock.advance(1);
    expect(r.listStarts).toEqual([0, ACE_RELEASE_MS]);
  });

  it('sessions run one after another, each ACE_RELEASE_MS after the last ended', async () => {
    const r = await doorRig();
    await r.clock.advance(10_000);
    void r.door.refresh();
    await r.clock.advance(0); // started: a second refresh() is a new session, not the same one (see coalescing below)
    void r.door.refresh();
    await r.clock.advance(0);
    expect(r.listStarts).toEqual([0, 10_000]); // the first waited for nothing (the sign-in ended 10 s ago)
    await r.clock.advance(ACE_RELEASE_MS);
    expect(r.listStarts).toEqual([0, 10_000, 10_000 + ACE_RELEASE_MS]);
  });

  it('after the engine\'s session ends (the door resumes), the next door session waits ACE_RELEASE_MS too', async () => {
    const r = await doorRig();
    await r.clock.advance(20_000);
    r.door.resume({ notice: null, engineEnded: true }); // what takeLogin does on the way back from the world
    void r.door.refresh();
    await r.clock.advance(ACE_RELEASE_MS - 1);
    expect(r.listStarts).toEqual([0]);
    await r.clock.advance(1);
    expect(r.listStarts).toEqual([0, 20_000 + ACE_RELEASE_MS]);
  });
});

describe('the door\'s ACE session gate: sign-out, dispose, coalescing, watchdog', () => {
  it('a re-list still queued when the player signs out never runs (it would log in with the credentials that left)', async () => {
    const r = await doorRig();
    await r.clock.advance(500);
    const p = r.door.refresh(); // queued until 3000
    await r.clock.advance(500);
    r.door.signOut();
    await r.clock.advance(20_000);
    expect(r.listStarts).toEqual([0]);
    await expect(p).resolves.toBeUndefined();
  });

  it('the same for dispose', async () => {
    const r = await doorRig();
    await r.clock.advance(500);
    void r.door.refresh();
    r.door.dispose();
    await r.clock.advance(20_000);
    expect(r.listStarts).toEqual([0]);
  });

  it('a skipped session delays nothing: a sign-in right after the sign-out is not skipped and starts when ACE has released the last real session', async () => {
    const r = await doorRig();
    await r.clock.advance(500);
    void r.door.refresh(); // will be skipped
    await r.clock.advance(500);
    r.door.signOut();
    await r.clock.advance(500);
    await r.signIn(); // at 1500: the sign-in session ended at 0, so it may start at ACE_RELEASE_MS
    await r.clock.advance(ACE_RELEASE_MS);
    expect(r.listStarts).toEqual([0, ACE_RELEASE_MS]);
    expect(r.door.state().session?.username).toBe('lanternrunner');
    expect(r.door.state().view).toBe('character');
  });

  it('two refresh() calls while one is waiting share it: one list starts', async () => {
    const r = await doorRig();
    await r.clock.advance(500);
    const a = r.door.refresh();
    const b = r.door.refresh();
    expect(b).toBe(a);
    await r.clock.advance(ACE_RELEASE_MS);
    expect(r.listStarts).toEqual([0, ACE_RELEASE_MS]);
    const c = r.door.refresh(); // the earlier one has started (and ended): a new one is queued
    expect(c).not.toBe(a);
    await r.clock.advance(ACE_RELEASE_MS);
    expect(r.listStarts).toEqual([0, ACE_RELEASE_MS, 2 * ACE_RELEASE_MS]);
  });

  it('a session that never ends is given up by the watchdog: the caller gets an answer and the queue moves on', async () => {
    const r = await doorRig({ hangFrom: 1 }); // the sign-in answers, every later list hangs
    await r.clock.advance(ACE_RELEASE_MS);
    let settled = false;
    void r.door.refresh().then(() => { settled = true; });
    await r.clock.advance(0);
    expect(r.listStarts).toEqual([0, ACE_RELEASE_MS]);
    const w = r.watchdogs.at(-1)!;
    expect(w.ms).toBe(SESSION_WATCHDOG_MS);
    expect(w.cleared).toBe(false);
    await r.clock.advance(60_000);
    expect(settled).toBe(false);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    w.fn(); // 180 s have passed
    await ticks(6);
    expect(settled).toBe(true);
    void r.door.refresh();
    await r.clock.advance(ACE_RELEASE_MS);
    expect(r.listStarts).toEqual([0, ACE_RELEASE_MS, ACE_RELEASE_MS + 60_000 + ACE_RELEASE_MS]);
    expect(r.watchdogs[0].cleared).toBe(true); // the sign-in's watchdog was disarmed when it ended
  });

  it('the release wait re-checks after waking: an early wake-up never starts a session inside ACE\'s window', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const win: any = await loadDomWindow({ innerWidth: 1920, innerHeight: 940 });
    let t = 0;
    const starts: number[] = [];
    // A sleep that wakes after only half of what was asked.
    const halfClock = { now: () => t, sleep: async (ms: number) => { t += ms / 2; } };
    const door = createFrontDoor({
      doc: win.document, clock: halfClock,
      account: { server: 'dreamweave', bridgeUrl: 'wss://x', welcomeDelayMs: 0, list: async () => { starts.push(t); return listed(); }, save: async () => undefined, getStored: async () => null },
      files: { client: () => ({ start: () => new Promise(() => undefined), cancel: async () => ({ ok: true }), readState: async () => null, onProgress: () => () => undefined }) as unknown as FilesClientLike, pick: async () => [] },
    });
    const set = (id: string, v: string): void => { const i = win.document.getElementById(id) as HTMLInputElement; i.value = v; i.dispatchEvent(new win.Event('input', { bubbles: true })); };
    set('dwfd-acct', 'lanternrunner'); set('dwfd-pw', 'hunter2hunter2');
    win.document.querySelector('form')!.dispatchEvent(new win.Event('submit', { cancelable: true, bubbles: true }));
    await ticks(12);
    await door.refresh();
    expect(starts[0]).toBe(0);
    expect(starts[1]).toBeGreaterThanOrEqual(ACE_RELEASE_MS);
    door.dispose();
  });

  /** A door on a hand-driven clock (`t`), with a list the test controls; signed in at the current `t`. */
  async function bareDoor(list: (n: number) => Promise<ListOutcome>, watchdogs: Array<{ cleared: boolean }> = []) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const win: any = await loadDomWindow({ innerWidth: 1920, innerHeight: 940 });
    const c = { t: 0, starts: [] as number[] };
    let n = 0;
    const door = createFrontDoor({
      doc: win.document, clock: { now: () => c.t, sleep: async (ms: number) => { c.t += ms; } },
      watchdog: { set: () => { const w = { cleared: false }; watchdogs.push(w); return w; }, clear: (w) => { (w as { cleared: boolean }).cleared = true; } },
      // Not async: a throw here is synchronous, as a broken service's would be.
      account: { server: 'dreamweave', bridgeUrl: 'wss://x', welcomeDelayMs: 0, list: (() => { c.starts.push(c.t); return list(n++); }) as never, save: async () => undefined, getStored: async () => null },
      files: { client: () => ({ start: () => new Promise(() => undefined), cancel: async () => ({ ok: true }), readState: async () => null, onProgress: () => () => undefined }) as unknown as FilesClientLike, pick: async () => [] },
    });
    const signIn = async (): Promise<void> => {
      const set = (id: string, v: string): void => { const i = win.document.getElementById(id) as HTMLInputElement; i.value = v; i.dispatchEvent(new win.Event('input', { bubbles: true })); };
      set('dwfd-acct', 'lanternrunner'); set('dwfd-pw', 'hunter2hunter2');
      win.document.querySelector('form')!.dispatchEvent(new win.Event('submit', { cancelable: true, bubbles: true }));
      await ticks(12);
    };
    return { door, c, signIn };
  }

  it('a session whose start throws synchronously leaves no watchdog armed', async () => {
    const watchdogs: Array<{ cleared: boolean }> = [];
    const b = await bareDoor((n) => { if (n > 0) throw new Error('broken service'); return Promise.resolve(listed()); }, watchdogs);
    await b.signIn();
    await b.door.refresh(); // the re-list's start throws; refresh still settles
    await ticks(4);
    expect(b.c.starts).toHaveLength(2);
    expect(watchdogs).toHaveLength(2);
    expect(watchdogs.map((w) => w.cleared)).toEqual([true, true]);
    b.door.dispose();
  });

  it('a wall clock that steps backwards never holds a session longer than one ACE_RELEASE_MS', async () => {
    const b = await bareDoor(() => Promise.resolve(listed()));
    b.c.t = 100_000;
    await b.signIn(); // its session ends at 100 000
    b.c.t = 0; // the clock jumps back
    await b.door.refresh();
    expect(b.c.starts[0]).toBe(100_000);
    expect(b.c.starts[1]).toBe(ACE_RELEASE_MS); // one window from the jump, not 103 000
    b.door.dispose();
  });

  it('a resume with no engine session behind it (the pending timeout) adds no wait', async () => {
    const r = await doorRig();
    await r.clock.advance(20_000);
    r.door.resume({ notice: 'x', engineEnded: false });
    void r.door.refresh();
    await r.clock.advance(0);
    expect(r.listStarts).toEqual([0, 20_000]);
  });
});

describe('the real door with the controller', () => {
  it('Play right after sign-in waits ACE_RELEASE_MS after the sign-in list ended (its session is still terminating on ACE)', async () => {
    const r = await doorRig();
    expect(r.lists).toHaveLength(1);
    await r.clock.advance(1000);
    r.card("Tal'mor").click();
    r.q<HTMLButtonElement>('.dwfs-play').click();
    const a = ask(r.h);
    await r.clock.advance(ACE_RELEASE_MS - 1000 - 1);
    expect(a.got).toBeNull();
    await r.clock.advance(1);
    expect(a.got).toEqual({ username: 'lanternrunner', password: 'hunter2hunter2', guid: TALMOR, name: "Tal'mor" });
  });

  it('Play -> login; the door stays on "Entering Dereth..." (no Sign out) until the world, then hides and disposes its preview', async () => {
    const r = await doorRig();
    r.card("Tal'mor").click();
    r.q<HTMLButtonElement>('.dwfs-play').click();
    const a = ask(r.h);
    await r.clock.advance(ACE_RELEASE_MS);
    expect(a.got).toMatchObject({ guid: TALMOR });
    expect(r.q('.dwfs-play').textContent).toBe(SELECT_COPY.entering);
    expect(r.door.root.style.display).toBe('');
    expect(r.doc.body.textContent).not.toContain('lanternrunner'); // the header's signed-in account (and its Sign out) is gone while handed
    expect(isFrontDoorActive()).toBe(true);
    r.h.characterList([{ id: String(TALMOR), name: "Tal'mor", deleteTime: 0 }], { resuming: false });
    r.h.worldEntered();
    expect(r.door.root.style.display).toBe('none');
    expect(r.previews.at(-1)!.disposed).toBe(1);
    expect(r.doc.querySelector('.dwfs-card')).toBeNull();
    expect(isFrontDoorActive()).toBe(false); // README: the hand-off clears the old auto-login suppression
  });

  it('logout / Exit Game: back on select for the SAME account, Play unlocked, re-listed with summaries after the window; Play again hands over again', async () => {
    const r = await doorRig();
    r.q<HTMLButtonElement>('.dwfs-play').click();
    ask(r.h);
    await r.clock.advance(ACE_RELEASE_MS);
    r.h.characterList([{ id: String(AERIN), name: 'Aerin Vale', deleteTime: 0 }], { resuming: false });
    r.h.worldEntered();
    expect(r.h.leaving()).toBe('door');
    const second = ask(r.h);
    await ticks(2);
    expect(r.door.root.style.display).toBe('');
    expect(r.door.state().view).toBe('character');
    expect(r.door.state().session!.username).toBe('lanternrunner');
    expect(r.door.state().play).toBeNull();
    expect(r.q<HTMLButtonElement>('.dwfs-play').disabled).toBe(false);
    expect(r.q('.dwfs-notice').hidden).toBe(true);
    expect(isFrontDoorActive()).toBe(true);
    await r.clock.advance(ACE_RELEASE_MS);
    expect(r.lists).toHaveLength(2);
    expect(r.lists[1]).toMatchObject({ username: 'lanternrunner', password: 'hunter2hunter2', withSummaries: true });
    r.card("Tal'mor").click();
    r.q<HTMLButtonElement>('.dwfs-play').click();
    await r.clock.advance(ACE_RELEASE_MS);
    expect(second.got).toMatchObject({ guid: TALMOR, username: 'lanternrunner' });
  });

  it('a failed enter: back on select with the refusal as an error banner, never a dead screen', async () => {
    const r = await doorRig();
    r.q<HTMLButtonElement>('.dwfs-play').click();
    ask(r.h);
    await r.clock.advance(ACE_RELEASE_MS);
    r.h.characterList([], { resuming: false }); // the character is gone
    r.h.leaving(HANDOFF_COPY.characterMissing);
    ask(r.h);
    await ticks(2);
    const n = r.q('.dwfs-notice');
    expect(n.hidden).toBe(false);
    expect(n.textContent).toBe(HANDOFF_COPY.characterMissing);
    expect(n.dataset.kind).toBe('error');
    expect(n.getAttribute('role')).toBe('alert');
    expect(r.q<HTMLButtonElement>('.dwfs-play').disabled).toBe(false);
    expect(r.door.state().play).toBeNull();
  });

  it('a re-list still running holds the hand-off until it ends plus ACE_RELEASE_MS', async () => {
    const r = await doorRig({ gateList: true });
    r.q<HTMLButtonElement>('.dwfs-play').click();
    ask(r.h);
    await r.clock.advance(ACE_RELEASE_MS);
    r.h.characterList([{ id: String(AERIN), name: 'Aerin Vale', deleteTime: 0 }], { resuming: false });
    r.h.worldEntered();
    r.h.leaving();
    ask(r.h);
    await r.clock.advance(ACE_RELEASE_MS); // the re-list starts and hangs
    expect(r.lists).toHaveLength(2);
    r.q<HTMLButtonElement>('.dwfs-play').click();
    const a = ask(r.h);
    await r.clock.advance(20_000);
    expect(a.got).toBeNull();
    expect(r.h.state()).toBe('pending');
    r.releaseList();
    await r.clock.advance(ACE_RELEASE_MS - 1);
    expect(a.got).toBeNull();
    await r.clock.advance(1);
    expect(a.got).toMatchObject({ guid: AERIN });
  });
});

// -------------------------------------------------------------------------
describe('bootEntry attaches the mounted door to the hand-off', () => {
  const pinnedFile = (role: DatRole): DatFileStateV1 => {
    const pin = DAT_PINS[role];
    return { name: DAT_FILE_NAMES[role], size: pin?.size ?? 1000, sha256: pin?.sha256 ?? 'a'.repeat(64), pinned: !!pin, source: 'local', complete: true, resume: null, error: null };
  };
  const READY = (): DatStateV1 => ({ ...emptyState(), files: { portal: pinnedFile('portal'), cell: pinnedFile('cell'), local: pinnedFile('local') } });
  const gateClient = () => ({ sweep: async () => ({ ok: true }), readState: async () => READY(), dispose: () => undefined });
  const fakeDoor = () => ({ markFilesReady: vi.fn(), needFiles: vi.fn(), whenFilesReady: vi.fn(async () => undefined) }) as unknown as FrontDoor;

  it('door on: the door gets the hand-off\'s onPlay and is attached to it', async () => {
    const door = fakeDoor();
    const handoff = { attach: vi.fn(), onPlay: vi.fn() };
    let opts: { onPlay?: unknown } | null = null;
    await dreamweaveBootGate({ makeClient: () => gateClient() as never, verifyFiles: async () => [], runtimeConfig: { bridgeUrl: 'wss://x' }, frontDoor: (o) => { opts = o; return door; }, handoff });
    expect(handoff.attach).toHaveBeenCalledWith(door);
    expect(opts!.onPlay).toBe(handoff.onPlay);
  });

  it('door off (frontDoor null), or a door that throws: nothing is attached', async () => {
    const handoff = { attach: vi.fn(), onPlay: vi.fn() };
    await dreamweaveBootGate({ makeClient: () => gateClient() as never, verifyFiles: async () => [], runtimeConfig: { bridgeUrl: 'wss://x' }, frontDoor: null, handoff });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await dreamweaveBootGate({ makeClient: () => gateClient() as never, verifyFiles: async () => [], runtimeConfig: { bridgeUrl: 'wss://x' }, frontDoor: () => { throw new Error('boom'); }, handoff, onboarding: null });
    expect(handoff.attach).not.toHaveBeenCalled();
  });
});
