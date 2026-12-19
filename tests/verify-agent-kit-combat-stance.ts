/**
 * BUG.agent-kit-in-combat-stance (2026-12-19). ac_use_on with a healing kit by #id, in missile stance on the AC1999
 * server, answered "no reply within 10 s" twice; by name after a change to peace it worked at once. The id and the name
 * resolve to the same use; the stance was the difference:
 *
 * - The AC1999 human motion table (0x09000001) links SkillHealSelf (0x1000010E) out of NonCombat only; the end-of-retail
 *   and Dark Majesty tables link it from every stance. The AC1999 server starts the motion in whatever stance you are
 *   in (Healer.cpp CHealerUseEvent::OnReadyToUse), nothing plays, and the use ends in silence when its 15 s timeout
 *   runs out (UseManager.cpp CUseEventData::CheckTimeout → Cancel(0): a UseDone with no error).
 * - The tool now asks the live motion table (host.stanceHasMotion → stanceMotion.styleHasAction): a kit on yourself in
 *   a stance without the motion goes to peace mode first and says so. Where the stance has it, nothing changes.
 * - Any use-on the server ends with nothing done is answered when its UseDone comes, not after 10 s, and says what was
 *   and wasn't heard; in a combat stance it names the stance.
 *
 * Driven through the real AgentApi on the fake host; the tables are the real DATs where present.
 */
import { existsSync } from 'node:fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { MOTION_SKILL_HEAL_SELF, styleHasAction } from '../packages/renderer/src/agent/stanceMotion.ts';
import { MotionTable } from '../packages/dat-parser/src/file-types/MotionTable.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { DAT_PATHS, DAT_SETS_DIR, openDat } from './_harness/dat.ts';
import { FakeHost } from './_harness/agentFake.ts';

const NON_COMBAT = 0x8000003d, BOW_COMBAT = 0x8000003f, SWORD_COMBAT = 0x8000003e;
const READY = 0x41000003;

async function settle<T>(api: AgentApi, host: FakeHost, p: Promise<T>, ms: number): Promise<T | null> {
  let out: T | null = null;
  let done = false;
  void p.then((x) => { out = x; done = true; });
  for (let t = 0; t < ms && !done; t += 100) { host.t += 100; await vi.advanceTimersByTimeAsync(100); api.tick(); }
  return out;
}

describe('styleHasAction: a stance has an action when its ready state links it', () => {
  const table = {
    styleDefaults: new Map([[NON_COMBAT, READY], [BOW_COMBAT, READY]]),
    links: new Map<number, Map<number, unknown>>([
      [0x003d0003, new Map([[MOTION_SKILL_HEAL_SELF, {}], [0x10000057, {}]])],
      [0x003f0003, new Map([[0x10000061, {}]])],
      [0x003e0000, new Map([[MOTION_SKILL_HEAL_SELF, {}]])], // a style's any-substate bucket
    ]),
  };
  it('reads the ready-state bucket, then the any-substate bucket; a stance without the link has none', () => {
    expect(styleHasAction(table, NON_COMBAT, MOTION_SKILL_HEAL_SELF)).toBe(true);
    expect(styleHasAction(table, BOW_COMBAT, MOTION_SKILL_HEAL_SELF)).toBe(false);
    expect(styleHasAction(table, SWORD_COMBAT, MOTION_SKILL_HEAL_SELF)).toBe(true);
    expect(styleHasAction(table, 0x80000049, MOTION_SKILL_HEAL_SELF)).toBe(false);
    // The low 24 bits name the motion (a wire index matches its full id).
    expect(styleHasAction(table, NON_COMBAT, 0x10e)).toBe(true);
  });
});

const EOR = DAT_PATHS.portal;
const AC1999 = `${DAT_SETS_DIR}/ac1999-retail/portal.dat`;
const human = (path: string): MotionTable => new MotionTable(new DatReader(openDat(path).getFileData(0x09000001)!));

describe.skipIf(!existsSync(EOR))('the end-of-retail human motion table', () => {
  let mt: MotionTable;
  beforeAll(() => { mt = human(EOR); });
  it('bandages from every stance a fight is fought in (all but the two out-of-ammunition stances)', () => {
    const NO_AMMO = new Set([0x800000e8, 0x800000e9]); // ACE MotionStance BowNoAmmo, CrossBowNoAmmo
    const styles = [...mt.styleDefaults.keys()];
    expect(styles).toContain(BOW_COMBAT);
    for (const style of styles) expect(styleHasAction(mt, style, MOTION_SKILL_HEAL_SELF), `style 0x${style.toString(16)}`).toBe(!NO_AMMO.has(style));
  });
});

describe.skipIf(!existsSync(AC1999))('the AC1999 human motion table', () => {
  let mt: MotionTable;
  beforeAll(() => { mt = human(AC1999); });
  it('bandages out of combat only', () => {
    expect(styleHasAction(mt, NON_COMBAT, MOTION_SKILL_HEAL_SELF)).toBe(true);
    const combat = [...mt.styleDefaults.keys()].filter((s) => s !== NON_COMBAT);
    expect(combat.length).toBeGreaterThan(3);
    for (const style of combat) expect(styleHasAction(mt, style, MOTION_SKILL_HEAL_SELF), `style 0x${style.toString(16)}`).toBe(false);
  });
});

describe('a healing kit on yourself in a combat stance', () => {
  let host: FakeHost;
  let api: AgentApi;
  const KIT = 0x80002001, STONE = 0x80002002;
  /** The server as the AC1999 one behaves: the kit heals in peace; in a combat stance nothing, then a bare UseDone. */
  let silentFor = 15_000;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    host = new FakeHost();
    api = new AgentApi(host);
    host.me.combatMode = 'missile';
    host.me.health = { current: 20, max: 60 };
    host.inv = [
      { guid: KIT, name: 'Crude Healing Kit', where: 'pack', objectDescFlags: AgentApi.OBJ_DESC_HEALER },
      { guid: STONE, name: 'Mana Stone', where: 'pack' },
    ];
    silentFor = 15_000;
    host.useWithTarget = (s, t) => {
      host.sent.push(`usewith ${s.toString(16)} ${t.toString(16)} in ${host.me.combatMode}`);
      if (s === KIT && host.me.combatMode === 'peace') {
        setTimeout(() => { host.me.health = { current: 45, max: 60 }; api.pushChat('You heal yourself for 25 points with Crude Healing Kit.', 0x15); api.pushUseDone(0, 'None', null); }, 800);
      } else setTimeout(() => api.pushUseDone(0, 'None', null), silentFor);
      return true;
    };
  });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  for (const how of ['#id', 'name'] as const) {
    it(`by ${how}, the stance has no bandaging motion: peace mode first, then the kit, and the reply says so`, async () => {
      host.stanceHasMotion = (m) => (m === MOTION_SKILL_HEAL_SELF ? host.me.combatMode === 'peace' : true);
      const r = (await settle(api, host, api.useOnReported(how === '#id' ? KIT : 'Crude Healing Kit', 'self'), 12_000))!;
      expect(host.sent).toContain('mode peace');
      expect(host.sent.filter((s) => s.startsWith('usewith'))).toEqual([`usewith ${KIT.toString(16)} ${host.me.guid.toString(16)} in peace`]);
      expect(r.ok).toBe(true);
      expect(r.message).toMatch(/You heal yourself for 25 points/);
      expect(r.message).toMatch(/\(went to peace mode first: on this world a kit's bandaging can only be done out of a combat stance \(your missile stance has no such motion/);
      expect(r.message).not.toMatch(/no reply|no answer/);
    });
  }

  it('plain ac_use of the kit takes the same way', async () => {
    host.stanceHasMotion = () => host.me.combatMode === 'peace';
    host.add({ guid: KIT, name: 'Crude Healing Kit', cell: null as unknown as number, x: 0, y: 0, objectDescFlags: AgentApi.OBJ_DESC_HEALER });
    const r = (await settle(api, host, api.use('Crude Healing Kit'), 12_000))!;
    expect(host.sent.filter((s) => s.startsWith('usewith'))).toEqual([`usewith ${KIT.toString(16)} ${host.me.guid.toString(16)} in peace`]);
    expect(r.message).toMatch(/went to peace mode first/);
  });

  it('the stance has the motion (end of retail, Dark Majesty) or the host cannot say: no stance change', async () => {
    for (const has of [() => true, undefined] as const) {
      host.sent.length = 0;
      host.me.combatMode = 'missile';
      host.stanceHasMotion = has;
      host.useWithTarget = (s, t) => { host.sent.push(`usewith ${s.toString(16)} ${t.toString(16)} in ${host.me.combatMode}`); setTimeout(() => { api.pushChat('You heal yourself for 25 points with Crude Healing Kit.', 0x15); api.pushUseDone(0, 'None', null); }, 800); return true; };
      const r = (await settle(api, host, api.useOnReported(KIT, 'self'), 12_000))!;
      expect(host.sent).not.toContain('mode peace');
      expect(host.sent.filter((s) => s.startsWith('usewith'))).toEqual([`usewith ${KIT.toString(16)} ${host.me.guid.toString(16)} in missile`]);
      expect(r.message).not.toMatch(/peace mode/);
    }
  });

  it('another item on yourself, or already in peace: no stance change', async () => {
    host.stanceHasMotion = () => false;
    await settle(api, host, api.useOnReported(STONE, 'self'), 1000);
    expect(host.sent).not.toContain('mode peace');
    host.sent.length = 0;
    host.me.combatMode = 'peace';
    await settle(api, host, api.useOnReported(KIT, 'self'), 3000);
    expect(host.sent).not.toContain('mode peace');
  });

  it('the change to peace does not take: refused at once with the reason, nothing sent', async () => {
    host.stanceHasMotion = () => false;
    host.setCombatMode = (m) => { host.sent.push(`mode ${m}`); };
    const t0 = host.t;
    const r = (await settle(api, host, api.useOnReported(KIT, 'self'), 12_000))!;
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/Crude Healing Kit not used on yourself: on this world a kit's bandaging can only be done out of a combat stance .*the change to peace mode did not take within 4 s/);
    expect(host.sent.some((s) => s.startsWith('usewith'))).toBe(false);
    expect(host.t - t0).toBeLessThan(6000);
  });

  it('the routine\'s own call (no waiting) refuses with the reason instead of sending a use that ends in silence', () => {
    host.stanceHasMotion = () => false;
    const r = api.useOn(KIT, 'self');
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/Crude Healing Kit not used: on this world a kit's bandaging can only be done out of a combat stance/);
    expect(host.sent.some((s) => s.startsWith('usewith'))).toBe(false);
    host.stanceHasMotion = () => true;
    expect(api.useOn(KIT, 'self').ok).toBe(true);
  });

  it('a use the server ends with nothing done is answered when its UseDone comes, naming the stance', async () => {
    silentFor = 1500;
    const t0 = host.t;
    const r = (await settle(api, host, api.useOnReported(STONE, 'self'), 12_000))!;
    expect(host.t - t0).toBeLessThan(4000);
    expect(r.message).toMatch(/used Mana Stone on yourself: the server ended the use \(UseDone, no error\) and nothing came of it: no message, no change to you or your pack\. You are in missile stance: a use whose motion that stance lacks ends like this; ac_combat_mode mode=peace, then use it again\./);
  });

  it('no answer at all within 10 s says so (no UseDone), and in peace names no stance', async () => {
    host.me.combatMode = 'peace';
    host.useWithTarget = () => true;
    const r = (await settle(api, host, api.useOnReported(STONE, 'self'), 14_000))!;
    expect(r.message).toMatch(/used Mana Stone on yourself: no answer from the server within 10 s \(no UseDone, no message, no change\)\. It may need you closer, or does nothing on that\./);
    expect(r.message).not.toMatch(/stance/);
  });
});
