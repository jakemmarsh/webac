/**
 * DreamWeave front door, step 1: the kit, the Start screen, the list-only headless session, Remember me, and how
 * the boot gate hands the first-run slot to the front door.
 *
 * Covers: listCharactersHeadless against a fake connection (listing, deleted slots, failures, retry budget, the
 * session always ends cleanly); saveSignedInAccount on the v1 record; AccountFlow (created / returning / wrong
 * password / unreachable / refused, name rules, Remember me on and off); FilesFlow (consent gate, progress, cancel,
 * ready, own files); the rendered Start screen for every account result and every file state; the character
 * placeholder, header and sign-out; the (i) tooltip's hover, keyboard focus, tap and Escape behaviour; the boot
 * gate's front-door branch.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BinaryWriter, GameMessageOpcode, type ConnectionEvent, type ConnectionListener } from '@ac/network';
import { CharacterError } from '@ac/shared';
import { loadDomWindow } from './_harness/dom.js';
import { listCharactersHeadless, type HeadlessConnection, type ListOutcome } from '../packages/renderer/src/dreamweave/onboarding/headlessSession.js';
import { ACCOUNT_RECORD_KEPT, forgetSignedInAccount, getAccount, memoryBackend, newAccountRecord, saveSignedInAccount, setAccountBackend, validAccountName } from '../packages/renderer/src/dreamweave/onboarding/accountStore.js';
import { DAT_FILE_NAMES, DAT_ITERATIONS, DAT_PINS, type DatRole } from '../packages/renderer/src/dreamweave/files/pins.js';
import { emptyState, type DatFileStateV1, type DatStateV1 } from '../packages/renderer/src/dreamweave/files/state.js';
import { dreamweaveBootGate } from '../packages/renderer/src/dreamweave/files/bootEntry.js';
import { createFrontDoor, FRONT_DOOR_Z, instantClock, type FrontDoor } from '../packages/renderer/src/dreamweave/frontdoor/frontDoor.js';
import { AccountFlow, normalizeAccountName } from '../packages/renderer/src/dreamweave/frontdoor/accountFlow.js';
import { FilesFlow, rowsFrom, type FilesClientLike } from '../packages/renderer/src/dreamweave/frontdoor/filesFlow.js';
import { createStore } from '../packages/renderer/src/dreamweave/frontdoor/state.js';
import { START_COPY, TODO_COPY, HEADER_COPY, SELECT_COPY, fmtEta } from '../packages/renderer/src/dreamweave/frontdoor/copy.js';
import { FRONT_DOOR_ROOT_ID, tip } from '../packages/renderer/src/dreamweave/frontdoor/kit.js';
import { resolveRuntimeConfig } from '../packages/renderer/src/config/RuntimeConfig.js';
import { setEdition, resetEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { resetReturnWiring, returnFilesReady, returnLauncherShown, returnRefreshBanner, returnTakeAutoLogin, setReturnSourceForTest, isFrontDoorActive } from '../packages/renderer/src/dreamweave/return/wiring.js';
import { ZLayer } from '../packages/renderer/src/ui/ZIndexRegistry.js';
import type { AcquisitionProgress, AcquisitionResult, FileProgress, LocalImportResult } from '../packages/renderer/src/dreamweave/files/types.js';

// -------------------------------------------------------------------------
// Helpers.

afterEach(() => { resetReturnWiring(); resetEdition(); });

async function dom() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const win: any = await loadDomWindow({ innerWidth: 1280, innerHeight: 900 });
  return { win, doc: win.document as Document };
}
const tick = () => new Promise<void>((r) => setTimeout(r, 0));
const ticks = async (n = 6) => { for (let i = 0; i < n; i++) await tick(); };

class FakeConn implements HeadlessConnection {
  datIterations = { portal: 0, cell: 0, language: 0 };
  listeners: ConnectionListener[] = [];
  sent: Uint8Array[] = [];
  connects: Array<[string, string]> = [];
  disconnects = 0;
  constructor(private readonly script: (c: FakeConn) => void = () => undefined) {}
  on(l: ConnectionListener): void { this.listeners.push(l); }
  off(l: ConnectionListener): void { this.listeners = this.listeners.filter((x) => x !== l); }
  connect(a: string, p: string): void { this.connects.push([a, p]); queueMicrotask(() => this.script(this)); }
  disconnect(): void { this.disconnects++; }
  sendMessage(b: Uint8Array): void { this.sent.push(b); }
  emit(e: ConnectionEvent): void { for (const l of [...this.listeners]) l(e); }
}
function charList(chars: Array<{ id: number; name: string; deleteTime?: number }>, account: string, slots = 11): Uint8Array {
  const w = new BinaryWriter(256);
  w.writeUInt32(0); w.writeUInt32(chars.length);
  for (const c of chars) { w.writeUInt32(c.id); w.writeString16(c.name); w.writeUInt32(c.deleteTime ?? 0); }
  w.writeUInt32(0); w.writeUInt32(slots); w.writeString16(account); w.writeUInt32(1); w.writeUInt32(1);
  return w.toBuffer();
}
const msg = (opcode: number, payload: Uint8Array = new Uint8Array(0)): ConnectionEvent => ({ type: 'message', data: { type: 'direct', opcode, payload } });
const bootBody = (reason: string) => { const w = new BinaryWriter(256); w.writeString16(reason); return w.toBuffer(); };
// ACE origin/master AuthenticationHandler.cs, the two login boots (wrong password; wrong client version).
const ACE_PASSWORD_BOOT = ' because the password entered for this account was not correct';
const ACE_VERSION_BOOT = ' because your client is not the correct version for this server. Please visit http://play.emu.ac/ to update to latest client';
const listed = (c: FakeConn, chars: Array<{ id: number; name: string; deleteTime?: number }> = [], account = 'lanternrunner') => {
  c.emit({ type: 'connected' });
  c.emit({ type: 'characterList', data: charList(chars, account) });
};
const runList = (conn: FakeConn, extra: Partial<Parameters<typeof listCharactersHeadless>[0]> = {}) => listCharactersHeadless({
  url: 'wss://relay.test/relay', username: 'lanternrunner', password: 'hunter2hunter2', makeConnection: () => conn, ...extra,
});

// -------------------------------------------------------------------------
describe('listCharactersHeadless: login -> CharacterList -> clean disconnect', () => {
  it('lists every slot (guid + name), flags the one pending deletion, and ends with one disconnect', async () => {
    const conn = new FakeConn((c) => listed(c, [{ id: 0x50000001, name: 'Aerin' }, { id: 0x50000002, name: 'Gone', deleteTime: 1700000000 }, { id: 0x50000003, name: 'Bram' }]));
    const o = await runList(conn);
    expect(o).toEqual({ kind: 'listed', accountName: 'lanternrunner', slotCount: 11, characters: [{ guid: 0x50000001, name: 'Aerin', deleted: false }, { guid: 0x50000002, name: 'Gone', deleted: true }, { guid: 0x50000003, name: 'Bram', deleted: false }] });
    expect(conn.connects).toEqual([['lanternrunner', 'hunter2hunter2']]);
    expect(conn.disconnects).toBe(1);
    expect(conn.listeners).toHaveLength(0);
    expect(conn.sent).toHaveLength(0); // nothing is created or sent
    expect(conn.datIterations).toEqual({ portal: DAT_ITERATIONS.portal, cell: DAT_ITERATIONS.cell, language: DAT_ITERATIONS.local });
  });

  it('a brand-new account lists nothing (ACE made it at this login)', async () => {
    const o = await runList(new FakeConn((c) => listed(c, [])));
    expect(o).toMatchObject({ kind: 'listed', characters: [] });
  });

  it('wrong password (ACE boot reason) is credentials_refused; any other login boot is just refused', async () => {
    const wrong = new FakeConn((c) => { c.emit({ type: 'connected' }); c.emit(msg(GameMessageOpcode.AccountBoot, bootBody(ACE_PASSWORD_BOOT))); });
    expect(await runList(wrong)).toEqual({ kind: 'failed', reason: 'credentials_refused' });
    expect(wrong.disconnects).toBe(1);
    const version = new FakeConn((c) => { c.emit({ type: 'connected' }); c.emit(msg(GameMessageOpcode.AccountBoot, bootBody(ACE_VERSION_BOOT))); });
    expect(await runList(version)).toEqual({ kind: 'failed', reason: 'refused' });
  });

  it('a banned account, a full server and a refused new account map to their reasons', async () => {
    const banned = new FakeConn((c) => { c.emit({ type: 'connected' }); c.emit(msg(GameMessageOpcode.AccountBanned)); });
    expect(await runList(banned)).toEqual({ kind: 'failed', reason: 'banned' });
    const err = (code: number) => new FakeConn((c) => { c.emit({ type: 'connected' }); c.emit({ type: 'error', characterError: code } as ConnectionEvent); });
    expect(await runList(err(CharacterError.LogonServerFull))).toEqual({ kind: 'failed', reason: 'server_full' });
    expect(await runList(err(CharacterError.AccountDoesntExist))).toEqual({ kind: 'failed', reason: 'no_new_accounts' });
    const bridge = new FakeConn((c) => c.emit({ type: 'error', bridgeRefusal: 'world_full' } as ConnectionEvent));
    expect(await runList(bridge)).toEqual({ kind: 'failed', reason: 'server_full' });
  });

  it('a server that cannot be reached is `unreachable`: a failed open, or a close before any connection', async () => {
    const open = new FakeConn((c) => c.emit({ type: 'error', openFailed: true } as ConnectionEvent));
    expect(await runList(open)).toEqual({ kind: 'unreachable' });
    const closed = new FakeConn((c) => c.emit({ type: 'disconnected' } as ConnectionEvent));
    expect(await runList(closed)).toEqual({ kind: 'unreachable' });
    const lost = new FakeConn((c) => { c.emit({ type: 'connected' }); c.emit({ type: 'disconnected', everOpened: true } as ConnectionEvent); });
    expect(await runList(lost)).toEqual({ kind: 'failed', reason: 'connection_lost' });
    const thrown = await listCharactersHeadless({ url: 'x', username: 'a', password: 'b', makeConnection: () => { throw new Error('no socket'); } });
    expect(thrown).toEqual({ kind: 'unreachable' });
  });

  it('"two accounts logged on" with a retry scheduled keeps waiting for the login retries, then gives up as account_in_use', async () => {
    vi.useFakeTimers();
    try {
      const conn = new FakeConn((c) => { c.emit({ type: 'connected' }); c.emit({ type: 'error', characterError: CharacterError.Logon, loginRetryScheduled: true } as ConnectionEvent); });
      const p = runList(conn, { timeouts: { loginMs: 1000, loginRetryMs: 5000 } });
      await vi.advanceTimersByTimeAsync(2000);
      expect(conn.disconnects).toBe(0); // still inside the retry budget
      await vi.advanceTimersByTimeAsync(4000);
      expect(await p).toEqual({ kind: 'failed', reason: 'account_in_use' });
      expect(conn.disconnects).toBe(1);
      // Without a retry scheduled it ends at once.
      const now = new FakeConn((c) => { c.emit({ type: 'connected' }); c.emit({ type: 'error', characterError: CharacterError.Logon } as ConnectionEvent); });
      expect(await runList(now)).toEqual({ kind: 'failed', reason: 'account_in_use' });
    } finally { vi.useRealTimers(); }
  });

  it('a silent server ends as a timeout, with the session closed; a late CharacterList changes nothing', async () => {
    vi.useFakeTimers();
    try {
      const conn = new FakeConn();
      const p = runList(conn, { timeouts: { loginMs: 3000 } });
      await vi.advanceTimersByTimeAsync(3500);
      expect(await p).toEqual({ kind: 'failed', reason: 'timeout' });
      expect(conn.disconnects).toBe(1);
      conn.emit({ type: 'characterList', data: charList([], 'x') }); // listener is gone
      expect(conn.disconnects).toBe(1);
    } finally { vi.useRealTimers(); }
  });

  it('an unreadable CharacterList is a server_error, not a hang', async () => {
    const conn = new FakeConn((c) => { c.emit({ type: 'connected' }); c.emit({ type: 'characterList', data: new Uint8Array([1, 2]) }); });
    expect(await runList(conn)).toMatchObject({ kind: 'failed', reason: 'server_error' });
    expect(conn.disconnects).toBe(1);
  });
});

// -------------------------------------------------------------------------
describe('saveSignedInAccount: the v1 record, written after a login', () => {
  const withBackend = async (fn: (b: ReturnType<typeof memoryBackend>) => Promise<void>) => {
    const b = memoryBackend();
    setAccountBackend(b);
    try { await fn(b); } finally { setAccountBackend(null); }
  };

  it('writes a fresh record as claimed (typed credentials are the player\'s own); the same name keeps createdAt and characters', async () => {
    await withBackend(async (b) => {
      const first = await saveSignedInAccount('dreamweave', 'lanternrunner', 'pw-one', 1000);
      expect(first).toEqual({ v: 1, server: 'dreamweave', username: 'lanternrunner', password: 'pw-one', createdAt: 1000, claimed: true, characters: [] });
      await b.modify('dreamweave', (v) => ({ ...(v as object), characters: [{ name: 'Aerin', createdAt: 5 }] }));
      expect(await saveSignedInAccount('dreamweave', 'lanternrunner', 'pw-two', 9000)).toMatchObject({ password: 'pw-two', createdAt: 1000, claimed: true, characters: [{ name: 'Aerin', createdAt: 5 }] });
    });
  });

  it('a different name NEVER replaces a record that has characters or is unclaimed: nothing is written, ACCOUNT_RECORD_KEPT', async () => {
    await withBackend(async (b) => {
      await b.put('dreamweave', newAccountRecord('dreamweave', 1)); // a generated, unclaimed account
      const before = structuredClone(b.data.get('dreamweave'));
      await expect(saveSignedInAccount('dreamweave', 'someoneelse', 'pw-x', 9500)).rejects.toThrow(ACCOUNT_RECORD_KEPT);
      expect(b.data.get('dreamweave')).toEqual(before);
      // claimed but with a character: still kept
      await b.put('dreamweave', { ...newAccountRecord('dreamweave', 1), claimed: true, characters: [{ name: 'Aerin', createdAt: 5 }] });
      const before2 = structuredClone(b.data.get('dreamweave'));
      await expect(saveSignedInAccount('dreamweave', 'someoneelse', 'pw-x', 9500)).rejects.toThrow(ACCOUNT_RECORD_KEPT);
      expect(b.data.get('dreamweave')).toEqual(before2);
    });
  });

  it('a different name replaces a record that is claimed and has no character', async () => {
    await withBackend(async (b) => {
      await b.put('dreamweave', { ...newAccountRecord('dreamweave', 1), claimed: true });
      expect(await saveSignedInAccount('dreamweave', 'someoneelse', 'pw-x', 9500)).toMatchObject({ username: 'someoneelse', createdAt: 9500, claimed: true, characters: [] });
    });
  });

  it('an unreadable stored value is never overwritten', async () => {
    await withBackend(async (b) => {
      await b.put('dreamweave', { v: 9, junk: true });
      await expect(saveSignedInAccount('dreamweave', 'lantern', 'pw')).rejects.toThrow();
      expect(b.data.get('dreamweave')).toEqual({ v: 9, junk: true });
    });
  });

  it('holds any name ACE accepts (1-50 chars): underscores, capitals, spaces inside; refuses 51, control characters, edge spaces, empty', async () => {
    await withBackend(async (b) => {
      expect(await saveSignedInAccount('dreamweave', 'my_account-1', 'pw')).toMatchObject({ username: 'my_account-1' });
      expect(validAccountName('a'.repeat(50))).toBe(true);
      expect(validAccountName('two words')).toBe(true);
      for (const bad of ['', 'a'.repeat(51), ' lead', 'trail ', 'tab\there', 'nul\u0000x']) expect(validAccountName(bad)).toBe(false);
      b.data.clear();
      await expect(saveSignedInAccount('dreamweave', 'a'.repeat(51), 'pw')).rejects.toThrow();
      await expect(saveSignedInAccount('dreamweave', 'lantern', '')).rejects.toThrow();
      expect(b.data.size).toBe(0);
    });
  });

  it('forgetSignedInAccount deletes only this name\'s claimed record without characters', async () => {
    await withBackend(async (b) => {
      await saveSignedInAccount('dreamweave', 'lanternrunner', 'pw');
      expect(await forgetSignedInAccount('dreamweave', 'someoneelse')).toBe(false);
      expect(b.data.size).toBe(1);
      expect(await forgetSignedInAccount('dreamweave', 'lanternrunner')).toBe(true);
      expect(b.data.size).toBe(0);
      await b.put('dreamweave', { ...newAccountRecord('dreamweave', 1), username: 'lanternrunner' }); // unclaimed
      expect(await forgetSignedInAccount('dreamweave', 'lanternrunner')).toBe(false);
      await b.put('dreamweave', { ...newAccountRecord('dreamweave', 1), username: 'lanternrunner', claimed: true, characters: [{ name: 'Aerin', createdAt: 5 }] });
      expect(await forgetSignedInAccount('dreamweave', 'lanternrunner')).toBe(false);
      expect(b.data.size).toBe(1);
    });
  });
});

// -------------------------------------------------------------------------
// AccountFlow against a fake list/save.

function accountHarness(outcome: ListOutcome | (() => Promise<ListOutcome>), over: { stored?: { username: string } | null; saveFails?: boolean | string } = {}) {
  const store = createStore();
  const shown: string[] = [];
  const saves: Array<[string, string, string]> = [];
  const forgets: Array<[string, string]> = [];
  const listCalls: Array<{ username: string; password: string; url: string }> = [];
  const flow = new AccountFlow(store, {
    server: 'dreamweave', bridgeUrl: 'wss://relay.test/relay',
    list: async (o) => { listCalls.push({ username: o.username, password: o.password, url: o.url }); return typeof outcome === 'function' ? outcome() : outcome; },
    save: async (s, u, p) => { if (over.saveFails) throw new Error(typeof over.saveFails === 'string' ? over.saveFails : 'no storage'); saves.push([s, u, p]); },
    forget: async (s, u) => { forgets.push([s, u]); },
    getStored: async () => (over.stored ? ({ username: over.stored.username } as never) : null),
    show: (v) => { shown.push(v); store.update((s) => ({ ...s, view: v })); },
    welcomeDelayMs: 0,
  });
  const fill = (name: string, password: string, remember = true) => { flow.setName(name); flow.setPassword(password); flow.setRemember(remember); };
  return { store, flow, shown, saves, forgets, listCalls, fill };
}
const LISTED_NONE: ListOutcome = { kind: 'listed', accountName: 'lanternrunner', characters: [], slotCount: 11 };
const LISTED_TWO: ListOutcome = { kind: 'listed', accountName: 'lanternrunner', slotCount: 11, characters: [{ guid: 1, name: 'Aerin', deleted: false }, { guid: 2, name: 'Bram', deleted: false }] };

describe('AccountFlow: Continue', () => {
  it('a new name: logs in headless, reports created, routes to the character view with the slots', async () => {
    const h = accountHarness(LISTED_NONE);
    h.fill('  LanternRunner ', 'hunter2hunter2');
    await h.flow.continue();
    expect(h.listCalls).toEqual([{ username: 'lanternrunner', password: 'hunter2hunter2', url: 'wss://relay.test/relay' }]); // trimmed + lower-cased, as ACE stores it
    expect(h.store.get().session).toMatchObject({ username: 'lanternrunner', accountName: 'lanternrunner', characters: [], likelyCreated: true, notice: null });
    expect(h.shown).toEqual(['character']);
    expect(h.store.get().account.busy).toBe(false);
  });

  it('shows the created state during the welcome pause, then leaves it', async () => {
    const h = accountHarness(LISTED_NONE);
    h.fill('lanternrunner', 'pw');
    const seen: string[] = [];
    h.store.subscribe((s) => seen.push(s.account.result.kind));
    await h.flow.continue();
    expect(seen).toContain('created');
    expect(h.store.get().account.result).toEqual({ kind: 'none' });
  });

  it('an account with characters is not "created", and goes straight on', async () => {
    const h = accountHarness(LISTED_TWO);
    h.fill('lanternrunner', 'pw');
    const seen: string[] = [];
    h.store.subscribe((s) => seen.push(s.account.result.kind));
    await h.flow.continue();
    expect(seen).not.toContain('created');
    expect(h.store.get().session).toMatchObject({ likelyCreated: false, characters: [{ guid: 1, name: 'Aerin', deleted: false }, { guid: 2, name: 'Bram', deleted: false }] });
  });

  it('an empty account this browser already knows is returning, not created', async () => {
    const h = accountHarness(LISTED_NONE, { stored: { username: 'lanternrunner' } });
    h.fill('lanternrunner', 'pw');
    await h.flow.continue();
    expect(h.store.get().session?.likelyCreated).toBe(false);
  });

  it('wrong password: the design state, no session, stays on Start', async () => {
    const h = accountHarness({ kind: 'failed', reason: 'credentials_refused' });
    h.fill('lanternrunner', 'nope');
    await h.flow.continue();
    expect(h.store.get().account.result).toEqual({ kind: 'wrongPassword' });
    expect(h.store.get().session).toBeNull();
    expect(h.shown).toEqual([]);
    expect(h.saves).toEqual([]); // nothing is remembered for a login that failed
  });

  it('server unreachable, and other refusals, show their own messages', async () => {
    const a = accountHarness({ kind: 'unreachable' });
    a.fill('lanternrunner', 'pw');
    await a.flow.continue();
    expect(a.store.get().account.result).toEqual({ kind: 'error', message: TODO_COPY.unreachable });
    const b = accountHarness({ kind: 'failed', reason: 'server_full' });
    b.fill('lanternrunner', 'pw');
    await b.flow.continue();
    expect(b.store.get().account.result).toEqual({ kind: 'error', message: expect.stringContaining('the server is full') });
    expect(a.store.get().account.busy).toBe(false);
  });

  it('ACE\'s real rule: any 1-50 character name reaches the login (my_account), lower-cased the retail way; 51 is refused with no network call', async () => {
    const ok = accountHarness(LISTED_TWO);
    ok.fill('  My_Account ', 'pw');
    await ok.flow.continue();
    expect(ok.listCalls.map((c) => c.username)).toEqual(['my_account']);
    expect(ok.saves).toEqual([['dreamweave', 'my_account', 'pw']]);
    const long = accountHarness(LISTED_NONE);
    long.fill('a'.repeat(51), 'pw');
    await long.flow.continue();
    expect(long.listCalls).toHaveLength(0);
    expect(long.store.get().account.result).toEqual({ kind: 'error', message: TODO_COPY.accountNameTooLong });
    const edge = accountHarness(LISTED_NONE);
    edge.fill('a'.repeat(50), 'pw');
    await edge.flow.continue();
    expect(edge.listCalls).toHaveLength(1);
    expect(normalizeAccountName(' ABC\u00c9 ')).toBe('abc\u00c9'); // A-Z only, as retail does
  });

  it('only a LISTED empty account is "likely created": characters pending deletion count as characters', async () => {
    const pending = accountHarness({ kind: 'listed', accountName: 'lanternrunner', slotCount: 11, characters: [{ guid: 9, name: 'Gone', deleted: true }] });
    pending.fill('lanternrunner', 'pw');
    const seen: string[] = [];
    pending.store.subscribe((s) => seen.push(s.account.result.kind));
    await pending.flow.continue();
    expect(pending.store.get().session?.likelyCreated).toBe(false);
    expect(seen).not.toContain('created');
  });

  it('"account already in use" shows the owner sentence on its own, without the "Try again" suffix', async () => {
    const h = accountHarness({ kind: 'failed', reason: 'account_in_use' });
    h.fill('lanternrunner', 'pw');
    await h.flow.continue();
    expect(h.store.get().account.result).toEqual({ kind: 'error', message: 'That account is signed in somewhere else. Log out there, then try again.' });
  });

  it('a refused save (another account is remembered) still signs in, with the "kept" notice', async () => {
    const h = accountHarness(LISTED_TWO, { saveFails: ACCOUNT_RECORD_KEPT });
    h.fill('lanternrunner', 'pw', true);
    await h.flow.continue();
    expect(h.shown).toEqual(['character']);
    expect(h.store.get().session?.notice).toBe(TODO_COPY.recordKept);
  });

  it('Remember me is read at save time: unticked while the login ran, nothing is saved', async () => {
    let release!: (o: ListOutcome) => void;
    const h = accountHarness(() => new Promise<ListOutcome>((r) => { release = r; }));
    h.fill('lanternrunner', 'pw', true);
    const run = h.flow.continue();
    await tick();
    h.flow.setRemember(false);
    release(LISTED_TWO);
    await run;
    expect(h.saves).toEqual([]);
  });

  it('Remember me ON saves the record after a successful login; OFF keeps the credential in memory only', async () => {
    const on = accountHarness(LISTED_TWO);
    on.fill('lanternrunner', 'pw-on', true);
    await on.flow.continue();
    expect(on.saves).toEqual([['dreamweave', 'lanternrunner', 'pw-on']]);

    const off = accountHarness(LISTED_TWO);
    off.fill('lanternrunner', 'pw-off', false);
    await off.flow.continue();
    expect(off.saves).toEqual([]);
    expect(off.store.get().session).toMatchObject({ username: 'lanternrunner', password: 'pw-off' }); // this tab only
  });

  it('a save that fails does not block the sign-in; the next view gets a notice', async () => {
    const h = accountHarness(LISTED_TWO, { saveFails: true });
    h.fill('lanternrunner', 'pw', true);
    await h.flow.continue();
    expect(h.shown).toEqual(['character']);
    expect(h.store.get().session?.notice).toBe(TODO_COPY.rememberFailed);
  });

  it('a second Continue while one is running does nothing; empty fields do nothing', async () => {
    let release!: (o: ListOutcome) => void;
    const h = accountHarness(() => new Promise<ListOutcome>((r) => { release = r; }));
    h.fill('lanternrunner', 'pw');
    const first = h.flow.continue();
    await tick();
    expect(h.store.get().account.busy).toBe(true);
    await h.flow.continue();
    expect(h.listCalls).toHaveLength(1);
    release(LISTED_TWO);
    await first;
    const blank = accountHarness(LISTED_TWO);
    await blank.flow.continue();
    expect(blank.listCalls).toHaveLength(0);
  });

  it('sign out drops the in-memory credential and returns to Start', async () => {
    const h = accountHarness(LISTED_TWO);
    h.fill('lanternrunner', 'pw', false);
    await h.flow.continue();
    h.flow.signOut();
    expect(h.store.get().session).toBeNull();
    expect(h.store.get().account.password).toBe('');
    expect(h.shown.at(-1)).toBe('start');
    await tick();
    expect(h.forgets).toEqual([['dreamweave', 'lanternrunner']]); // the store's own guard decides whether a record goes
  });
});

// -------------------------------------------------------------------------
// FilesFlow with a fake client.

function progress(over: Partial<AcquisitionProgress> & { perFile?: FileProgress[] } = {}): AcquisitionProgress {
  return { source: 'mega', status: 'downloading', bytesDone: 0, bytesTotal: 0, perFile: [], rateBps: 0, etaSeconds: null, networkBytes: 0, resumedBytes: 0, ...over };
}
const file = (role: FileProgress['role'], phase: FileProgress['phase']): FileProgress => ({ role, name: `${role}.dat`, phase, bytesDone: 0, bytesTotal: 1, written: 0, writtenTotal: 1 });

function fakeClient() {
  const listeners = new Set<(p: AcquisitionProgress) => void>();
  let settle: ((r: AcquisitionResult | LocalImportResult) => void) | null = null;
  const c = {
    start: vi.fn((_req: unknown) => new Promise<AcquisitionResult | LocalImportResult>((resolve) => { settle = resolve; })),
    cancel: vi.fn(async () => { settle?.({ ok: false, status: 'cancelled', perFile: [], state: null }); return { ok: true }; }),
    readState: vi.fn(async () => null),
    onProgress: (cb: (p: AcquisitionProgress) => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; },
    emit: (p: AcquisitionProgress) => { for (const l of [...listeners]) l(p); },
    finish: (r: AcquisitionResult | LocalImportResult) => settle?.(r),
    listenerCount: () => listeners.size,
  };
  return c;
}
const pinnedFile = (role: DatRole): DatFileStateV1 => {
  const pin = DAT_PINS[role];
  return { name: DAT_FILE_NAMES[role], size: pin?.size ?? 1000, sha256: pin?.sha256 ?? 'a'.repeat(64), pinned: !!pin, source: 'local', complete: true, resume: null, error: null };
};
const OK: AcquisitionResult = { ok: true, status: 'complete', perFile: [], state: null };

describe('FilesFlow: consent gate and states', () => {
  it('sends NOTHING to the client before the box is ticked and Start is pressed', async () => {
    const client = fakeClient();
    const factory = vi.fn(() => client as unknown as FilesClientLike);
    const store = createStore();
    const flow = new FilesFlow(store, { client: factory, pick: async () => [] });
    await flow.startDownload(); // no consent
    expect(client.start).not.toHaveBeenCalled();
    flow.setConsent(true);
    expect(client.start).not.toHaveBeenCalled(); // ticking alone requests nothing
    flow.setConsent(false);
    await flow.startDownload();
    expect(client.start).not.toHaveBeenCalled();
    expect(factory).not.toHaveBeenCalled(); // not even a worker is created
  });

  it('consent + Start: one mega start with consent:true; progress becomes pct, size, eta and the three rows; ready on success', async () => {
    const client = fakeClient();
    const store = createStore();
    const flow = new FilesFlow(store, { client: () => client as unknown as FilesClientLike, pick: async () => [] });
    flow.setConsent(true);
    const done = flow.startDownload();
    await tick();
    expect(client.start).toHaveBeenCalledTimes(1);
    expect(client.start).toHaveBeenCalledWith({ source: 'mega', consent: true });
    await flow.startDownload(); // a second press while running is ignored
    expect(client.start).toHaveBeenCalledTimes(1);
    client.emit(progress({ bytesDone: 190 * 1048576, bytesTotal: 500 * 1048576, etaSeconds: 120, perFile: [file('local', 'done'), file('cell', 'downloading'), file('portal', 'pending')] }));
    expect(store.get().files).toMatchObject({ kind: 'downloading', source: 'mega', pct: 38, etaSeconds: 120, rows: [{ role: 'local', state: 'done' }, { role: 'cell', state: 'downloading' }, { role: 'portal', state: 'waiting' }] });
    let ready = false;
    void flow.whenReady().then(() => { ready = true; });
    client.finish(OK);
    await done;
    await tick();
    expect(store.get().files).toEqual({ kind: 'ready', persistWarning: false });
    expect(ready).toBe(true);
    expect(client.listenerCount()).toBe(0);
  });

  it('cancel: the choice returns with consent cleared and no error', async () => {
    const client = fakeClient();
    const store = createStore();
    const flow = new FilesFlow(store, { client: () => client as unknown as FilesClientLike, pick: async () => [] });
    flow.setConsent(true);
    const done = flow.startDownload();
    await tick();
    await flow.cancel();
    await done;
    expect(client.cancel).toHaveBeenCalledTimes(1);
    expect(store.get().files).toEqual({ kind: 'choose', consent: false, error: null });
  });

  it('a failed download returns to the choice with the worker\'s message', async () => {
    const client = fakeClient();
    const store = createStore();
    const flow = new FilesFlow(store, { client: () => client as unknown as FilesClientLike, pick: async () => [] });
    flow.setConsent(true);
    const done = flow.startDownload();
    await tick();
    client.finish({ ok: false, status: 'error', error: 'Not enough free space.', perFile: [], state: null });
    await done;
    expect(store.get().files).toEqual({ kind: 'choose', consent: false, error: 'Not enough free space.' });
  });

  it('persistent storage refused: ready carries the warning', async () => {
    const client = fakeClient();
    const store = createStore();
    const flow = new FilesFlow(store, { client: () => client as unknown as FilesClientLike, pick: async () => [] });
    flow.setConsent(true);
    const done = flow.startDownload();
    await tick();
    client.finish({ ok: true, status: 'complete', perFile: [], state: { storagePersisted: false } as never });
    await done;
    expect(store.get().files).toEqual({ kind: 'ready', persistWarning: true });
  });

  it('own files need no consent; a cancelled picker does nothing; no native picker falls back to the file input', async () => {
    const client = fakeClient();
    const store = createStore();
    const picked = new File(['x'], 'client_portal.dat');
    let pick: () => Promise<File[] | null> = async () => [picked];
    const flow = new FilesFlow(store, { client: () => client as unknown as FilesClientLike, pick: () => pick() });
    const fallback = vi.fn();
    const done = flow.chooseFiles(fallback);
    await tick();
    expect(client.start).toHaveBeenCalledWith({ source: 'local', files: [picked] });
    expect(store.get().files).toMatchObject({ kind: 'downloading', source: 'local' });
    client.finish({ ok: true, status: 'complete', perFile: [], state: null, files: [], ignored: [] } as LocalImportResult);
    await done;
    expect(store.get().files.kind).toBe('ready');

    const client2 = fakeClient();
    const store2 = createStore();
    pick = async () => [];
    const flow2 = new FilesFlow(store2, { client: () => client2 as unknown as FilesClientLike, pick: () => pick() });
    await flow2.chooseFiles(fallback);
    expect(client2.start).not.toHaveBeenCalled();
    expect(fallback).not.toHaveBeenCalled();
    pick = async () => null;
    await flow2.chooseFiles(fallback);
    expect(fallback).toHaveBeenCalledTimes(1);
  });

  it('"another tab holds the files": the choice shows the message, and a poll turns it ready when the other tab finishes', async () => {
    vi.useFakeTimers();
    try {
      const client = fakeClient();
      const store = createStore();
      const flow = new FilesFlow(store, { client: () => client as unknown as FilesClientLike, pick: async () => [], busyPollMs: 1000, lockHeld: async () => true });
      flow.setConsent(true);
      const done = flow.startDownload();
      await vi.advanceTimersByTimeAsync(0);
      client.finish({ ok: false, status: 'error', error: 'Another tab is downloading.', busy: true, perFile: [], state: null });
      await done;
      expect(store.get().files).toMatchObject({ kind: 'choose', error: 'Another tab is downloading.' });
      // The other tab finishes: state.json now reads ready (the real bootReadiness decides).
      client.readState.mockResolvedValue({ ...emptyState(), files: { portal: pinnedFile('portal'), cell: pinnedFile('cell'), local: pinnedFile('local') } } as never);
      await vi.advanceTimersByTimeAsync(1500);
      expect(store.get().files).toEqual({ kind: 'ready', persistWarning: false });
      flow.dispose();
    } finally { vi.useRealTimers(); }
  });

  it('rowsFrom maps worker phases to the design\'s Done / Downloading / Waiting', () => {
    expect(rowsFrom([file('local', 'skipped'), file('cell', 'inflating'), file('portal', 'copying')]).map((r) => r.state)).toEqual(['done', 'downloading', 'downloading']);
    expect(rowsFrom([]).map((r) => r.state)).toEqual(['waiting', 'waiting', 'waiting']);
    expect(rowsFrom([file('portal', 'error')])[2].state).toBe('problem');
    expect(fmtEta(120)).toBe('about 2 min left');
    expect(fmtEta(30)).toBe('about 30 sec left');
  });
});

// -------------------------------------------------------------------------
// The rendered front door.

interface Rig {
  door: FrontDoor; doc: Document; win: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  client: ReturnType<typeof fakeClient>;
  saves: Array<[string, string, string]>;
  lists: Array<{ username: string; password: string }>;
}
async function rig(o: { outcome?: ListOutcome; prefill?: { username: string; password: string } | null; saveFails?: string | true } = {}): Promise<Rig> {
  const { win, doc } = await dom();
  const client = fakeClient();
  const saves: Rig['saves'] = [];
  const lists: Rig['lists'] = [];
  const outcome = o.outcome ?? LISTED_TWO;
  const door = createFrontDoor({
    doc,
    // The ACE release gate's timing is covered in verify-dreamweave-frontdoor-handoff.ts: here it never waits.
    clock: instantClock(),
    account: {
      server: 'dreamweave', bridgeUrl: 'wss://relay.test/relay', welcomeDelayMs: 0,
      list: async (opts) => { lists.push({ username: opts.username, password: opts.password }); return outcome; },
      save: async (s, u, p) => { if (o.saveFails) throw new Error(o.saveFails === true ? 'storage blocked' : o.saveFails); saves.push([s, u, p]); },
      getStored: async () => null,
    },
    files: { client: () => client as unknown as FilesClientLike, pick: async () => [] },
    prefill: async () => o.prefill ?? null,
  });
  await ticks(2);
  return { door, doc, win, client, saves, lists };
}
const q = <T extends Element>(r: Rig, sel: string): T => r.doc.querySelector<T>(sel) as T;
const text = (r: Rig): string => r.doc.getElementById(FRONT_DOOR_ROOT_ID)!.textContent ?? '';
function type(r: Rig, id: string, value: string) {
  const input = r.doc.getElementById(id) as HTMLInputElement;
  input.value = value;
  input.dispatchEvent(new r.win.Event('input', { bubbles: true }));
}
async function signIn(r: Rig, name = 'lanternrunner', pw = 'hunter2hunter2') {
  type(r, 'dwfd-acct', name);
  type(r, 'dwfd-pw', pw);
  q<HTMLFormElement>(r, 'form').dispatchEvent(new r.win.Event('submit', { cancelable: true, bubbles: true }));
  await ticks(10);
}

describe('the Start screen', () => {
  it('renders the design: heading, intro, both cards, the choose state, the footer; mounted first in <body> at the boot-notice tier', async () => {
    const r = await rig();
    const t = text(r);
    for (const s of [START_COPY.heading, START_COPY.intro, START_COPY.accountHeading, START_COPY.newHereLead, START_COPY.playedBeforeLead, START_COPY.accountNameLabel, START_COPY.passwordLabel, START_COPY.remember, START_COPY.continue, START_COPY.continueNote, START_COPY.filesHeading, START_COPY.downloadHeading, START_COPY.recommended, START_COPY.downloadText, START_COPY.consent, START_COPY.startDownload, START_COPY.ownHeading, START_COPY.ownTextNoMemory, START_COPY.chooseFolderButton, START_COPY.copyFilesButton, START_COPY.footer, HEADER_COPY.wordmark, HEADER_COPY.website, HEADER_COPY.source]) expect(t).toContain(s);
    expect(r.doc.querySelector(`.dwfd-nav a[aria-label="${HEADER_COPY.discord}"]`)).not.toBeNull(); // the Discord link is an icon
    expect(r.doc.body.firstElementChild!.id).toBe(FRONT_DOOR_ROOT_ID);
    expect(r.door.root.style.zIndex).toBe(String(ZLayer.BOOT_NOTICE));
    expect(FRONT_DOOR_Z).toBeGreaterThan(ZLayer.DEBUG_OVERLAY); // above the boot loading overlay it must be seen over
    expect(r.doc.getElementById('dwfd-pw')!.getAttribute('type')).toBe('password');
    expect((r.doc.getElementById('dwfd-acct') as HTMLInputElement).placeholder).toBe(START_COPY.accountNamePlaceholder);
    expect(q<HTMLInputElement>(r, '.dwfd-check input').checked).toBe(true); // Remember me defaults on
  });

  it('loads no third-party font host: the kit CSS names no http(s) origin', async () => {
    const r = await rig();
    const css = r.doc.getElementById('dreamweave-front-door-style')!.textContent!;
    expect(css).toContain('@font-face');
    expect(css).not.toMatch(/https?:\/\/(?!localhost)/);
    expect(css).not.toContain('googleapis');
  });

  it('Show / Hide toggles the password field and its label', async () => {
    const r = await rig();
    const toggle = q<HTMLButtonElement>(r, '.dwfd-input-toggle');
    expect(toggle.textContent).toBe(START_COPY.show);
    toggle.click();
    expect(r.doc.getElementById('dwfd-pw')!.getAttribute('type')).toBe('text');
    expect(toggle.textContent).toBe(START_COPY.hide);
    toggle.click();
    expect(r.doc.getElementById('dwfd-pw')!.getAttribute('type')).toBe('password');
  });

  it('Continue stays disabled until both fields are filled', async () => {
    const r = await rig();
    const cont = q<HTMLButtonElement>(r, 'form button[type="submit"]');
    expect(cont.disabled).toBe(true);
    type(r, 'dwfd-acct', 'lanternrunner');
    expect(cont.disabled).toBe(true);
    type(r, 'dwfd-pw', 'x');
    expect(cont.disabled).toBe(false);
  });

  it('account result "created": the welcome line names the account, then the character view', async () => {
    const r = await rig({ outcome: LISTED_NONE });
    const seen: string[] = [];
    r.door.subscribe(() => { const m = r.doc.querySelector('.dwfd-msg[data-kind="ok"]'); if (m) seen.push(m.textContent ?? ''); });
    await signIn(r, 'LanternRunner');
    expect(seen.some((s) => s === `${START_COPY.createdPrefix}lanternrunner${START_COPY.createdSuffix}`)).toBe(true);
    expect(r.door.state().view).toBe('character');
  });

  it('account result "wrong password": the design text with the account name, an alert, and no view change', async () => {
    const r = await rig({ outcome: { kind: 'failed', reason: 'credentials_refused' } });
    await signIn(r, 'lanternrunner', 'bad');
    const m = q<HTMLElement>(r, '.dwfd-msg[data-kind="error"]');
    expect(m.textContent).toBe(`${START_COPY.wrongPrefix}lanternrunner${START_COPY.wrongSuffix}`);
    expect(m.getAttribute('role')).toBe('alert');
    expect(r.door.state().view).toBe('start');
    expect(r.door.state().session).toBeNull();
  });

  it('account result "server unavailable": the unreachable message', async () => {
    const r = await rig({ outcome: { kind: 'unreachable' } });
    await signIn(r);
    expect(q<HTMLElement>(r, '.dwfd-msg[data-kind="error"]').textContent).toBe(TODO_COPY.unreachable);
    expect(r.door.state().view).toBe('start');
  });

  it('editing the account name clears an old error', async () => {
    const r = await rig({ outcome: { kind: 'failed', reason: 'credentials_refused' } });
    await signIn(r);
    expect(r.doc.querySelector('.dwfd-msg')).not.toBeNull();
    type(r, 'dwfd-acct', 'otherone');
    expect(r.doc.querySelector('.dwfd-msg')).toBeNull();
  });

  it('prefills the form from the stored account', async () => {
    const r = await rig({ prefill: { username: 'lanternrunner', password: 'stored-pw' } });
    expect((r.doc.getElementById('dwfd-acct') as HTMLInputElement).value).toBe('lanternrunner');
    expect((r.doc.getElementById('dwfd-pw') as HTMLInputElement).value).toBe('stored-pw');
    expect(q<HTMLButtonElement>(r, 'form button[type="submit"]').disabled).toBe(false);
  });

  it('typing in the form does not reach the game\'s document-level key handlers', async () => {
    const r = await rig();
    const seen = vi.fn();
    r.doc.addEventListener('keydown', seen);
    r.doc.getElementById('dwfd-acct')!.dispatchEvent(new r.win.KeyboardEvent('keydown', { key: 'w', bubbles: true }));
    expect(seen).not.toHaveBeenCalled();
  });
});

describe('the game files card, each state', () => {
  it('choose: Start download is disabled until the consent box is ticked, and ticking alone sends nothing', async () => {
    const r = await rig();
    const consent = q<HTMLInputElement>(r, '.dwfd-option[data-primary] input');
    const start = q<HTMLButtonElement>(r, '.dwfd-option[data-primary] button');
    expect(start.textContent).toBe(START_COPY.startDownload);
    expect(start.disabled).toBe(true);
    start.click();
    expect(r.client.start).not.toHaveBeenCalled();
    consent.checked = true;
    consent.dispatchEvent(new r.win.Event('change', { bubbles: true }));
    expect(start.disabled).toBe(false);
    expect(r.client.start).not.toHaveBeenCalled();
    consent.checked = false;
    consent.dispatchEvent(new r.win.Event('change', { bubbles: true }));
    expect(start.disabled).toBe(true);
  });

  it('downloading: percent, size and eta, the progress bar, the three rows with their states, the reassurance and Cancel', async () => {
    const r = await rig();
    const consent = q<HTMLInputElement>(r, '.dwfd-option[data-primary] input');
    consent.checked = true;
    consent.dispatchEvent(new r.win.Event('change', { bubbles: true }));
    q<HTMLButtonElement>(r, '.dwfd-option[data-primary] button').click();
    await tick();
    expect(r.client.start).toHaveBeenCalledWith({ source: 'mega', consent: true });
    r.client.emit(progress({ bytesDone: 190 * 1048576, bytesTotal: 500 * 1048576, etaSeconds: 120, perFile: [file('local', 'done'), file('cell', 'downloading'), file('portal', 'pending')] }));
    expect(q<HTMLElement>(r, '.dwfd-pct').textContent).toBe('38%');
    expect(q<HTMLElement>(r, '.dwfd-progress-detail').textContent).toBe('190 of 500 MB · about 2 min left');
    const bar = q<HTMLElement>(r, '.dwfd-files [role="progressbar"]');
    expect(bar.getAttribute('aria-valuenow')).toBe('38');
    expect(bar.getAttribute('aria-label')).toBe(START_COPY.filesProgressLabel);
    expect([...r.doc.querySelectorAll('.dwfd-row')].map((li) => li.textContent)).toEqual([
      `${START_COPY.rowLanguage}${START_COPY.rowDone}`, `${START_COPY.rowWorld}${START_COPY.rowDownloading}`, `${START_COPY.rowArt}${START_COPY.rowWaiting}`]);
    expect(text(r)).toContain(START_COPY.keepGoing);
    // Another tick patches in place: the Cancel button node survives (keyboard focus is not lost).
    const cancel = [...r.doc.querySelectorAll('.dwfd-files button')].find((b) => b.textContent === START_COPY.cancelDownload) as HTMLButtonElement;
    r.client.emit(progress({ bytesDone: 250 * 1048576, bytesTotal: 500 * 1048576, etaSeconds: 60, perFile: [file('local', 'done'), file('cell', 'done'), file('portal', 'downloading')] }));
    expect(q<HTMLElement>(r, '.dwfd-pct').textContent).toBe('50%');
    expect([...r.doc.querySelectorAll('.dwfd-files button')].find((b) => b.textContent === START_COPY.cancelDownload)).toBe(cancel);
    cancel.click();
    await ticks();
    expect(r.client.cancel).toHaveBeenCalledTimes(1);
    expect(text(r)).toContain(START_COPY.startDownload); // back to the choice
  });

  it('ready: the green card; "Use different files" returns to the choice with consent cleared', async () => {
    const r = await rig();
    r.door.markFilesReady();
    expect(text(r)).toContain(START_COPY.filesReadyTitle);
    expect(text(r)).toContain(START_COPY.filesReadyBody);
    await expect(r.door.whenFilesReady()).resolves.toBeUndefined();
    const reset = [...r.doc.querySelectorAll('.dwfd-files button')].find((b) => b.textContent === START_COPY.useDifferent) as HTMLButtonElement;
    reset.click();
    expect(text(r)).toContain(START_COPY.downloadHeading);
    expect(q<HTMLButtonElement>(r, '.dwfd-option[data-primary] button').disabled).toBe(true);
  });

  it('opens with no request at all: mounting alone never touches the client', async () => {
    const r = await rig();
    expect(r.client.start).not.toHaveBeenCalled();
    expect(r.client.readState).not.toHaveBeenCalled();
  });
});

describe('after Continue: the select screen, the header, sign out, Remember me', () => {
  it('lists the returned characters under the app header with Signed in as and Sign out', async () => {
    const r = await rig({ outcome: LISTED_TWO });
    await signIn(r);
    expect(r.door.state().view).toBe('character');
    expect(r.door.root.dataset.view).toBe('character');
    expect(text(r)).toContain(SELECT_COPY.heading);
    expect([...r.doc.querySelectorAll('.dwfs-card .dwfs-card-name')].map((li) => li.textContent)).toEqual(['Aerin', 'Bram']);
    expect(q<HTMLElement>(r, '.dwfd-header').dataset.variant).toBe('app');
    expect(q<HTMLElement>(r, '.dwfd-signed').textContent).toBe(`${HEADER_COPY.signedInAs} lanternrunner`);
  });

  it('says so when the account has no characters', async () => {
    const r = await rig({ outcome: LISTED_NONE });
    await signIn(r);
    expect(text(r)).toContain(SELECT_COPY.nothingToPlay);
  });

  it('the header chip follows the files: a percent while downloading, "Game files ready" once done', async () => {
    const r = await rig();
    await signIn(r);
    r.door.markFilesReady();
    expect(q<HTMLElement>(r, '.dwfd-ready-chip').textContent).toBe(HEADER_COPY.filesReadyChip);
    r.door.show('start');
    expect(q<HTMLElement>(r, '.dwfd-header').dataset.variant).toBe('start'); // the Start header: links, no chip
    expect(r.doc.querySelector('.dwfd-ready-chip')).toBeNull();
  });

  it('the header shows download progress on the character view', async () => {
    const r = await rig();
    q<HTMLInputElement>(r, '.dwfd-option[data-primary] input').checked = true;
    q<HTMLInputElement>(r, '.dwfd-option[data-primary] input').dispatchEvent(new r.win.Event('change', { bubbles: true }));
    q<HTMLButtonElement>(r, '.dwfd-option[data-primary] button').click();
    await tick();
    r.client.emit(progress({ bytesDone: 310 * 1048576, bytesTotal: 500 * 1048576, etaSeconds: 60 }));
    await signIn(r);
    expect(q<HTMLElement>(r, '.dwfd-chip-pct').textContent).toBe('62%');
    expect(q<HTMLElement>(r, '.dwfd-chip [role="progressbar"]').getAttribute('aria-valuenow')).toBe('62');
  });

  it('the Remember me notices are on the screen after sign-in, as a status line: "kept" and "could not save"; none when it saved', async () => {
    const kept = await rig({ saveFails: ACCOUNT_RECORD_KEPT });
    await signIn(kept);
    const k = q<HTMLElement>(kept, '.dwfs-notice');
    expect(k.hidden).toBe(false);
    expect(k.textContent).toBe(TODO_COPY.recordKept);
    expect(k.getAttribute('role')).toBe('status');
    const failed = await rig({ saveFails: true });
    await signIn(failed);
    expect(q<HTMLElement>(failed, '.dwfs-notice').textContent).toBe(TODO_COPY.rememberFailed);
    const ok = await rig();
    await signIn(ok);
    expect(q<HTMLElement>(ok, '.dwfs-notice').hidden).toBe(true);
    expect(q<HTMLElement>(ok, '.dwfs-notice').textContent).toBe('');
  });

  it('Sign out returns to Start with the password gone from the form', async () => {
    const r = await rig();
    await signIn(r);
    q<HTMLButtonElement>(r, '.dwfd-linkbtn').click();
    expect(r.door.state().view).toBe('start');
    expect(r.door.state().session).toBeNull();
    expect((r.doc.getElementById('dwfd-pw') as HTMLInputElement).value).toBe('');
  });

  it('Remember me ON (the default) saves; unticked saves nothing and the tab keeps the credential', async () => {
    const on = await rig();
    await signIn(on);
    expect(on.saves).toEqual([['dreamweave', 'lanternrunner', 'hunter2hunter2']]);

    const off = await rig();
    const box = q<HTMLInputElement>(off, '.dwfd-check input');
    box.checked = false;
    box.dispatchEvent(new off.win.Event('change', { bubbles: true }));
    await signIn(off);
    expect(off.saves).toEqual([]);
    expect(off.door.state().session).toMatchObject({ username: 'lanternrunner', password: 'hunter2hunter2' });
  });

  it('Remember me through the real store: the v1 record is written on ON, absent on OFF', async () => {
    const b = memoryBackend();
    setAccountBackend(b);
    try {
      const { win, doc } = await dom();
      const door = createFrontDoor({
        doc,
        clock: instantClock(), // the ACE release gate never waits here (timing: verify-dreamweave-frontdoor-handoff.ts)
        account: { server: 'dreamweave', bridgeUrl: 'wss://x', welcomeDelayMs: 0, list: async () => LISTED_TWO, save: saveSignedInAccount, getStored: getAccount },
        files: { client: () => fakeClient() as unknown as FilesClientLike, pick: async () => [] },
      });
      const r: Rig = { door, doc, win, client: fakeClient(), saves: [], lists: [] };
      const box = q<HTMLInputElement>(r, '.dwfd-check input');
      box.checked = false;
      box.dispatchEvent(new win.Event('change', { bubbles: true }));
      await signIn(r);
      expect(b.data.size).toBe(0);
      door.signOut();
      box.checked = true;
      box.dispatchEvent(new win.Event('change', { bubbles: true }));
      await signIn(r);
      expect(await getAccount('dreamweave')).toMatchObject({ v: 1, server: 'dreamweave', username: 'lanternrunner', password: 'hunter2hunter2', claimed: true });
    } finally { setAccountBackend(null); }
  });

  it('a later step can replace the character view through the router API', async () => {
    const r = await rig();
    r.door.setView('character', ({ doc, state }) => {
      const el = doc.createElement('div');
      el.className = 'step4-view';
      return { el, update: () => { el.textContent = `slots:${state().session?.characters.length ?? 0}`; } };
    });
    await signIn(r);
    expect(q<HTMLElement>(r, '.step4-view').textContent).toBe('slots:2');
  });
});

// -------------------------------------------------------------------------
describe('the (i) tooltip', () => {
  async function mountTip() {
    const { win, doc } = await dom();
    const t = tip(doc, 'About this thing', 'About thing');
    doc.body.append(t.root);
    return { win, doc, t };
  }

  it('is a labelled button described by a role=tooltip box, closed at first', async () => {
    const { t } = await mountTip();
    expect(t.button.getAttribute('aria-label')).toBe('About thing');
    expect(t.box.getAttribute('role')).toBe('tooltip');
    expect(t.button.getAttribute('aria-describedby')).toBe(t.box.id);
    expect(t.isOpen()).toBe(false);
    expect(t.button.getAttribute('aria-expanded')).toBe('false');
  });

  it('KEYBOARD: focusing the button opens it, blurring closes it, Escape closes it while focused', async () => {
    const { t } = await mountTip();
    t.button.focus();
    expect(t.isOpen()).toBe(true);
    expect(t.button.getAttribute('aria-expanded')).toBe('true');
    t.button.dispatchEvent(new (t.button.ownerDocument.defaultView as any).KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(t.isOpen()).toBe(false);
    t.button.focus(); // already focused: no new event, stays closed until re-focus
    t.button.blur();
    t.button.focus();
    expect(t.isOpen()).toBe(true);
    t.button.blur();
    expect(t.isOpen()).toBe(false);
  });

  it('HOVER: opens on pointer enter and closes on leave', async () => {
    const { win, t } = await mountTip();
    t.root.dispatchEvent(new win.MouseEvent('mouseenter'));
    expect(t.isOpen()).toBe(true);
    t.root.dispatchEvent(new win.MouseEvent('mouseleave'));
    expect(t.isOpen()).toBe(false);
  });

  it('TAP: a tap opens it and pins it (a touch tap may not focus), the next tap or a tap elsewhere closes it', async () => {
    const { win, doc, t } = await mountTip();
    t.button.click();
    expect(t.isOpen()).toBe(true);
    t.root.dispatchEvent(new win.MouseEvent('mouseleave')); // finger lifts: still open
    expect(t.isOpen()).toBe(true);
    t.button.click();
    expect(t.isOpen()).toBe(false);
    t.button.click();
    expect(t.isOpen()).toBe(true);
    doc.body.dispatchEvent(new win.Event('pointerdown', { bubbles: true }));
    expect(t.isOpen()).toBe(false);
  });
});

// -------------------------------------------------------------------------
describe('the boot gate hands the first-run slot to the front door', () => {
  const READY = (): DatStateV1 => ({ ...emptyState(), files: { portal: pinnedFile('portal'), cell: pinnedFile('cell'), local: pinnedFile('local') } });
  const gateClient = (read: () => DatStateV1 | null) => ({ sweep: async () => ({ ok: true }), readState: async () => read(), dispose: vi.fn() });
  const fakeDoor = () => {
    let release!: () => void;
    const door = {
      whenFilesReady: vi.fn(() => new Promise<void>((r) => { release = r; })),
      markFilesReady: vi.fn(),
      needFiles: vi.fn(),
    };
    return { door: door as unknown as FrontDoor, spies: door, release: () => release() };
  };

  it('files not ready: the door is mounted with the bridge URL, the gate waits on it, and resolves once the files are really ready', async () => {
    const { door, spies, release } = fakeDoor();
    let mountedWith: { bridgeUrl: string } | null = null;
    let state: DatStateV1 | null = null;
    const client = gateClient(() => state);
    let result: { firstRun: boolean } | null = null;
    const p = dreamweaveBootGate({
      makeClient: () => client as never, verifyFiles: async () => [], runtimeConfig: { bridgeUrl: 'wss://relay.test/relay' },
      frontDoor: (o) => { mountedWith = o; return door; },
    }).then((r) => { result = r; });
    await ticks(6);
    expect(mountedWith).toMatchObject({ bridgeUrl: 'wss://relay.test/relay' });
    expect(spies.needFiles).toHaveBeenCalled();
    expect(spies.whenFilesReady).toHaveBeenCalledTimes(1);
    expect(result).toBeNull(); // the gate waits for the door
    state = READY();
    release();
    await p;
    expect(result).toEqual({ firstRun: true });
    expect(spies.markFilesReady).not.toHaveBeenCalled();
    expect(client.dispose).toHaveBeenCalled();
  });

  it('files already ready: no wait, and the door is still mounted and told the files are ready', async () => {
    const { door, spies } = fakeDoor();
    const mount = vi.fn(() => door);
    const r = await dreamweaveBootGate({ makeClient: () => gateClient(READY) as never, verifyFiles: async () => [], runtimeConfig: { bridgeUrl: 'wss://x' }, frontDoor: mount });
    expect(r).toEqual({ firstRun: false });
    expect(mount).toHaveBeenCalledTimes(1);
    expect(spies.whenFilesReady).not.toHaveBeenCalled();
    expect(spies.markFilesReady).toHaveBeenCalledTimes(1);
  });

  it('the old creator offer is not made while the door is active', async () => {
    const { door } = fakeDoor();
    const onboarding = { needsCharacter: vi.fn(async () => true), firstRunEntry: vi.fn(), offerStandalone: vi.fn(async () => undefined) };
    await dreamweaveBootGate({ makeClient: () => gateClient(READY) as never, verifyFiles: async () => [], runtimeConfig: { bridgeUrl: 'wss://x' }, frontDoor: () => door, onboarding: onboarding as never });
    expect(onboarding.offerStandalone).not.toHaveBeenCalled();
    expect(onboarding.needsCharacter).not.toHaveBeenCalled();
  });

  it('frontDoor: null, or an explicit showFirstRun, keeps the old first-run path (the door is never mounted)', async () => {
    const mount = vi.fn();
    const shown = vi.fn();
    for (const extra of [{ explicit: true }, { explicit: false }]) {
      let state: DatStateV1 | null = null;
      const showFirstRun = async (): Promise<void> => { shown(); state = READY(); };
      const r = await dreamweaveBootGate({
        makeClient: () => gateClient(() => state) as never, verifyFiles: async () => [], runtimeConfig: { bridgeUrl: 'wss://x' },
        ...(extra.explicit ? { frontDoor: mount as never } : { frontDoor: null }), showFirstRun,
      });
      expect(r.firstRun).toBe(true);
    }
    expect(shown).toHaveBeenCalledTimes(2);
    expect(mount).not.toHaveBeenCalled();
  });
});

// -------------------------------------------------------------------------
describe('review fixes: old auto-login off while the door is up, config flag, mount failure, a11y', () => {
  it('F3: while the door is mounted the stored login does not auto-run and the banner refresh is a no-op; disposing it restores both', async () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    const rec = { v: 1 as const, server: 'dreamweave', username: 'wanderer42', password: 'pw', createdAt: 1, claimed: false, characters: [] };
    const getAccountFn = vi.fn(async () => rec);
    setReturnSourceForTest({ getAccount: getAccountFn, markClaimed: async () => undefined, updatePassword: async () => undefined });
    await returnFilesReady();
    const r = await rig();
    expect(isFrontDoorActive()).toBe(true);
    const calls = getAccountFn.mock.calls.length;
    returnRefreshBanner();
    expect(getAccountFn.mock.calls.length).toBe(calls);
    expect(returnTakeAutoLogin()).toBeNull();
    r.door.dispose();
    expect(isFrontDoorActive()).toBe(false);
    (globalThis as { document?: Document }).document = r.doc; // the claim banner the refresh may show builds on the global document
    try {
      returnRefreshBanner();
      await ticks(3);
    } finally { delete (globalThis as { document?: Document }).document; }
    expect(getAccountFn.mock.calls.length).toBeGreaterThan(calls);
    expect(returnTakeAutoLogin()).toMatchObject({ username: 'wanderer42' });
  });

  it('F4: the front door is OFF by default: runtime config has no flag, and the boot gate keeps the first-run screen', async () => {
    const cfg = resolveRuntimeConfig({ edition: 'dreamweave', bridgeUrl: 'wss://relay.test/relay' }, '', false);
    expect(cfg.frontDoor).toBeUndefined();
    expect('frontDoor' in cfg).toBe(false);
    expect(resolveRuntimeConfig({ edition: 'dreamweave', frontDoor: true }, '', false).frontDoor).toBe(true);
    expect(resolveRuntimeConfig({ edition: 'dreamweave', frontDoor: 'yes' }, '', false).frontDoor).toBeUndefined();
    expect(resolveRuntimeConfig({ edition: 'dreamweave' }, '?frontDoor=1', false).frontDoor).toBeUndefined(); // a URL cannot switch it on in a deployed build
    expect(resolveRuntimeConfig({ edition: 'dreamweave' }, '?frontDoor=1', true).frontDoor).toBe(true);
    expect(resolveRuntimeConfig({ edition: 'webac', frontDoor: true }, '', false).frontDoor).toBeUndefined(); // upstream stays key for key

    // The gate with a runtime config that lacks the flag does what it does today: the old first-run screen.
    const gate = async (frontDoor: boolean | undefined) => {
      const mount = vi.fn();
      const shown = vi.fn();
      let state: DatStateV1 | null = null;
      await dreamweaveBootGate({
        makeClient: () => ({ sweep: async () => ({ ok: true }), readState: async () => state, dispose: () => undefined }) as never,
        verifyFiles: async () => [], runtimeConfig: { bridgeUrl: 'wss://x', ...(frontDoor === undefined ? {} : { frontDoor }) },
        showFirstRun: async () => { shown(); state = { ...emptyState(), files: { portal: pinnedFile('portal'), cell: pinnedFile('cell'), local: pinnedFile('local') } }; },
      });
      return { mount, shown };
    };
    expect((await gate(undefined)).shown).toHaveBeenCalled();
  });

  it('F4: with the flag on (config.runtimeConfig.frontDoor) and no override, the door is the one mounted', async () => {
    const mounted = vi.fn();
    const door = { whenFilesReady: async () => undefined, markFilesReady: vi.fn(), needFiles: vi.fn() } as unknown as FrontDoor;
    await dreamweaveBootGate({
      makeClient: () => ({ sweep: async () => ({ ok: true }), readState: async () => ({ ...emptyState(), files: { portal: pinnedFile('portal'), cell: pinnedFile('cell'), local: pinnedFile('local') } }), dispose: () => undefined }) as never,
      verifyFiles: async () => [], runtimeConfig: { bridgeUrl: 'wss://x', frontDoor: true }, frontDoor: (o) => { mounted(o); return door; },
    });
    expect(mounted).toHaveBeenCalledTimes(1);
  });

  it('F7: a door that throws on mount is logged, the first-run screen takes over, and the gate still resolves', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { win, doc } = await dom();
    (globalThis as { document?: Document }).document = doc;
    try {
      let state: DatStateV1 | null = null;
      const client = {
        sweep: async () => ({ ok: true }), readState: async () => state, dispose: vi.fn(), onProgress: () => () => undefined,
        start: vi.fn(async () => { state = { ...emptyState(), files: { portal: pinnedFile('portal'), cell: pinnedFile('cell'), local: pinnedFile('local') } }; return OK; }),
      };
      let result: { firstRun: boolean } | null = null;
      const p = dreamweaveBootGate({
        makeClient: () => client as never, verifyFiles: async () => [], runtimeConfig: { bridgeUrl: 'wss://x' },
        frontDoor: () => { throw new Error('boom'); },
      }).then((r) => { result = r; });
      await ticks(10);
      expect(doc.getElementById('dreamweave-first-run')).not.toBeNull(); // the old first-run plate
      expect(err).toHaveBeenCalledWith(expect.stringContaining('front door failed'), expect.any(Error));
      expect(result).toBeNull();
      const box = doc.querySelector<HTMLInputElement>('.first-run-consent-box')!;
      box.checked = true;
      box.dispatchEvent(new win.Event('change', { bubbles: true }));
      doc.querySelector<HTMLButtonElement>('.first-run-start')!.click();
      await p; // the screen shows "ready" for its short pause, then the gate re-checks and resolves
      expect(result).toEqual({ firstRun: true });
      expect(client.dispose).toHaveBeenCalled();
    } finally { delete (globalThis as { document?: Document }).document; err.mockRestore(); }
  });

  it('F8: the password toggle names itself and reports pressed; the (i) is not inside a label; links open a new tab safely; the account field is focused', async () => {
    const r = await rig();
    const toggle = q<HTMLButtonElement>(r, '.dwfd-input-toggle');
    expect(toggle.getAttribute('aria-label')).toBe(START_COPY.showPasswordLabel);
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    toggle.click();
    expect(toggle.getAttribute('aria-label')).toBe(START_COPY.showPasswordLabel); // fixed label; aria-pressed flips
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(r.doc.querySelector('label .dwfd-tip')).toBeNull();
    for (const a of r.doc.querySelectorAll<HTMLAnchorElement>('.dwfd-nav a')) { expect(a.target).toBe('_blank'); expect(a.rel).toBe('noopener noreferrer'); }
    expect(r.doc.activeElement?.id).toBe('dwfd-acct');
  });

  it('F8: an error marks both fields aria-invalid and points them at the message; typing clears it', async () => {
    const r = await rig({ outcome: { kind: 'failed', reason: 'credentials_refused' } });
    await signIn(r);
    const msg = q<HTMLElement>(r, '.dwfd-msg');
    for (const id of ['dwfd-acct', 'dwfd-pw']) {
      const i = r.doc.getElementById(id)!;
      expect(i.getAttribute('aria-invalid')).toBe('true');
      expect(i.getAttribute('aria-describedby')).toBe(msg.id);
    }
    type(r, 'dwfd-acct', 'x');
    expect(r.doc.getElementById('dwfd-acct')!.hasAttribute('aria-invalid')).toBe(false);
  });

  it('F8: tip().dispose removes the page listener, and the view disposes its tips', async () => {
    const { win, doc } = await dom();
    const t = tip(doc, 'x', 'y');
    doc.body.append(t.root);
    t.button.click();
    t.dispose();
    doc.body.dispatchEvent(new win.Event('pointerdown', { bubbles: true }));
    expect(t.isOpen()).toBe(true); // no longer listening
    const r = await rig();
    const spy = vi.spyOn(r.doc, 'removeEventListener');
    r.door.show('character'); // the start view is replaced, so its tips are disposed
    expect(spy.mock.calls.filter((c) => c[0] === 'pointerdown').length).toBe(3);
  });

  it('F6: Sign out with a remembered claimed account deletes the record; one with characters, or unclaimed, stays', async () => {
    const b = memoryBackend();
    setAccountBackend(b);
    try {
      const mk = async (): Promise<Rig> => {
        const { win, doc } = await dom();
        const door = createFrontDoor({
          doc,
          clock: instantClock(),
          account: { server: 'dreamweave', bridgeUrl: 'wss://x', welcomeDelayMs: 0, list: async () => LISTED_TWO, save: saveSignedInAccount, forget: forgetSignedInAccount, getStored: getAccount },
          files: { client: () => fakeClient() as unknown as FilesClientLike, pick: async () => [] },
        });
        return { door, doc, win, client: fakeClient(), saves: [], lists: [] };
      };
      const r = await mk();
      await signIn(r);
      expect(b.data.size).toBe(1);
      r.door.signOut();
      await ticks(4);
      expect(b.data.size).toBe(0);
      // A record that has characters is only signed out of, never deleted.
      const r2 = await mk();
      await signIn(r2);
      await b.modify('dreamweave', (v) => ({ ...(v as object), characters: [{ name: 'Aerin', createdAt: 5 }] }));
      r2.door.signOut();
      await ticks(4);
      expect(b.data.size).toBe(1);
      expect(r2.door.state().session).toBeNull();
    } finally { setAccountBackend(null); }
  });

  it('N1: a first render that throws leaves no door in the body, the auto-login flag off, and the gate falls back to the first-run plate', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { win, doc } = await dom();
    (globalThis as { document?: Document }).document = doc;
    try {
      const real = await import('../packages/renderer/src/dreamweave/frontdoor/frontDoor.js');
      const broken = () => real.createFrontDoor({
        doc,
        clock: instantClock(),
        account: { server: 'dreamweave', bridgeUrl: 'wss://x', list: async () => LISTED_TWO, save: async () => undefined, getStored: async () => null },
        files: { client: () => fakeClient() as unknown as FilesClientLike, pick: async () => [] },
        prefill: async () => null,
        // A view that throws on its first update, i.e. in the first render after the root is in the body.
      });
      // Drive the throw through the real createFrontDoor: sabotage the doc so the first render's header build fails.
      const origCreate = doc.createElement.bind(doc);
      let n = 0;
      doc.createElement = ((tag: string, o?: unknown) => { if (tag === 'header' && n++ === 0) throw new Error('render boom'); return origCreate(tag, o as never); }) as typeof doc.createElement;
      expect(broken).toThrow('render boom');
      doc.createElement = origCreate as typeof doc.createElement;
      expect(doc.getElementById(FRONT_DOOR_ROOT_ID)).toBeNull();
      expect(isFrontDoorActive()).toBe(false);

      // Through the boot gate: the real mount throws the same way once, and the first-run plate takes over.
      let state: DatStateV1 | null = null;
      const client = {
        sweep: async () => ({ ok: true }), readState: async () => state, dispose: vi.fn(), onProgress: () => () => undefined,
        start: vi.fn(async () => { state = { ...emptyState(), files: { portal: pinnedFile('portal'), cell: pinnedFile('cell'), local: pinnedFile('local') } }; return OK; }),
      };
      let first = true;
      doc.createElement = ((tag: string, o?: unknown) => { if (tag === 'header' && first) { first = false; throw new Error('render boom'); } return origCreate(tag, o as never); }) as typeof doc.createElement;
      const p = dreamweaveBootGate({
        makeClient: () => client as never, verifyFiles: async () => [], runtimeConfig: { bridgeUrl: 'wss://x', frontDoor: true },
        frontDoor: (o) => real.createFrontDoor({
          doc, clock: instantClock(), account: { server: 'dreamweave', bridgeUrl: o.bridgeUrl, list: async () => LISTED_TWO, save: async () => undefined, getStored: async () => null },
          files: { client: () => client as never, pick: async () => [] }, prefill: async () => null,
        }),
      });
      await ticks(10);
      expect(doc.getElementById(FRONT_DOOR_ROOT_ID)).toBeNull();
      expect(isFrontDoorActive()).toBe(false);
      expect(doc.getElementById('dreamweave-first-run')).not.toBeNull();
      const box = doc.querySelector<HTMLInputElement>('.first-run-consent-box')!;
      box.checked = true;
      box.dispatchEvent(new win.Event('change', { bubbles: true }));
      doc.querySelector<HTMLButtonElement>('.first-run-start')!.click();
      expect(await p).toEqual({ firstRun: true });
    } finally { delete (globalThis as { document?: Document }).document; err.mockRestore(); }
  });

  it('N2: when the door fails, the fallback keeps the old creator offer', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { win, doc } = await dom();
    (globalThis as { document?: Document }).document = doc;
    try {
      let state: DatStateV1 | null = null;
      const client = {
        sweep: async () => ({ ok: true }), readState: async () => state, dispose: vi.fn(), onProgress: () => () => undefined,
        start: vi.fn(async () => { state = { ...emptyState(), files: { portal: pinnedFile('portal'), cell: pinnedFile('cell'), local: pinnedFile('local') } }; return OK; }),
      };
      const onboarding = { needsCharacter: vi.fn(async () => true), firstRunEntry: vi.fn(() => ({ label: 'Create your character while you wait', open: async () => 'closed' as const })), offerStandalone: vi.fn(async () => undefined) };
      const p = dreamweaveBootGate({
        makeClient: () => client as never, verifyFiles: async () => [], runtimeConfig: { bridgeUrl: 'wss://x', frontDoor: true },
        frontDoor: () => { throw new Error('boom'); }, onboarding: onboarding as never,
      });
      await ticks(10);
      expect(doc.querySelector('.first-run-create-character')).not.toBeNull(); // the creator button of the old screen
      const box = doc.querySelector<HTMLInputElement>('.first-run-consent-box')!;
      box.checked = true;
      box.dispatchEvent(new win.Event('change', { bubbles: true }));
      doc.querySelector<HTMLButtonElement>('.first-run-start')!.click();
      await p;
      expect(onboarding.firstRunEntry).toHaveBeenCalled();
      expect(onboarding.offerStandalone).toHaveBeenCalled();
    } finally { delete (globalThis as { document?: Document }).document; err.mockRestore(); }
  });

  it('N3: returnLauncherShown does not refresh the banner while the door is active', async () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    const getAccountFn = vi.fn(async () => null);
    setReturnSourceForTest({ getAccount: getAccountFn, markClaimed: async () => undefined, updatePassword: async () => undefined });
    await returnFilesReady();
    const r = await rig();
    const calls = getAccountFn.mock.calls.length;
    returnLauncherShown();
    await tick();
    expect(getAccountFn.mock.calls.length).toBe(calls);
    r.door.dispose();
    returnLauncherShown();
    await tick();
    expect(getAccountFn.mock.calls.length).toBeGreaterThan(calls);
  });
});
