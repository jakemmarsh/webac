/**
 * AGENT.attacked-on-answers (2026-12-19). An AC1999 archer killed its target with one arrow while another monster hit
 * it four times; health went 33 → 8 across a loot and a walk, and the first word of it was the walk's "losing health".
 *
 * - Every action's answer ({ ok, message } leaving the tool surface) leads with the attacks at you since the last
 *   answer: how many, the damage by attacker, health now, who is on you. Said once; a later ac_wait types=attacked
 *   still gets the events.
 * - A loot, pick-up, give or trade begun with something on you says so first, and still goes ahead.
 * - A walk stops at the first damaging hit, naming the attacker and your health, and no longer "goes round" a monster
 *   that is attacking you.
 * - A kill with no hit line of yours (one blow) still carries the fight summary, with the hits on you.
 *
 * The combat lines are the shipped formatters' (both eras' channels), driven through the real AgentApi surface.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import type { AgentEvent, AgentItem, AgentResult } from '../packages/renderer/src/agent/types.ts';
import { defenderNotificationLine, evasionDefenderLine, type HitLineText } from '../packages/renderer/src/ui/ServerMessageText.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const TARGET = 0x80006001, ARMA = 0x80006002, APPLE = 0x80006003;
type Surface = {
  attack: (t: unknown, o?: unknown) => AgentResult; combatMode: (m: string) => AgentResult; pickUp: (t: unknown) => Promise<AgentResult>;
  walkTo: (t: unknown, o?: unknown) => Promise<AgentResult>; wait: (f?: unknown, ms?: number) => Promise<AgentEvent[]>; observe: () => unknown;
};

async function settle<T>(api: AgentApi, host: FakeHost, p: Promise<T>, ms: number, each?: () => void): Promise<T | null> {
  let out: T | null = null;
  let done = false;
  void p.then((x) => { out = x; done = true; });
  for (let t = 0; t < ms && !done; t += 100) { each?.(); run(api, host, 100); await Promise.resolve(); await Promise.resolve(); }
  return out;
}

for (const era of ['ac1999', 'eor'] as HitLineText[]) {
  describe(`${era}: hits taken between calls`, () => {
    let host: FakeHost;
    let api: AgentApi;
    let s: Surface;
    const hit = (damage: number): void => {
      const l = defenderNotificationLine(era, { name: 'Brown Armoredillo', damageType: 2, severity: 0.2, damage, critical: false, bodyPart: 3 });
      api.pushChat(l.text, l.type);
      host.me.health.current -= damage;
    };
    beforeEach(() => {
      vi.useFakeTimers();
      vi.spyOn(console, 'log').mockImplementation(() => {});
      host = new FakeHost();
      host.me.health = { current: 37, max: 37 };
      api = new AgentApi(host);
      s = api.surface() as unknown as Surface;
      host.add({ guid: TARGET, name: 'Drudge Slinker', itemType: 0x10, objectDescFlags: 0x10, x: host.me.x, y: host.me.y + 3, z: host.me.z, level: 5 });
      host.add({ guid: ARMA, name: 'Brown Armoredillo', itemType: 0x10, objectDescFlags: 0x10, x: host.me.x + 1.5, y: host.me.y, z: host.me.z, level: 5 });
    });
    afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

    it('a one-blow kill carries the summary and the next=true pick; the next answer leads with the hits, once; a wait for attacked still gets them', async () => {
      s.observe();
      expect(s.attack(TARGET, { next: true }).message).not.toMatch(/ATTACKED since/);
      run(api, host, 500, { physics: false });
      hit(8); hit(9);
      host.dying.add(TARGET);
      const died = (await settle(api, host, s.wait({ types: ['target-died'] }, 5000), 2000))!;
      const text = died.find((e) => e.type === 'target-died')!.text;
      expect(text).toMatch(/Drudge Slinker #80006001 died \[fight: no hit line of yours before it died \(a kill in one blow sends none\), hits on you meanwhile: 2 for 17 \(Brown Armoredillo 2 for 17\), now HP 20\/37/);
      expect(text).toMatch(/next=true: attacking Brown Armoredillo #80006002 now \(on you/);
      expect(text).not.toMatch(/nothing else is on you/);
      hit(8); hit(4);
      const r = s.combatMode('peace');
      expect(r.message.split('\n')[0]).toBe('ATTACKED since your last call\'s answer: 4 attacks at you, hits 4 for 29 (Brown Armoredillo 4 for 29); health now 8/37 (22%); 1 attacking you: Brown Armoredillo #80006002 (4× in 10 s)');
      // Said once.
      expect(s.combatMode('peace').message).not.toMatch(/ATTACKED since/);
      // Nothing taken from a wait that asks for them.
      const evs = (await settle(api, host, s.wait({ types: ['attacked'] }, 5000), 1000))!;
      expect(evs.filter((e) => e.type === 'attacked')).toHaveLength(4);
      // That wait told them; only what comes after it leads the next answer.
      hit(1);
      expect(s.combatMode('peace').message.split('\n')[0]).toMatch(/^ATTACKED since your last call's answer: 1 attack at you, hits 1 for 1 \(Brown Armoredillo 1 for 1\); health now 7\/37/);
    });

    it('attacks that did no damage are said as such; an observe counts as told', () => {
      s.combatMode('peace');
      const e = evasionDefenderLine('Brown Armoredillo', era);
      api.pushChat(e.text, e.type);
      expect(s.combatMode('peace').message.split('\n')[0]).toMatch(/^ATTACKED since your last call's answer: 1 attack at you, none did damage; health now 37\/37 \(100%\); 1 attacking you: Brown Armoredillo/);
      hit(5);
      s.observe();
      expect(s.combatMode('peace').message).not.toMatch(/ATTACKED since/);
    });

    it('a pick-up begun with something on you says so first and still picks it up; with nothing on you the answer is as it was', async () => {
      host.add({ guid: APPLE, name: 'Apple', itemType: 0x20, objectDescFlags: 0, x: host.me.x, y: host.me.y + 1, z: host.me.z });
      host.pickUp = (g) => { host.sent.push(`pickup ${g.toString(16)}`); host.objs.delete(g); host.inv = [...host.inv, { guid: g, name: 'Apple', where: 'main pack' } as AgentItem]; return true; };
      hit(8);
      const r = (await settle(api, host, s.pickUp(APPLE), 30_000))!;
      expect(r.ok, r.message).toBe(true);
      expect(host.sent).toContain(`pickup ${APPLE.toString(16)}`);
      const lines = r.message.split('\n');
      expect(lines[0]).toMatch(/^ATTACKED since your last call's answer: 1 attack at you, hits 1 for 8/);
      expect(lines[1]).toMatch(/^UNDER ATTACK when this began \(it went ahead\): 1 attacking you: Brown Armoredillo #80006002 \(1× in 10 s\), health 29\/37\. Fight back/);
      // Nothing on you (the attacker's lines are over 10 s old): no line.
      run(api, host, 12_000, { physics: false });
      host.inv = [];
      host.add({ guid: APPLE, name: 'Apple', itemType: 0x20, objectDescFlags: 0, x: host.me.x, y: host.me.y + 1, z: host.me.z });
      expect((await settle(api, host, s.pickUp(APPLE), 30_000))!.message).not.toMatch(/UNDER ATTACK|ATTACKED since/);
    });

    it('a walk stops at the first damaging hit unless its way leads away from the attacker; the stop names it and your health', async () => {
      // The attacker stands where the walk goes: not a way out.
      host.objs.get(ARMA)!.y = host.me.y + 40; host.objs.get(ARMA)!.x = host.me.x;
      const t0 = host.t;
      let struck = false;
      const r = (await settle(api, host, s.walkTo('120m north', { timeoutMs: 300_000, avoidMonsters: false, stopOnAggro: true }), 120_000, () => {
        if (!struck && host.t - t0 > 1000) { struck = true; hit(9); }
      }))!;
      expect(r.ok).toBe(false);
      expect(r.message).toMatch(/^stopped [\d.]+ m short: you're under attack \(Brown Armoredillo .* for 9 points.*; health 28\/37\)/);
      expect(host.t - t0).toBeLessThan(4000);
    });

    it('a walk begun after hits leads with them (what its own answer does not say); one attacking you is not "gone round"', async () => {
      hit(2);
      const r = (await settle(api, host, s.walkTo('60m north', { timeoutMs: 300_000 }), 120_000))!;
      expect(r.message.split('\n')[0]).toMatch(/^ATTACKED since your last call's answer: 1 attack at you, hits 1 for 2 \(Brown Armoredillo 1 for 2\); health now 35\/37/);
      expect(s.combatMode('peace').message).not.toMatch(/ATTACKED since/);
    });

    it('the route goes round an idle monster in the way, but not round one that is attacking you', async () => {
      host.wall = () => false; // open ground
      host.objs.delete(TARGET);
      host.me.x = 80; host.me.y = 20;
      host.add({ guid: 0x80006070, name: 'Far Post', x: 80, y: 70 });
      const arma = host.objs.get(ARMA)!;
      arma.x = 80; arma.y = 45; arma.level = 12; // on the straight line
      // Idle: kept clear of, and the answer says so (the control: this is what the attacker must not get).
      let closest = Infinity;
      const near = (): void => { closest = Math.min(closest, Math.hypot(host.me.x - arma.x, host.me.y - arma.y)); };
      const idle = (await settle(api, host, s.walkTo('Far Post', { stopOnAggro: false }), 60_000, near))!;
      expect(idle.message, idle.message).toMatch(/went round Brown Armoredillo L12, keeping 10\+ m clear/);
      expect(closest).toBeGreaterThan(9.4);
      // The same walk with it attacking you: it hit from beside you a moment ago and stands in the way again.
      host.me.x = 80; host.me.y = 20; closest = Infinity;
      arma.y = 21.5;
      hit(2);
      arma.y = 45;
      const on = (await settle(api, host, s.walkTo('Far Post', { stopOnAggro: false }), 60_000, near))!;
      expect(on.message, on.message).not.toMatch(/round Brown Armoredillo/);
      expect(closest).toBeLessThan(1.5);
    });

    it('flee=true walks on through the hits (the opposite failure)', async () => {
      const t0 = host.t;
      let struck = false;
      const r = (await settle(api, host, s.walkTo('60m north', { timeoutMs: 300_000, flee: true }), 120_000, () => {
        if (!struck && host.t - t0 > 2000) { struck = true; hit(3); }
      }))!;
      expect(r.message).not.toMatch(/stopped [\d.]+ m short: you're under attack/);
      expect(r.ok, r.message).toBe(true);
    });
  });
}
