/**
 * BUG.ac1999-stop-unsent-after-stance (2026-12-26) — a movement key let go while the server has control.
 *
 * Prod, AC1999: the last arrow of a repeating bow attack, W tapped, and the server's copy ran 47 m on alone. The press
 * sends CancelAttack and a running MoveToState; the server answers the CancelAttack with a stance motion made before it
 * read the run (AttackManager OnAttackCancelled → DoForcedMotion); that hands it control, and the key-up sent nothing.
 *  - End of retail and the classic eras: retail's own rule, HandleKeyboardCommand @ 0x006b3690 (NukeCommand only).
 *  - 1999: HandleKeyboardCommand @ 0x00420050 takes control back (0x004dba50 → 0x0041f3a0) and sends (0x00420630) for
 *    a key-up as for a key-down.
 */
import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { simulateKeys, type SimOptions } from './_harness/movement-sim.js';
import { AC1999_WORLD_RULES, CLASSIC_WORLD_RULES, EOR_WORLD_RULES } from '../packages/renderer/src/era/EraWorldRules.js';
import type { Ev } from '../tools/lib/movement-scenarios.ts';

const PEACE = 0x3d;
const BOW = 0x8000003f;
const READY = 0x03; // the wire's low 16 bits
const AC1999 = AC1999_WORLD_RULES.keyUpTakesControl;
const EOR = EOR_WORLD_RULES.keyUpTakesControl;

/** Bow out, a key tapped for `heldMs`, and the server's bow → peace motion reaching us in between. */
function tap(code: string, keyUpTakesControl: boolean, heldMs = 250, extra: Partial<SimOptions> = {}) {
  const events: Ev[] = [[0, 'down', code], [heldMs, 'up', code]];
  const r = simulateKeys({
    portal: openDat(DAT_PATHS.portal), events, keyTimes: events.map((e) => e[0]), endMs: 3000, style: BOW, runRate: 2.5,
    serverMotions: [{ t: 60, type: 0, style: PEACE, fwd: READY, fwdSpeed: 1, actions: [] }], keyUpTakesControl, ...extra,
  });
  const mts = r.wire.flatMap((w) => (w.a.kind === 'moveToState' ? [{ t: w.t, raw: w.a.raw }] : []));
  const at = (t: number) => r.frames.reduce((b, f) => (f.t <= t ? f : b), r.frames[0]);
  const end = r.frames[r.frames.length - 1];
  return { r, mts, coast: Math.hypot(end.fwd - at(heldMs + 50).fwd, end.right - at(heldMs + 50).right) };
}
const still = (raw: { forward?: number; sidestep?: number; turn?: number }) => raw.forward === undefined && !raw.sidestep && !raw.turn;

describe('the era rule', () => {
  it('only the 1999 client sends a key-up under server control', () => {
    expect([EOR, CLASSIC_WORLD_RULES.keyUpTakesControl, AC1999]).toEqual([false, false, true]);
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal))('a key let go while the server changes the stance', () => {
  const KEYS = ['KeyW', 'KeyX', 'KeyA', 'KeyD', 'KeyZ', 'KeyC'];

  it.each(KEYS)('AC1999: %s sends its stop, once, and the body stands', (code) => {
    const { mts, coast, r } = tap(code, AC1999);
    expect(mts).toHaveLength(2);
    expect(still(mts[0].raw)).toBe(false);
    expect(mts[1].t).toBe(250);
    expect(still(mts[1].raw)).toBe(true);
    expect(coast).toBeLessThan(0.05);
    expect(r.endControlledByServer).toBe(false);
  });

  it.each(KEYS)('end of retail and Dark Majesty: %s sends nothing (0x006b3690)', (code) => {
    const { mts, r } = tap(code, EOR);
    expect(mts).toHaveLength(1);
    expect(r.endControlledByServer).toBe(true);
  });

  it('AC1999: one of two keys let go reports the other still held', () => {
    const events: Ev[] = [[0, 'down', 'KeyW'], [20, 'down', 'KeyD'], [250, 'up', 'KeyW'], [600, 'up', 'KeyD']];
    const { mts } = tap('KeyW', AC1999, 250, { events, keyTimes: events.map((e) => e[0]) });
    expect(mts.map((m) => [m.raw.forward !== undefined, !!m.raw.turn])).toEqual([[true, false], [true, true], [false, true], [false, false]]);
  });

  it('AC1999: a key held on through the stance change says nothing extra; its release after that is one stop', () => {
    const { mts } = tap('KeyW', AC1999, 2500);
    expect(mts.map((m) => still(m.raw))).toEqual([false, true]);
  });

  const attack = (rule: boolean, w: [number, number], server: SimOptions['serverMotions'], combat: 'melee' | 'missile') => {
    const events = ([[0, 'down', 'Slash'], [10, 'up', 'Slash'], [50, 'down', 'End'], [400, 'up', 'End'], [w[0], 'down', 'KeyW'], [w[1], 'up', 'KeyW']] as Ev[]).sort((a, b) => a[0] - b[0]);
    const { mts, r } = tap('KeyW', rule, w[1], { events, keyTimes: events.map((e) => e[0]), combat, style: combat === 'melee' ? 0x8000003c : BOW, serverMotions: server, serverCombat: combat === 'missile' ? [{ t: 1055, event: 'attackDone', code: 0 }] : [] }); // OnAttackCancelled's NotifyAttackDone
    return { stops: mts.filter((m) => m.t >= w[1]).length, cancels: r.attacks.filter((a) => a.kind === 'cancelAttack').map((a) => a.t), attacks: r.attacks.filter((a) => a.kind === 'attack').length, server: r.endControlledByServer };
  };

  it('the prod order: the last arrow, W cancels the repeat, the server\'s older stance motion crosses it, W comes up', () => {
    const server = [{ t: 1060, type: 0, style: PEACE, fwd: READY, fwdSpeed: 1, actions: [] }] as SimOptions['serverMotions'];
    // The press cancels twice, as retail's (TakeControlFromServer, then HandleNewForwardMovement); the key-up adds none.
    expect(attack(AC1999, [1000, 1250], server, 'missile')).toEqual({ stops: 1, cancels: [1000, 1000], attacks: 1, server: false });
    expect(attack(EOR, [1000, 1250], server, 'missile')).toEqual({ stops: 0, cancels: [1000, 1000], attacks: 1, server: true });
  });

  // The cost, as in 1999: 0x004dba50 cancels the attack (0x004f94b0) and stops the server's charge for a key-up too.
  it('a key let go during a server charge: AC1999 cancels the attack, end of retail leaves it', () => {
    const server = [{ t: 1000, type: 6, style: 0x3c, fwd: 0, fwdSpeed: 1, actions: [] }] as SimOptions['serverMotions'];
    expect(attack(AC1999, [20, 1200], server, 'melee')).toEqual({ stops: 1, cancels: [1200], attacks: 1, server: false });
    expect(attack(EOR, [20, 1200], server, 'melee')).toEqual({ stops: 0, cancels: [], attacks: 1, server: true });
  });
});
