/**
 * TELEM.attack-repeat-ended — prod AC1999, a bow, Repeat Attacks on: "first shot worked, second shot froze
 * [mid-animation] til i restarted the loop". Which path ended the client's repeat was not found from the code, so
 * every path now names itself (`attack_repeat_ended`), and a body the server's Aim / Reload still holds after the
 * repeat ended is reported (`attack_repeat_stuck`). Telemetry only.
 *
 * The real AttackRequestController → the real AttackRepeatReporter → the bridge's sanitizer and its HTTP route.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as http from 'http';
import {
  AttackRequestController, COMMENCE_WAIT, SERVER_READY_WAIT, REPEAT_END_REASONS, type RepeatEndInfo, type RepeatEndReason,
} from '../packages/renderer/src/controllers/AttackRequest.js';
import {
  AttackRepeatReporter, CAP_WINDOW_MS, ENDED_PER_WINDOW, STUCK_CHECK_MS, STUCK_ENDED_BY, STUCK_PER_WINDOW, STUCK_RELEASE_MIN_MS,
  TARGET_DEATH_GRACE_MS, type AttackRepeatEvent,
} from '../packages/renderer/src/telemetry/AttackRepeatReporter.js';
import { abortRepeatAttackOnFailure } from '../packages/renderer/src/ui/WeenieErrorNotices.js';
import {
  ATTACK_REPEAT_OUTCOMES, REPEAT_END_REASONS as BRIDGE_REASONS, STUCK_ENDED_BY as BRIDGE_ENDED_BY, isAttackRepeatOutcome,
  isMoveLimiterOutcome, isWorldOutcome, sanitizeClientAttackRepeat,
} from '../services/ws-tcp-bridge/src/clientWorld.js';
import { resolveBridgeConfig } from '../services/ws-tcp-bridge/src/bridgeUtil';
import { ServerRegistry } from '../services/ws-tcp-bridge/src/serverList';
import { createBridgeServer, type BridgeServer } from '../services/ws-tcp-bridge/src/server';

const TARGET = 0x80001234;
const AIM = 0x40000028; // the forward command the stalled body shows (webac#16's server log: motionDone(0x40000028))
const READY = 0x41000003;
type Forward = 'ready' | 'reload' | 'walk';

interface RigOptions { mode?: 'melee' | 'missile'; serverCommencesRepeats?: boolean; era?: string; reporter?: boolean }

function rig(o: RigOptions = {}) {
  let ms = 100_000;
  let forward: Forward = 'ready';
  let mode: 'melee' | 'missile' | null = o.mode ?? 'missile';
  let autoRepeat = true;
  let target = TARGET;
  let targetAlive = true;
  const sent: string[] = [];
  const ends: RepeatEndInfo[] = [];
  const posted: AttackRepeatEvent[] = [];
  const reporter = new AttackRepeatReporter({
    endpoint: 'https://bridge.example/client-preworld', build: 'test', trace: 'abcdef0123456789', era: () => o.era ?? 'ac1999', server: () => null,
    body: () => ({
      forward: forward === 'reload' ? AIM : READY, heldByServer: forward === 'reload', motionsPending: forward === 'reload',
      controlledByServer: false, moveToActive: false,
    }),
    targetAlive: (guid) => guid === TARGET && targetAlive,
    now: () => ms,
    send: (_url, body) => { posted.push(JSON.parse(body) as AttackRepeatEvent); },
  });
  const attack = new AttackRequestController({
    now: () => ms / 1000, getTarget: () => target, isAttackable: () => true,
    inReadyPosition: () => mode === 'melee' || forward === 'ready',
    forwardHeldByServer: () => mode === 'missile' && forward === 'reload',
    combatMode: () => mode, currentStyle: () => 0, sliderPower: () => 0.5, autoRepeat: () => autoRepeat,
    sendAttack: (_m, _t, _h, power) => sent.push(`attack ${power}`),
    setPowerBarLevel: () => {}, showError: () => {},
    sendCancelAttack: () => sent.push('cancel'),
    autoTarget: () => false, lastAttacker: () => 0, objectPresent: () => true, selectObject: () => {}, selectNextCompassItem: () => {},
    ...(o.serverCommencesRepeats === undefined ? {} : { serverCommencesRepeats: () => o.serverCommencesRepeats! }),
    onRepeatEnded: (info) => { ends.push(info); if (o.reporter !== false) reporter.ended(info); },
    onAttackPress: () => reporter.releasing('attack_press'),
  });
  const tick = (dtMs: number) => { ms += dtMs; attack.useTime(); reporter.tick(); };
  const run = (totalMs: number) => { for (let t = 0; t < totalMs; t += 20) tick(20); };
  return {
    attack, reporter, sent, ends, posted, tick, run,
    setForward: (f: Forward) => { forward = f; },
    setMode: (m: 'melee' | 'missile' | null) => { mode = m; },
    setAutoRepeat: (v: boolean) => { autoRepeat = v; },
    setTarget: (g: number) => { target = g; },
    killTarget: () => { targetAlive = false; },
    /** Press and release at the slider's power: the first attack, which the server then repeats. */
    firstShot: () => {
      attack.setRequestedAttackHeight('medium');
      run(500);
      attack.endAttackRequest();
      expect(sent).toEqual(['attack 0.5']);
      expect(attack.repeatAttacking).toBe(true);
      attack.handleCommenceAttack();
    },
  };
}
type Rig = ReturnType<typeof rig>;

/** Every way a running repeat ends: [the reason it must report, the error it carries, the rig, what ends it]. */
const PATHS: Array<[RepeatEndReason, number | null, RigOptions, (r: Rig) => void]> = [
  ['ready_wait', null, {}, (r) => { r.setForward('reload'); r.attack.handleAttackDone(0); r.run(SERVER_READY_WAIT * 1000 + 100); }],
  ['not_ready', null, {}, (r) => { r.attack.handleAttackDone(0); r.setForward('walk'); r.run(40); }],
  ['commence_wait', null, { serverCommencesRepeats: true }, (r) => { r.attack.handleAttackDone(0); r.run(600 + COMMENCE_WAIT * 1000 + 100); }],
  ['attack_done_error', 0x36, {}, (r) => r.attack.handleAttackDone(0x36)],
  ['attack_done_error', 0x3f7, { mode: 'melee' }, (r) => r.attack.handleAttackDone(0x3f7)],
  ['repeat_off', null, {}, (r) => { r.setAutoRepeat(false); r.attack.handleAttackDone(0); }],
  ['selection', null, {}, (r) => r.attack.onSelectionChanged(0x80005678)],
  ['selection', null, { mode: 'melee' }, (r) => r.attack.onSelectionChanged(0)],
  ['take_control', null, {}, (r) => r.attack.abortAutomaticAttack('take_control')],
  ['weenie_error', 0x43, {}, (r) => { expect(abortRepeatAttackOnFailure(0x43, r.attack)).toBe(true); }],
  ['escape', null, {}, (r) => r.attack.abortAutomaticAttack('escape')],
  ['jump', null, {}, (r) => r.attack.commenceJump()],
  ['mode_change', null, {}, (r) => { r.setMode('melee'); r.attack.reset('mode_change'); }],
  ['mode_refused', null, {}, (r) => r.attack.reset('mode_refused')],
  ['reset', null, {}, (r) => r.attack.reset()],
  ['abort', null, {}, (r) => r.attack.abortAutomaticAttack()],
  // The server's out-of-ammunition notice during the repeat: whatever ends it then is reported as out_of_ammo.
  ['out_of_ammo', 0x43, {}, (r) => { r.attack.noteOutOfAmmunition(); r.attack.handleAttackDone(0x43); }],
  ['out_of_ammo', 0x3f8, {}, (r) => { r.attack.noteOutOfAmmunition(); r.setMode(null); r.attack.reset('mode_change'); }],
];

describe('every path that ends a running repeat names itself', () => {
  for (const [reason, error, opts, end] of PATHS) {
    it(`${reason}${error === null ? '' : ` (0x${error.toString(16)})`}, ${opts.mode ?? 'missile'}`, () => {
      const r = rig({ ...opts, reporter: false });
      r.firstShot();
      end(r);
      expect(r.attack.repeatAttacking).toBe(false);
      expect(r.ends).toHaveLength(1);
      expect(r.ends[0]).toMatchObject({ reason, error, mode: opts.mode ?? 'missile', target: TARGET });
      expect(r.ends[0].sinceSentMs).toBeGreaterThanOrEqual(0);
      expect(r.ends[0].sinceCommenceMs).toBeGreaterThanOrEqual(0);
      // Ending it again says nothing more: one event per repeat.
      r.attack.reset();
      r.attack.abortAutomaticAttack();
      expect(r.ends).toHaveLength(1);
    });
  }

  it('the paths cover the whole vocabulary, none ends as "unknown", and the bridge allows exactly the same tokens', () => {
    const driven = new Set(PATHS.map(([reason]) => reason));
    expect([...driven].sort()).toEqual(REPEAT_END_REASONS.filter(x => x !== 'unknown').sort());
    expect([...BRIDGE_REASONS]).toEqual([...REPEAT_END_REASONS]);
    expect([...BRIDGE_ENDED_BY]).toEqual([...STUCK_ENDED_BY]);
  });

  it('a repeat cleared with no reason (a path this list misses) reports "unknown"', () => {
    const r = rig({ reporter: false });
    r.firstShot();
    r.attack.repeatAttacking = false;
    expect(r.ends.map(e => e.reason)).toEqual(['unknown']);
  });

  it('nothing is reported when no repeat was running: Repeat Attacks off, or a build cancelled before any attack went out', () => {
    const off = rig({ reporter: false });
    off.setAutoRepeat(false);
    off.attack.setRequestedAttackHeight('medium');
    off.run(500);
    off.attack.endAttackRequest();
    expect(off.sent).toEqual(['attack 0.5']);
    off.attack.handleAttackDone(0);
    off.attack.reset();
    expect(off.ends).toEqual([]);

    const walking = rig({ reporter: false });
    walking.attack.setRequestedAttackHeight('medium');
    walking.run(200);
    walking.setForward('walk');
    walking.run(100); // UseTime's cancel with the option on, but no repeat yet
    expect(walking.sent).toEqual(['cancel']);
    expect(walking.ends).toEqual([]);
  });

  it('shots counts AttackDone {0}, and the since-times are measured from this repeat\'s own events', () => {
    const r = rig({ reporter: false, serverCommencesRepeats: true });
    r.firstShot();
    for (let i = 0; i < 2; i++) { r.run(1000); r.attack.handleAttackDone(0); r.run(700); r.attack.handleCommenceAttack(); }
    r.run(300);
    r.attack.handleAttackDone(0x36);
    expect(r.ends[0]).toMatchObject({ reason: 'attack_done_error', error: 0x36, shots: 2, sinceDoneMs: 0, sinceCommenceMs: 300, sinceSentMs: 3700 });
    // The next repeat starts from zero.
    r.attack.setRequestedAttackHeight('low');
    r.run(600);
    r.attack.endAttackRequest();
    r.attack.onSelectionChanged(0x80005678);
    expect(r.ends[1]).toMatchObject({ reason: 'selection', shots: 0, sinceDoneMs: null, sinceCommenceMs: null });
  });
});

describe('attack_repeat_ended / attack_repeat_stuck: what the page posts', () => {
  it('AC1999 bow: the repeat cancelled while the server\'s Aim / Reload holds the body → ended after the grace, stuck at 2 s', () => {
    const r = rig({ era: 'ac1999' });
    r.firstShot();
    r.run(1200);
    r.setForward('reload');
    r.attack.handleAttackDone(0); // the reload's 0x1A7; the Ready that should follow never arrives
    r.run(SERVER_READY_WAIT * 1000 + 40);
    expect(r.sent).toEqual(['attack 0.5', 'cancel']);
    expect(r.posted).toEqual([]); // waiting out the target-death grace
    r.run(TARGET_DEATH_GRACE_MS);
    expect(r.posted).toHaveLength(1);
    const ended = r.posted[0];
    expect(ended).toMatchObject({
      outcome: 'attack_repeat_ended', era: 'ac1999', trace: 'abcdef0123456789', build: 'test', reason: 'ready_wait', error: null, mode: 'missile',
      shots: 1, forward: '40000028', heldByServer: true, motionsPending: true, controlledByServer: false, moveToActive: false,
    });
    expect(ended.sinceDoneMs).toBeGreaterThanOrEqual(SERVER_READY_WAIT * 1000);
    expect(ended.sinceDoneMs).toBeLessThan(SERVER_READY_WAIT * 1000 + 100);
    expect('stuckMs' in ended).toBe(false);
    r.run(STUCK_CHECK_MS - TARGET_DEATH_GRACE_MS);
    expect(r.posted).toHaveLength(2);
    const stuck = r.posted[1];
    expect(stuck).toMatchObject({ outcome: 'attack_repeat_stuck', reason: 'ready_wait', mode: 'missile', shots: 1, forward: '40000028', heldByServer: true, endedBy: 'none_yet' });
    expect(stuck.stuckMs).toBeGreaterThanOrEqual(STUCK_CHECK_MS);
    r.run(10_000);
    expect(r.posted).toHaveLength(2); // once per ended repeat

    // The bridge keeps every field of both and nothing else.
    for (const ev of r.posted) {
      expect(isAttackRepeatOutcome(ev.outcome)).toBe(true);
      expect(isWorldOutcome(ev.outcome) || isMoveLimiterOutcome(ev.outcome)).toBe(false);
      const clean = sanitizeClientAttackRepeat({ ...ev, name: 'Somebody', target: TARGET })!;
      expect(clean).toMatchObject(ev);
      expect(clean).not.toHaveProperty('name');
      expect(clean).not.toHaveProperty('target');
    }
    expect(JSON.stringify(r.posted)).not.toContain(String(TARGET));
  });

  it('the server\'s Ready arrives after the cancel: ended is reported, stuck is not', () => {
    const r = rig();
    r.firstShot();
    r.setForward('reload');
    r.attack.handleAttackDone(0);
    r.run(SERVER_READY_WAIT * 1000 + 40);
    r.run(500);
    r.setForward('ready');
    r.run(5000);
    expect(r.posted.map(e => e.outcome)).toEqual(['attack_repeat_ended']);
    expect(r.posted[0]).toMatchObject({ reason: 'ready_wait', heldByServer: true }); // the body as it was when the repeat ended
  });

  it('the stalled body released by a new attack press is still reported (endedBy attack_press), with how long it was held', () => {
    const r = rig();
    r.firstShot();
    r.setForward('reload');
    r.attack.handleAttackDone(0);
    r.run(SERVER_READY_WAIT * 1000 + 40);
    r.run(1500);
    r.attack.setRequestedAttackHeight('medium'); // "til i restarted the loop"
    const stuck = r.posted.filter(e => e.outcome === 'attack_repeat_stuck');
    expect(stuck).toHaveLength(1);
    expect(stuck[0]).toMatchObject({ endedBy: 'attack_press', reason: 'ready_wait', heldByServer: true });
    expect(stuck[0].stuckMs).toBeGreaterThanOrEqual(1500);
    expect(stuck[0].stuckMs).toBeLessThan(STUCK_CHECK_MS);
    r.run(5000);
    expect(r.posted.filter(e => e.outcome === 'attack_repeat_stuck')).toHaveLength(1);
  });

  it('a movement key that releases it is named too; a press inside a normal reload\'s time is not a stall', () => {
    const key = rig();
    key.firstShot();
    key.setForward('reload');
    key.attack.onSelectionChanged(0x80005678);
    key.run(STUCK_RELEASE_MIN_MS + 200);
    key.reporter.releasing('move_key'); // main.ts onAbortAutomaticAttack, before the key leaves the pose
    expect(key.posted.filter(e => e.outcome === 'attack_repeat_stuck')).toMatchObject([{ endedBy: 'move_key', reason: 'selection' }]);

    const quick = rig();
    quick.firstShot();
    quick.setForward('reload');
    quick.attack.onSelectionChanged(0x80005678);
    quick.run(300);
    quick.attack.setRequestedAttackHeight('medium'); // a new attack on the new target while the old reload finishes
    quick.run(5000);
    expect(quick.posted.filter(e => e.outcome === 'attack_repeat_stuck')).toEqual([]);
  });

  it('the target dying is not reported, whichever era and whichever message arrives first (EoR / Dark Majesty melee: ACE\'s end-of-swing 0x36)', () => {
    for (const era of ['eor', 'classic-dereth-1-0', 'ac1999']) {
      const r = rig({ era, mode: 'melee' });
      r.firstShot();
      r.run(900);
      r.attack.handleAttackDone(0x36); // the kill's last swing
      r.run(200);
      r.killTarget(); // the death arrives inside the grace
      r.run(5000);
      expect(r.ends.map(e => e.reason), era).toEqual(['attack_done_error']);
      expect(r.posted, era).toEqual([]);
    }
  });

  it('a melee repeat that ends with its target alive is reported in every era', () => {
    for (const era of ['eor', 'classic-dereth-1-0', 'ac1999']) {
      const r = rig({ era, mode: 'melee' });
      r.firstShot();
      r.run(900);
      r.attack.handleAttackDone(0);
      r.run(400);
      r.attack.onSelectionChanged(0x80005678);
      r.run(TARGET_DEATH_GRACE_MS + 40);
      expect(r.posted, era).toHaveLength(1);
      expect(r.posted[0], era).toMatchObject({ outcome: 'attack_repeat_ended', era, reason: 'selection', mode: 'melee', shots: 1, forward: '41000003', heldByServer: false });
      r.run(5000);
      expect(r.posted, era).toHaveLength(1); // a melee body is never held: no stuck event
    }
  });

  it('healthy repeats post nothing', () => {
    const r = rig({ serverCommencesRepeats: true });
    r.firstShot();
    for (let shot = 0; shot < 5; shot++) {
      r.run(900);
      r.setForward('reload');
      r.run(1000);
      r.attack.handleAttackDone(0);
      r.tick(16); // a frame between the AttackDone and the Ready (BUG.missile-repeat-attack-stall's hold)
      r.setForward('ready');
      r.run(800);
      r.attack.handleCommenceAttack();
    }
    expect(r.sent).toEqual(['attack 0.5']);
    expect(r.ends).toEqual([]);
    expect(r.posted).toEqual([]);
  });

  it('at most ENDED_PER_WINDOW ended and STUCK_PER_WINDOW stuck events per CAP_WINDOW_MS; a new world session drops what waits', () => {
    const r = rig();
    const endOne = () => {
      r.setForward('ready');
      r.attack.reset();
      r.sent.length = 0;
      r.firstShot();
      r.setForward('reload');
      r.attack.onSelectionChanged(0x80005678);
      r.run(STUCK_CHECK_MS + 40);
    };
    for (let i = 0; i < 12; i++) endOne();
    expect(r.posted.filter(e => e.outcome === 'attack_repeat_ended')).toHaveLength(ENDED_PER_WINDOW);
    expect(r.posted.filter(e => e.outcome === 'attack_repeat_stuck')).toHaveLength(STUCK_PER_WINDOW);
    expect(r.reporter.capped).toBe(24 - ENDED_PER_WINDOW - STUCK_PER_WINDOW);
    r.run(CAP_WINDOW_MS);
    // attack_repeat_stuck_end (how a none_yet hold ended) has its own tests: verify-attack-repeat-stuck-outcome.ts.
    const count = () => r.posted.filter(e => e.outcome !== 'attack_repeat_stuck_end').length;
    const before = count();
    endOne();
    expect(count()).toBe(before + 2);

    r.setForward('ready');
    r.attack.reset();
    r.sent.length = 0;
    r.firstShot();
    r.setForward('reload');
    r.attack.onSelectionChanged(0x80005678);
    r.reporter.sessionStarted();
    r.run(5000);
    expect(count()).toBe(before + 2);
  });
});

// BUG.commence-twice-busy-pin — the AC1999 server's charge clock sends the next CommenceAttack whether or not the
// Reload's AttackDone went out; the repeat's end says how many came that way.
describe('recommences: CommenceAttacks that came with the one before unanswered', () => {
  it('a normal commence / done chain reports 0', () => {
    const r = rig();
    r.firstShot();
    r.attack.handleAttackDone(0);
    r.run(600);
    r.attack.handleCommenceAttack();
    r.attack.handleAttackDone(0x36);
    expect(r.ends[0]).toMatchObject({ reason: 'attack_done_error', recommences: 0 });
    r.run(TARGET_DEATH_GRACE_MS + 100);
    expect(r.posted[0]).toMatchObject({ outcome: 'attack_repeat_ended', recommences: 0 });
  });

  it('two more CommenceAttacks before any AttackDone report 2, and the next repeat starts from 0', () => {
    const r = rig();
    r.firstShot();
    r.attack.handleCommenceAttack();
    r.attack.handleCommenceAttack();
    r.attack.reset('mode_change'); // the server's out-of-ammunition switch to peace
    expect(r.ends[0]).toMatchObject({ reason: 'mode_change', recommences: 2 });
    r.run(TARGET_DEATH_GRACE_MS + 100);
    expect(r.posted[0]).toMatchObject({ outcome: 'attack_repeat_ended', reason: 'mode_change', recommences: 2 });
    r.sent.length = 0;
    r.firstShot();
    r.attack.handleAttackDone(0x36);
    expect(r.ends[1]).toMatchObject({ recommences: 0 });
  });

  it('the bridge keeps a whole count and drops anything else', () => {
    expect(sanitizeClientAttackRepeat({ outcome: 'attack_repeat_ended', recommences: 2 })).toMatchObject({ recommences: 2 });
    expect(sanitizeClientAttackRepeat({ outcome: 'attack_repeat_ended', recommences: 1.5 })).toMatchObject({ recommences: null });
    expect(sanitizeClientAttackRepeat({ outcome: 'attack_repeat_ended', recommences: 'many' })).toMatchObject({ recommences: null });
    expect(sanitizeClientAttackRepeat({ outcome: 'attack_repeat_ended' })).toMatchObject({ recommences: null });
  });
});

describe('out_of_ammo: the notice marks only the repeat it came in', () => {
  it('a notice with no repeat running marks nothing, and the repeat after an out-of-ammunition one is clean', () => {
    const r = rig();
    r.attack.noteOutOfAmmunition(); // no repeat yet
    r.firstShot();
    r.attack.handleAttackDone(0x36);
    expect(r.ends[0]).toMatchObject({ reason: 'attack_done_error', error: 0x36 });
    r.sent.length = 0;
    r.firstShot();
    r.attack.noteOutOfAmmunition();
    r.attack.handleAttackDone(0x43);
    expect(r.ends[1]).toMatchObject({ reason: 'out_of_ammo', error: 0x43 });
    r.sent.length = 0;
    r.firstShot();
    r.attack.handleAttackDone(0x36);
    expect(r.ends[2]).toMatchObject({ reason: 'attack_done_error', error: 0x36 });
  });

  it('the notice itself ends nothing (neither client aborts a repeat on 0x3F8)', () => {
    const r = rig();
    r.firstShot();
    r.attack.noteOutOfAmmunition();
    expect(r.attack.repeatAttacking).toBe(true);
    expect(r.ends).toHaveLength(0);
    expect(abortRepeatAttackOnFailure(0x3f8, r.attack)).toBe(false);
  });

  it('the bridge keeps the reason', () => {
    expect(sanitizeClientAttackRepeat({ outcome: 'attack_repeat_ended', reason: 'out_of_ammo', error: 0x43 })).toMatchObject({ reason: 'out_of_ammo', error: 0x43 });
  });
});

describe('the bridge: attack_repeat events are client_world lines with closed fields', () => {
  it('drops anything outside the vocabularies and keeps stuck-only fields off the ended event', () => {
    expect([...ATTACK_REPEAT_OUTCOMES]).toEqual(['attack_repeat_ended', 'attack_repeat_stuck', 'attack_repeat_stuck_end']);
    expect(sanitizeClientAttackRepeat({ outcome: 'move_limiter' })).toBeNull();
    expect(sanitizeClientAttackRepeat(null)).toBeNull();
    const clean = sanitizeClientAttackRepeat({
      outcome: 'attack_repeat_ended', era: 'ac1999', trace: 'abcdef0123456789', build: 'b1', reason: 'because <script>', error: -1, mode: 'magic',
      shots: 1.5, sinceDoneMs: 'soon', sinceCommenceMs: 12, sinceSentMs: 1e12, forward: '0x40000028', heldByServer: 'yes', motionsPending: true,
      controlledByServer: false, moveToActive: 0, stuckMs: 2000, endedBy: 'none_yet',
    })!;
    expect(clean).toMatchObject({
      outcome: 'attack_repeat_ended', reason: null, error: null, mode: null, shots: null, sinceDoneMs: null, sinceCommenceMs: 12, sinceSentMs: null,
      forward: null, heldByServer: null, motionsPending: true, controlledByServer: false, moveToActive: null, stuckMs: null, endedBy: null,
    });
    expect(sanitizeClientAttackRepeat({ outcome: 'attack_repeat_stuck', stuckMs: 2000, endedBy: 'the player' })).toMatchObject({ stuckMs: 2000, endedBy: null });
  });

  let bridge: BridgeServer | null = null;
  afterEach(async () => { if (bridge) await bridge.shutdown(); bridge = null; });

  it('POST /client-preworld logs one client_world line per event (no address-keyed fields of ours, nulls left out); a resend is not logged twice', async () => {
    const lines: Array<{ event: string; fields: Record<string, unknown> }> = [];
    const registry = new ServerRegistry({ url: null, refreshMs: 0, cachePath: null, overlay: { servers: [], deny: [] } });
    await registry.start();
    const config = resolveBridgeConfig([], { BRIDGE_SERVERS_URL: 'none', BRIDGE_SERVERS_CACHE: 'none', BRIDGE_MODE: 'multi', BRIDGE_TRUST_PROXY: '1', BRIDGE_ROUTINES_DIR: 'none' });
    config.wsPort = 0;
    bridge = createBridgeServer(config, { registry, lookup: async () => ['127.0.0.1'], log: (_level, event, fields) => { lines.push({ event, fields: fields ?? {} }); } });
    const port = await bridge.listen();
    const post = (body: unknown) => new Promise<number>((resolve, reject) => {
      const text = JSON.stringify(body);
      const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/client-preworld', agent: false, headers: { 'content-type': 'text/plain', 'content-length': String(Buffer.byteLength(text)) } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode ?? 0)); });
      req.on('error', reject);
      req.end(text);
    });
    const stuck = {
      outcome: 'attack_repeat_stuck', era: 'ac1999', server: null, trace: 'abcdef0123456789', build: 'b1', eid: '0123456789ab', reason: 'ready_wait', error: null,
      mode: 'missile', shots: 1, sinceDoneMs: 1016, sinceCommenceMs: 3300, sinceSentMs: 3800, forward: '40000028', heldByServer: true, motionsPending: true,
      controlledByServer: false, moveToActive: false, stuckMs: 2010, endedBy: 'none_yet',
    };
    expect(await post(stuck)).toBe(204);
    expect(await post(stuck)).toBe(204); // the outbox's resend: the same eid
    expect(await post({ ...stuck, outcome: 'attack_repeat_ended', eid: 'ba9876543210', reason: 'attack_done_error', error: 0x36 })).toBe(204);
    const world = lines.filter(l => l.event === 'client_world');
    expect(world).toHaveLength(2);
    expect(world[0].fields).toMatchObject({ outcome: 'attack_repeat_stuck', era: 'ac1999', reason: 'ready_wait', mode: 'missile', shots: 1, forward: '40000028', heldByServer: true, stuckMs: 2010, endedBy: 'none_yet' });
    expect(world[0].fields).not.toHaveProperty('error');
    expect(world[0].fields).not.toHaveProperty('server');
    expect(world[1].fields).toMatchObject({ outcome: 'attack_repeat_ended', reason: 'attack_done_error', error: 0x36 });
    expect(world[1].fields).not.toHaveProperty('stuckMs');
    expect(world[1].fields).not.toHaveProperty('endedBy');
  });
});
