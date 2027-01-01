/**
 * AGENT.hunt (2026-12-19) — ac_hunt: one fight from the pull to the loot, with one answer. An AC1999 archer asked for
 * an action that closes, attacks at a given power, loots, and stops AT ONCE on a second attacker or low health.
 *
 * It is the existing attack (AgentApi.attack: its own closing, stance and swings) and the existing loot
 * (AgentApi.loot), watched through the same attackersOfMe / events the answers' ATTACKED line reads. These tests drive
 * the real AgentApi on the fake host, with the server's own hit lines in both wordings (ui/ServerMessageText).
 *
 * The opposite failure is pinned too: the target's own blows never stop the hunt.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import type { AgentResult } from '../packages/renderer/src/agent/types.ts';
import { defenderNotificationLine, type HitLineText } from '../packages/renderer/src/ui/ServerMessageText.ts';
import { FakeHost, run } from './_harness/agentFake.ts';
import { healthMarkArg, huntArgs, TOOL_BY_NAME } from '../tools/ac-agent/tools.ts';

const TARGET = 0x80006001, OTHER = 0x80006002, THIRD = 0x80006005, CORPSE = 0x80006003, CHARM = 0x80006004;
type Hunt = (t: unknown, o?: { power?: number; height?: string; untilHealth?: number; loot?: boolean; match?: string; maxMs?: number }) => Promise<AgentResult>;

async function settle<T>(api: AgentApi, host: FakeHost, p: Promise<T>, ms: number, each?: (t: number) => void): Promise<{ out: T | null; took: number }> {
  let out: T | null = null;
  let done = false;
  void p.then((x) => { out = x; done = true; });
  let t = 0;
  for (; t < ms && !done; t += 100) { each?.(t); run(api, host, 100, { physics: false }); await Promise.resolve(); await Promise.resolve(); }
  return { out, took: t };
}

for (const era of ['ac1999', 'eor'] as HitLineText[]) {
  describe(`${era}: ac_hunt`, () => {
    let host: FakeHost;
    let api: AgentApi;
    let hunt: Hunt;
    const hitBy = (name: string, damage: number): void => {
      const l = defenderNotificationLine(era, { name, damageType: 2, severity: 0.2, damage, critical: false, bodyPart: 3 });
      api.pushChat(l.text, l.type);
      host.me.health.current -= damage;
    };
    /** The target dies; its corpse appears where it stood, holding one item. */
    const kill = (): void => {
      host.dying.add(TARGET);
      const t = host.objs.get(TARGET)!;
      host.add({ guid: CORPSE, name: 'Corpse of Drudge Slinker', itemType: 0x200, x: t.x, y: t.y, z: t.z });
    };
    beforeEach(() => {
      vi.useFakeTimers();
      vi.spyOn(console, 'log').mockImplementation(() => {});
      host = new FakeHost();
      host.me.health = { current: 100, max: 100 };
      api = new AgentApi(host);
      hunt = (api.surface() as unknown as { hunt: Hunt }).hunt;
      host.add({ guid: TARGET, name: 'Drudge Slinker', itemType: 0x10, objectDescFlags: 0x10, x: host.me.x, y: host.me.y + 2, z: host.me.z, level: 5 });
      host.add({ guid: OTHER, name: 'Brown Armoredillo', itemType: 0x10, objectDescFlags: 0x10, x: host.me.x + 1.5, y: host.me.y, z: host.me.z, level: 5 });
      host.use = (g: number) => {
        host.sent.push(`use ${g.toString(16)}`);
        if (g === CORPSE) host.container = host.container ? null : { guid: CORPSE, items: [{ guid: CHARM, name: 'Drudge Charm' }] };
        return true;
      };
      host.pickUp = (g: number) => {
        host.sent.push(`pickup ${g.toString(16)}`);
        host.inv.push({ guid: g, name: 'Drudge Charm', where: 'main pack' });
        if (host.container) host.container = { guid: CORPSE, items: [] };
        return true;
      };
      run(api, host, 200, { physics: false });
    });
    afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

    it('a kill: the attack at the power asked, the target\'s own blows do not stop it, the corpse is looted, one answer says it all', async () => {
      const { out } = await settle(api, host, hunt(TARGET, { power: 0.8, height: 'high', untilHealth: 0.3 }), 60_000, (t) => {
        if (t === 500 || t === 1500) hitBy('Drudge Slinker', 10);
        if (t === 20_000) kill();
      });
      const r = out!;
      // Longer than a call may run before it is answered "still in progress": the answer is a task-done event too.
      expect(api.eventsSince(0).filter((e) => e.type === 'task-done' && e.text.startsWith('hunt: ')).map((e) => e.text)).toEqual([`hunt: ${r.message.split('\n').filter((l) => !l.startsWith('ATTACKED since')).join('\n')}`]);
      expect(host.sent).toContain('attack 80006001 0.8 high');
      expect(host.sent.filter((x) => x === 'cancel')).toEqual([]);
      expect(r.ok).toBe(true);
      const lines = r.message.split('\n');
      expect(lines.find((l) => l.startsWith('hunt of Drudge Slinker #80006001: killed Drudge Slinker #80006001'))).toBeTruthy();
      expect(r.message).toMatch(/\[fight: /);
      expect(r.message).toMatch(/loot \(corpse #80006003\): .*Drudge Charm/);
      expect(host.sent).toContain('pickup 80006004');
      expect(r.message).toMatch(/hits on you.*Drudge Slinker 2 for 20/);
      expect(r.message).toContain('you: health 80/100');
      expect(r.message).toContain('limits: any attacker but the target, health below 30% (until_health), 180 s (max_s)');
      expect(r.message).not.toMatch(/STOPPED/);
    });

    // BUG.routine-loot-misses-same-name-corpse (2027-01-01), the same shape here.
    it('a namesake\'s corpse that fell on the same spot a moment before is not the one looted', async () => {
      const OLD = 0x80006013;
      const t0 = host.objs.get(TARGET)!;
      const { out } = await settle(api, host, hunt(TARGET), 60_000, (t) => {
        if (t === 800) host.add({ guid: OLD, name: 'Corpse of Drudge Slinker', itemType: 0x200, x: t0.x, y: t0.y, z: t0.z });
        if (t === 1000) host.dying.add(TARGET);
        // ACE Creature_Death.cs Die: the corpse once the death motion has played, then the creature goes.
        if (t === 2500) { host.objs.delete(TARGET); host.add({ guid: CORPSE, name: 'Corpse of Drudge Slinker', itemType: 0x200, x: t0.x, y: t0.y, z: t0.z }); }
      });
      expect(out!.message).toMatch(/loot \(corpse #80006003\)/);
      expect(host.sent).not.toContain('use 80006013');
    });

    it('an attack by name takes the live one over a nearer one in its death motion; with only that one, it is dead', async () => {
      host.dying.add(TARGET);
      run(api, host, 100, { physics: false });
      expect(api.attack('Drudge Slinker').message).toMatch(/is dead/);
      host.add({ guid: THIRD, name: 'Drudge Slinker', itemType: 0x10, objectDescFlags: 0x10, x: host.me.x, y: host.me.y + 3, z: host.me.z, level: 5 });
      run(api, host, 100, { physics: false });
      expect(api.attack('Drudge Slinker').ok).toBe(true);
      expect(host.sent.filter((x) => x.startsWith('attack ')).every((x) => x.startsWith('attack 80006005'))).toBe(true);
    });

    it('loot by name, or the nearest, takes the corpse not looted yet over a nearer looted one', async () => {
      const A = 0x80006021, B = 0x80006022;
      const at = (guid: number, dy: number) => host.add({ guid, name: 'Corpse of Drudge Slinker', itemType: 0x200, objectDescFlags: 0x2000, x: host.me.x, y: host.me.y + dy, z: host.me.z });
      host.use = (g: number) => { host.sent.push(`use ${g.toString(16)}`); host.container = { guid: g, items: [] }; return true; };
      const loot = (api.surface() as unknown as { loot: (t: string | null) => Promise<AgentResult> }).loot;
      at(A, 1);
      await settle(api, host, loot('Corpse of Drudge Slinker'), 30_000);
      expect(host.sent).toContain('use 80006021');
      host.container = null;
      at(B, 2.5);
      await settle(api, host, loot('Corpse of Drudge Slinker'), 30_000);
      expect(host.sent).toContain('use 80006022');
      // Both looted: the nearest, as ever.
      host.container = null;
      host.sent.length = 0;
      await settle(api, host, loot(null), 30_000);
      expect(host.sent).toContain('use 80006021');
    });

    it('a second attacker stops it AT ONCE: the attack is broken off, nothing is looted, the answer names it', async () => {
      const { out, took } = await settle(api, host, hunt(TARGET), 60_000, (t) => {
        if (t === 500) hitBy('Drudge Slinker', 5);
        if (t === 1000) hitBy('Brown Armoredillo', 7);
      });
      const r = out!;
      expect(took).toBeLessThanOrEqual(1300);
      expect(host.sent).toContain('cancel');
      expect(r.ok).toBe(false);
      expect(r.message).toMatch(/hunt of Drudge Slinker #80006001 STOPPED, no kill: Brown Armoredillo #80006002 \(1× in 10 s; .*\) attacked you: a second attacker\. The attack was broken off at once; nothing was looted/);
      expect(r.message).toContain('it is still alive');
      expect(host.sent.some((x) => x.startsWith('use ') || x.startsWith('pickup '))).toBe(false);
      // The fight is over: no swing is sent after the stop.
      const swings = host.sent.filter((x) => x.startsWith('attack ')).length;
      host.pending = false;
      run(api, host, 5000, { physics: false });
      expect(host.sent.filter((x) => x.startsWith('attack ')).length).toBe(swings);
    });

    it('health under the mark stops it at once, from the target\'s own blows too', async () => {
      const { out, took } = await settle(api, host, hunt(TARGET, { untilHealth: 0.5 }), 60_000, (t) => {
        if (t === 500) hitBy('Drudge Slinker', 30);
        if (t === 1000) hitBy('Drudge Slinker', 25);
      });
      expect(took).toBeLessThanOrEqual(1300);
      expect(host.sent).toContain('cancel');
      expect(out!.ok).toBe(false);
      expect(out!.message).toMatch(/STOPPED, no kill: your health is 45\/100 \(45%\), below the 50% mark \(until_health\)/);
    });

    it('a second attacker during the loot breaks the loot off; the kill is still said', async () => {
      host.pickUp = (g: number) => { host.sent.push(`pickup ${g.toString(16)}`); return true; }; // never lands: the loot keeps trying
      let killedAt = -1;
      const { out } = await settle(api, host, hunt(TARGET), 60_000, (t) => {
        if (t === 1000) { kill(); killedAt = t; }
        if (killedAt >= 0 && host.sent.some((x) => x.startsWith('use 80006003')) && !host.sent.includes('hit-sent')) { host.sent.push('hit-sent'); hitBy('Brown Armoredillo', 7); }
      });
      const r = out!;
      expect(r.ok).toBe(true);
      expect(r.message).toMatch(/killed Drudge Slinker #80006001.*; STOPPED (during|before) the loot: Brown Armoredillo #80006002 .* attacked you: a second attacker/);
    });

    it('started under the health mark, or with others already on you: no attack is made', async () => {
      host.me.health.current = 40;
      const low = (await settle(api, host, hunt(TARGET), 5000)).out!;
      expect(low.ok).toBe(false);
      expect(low.message).toMatch(/^not hunted: your health is 40\/100 \(40%\), below the 60% mark \(until_health\), so no attack was made\. Heal first/);
      expect(host.sent.filter((x) => x.startsWith('attack '))).toEqual([]);
      host.me.health.current = 100;
      host.add({ guid: THIRD, name: 'Mite Scion', itemType: 0x10, objectDescFlags: 0x10, x: host.me.x - 1.5, y: host.me.y, z: host.me.z, level: 3 });
      run(api, host, 200, { physics: false });
      hitBy('Brown Armoredillo', 1); hitBy('Mite Scion', 1);
      const two = (await settle(api, host, hunt(TARGET), 5000)).out!;
      expect(two.ok).toBe(false);
      expect(two.message).toMatch(/not hunted: .*Brown Armoredillo #80006002.*Mite Scion #80006005.* are attacking you already, and a hunt is one fight: no attack was made/);
      expect(host.sent.filter((x) => x.startsWith('attack '))).toEqual([]);
    });

    it('one other already on you: the attack on the target is broken off at once; hunting THAT one goes ahead', async () => {
      hitBy('Brown Armoredillo', 1);
      const r = (await settle(api, host, hunt(TARGET), 5000)).out!;
      expect(r.ok).toBe(false);
      expect(r.message).toMatch(/not hunted: Brown Armoredillo #80006002 .* is already attacking you, and a hunt is one fight: the attack on Drudge Slinker #80006001 was broken off at once/);
      expect(host.sent).toContain('cancel');
      host.sent.length = 0;
      const { out } = await settle(api, host, hunt(OTHER, { loot: false }), 30_000, (t) => { if (t === 1000) host.dying.add(OTHER); });
      expect(out!.ok).toBe(true);
      expect(out!.message).toMatch(/hunt of Brown Armoredillo #80006002: killed Brown Armoredillo #80006002/);
      expect(out!.message).toContain('not looted (loot=false)');
    });

    it('max_s: the attack is broken off when the time is up', async () => {
      const { out, took } = await settle(api, host, hunt(TARGET, { maxMs: 5000 }), 60_000);
      expect(took).toBeLessThanOrEqual(5400);
      expect(out!.ok).toBe(false);
      expect(out!.message).toMatch(/hunt of Drudge Slinker #80006001 stopped, no kill: 5 s passed \(max_s\)\. The attack was broken off/);
      expect(host.sent).toContain('cancel');
    });

    it('another order during it (a stop) ends the hunt with no kill, and it does not attack again', async () => {
      const { out } = await settle(api, host, hunt(TARGET), 60_000, (t) => { if (t === 1000) api.stopAttacking(); });
      expect(out!.ok).toBe(false);
      expect(out!.message).toMatch(/ended with no kill: the attack on it ended \(another order took its place, or it was stopped\)/);
    });
  });
}

describe('ac_hunt: the tool row', () => {
  it('is in the one table, and its arguments reach the page as hunt options', () => {
    expect(TOOL_BY_NAME.has('ac_hunt')).toBe(true);
    expect(healthMarkArg(0.4)).toBe(0.4);
    expect(healthMarkArg(40)).toBe(0.4);
    expect(healthMarkArg(undefined)).toBeUndefined();
    expect(huntArgs({ power: 0.8, height: 'low', until_health: 50, loot: false, match: 'charm', max_s: 60 })).toEqual({ height: 'low', power: 0.8, untilHealth: 0.5, loot: false, match: 'charm', maxMs: 60_000 });
    expect(huntArgs({})).toEqual({});
  });
});
