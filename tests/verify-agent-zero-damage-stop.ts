/**
 * AGENT.zero-damage-stop (2026-12-20) — end of retail ACE: a mage's ac_cast repeat=true sent seven Flame Bolt III at
 * a fire-immune crystal, each "You singe <target> for 0 points with Flame Bolt III." (one a critical for 0), and ran
 * to max_casts; the call had long answered "still in progress".
 *
 * The lines, per era (each built here by the shipped code or copied from the server's format string):
 * - a weapon hit is the client's own line from the AttackerNotification in every era (CombatDialog
 *   formatAttackerChat / ServerMessageText attackerNotificationLine): "You scratch X for 0 points of slashing damage!";
 * - a spell hit is the server's text: ACE / ClassicACE SpellProjectile.cs "{Critical hit! }{Overpower! }{Sneak
 *   Attack! }You {verb} {target} for {amount} points with {spell}.{critProt}", GDLE and the AC1999 server
 *   WeenieObject.cpp "%sYou %s %s for %d points with %s." (prefix "Sneak Attack! ").
 * Both come for a hit of 0. A resist ("X resists your spell") is another line and never counts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DamageType, combatVerb, combatVerbDamageType, formatAttackerChat } from '@ac/shared';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { parseOwnHitLine, ZeroHitRun, ZERO_HITS_TO_STOP, ZERO_HITS_TO_STOP_ATTACK } from '../packages/renderer/src/agent/ownHitLine.ts';
import type { AgentResult } from '../packages/renderer/src/agent/types.ts';
import { attackerNotificationLine } from '../packages/renderer/src/ui/ServerMessageText.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const CRYSTAL = 0x80000090;

/** The servers' spell hit line (the format strings above). */
const aceSpell = (verb: string, target: string, n: number, spell: string, o: { crit?: boolean; overpower?: boolean; sneak?: boolean; critProt?: boolean } = {}): string =>
  `${o.crit ? 'Critical hit! ' : ''}${o.overpower ? 'Overpower! ' : ''}${o.sneak ? 'Sneak Attack! ' : ''}You ${verb} ${target} for ${n} points with ${spell}.${o.critProt ? ' Your critical hit was avoided with their augmentation!' : ''}`;
const gdleSpell = (verb: string, target: string, n: number, spell: string, sneak = false): string =>
  `${sneak ? 'Sneak Attack! ' : ''}You ${verb} ${target} for ${n} points with ${spell}.`;

describe('your own damage lines, each era\'s shape', () => {
  it('a spell hit: target, damage, spell and the element from the verb the server chose', () => {
    expect(parseOwnHitLine(aceSpell('singe', 'Fire Crystal', 0, 'Flame Bolt III'))).toEqual({ verb: 'singe', target: 'Fire Crystal', damage: 0, spell: 'Flame Bolt III', element: 'fire' });
    expect(parseOwnHitLine(aceSpell('singe', 'Fire Crystal', 0, 'Flame Bolt III', { crit: true }))).toMatchObject({ damage: 0, element: 'fire' });
    expect(parseOwnHitLine(aceSpell('chill', 'Killer Phyntos Swarm', 212, 'Halo of Frost II', { crit: true, overpower: true, sneak: true, critProt: true })))
      .toEqual({ verb: 'chill', target: 'Killer Phyntos Swarm', damage: 212, spell: 'Halo of Frost II', element: 'cold' });
    expect(parseOwnHitLine(gdleSpell('spark', 'Drudge Skulker', 0, 'Shock Wave I', true))).toMatchObject({ damage: 0, spell: 'Shock Wave I', element: 'electrical' });
    expect(parseOwnHitLine(`(magic) ${gdleSpell('blister', 'Olthoi Worker', 1234, 'Acid Stream VI')}`)).toMatchObject({ damage: 1234, element: 'acid' });
    expect(parseOwnHitLine(aceSpell('hit', 'Drudge', 0, 'Odd Bolt'))).toMatchObject({ damage: 0, element: '' });
  });

  it('every verb of the shared table reads back as its own damage type', () => {
    for (const type of [DamageType.Slash, DamageType.Pierce, DamageType.Bludgeon, DamageType.Fire, DamageType.Cold, DamageType.Acid, DamageType.Electric, DamageType.Nether]) {
      for (const severity of [0.6, 0.3, 0.15, 0]) {
        const [base, third] = combatVerb(type, severity);
        expect(combatVerbDamageType(base)).toBe(type);
        expect(combatVerbDamageType(third.toUpperCase())).toBe(type);
      }
    }
    expect(combatVerbDamageType('hit')).toBeNull();
    expect(combatVerbDamageType('heal')).toBeNull();
  });

  it('a weapon hit, as the client builds it in end of retail and in 1999, crit and conditions included', () => {
    const eor = attackerNotificationLine('eor', { name: 'Iron Golem', damageType: DamageType.Slash, severity: 0, damage: 0, critical: true, attackConditions: 0x4 }).text;
    expect(eor).toBe('Critical hit!  Sneak Attack! You scratch Iron Golem for 0 points of slashing damage!');
    expect(parseOwnHitLine(eor)).toEqual({ verb: 'scratch', target: 'Iron Golem', damage: 0, element: 'slashing' });
    const y99 = attackerNotificationLine('ac1999', { name: 'Iron Golem', damageType: DamageType.Pierce, severity: 0.2, damage: 1, critical: false }).text;
    expect(parseOwnHitLine(y99)).toEqual({ verb: 'stab', target: 'Iron Golem', damage: 1, element: 'piercing' });
    expect(parseOwnHitLine(`(combat) ${formatAttackerChat('Drudge Robber', DamageType.Slash | DamageType.Pierce, 0.05, 3, false)}`)).toMatchObject({ damage: 3, element: 'slashing/piercing' });
  });

  it('what is not a hit of yours: a resist, an evade, a hit on you, a restore, a kit, a kill line', () => {
    for (const l of [
      'Fire Crystal resists your spell',
      'Fire Crystal evaded your attack.',
      'Drudge Skulker singes you for 0 points with Flame Bolt I.',
      'Drudge Skulker scratches your chest for 4 points of slashing damage!',
      'You restore 12 points of health.',
      'You heal yourself for 14 health points with Plain Healing Kit.',
      'You cast Flame Bolt III',
      'Your flames consume Fire Crystal\'s mortal remains!',
      '[Fellowship] Someone says, "You singe it for 0 points with Flame Bolt III."',
    ]) expect(parseOwnHitLine(l), l).toBeNull();
  });

  it('zeros count only in a row: any damage starts again', () => {
    const z = new ZeroHitRun();
    const hit = (n: number): void => z.note(parseOwnHitLine(aceSpell('singe', 'Fire Crystal', n, 'Flame Bolt III'))!);
    hit(0); hit(5); hit(0);
    expect(z.run).toBe(1);
    hit(0);
    expect(z).toMatchObject({ run: 2, damaging: 1, element: 'fire' });
    hit(1);
    expect(z.run).toBe(0);
  });
});

describe('ac_cast repeat=true at a target that takes no damage', () => {
  let host: FakeHost;
  let api: AgentApi;
  let reply: (n: number) => void;
  let castsSent: number;

  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    const t0 = Date.now();
    host.now = () => Date.now() - t0;
    api = new AgentApi(host);
    host.spells = () => [{ id: 81, name: 'Flame Bolt III', school: 'War', level: 3, projectile: true, range: 30 }];
    (host as unknown as { spellTableData: () => unknown }).spellTableData = () => ({
      spells: new Map([[81, { name: 'Flame Bolt III', desc: '', category: 0, school: 1, bitfield: 0, power: 100, baseMana: 10 }]]),
    });
    (host as unknown as { lineOfFire: (g: number) => { dist: number; blockedAt: number | null } }).lineOfFire = () => ({ dist: 8, blockedAt: null });
    host.add({ guid: CRYSTAL, name: 'Fire Crystal', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 28 });
    host.me.mana = { current: 400, max: 400 };
    castsSent = 0;
    reply = () => { host.me.mana.current -= 10; api.pushChat(aceSpell('singe', 'Fire Crystal', 0, 'Flame Bolt III'), 0x16); };
    host.cast = (id: number, t: number | null) => {
      host.sent.push(`cast ${id} ${t === null ? 'self' : t.toString(16)}`);
      const n = ++castsSent;
      setTimeout(() => reply(n), 600);
      return true;
    };
  });
  afterEach(() => vi.useRealTimers());

  async function settle(p: Promise<AgentResult>, ms = 120_000): Promise<AgentResult> {
    let out: AgentResult | undefined;
    void p.then((r) => { out = r; });
    for (let t = 0; t < ms && out === undefined; t += 200) await vi.advanceTimersByTimeAsync(200);
    if (!out) throw new Error('repeat never answered');
    return out;
  }

  it('two hits for 0 end it, naming the element, and the end is a task-done event an ac_wait hears', async () => {
    reply = (n) => { host.me.mana.current -= 10; api.pushChat(aceSpell('singe', 'Fire Crystal', 0, 'Flame Bolt III', { crit: n === 2 }), 0x16); };
    const r = await settle(api.cast('Flame Bolt III', 'Fire Crystal', { repeat: true }));
    expect(castsSent).toBe(ZERO_HITS_TO_STOP);
    expect(r.message.split('\n')[0]).toBe('cast Flame Bolt III at Fire Crystal 2 times (repeat); stopped: Fire Crystal takes no damage from fire (2 hits for 0 with Flame Bolt III): try another element');
    expect(r.message).toContain('0 damage in 2 hits');
    const done = api.eventsSince().filter((e) => e.type === 'task-done');
    expect(done.at(-1)?.text).toMatch(/^casting Flame Bolt III at Fire Crystal \(repeat\): .*takes no damage from fire \(2 hits for 0 with Flame Bolt III\): try another element/);
  });

  it('the GDLE family\'s line ends it the same', async () => {
    reply = () => { host.me.mana.current -= 10; api.pushChat(gdleSpell('singe', 'Fire Crystal', 0, 'Flame Bolt III'), 0x7); };
    const r = await settle(api.cast('Flame Bolt III', 'Fire Crystal', { repeat: true }));
    expect(castsSent).toBe(2);
    expect(r.message).toMatch(/stopped: Fire Crystal takes no damage from fire \(2 hits for 0/);
  });

  it('the other way: a 0 among real hits does not end it, and a resist is no hit for 0', async () => {
    const dmg = [0, 7, 0, 9, 0];
    reply = (n) => {
      host.me.mana.current -= 10;
      if (n === 6 || n === 7) { api.pushChat('Fire Crystal resists your spell', 0x7); return; }
      if (n > 7) { host.dying.add(CRYSTAL); api.pushChat('You killed Fire Crystal!', 0x16); return; }
      api.pushChat(aceSpell(dmg[n - 1] ? 'scorch' : 'singe', 'Fire Crystal', dmg[n - 1], 'Flame Bolt III'), 0x16);
    };
    const r = await settle(api.cast('Flame Bolt III', 'Fire Crystal', { repeat: true }));
    // 0, 7, 0, 9, 0, resist, resist, kill: never two zeros running (the resists neither count nor hide the zero before them
    // from a later one, but no later one came).
    expect(castsSent).toBe(8);
    expect(r.message).toMatch(/stopped: Fire Crystal died/);
    expect(r.message).not.toMatch(/takes no damage/);
  });

  it('a zero, a resist, then a zero is two landed hits for 0', async () => {
    reply = (n) => {
      host.me.mana.current -= 10;
      api.pushChat(n === 2 ? 'Fire Crystal resists your spell' : aceSpell('singe', 'Fire Crystal', 0, 'Flame Bolt III'), n === 2 ? 0x7 : 0x16);
    };
    const r = await settle(api.cast('Flame Bolt III', 'Fire Crystal', { repeat: true }));
    expect(castsSent).toBe(3);
    expect(r.message).toMatch(/takes no damage from fire \(2 hits for 0/);
  });

  it('a hit for 0 on something else (a ring\'s other target) is not the target\'s', async () => {
    reply = (n) => {
      host.me.mana.current -= 10;
      if (n > 3) { host.dying.add(CRYSTAL); api.pushChat('You killed Fire Crystal!', 0x16); return; }
      api.pushChat(aceSpell('singe', 'Lava Golem', 0, 'Flame Bolt III'), 0x16);
      api.pushChat(aceSpell('scorch', 'Fire Crystal', 4, 'Flame Bolt III'), 0x16);
    };
    const r = await settle(api.cast('Flame Bolt III', 'Fire Crystal', { repeat: true }));
    expect(castsSent).toBe(4);
    expect(r.message).not.toMatch(/takes no damage/);
  });
});

describe('ac_attack at a target your weapon does nothing to', () => {
  let host: FakeHost;
  let api: AgentApi;
  const GOLEM = 0x80005001;
  const zeroHit = (rule: 'eor' | 'ac1999' = 'eor'): void => {
    const l = attackerNotificationLine(rule, { name: 'Iron Golem', damageType: DamageType.Slash, severity: 0, damage: 0, critical: false });
    api.pushChat(l.text, l.type);
  };
  const realHit = (n: number): void => { api.pushChat(formatAttackerChat('Iron Golem', DamageType.Slash, 0.05, n, false), 0x16); };
  const notes = (): string[] => api.eventsSince().filter((e) => e.type === 'chat' && /\[Agent\].*does no damage/.test(e.text)).map((e) => e.text);
  const lost = (): string[] => api.eventsSince().filter((e) => e.type === 'target-lost').map((e) => e.text);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    host = new FakeHost();
    api = new AgentApi(host);
    host.me.combatMode = 'melee';
    host.add({ guid: GOLEM, name: 'Iron Golem', itemType: 0x10, objectDescFlags: 0x10, x: host.me.x, y: host.me.y + 1.5, z: host.me.z, level: 6 });
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('two hits for 0 are said once and the attack goes on; four with none for more end it', () => {
    expect(api.attack(GOLEM).ok).toBe(true);
    zeroHit(); run(api, host, 300, { physics: false });
    expect(notes()).toEqual([]);
    zeroHit(); run(api, host, 300, { physics: false });
    expect(notes()).toHaveLength(1);
    expect(notes()[0]).toMatch(/your slashing damage does no damage to Iron Golem \(2 hits in a row for 0; the attack ends at 4 if none does any\): another damage type may get through/);
    expect(api.snapshot({ max: 0 }).me?.task).toMatch(/attacking Iron Golem/);
    zeroHit(); run(api, host, 300, { physics: false });
    expect(notes()).toHaveLength(1);
    expect(lost()).toEqual([]);
    zeroHit(); run(api, host, 300, { physics: false });
    expect(ZERO_HITS_TO_STOP_ATTACK).toBe(4);
    expect(lost().at(-1)).toMatch(/^Iron Golem #80005001: your slashing damage does no damage to Iron Golem \(4 hits for 0, none for more\)/);
    expect(host.sent).toContain('cancel');
    expect(api.snapshot({ max: 0 }).me?.task).toBeNull();
    const done = api.eventsSince().filter((e) => e.type === 'task-done').at(-1)!;
    expect(done.text).toMatch(/attacking Iron Golem: your slashing damage does no damage to Iron Golem: 4 hits in a row landed for 0 and none did any, so this attack can never kill it\. The attack stopped/);
  });

  it('the 1999 client\'s line counts the same', () => {
    expect(api.attack(GOLEM).ok).toBe(true);
    for (let i = 0; i < 4; i++) { zeroHit('ac1999'); run(api, host, 300, { physics: false }); }
    expect(lost().at(-1)).toMatch(/does no damage to Iron Golem \(4 hits for 0/);
  });

  it('the other way: zeros among real hits (heavy armour) never end it, and one real hit starts the count again', () => {
    expect(api.attack(GOLEM).ok).toBe(true);
    for (const n of [0, 2, 0, 0, 0, 0, 0, 1, 0]) { if (n) realHit(n); else zeroHit(); run(api, host, 300, { physics: false }); }
    expect(lost()).toEqual([]);
    expect(api.snapshot({ max: 0 }).me?.task).toMatch(/attacking Iron Golem/);
    // Said when the run reached two, and again at four (a run of five after a real hit): armour, not immunity.
    expect(notes()).toHaveLength(2);
    expect(notes()[1]).toMatch(/4 hits in a row for 0, after 1 that did some: its armour is taking these, not immunity/);
  });

  it('a namesake\'s or another creature\'s hit for 0, its evades and its blows on you count for nothing', () => {
    expect(api.attack(GOLEM).ok).toBe(true);
    for (let i = 0; i < 5; i++) {
      api.pushChat(formatAttackerChat('Iron Golem Guard', DamageType.Slash, 0, 0, false), 0x16);
      api.pushChat('Iron Golem evaded your attack.', 0x16);
      api.pushChat('Iron Golem scratches your chest for 0 points of slashing damage!', 0x15);
      run(api, host, 300, { physics: false });
    }
    expect(notes()).toEqual([]);
    expect(lost()).toEqual([]);
  });
});
