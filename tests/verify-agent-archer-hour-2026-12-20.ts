/**
 * AGENT.archer-hour (2026-12-20). An hour of an AC1999 archer on the hosted connector, nine reports and a wish:
 *
 * 1. A vendor's walk (ac_vendor target=, ac_buy / ac_sell vendor=) took none of ac_walk_to's stops for a monster coming
 *    at you. One path now (AgentApi.askedWalkRules): the walk answers as ac_walk_to does, the window is not opened and
 *    nothing is traded. Every other action's own walk (a use's, a pick-up's, a loot's, a give's) stops when a monster
 *    STARTS coming at you on the way (ACTION_WALK).
 * 2. A kill's note said "nothing else is on you" with a second monster running in; a pick-up or loot said nothing of
 *    it. Both name what is coming at you and has not hit yet.
 * 3. ac_combat_mode with an attack order running: the order's next shot put the stance back. The order ends, and a
 *    use's attack restart no longer overrides it. A kit's answer waits for the kit's own line, not a monster's swing.
 * 5. The fight tally counted from the newest attack order: an attack begun again mid-fight lost the hits before it.
 *    The killing blow sends no damage line on either server family, and the tally says so.
 * 6. Arrows at a target that moved through a streak of "hit the environment" inside the flat range: its movement, not
 *    a wall. The shooting goes on (MISSILE_MOVED_STREAKS streaks an order); a still target is read as before.
 * 8. Burden per item in ac_inventory, a shrunk stack's scaled, and the heaviest named on observe's line over 100%.
 * 9. The money line's trade-note facts and the death rule for coins come from the era's rules.
 * Wish: ac_wait health_above / stamina_above / mana_above ("wait until rested"), woken too by aggro and attacks.
 *
 * Driven through the real AgentApi and tool surface on the fake host.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi, type AgentHostObject } from '../packages/renderer/src/agent/AgentApi.ts';
import { formatInventory, formatObservation, moneyLine, MONEY_RULES_EOR } from '../packages/renderer/src/agent/format.ts';
import { publicDescFields, rememberAppraisal } from '../packages/renderer/src/agent/inventoryRow.ts';
import type { AgentEvent, AgentItem, AgentResult } from '../packages/renderer/src/agent/types.ts';
import { eraClientRules } from '../packages/renderer/src/era/EraFeatures.ts';
import { eraProfile } from '../packages/renderer/src/era/EraProfiles.ts';
import { defenderNotificationLine, evasionDefenderLine } from '../packages/renderer/src/ui/ServerMessageText.ts';
import { missileFlatRange, missileLaunchSpeed, setStackCount, type StackFigures } from '@ac/shared';
import { waitFilter } from '../tools/ac-agent/tools.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const VENDOR = 0x7a7b4003, GEM = 0x80003001, STOCK = 0x90000001, MOSS = 0x80006010, TARGET = 0x80006001, APPLE = 0x80006003;

async function settle<T>(api: AgentApi, host: FakeHost, p: Promise<T>, ms: number, each?: () => void): Promise<T | null> {
  let out: T | null = null;
  let done = false;
  void p.then((x) => { out = x; done = true; });
  for (let t = 0; t < ms && !done; t += 100) { each?.(); run(api, host, 100); await Promise.resolve(); await Promise.resolve(); }
  return out;
}

type Surface = {
  vendorAt: (t: unknown) => Promise<AgentResult>; sell: (i: unknown, n?: unknown, v?: unknown) => Promise<AgentResult>; buy: (i: unknown, n?: unknown, v?: unknown) => Promise<AgentResult>;
  walkTo: (t: unknown, o?: unknown) => Promise<AgentResult>; pickUp: (t: unknown) => Promise<AgentResult>; attack: (t: unknown, o?: unknown) => AgentResult;
  combatMode: (m: string) => AgentResult; useOn: (i: unknown, t: unknown) => Promise<AgentResult>; wait: (f?: unknown, ms?: number) => Promise<AgentEvent[]>; observe: () => unknown;
};

describe('with the fake host', () => {
  let host: FakeHost;
  let api: AgentApi;
  let s: Surface;
  const monster = (guid: number, name: string, x: number, y: number, extra: Partial<AgentHostObject> = {}): AgentHostObject =>
    host.add({ guid, name, itemType: 0x10, objectDescFlags: 0x10, x, y, z: host.me.z, level: 22, ...extra });
  const comeAtMe = (o: AgentHostObject): void => { o.seeks = { guid: host.me.guid, kind: 'move' }; };
  const hitMe = (name: string, damage: number): void => {
    const l = defenderNotificationLine('ac1999', { name, damageType: 2, severity: 0.2, damage, critical: false, bodyPart: 3 });
    api.pushChat(l.text, l.type);
    host.me.health.current -= damage;
  };
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    host = new FakeHost();
    host.me.level = 20;
    host.me.pyreals = 500;
    api = new AgentApi(host);
    s = api.surface() as unknown as Surface;
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  describe('1. a vendor\'s walk stops as ac_walk_to does', () => {
    const place = (dist: number): void => { host.add({ guid: VENDOR, name: 'Peddler', itemType: 0x10, objectDescFlags: 0x200, x: host.me.x, y: host.me.y + dist, z: host.me.z }); };
    const uses = (): string[] => host.sent.filter((x) => x === `use ${VENDOR.toString(16)}`);
    beforeEach(() => {
      host.inv = [{ guid: GEM, name: 'Hematite', where: 'main pack', type: 'Gem', itemType: 0x800, value: 120 } as AgentItem];
      const use0 = host.use;
      host.use = (g) => {
        const o = host.objs.get(g);
        if (o && g === VENDOR && Math.hypot(o.x - host.me.x, o.y - host.me.y) < 6) host.vendorOpen = { name: 'Peddler', guid: VENDOR, currency: 'Pyreals', items: [{ guid: STOCK, name: 'Arrow', price: 3 }] };
        return use0(g);
      };
      host.vendorSell = (g, n) => { host.sent.push(`sell ${g.toString(16)} x${n}`); host.inv = host.inv.filter((i) => i.guid !== g); host.me.pyreals! += 120; return true; };
    });
    /** The walk with a Mosswart that starts coming at you 3 s in, from beside the way. */
    const chased = async (call: () => Promise<AgentResult>): Promise<AgentResult> => {
      place(150);
      const moss = monster(MOSS, 'Mosswart', host.me.x + 25, host.me.y + 60);
      run(api, host, 500, { physics: false });
      const t0 = host.t;
      return (await settle(api, host, call(), 180_000, () => { if (host.t - t0 > 3000 && !moss.seeks) comeAtMe(moss); }))!;
    };

    it('ac_walk_to answers a monster that starts coming at you (the rule the vendor tools share)', async () => {
      const r = await chased(() => s.walkTo(VENDOR));
      expect(r.ok).toBe(false);
      expect(r.message).toMatch(/^stopped [\d.]+ m short: Mosswart #80006010 .*is coming at you, \d+ m [NSEW]+ \(running at you\)/);
    });

    it('ac_vendor target=: the same stop, in its own words; the window is not opened and the vendor is not used', async () => {
      const r = await chased(() => s.vendorAt(VENDOR));
      expect(r.ok).toBe(false);
      expect(r.message).toMatch(/^Peddler's window not opened: the walk there \(\d+ m still to go\) stopped [\d.]+ m short: Mosswart #80006010 .*is coming at you, \d+ m [NSEW]+ \(running at you\)/);
      expect(r.message).toMatch(/a vendor's walk stops as ac_walk_to does\. Deal with it, then the same call again/);
      expect(uses()).toHaveLength(0);
      expect(host.vendorOpen).toBeNull();
      expect(Math.hypot(host.me.x - 80, host.me.y - 20)).toBeLessThan(60);
    });

    it('ac_sell vendor=: stops the same way and nothing is sold', async () => {
      const r = await chased(() => s.sell(GEM, null, VENDOR));
      expect(r.ok).toBe(false);
      expect(r.message).toMatch(/Peddler's window not opened: the walk there .*Mosswart #80006010 .*is coming at you/);
      expect(host.sent.some((x) => x.startsWith('sell '))).toBe(false);
      expect(host.inv.map((i) => i.guid)).toEqual([GEM]);
      expect(host.me.pyreals).toBe(500);
    });

    it('a damaging hit on the way stops it too, naming the attacker', async () => {
      place(150);
      monster(MOSS, 'Mosswart', host.me.x, host.me.y + 200);
      const t0 = host.t;
      let struck = false;
      const r = (await settle(api, host, s.vendorAt(VENDOR), 180_000, () => { if (!struck && host.t - t0 > 2000) { struck = true; hitMe('Mosswart', 9); } }))!;
      expect(r.ok).toBe(false);
      expect(r.message).toMatch(/Peddler's window not opened: the walk there .*you're under attack \(Mosswart/);
      expect(uses()).toHaveLength(0);
    });

    it('the other way: a monster that is not coming at you stops nothing, and the window opens', async () => {
      place(150);
      monster(MOSS, 'Mosswart', host.me.x + 60, host.me.y + 70);
      const r = (await settle(api, host, s.vendorAt(VENDOR), 180_000))!;
      expect(r.ok, r.message).toBe(true);
      expect(host.vendorOpen?.guid).toBe(VENDOR);
      expect(r.message).not.toMatch(/not opened/);
    });

    it('the other way: a vendor already in reach of its own use is opened with a monster coming (no walk, no stop)', async () => {
      place(5);
      comeAtMe(monster(MOSS, 'Mosswart', host.me.x + 25, host.me.y));
      run(api, host, 500, { physics: false });
      const r = (await settle(api, host, s.vendorAt(VENDOR), 60_000))!;
      expect(r.ok, r.message).toBe(true);
      expect(host.vendorOpen?.guid).toBe(VENDOR);
    });
  });

  describe('1 (sweep). an action\'s own walk answers a monster that starts coming at you', () => {
    beforeEach(() => {
      host.pickUp = (g) => { host.sent.push(`pickup ${g.toString(16)}`); host.objs.delete(g); host.inv = [...host.inv, { guid: g, name: 'Apple', where: 'main pack' } as AgentItem]; return true; };
      host.add({ guid: APPLE, name: 'Apple', itemType: 0x20, objectDescFlags: 0, x: host.me.x, y: host.me.y + 60, z: host.me.z });
    });

    it('a pick-up 60 m off: stopped, with what a pick-up can do about it, and nothing picked up', async () => {
      const moss = monster(MOSS, 'Mosswart', host.me.x + 25, host.me.y + 30);
      run(api, host, 500, { physics: false });
      const t0 = host.t;
      const r = (await settle(api, host, s.pickUp(APPLE), 120_000, () => { if (host.t - t0 > 2000 && !moss.seeks) comeAtMe(moss); }))!;
      expect(r.ok).toBe(false);
      expect(r.message).toMatch(/Mosswart #80006010 .*is coming at you, \d+ m [NSEW]+ \(running at you\).*Fight it or get away, then the same call again \(ac_walk_to there with stop_on_aggro=false walks on regardless/);
      expect(host.sent.some((x) => x.startsWith('pickup '))).toBe(false);
    });

    it('the other way: one already coming when the call was made does not stop it (the caller chose to go), nor does an idle one', async () => {
      comeAtMe(monster(MOSS, 'Mosswart', host.me.x + 25, host.me.y + 10));
      monster(0x80006011, 'Drudge Skulker', host.me.x - 40, host.me.y + 30);
      run(api, host, 500, { physics: false });
      const r = (await settle(api, host, s.pickUp(APPLE), 120_000))!;
      expect(r.ok, r.message).toBe(true);
      expect(host.sent).toContain(`pickup ${APPLE.toString(16)}`);
      // Said up front instead: it is coming, and the pick-up went ahead.
      expect(r.message).toMatch(/^COMING AT YOU when this began \(it went ahead\): Mosswart #80006010/);
    });
  });

  describe('2. what is coming at you and has not hit yet is named', () => {
    const died = async (): Promise<string> => {
      host.dying.add(TARGET);
      const evs = (await settle(api, host, s.wait({ types: ['target-died'] }, 5000), 2000))!;
      return evs.find((e) => e.type === 'target-died')!.text;
    };
    beforeEach(() => { monster(TARGET, 'Drudge Slinker', host.me.x, host.me.y + 3, { level: 18 }); });

    it('a kill with next=true: not "nothing else is on you" but the one running in, and how to fight it', async () => {
      comeAtMe(monster(MOSS, 'Mosswart', host.me.x + 25, host.me.y));
      s.observe();
      s.attack(TARGET, { next: true });
      run(api, host, 500, { physics: false });
      const text = await died();
      expect(text).not.toMatch(/nothing else is on you/);
      expect(text).toMatch(/next=true: nothing is on you or a fellow yet, so the attacks stop here; Mosswart #80006010 is coming at you \(running at you, 25 m E\): ac_attack target=#80006010 next=true to fight it/);
      // Not attacked on its own while it is still on its way.
      expect(host.sent.filter((x) => x.startsWith(`attack ${MOSS.toString(16)}`))).toHaveLength(0);
    });

    it('a kill without next: the same monster named', async () => {
      comeAtMe(monster(MOSS, 'Mosswart', host.me.x + 25, host.me.y));
      s.observe();
      s.attack(TARGET);
      run(api, host, 500, { physics: false });
      expect(await died()).toMatch(/; Mosswart #80006010 is coming at you \(running at you, 25 m E\): ac_attack target=#80006010 to fight it/);
    });

    it('the other way: with nothing coming the kill says nothing of the kind, and an idle monster is not named', async () => {
      monster(MOSS, 'Mosswart', host.me.x + 25, host.me.y);
      s.observe();
      s.attack(TARGET, { next: true });
      run(api, host, 500, { physics: false });
      const text = await died();
      expect(text).not.toMatch(/coming at you/);
      expect(text).toMatch(/next=true: nothing else is on you/);
    });

    it('a pick-up with one coming says so first and goes ahead; one that starts during it is said after; none, no line', async () => {
      host.pickUp = (g) => { host.sent.push(`pickup ${g.toString(16)}`); host.objs.delete(g); host.inv = [...host.inv, { guid: g, name: 'Apple', where: 'main pack' } as AgentItem]; return true; };
      const apple = (): void => { host.inv = []; host.add({ guid: APPLE, name: 'Apple', itemType: 0x20, objectDescFlags: 0, x: host.me.x, y: host.me.y + 1, z: host.me.z }); };
      host.objs.delete(TARGET);
      apple();
      expect((await settle(api, host, s.pickUp(APPLE), 30_000))!.message).not.toMatch(/COMING AT YOU/);
      const moss = monster(MOSS, 'Mosswart', host.me.x + 25, host.me.y);
      comeAtMe(moss);
      run(api, host, 500, { physics: false });
      apple();
      const r = (await settle(api, host, s.pickUp(APPLE), 30_000))!;
      expect(r.ok, r.message).toBe(true);
      expect(r.message.split('\n')[0]).toMatch(/^COMING AT YOU when this began \(it went ahead\): Mosswart #80006010 .*Not hitting you yet: fight it \(ac_attack\) or get away \(ac_walk_to flee=true\)/);
      expect(host.sent).toContain(`pickup ${APPLE.toString(16)}`);
    });
  });

  describe('3. ac_combat_mode ends the attack order; a kit\'s answer is the kit\'s', () => {
    const KIT = 0x80002001;
    it('peace with an attack running: the order ends and says so, and nothing is attacked again', () => {
      monster(TARGET, 'Drudge Slinker', host.me.x, host.me.y + 2, { level: 18 });
      host.me.combatMode = 'melee';
      s.attack(TARGET, { next: true });
      run(api, host, 500, { physics: false });
      const before = host.sent.filter((x) => x.startsWith('attack ')).length;
      expect(before).toBeGreaterThan(0);
      const r = s.combatMode('peace');
      expect(r.message).toMatch(/switching to peace mode \(your attack on Drudge Slinker stopped: .*ac_attack starts it again\)/);
      expect(host.sent).toContain('cancel');
      host.pending = false;
      api.pushAttackDone();
      run(api, host, 5000, { physics: false });
      expect(host.sent.filter((x) => x.startsWith('attack ')).length).toBe(before);
    });

    it('the other way: the mode you are already in, or no attack running, says nothing of an attack and cancels none', () => {
      monster(TARGET, 'Drudge Slinker', host.me.x, host.me.y + 2, { level: 18 });
      expect(s.combatMode('melee').message).not.toMatch(/your attack on/);
      host.me.combatMode = 'melee';
      s.attack(TARGET);
      run(api, host, 300, { physics: false });
      expect(s.combatMode('melee').message).not.toMatch(/your attack on/);
      expect(host.sent).not.toContain('cancel');
    });

    it('a kit used with a monster swinging at you: the answer waits for the heal, and is not the monster\'s line', async () => {
      host.me.health = { current: 20, max: 60 };
      host.inv = [{ guid: KIT, name: 'Crude Healing Kit', where: 'pack', objectDescFlags: AgentApi.OBJ_DESC_HEALER } as AgentItem];
      monster(TARGET, 'Drudge Slinker', host.me.x, host.me.y + 2, { level: 18 });
      host.useWithTarget = (a, b) => {
        host.sent.push(`usewith ${a.toString(16)} ${b.toString(16)}`);
        setTimeout(() => { const l = evasionDefenderLine('Drudge Slinker', 'ac1999'); api.pushChat(l.text, l.type); }, 400);
        setTimeout(() => { host.me.health = { current: 45, max: 60 }; api.pushChat('You heal yourself for 25 points with Crude Healing Kit.', 0x15); api.pushUseDone(0, 'None', null); }, 3000);
        return true;
      };
      const t0 = host.t;
      const r = (await settle(api, host, s.useOn(KIT, 'self'), 20_000))!;
      expect(host.t - t0).toBeGreaterThanOrEqual(2900);
      expect(r.ok, r.message).toBe(true);
      expect(r.message).toMatch(/You heal yourself for 25 points with Crude Healing Kit\./);
    });
  });

  describe('5. the fight tally', () => {
    const tally = async (): Promise<string> => {
      host.dying.add(TARGET);
      const evs = (await settle(api, host, s.wait({ types: ['target-died'] }, 5000), 2000))!;
      return evs.find((e) => e.type === 'target-died')!.text;
    };
    beforeEach(() => { monster(TARGET, 'Drudge Slinker', host.me.x, host.me.y + 3, { level: 18 }); s.observe(); });

    it('an attack begun again mid-fight keeps the hits before it, and the killing blow is said to send no line', async () => {
      s.attack(TARGET);
      run(api, host, 300, { physics: false });
      api.pushChat('You hit Drudge Slinker for 9 points of piercing damage!', 0x16);
      api.pushChat('Drudge Slinker evaded your attack.', 0x16);
      run(api, host, 2000, { physics: false });
      s.attack(TARGET); // the same fight, ordered again
      run(api, host, 300, { physics: false });
      api.pushChat('You hit Drudge Slinker for 11 points of piercing damage!', 0x16);
      expect(await tally()).toMatch(/Drudge Slinker #80006001 died \[fight: 3 attacks before the killing blow \(2 hits for 20, 1 evaded; then the blow that killed it, which the server sends as the death line with no damage figure\), /);
    });

    it('the other way: a fight with the same creature over two minutes ago is not counted in', async () => {
      s.attack(TARGET);
      run(api, host, 300, { physics: false });
      api.pushChat('You hit Drudge Slinker for 9 points of piercing damage!', 0x16);
      api.stopAttacking();
      run(api, host, AgentApi.FIGHT_GAP_MS + 5000, { physics: false });
      s.attack(TARGET);
      run(api, host, 300, { physics: false });
      api.pushChat('You hit Drudge Slinker for 11 points of piercing damage!', 0x16);
      expect(await tally()).toMatch(/\[fight: 1 attack before the killing blow \(1 hit for 11; then the blow that killed it, which the server sends as the death line with no damage figure\)/);
    });
  });

  describe('6. a streak of environment hits at a target that moved, inside the flat range', () => {
    const BOW = 0x50000101;
    let target: AgentHostObject;
    const FLAT = missileFlatRange(missileLaunchSpeed('gdle', 24, false), AgentApi.MISSILE_FLAT_RISE_M);
    const shots = (): string[] => host.sent.filter((x) => x.startsWith('attack '));
    const hitEnvironment = (): void => { api.pushChat('Your missile attack hit the environment.', 0x05); host.pending = false; api.pushAttackDone(); };
    const said = (): string[] => api.eventsSince(0).map((e) => e.text);
    /** Two arrows into the environment, the target `moveM` nearer between them. */
    const streak = (moveM: number): void => {
      hitEnvironment(); run(api, host, 800); target.x -= moveM; run(api, host, 800);
      hitEnvironment(); run(api, host, 200);
    };
    beforeEach(() => {
      host.me.combatMode = 'missile';
      host.me.height = 1.8;
      host.inv = [{ guid: BOW, name: 'Shortbow', where: 'equipped', slot: 'MissileWeapon', itemType: 0x100, ammoType: 1 } as AgentItem,
        { guid: 0x50000102, name: 'Arrow', where: 'equipped', slot: 'MissileAmmo', itemType: 0x100, stack: 80 } as AgentItem];
      host.appraisalDatas.set(BOW, { int: {}, float: {}, string: {}, bool: {}, did: {}, spells: [], maxVelocity: 24 });
      host.appraised.push(BOW);
      // Circling the archer 12 m off over open ground: inside the flat range, the arc test clear.
      expect(FLAT).toBeGreaterThan(12.5);
      target = monster(TARGET, 'Drudge Prowler', host.me.x + 6, host.me.y + 11, { height: 1.2, level: 18 });
      host.missileLineOfFire = () => ({ dist: 12, blockedAt: null });
      host.missileLaunchSpeed = (v, fast) => missileLaunchSpeed('gdle', v, fast);
    });

    it('is put down to its movement: no cancel, no spot blamed, no walk; said once a streak; twice an order, then read as before', async () => {
      api.attack('Drudge Prowler');
      run(api, host, 100);
      const stood = { x: host.me.x, y: host.me.y };
      streak(4);
      expect(said().filter((t) => /\[Agent\] 2 shots in a row hit the environment while Drudge Prowler moved 4 m \(\d+ m away now\): arrows aimed at where a moving target was \(or was led to\) land on the ground, and the server reports that the same as a wall\. Nothing is known to stand between you: shooting on from here/.test(t))).toHaveLength(1);
      expect(host.sent).not.toContain('cancel');
      expect(said().some((t) => /something between you|moving off this spot|closing in on|holding fire/.test(t))).toBe(false);
      streak(4);
      expect(said().filter((t) => /Nothing is known to stand between you/.test(t))).toHaveLength(2);
      expect(host.sent).not.toContain('cancel');
      expect(Math.hypot(host.me.x - stood.x, host.me.y - stood.y)).toBeLessThan(0.1);
      expect(api.eventsSince(0).filter((e) => e.type === 'target-lost')).toHaveLength(0);
      // A third streak: no longer shot through, and worded as what is known (it kept moving), not as a wall.
      streak(4);
      await settle(api, host, Promise.resolve(), 300);
      expect(host.sent).toContain('cancel');
      expect(said().some((t) => /2 shots in a row hit the environment, 6 this fight, with Drudge Prowler \([\d.]+ m away\) moving all the while \(4 m during these\): its movement, or something between you/.test(t))).toBe(true);
      void shots;
    });

    it('the other way: a target that stood still is an obstacle at once, as before', async () => {
      api.attack('Drudge Prowler');
      run(api, host, 100);
      streak(0);
      await settle(api, host, Promise.resolve(), 300);
      expect(host.sent).toContain('cancel');
      expect(said().some((t) => /Nothing is known to stand between you/.test(t))).toBe(false);
      expect(said().some((t) => /2 shots in a row hit the environment: something between you and Drudge Prowler .*stops the arrows/.test(t))).toBe(true);
    });
  });

  describe('8. burden', () => {
    const ARROWS = 0x50000102, PLATE = 0x50000103, ORE = 0x50000104, GEMS = 0x50000105, KEY = 0x50000106;
    beforeEach(() => {
      host.inv = [
        { guid: ARROWS, name: 'Arrow', where: 'equipped', slot: 'MissileAmmo', itemType: 0x100, stack: 144, burden: 1440, value: 144 } as AgentItem,
        { guid: PLATE, name: 'Platemail Hauberk', where: 'equipped', slot: 'ChestArmor', itemType: 0x2, burden: 2200, value: 900 } as AgentItem,
        { guid: ORE, name: 'Iron Ore', where: 'main pack', stack: 10, burden: 3000, value: 50 } as AgentItem,
        { guid: GEMS, name: 'Hematite', where: 'main pack', burden: 5, value: 120 } as AgentItem,
        { guid: KEY, name: 'Rusty Key', where: 'main pack', burden: 10 } as AgentItem,
      ];
    });

    it('a worn row carries its burden as a carried one does', () => {
      expect(publicDescFields({ burden: 2200 }).burden).toBe(2200);
      expect(publicDescFields({ burden: 0 }).burden).toBeUndefined();
      expect(publicDescFields(null).burden).toBeUndefined();
    });

    it('ac_inventory says each item\'s burden, a stack\'s as the whole stack', () => {
      const text = formatInventory(api.inventory());
      expect(text).toMatch(/Arrow .*x144.*burden 1,440/);
      expect(text).toMatch(/Platemail Hauberk.*burden 2,200/);
      expect(text).toMatch(/Iron Ore .*x10.*burden 3,000/);
      expect(text).toMatch(/Hematite.*burden 5\b/);
    });

    it('a stack that shrank since its description weighs what is left; a new description starts again; a single item is as described', () => {
      // The record's side of it, as main.ts builds the row (BUG.agent-stack-burden-stale: verify-agent-stack-burden-stale.ts).
      const recs = [{ stackSize: 144, burden: 1440 }, { stackSize: 1, burden: 2200 }, { stackSize: 10, burden: 3000 }] as StackFigures[];
      const now = (n: number): number | undefined => {
        host.inv[n] = { ...host.inv[n], stack: recs[n].stackSize, burden: undefined, ...publicDescFields(recs[n]) };
        return api.inventory().find((i) => i.guid === host.inv[n].guid)!.burden;
      };
      setStackCount(recs[0], 60, 600); // 84 arrows shot; the server's figure stands still
      setStackCount(recs[2], 4, 40);
      expect([now(0), now(2), now(1)]).toEqual([600, 1200, 2200]);
      recs[0] = { stackSize: 100, burden: 1000 }; // described again (a merge): taken as it is
      expect(now(0)).toBe(1000);
      setStackCount(recs[0], 50, 500);
      expect(now(0)).toBe(500);
    });

    it('observe names the heaviest over 100%, heaviest first, worn marked; at or under 100% the line is as it was', () => {
      host.me.burden = '80% (8000/10000)';
      expect(formatObservation(api.observe())).toMatch(/burden 80% \(8000\/10000\)(?!; heaviest)/);
      host.me.burden = '130% (13000/10000)';
      host.burdenPercent = () => 130;
      run(api, host, 200, { physics: false });
      expect(formatObservation(api.observe())).toMatch(/burden 130% \(13000\/10000\) \(over 100%: your Melee and Missile Defense and the skill part of your run and jump are ×0\.70 \(×0 at 200%\)\); heaviest: Iron Ore x10 3,000, Platemail Hauberk \(worn\) 2,200, Arrow x144 \(worn\) 1,440, Rusty Key 10 \(burden units; ac_inventory lists every item's\)/);
    });
  });

  describe('wish: ac_wait until rested', () => {
    it('the tool\'s marks: fractions or percents, and with no types named only rested, aggro and attacked wake it', () => {
      expect(waitFilter({ stamina_above: 80, health_above: 0.9 })).toEqual({ types: ['rested', 'aggro', 'attacked'], staminaAbove: 0.8, healthAbove: 0.9 });
      expect(waitFilter({ types: 'chat', mana_above: 0.5 })).toEqual({ types: ['chat', 'rested', 'aggro', 'attacked'], manaAbove: 0.5 });
      // Without a rest mark a wait is as it was.
      expect(waitFilter({ types: 'chat' })).toEqual({ types: ['chat'] });
      expect(waitFilter({})).toEqual({});
    });

    it('sleeps while a vital is under its mark, through chat, and wakes as rested once every one is back', async () => {
      host.me.stamina = { current: 20, max: 80 };
      host.me.health = { current: 30, max: 50 };
      const f = waitFilter({ stamina_above: 0.8, health_above: 0.9 });
      const w = s.wait(f, 60_000);
      let woke: AgentEvent[] | null = null;
      void w.then((e) => { woke = e; });
      run(api, host, 3000, { physics: false });
      api.pushChat('Someone says, "hello"', 0x02);
      host.me.stamina.current = 70; // stamina back, health not yet
      run(api, host, 3000, { physics: false });
      await Promise.resolve();
      expect(woke).toBeNull();
      host.me.health.current = 46;
      const evs = (await settle(api, host, w, 5000))!;
      expect(evs.map((e) => e.type)).toEqual(['rested']);
      expect(evs[0].text).toBe('rested: health 46/50 (at or above your 90% mark), stamina 70/80 (at or above your 80% mark)');
    });

    it('already rested: answers at once', async () => {
      const evs = (await settle(api, host, s.wait(waitFilter({ stamina_above: 0.8 }), 60_000), 1000))!;
      expect(evs.map((e) => e.type)).toEqual(['rested']);
    });

    it('a monster that starts coming at you, or a hit, wakes it before the mark', async () => {
      host.me.stamina = { current: 20, max: 80 };
      const moss = monster(MOSS, 'Mosswart', host.me.x + 25, host.me.y);
      run(api, host, 500, { physics: false });
      const w = s.wait(waitFilter({ stamina_above: 0.8 }), 60_000);
      run(api, host, 1000, { physics: false });
      comeAtMe(moss);
      const evs = (await settle(api, host, w, 5000))!;
      expect(evs.map((e) => e.type)).toContain('aggro');
      expect(evs.some((e) => e.type === 'rested')).toBe(false);
      const w2 = s.wait(waitFilter({ stamina_above: 0.8 }), 60_000);
      run(api, host, 500, { physics: false });
      hitMe('Mosswart', 4);
      expect((await settle(api, host, w2, 5000))!.map((e) => e.type)).toContain('attacked');
    });
  });
});

describe('9. the money line says the era\'s rules', () => {
  const notes = { value: 1000, count: 10, unpriced: 0 };
  const rules = (era: string) => { const r = eraClientRules(eraProfile(era)); return { noteSell: r.promissoryNoteRates.sell, noteIssuerBuy: r.promissoryNoteRates.issuerBuy, noteForeignBuy: r.promissoryNoteRates.foreignBuy, coinLossAboveLevel: r.deathCoinLossAboveLevel }; };

  it('end of retail and Dark Majesty: face value at any vendor that buys notes; half the coins above level 5 (unchanged words)', () => {
    for (const era of ['eor', 'classicace-customdm', 'classic-dereth']) {
      expect(rules(era)).toEqual(MONEY_RULES_EOR);
      expect(moneyLine(2350, notes, 20, false, rules(era))).toBe(moneyLine(2350, notes, 20));
    }
    expect(moneyLine(2350, notes, 20)).toBe('money: 2,350 in coins + 1,000 in trade notes (10 notes) = 3,350 (half your coins are lost if you die, notes are kept; vendors take only coins as payment: sell a note to a vendor (most buy them) for its face value in coins)');
    expect(moneyLine(2350, notes, 5)).toMatch(/\(notes are kept on death; /);
    expect(moneyLine(2350, null, 20)).toBe('money: 2,350 in coins, no trade notes (half your coins are lost if you die; trade notes, bought from most vendors, are kept on death)');
  });

  it('AC1999: face value only at the issuing vendor, 80% elsewhere, 110% to buy; half the coins at every level', () => {
    const r = rules('ac1999-retail');
    expect(r).toEqual({ noteSell: 1.1, noteIssuerBuy: 1, noteForeignBuy: 0.8, coinLossAboveLevel: 0 });
    const line = moneyLine(2350, notes, 3, false, r);
    expect(line).toMatch(/half your coins are lost if you die, notes are kept; vendors take only coins as payment: sell a note for coins, but a note pays its face value only at the vendor that issued it and 80% at any other \(a note's appraisal says so: ac_appraise\); a new note costs 110% of face\)$/);
    expect(line).not.toMatch(/for its face value in coins/);
    expect(moneyLine(2350, null, 3, false, r)).toMatch(/half your coins are lost if you die; trade notes, bought from most vendors, are kept on death\)$/);
    // The same purse at level 3 on the other eras is not at risk.
    expect(moneyLine(2350, null, 3)).toBe('money: 2,350 in coins, no trade notes');
  });
});

describe('10. a kind that casts is kept clear of by its casting range and answered from far out', () => {
  let host: FakeHost;
  let api: AgentApi;
  const WASP = 0x80006020, POST = 0x80006070;
  type Walk = { walkTo: (t: unknown, o?: unknown) => Promise<AgentResult> };
  let s: Walk;
  const wasp = (x: number, y: number, extra: Partial<AgentHostObject> = {}): AgentHostObject => host.add({ guid: WASP, name: 'Red Phyntos Wasp', itemType: 0x10, objectDescFlags: 0x10, x, y, z: host.me.z, level: 18, ...extra });
  const frostBolt = (): void => api.pushChat('Red Phyntos Wasp freezes you for 12 points with Frost Bolt I.', 0x15);
  /** The nearest the walk to the post came to the wasp. */
  const nearest = async (): Promise<{ r: AgentResult; closest: number }> => {
    let closest = Infinity;
    const w = host.objs.get(WASP)!;
    const r = (await settle(api, host, s.walkTo('Far Post', { stopOnAggro: false }), 120_000, () => { closest = Math.min(closest, Math.hypot(host.me.x - w.x, host.me.y - w.y)); }))!;
    return { r, closest };
  };
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    globalThis.localStorage?.clear?.();
    host = new FakeHost();
    host.me.level = 20;
    host.me.x = 80; host.me.y = 20;
    host.wall = () => false; // open ground
    api = new AgentApi(host);
    s = api.surface() as unknown as Walk;
    host.add({ guid: POST, name: 'Far Post', x: 80, y: 120 });
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('what the session saw is the only source: no cast seen, none; a cast seen from 28 m, 33 m (5 past it); never under 30', () => {
    wasp(80, 48);
    expect(api.casterClearM('Red Phyntos Wasp')).toBeNull();
    frostBolt();
    expect(api.casterClearM('Red Phyntos Wasp')).toBe(33);
    // Nearer casts never shrink it.
    host.objs.get(WASP)!.y = 32;
    frostBolt();
    expect(api.casterClearM('Red Phyntos Wasp')).toBe(33);
    // Spell words alone, or a spell that took no health (a mana drain), are no reason to go 30 m round.
    host.add({ guid: 0x80006021, name: 'Drudge Robber', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 32 });
    api.pushChat('Drudge Robber says, "Zojak Quafeth"', 0x11);
    expect(api.casterClearM('Drudge Robber')).toBeNull();
    api.pushChat('You lose 22 points of mana due to Drudge Robber casting Drain Mana Other III on you', 0x07);
    expect(api.casterClearM('Drudge Robber')).toBeNull();
    // A bolt from 12 m: the default 30 m.
    api.pushChat('Drudge Robber burns you for 9 points with Flame Bolt I.', 0x15);
    expect(api.casterClearM('Drudge Robber')).toBe(AgentApi.CASTER_CLEAR_M);
    // A kind only seen hitting is no caster.
    host.add({ guid: 0x80006022, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 81, y: 21 });
    api.pushChat('Drudge Skulker scratches your leg for 4 points of slashing damage!', 0x15);
    expect(api.casterClearM('Drudge Skulker')).toBeNull();
  });

  it('the walk passes a caster kind at its casting range, where it passed an unknown kind at 10 m', async () => {
    wasp(92, 70); // 12 m beside the straight way
    const before = await nearest();
    expect(before.r.ok, before.r.message).toBe(true);
    expect(before.closest).toBeLessThan(13);
    expect(before.closest).toBeGreaterThan(9.4);
    // Its kind casts at you (the wasp 50 m off as the line comes: a distance, so the default 30 m or what it gives).
    host.me.x = 80; host.me.y = 20;
    frostBolt();
    run(api, host, 12_000, { physics: false }); // an earlier fight: it is not on you now
    const clear = api.casterClearM('Red Phyntos Wasp')!;
    expect(clear).toBeGreaterThanOrEqual(AgentApi.CASTER_CLEAR_M);
    const after = await nearest();
    expect(after.r.ok, after.r.message).toBe(true);
    expect(after.closest).toBeGreaterThan(clear - 1);
    expect(after.r.message).toMatch(/went round Red Phyntos Wasp L18 \(it casts: \d+ m\)/);
  });

  it('the other way: a goal beside a caster is still reached (its disk shrinks to leave the goal out)', async () => {
    wasp(95, 120); // 15 m from the post
    frostBolt();
    run(api, host, 12_000, { physics: false });
    const r = (await settle(api, host, s.walkTo('Far Post', { stopOnAggro: false }), 120_000))!;
    expect(r.ok, r.message).toBe(true);
    expect(Math.hypot(host.me.x - 80, host.me.y - 120)).toBeLessThan(3);
  });

  it('a caster kind of unknown level that turns to face you 35 m off stops the walk at once; an unknown kind gets the level wait first', async () => {
    const turnAt = async (caster: boolean): Promise<{ r: AgentResult; ms: number }> => {
      host = new FakeHost(); host.me.level = 20; host.wall = () => false;
      globalThis.localStorage?.clear?.();
      api = new AgentApi(host); s = api.surface() as unknown as Walk;
      host.add({ guid: POST, name: 'Far Post', x: 80, y: 220 });
      const w = wasp(80 + 35, 60, { level: undefined });
      if (caster) { api.pushChat('Red Phyntos Wasp freezes you for 12 points with Frost Bolt I.', 0x15); run(api, host, 12_000, { physics: false }); }
      run(api, host, 500, { physics: false });
      let at = -1;
      const r = (await settle(api, host, s.walkTo('Far Post', { avoidMonsters: false }), 60_000, () => {
        if (at < 0 && Math.abs(host.me.y - 60) < 3) { at = host.t; w.seeks = { guid: host.me.guid, kind: 'turn' }; }
      }))!;
      return { r, ms: host.t - at };
    };
    const c = await turnAt(true);
    expect(c.r.ok).toBe(false);
    expect(c.r.message).toMatch(/Red Phyntos Wasp #80006020 .*is coming at you, 3\d m [NSEW]+ \(turned to face you\)/);
    expect(c.ms).toBeLessThan(700);
    const u = await turnAt(false);
    expect(u.r.message).toMatch(/turned to face you/);
    expect(u.ms).toBeGreaterThanOrEqual(AgentApi.AGGRO_LEVEL_WAIT_MS);
  });
});

describe('12. the gear check reads the appraisals already made', () => {
  it('the store keeps what you carry through any number of creature looks, and an item appraised again is new', () => {
    const store = new Map<number, string>();
    const carried = new Set([1, 2]);
    const keep = (g: number): boolean => carried.has(g);
    rememberAppraisal(store, 1, 'coat', keep, 4);
    rememberAppraisal(store, 2, 'shirt', keep, 4);
    for (let g = 100; g < 140; g++) rememberAppraisal(store, g, 'creature', keep, 4);
    expect(store.get(1)).toBe('coat');
    expect(store.get(2)).toBe('shirt');
    expect(store.size).toBe(4);
    expect([...store.keys()]).toEqual([1, 2, 138, 139]);
    // No longer carried (sold): it goes like any other, oldest first.
    carried.delete(1);
    rememberAppraisal(store, 140, 'creature', keep, 4);
    expect(store.has(1)).toBe(false);
    // Appraised again: the new answer, counted as the newest.
    carried.clear();
    rememberAppraisal(store, 139, 'again', keep, 4);
    rememberAppraisal(store, 141, 'creature', keep, 4);
    rememberAppraisal(store, 142, 'creature', keep, 4);
    expect(store.get(139)).toBe('again');
    // Everything carried and over the cap: nothing carried is dropped.
    const all = new Map<number, string>();
    for (let g = 1; g <= 6; g++) rememberAppraisal(all, g, 'x', () => true, 4);
    expect(all.size).toBe(6);
  });

  it('ac_equip onto a named slot: the swap line says the armor levels of pieces appraised before, as plain ac_equip does', async () => {
    vi.useFakeTimers();
    try {
      const host = new FakeHost();
      const api = new AgentApi(host);
      const COAT = 0x80007001, SHIRT = 0x80007002;
      const CHEST = 0x200; // EquipMask ChestArmor
      host.inv = [
        { guid: SHIRT, name: 'Leather Jerkin', where: 'equipped', mask: CHEST, validLocations: CHEST } as AgentItem,
        { guid: COAT, name: 'Studded Leather Coat', where: 'main pack', validLocations: CHEST } as AgentItem,
      ];
      for (const [g, al] of [[COAT, 90], [SHIRT, 40]] as const) { host.appraisalDatas.set(g, { int: { 28: al }, float: {}, string: {}, bool: {}, did: {}, spells: [] }); host.appraised.push(g); }
      const setWorn = (g: number, mask: number | null): void => { host.inv = host.inv.map((i) => (i.guid !== g ? i : mask === null ? { ...i, where: 'main pack', mask: undefined } : { ...i, where: 'equipped', mask })); };
      Object.assign(host, {
        placeItem: (g: number) => { setTimeout(() => setWorn(g, null), 300); return true; },
        wieldAt: (g: number, mask: number) => { setTimeout(() => setWorn(g, mask), 300); return true; },
      });
      const r = (await settle(api, host, api.equip(COAT, 'ChestArmor'), 20_000))!;
      expect(r.ok, r.message).toBe(true);
      expect(r.message).toMatch(/taking off Leather Jerkin #80007002 \(AL 40[^)]*\) for Studded Leather Coat #80007001 \(AL 90[^)]*\)/);
      expect(r.message).toMatch(/armor level 40 → 90 where they overlap: 50 more/);
      expect(r.message).not.toMatch(/not appraised/);
    } finally { vi.useRealTimers(); }
  });
});
