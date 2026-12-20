/**
 * TELEM.attack-repeat-stuck-early-check (2026-12-19) — prod, end of retail on an ACE world, twice: a bow repeat ended
 * by a selection change and the body was still in the server's Reload 2 s later (`attack_repeat_stuck`, `none_yet`).
 * ACE pairs every Reload with a Ready 0.16-0.64 s later (Player_Missile.cs LaunchMissile) and our client applies a
 * Ready that arrives, so the one event could not say whether the Ready never came, a new shot's Reload was sampled,
 * or the weapon was a slow one. Telemetry only:
 *   - the stuck event counts what happened since the repeat ended (server motions, attacks sent, presses, keys) and
 *     names the last server motion, the kind of the new selection and the weapon class;
 *   - after `none_yet` the reporter keeps watching and posts `attack_repeat_stuck_end` once with how the hold ended.
 *
 * The real AttackRepeatReporter (and, with the DATs, the real MotionManager + CharacterAnimController fed the
 * server's Aim → Reload with and without its Ready) → the bridge's sanitizer.
 */
import { describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import type { RepeatEndInfo } from '../packages/renderer/src/controllers/AttackRequest.js';
import {
  AttackRepeatReporter, INPUT_RELEASE_WINDOW_MS, SELECTION_KINDS, STUCK_CHECK_MS, STUCK_ENDED_BY, STUCK_END_WATCH_MS, STUCK_PER_WINDOW, STUCK_RELEASE_MIN_MS,
  WEAPON_CLASSES, weaponClassOfStyle, type AttackBodyState, type AttackRepeatEvent, type SelectionKind,
} from '../packages/renderer/src/telemetry/AttackRepeatReporter.js';
import {
  ATTACK_REPEAT_OUTCOMES, ATTACK_REPEAT_SELECTION_KINDS, ATTACK_REPEAT_WEAPON_CLASSES, STUCK_ENDED_BY as BRIDGE_ENDED_BY,
  isAttackRepeatOutcome, sanitizeClientAttackRepeat,
} from '../services/ws-tcp-bridge/src/clientWorld.js';

const RELOAD = 0x40000016;
const READY = 0x41000003;
const BOW = 0x8000003f;
const TARGET = 0x80001234;

const END: RepeatEndInfo = {
  reason: 'selection', error: null, mode: 'missile', target: TARGET, shots: 0, recommences: 0,
  sinceDoneMs: null, sinceCommenceMs: null, sinceSentMs: 642,
};

interface RigOptions { era?: string; selection?: SelectionKind; style?: number | null; body?: () => AttackBodyState }

function rig(o: RigOptions = {}) {
  let ms = 500_000;
  let held = true;
  const posted: AttackRepeatEvent[] = [];
  const listeners: Record<string, Array<() => void>> = {};
  const doc = { visibilityState: 'visible', addEventListener: (t: string, f: () => void) => { (listeners[`doc:${t}`] ??= []).push(f); } };
  const win = { addEventListener: (t: string, f: () => void) => { (listeners[`win:${t}`] ??= []).push(f); } };
  const reporter = new AttackRepeatReporter({
    endpoint: 'https://bridge.example/client-preworld', build: 'test', trace: 'abcdef0123456789', era: () => o.era ?? 'eor', server: () => null,
    body: o.body ?? (() => ({ forward: held ? RELOAD : READY, heldByServer: held, motionsPending: held, controlledByServer: true, moveToActive: false })),
    targetAlive: () => true,
    selectionKind: () => o.selection ?? 'creature',
    combatStyle: () => (o.style === undefined ? BOW : o.style),
    now: () => ms,
    send: (_url, body) => { posted.push(JSON.parse(body) as AttackRepeatEvent); },
  });
  reporter.install(win as never, doc as never);
  const run = (totalMs: number) => { for (let t = 0; t < totalMs; t += 20) { ms += 20; reporter.tick(); } };
  return {
    reporter, posted, run,
    setHeld: (v: boolean) => { held = v; },
    fire: (key: string) => { for (const f of listeners[key] ?? []) f(); },
    hide: () => { doc.visibilityState = 'hidden'; for (const f of listeners['doc:visibilitychange'] ?? []) f(); },
    of: (outcome: AttackRepeatEvent['outcome']) => posted.filter(e => e.outcome === outcome),
  };
}

/** The repeat ends with the body in the server's Reload, the Reload having arrived 300 ms before; `none_yet` posts at 2 s. */
function stuckRig(o: RigOptions = {}) {
  const r = rig(o);
  r.reporter.serverMotion({ movementType: 0, forwardCommand: 0x16 }); // the Reload
  r.run(300);
  r.reporter.ended(END);
  r.run(STUCK_CHECK_MS + 20);
  expect(r.of('attack_repeat_stuck')).toHaveLength(1);
  expect(r.of('attack_repeat_stuck')[0]).toMatchObject({ endedBy: 'none_yet' });
  expect(r.of('attack_repeat_stuck_end')).toEqual([]);
  return r;
}

describe('attack_repeat_stuck says what happened since the repeat ended', () => {
  it('one Reload held with nothing after it: no server motion, no attack, no input since the end; the Reload is the last server motion', () => {
    const r = stuckRig();
    const stuck = r.of('attack_repeat_stuck')[0];
    expect(stuck).toMatchObject({
      outcome: 'attack_repeat_stuck', reason: 'selection', mode: 'missile', forward: '40000016', heldByServer: true, endedBy: 'none_yet',
      serverMotionsSinceEnd: 0, lastServerForward: '16', lastServerMoveType: 0, attacksSentSinceEnd: 0, attackPresses: 0, moveKeys: 0,
      selection: 'creature', weapon: 'bow', style: '3f',
    });
    expect(stuck.sinceServerMotionMs).toBeGreaterThanOrEqual(300 + STUCK_CHECK_MS);
    expect(stuck.sinceServerMotionMs).toBeLessThan(300 + STUCK_CHECK_MS + 100);
  });

  // TELEM.attack-repeat-stuck-unbroken-hold (2026-12-20): a Reload 0.4 s old at the 2 s read is no longer posted; it is
  // watched until it has been held STUCK_RELEASE_MIN_MS (posted, with the counters that tell it from one old Reload) or
  // its Ready comes (nothing).
  const newShot = () => {
    const r = rig();
    r.reporter.serverMotion({ movementType: 0, forwardCommand: 0x16 });
    r.reporter.ended(END);
    r.setHeld(false);
    r.run(400); // the first shot's Ready
    r.reporter.serverMotion({ movementType: 0, forwardCommand: 0x03 });
    r.run(1200);
    r.reporter.attackSent(); // UseTime's send for a key held across the selection change: no press after the end
    r.reporter.serverMotion({ movementType: 8, forwardCommand: 0 }); // ACE's TurnToObject
    r.reporter.serverMotion({ movementType: 0, forwardCommand: 0x1e }); // AimLevel
    r.reporter.serverMotion({ movementType: 0, forwardCommand: 0x16 }); // the new shot's Reload
    r.setHeld(true);
    r.run(STUCK_CHECK_MS - 1600 + 20);
    expect(r.of('attack_repeat_stuck')).toEqual([]);
    return r;
  };

  it('a new shot\'s Reload met by the 2 s read is not a stall: its Ready 0.5 s after it, nothing posted', () => {
    const r = newShot();
    r.run(100);
    r.reporter.serverMotion({ movementType: 0, forwardCommand: 0x03 });
    r.setHeld(false);
    r.run(STUCK_END_WATCH_MS + 10_000);
    expect(r.of('attack_repeat_stuck')).toEqual([]);
    expect(r.of('attack_repeat_stuck_end')).toEqual([]);
  });

  it('a new shot\'s Reload never followed by a Ready reads differently from one old Reload: an attack sent and server motions since the end, held just over the threshold', () => {
    const r = newShot();
    r.run(STUCK_RELEASE_MIN_MS - 400);
    const stuck = r.of('attack_repeat_stuck');
    expect(stuck).toHaveLength(1);
    expect(stuck[0]).toMatchObject({ endedBy: 'none_yet', serverMotionsSinceEnd: 4, attacksSentSinceEnd: 1, lastServerForward: '16', lastServerMoveType: 0, attackPresses: 0 });
    expect(stuck[0].heldMs).toBeGreaterThanOrEqual(STUCK_RELEASE_MIN_MS);
    expect(stuck[0].heldMs).toBeLessThan(STUCK_RELEASE_MIN_MS + 40);
    expect(stuck[0].sinceServerMotionMs).toBeLessThan(STUCK_RELEASE_MIN_MS + 60);
    expect(stuck[0].stuckMs).toBeLessThan(1600 + STUCK_RELEASE_MIN_MS + 60);
  });

  it('the last server motion is named when it was a MoveTo / TurnTo, and absent before any arrived this session', () => {
    const turn = rig();
    turn.reporter.ended(END);
    turn.run(500);
    turn.reporter.serverMotion({ movementType: 8, forwardCommand: 0 });
    turn.run(STUCK_CHECK_MS);
    expect(turn.of('attack_repeat_stuck')[0]).toMatchObject({ serverMotionsSinceEnd: 1, lastServerForward: '0', lastServerMoveType: 8 });

    const none = rig();
    none.reporter.serverMotion({ movementType: 0, forwardCommand: 0x16 });
    none.reporter.sessionStarted(); // a new world session: the last one's motion is not this one's
    none.reporter.ended(END);
    none.run(STUCK_CHECK_MS + 20);
    expect(none.of('attack_repeat_stuck')[0]).toMatchObject({ serverMotionsSinceEnd: 0, sinceServerMotionMs: null, lastServerForward: null, lastServerMoveType: null });
  });

  it('the kind of the new selection and the weapon class are read when the repeat ends, on the ended event too', () => {
    for (const [selection, style, weapon, hex] of [
      ['item', 0x80000041, 'crossbow', '41'], ['none', 0x8000013b, 'atlatl', '13b'], ['other', 0x80000047, 'thrown', '47'],
      ['creature', 0x8000003e, 'melee', '3e'],
    ] as const) {
      const r = rig({ selection, style });
      r.reporter.ended(END);
      r.run(STUCK_CHECK_MS + 20);
      expect(r.of('attack_repeat_ended')[0], weapon).toMatchObject({ selection, weapon, style: hex });
      expect(r.of('attack_repeat_stuck')[0], weapon).toMatchObject({ selection, weapon, style: hex });
      expect('serverMotionsSinceEnd' in r.of('attack_repeat_ended')[0]).toBe(false); // the counters are the stuck events'
    }
    const unknown = rig({ style: null });
    unknown.reporter.ended(END);
    unknown.run(STUCK_CHECK_MS + 20);
    expect(unknown.of('attack_repeat_stuck')[0]).toMatchObject({ weapon: null, style: null });
  });

  it('weaponClassOfStyle: every missile style has its class, anything unlisted is "other"', () => {
    expect(weaponClassOfStyle(0x8000003f)).toBe('bow');
    expect(weaponClassOfStyle(0x80000041)).toBe('crossbow');
    expect(weaponClassOfStyle(0x8000013b)).toBe('atlatl');
    expect([0x80000043, 0x80000047, 0x8000013c].map(weaponClassOfStyle)).toEqual(['thrown', 'thrown', 'thrown']);
    expect(weaponClassOfStyle(0x80000049)).toBe('magic');
    expect(weaponClassOfStyle(0x8000003d)).toBe('peace');
    expect(weaponClassOfStyle(0x80000999)).toBe('other');
    expect(weaponClassOfStyle(0)).toBeNull();
    expect(weaponClassOfStyle(null)).toBeNull();
  });
});

describe('attack_repeat_stuck_end: how a hold reported as none_yet ended, once', () => {
  it('server_ready: a server motion takes the body out of the pose', () => {
    const r = stuckRig();
    r.run(3000);
    r.reporter.serverMotion({ movementType: 0, forwardCommand: 0x03 });
    r.setHeld(false);
    r.run(40);
    const end = r.of('attack_repeat_stuck_end');
    expect(end).toHaveLength(1);
    expect(end[0]).toMatchObject({
      outcome: 'attack_repeat_stuck_end', endedBy: 'server_ready', reason: 'selection', mode: 'missile', forward: '41000003', heldByServer: false,
      serverMotionsSinceEnd: 1, lastServerForward: '3', attacksSentSinceEnd: 0, attackPresses: 0, moveKeys: 0, selection: 'creature', weapon: 'bow',
    });
    expect(end[0].stuckMs).toBeGreaterThanOrEqual(STUCK_CHECK_MS + 3000);
    expect(end[0].stuckMs).toBeLessThan(STUCK_CHECK_MS + 3200);
    r.run(STUCK_END_WATCH_MS + 5000);
    expect(r.of('attack_repeat_stuck_end')).toHaveLength(1);
    expect(r.of('attack_repeat_stuck')).toHaveLength(1);
  });

  it('move_key: the body leaves the pose right after a movement key', () => {
    const r = stuckRig();
    r.run(4000);
    r.reporter.releasing('move_key'); // main.ts onAbortAutomaticAttack, before TakeControlFromServer's StopCompletely
    r.setHeld(false);
    r.run(20);
    expect(r.of('attack_repeat_stuck_end')).toMatchObject([{ endedBy: 'move_key', moveKeys: 1, attackPresses: 0, serverMotionsSinceEnd: 0, heldByServer: false }]);
  });

  it('attack_press: only when the press frees the body (AC1999\'s StopCompletely); end of retail\'s presses under server control are counted and the hold goes on', () => {
    const freed = stuckRig({ era: 'ac1999' });
    freed.run(1000);
    freed.reporter.releasing('attack_press');
    freed.setHeld(false);
    freed.run(20);
    expect(freed.of('attack_repeat_stuck_end')).toMatchObject([{ era: 'ac1999', endedBy: 'attack_press', attackPresses: 1 }]);

    const dead = stuckRig({ era: 'eor' });
    for (let i = 0; i < 3; i++) { dead.run(1000); dead.reporter.releasing('attack_press'); }
    dead.run(1000);
    expect(dead.of('attack_repeat_stuck_end')).toEqual([]); // MaybeStopCompletely does nothing under server control
    dead.reporter.serverMotion({ movementType: 0, forwardCommand: 0x03 });
    dead.setHeld(false);
    dead.run(INPUT_RELEASE_WINDOW_MS + 40);
    expect(dead.of('attack_repeat_stuck_end')).toMatchObject([{ endedBy: 'server_ready', attackPresses: 3, moveKeys: 0 }]);
  });

  it('still_held: the watch runs out with the body still in the pose', () => {
    const r = stuckRig();
    r.run(STUCK_END_WATCH_MS - 100);
    expect(r.of('attack_repeat_stuck_end')).toEqual([]);
    r.run(200);
    const end = r.of('attack_repeat_stuck_end');
    expect(end).toMatchObject([{ endedBy: 'still_held', forward: '40000016', heldByServer: true, serverMotionsSinceEnd: 0 }]);
    expect(end[0].stuckMs).toBeGreaterThanOrEqual(STUCK_CHECK_MS + STUCK_END_WATCH_MS);
    r.run(60_000);
    expect(r.of('attack_repeat_stuck_end')).toHaveLength(1);
  });

  it('page_left: the page is hidden or closed with the body still held (the player who reloads)', () => {
    const hidden = stuckRig();
    hidden.run(5000);
    hidden.hide();
    expect(hidden.of('attack_repeat_stuck_end')).toMatchObject([{ endedBy: 'page_left', heldByServer: true }]);
    expect(hidden.of('attack_repeat_stuck_end')[0].stuckMs).toBeGreaterThanOrEqual(STUCK_CHECK_MS + 5000);
    hidden.fire('win:pagehide');
    hidden.run(5000);
    expect(hidden.of('attack_repeat_stuck_end')).toHaveLength(1);

    const closed = stuckRig();
    closed.fire('win:pagehide');
    expect(closed.of('attack_repeat_stuck_end')).toMatchObject([{ endedBy: 'page_left' }]);
  });

  it('other: the body left the pose with no server motion and no input (a stance reset), or another repeat ended first', () => {
    const quiet = stuckRig();
    quiet.run(2000);
    quiet.setHeld(false);
    quiet.run(20);
    expect(quiet.of('attack_repeat_stuck_end')).toMatchObject([{ endedBy: 'other', serverMotionsSinceEnd: 0 }]);

    const next = stuckRig();
    next.run(2000);
    next.reporter.ended({ ...END, reason: 'take_control' });
    expect(next.of('attack_repeat_stuck_end')).toMatchObject([{ endedBy: 'other', reason: 'selection' }]);
    next.run(STUCK_CHECK_MS + 20);
    expect(next.of('attack_repeat_stuck').map(e => e.reason)).toEqual(['selection', 'take_control']);
  });

  it('an input long before the release is not the release', () => {
    const r = stuckRig();
    r.reporter.releasing('attack_press');
    r.run(INPUT_RELEASE_WINDOW_MS + 500);
    r.reporter.serverMotion({ movementType: 0, forwardCommand: 0 }); // a Ready with the forward command left out
    r.setHeld(false);
    r.run(20);
    expect(r.of('attack_repeat_stuck_end')).toMatchObject([{ endedBy: 'server_ready', lastServerForward: '0', attackPresses: 1 }]);
  });

  it('nothing more is posted when the stall was never none_yet: released inside 2 s, or freed by hand before the check', () => {
    const healthy = rig();
    healthy.reporter.ended(END);
    healthy.run(600);
    healthy.setHeld(false); // the Ready
    healthy.run(STUCK_END_WATCH_MS + 10_000);
    expect(healthy.posted.map(e => e.outcome)).toEqual(['attack_repeat_ended']);

    const byHand = rig();
    byHand.reporter.ended(END);
    byHand.run(1500);
    byHand.reporter.releasing('move_key');
    byHand.setHeld(false);
    byHand.run(STUCK_END_WATCH_MS + 10_000);
    expect(byHand.of('attack_repeat_stuck')).toMatchObject([{ endedBy: 'move_key', moveKeys: 1 }]);
    expect(byHand.of('attack_repeat_stuck_end')).toEqual([]);
  });

  it('a new world session drops the watch; at most STUCK_PER_WINDOW ends per window', () => {
    const r = stuckRig();
    r.reporter.sessionStarted();
    r.setHeld(false);
    r.run(STUCK_END_WATCH_MS + 5000);
    expect(r.of('attack_repeat_stuck_end')).toEqual([]);

    const many = rig();
    for (let i = 0; i < STUCK_PER_WINDOW + 3; i++) {
      many.setHeld(true);
      many.reporter.ended(END);
      many.run(STUCK_CHECK_MS + 20);
      many.setHeld(false);
      many.run(40);
    }
    expect(many.of('attack_repeat_stuck')).toHaveLength(STUCK_PER_WINDOW);
    expect(many.of('attack_repeat_stuck_end')).toHaveLength(STUCK_PER_WINDOW); // one per posted none_yet, never more
  });
});

describe('every era posts the same events: the reporter is shared', () => {
  const EXISTING = ['outcome', 'era', 'server', 'trace', 'build', 'reason', 'error', 'mode', 'shots', 'recommences', 'sinceDoneMs', 'sinceCommenceMs',
    'sinceSentMs', 'forward', 'heldByServer', 'motionsPending', 'controlledByServer', 'moveToActive'];
  it('end of retail, Dark Majesty and AC1999 keep every field they had, with the same values, and gain the same new ones', () => {
    const perEra = ['eor', 'classic-dereth-1-0', 'ac1999'].map((era) => {
      const r = stuckRig({ era });
      r.run(1000);
      r.reporter.serverMotion({ movementType: 0, forwardCommand: 0x03 });
      r.setHeld(false);
      r.run(40);
      expect(r.posted.map(e => e.outcome), era).toEqual(['attack_repeat_ended', 'attack_repeat_stuck', 'attack_repeat_stuck_end']);
      for (const ev of r.posted) {
        for (const k of EXISTING) expect(ev, `${era} ${ev.outcome} ${k}`).toHaveProperty(k);
        expect(ev.era).toBe(era);
      }
      expect(r.posted[0]).toMatchObject({ reason: 'selection', error: null, mode: 'missile', shots: 0, recommences: 0, sinceSentMs: 642, forward: '40000016', heldByServer: true, motionsPending: true, controlledByServer: true, moveToActive: false });
      expect(r.posted[1]).toMatchObject({ reason: 'selection', mode: 'missile', forward: '40000016', heldByServer: true, endedBy: 'none_yet' });
      expect(r.posted[1].stuckMs).toBeGreaterThanOrEqual(STUCK_CHECK_MS);
      expect('stuckMs' in r.posted[0] || 'endedBy' in r.posted[0]).toBe(false);
      return r.posted.map(({ era: _era, eid: _eid, ...rest }: AttackRepeatEvent & { eid?: string }) => rest);
    });
    expect(perEra[1]).toEqual(perEra[0]);
    expect(perEra[2]).toEqual(perEra[0]);
  });
});

describe('the bridge keeps the new fields, closed, and nothing identifying', () => {
  it('the vocabularies are the renderer\'s', () => {
    expect([...ATTACK_REPEAT_OUTCOMES]).toEqual(['attack_repeat_ended', 'attack_repeat_stuck', 'attack_repeat_stuck_end']);
    expect([...BRIDGE_ENDED_BY]).toEqual([...STUCK_ENDED_BY]);
    expect([...ATTACK_REPEAT_SELECTION_KINDS]).toEqual([...SELECTION_KINDS]);
    expect([...ATTACK_REPEAT_WEAPON_CLASSES]).toEqual([...WEAPON_CLASSES]);
    expect(isAttackRepeatOutcome('attack_repeat_stuck_end')).toBe(true);
  });

  it('every event the page posts passes whole; names, guids and unknown fields do not', () => {
    const r = stuckRig({ selection: 'item', style: 0x80000041 });
    r.run(1000);
    r.reporter.releasing('attack_press');
    r.reporter.attackSent();
    r.run(1000);
    r.reporter.serverMotion({ movementType: 0, forwardCommand: 0x03 });
    r.setHeld(false);
    r.run(40);
    expect(r.posted.map(e => e.outcome)).toEqual(['attack_repeat_ended', 'attack_repeat_stuck', 'attack_repeat_stuck_end']);
    for (const ev of r.posted) {
      const clean = sanitizeClientAttackRepeat({ ...ev, name: 'Somebody', target: TARGET, selectionId: TARGET, weaponName: 'Yumi' })!;
      expect(clean).toMatchObject(ev);
      for (const k of ['name', 'target', 'selectionId', 'weaponName']) expect(clean).not.toHaveProperty(k);
    }
    expect(sanitizeClientAttackRepeat(r.posted[2])).toMatchObject({
      outcome: 'attack_repeat_stuck_end', endedBy: 'server_ready', selection: 'item', weapon: 'crossbow', style: '41', serverMotionsSinceEnd: 1,
      lastServerForward: '3', lastServerMoveType: 0, attacksSentSinceEnd: 1, attackPresses: 1, moveKeys: 0,
    });
    expect(JSON.stringify(r.posted)).not.toContain(String(TARGET));
  });

  it('anything outside the vocabularies is dropped, and the since-end fields stay off the ended event', () => {
    expect(sanitizeClientAttackRepeat({
      outcome: 'attack_repeat_stuck_end', endedBy: 'the player gave up', selection: 'Drudge Skulker', weapon: 'Yumi', style: '0x3f', serverMotionsSinceEnd: 1.5,
      sinceServerMotionMs: -3, lastServerForward: '40000016', lastServerMoveType: 999, attacksSentSinceEnd: 'two', attackPresses: 1e9, moveKeys: null, stuckMs: 4000,
    })).toMatchObject({
      endedBy: null, selection: null, weapon: null, style: null, serverMotionsSinceEnd: null, sinceServerMotionMs: null, lastServerForward: null,
      lastServerMoveType: null, attacksSentSinceEnd: null, attackPresses: null, moveKeys: null, stuckMs: 4000,
    });
    expect(sanitizeClientAttackRepeat({
      outcome: 'attack_repeat_ended', selection: 'none', weapon: 'bow', style: '3f', serverMotionsSinceEnd: 2, sinceServerMotionMs: 10, lastServerForward: '16',
      lastServerMoveType: 0, attacksSentSinceEnd: 1, attackPresses: 1, moveKeys: 1, stuckMs: 5, endedBy: 'server_ready',
    })).toMatchObject({
      selection: 'none', weapon: 'bow', style: '3f', serverMotionsSinceEnd: null, sinceServerMotionMs: null, lastServerForward: null, lastServerMoveType: null,
      attacksSentSinceEnd: null, attackPresses: null, moveKeys: null, stuckMs: null, endedBy: null,
    });
    for (const by of STUCK_ENDED_BY) expect(sanitizeClientAttackRepeat({ outcome: 'attack_repeat_stuck_end', endedBy: by })).toMatchObject({ endedBy: by });
  });
});

// The body is the real one: MotionManager + CharacterAnimController on the human table in the bow style, fed what ACE
// sends for a shot (Player_Missile.cs LaunchMissile: the Aim, the Reload at animSpeed, the Ready) through
// applyServerForwardToLocalPlayer, the path ServerObjectManager takes for our own character.
describe.skipIf(!existsSync(DAT_PATHS.portal))('the real body: ACE\'s Aim → Reload, with and without the Ready', () => {
  async function body() {
    const { MotionManager } = await import('../packages/renderer/src/animation/MotionManager.js');
    const { CharacterAnimController } = await import('../packages/renderer/src/animation/CharacterAnimController.js');
    const { applyServerForwardToLocalPlayer } = await import('../packages/renderer/src/world/ServerObjectManager.js');
    const mm = new MotionManager(openDat(DAT_PATHS.portal));
    mm.loadMotionTable(0x09000001); mm.setDefaultStance(1);
    const anim = new CharacterAnimController(mm);
    anim.setStance(BOW);
    const idle = { isMovingForward: false, isMovingBackward: false, isStrafingLeft: false, isStrafingRight: false, isTurningLeft: false, isTurningRight: false, isRunning: true } as never;
    const frames = (n: number) => { for (let i = 0; i < n; i++) { mm.update(1 / 60); anim.update(1 / 60, idle); } };
    frames(300);
    const state = (): AttackBodyState => ({
      forward: anim.interpretedForwardCommand(idle), heldByServer: anim.forwardHeldByServer(idle), motionsPending: anim.motionsPending,
      controlledByServer: true, moveToActive: false,
    });
    return { mm, anim, idle, frames, state, server: (cmd: number, speed = 1) => applyServerForwardToLocalPlayer(mm, cmd, speed, BOW) };
  }

  /** Drive the reporter and the body together, 1/60 s a frame. */
  async function scene() {
    const b = await body();
    const r = rig({ body: b.state, style: undefined });
    const frames = (n: number) => { for (let i = 0; i < n; i++) { b.frames(1); r.run(20); } };
    const server = (cmd: number, speed = 1) => { b.server(cmd, speed); r.reporter.serverMotion({ movementType: 0, forwardCommand: cmd }); };
    return { ...b, r, frames, server };
  }

  it('the Ready arrives 0.4 s after the Reload (a healthy ACE shot cancelled by a selection change): ended only', async () => {
    const s = await scene();
    s.server(0x1e); s.frames(2); // AimLevel, 33 ms
    s.server(0x16, 0.8); s.frames(5);
    expect(s.state()).toMatchObject({ forward: RELOAD, heldByServer: true, motionsPending: true });
    s.r.reporter.ended(END); // the selection change, in the Reload
    s.frames(15);
    s.server(0x03);
    expect(s.state()).toMatchObject({ forward: READY, heldByServer: false });
    s.frames(200);
    expect(s.r.posted.map(e => e.outcome)).toEqual(['attack_repeat_ended']);
    expect(s.r.posted[0]).toMatchObject({ forward: '40000016', heldByServer: true, weapon: 'bow' });
  });

  it('no Ready behind the Reload: none_yet at 2 s with nothing since the end, then each way the hold ends', async () => {
    const start = async () => {
      const s = await scene();
      s.server(0x1e); s.frames(2);
      s.server(0x16, 0.8); s.frames(5);
      s.r.reporter.ended(END);
      s.frames(STUCK_CHECK_MS / 20 + 2);
      const stuck = s.r.of('attack_repeat_stuck');
      expect(stuck).toMatchObject([{ endedBy: 'none_yet', forward: '40000016', heldByServer: true, motionsPending: true, serverMotionsSinceEnd: 0, lastServerForward: '16', attacksSentSinceEnd: 0 }]);
      return s;
    };

    const ready = await start();
    ready.frames(60);
    ready.server(0x03); // the server's Ready, late
    ready.frames(2);
    expect(ready.r.of('attack_repeat_stuck_end')).toMatchObject([{ endedBy: 'server_ready', forward: '41000003', heldByServer: false, serverMotionsSinceEnd: 1, lastServerForward: '3' }]);

    const key = await start();
    key.frames(60);
    key.r.reporter.releasing('move_key');
    key.anim.stopCompletely(key.idle); // TakeControlFromServer → StopCompletely ends the server's substate
    key.frames(2);
    expect(key.r.of('attack_repeat_stuck_end')).toMatchObject([{ endedBy: 'move_key', forward: '41000003', heldByServer: false, moveKeys: 1, serverMotionsSinceEnd: 0 }]);

    const press = await start();
    press.frames(60);
    press.r.reporter.releasing('attack_press');
    press.anim.stopServerSubstate(); // the 1999 attack press (eraClientRules.attackStopsAlways)
    press.frames(2);
    expect(press.r.of('attack_repeat_stuck_end')).toMatchObject([{ endedBy: 'attack_press', heldByServer: false, attackPresses: 1 }]);

    const eorPress = await start();
    eorPress.frames(60);
    eorPress.r.reporter.releasing('attack_press'); // end of retail under server control: the press stops nothing
    eorPress.frames(30);
    expect(eorPress.state()).toMatchObject({ forward: RELOAD, heldByServer: true });
    expect(eorPress.r.of('attack_repeat_stuck_end')).toEqual([]);

    const held = await start();
    held.frames(STUCK_END_WATCH_MS / 20 + 2);
    expect(held.state()).toMatchObject({ forward: RELOAD, heldByServer: true }); // nothing on the client lets it go
    expect(held.r.of('attack_repeat_stuck_end')).toMatchObject([{ endedBy: 'still_held', forward: '40000016', attackPresses: 0, moveKeys: 0 }]);

    const left = await start();
    left.frames(30);
    left.r.hide();
    expect(left.r.of('attack_repeat_stuck_end')).toMatchObject([{ endedBy: 'page_left', heldByServer: true }]);
  });
});
