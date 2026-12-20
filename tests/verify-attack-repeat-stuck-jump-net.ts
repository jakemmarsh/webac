/**
 * TELEM.attack-repeat-stuck-jump-net (2026-12-20) — prod, end of retail on an ACE world, a bow: a repeat ended by a
 * jump (CancelAttack sent), the server's next shot began 60 ms later anyway (CommenceAttack, Aim, Reload at +331),
 * and no Ready had been applied when a movement key released the body at +1204. The event could not say whether the
 * player ever left the ground (a server motion drops a jump charge: CommandInterpreter::LoseControlToServer
 * @ 006b3170 → FinishJump), nor whether the server's messages had stopped arriving. Telemetry only: the events now
 * carry `airborne`, the stuck ones `airMs` and the connection's `net`, and the trail marks the jump (j / q / g / l).
 * What counts as stuck is unchanged.
 *
 * The real AttackRepeatReporter → the bridge's sanitizer.
 */
import { describe, expect, it } from 'vitest';
import type { RepeatEndInfo } from '../packages/renderer/src/controllers/AttackRequest.js';
import {
  AttackRepeatReporter, STUCK_CHECK_MS, STUCK_RELEASE_MIN_MS, type AttackBodyState, type AttackRepeatEvent,
} from '../packages/renderer/src/telemetry/AttackRepeatReporter.js';
import { sanitizeClientAttackRepeat } from '../services/ws-tcp-bridge/src/clientWorld.js';

const RELOAD = 0x40000016;
const READY = 0x41000003;
const JUMP_END: RepeatEndInfo = {
  reason: 'jump', error: null, mode: 'missile', target: 0x80001234, shots: 1, recommences: 0,
  sinceDoneMs: 894, sinceCommenceMs: null, sinceSentMs: 2517,
};

function rig(opts: { jump?: boolean; net?: (() => unknown) | null } = {}) {
  let ms = 500_000;
  let held = false;
  const jump = { charging: false, airborne: false };
  const posted: AttackRepeatEvent[] = [];
  const reporter = new AttackRepeatReporter({
    endpoint: 'https://bridge.example/client-preworld', build: 'test', trace: 'abcdef0123456789', era: () => 'eor', server: () => null,
    body: (): AttackBodyState => ({ forward: held ? RELOAD : READY, heldByServer: held, motionsPending: held, controlledByServer: true, moveToActive: false }),
    targetAlive: () => true,
    selectionKind: () => 'creature',
    combatStyle: () => 0x8000003f,
    ...(opts.jump === false ? {} : { jump: () => ({ ...jump }) }),
    now: () => ms,
    send: (_url, body) => { posted.push(JSON.parse(body) as AttackRepeatEvent); },
  });
  if (opts.net !== undefined) reporter.setNetDiagnostics(opts.net);
  const run = (totalMs: number) => { for (let t = 0; t < totalMs; t += 20) { ms += 20; reporter.tick(); } };
  return { reporter, posted, run, jump, setHeld: (v: boolean) => { held = v; }, of: (o: AttackRepeatEvent['outcome']) => posted.filter(e => e.outcome === o) };
}

const jumpMarks = (ev: AttackRepeatEvent): string[] => ev.trail!.split(',').map((t) => t.split(':')[1]).filter((m) => /^[jqgl]$/.test(m));

/** The prod shot: charge began, the repeat ended, the server's Aim came (dropping the charge), then its Reload. */
function prodShape(r: ReturnType<typeof rig>, leaveGround: boolean) {
  r.run(40); // frames before anything: the jump state has a "before"
  r.jump.charging = true;
  r.reporter.cancelSent();
  r.reporter.ended(JUMP_END);
  r.run(60);
  r.reporter.attackEvent('commence');
  r.reporter.serverMotion({ movementType: 0, forwardCommand: 0x26, style: 0x3f });
  r.setHeld(true);
  r.jump.charging = false;
  if (leaveGround) r.jump.airborne = true;
  r.run(260);
  r.reporter.serverMotion({ movementType: 0, forwardCommand: 0x16, style: 0x3f });
  r.run(STUCK_RELEASE_MIN_MS - 320 + 200);
}

describe('a stuck event says whether the player was in the air and whether the server was still being heard', () => {
  it('the charge the server\'s Aim dropped: j then q on the trail, airborne false, airMs 0', () => {
    const r = rig();
    prodShape(r, false);
    r.reporter.releasing('move_key');
    const [ev] = r.of('attack_repeat_stuck');
    expect(ev).toMatchObject({ reason: 'jump', endedBy: 'move_key', heldByServer: true, airborne: false, airMs: 0, releases: 0 });
    expect(jumpMarks(ev)).toEqual(['j', 'q']);
    const marks = ev.trail!.split(',').map((t) => t.split(':')[1]);
    expect(marks.indexOf('q')).toBeGreaterThan(marks.indexOf('c'));
    // The bridge keeps every new field.
    expect(sanitizeClientAttackRepeat(ev)!).toMatchObject({ airborne: false, airMs: 0, trail: ev.trail });
  });

  it('a jump that left the ground and came down: g then l, airMs counts only the frames off the ground', () => {
    const r = rig();
    r.run(40);
    r.jump.charging = true;
    r.reporter.ended(JUMP_END);
    r.run(100);
    r.jump.charging = false; r.jump.airborne = true;
    r.reporter.serverMotion({ movementType: 0, forwardCommand: 0x16, style: 0x3f });
    r.setHeld(true);
    r.run(600);
    r.jump.airborne = false;
    r.run(500);
    r.reporter.releasing('move_key');
    const [ev] = r.of('attack_repeat_stuck');
    expect(ev.airborne).toBe(false);
    expect(ev.airMs).toBeGreaterThanOrEqual(560);
    expect(ev.airMs).toBeLessThanOrEqual(620);
    expect(jumpMarks(ev)).toEqual(['j', 'g', 'l']);
    expect(sanitizeClientAttackRepeat(ev)!.airMs).toBe(ev.airMs);
  });

  it('still in the air at the read: airborne true on the none_yet', () => {
    const r = rig();
    r.run(40);
    r.reporter.ended(JUMP_END);
    r.jump.airborne = true;
    r.setHeld(true);
    r.run(STUCK_CHECK_MS + 40);
    const [ev] = r.of('attack_repeat_stuck');
    expect(ev).toMatchObject({ endedBy: 'none_yet', airborne: true });
    expect(ev.airMs).toBeGreaterThan(STUCK_CHECK_MS - 100);
    expect(sanitizeClientAttackRepeat(ev)!.airborne).toBe(true);
  });

  it('the connection at the read rides on both stuck events and not on attack_repeat_ended', () => {
    let rxAgoMs = 12;
    const r = rig({ net: () => ({ rxAgoMs, rxMsgAgoMs: rxAgoMs, rxHeld: 3, rxMissing: 1, naks: 2, secret: 'never' }) });
    r.reporter.ended(JUMP_END);
    r.setHeld(true);
    rxAgoMs = 870;
    r.run(STUCK_CHECK_MS + 40);
    r.setHeld(false);
    r.run(100);
    const [ended] = r.of('attack_repeat_ended');
    const [stuck] = r.of('attack_repeat_stuck');
    const [end] = r.of('attack_repeat_stuck_end');
    expect(ended.net).toBeUndefined();
    expect(stuck.net).toMatchObject({ rxAgoMs: 870, rxHeld: 3, rxMissing: 1 });
    expect(end.net).toMatchObject({ rxAgoMs: 870 });
    expect(JSON.stringify(stuck)).not.toContain('never');
    const clean = sanitizeClientAttackRepeat({ ...stuck, net: { ...stuck.net, rxHeld: 'x', extra: 1 } })!;
    expect(clean.net).toMatchObject({ rxAgoMs: 870, rxMissing: 1, rxHeld: null });
    expect(clean.net).not.toHaveProperty('extra');
    expect(sanitizeClientAttackRepeat({ ...ended, net: stuck.net })).not.toHaveProperty('net');
  });

  it('no connection reader, a throwing one, and no jump reader: the events go out without the fields', () => {
    const a = rig({ jump: false });
    a.reporter.ended(JUMP_END);
    a.setHeld(true);
    a.run(STUCK_CHECK_MS + 40);
    const [ev] = a.of('attack_repeat_stuck');
    expect(ev.net).toBeUndefined();
    expect(ev.airborne).toBeNull();
    expect(ev.airMs).toBe(0);
    expect(jumpMarks(ev)).toEqual([]);
    const b = rig({ net: () => { throw new Error('gone'); } });
    b.reporter.ended(JUMP_END);
    b.setHeld(true);
    b.run(STUCK_CHECK_MS + 40);
    expect(b.of('attack_repeat_stuck')).toHaveLength(1);
    expect(b.of('attack_repeat_stuck')[0].net).toBeUndefined();
  });
});

describe('what counts as stuck is unchanged (both directions)', () => {
  it('an older page\'s event (no airborne / airMs / net) still passes the bridge, and a trail with other letters is still refused', () => {
    const r = rig();
    prodShape(r, false);
    r.reporter.releasing('move_key');
    const [ev] = r.of('attack_repeat_stuck');
    const { airborne: _a, airMs: _m, net: _n, ...old } = ev;
    const clean = sanitizeClientAttackRepeat({ ...old, trail: '-2517:a,-894:d0,0:x,60:c,61:m3f.26.0' })!;
    expect(clean).toMatchObject({ outcome: 'attack_repeat_stuck', airborne: null, airMs: null, trail: '-2517:a,-894:d0,0:x,60:c,61:m3f.26.0' });
    expect(clean).not.toHaveProperty('net');
    expect(sanitizeClientAttackRepeat({ ...ev, trail: '0:x,5:z' })!.trail).toBeNull();
    expect(sanitizeClientAttackRepeat({ ...ev, airMs: -1, airborne: 'yes' })).toMatchObject({ airMs: null, airborne: null });
  });

  it('a jump is never a stuck event by itself: a body not held posts nothing, with or without the jump reader', () => {
    for (const jump of [true, false]) {
      const r = rig({ jump });
      r.run(40);
      r.jump.charging = true;
      r.reporter.ended(JUMP_END);
      r.run(120);
      r.jump.charging = false; r.jump.airborne = true;
      r.run(900);
      r.jump.airborne = false;
      r.run(STUCK_CHECK_MS);
      r.reporter.releasing('move_key');
      expect(r.of('attack_repeat_stuck')).toHaveLength(0);
      expect(r.of('attack_repeat_stuck_end')).toHaveLength(0);
    }
  });

  it('the cases already seen in prod still post (attack press after 1.9 s; none_yet at 2 s), and a release under 1 s still does not', () => {
    const press = rig();
    press.reporter.ended({ ...JUMP_END, reason: 'attack_done_error', error: 0x36 });
    press.setHeld(true);
    press.run(1900);
    press.reporter.releasing('attack_press');
    expect(press.of('attack_repeat_stuck')[0]).toMatchObject({ reason: 'attack_done_error', error: 54, endedBy: 'attack_press', airborne: false, airMs: 0 });

    const none = rig();
    none.reporter.ended({ ...JUMP_END, reason: 'selection' });
    none.setHeld(true);
    none.run(STUCK_CHECK_MS + 40);
    expect(none.of('attack_repeat_stuck')[0]).toMatchObject({ reason: 'selection', endedBy: 'none_yet' });

    const quick = rig();
    quick.reporter.ended(JUMP_END);
    quick.setHeld(true);
    quick.run(STUCK_RELEASE_MIN_MS - 200);
    quick.reporter.releasing('move_key');
    quick.run(STUCK_CHECK_MS);
    expect(quick.of('attack_repeat_stuck')).toHaveLength(0);
  });
});
