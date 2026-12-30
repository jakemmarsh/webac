import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { HeldPose } from '../packages/renderer/src/models/HeldPose.ts';
import {
  type AcquiredEntry, type ClientProbe, type PlaythroughDriver, type Step, type Signals, type StepContext, emptySignals, eraPlan, freshState, playthroughSteps,
  renderReport, runPlaythrough, selectSteps,
  openHeading,
} from '../tools/lib/playthrough.ts';
import { judgePackDropped,
  type ChargenPoll, type GridCell, type GridState, type MoveSample, ADMIN_COMMANDS, judgeMainPackDrop, REGRESSION_STEP_IDS, RETAIL_COAST_PER_MPS,
  bottomRowAt, capacityBarFraction, coastFromSamples, fillNeeded, freeShortcutSlot, heldPastLanding, judgeChargenWait, judgeCoast, judgeMeter,
  judgeOptionDefaults, judgeScrollKept, judgeShortcutIcon, lastWield, optionDefaultsFor, optionDefaultsStep, parseWieldLine, pickDragPair,
  regressionSteps, rowOf, scrollTargetFor, shieldRelogStep, structureBarFraction, usedTool, sidePackFiller, visibleRowsOf, withRegressionSteps,
  WALK_SHORT_METRES, WALK_SHORT_MIN_MOVED, WALK_SHORT_TRIES, WALK_BEARINGS, judgeWalk, nextWalkPlan, openWaysFrom, pointAlong, walkPlan, walkShortStep, shortcutTrayRefusal,
  type KeysState, judgeKeysState, readyForKeys, runningJumpCoastStep,
  PACK_SPACE_WANTED, leavesNoTrace, mainPackFree, packSpaceStep, spawnHeld, acquiredLedgerPath, fileLedger, packSpaceDrops, recordAcquired, packStackMerges,
  DEATH_WAIT_MS, OWN_RUN_STEP_IDS, STANCE_JS, type DeathRespawnSeen, type StanceSeen, deathRespawnStep, judgeDeathRespawn, judgeStance, suicideRefusal,
} from '../tools/lib/playthrough-regressions.ts';
import { MotionStance } from '../packages/renderer/src/animation/MotionCommands.ts';

// The week's player-reported regressions as play-through steps (2026-11-07): the step order, --only, the report,
// and the pure verdicts each step reaches from what the page drew. The steps themselves run live (the lead).

const ERAS = ['ac1999-retail', 'eor', 'classicace-customdm'] as const;
const plan = (era: string, admin = false) => withRegressionSteps(playthroughSteps(eraPlan(era), { admin }), regressionSteps(eraPlan(era), { admin }));

describe('regression steps: where they run and --only', () => {
  it('every era runs them all; option-defaults and pack-space right after entering the world, the rest before @help; the run still ends with the logout', () => {
    for (const e of ERAS) {
      const ids = plan(e).map((s) => s.id);
      for (const id of REGRESSION_STEP_IDS) expect(ids, `${e} ${id}`).toContain(id);
      expect(ids[0]).toBe('enter-world');
      expect(ids.slice(1, 3)).toEqual(['option-defaults', 'pack-space']);
      const rest = REGRESSION_STEP_IDS.slice(1).map((id) => ids.indexOf(id));
      expect(rest).toEqual([...rest].sort((a, b) => a - b));
      expect(ids.indexOf('create-character-click') + 1).toBe(ids.indexOf('cmd-help'));
      expect(ids.indexOf('pack-scroll-sort')).toBeGreaterThan(ids.indexOf('give-npc'));
      expect(ids.at(-1)).toBe('logout-relogin');
    }
  });
  it('with --admin the prep runs right before the magic, after the vendor and loot steps', () => {
    const ids = plan('ac1999-retail', true).map((s) => s.id);
    expect(ids.slice(0, 3)).toEqual(['enter-world', 'option-defaults', 'pack-space']);
    expect(ids.indexOf('admin-prep') + 1).toBe(ids.indexOf('magic-mode'));
    expect(ids.indexOf('admin-prep')).toBeGreaterThan(ids.indexOf('vendor-sell'));
  });
  it('--only runs a new step alone (the world entry and the pack-space check always; the --admin prep only for magic)', () => {
    expect(selectSteps(plan('eor'), ['pack-bars']).map((s) => s.id)).toEqual(['enter-world', 'pack-space', 'pack-bars']);
    expect(selectSteps(plan('ac1999-retail', true), ['shield-relog', 'running-jump-coast']).map((s) => s.id)).toEqual(['enter-world', 'pack-space', 'shield-relog', 'running-jump-coast']);
    expect(selectSteps(plan('ac1999-retail', true), ['cast-self']).map((s) => s.id)).toEqual(['enter-world', 'pack-space', 'admin-prep', 'cast-self']);
    expect(selectSteps(plan('classicace-customdm'), ['option-defaults']).map((s) => s.id)).toEqual(['enter-world', 'option-defaults', 'pack-space']);
    expect(() => selectSteps(plan('eor'), ['pack-bar'])).toThrow(/unknown step id.*pack-bars/);
  });
  it('every era has spawn and set-health commands for --admin', () => {
    expect(ADMIN_COMMANDS['ac1999-retail'].spawn(511)).toBe('@spawnwcidinv 511');
    expect(ADMIN_COMMANDS.eor.spawn(511)).toBe('@ci 511');
    expect(ADMIN_COMMANDS['classicace-customdm'].setHealth(9)).toBe('@sethealth 9');
  });
  it('the report names the era\'s steps a --only run left out', () => {
    const all = plan('eor');
    const res = { records: [{ id: 'enter-world', title: 'Enter the world', status: 'ok' as const, detail: 'in', problems: [], screenshots: [], ms: 1000, signals: emptySignals() },
      { id: 'pack-bars', title: 'bars', status: 'ok' as const, detail: 'drawn', problems: [], screenshots: [], ms: 1000, signals: emptySignals() }], aborted: null };
    const md = renderReport(res, { era: eraPlan('eor'), url: 'http://x/?password=p', account: 'a', character: 'C', started: new Date(0), finished: new Date(1000), planned: all });
    expect(md).toMatch(/Not run this time \(--only\): .*`option-defaults`.*`pack-scroll-sort`/);
    expect(md).not.toMatch(/Not run this time[^\n]*`pack-bars`/);
    expect(md).toMatch(/\| 2 \| bars \(`pack-bars`\) \| ok \|/);
  });
});

describe('vendor-main-pack: what dropping the main pack on a vendor must do (webac#40)', () => {
  const row = (over = {}) => ({ name: 'Apple', worn: false, inSidePack: false, isPack: false, ...over });
  const good = { tab: 2, listed: [row()], notices: ['Selling contents of Tester'] };
  it('end of retail and Dark Majesty: loose items and the line; the old silent drop fails', () => {
    for (const e of ['eor', 'classicace-customdm']) {
      expect(judgeMainPackDrop(e, good)).toEqual([]);
      expect(judgeMainPackDrop(e, { ...good, listed: [] })).toEqual([]); // nothing the vendor buys
      expect(judgeMainPackDrop(e, { tab: 0, listed: [], notices: [] })).toHaveLength(2);
      expect(judgeMainPackDrop(e, { ...good, listed: [row({ worn: true }), row({ inSidePack: true }), row({ isPack: true })] })).toHaveLength(3);
    }
  });
  it('1999 refuses it and lists nothing', () => {
    const refused = { tab: 2, listed: [], notices: ['That item cannot be sold here'] };
    expect(judgeMainPackDrop('ac1999-retail', refused)).toEqual([]);
    expect(judgeMainPackDrop('ac1999-retail', good)).toHaveLength(2);
  });
  it('runs right after the vendor steps', () => {
    const ids = plan('eor').map((s) => s.id);
    expect(ids.indexOf('vendor-main-pack')).toBe(ids.indexOf('vendor-supplies') + 1);
  });
});

describe('option-defaults: the era\'s fresh-profile values', () => {
  it('1999: Environment Detail Textures off, both texture menus Full; end of retail and Dark Majesty: on, Medium / High', () => {
    const want = (e: string) => Object.fromEntries(optionDefaultsFor(eraPlan(e)).map((o) => [o.key, o.kind === 'menu' ? o.label : o.on]));
    expect(want('ac1999-retail')).toEqual({ buildingDetailTextures: false, landscapeTextureDetail: 'Full', environmentTextureDetail: 'Full', landscapeDetailTextures: false });
    for (const e of ['eor', 'classicace-customdm']) expect(want(e)).toEqual({ buildingDetailTextures: true, landscapeTextureDetail: 'Medium', environmentTextureDetail: 'High', landscapeDetailTextures: false });
  });
  const want1999 = optionDefaultsFor(eraPlan('ac1999-retail'));
  const good = [
    { key: 'buildingDetailTextures', present: true, kind: 'toggle' as const, visible: true, on: false, art: 'off' as const },
    { key: 'landscapeTextureDetail', present: true, kind: 'menu' as const, visible: true, value: 'Full' },
    { key: 'environmentTextureDetail', present: true, kind: 'menu' as const, visible: true, value: 'full' },
    { key: 'landscapeDetailTextures', present: false },
  ];
  it('rows that show the defaults pass (an optional row the era doesn\'t draw is fine)', () => {
    expect(judgeOptionDefaults(want1999, good)).toEqual([]);
  });
  it('a wrong value, a bullet drawing the other art, a covered row and a missing row each fail', () => {
    const bad = good.map((r) => (r.key === 'buildingDetailTextures' ? { ...r, on: true, art: 'on' as const } : r.key === 'landscapeTextureDetail' ? { ...r, value: 'Medium', visible: false } : r));
    const p = judgeOptionDefaults(want1999, bad).join('\n');
    expect(p).toMatch(/buildingDetailTextures: on, the era's default is off/);
    expect(p).toMatch(/buildingDetailTextures: the bullet draws the on art, not off/);
    expect(p).toMatch(/landscapeTextureDetail: shows "Medium", the era's default is "Full"/);
    expect(p).toMatch(/landscapeTextureDetail: the row is covered/);
    expect(judgeOptionDefaults(want1999, good.filter((r) => r.key !== 'environmentTextureDetail'))).toEqual(['environmentTextureDetail: no row on the Config page']);
  });
  it('the bullet art must agree with the row state (data-option-on alone is not what the player sees)', () => {
    const p = judgeOptionDefaults(want1999, good.map((r) => (r.key === 'buildingDetailTextures' ? { ...r, art: 'on' as const } : r)));
    expect(p).toEqual(['buildingDetailTextures: the bullet draws the on art, not off']);
  });
  it('a reused profile (--profile) skips: its options are what it saved', async () => {
    const d = new FakeDriver();
    d.freshProfile = false;
    const r = await optionDefaultsStep().run(ctxOf(d));
    expect(r.status).toBe('skipped');
    expect(r.detail).toMatch(/reuses a browser profile/);
  });
});

/** A 6-column grid of `n` items in a 3-row (96 px) viewport scrolled to `scrollTop`, cells laid out on screen. */
function gridOf(n: number, scrollTop: number, opts: { slots?: number; bottomHit?: number; order?: number[] } = {}): GridState {
  const slots = opts.slots ?? 102;
  const viewport = { x: 100, y: 200, w: 192, h: 96 };
  const order = opts.order ?? Array.from({ length: n }, (_, i) => 0x8000_0000 + i);
  const cells: GridCell[] = Array.from({ length: slots }, (_, i) => ({
    i, guid: i < n ? order[i] : 0, rect: { x: 100 + (i % 6) * 32, y: 200 + Math.floor(i / 6) * 32 - scrollTop, w: 32, h: 32 },
  }));
  const bottom = bottomRowAt(scrollTop, 96, 32);
  return { cols: 6, rowPx: 32, clientHeight: 96, scrollTop, maxScroll: Math.ceil(slots / 6) * 32 - 96, viewport, down: { x: 300, y: 280, w: 16, h: 16 }, up: { x: 300, y: 200, w: 16, h: 16 }, cells, bottomHit: opts.bottomHit ?? bottom * 6 };
}

describe('pack-scroll-sort: filling, scrolling and the drag (webac#27)', () => {
  it('fills until the last item sits two rows past a 3-row viewport', () => {
    expect(visibleRowsOf(96, 32)).toBe(3);
    expect(fillNeeded(10, 3, 6)).toBe(15); // 25 items: the last in row 5 (index 24)
    expect(fillNeeded(30, 3, 6)).toBe(0);
    expect(rowOf(24, 6)).toBe(4);
  });
  it('scrolls so the last item\'s row is the bottom one, in whole rows, within the list', () => {
    expect(scrollTargetFor(24, 6, 32, 96, 1536)).toBe(64); // rows 2-4 on screen
    expect(scrollTargetFor(4, 6, 32, 96, 1536)).toBe(0);
    expect(scrollTargetFor(101, 6, 32, 96, 448)).toBe(448); // the last of 102 fixed cells: the list's end
    expect(bottomRowAt(64, 96, 32)).toBe(4);
  });
  it('drags an item of the bottom row onto one in the row above', () => {
    const g = gridOf(25, 64);
    const pair = pickDragPair(g)!;
    expect(rowOf(pair.from.i, 6)).toBe(4);
    expect(pair.from.i).toBe(24);
    expect(rowOf(pair.to.i, 6)).toBe(3);
  });
  it('no pair when the bottom row holds nothing', () => {
    expect(pickDragPair(gridOf(12, 64))).toBeNull();
  });
  it('kept: the same offset and the same bottom row after the move pass', () => {
    const before = gridOf(25, 64);
    const moved = before.cells[24].guid;
    const order = before.cells.slice(0, 25).map((c) => c.guid).filter((g) => g !== moved);
    order.splice(18, 0, moved);
    expect(judgeScrollKept(before, gridOf(25, 64, { order }), moved)).toEqual([]);
  });
  it('reset to the top (the reported bug) fails twice over: the offset and the rows on screen', () => {
    const before = gridOf(25, 64);
    const moved = before.cells[24].guid;
    const order = before.cells.slice(0, 25).map((c) => c.guid).filter((g) => g !== moved);
    order.splice(18, 0, moved);
    const p = judgeScrollKept(before, gridOf(25, 0, { order, bottomHit: 12 }), moved);
    expect(p.join('\n')).toMatch(/scroll offset went from 64 px to 0 px \(webac#27/);
    expect(p.join('\n')).toMatch(/bottom row shows grid row 2 .*not row 4/);
  });
  it('a drag that moved nothing is reported (the check can\'t be judged)', () => {
    const before = gridOf(25, 64);
    expect(judgeScrollKept(before, gridOf(25, 64), before.cells[24].guid)[0]).toMatch(/moved nothing/);
  });
});

describe('pack-bars: the meters as drawn (webac#25)', () => {
  it('a side pack holding 3 of 12 shows a quarter; a used kit 12 of 20 shows 60%', () => {
    expect(judgeMeter('sack', { shown: true, barH: 30, fillH: 8, covered: false }, capacityBarFraction(12, 3))).toEqual([]);
    expect(judgeMeter('kit', { shown: true, barH: 30, fillH: 18, covered: false }, structureBarFraction(12, 20))).toEqual([]);
  });
  it('a missing bar, a wrong fill and a covered cell each fail; a bar where none belongs fails', () => {
    expect(judgeMeter('kit', { shown: false, barH: 0, fillH: 0, covered: false }, 0.6)[0]).toMatch(/no bar drawn \(it should show 60%\)/);
    expect(judgeMeter('kit', null, 0.6)[0]).toMatch(/no bar drawn/);
    expect(judgeMeter('kit', { shown: true, barH: 30, fillH: 30, covered: false }, 0.6)[0]).toMatch(/fill shows 100%, it should show 60%/);
    expect(judgeMeter('kit', { shown: true, barH: 30, fillH: 18, covered: true }, 0.6)[0]).toMatch(/drawn over the cell/);
    expect(judgeMeter('full kit', { shown: true, barH: 30, fillH: 30, covered: false }, structureBarFraction(20, 20))[0]).toMatch(/drawn where none should be/);
    expect(judgeMeter('empty sack', null, capacityBarFraction(12, 0))).toEqual([]);
  });
  it('a meter scaled with the HUD (45 px bar) is judged by its fraction', () => {
    expect(judgeMeter('kit', { shown: true, barH: 45, fillH: 27, covered: false }, 0.6)).toEqual([]);
  });
  it('a used kit or lockpick is one below its max uses; a full one or a sword is not', () => {
    const it = (name: string, structure?: number, maxStructure?: number) => ({ guid: 1, name, wcid: 628, container: 0, structure, maxStructure, itemType: 0, validLocations: 0 });
    expect(usedTool(it('Crude Healing Kit', 19, 20))).toBe(true);
    expect(usedTool(it('Crude Lockpick', 3, 20))).toBe(true);
    expect(usedTool(it('Crude Healing Kit', 20, 20))).toBe(false);
    expect(usedTool(it('Sword', 5, 10))).toBe(false);
  });
  it('what pack-bars may put in the side pack: never a kit or lockpick (fast run 4 moved the Handy Healing Kit into the Sack), a pack or a wearable', () => {
    const it = (name: string, o: { maxStructure?: number; itemType?: number; validLocations?: number } = {}) => ({ name, itemType: o.itemType ?? 0x80, validLocations: o.validLocations ?? 0, maxStructure: o.maxStructure });
    expect(sidePackFiller(it('Handy Healing Kit', { maxStructure: 20 }))).toBe(false);
    expect(sidePackFiller(it('Crude Lockpick'))).toBe(false);
    expect(sidePackFiller(it('Sack', { itemType: 0x200 }))).toBe(false);
    expect(sidePackFiller(it('Leather Cap', { validLocations: 0x1 }))).toBe(false);
    expect(sidePackFiller(it('Calling Stone'))).toBe(true);
  });
  it('the kit goes on the first empty of slots 2-9 (slot 1 is toolbar-relog\'s), or stays where it already is', () => {
    expect(freeShortcutSlot([5, 6, 0, 0], 9)).toBe(2);
    expect(freeShortcutSlot([0, 0, 0], 9)).toBe(1);
    expect(freeShortcutSlot([5, 6, 9], 9)).toBe(2);
    expect(freeShortcutSlot([1, 2, 3, 4, 5, 6, 7, 8, 9], 99)).toBe(-1);
  });
});

describe('shield-relog: what the shield DRAWS after the relog against right after equipping (webac#26)', () => {
  const equipLine = '[Wield] Attached Metal Round Shield (setup 0x2000155) to part_14 (location=3, placement=6 from ParentEvent, frame=0)';
  const loginLine = '[Wield] Attached Metal Round Shield (setup 0x2000155) to part_14 (location=3, placement=0 from CreateObject, frame=0)';
  const restingLine = '[Wield] Attached Metal Round Shield (setup 0x2000155) to part_14 (location=3, placement=101 from CreateObject, frame=101)';
  it('parses the player\'s attach line; a creature\'s line and an undefined placement are not it', () => {
    expect(parseWieldLine(equipLine)).toEqual({ name: 'Metal Round Shield', placement: 6, source: 'ParentEvent', frame: 0 });
    expect(parseWieldLine('[Wield] Attached Metal Round Shield to Drudge Skulker part_3 (location=3, placement=0 from CreateObject, frame=0)')).toBeNull();
    expect(parseWieldLine('[Wield] Attached Metal Round Shield (setup 0x2000155) to part_14 (location=3, placement=undefined from CreateObject)')).toBeNull();
    expect(lastWield(['x', equipLine, '[Wield] Attached Sword (setup 0x1) to part_10 (location=1, placement=0 from CreateObject, frame=0)'], 'Metal Round Shield')?.placement).toBe(6);
  });
  it('placement 6 at the equip and 0 after the relog, drawing the same pose, pass (the 2026-11-07 false failure)', async () => {
    const same = await runShield([equipLine], [loginLine], SHIELD_POSE, SHIELD_POSE);
    expect(same.status).toBe('ok');
    expect(same.detail).toMatch(/placement 6 → frame 0 \(ParentEvent\) right after equipping, placement 0 \(CreateObject\) after the relog: the same pose/);
  });
  it('the Resting (0x65) pose after the relog fails as webac#26', async () => {
    const bad = await runShield([equipLine], [restingLine], SHIELD_POSE, RESTING_POSE);
    expect(bad.status).toBe('fail');
    expect(bad.detail).toMatch(/placement 101 \(CreateObject\) after the relog: the relog draws it differently \(part_0 turned 90\.0°\) \(webac#26\)/);
  });
  it('no acDebug.heldPose: the resolved frames from the attach lines decide', async () => {
    expect((await runShield([equipLine], [loginLine])).status).toBe('ok');
    expect((await runShield([equipLine], [restingLine])).status).toBe('fail');
  });
  it('no shield held and no --admin: a skip that says how to get one', async () => {
    const d = new FakeDriver({ ...heldHandlers([]) });
    const r = await shieldRelogStep().run(ctxOf(d));
    expect(r.status).toBe('skipped');
    expect(r.detail).toMatch(/no shield held \(run with --admin/);
  });
});

describe('toolbar-relog: the slot draws the item\'s own icon, not only its guid', () => {
  it('a different drawn icon is named; a pending or missing icon is not judged', () => {
    expect(judgeShortcutIcon('url("data:a")', 'url("data:a")', 'Crude Lockpick')).toBeNull();
    expect(judgeShortcutIcon('url("data:b")', 'url("data:a")', 'Crude Lockpick')).toMatch(/draws a different icon than Crude Lockpick's own pack cell/);
    expect(judgeShortcutIcon(null, 'url("data:a")', 'x')).toBeNull();
    expect(judgeShortcutIcon('url("data:a")', undefined, 'x')).toBeNull();
  });
});

describe('running-jump-coast: the coast after landing (BUG.remote-running-jump-snapback)', () => {
  /** Run at `v` m/s, jump (airborne `air` s), then coast as calc_friction does (v e^-ln20·t) or stop dead. */
  function jump(v: number, opts: { dead?: boolean; air?: number } = {}): MoveSample[] {
    const out: MoveSample[] = [];
    let t = 0, x = 0;
    const dt = 16;
    for (; t < 1500; t += dt) { x += v * dt / 1000; out.push({ t, x, z: 0, g: true }); }
    const land = t + (opts.air ?? 0.6) * 1000;
    for (; t < land; t += dt) { x += v * dt / 1000; out.push({ t, x, z: 0, g: false }); }
    let s = opts.dead ? 0 : v;
    for (const end = t + 3000; t < end; t += dt) { x += s * dt / 1000; s *= Math.exp(-Math.log(20) * dt / 1000); out.push({ t, x, z: 0, g: true }); }
    return out;
  }
  it('retail\'s coast is v / ln 20: 2.18 m at 6.54 m/s', () => {
    expect(6.54 * RETAIL_COAST_PER_MPS).toBeCloseTo(2.18, 2);
  });
  it('a calc_friction coast measures v / ln 20 and passes', () => {
    const c = coastFromSamples(jump(6.54));
    if (typeof c === 'string') throw new Error(c);
    expect(c.landingSpeed).toBeCloseTo(6.54, 1);
    expect(c.coast).toBeGreaterThan(2.0);
    expect(c.coast).toBeLessThan(2.25);
    expect(judgeCoast(c)).toEqual([]);
  });
  // The a7a3ab62204e gate (AC1999, uphill): a 50 ms hop, W held 1.5 s past it, "coasted 11.57 m".
  it('a hop that landed before W was let go is jumped again, not judged', () => {
    const hop = jump(5.7, { air: 0.05 });
    const land = hop.find((s, i) => s.g && i > 0 && !hop[i - 1].g)!.t;
    expect(heldPastLanding(hop, 1400, land + 1500)).toMatch(/^W was let go 1500 ms after a \d+ ms hop had landed .*: run it again$/);
    expect(heldPastLanding(hop, 1400, land - 10)).toBeNull();
    expect(heldPastLanding(jump(6.5), 1400, 1700)).toBeNull();
    expect(heldPastLanding(hop.filter((s) => s.g), 1400, 9999)).toBeNull();
  });
  // The frames of a Dark Majesty run (2026-12-24): a 334 ms stall at the takeoff, then 1.95 m caught up in 13 ms.
  it('a stall that ends in a catch-up frame is not a 147 m/s landing', () => {
    const steps: [number, number, boolean][] = [[68, 0.4, true], [87, 0.533, true], [44, 0.4, true], [334, 0.533, false], [13, 1.95, false], [8, 0.031, false],
      [6, 0.061, false], [4, 0.058, false], [52, 0.35, true], [65, 0.379, true], [63, 0.284, true], [63, 0.26, true], [68, 0.218, true], [65, 0.176, true],
      [65, 0.14, true], [65, 0.1, true], [65, 0.06, true], [65, 0.01, true], [65, 0, true], [65, 0, true], [65, 0, true], [65, 0, true], [65, 0, true], [65, 0, true]];
    let t = 0, x = 0;
    const c = coastFromSamples(steps.map(([dt, d, g]) => ({ t: t += dt, x: x += d, z: 0, g })));
    expect(typeof c).toBe('object');
    if (typeof c === 'string') return;
    expect(c.landingSpeed).toBeGreaterThan(6);
    expect(c.landingSpeed).toBeLessThan(8);
    expect(judgeCoast(c)).toEqual([]);
  });
  // The 1b0af601ebde gate: "landed at 18.00 m/s, coasted 1.75 m": the stall ended right at the time the jump is looked for from.
  it('a stall just before the time looked from is not an 18 m/s landing', () => {
    const steps: [number, number, boolean][] = [[85, 0.55, true], [85, 0.55, true], [370, 0.01, true], [8, 2.42, false], [12, 0.11, false], [9, 0.05, false], [5, 0.05, false],
      [73, 0.49, false], [94, 0.55, true], [90, 0.41, true], [88, 0.32, true], [90, 0.27, true], [89, 0.2, true], [88, 0.14, true], [88, 0.12, true], [88, 0.09, true],
      [85, 0.07, true], [86, 0.05, true], [87, 0.04, true], [85, 0.03, true], [84, 0.02, true], [85, 0.02, true], [87, 0, true], [86, 0, true], [84, 0, true], [85, 0, true]];
    let t = 0, x = 0;
    const all = steps.map(([dt, d, g]) => ({ t: t += dt, x: x += d, z: 0, g }));
    const c = coastFromSamples(all, all[2].t);
    if (typeof c === 'string') throw new Error(c);
    expect(c.landingSpeed).toBeGreaterThan(5);
    expect(c.landingSpeed).toBeLessThan(8);
    expect(judgeCoast(c)).toEqual([]);
  });
  // The a6a871c8e877 gate: "coasted 0.95 m" of 2.15 m: it landed against a stake and slid 62° off along it.
  it('a coast that goes off along an obstacle is run again, not judged', () => {
    const all = jump(6.45), up = all.findIndex((s) => !s.g), down = all.findIndex((s, i) => i > up && s.g);
    const land = all[down], cos = Math.cos(62 * Math.PI / 180), sin = Math.sin(62 * Math.PI / 180);
    const along = all.map((s, i) => { const d = (s.x - land.x) * cos; return i <= down ? s : { ...s, x: land.x + d * cos, z: land.z - d * sin }; });
    expect(coastFromSamples(along)).toMatch(/^the coast went 62° off .*: run it again$/);
    // Straight on but short is still the dead stop.
    const short = coastFromSamples(all.map((s, i) => (i <= down ? s : { ...s, x: land.x + (s.x - land.x) * 0.45 })));
    if (typeof short === 'string') throw new Error(short);
    expect(judgeCoast(short)[0]).toMatch(/a dead stop/);
  });
  // The 453c026f50d4 gate: "coasted 0.11 m": it landed square against a standing stone and slid 0.11 m sideways.
  it('a landing square against a stone, with a few centimetres of slide along it, is run again', () => {
    // ms, x, z, on the ground: the gate's own samples (28-jump-landed-samples.json), rebased.
    const gate = [[0, 0.19, 0], [75, 0.17, 0.53, 0], [151, 0.15, 1.02, 0], [226, 0.13, 1.51, 0], [300, 0.1, 2.0, 0], [376, 0.08, 2.49, 0], [453, 0.05, 2.98, 0],
      [530, 0.03, 3.47, 0], [602, 0.01, 3.96, 0], [684, -0.02, 4.5], [761, 0.01, 4.51], [837, 0.04, 4.5], [914, 0.07, 4.49], [992, 0.09, 4.48], [1071, 0.1, 4.47],
      [1150, 0.1, 4.47], [1229, 0.1, 4.47], [1308, 0.1, 4.47], [1706, 0.1, 4.47]].map(([t, x, z, g = 1]) => ({ t, x, z, g: g === 1 }));
    expect(coastFromSamples(gate)).toMatch(/^the coast went \d+° off .*: run it again$/);
    // The bug the step is for, a dead stop on open ground, still fails.
    const dead = coastFromSamples(gate.map((q, i) => (i < 9 ? q : { ...q, x: -0.02, z: 4.5 })));
    if (typeof dead === 'string') throw new Error(dead);
    expect(judgeCoast(dead)[0]).toMatch(/a dead stop/);
  });
  // The same gate: the probe slides round a stone and still ends at the far point.
  it('open ground is open at every metre, not only at the far end', async () => {
    // A stone 15 m north; a body can't stand within 1 m of its middle, but a walk to 22 m gets round it.
    const stone = { x: 0, y: 15 };
    const ctx = (stones: { x: number; y: number }[]) => ({ driver: { call: async (_: string, [to]: [{ x: number; y: number }]) => {
      const hit = stones.find((q) => Math.hypot(q.x - to.x, q.y - to.y) < 1);
      return hit ? { x: hit.x + 1, y: hit.y } : to;
    } } }) as unknown as Parameters<typeof openHeading>[0];
    expect(await openHeading(ctx([]), 22, { x: 0, y: 0, heading: 0 })).toBe(0);
    expect(await openHeading(ctx([stone]), 22, { x: 0, y: 0, heading: 0 })).toBe(90);
  });
  // The 33cb5a0f7007 gate: "landed at 2.22 m/s, coasted 0.01 m": the jump ended against a pine and dropped.
  it('a jump that ends against a tree in the air is run again, not judged; a dead stop at the landing still fails', () => {
    // ms, z from the gate's own samples (27-jump-landed-samples.json), rebased.
    const gate = [[1274, 3.63], [1366, 2.97], [1461, 2.44], [1554, 1.78], [1646, 1.26], [1752, 0.6, 0], [1847, 0, 0], [1938, 0, 0], [2030, 0, 0], [2120, 0, 0],
      [2216, 0.01], [2310, 0.01], [2402, 0.01], [2495, 0.01], [2589, 0.01], [2683, 0.01], [2776, 0.01], [2866, 0.01]]
      .map(([t, z, g = 1]) => ({ t, x: 0, z, g: g === 1 }));
    expect(coastFromSamples(gate)).toMatch(/^it ran into something in the air/);
    const all = jump(6.45), up = all.findIndex((s) => !s.g), down = all.findIndex((s, i) => i > up && s.g);
    const dead = coastFromSamples(all.map((s, i) => (i <= down ? s : { ...s, x: all[down].x, z: all[down].z })));
    if (typeof dead === 'string') throw new Error(dead);
    expect(judgeCoast(dead)[0]).toMatch(/a dead stop/);
  });
  // The 6d49d7ff3251 gate: "landed at 0.00 m/s, coasted 1.87 m" (a slow SwiftShader frame just before the landing).
  it('a landing frame longer than the 120 ms window is measured over that frame, not as 0 m/s', () => {
    const all = jump(6.54);
    const up = all.findIndex((s) => !s.g);
    const down = all.findIndex((s, i) => i > up && s.g);
    const c = coastFromSamples(all.filter((s, i) => i >= down || s.t < all[down].t - 150));
    expect(typeof c).toBe('object');
    if (typeof c === 'string') return;
    expect(c.landingSpeed).toBeCloseTo(6.54, 0);
    expect(judgeCoast(c)).toEqual([]);
  });

  // The 801ca10956ee gate: "landed at 29.71 m/s, coasted 1.79 m": a stall in the air caught up over several frames.
  it('a stall in the air caught up over several frames before the landing is not a 29 m/s landing', () => {
    const all = jump(6.54);
    const up = all.findIndex((s) => !s.g), down = all.findIndex((s, i) => i > up && s.g);
    const before = all[up], back = all.findIndex((s) => s.t >= all[down].t - 140);
    // The page wakes 140 ms before the landing still at the takeoff's place, and is where it should be on touchdown.
    const caught = all.slice(back, down).map((s, i) => ({ ...s, x: before.x + (s.x - before.x) * i / (down - back) }));
    const c = coastFromSamples([...all.slice(0, up + 1), ...caught, ...all.slice(down)]);
    expect(typeof c).toBe('object');
    if (typeof c === 'string') return;
    expect(c.landingSpeed).toBeCloseTo(6.54, 0);
    expect(c.longestFrameMs).toBeGreaterThan(400);
    expect(judgeCoast(c)).toEqual([]);
  });

  // The d914e721f803 gate (0.50 m of 2.20 m) and the 069fe61a8fb9 one (0.97 m): a stall mid-coast, two samples 400 ms
  // apart with a few millimetres between them, was taken for the end of the coast.
  it.each([60, 330, 550])('a stall %i ms after the landing is not the end of the coast', (at) => {
    const all = jump(6.54);
    const down = all.findIndex((s, i) => i > 0 && !all[i - 1].g && s.g);
    const k = all.findIndex((s) => s.t >= all[down].t + at);
    // The page sleeps 400 ms after sample k: the next one is a hair further on, the ones after catch up on the clock.
    const c = coastFromSamples([...all.slice(0, k + 1), { ...all[k], t: all[k].t + 400, x: all[k].x + 0.01 }, ...all.slice(k + 1).map((s) => ({ ...s, t: s.t + 416 }))]);
    if (typeof c === 'string') throw new Error(c);
    expect(c.coast).toBeGreaterThan(2.0);
    expect(c.longestFrameMs).toBeGreaterThanOrEqual(400);
    expect(judgeCoast(c)).toEqual([]);
  });

  // The 70ea59cc24d1 gate's own samples: a 529 ms frame, then the landing and 2.18 m in one step, then 0.83 m.
  it('a freeze across the landing is not judged: the jump is run again', () => {
    const steps: [number, number, boolean][] = [[106, 0.67, true], [102, 0.67, false], [102, 0.65, false], [104, 0.71, false], [104, 0.66, false], [529, 0.7, false],
      [20, 2.18, true], [5, 0.01, true], [91, 0.25, true], [104, 0.18, true], [102, 0.12, true], [103, 0.09, true], [103, 0.07, true], [106, 0.05, true],
      [104, 0.03, true], [105, 0.03, true], [105, 0.02, true], ...Array.from({ length: 6 }, (): [number, number, boolean] => [103, 0, true])];
    let t = 0, x = 0;
    expect(coastFromSamples(steps.map(([dt, d, g]) => ({ t: t += dt, x: x += d, z: 0, g })))).toMatch(/froze 529 ms across the landing: run it again$/);
  });

  it('a dead stop at touchdown fails as the regression', () => {
    const c = coastFromSamples(jump(6.54, { dead: true }));
    if (typeof c === 'string') throw new Error(c);
    expect(c.coast).toBeLessThan(0.15);
    expect(judgeCoast(c)[0]).toMatch(/a dead stop \(BUG.remote-running-jump-snapback\)/);
  });
  it('no jump, no landing, a frame jump of metres and a walk-speed landing are each named', () => {
    expect(coastFromSamples(jump(6).map((s) => ({ ...s, g: true })))).toMatch(/never left the ground/);
    expect(coastFromSamples(jump(6).slice(0, 110))).toMatch(/never landed/);
    const tp = jump(6); tp[50] = { ...tp[50], x: tp[50].x + 50 };
    expect(coastFromSamples(tp)).toMatch(/jumped more than 3 m/);
    const walk = coastFromSamples(jump(1.2));
    if (typeof walk === 'string') throw new Error(walk);
    expect(judgeCoast(walk)[0]).toMatch(/not a running jump/);
  });
  it('a run that never stops is named, not passed', () => {
    const s = jump(6.54);
    const going = s.map((p, i) => ({ ...p, x: p.x + (i > 130 ? (i - 130) * 0.1 : 0) }));
    expect(coastFromSamples(going)).toMatch(/never came to rest/);
  });
});

describe('create-character-click: chargen opens, Please Wait until it does (UX.chargen-click-during-texture-load)', () => {
  const p = (t: number, screen: string, waiting = false): ChargenPoll => ({ t, screen, waiting });
  it('Please Wait, then chargen: ok, and it says it waited', () => {
    const v = judgeChargenWait([p(250, 'character-select'), p(750, 'character-select', true), p(4000, 'character-select', true), p(4250, 'character-create')]);
    expect(v.ok).toBe(true);
    expect(v.detail).toMatch(/opened 4\.3 s after the click, behind Please Wait/);
  });
  it('chargen at once is ok', () => {
    expect(judgeChargenWait([p(250, 'character-create')]).ok).toBe(true);
  });
  it('the click lost (char select with no Please Wait after the grace) fails', () => {
    const v = judgeChargenWait([p(250, 'character-select'), p(750, 'character-select'), p(1000, 'character-select')]);
    expect(v.ok).toBe(false);
    expect(v.detail).toMatch(/0\.8 s after the click neither chargen nor Please Wait.*lost/);
  });
  it('Please Wait that never ends fails', () => {
    const v = judgeChargenWait([p(250, 'character-select', true), p(90_000, 'character-select', true)]);
    expect(v.ok).toBe(false);
    expect(v.detail).toMatch(/never opened in 90 s/);
  });
});

// ── A fake page for the step runs ──────────────────────────────────────────

const HEALTHY: ClientProbe = { screen: 'world', inventoryRequest: null, busy: 0, dead: false, health: 1, character: 'Tester' };

class FakeDriver implements PlaythroughDriver {
  t = 0;
  sig: Signals = emptySignals();
  lines: string[] = [];
  freshProfile = true;
  screen = 'world';
  constructor(public handlers: Record<string, (...a: any[]) => unknown> = {}) {}
  enterWorld() { return Promise.resolve({ ok: true, detail: 'in' }); }
  async call<T>(method: string, args: unknown[] = []): Promise<T> {
    const h = this.handlers[method];
    if (!h) throw new Error(`unexpected call ${method}`);
    return (await h(...args)) as T;
  }
  probe() { return Promise.resolve({ ...HEALTHY, screen: this.screen }); }
  uiState() { return Promise.resolve({}); }
  async chat() { /* none */ }
  peek(): Signals { return this.sig; }
  drain(): Signals { const s = this.sig; this.sig = emptySignals(); return s; }
  npcCreatures(g: number[]) { return Promise.resolve(g); }
  vendorStock() { return Promise.resolve(null); }
  placeOf() { return Promise.resolve({ me: 'outdoors' as const, objects: {} }); }
  magicFacts() { return Promise.resolve({ skills: [], mana: {} }); }
  clickIndicator() { return Promise.resolve({ found: false, lit: false }); }
  screenshot(name: string) { return Promise.resolve(`${name}.png`); }
  sleep(ms: number) { this.t += ms; this.handlers.onSleep?.(ms); return Promise.resolve(); }
  now() { return this.t; }
  async evaluate<T>(js: string): Promise<T> { return (await this.handlers.evaluate?.(js)) as T; }
  async click() { /* none */ }
  async drag() { /* none */ }
  async key() { /* none */ }
  consoleLines() { return this.lines; }
}

const ctxOf = (driver: FakeDriver, era = 'ac1999-retail'): StepContext => ({ driver, era: eraPlan(era), facts: null, state: { ...freshState(), character: 'Tester' }, log: () => undefined });

/** evaluate() answering HELD_JS with these items (everything else null). */
function heldHandlers(items: Array<{ guid: number; name: string; validLocations: number }>, equipped: typeof items = []) {
  const m = (i: (typeof items)[number]) => ({ ...i, wcid: 1313, container: 1, itemType: 2, structure: undefined, maxStructure: undefined });
  return { evaluate: (js: string) => (js.includes('sidePackGuids') ? { packs: [1], items: items.map(m), equipped: equipped.map(m), mainCapacity: 102, selectedPack: 0, open: false } : null) };
}

const posed = (q: [number, number, number, number], frame = 0): HeldPose => ({
  placement: frame, frame, holding: { p: [0.05, -0.02, 0.1], q: [0, 0, 0, 1] },
  parts: [{ name: 'part_0', p: [0, 0, 0], q }],
});
/** The 1999 shield at frame 0 (identity) and at Resting 0x65 (-90° about X, AC (w, x) = (√½, -√½) swapped to three.js). */
const SHIELD_POSE = posed([0, 0, 0, 1]);
const RESTING_POSE = posed([Math.SQRT1_2, 0, 0, Math.SQRT1_2], 101);

/** Run shield-relog with the attach lines the client logs and the poses acDebug.heldPose reports at the equip and after the relog (none: no hook). */
async function runShield(atEquip: string[], atLogin: string[], equipPose?: HeldPose, loginPose?: HeldPose) {
  const shield = { guid: 0x8000_0042, name: 'Metal Round Shield', validLocations: 0x00200000 };
  let pose: HeldPose | undefined;
  const base = heldHandlers([shield]);
  const d: FakeDriver = new FakeDriver({
    ...base,
    evaluate: (js: string) => (js.includes('heldPose') ? (equipPose ? pose ?? null : 'no-hook') : base.evaluate(js)),
    equip: () => { d.lines.push(...atEquip); pose = equipPose; return { ok: true, message: 'wielded' }; },
    logout: () => { d.screen = 'character-select'; pose = undefined; },
    enterWorld: () => { d.screen = 'world'; d.lines.push(...atLogin); pose = loginPose; return { ok: true, message: 'in the world' }; },
  });
  return shieldRelogStep().run(ctxOf(d));
}

describe('a regression step inside the run is judged like any other', () => {
  it('the shield step\'s outcome lands in the run\'s records', async () => {
    const shield = { guid: 7, name: 'Metal Round Shield', validLocations: 0x00200000 };
    const d: FakeDriver = new FakeDriver({
      ...heldHandlers([shield]),
      equip: () => { d.lines.push('[Wield] Attached Metal Round Shield (setup 0x1) to part_14 (location=3, placement=6 from ParentEvent, frame=0)'); return { ok: true, message: 'ok' }; },
      logout: () => { d.screen = 'character-select'; },
      enterWorld: () => { d.screen = 'world'; d.lines.push('[Wield] Attached Metal Round Shield (setup 0x1) to part_14 (location=3, placement=0 from CreateObject, frame=0)'); return { ok: true, message: 'in' }; },
    });
    const res = await runPlaythrough(selectSteps(plan('ac1999-retail'), ['shield-relog']).filter((s) => s.id === 'shield-relog'), ctxOf(d));
    expect(res.records.map((r) => [r.id, r.status])).toEqual([['shield-relog', 'ok']]);
  });
});

describe('walk-short: the live gate\'s smoke walk', () => {
  it('judgeWalk passes a walk of at least the minimum, fails a stand-still or a missing position', () => {
    expect(judgeWalk({ x: 0, y: 0 }, { x: 3, y: 4 })).toEqual([]);
    expect(judgeWalk({ x: 0, y: 0 }, { x: 0.5, y: 0 })).toEqual([`moved 0.50 m (want at least ${WALK_SHORT_MIN_MOVED} m)`]);
    expect(judgeWalk(null, { x: 1, y: 1 })).toEqual(['the agent API has no position']);
  });
  it('pointAlong: 0° is north (+y), 90° east (+x)', () => {
    const n = pointAlong({ x: 10, y: 10 }, 0, 8);
    expect(n.x).toBeCloseTo(10); expect(n.y).toBeCloseTo(18);
    const e = pointAlong({ x: 10, y: 10 }, 90, 8);
    expect(e.x).toBeCloseTo(18); expect(e.y).toBeCloseTo(10);
  });
  const walkDriver = (opts: { openBearing: number | null; moves: boolean }) => {
    let at = { x: 100, y: 100, heading: 0 };
    const asked: string[] = [];
    const d = new FakeDriver({
      close: () => undefined,
      where: () => ({ ...at }),
      // Open ground only along `openBearing`: the probe reaches the point there, stops 3 m short elsewhere.
      probe: (to: { x: number; y: number }) => {
        if (opts.openBearing === null) return { x: at.x, y: at.y };
        const p = pointAlong(at, opts.openBearing, WALK_SHORT_METRES);
        return Math.hypot(p.x - to.x, p.y - to.y) < 0.01 ? to : { x: at.x, y: at.y };
      },
      walkTo: (target: string) => { asked.push(target); if (opts.moves) at = { ...at, x: at.x + 5 }; return { ok: opts.moves, message: opts.moves ? 'arrived' : 'blocked' }; },
    });
    return { d, asked };
  };
  it('walks toward a compass point with open ground and passes when the position follows', async () => {
    const { d, asked } = walkDriver({ openBearing: 270, moves: true });
    const res = await runPlaythrough([walkShortStep()], ctxOf(d, 'eor'));
    expect(asked).toEqual([`${WALK_SHORT_METRES - 0.5}m W`]);
    expect(res.records.map((r) => [r.id, r.status])).toEqual([['walk-short', 'ok']]);
  });
  it('walkPlan: the most open bearing, half a metre short of what stopped the probe; boxed in (under 2.5 m) gives none', () => {
    expect(walkPlan([{ bearing: 270, reach: 2 }, { bearing: 180, reach: 3 }, { bearing: 0, reach: 2 }])).toEqual({ bearing: 180, metres: 2.5 });
    expect(walkPlan([{ bearing: 90, reach: 20 }])).toEqual({ bearing: 90, metres: WALK_SHORT_METRES });
    expect(walkPlan([{ bearing: 90, reach: 2.4 }, { bearing: 0, reach: 1 }])).toBeNull();
  });
  it('fast run 5 (a fresh AC1999 character in a small room: S 3 m, N 2 m, E 2 m, W 2 m): it walks S, the most open way', async () => {
    let at = { x: 100, y: 100 };
    const asked: unknown[] = [];
    const reach: Record<number, number> = { 0: 2, 90: 2, 180: 3, 270: 2, 45: 1, 135: 1, 225: 1, 315: 1 };
    const d = new FakeDriver({
      close: () => undefined,
      where: () => ({ ...at }),
      probe: (to: { x: number; y: number }) => {
        const b = WALK_BEARINGS.find((bb) => { const p = pointAlong(at, bb, WALK_SHORT_METRES); return Math.hypot(p.x - to.x, p.y - to.y) < 0.01; })!;
        return pointAlong(at, b, reach[b]);
      },
      walkTo: (target: unknown) => { asked.push(target); at = { ...at, y: at.y - 2.5 }; return { ok: true, message: 'arrived' }; },
    });
    const res = await runPlaythrough([walkShortStep()], ctxOf(d, 'ac1999-retail'));
    expect(asked).toEqual(['2.5m S']);
    expect(res.records[0].status).toBe('ok');
  });
  it('boxed in: out through the nearest door; with no door it fails saying so (never a pass on 0 m)', async () => {
    let at = { x: 100, y: 100 };
    const asked: unknown[] = [];
    const mk = (doors: Array<{ guid: number; name: string; kind: string; dist: number }>) => new FakeDriver({
      close: () => undefined,
      where: () => ({ ...at }),
      probe: () => ({ ...at }),
      observe: () => ({ nearby: doors }),
      walkTo: (target: unknown) => { asked.push(target); at = { ...at, x: at.x + 6 }; return { ok: true, message: 'arrived' }; },
    });
    const res = await runPlaythrough([walkShortStep()], ctxOf(mk([{ guid: 0x7001, name: 'Door', kind: 'door', dist: 4 }]), 'ac1999-retail'));
    expect(asked).toEqual([0x7001]);
    expect(res.records[0].status).toBe('ok');
    expect(res.records[0].detail).toContain('out through Door 4 m off');
    const none = await runPlaythrough([walkShortStep()], ctxOf(mk([]), 'ac1999-retail'));
    expect(none.records[0].status).toBe('fail');
    expect(none.records[0].detail).toMatch(/^boxed in: no bearing has 2.5 m open/);
  });
  it('a walk that goes nowhere fails, naming the distance', async () => {
    const { d } = walkDriver({ openBearing: 270, moves: false });
    const res = await runPlaythrough([walkShortStep()], ctxOf(d, 'eor'));
    expect(res.records[0].status).toBe('fail');
    expect(res.records[0].detail).toContain('moved 0.00 m');
  });
  it('openWaysFrom reads the walk\'s "Open ways from here" (20+ m too); nextWalkPlan never repeats a bearing', () => {
    const said = 'stopped 3.6 m short: no way on SW from here past 2 m (walls). Open ways from here: E 4 m, NE 20+ m, SE 1.5 m';
    expect(openWaysFrom(said)).toEqual([{ bearing: 90, reach: 4 }, { bearing: 45, reach: 20 }, { bearing: 135, reach: 1.5 }]);
    expect(openWaysFrom('arrived')).toEqual([]);
    expect(nextWalkPlan([225], [], said)).toEqual({ bearing: 45, metres: WALK_SHORT_METRES });
    expect(nextWalkPlan([225, 45], [], said)).toEqual({ bearing: 90, metres: 3.5 });
    // Nothing named open: the next most open bearing by the probe.
    expect(nextWalkPlan([225], [{ bearing: 225, reach: 4.2 }, { bearing: 180, reach: 4 }, { bearing: 0, reach: 0 }], 'stuck')).toEqual({ bearing: 180, metres: 3.5 });
    expect(nextWalkPlan([225], [{ bearing: 225, reach: 4.2 }, { bearing: 0, reach: 1 }], 'stuck')).toBeNull();
  });
  it('live gate AC1999 2026-12-07 (beside the Merchant): the SW walk goes nowhere naming E / NE / SE open, the next try walks E and passes', async () => {
    let at = { x: 100, y: 100 };
    const asked: unknown[] = [];
    const reach: Record<number, number> = { 0: 0, 90: 3.9, 180: 4.0, 270: 1.1, 45: 3.9, 135: 3.7, 225: 4.2, 315: 1.2 };
    const d = new FakeDriver({
      close: () => undefined,
      where: () => ({ ...at }),
      probe: (to: { x: number; y: number }) => {
        const b = WALK_BEARINGS.find((bb) => { const p = pointAlong(at, bb, WALK_SHORT_METRES); return Math.hypot(p.x - to.x, p.y - to.y) < 0.01; })!;
        return pointAlong(at, b, reach[b]);
      },
      walkTo: (target: unknown) => {
        asked.push(target);
        if (target === '3.7m SW') return { ok: false, message: 'stopped 3.6 m short: no way on SW from here past 2 m (walls). Open ways from here: E 4 m, NE 4 m, SE 4 m' };
        at = pointAlong(at, 90, 3.4);
        return { ok: true, message: 'arrived' };
      },
    });
    const res = await runPlaythrough([walkShortStep()], ctxOf(d, 'ac1999-retail'));
    expect(asked).toEqual(['3.7m SW', '3.5m E']);
    expect(res.records[0].status).toBe('ok');
    expect(res.records[0].detail).toContain('then "3.5m E"');
  });
  it('every try going nowhere fails after WALK_SHORT_TRIES walks, each named', async () => {
    const asked: unknown[] = [];
    const d = new FakeDriver({
      close: () => undefined,
      where: () => ({ x: 100, y: 100 }),
      probe: (to: { x: number; y: number }) => to,
      walkTo: (target: unknown) => { asked.push(target); return { ok: false, message: 'blocked' }; },
    });
    const res = await runPlaythrough([walkShortStep()], ctxOf(d, 'eor'));
    expect(asked).toHaveLength(WALK_SHORT_TRIES);
    expect(new Set(asked).size).toBe(WALK_SHORT_TRIES);
    expect(res.records[0].status).toBe('fail');
    expect(res.records[0].detail).toContain('moved 0.00 m');
  });
  it('the 1999 tray refuses an unusable item exactly as ShortcutSlot::AcceptDragObject @ 0x00500240 does (fast run 5\'s Calling Stone, ItemUseable No); other eras take any', () => {
    const callingStone = { usable: 1, itemType: 0x800, validLocations: 0 };
    expect(shortcutTrayRefusal('ac1999-retail', callingStone)).toBe('Only usable items can go here');
    expect(shortcutTrayRefusal('eor', callingStone)).toBeNull();
    expect(shortcutTrayRefusal('ac1999-retail', { usable: 0x20000000 | 0x8, itemType: 0x80, validLocations: 0 })).toBeNull(); // usable
    expect(shortcutTrayRefusal('ac1999-retail', { usable: 1, itemType: 0x2, validLocations: 0x1 })).toBeNull(); // wearable
    expect(shortcutTrayRefusal('ac1999-retail', { usable: 1, itemType: 0x8000, validLocations: 0 })).toBeNull(); // a caster
  });
  it('is part of every era\'s plan, after option-defaults and before the pack steps', () => {
    for (const e of ERAS) {
      const ids = plan(e).map((s) => s.id);
      expect(ids.indexOf('walk-short')).toBeGreaterThan(ids.indexOf('option-defaults'));
      expect(ids.indexOf('walk-short')).toBeLessThan(ids.indexOf('pack-scroll-sort'));
    }
  });
});

describe('keys to the 3D view (the live gate\'s first fast run: ClassicACE\'s welcome Book ate the jump\'s keys)', () => {
  const clear: KeysState = { open: [], under: 'canvas#game', underIsWorld: true, focus: 'body', typing: false };
  it('judgeKeysState names what would take the keys', () => {
    expect(judgeKeysState(clear)).toEqual([]);
    expect(judgeKeysState({ ...clear, open: ['Book'] })).toEqual(['still open after closing every window: Book']);
    expect(judgeKeysState({ ...clear, under: 'div#book-panel', underIsWorld: false })).toEqual(["the 3D view's click point is covered by div#book-panel"]);
    expect(judgeKeysState({ ...clear, typing: true, focus: 'textarea#book-editor' })).toEqual(['a text field keeps the focus (textarea#book-editor)']);
    expect(judgeKeysState(null)).toEqual(['the page answered nothing']);
  });
  it('readyForKeys closes every window, then a window still listed by name, then clicks the 3D view', async () => {
    let open = ['Book'];
    const closed: string[] = [];
    let clicks = 0;
    const d = new FakeDriver({
      close: (w: string) => { closed.push(w); if (w !== 'all') open = open.filter((x) => x !== w); },
      evaluate: (js: string) => (js.includes('innerWidth') ? { w: 1000, h: 800 } : { ...clear, open: [...open] }),
    });
    d.click = async () => { clicks++; };
    expect(await readyForKeys(ctxOf(d, 'classicace-customdm'))).toEqual([]);
    expect(closed).toEqual(['all', 'Book']);
    expect(clicks).toBe(1);
  });
  it('a window that will not close fails the step with the reason, before any key is pressed', async () => {
    const d = new FakeDriver({
      close: () => undefined,
      where: () => ({ x: 0, y: 0, z: 0, heading: 0 }),
      probe: (to: { x: number; y: number }) => to, // open ground everywhere
      turn: () => undefined,
      evaluate: (js: string) => (js.includes('innerWidth') ? { w: 1000, h: 800 } : { ...clear, open: ['Book'] }),
    });
    let keys = 0;
    d.key = async () => { keys++; };
    const res = await runPlaythrough([runningJumpCoastStep()], ctxOf(d, 'classicace-customdm'));
    expect(res.records[0].status).toBe('fail');
    expect(res.records[0].detail).toBe('the keys would not reach the 3D view: still open after closing every window: Book');
    expect(keys).toBe(0);
  });
});

// Fast run 2 (2026-11-07): spawned filler and admin components filled ClassicACE's pack, and the vendor steps failed
// on "not enough pack space". Every step now leaves the character as it found it.
describe('a step leaves the character as it found it', () => {
  type HI = { guid: number; name: string; wcid: number; container: number; itemType: number; validLocations: number };
  const MAIN = 0x50000001;
  const hi = (guid: number, wcid: number, container = MAIN): HI => ({ guid, name: wcid === 511 ? 'Crude Lockpick' : wcid === 166 ? 'Sack' : `Item ${guid}`, wcid, container, itemType: 0x80, validLocations: 0 });
  const heldDriver = (state: { packs: number[]; items: HI[]; equipped: HI[]; mainCapacity: number }, extra: Record<string, (...a: any[]) => unknown> = {}) => {
    const dropped: number[] = [];
    const moved: Array<[number, number]> = [];
    const d = new FakeDriver({
      evaluate: (js: string) => (js.includes('sidePackGuids') ? { ...state, selectedPack: 0, open: false } : null),
      drop: (g: number) => { dropped.push(g); state.items = state.items.filter((i) => i.guid !== g && i.container !== g); state.packs = state.packs.filter((p) => p !== g); return { ok: true, message: 'dropped' }; },
      moveItem: (g: number, slot: number) => { moved.push([g, slot]); state.items = state.items.map((i) => (i.guid === g ? { ...i, container: state.packs[slot] } : i)); return { ok: true, message: 'moved' }; },
      unequip: (g: number) => { const e = state.equipped.find((x) => x.guid === g); state.equipped = state.equipped.filter((x) => x.guid !== g); if (e) state.items.push({ ...e, container: MAIN }); return { ok: true, message: 'off' }; },
      ...extra,
    });
    (d as unknown as { chat: (t: string) => Promise<void> }).chat = async (t: string) => { extra.onChat?.(t); };
    return { d, dropped, moved };
  };

  it('mainPackFree counts only the main pack (side packs and their contents are not in it)', () => {
    expect(mainPackFree({ packs: [MAIN, 9], mainCapacity: 102, items: [hi(1, 1), hi(2, 1), hi(9, 166), hi(3, 1, 9)] as never })).toBe(100);
  });

  it('pack-space drops leftover filler until enough main-pack slots are free; the character\'s own things stay', async () => {
    const own = Array.from({ length: 80 }, (_, i) => hi(100 + i, 999));
    const filler = Array.from({ length: 20 }, (_, i) => hi(500 + i, 511));
    const state = { packs: [MAIN], items: [...own, ...filler], equipped: [], mainCapacity: 102 };
    const { d, dropped } = heldDriver(state);
    const r = await packSpaceStep().run(ctxOf(d, 'classicace-customdm'));
    expect(r.status).toBe('ok');
    expect(dropped).toHaveLength(PACK_SPACE_WANTED - 2);
    expect(dropped.every((g) => g >= 500)).toBe(true);
    expect(mainPackFree(state as never)).toBe(PACK_SPACE_WANTED);
    // Full of its own things: a FAIL that says so (the vendor steps would fail for it anyway).
    const full = { packs: [MAIN], items: Array.from({ length: 100 }, (_, i) => hi(100 + i, 999)), equipped: [], mainCapacity: 102 };
    const r2 = await packSpaceStep().run(ctxOf(heldDriver(full).d, 'eor'));
    expect(r2.status).toBe('fail');
    expect(r2.detail).toContain('none of the play-through\'s own leftovers to drop');
    expect(r2.detail).toContain('the rest of the pack is the character\'s own things');
  });

  // lgate99 (2026-11-10): "8 of 102 main-pack slots free, 15 wanted": earlier runs' Arrows, Water and loot filled it.
  const named = (guid: number, wcid: number, name: string, itemType: number, container = MAIN): HI => ({ guid, name, wcid, container, itemType, validLocations: 0 });
  const memLedger = (entries: AcquiredEntry[]) => {
    const box = { entries };
    return { box, ledger: { load: () => box.entries.map((e) => ({ ...e })), save: (e: AcquiredEntry[]) => { box.entries = e.map((x) => ({ ...x })); } } };
  };

  it('pack-space drops earlier runs\' purchases and loot (the ledger), then spare food / ammo; starting gear, money, packs and worn things stay', async () => {
    const SACK = 0x50000002;
    const starter = [
      named(10, 300, 'Bread', 0x20), named(11, 301, 'Water', 0x20), named(12, 302, 'Arrow', 0x100), named(13, 303, 'Practice Shortsword', 0x1),
      named(14, 628, 'Crude Healing Kit', 0x80), named(15, 273, 'Pyreal', 0x40), named(SACK, 166, 'Sack', 0x200), named(16, 304, 'Lead Scarab', 0x1000),
      named(17, 304, 'Lead Scarab', 0x1000), // a second starter component stack: not food or ammo, so never "surplus"
    ];
    const inSack = Array.from({ length: 5 }, (_, i) => named(40 + i, 302, 'Arrow', 0x100, SACK));
    const own = Array.from({ length: 75 }, (_, i) => named(1000 + i, 999, `Thing ${i}`, 0x80));
    // Before the ledger: each run's bought Arrow / Water a new object (oldest one of each stays).
    const spareArrows = Array.from({ length: 4 }, (_, i) => named(200 + i, 302, 'Arrow', 0x100));
    const spareWater = [named(210, 301, 'Water', 0x20), named(211, 301, 'Water', 0x20)];
    // The ledger's: a looted sword, a bought dagger, a bought healing kit (a supply, dropped last), a stale entry (wcid changed).
    const looted = named(300, 400, 'Rusty Sword', 0x1);
    const bought = named(301, 401, 'Dagger', 0x1);
    const supply = named(302, 628, 'Crude Healing Kit', 0x80);
    const reused = named(303, 999, 'Thing reused', 0x80);
    const worn = named(304, 402, 'Leather Cap', 0x2);
    const state = { packs: [MAIN, SACK], items: [...starter, ...inSack, ...own, ...spareArrows, ...spareWater, looted, bought, supply, reused], equipped: [worn], mainCapacity: 102 };
    expect(mainPackFree(state as never)).toBe(9);
    const { box, ledger } = memLedger([
      { guid: 300, wcid: 400, name: 'Rusty Sword' }, { guid: 301, wcid: 401, name: 'Dagger' }, { guid: 302, wcid: 628, name: 'Crude Healing Kit' },
      { guid: 303, wcid: 123, name: 'Was something else' }, { guid: 304, wcid: 402, name: 'Leather Cap' }, { guid: 41, wcid: 302, name: 'Arrow' },
    ]);
    const { d, dropped } = heldDriver(state);
    const ctx = { ...ctxOf(d), acquired: ledger };
    const r = await packSpaceStep().run(ctx);
    expect(r.status).toBe('ok');
    // 9 free, 6 more wanted: the two ledger non-supplies first, then spare Water and Arrows (the oldest of each stays).
    expect(dropped).toEqual([300, 301, 210, 211, 200, 201]);
    expect(mainPackFree(state as never)).toBe(PACK_SPACE_WANTED);
    for (const g of [10, 11, 12, 13, 14, 15, 16, 17, SACK, 302, 303, 304, 40, 41]) expect(dropped).not.toContain(g);
    expect(r.detail).toBe('dropped 2 bought or looted by earlier runs (Rusty Sword, Dagger); 4 spare food / ammunition (more than one object of a kind) (Water ×2, Arrow ×2); 15 of 102 main-pack slots free');
    // The dropped ledger entries are forgotten; the rest stay for the run's end to prune.
    expect(box.entries.map((e) => e.guid)).toEqual([302, 303, 304, 41]);
  });

  it('pack-space orders its picks: filler, earlier runs\' non-supplies, spare food / ammo, then earlier runs\' supplies', () => {
    const h = {
      packs: [MAIN],
      items: [named(1, 302, 'Arrow', 0x100), named(2, 302, 'Arrow', 0x100), named(3, 301, 'Water', 0x20), named(4, 301, 'Water', 0x20),
        named(5, 628, 'Crude Healing Kit', 0x80), named(6, 400, 'Rusty Sword', 0x1), named(7, 511, 'Crude Lockpick', 0x4000), named(8, 301, 'Water', 0x20)],
    };
    const ledger = [{ guid: 5, wcid: 628, name: 'Crude Healing Kit' }, { guid: 6, wcid: 400, name: 'Rusty Sword' }, { guid: 8, wcid: 301, name: 'Water' }];
    expect(packSpaceDrops(h as never, ledger, 99).map((p) => [p.guid, p.why])).toEqual([
      [7, 'filler'], [6, 'earlier-run'], [2, 'surplus'], [4, 'surplus'], [5, 'earlier-run-supply'], [8, 'earlier-run-supply'],
    ]);
    expect(packSpaceDrops(h as never, ledger, 2).map((p) => p.guid)).toEqual([7, 6]);
    expect(packSpaceDrops(h as never, ledger, 0)).toEqual([]);
    // No ledger: only filler and spare food / ammo; a lone kind, a weapon, a kit stay.
    expect(packSpaceDrops(h as never, [], 99).map((p) => p.guid)).toEqual([7, 2, 4, 8]);
  });

  // lgateeor (2026-12-05): "none of the play-through's own leftovers to drop; 14 of 102 main-pack slots free, 15
  // wanted": 19 Pyreal stacks, one per run's vendor-sell (ACE pays a sale with new coin stacks, CreatePayoutCoinStacks).
  type HS = HI & { stack?: number; maxStack?: number };
  const stackOf = (guid: number, wcid: number, name: string, itemType: number, stack: number, maxStack: number, container = MAIN): HS =>
    ({ ...named(guid, wcid, name, itemType, container), stack, maxStack });
  const lgateeorCoins = (): HS[] => [
    stackOf(0x900, 273, 'Pyreal', 0x40, 9998, 25000), stackOf(0x901, 273, 'Pyreal', 0x40, 1155, 25000),
    ...Array.from({ length: 17 }, (_, i) => stackOf(0x910 + i, 273, 'Pyreal', 0x40, 3, 25000)),
  ];

  it('packStackMerges: every coin stack merges onto the biggest, smallest first; nothing else, nothing dropped', () => {
    const SACK = 0x50000002;
    const h = { packs: [MAIN, SACK], items: [...lgateeorCoins(), stackOf(0x950, 273, 'Pyreal', 0x40, 5, 25000, SACK), named(0x960, 999, 'Thing', 0x80)] };
    const m = packStackMerges(h as never, 1);
    // Money is merged in full whatever `need` is: 18 merges, all onto the 9998 stack (it has room for every coin).
    expect(m).toHaveLength(18);
    expect(m.every((x) => x.money && x.onto === 0x900 && x.name === 'Pyreal')).toBe(true);
    expect(new Set(m.map((x) => x.from)).size).toBe(18);
    expect(m.map((x) => x.from)).not.toContain(0x950); // a side pack's stack stays where it is
    expect(m.reduce((a, x) => a + x.amount, 0)).toBe(1155 + 17 * 3); // every coin lands; none lost
    expect(m.at(-1)).toMatchObject({ from: 0x901, amount: 1155 }); // the smallest go first, the 1155 last
  });

  it('packStackMerges: a stack too big for any other stays; other stackables merge only while slots are wanted; money first', () => {
    const h = { packs: [MAIN], items: [
      stackOf(1, 302, 'Arrow', 0x100, 200, 250), stackOf(2, 302, 'Arrow', 0x100, 40, 250), stackOf(3, 302, 'Arrow', 0x100, 30, 250),
      stackOf(4, 273, 'Pyreal', 0x40, 24000, 25000), stackOf(5, 273, 'Pyreal', 0x40, 2000, 25000), // no room: 26500 > 25000
      stackOf(6, 273, 'Pyreal', 0x40, 500, 25000),
      stackOf(7, 304, 'Lead Scarab', 0x1000, 1, 1), stackOf(8, 304, 'Lead Scarab', 0x1000, 1, 1), // not stackable
    ] };
    // 500 onto 24000; 2000 fits nowhere; 30 Arrows onto 200; then 40 onto 230 would be 270 > 250.
    expect(packStackMerges(h as never, 99).map((x) => [x.from, x.onto])).toEqual([[6, 4], [3, 1]]);
    // No slots wanted: the money still merges, the arrows don't.
    expect(packStackMerges(h as never, 0).map((x) => [x.from, x.onto])).toEqual([[6, 4]]);
    // A partial merge frees no slot, so it isn't planned.
    expect(packStackMerges({ packs: [MAIN], items: [stackOf(1, 302, 'Arrow', 0x100, 200, 250), stackOf(2, 302, 'Arrow', 0x100, 51, 250)] } as never, 5)).toEqual([]);
  });

  it('pack-space merges the coin stacks through the client\'s merge (mergeStack) before giving up, and says how many slots that freed', async () => {
    const own = Array.from({ length: 69 }, (_, i) => named(100 + i, 999, `Thing ${i}`, 0x80));
    const state = { packs: [MAIN], items: [...own, ...lgateeorCoins()] as HS[], equipped: [] as HI[], mainCapacity: 102 };
    expect(mainPackFree(state as never)).toBe(14);
    const merges: Array<[number, number]> = [];
    const { d, dropped } = heldDriver(state, {
      mergeStack: (from: number, onto: number) => {
        merges.push([from, onto]);
        const f = state.items.find((i) => i.guid === from)!, o = state.items.find((i) => i.guid === onto)!;
        o.stack = (o.stack ?? 1) + (f.stack ?? 1);
        state.items = state.items.filter((i) => i.guid !== from);
        return { ok: true, message: `merged ${f.stack} Pyreal` };
      },
    });
    const r = await packSpaceStep().run(ctxOf(d, 'eor'));
    expect(r.status).toBe('ok');
    expect(merges).toHaveLength(18);
    expect(dropped).toEqual([]);
    const coins = state.items.filter((i) => i.wcid === 273);
    expect(coins).toHaveLength(1);
    expect(coins[0]!.stack).toBe(9998 + 1155 + 17 * 3);
    expect(mainPackFree(state as never)).toBe(32);
    expect(r.detail).toBe('merged 18 duplicate stack(s) in the main pack (Pyreal ×18): 18 slot(s) freed; 32 of 102 main-pack slots free');
  });

  it('pack-space: merges the server refuses free nothing, are named, and the step still fails honestly', async () => {
    const own = Array.from({ length: 69 }, (_, i) => named(100 + i, 999, `Thing ${i}`, 0x80));
    const state = { packs: [MAIN], items: [...own, ...lgateeorCoins()] as HS[], equipped: [] as HI[], mainCapacity: 102 };
    const { d, dropped } = heldDriver(state, { mergeStack: () => ({ ok: false, message: 'not merged: Pyreal: no answer from the server in 4 s' }) });
    const r = await packSpaceStep().run(ctxOf(d, 'eor'));
    expect(r.status).toBe('fail');
    expect(dropped).toEqual([]);
    expect(r.detail).toMatch(/^merged 18 duplicate stack\(s\) in the main pack \(Pyreal ×18\): 0 slot\(s\) freed; not merged: Pyreal #920 onto #900: not merged: Pyreal: no answer/);
    expect(r.detail).toContain('14 of 102 main-pack slots free, 15 wanted');
  });

  it('the run\'s end records what the run acquired after pack-space (not money or packs) and forgets what is gone', async () => {
    const state = { packs: [MAIN], items: [named(10, 300, 'Bread', 0x20), named(11, 999, 'Thing', 0x80)], equipped: [] as HI[], mainCapacity: 102 };
    const { box, ledger } = memLedger([{ guid: 500, wcid: 1, name: 'Sold since' }, { guid: 11, wcid: 999, name: 'Thing' }]);
    const { d } = heldDriver(state);
    const ctx = { ...ctxOf(d), acquired: ledger };
    expect(await recordAcquired(ctx)).toEqual([]); // pack-space never ran: nothing recorded
    expect((await packSpaceStep().run(ctx)).status).toBe('ok');
    state.items.push(named(20, 302, 'Arrow', 0x100), named(21, 273, 'Pyreal', 0x40), named(22, 166, 'Sack', 0x200), named(23, 400, 'Rusty Sword', 0x1));
    state.equipped.push(named(24, 402, 'Leather Cap', 0x2));
    const got = await recordAcquired(ctx);
    expect(got.map((g) => g.guid)).toEqual([20, 23, 24]);
    expect(box.entries.map((e) => e.guid)).toEqual([11, 20, 23, 24]);
  });

  it('the ledger file round-trips, keyed by era, bridge and account; a missing or broken file reads as empty', () => {
    const dir = mkdtempSync(join(tmpdir(), 'acjs-ledger-'));
    try {
      const prev = process.env.ACJS_PLAYTHROUGH_LEDGER_DIR;
      process.env.ACJS_PLAYTHROUGH_LEDGER_DIR = dir;
      const p = acquiredLedgerPath('ac1999-retail', 'ws://localhost:9093', 'lgate99');
      if (prev === undefined) delete process.env.ACJS_PLAYTHROUGH_LEDGER_DIR; else process.env.ACJS_PLAYTHROUGH_LEDGER_DIR = prev;
      expect(p).toBe(join(dir, 'ac1999-retail--localhost_9093--lgate99.json'));
      const l = fileLedger(p);
      expect(l.load()).toEqual([]);
      l.save([{ guid: 1, wcid: 2, name: 'Arrow' }]);
      expect(fileLedger(p).load()).toEqual([{ guid: 1, wcid: 2, name: 'Arrow' }]);
      writeFileSync(p, '{not json');
      expect(l.load()).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('leavesNoTrace drops what the step spawned (a worn shield taken off first; a spawned sack with its filler, the character\'s own item moved out first)', async () => {
    const state = { packs: [MAIN], items: [hi(1, 999)], equipped: [] as HI[], mainCapacity: 102 };
    const { d, dropped, moved } = heldDriver(state, {
      onChat: (t: string) => {
        if (t === '@ci 166') { state.packs.push(0x80000010); state.items.push(hi(0x80000010, 166)); }
        if (t === '@ci 511') state.items.push(hi(0x80000020 + state.items.length, 511, 0x80000010));
        if (t === '@ci 1313') state.equipped.push({ ...hi(0x80000030, 1313), name: 'Metal Round Shield' });
      },
    });
    const inner: Step = {
      id: 'x', title: 'x',
      async run(ctx) {
        await spawnHeld(ctx, 166, 1);
        await spawnHeld(ctx, 511, 1);
        state.items = state.items.map((i) => (i.guid === 1 ? { ...i, container: 0x80000010 } : i)); // the step moved an own item in
        state.equipped.push({ ...hi(0x80000030, 1313), name: 'Metal Round Shield' });
        state.items.push(hi(0x80000030, 1313)); // seen held once, then worn
        await spawnHeld(ctx, 1313, 1);
        state.items = state.items.filter((i) => i.guid !== 0x80000030);
        return { status: 'ok', detail: 'did it' };
      },
    };
    const r = await leavesNoTrace(inner).run(ctxOf(d, 'eor'));
    expect(r.status).toBe('ok');
    expect(moved).toEqual([[1, 0]]);
    expect(dropped).toContain(0x80000010);
    expect(state.items.map((i) => i.guid)).toEqual([1]);
    expect(r.detail).toMatch(/^did it; dropped the \d+ item\(s\) it spawned$/);
    // --keep-spawned leaves them.
    const s2 = { packs: [MAIN], items: [] as HI[], equipped: [] as HI[], mainCapacity: 102 };
    const k = heldDriver(s2, { onChat: () => { s2.items.push(hi(0x80000040, 511)); } });
    const spawnOne: Step = { id: 'y', title: 'y', async run(ctx) { await spawnHeld(ctx, 511, 1); return { status: 'ok', detail: 'kept' }; } };
    expect((await leavesNoTrace(spawnOne, { keepSpawned: true }).run(ctxOf(k.d, 'eor'))).detail).toBe('kept');
    expect(k.dropped).toEqual([]);
  });

  it('the spawning regression steps are wrapped; the plan runs them after the vendor and loot steps', () => {
    const ids = plan('eor', true).map((s) => s.id);
    for (const id of ['pack-scroll-sort', 'pack-bars', 'shield-relog']) {
      expect(ids.indexOf(id)).toBeGreaterThan(ids.indexOf('loot-rest'));
      expect(ids.indexOf(id)).toBeGreaterThan(ids.indexOf('vendor-supplies'));
    }
  });
});

// ── death-respawn (BUG.respawn-keeps-combat-stance) ─────────────────────────

const HIDDEN = { shown: false, onTop: false };
const UP = { shown: true, onTop: true };
const PEACE: StanceSeen = { mode: 'peace', style: MotionStance.NonCombat, deadPose: false, spellBar: HIDDEN, combatBar: HIDDEN };
const MAGIC: StanceSeen = { mode: 'magic', style: MotionStance.Magic, deadPose: false, spellBar: UP, combatBar: HIDDEN };
/** The bug: the HUD in peace with no spell bar, the body still in the magic stance. */
const BUG: StanceSeen = { ...PEACE, style: MotionStance.Magic };

describe('death-respawn: the verdict', () => {
  const good: DeathRespawnSeen = { before: MAGIC, died: true, alive: true, respawned: PEACE, again: MAGIC };
  it('a death that ends in peace, with magic mode working before and after, passes', () => {
    expect(judgeDeathRespawn(good)).toEqual([]);
  });
  it('BUG.respawn-keeps-combat-stance: mode peace with the body in the magic style fails, naming both styles', () => {
    expect(judgeDeathRespawn({ ...good, respawned: BUG })).toEqual([
      'after the respawn (BUG.respawn-keeps-combat-stance): the body stands in style Magic (0x80000049), not NonCombat (0x8000003d)',
    ]);
  });
  it('the opposite: a HUD left in magic, a bar left up, a body still lying down each fail', () => {
    expect(judgeStance('peace', { ...PEACE, mode: 'magic', spellBar: UP })).toEqual(['the combat mode is magic, not peace', 'the spell bar is still on screen']);
    expect(judgeStance('peace', { ...PEACE, combatBar: UP })).toEqual(['the melee / missile combat bar is on screen']);
    expect(judgeStance('peace', { ...PEACE, deadPose: true })).toEqual(['the body lies in the dead pose']);
    expect(judgeStance('peace', null)).toHaveLength(1);
  });
  it('magic mode again needs the body and a spell bar the player can see', () => {
    expect(judgeDeathRespawn({ ...good, again: { ...MAGIC, style: MotionStance.NonCombat } }).join()).toMatch(/^in magic mode after the respawn: the body stands in style NonCombat/);
    expect(judgeStance('magic', { ...MAGIC, spellBar: HIDDEN })).toEqual(['no spell bar on screen']);
    expect(judgeStance('magic', { ...MAGIC, spellBar: { shown: true, onTop: false } })).toEqual(['the spell bar is covered']);
  });
  it('no death, no revival, and never having been in magic mode are failures of their own', () => {
    expect(judgeDeathRespawn({ ...good, died: false, alive: false, respawned: null })).toEqual(['answered Yes, and the character never died']);
    expect(judgeDeathRespawn({ ...good, alive: false, respawned: null })).toEqual(['died, and never stood alive in the world again']);
    expect(judgeDeathRespawn({ ...good, before: PEACE })[0]).toMatch(/^in magic mode before the death: the combat mode is peace/);
  });
});

describe('death-respawn: reading the page (STANCE_JS)', () => {
  const read = (styleId: string, motion: string, spell: { display: string; covered?: boolean }): StanceSeen | null => {
    const el = { isConnected: true, display: spell.display, getBoundingClientRect: () => ({ x: 0, y: 0, width: 610, height: 90 }), contains: (n: unknown) => n === el };
    const combat = { ...el, display: 'none' };
    const window = { __acAgent: { self: () => ({ combatMode: 'magic' }) }, acDebug: { playerAnimState: () => ({ styleId, motion }) }, __ac: { gameUI: { spellBarPanelEl: el, combatBar: combat } } };
    return new Function('window', 'document', 'getComputedStyle', `return ${STANCE_JS}`)(
      window, { elementFromPoint: () => (spell.covered ? {} : el) }, (e: { display: string }) => ({ display: e.display, visibility: 'visible' })) as StanceSeen | null;
  };
  it('the body\'s style, the dead substate and what is drawn of each bar', () => {
    expect(read('0x80000049', '0x490003', { display: 'block' })).toEqual(MAGIC);
    expect(read('0x-7fffffb7', '0x3d0011', { display: 'none' })).toEqual({ ...MAGIC, deadPose: true, spellBar: HIDDEN });
    expect(read('0x80000049', '0x490003', { display: 'block', covered: true })?.spellBar).toEqual({ shown: true, onTop: false });
  });
});

describe('death-respawn: the step', () => {
  /** A server that kills `killMs` after the Yes and revives 6 s later, through portal space; `body` is the style the respawn leaves. */
  function dying(era: string, opts: { killMs?: number; afterRespawn?: StanceSeen; dropsWand?: boolean; stayDead?: boolean; stalled?: boolean } = {}) {
    let mode: StanceSeen = PEACE;
    let killedAt = Infinity;
    let revived = false;
    let open = false;
    let wand: { guid: number; where: string } | null = null;
    let guid = 1;
    const chats: string[] = [];
    const pressed: string[] = [];
    const d = new FakeDriver({
      close: () => undefined,
      inventory: () => (wand ? [{ ...wand, name: 'Wand', itemType: 0x8000 }] : []),
      equip: () => { wand!.where = 'equipped'; return { ok: true, message: 'equipped' }; },
      combatMode: (m: string) => { mode = m === 'magic' && wand?.where === 'equipped' ? MAGIC : PEACE; return { ok: true, message: m }; },
      observe: () => ({ dialogs: open ? [{ text: 'Do you really want to kill your character?', buttons: ['Yes', 'No'] }] : [] }),
      dialog: (b: string) => { pressed.push(b); open = false; killedAt = d.t + (opts.killMs ?? 0); return { ok: true, message: 'pressed' }; },
      evaluate: (js: string) => (js === STANCE_JS ? mode : null),
    });
    d.chat = async (t?: string) => { chats.push(t!); if (/^@(ci|spawnwcidinv) 2472$/.test(t!)) wand = { guid: guid++, where: 'pack' }; else open = true; };
    d.probe = () => {
      const since = d.t - killedAt;
      const dead = !opts.stalled && since >= 0 && (opts.stayDead || since < 6000);
      if (since >= 0 && !revived) { revived = true; mode = opts.afterRespawn ?? PEACE; if (opts.dropsWand) wand = null; d.sig.chat.push('Ack! You killed yourself!'); d.sig.refusals.push({ source: 'server', code: 'we:0x004a', text: 'Ack! You killed yourself!', context: 'weenie_error', sink: 'chat' }); }
      return Promise.resolve({ ...HEALTHY, dead, health: dead ? 0 : 0.75, deaths: since >= 0 ? 16 : 15, screen: since >= (opts.stalled ? 0 : 3000) && since < 8000 ? 'portal-space' : 'world' });
    };
    return { d, chats, pressed, ctx: { ...ctxOf(d, era), admin: true } };
  }
  const run = (x: ReturnType<typeof dying>) => runPlaythrough([deathRespawnStep()], x.ctx);

  it('every era: spawns a wand, dies by its own command answered Yes, and passes; the suicide line is no refusal', async () => {
    for (const [era, cmds] of [['eor', ['@ci 2472', '@die']], ['classicace-customdm', ['@ci 2472', '@die']], ['ac1999-retail', ['@spawnwcidinv 2472', '@lifestone']]] as const) {
      const x = dying(era, { killMs: era === 'ac1999-retail' ? 0 : 15_000 });
      const res = await run(x);
      expect(res.records[0], era).toMatchObject({ status: 'ok', problems: [] });
      expect(res.aborted).toBeNull();
      expect(x.chats).toEqual(cmds);
      expect(x.pressed).toEqual(['Yes']);
      expect(res.records[0].screenshots).toEqual(['death-respawned.png', 'death-magic-again.png']);
      expect(x.d.t, `${era} stays cheap`).toBeLessThan(45_000);
    }
  });
  it('a page stall hides the dead state (death and revive in one frame): the server\'s death count still tells it', async () => {
    const r = (await run(dying('ac1999-retail', { stalled: true }))).records[0];
    expect(r).toMatchObject({ status: 'ok', problems: [] });
  });
  it('a wand the death dropped is spawned again', async () => {
    const x = dying('ac1999-retail', { dropsWand: true });
    expect((await run(x)).records[0].status).toBe('ok');
    expect(x.chats).toEqual(['@spawnwcidinv 2472', '@lifestone', '@spawnwcidinv 2472']);
  });
  it('the bug fails the step at the respawn', async () => {
    const r = (await run(dying('eor', { afterRespawn: BUG }))).records[0];
    expect(r.status).toBe('fail');
    expect(r.detail).toMatch(/the body stands in style Magic/);
    expect(r.screenshots).toEqual(['death-respawned.png']);
  });
  it('a character that never dies fails within the wait; one that stays dead fails and aborts the run', async () => {
    const never = dying('eor', { killMs: 1e9 });
    expect((await run(never)).records[0].detail).toBe('answered Yes, and the character never died');
    expect(never.d.t).toBeLessThan(DEATH_WAIT_MS + 20_000);
    const res = await run(dying('eor', { stayDead: true }));
    expect(res.records[0].detail).toBe('died, and never stood alive in the world again');
    expect(res.aborted).toMatch(/the player died during "death-respawn"/);
  });
  it('without --admin it skips; only the suicide code is excused', async () => {
    const x = dying('eor');
    expect((await deathRespawnStep().run({ ...x.ctx, admin: false })).status).toBe('skipped');
    const r = { source: 'server', code: 'we:0x004a', text: null, context: 'weenie_error' };
    expect(suicideRefusal(r)).toBe(true);
    expect(suicideRefusal({ ...r, code: 'we:0x001d' })).toBe(false);
    expect(suicideRefusal({ ...r, source: 'client' })).toBe(false);
  });
  it('a whole play-through never dies; --only death-respawn plays it with just the world entry, home and pack space', () => {
    expect(OWN_RUN_STEP_IDS).toEqual(['death-respawn']);
    for (const e of ERAS) {
      expect(plan(e, true).map((s) => s.id)).toContain('death-respawn');
      expect(selectSteps(plan(e, true), null).map((s) => s.id)).not.toContain('death-respawn');
      const own = selectSteps(plan(e, true), ['death-respawn']).map((s) => s.id);
      expect(own).toEqual(e === 'ac1999-retail' ? ['enter-world', 'pack-space', 'death-respawn'] : ['enter-world', 'pack-space', 'admin-home', 'death-respawn']);
    }
  });
});

describe('side-pack-drop (BUG.dropped-pack-stays-listed)', () => {
  const main = { name: 'main pack', used: 2, capacity: 102, main: true };
  const sack = { guid: 0x80000001, free: 21 };
  const row = { name: 'Sack', used: 3, capacity: 24, main: false, guid: sack.guid };
  const all = { packs: [main, row], free: 121 };
  const without = { packs: [main], free: 100 };
  it('passes when the pack leaves with its slots and comes back', () => {
    expect(judgePackDropped(sack, all, without, all)).toEqual([]);
  });
  it('names a dropped pack still listed, and one that did not come back', () => {
    expect(judgePackDropped(sack, all, all, all)).toEqual(['the dropped pack is still in the pack list', '121 free slots after the drop, 100 expected']);
    expect(judgePackDropped(sack, all, without, without)).toEqual(['the pack picked up again is not in the pack list', '100 free slots after picking it up, 121 expected']);
  });
});
