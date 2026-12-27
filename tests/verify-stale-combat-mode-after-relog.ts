/**
 * BUG.stale-combat-mode-after-relog + AGENT.cast-reports-landed-unconfirmed (2026-12-21, local ACE, end of retail).
 *
 * A character in magic stance logged out to character select and entered again in the same page: the client still said
 * "mode magic", the server had the new login in NonCombat (every server starts one there, and ACE / GDLE don't say so),
 * and ACE dropped every cast with a bare UseDone. `ac_cast spells=` then answered "cast 7 of 7 on yourself: 7 landed",
 * a bolt at a creature 1 m off answered "a wall or door between you", and observe listed the login's enchantments as
 * just landed.
 *
 *  1. The session start is retail's ClientCombatSystem::Begin @ 0056a460 (run by OnEndCharacterSession @ 0056af30):
 *     NonCombat, no pending mode; the last session's unanswered change and its server mode are forgotten
 *     (beginCombatSession, called from main.ts teardownWorldState). A mode the server does send afterwards is followed.
 *  2. The values a PlayerDescription seeds only when it carries them go back to a new page's
 *     (PlayerState.endCharacterSession).
 *  3. A cast the server showed no sign of is "not cast: the server did not cast it", never landed and never a miss.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CombatMode, PropertyInt } from '@ac/shared';
import {
  PendingCombatMode, UnconfirmedCombatMode, beginCombatSession, followModeRefusal, castOnceMagicTaken, combatModeOfStance, MODE_REFUSED_ERROR,
} from '../packages/renderer/src/controllers/CombatModeChange.ts';
import { CombatController } from '../packages/renderer/src/controllers/CombatController.ts';
import { PlayerState } from '../packages/renderer/src/player/PlayerState.ts';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import type { AgentResult, AgentSpell } from '../packages/renderer/src/agent/types.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

/** The client's combat-mode state as main.ts holds it, over the real controller and trackers. */
function client() {
  const controller = new CombatController();
  const hud = { combatMode: CombatMode.NonCombat as CombatMode };
  const pending = new PendingCombatMode();
  const unconfirmed = new UnconfirmedCombatMode();
  const st = { serverMode: undefined as string | undefined };
  const setMode = (mode: CombatMode): void => { controller.setCombatMode(mode); hud.combatMode = mode; };
  /** sendChangeCombatMode's commit: the client takes the mode as it asks. */
  const ask = (mode: CombatMode, now: number): void => { unconfirmed.sent(controller.mode, 0, mode, now); setMode(mode); };
  const endSession = (): void => beginCombatSession({ setMode, pending, unconfirmed, forgetServerMode: () => { st.serverMode = undefined; } });
  return { controller, hud, pending, unconfirmed, st, setMode, ask, endSession };
}

describe('1. a character session starts in NonCombat (ClientCombatSystem::Begin @ 0056a460)', () => {
  it('magic stance, logout, enter again: the mode is peace, as the server has it (ACE and GDLE send no CombatMode with the login)', () => {
    const c = client();
    c.ask(CombatMode.Magic, 1000);
    c.unconfirmed.serverMode(); // ACE's CombatMode int: taken
    c.st.serverMode = 'magic';
    expect(c.controller.mode).toBe(CombatMode.Magic);
    c.endSession();
    expect(c.controller.mode).toBe(CombatMode.NonCombat);
    expect(c.hud.combatMode).toBe(CombatMode.NonCombat);
    expect(c.controller.isInCombat).toBe(false);
    expect(c.st.serverMode).toBeUndefined();
  });

  it('a mode change parked for a ready position is not sent into the next session', () => {
    const c = client();
    expect(c.pending.request(CombatMode.Magic, false)).toBe(false);
    c.endSession();
    expect(c.pending.poll(true)).toBe(CombatMode.Undef);
  });

  it('a change the ended session never answered is not "refused" by the next session\'s ActionCancelled (GDLE / AC1999)', () => {
    const c = client();
    c.setMode(CombatMode.Melee);
    c.ask(CombatMode.Magic, 1000);
    c.endSession();
    // The next session, inside the old change's 3 s window: an ActionCancelled is about something else.
    const put: CombatMode[] = [];
    expect(followModeRefusal(c.unconfirmed, MODE_REFUSED_ERROR, 1500, { setMode: (m) => put.push(m), stance: () => 0, setStance: () => {} })).toBe(false);
    expect(put).toEqual([]);
    expect(c.controller.mode).toBe(CombatMode.NonCombat);
    expect(c.unconfirmed.waiting).toBeNull();
  });

  it('the first cast of the new session asks for magic again and waits for the server (it was sent straight out, into NonCombat)', () => {
    const c = client();
    c.ask(CombatMode.Magic, 0);
    c.unconfirmed.serverMode();
    c.endSession();
    // main.ts sendCastSpellAction: not in magic → ask, and cast once the server has taken it.
    expect(c.controller.mode).not.toBe(CombatMode.Magic);
    c.ask(CombatMode.Magic, 5000);
    const log: string[] = [];
    const later: Array<() => void> = [];
    castOnceMagicTaken({ mode: () => c.controller.mode, waiting: () => c.unconfirmed.waiting, schedule: (fn) => { later.push(fn); }, cast: () => log.push('cast'), suppressed: () => log.push('suppressed') }, 500);
    expect(log).toEqual([]); // waiting on the server
    c.unconfirmed.stance(combatModeOfStance(0x80000049)); // the server's movement in the magic stance
    later.shift()!();
    expect(log).toEqual(['cast']);
  });

  it('a server that does say the mode after the reset is followed (AC1999 sends COMBAT_MODE_INT with the login; any CombatMode int; a stance)', () => {
    const c = client();
    c.ask(CombatMode.Magic, 0);
    c.endSession();
    // The login's own CombatMode (main.ts onPlayerDescription's "if present" seed) lands on the reset state.
    c.unconfirmed.serverMode();
    c.setMode(CombatMode.Melee);
    expect(c.controller.mode).toBe(CombatMode.Melee);
    expect(c.hud.combatMode).toBe(CombatMode.Melee);
  });

  it('idempotent, and nothing to reset on a new page', () => {
    const c = client();
    c.endSession();
    c.endSession();
    expect(c.controller.mode).toBe(CombatMode.NonCombat);
    expect(c.pending.pending).toBe(CombatMode.Undef);
    expect(c.unconfirmed.waiting).toBeNull();
  });

  it('within a session nothing changed: a refused change still goes back to the kept mode (GDLE / AC1999), ACE\'s int still confirms', () => {
    const c = client();
    c.setMode(CombatMode.Melee);
    c.ask(CombatMode.Magic, 1000);
    expect(c.unconfirmed.waiting).toBe(CombatMode.Magic);
    expect(followModeRefusal(c.unconfirmed, MODE_REFUSED_ERROR, 1400, { setMode: c.setMode, stance: () => 0, setStance: () => {} })).toBe(true);
    expect(c.controller.mode).toBe(CombatMode.Melee);
    c.ask(CombatMode.Magic, 2000);
    c.unconfirmed.serverMode();
    expect(c.unconfirmed.waiting).toBeNull();
    expect(c.controller.mode).toBe(CombatMode.Magic);
  });
});

describe('2. the next character never keeps the last one\'s login-seeded values (PlayerState.endCharacterSession)', () => {
  it('augmentations, Enlightenment and luminance ratings leave the stat math; scalars go back to a new page\'s', () => {
    const p = new PlayerState();
    const fresh = new PlayerState();
    const mods0 = JSON.stringify(p.statMods);
    // Character A's login: properties a new character does not have, so its PlayerDescription sends none of them.
    for (const [k, v] of [[PropertyInt.Enlightenment, 3], [PropertyInt.GearMaxHealth, 20], [PropertyInt.LumAugAllSkills, 10], [PropertyInt.LumAugVitality, 5]] as const) p.applyServerIntProp(k, v);
    p.enlightenment = 3; p.gearMaxHealth = 20; p.lumAugAllSkills = 10; p.lumAugVitality = 5;
    p.coinValue = 12345; p.numDeaths = 7; p.societyRankCelhan = 501; p.allegianceRank = 4; p.patronGuid = 0x50000001;
    p.allegianceGuid = 0x50000002; p.availableLuminance = 1000n; p.isAdvocate = true; p.containersCapacity = 9; p.combatTableId = 0x30000001;
    expect(JSON.stringify(p.statMods)).not.toBe(mods0);
    p.endCharacterSession();
    expect(JSON.stringify(p.statMods)).toBe(mods0);
    expect(p.serverIntProps.size).toBe(0);
    for (const k of PlayerState.SESSION_SEEDED) expect(p[k], k).toBe(fresh[k]);
    expect(p.containersCapacity).toBe(7);
  });

  it('what the session end does not own is untouched (identity, vitals, skills, inventory are reset or refilled elsewhere)', () => {
    const p = new PlayerState();
    p.name = 'Keeps'; p.level = 12; p.setupId = 0x02000001;
    p.endCharacterSession();
    expect(p.name).toBe('Keeps');
    expect(p.level).toBe(12);
    expect(p.setupId).toBe(0x02000001);
  });
});

describe('3. a cast counts only on the server\'s word', () => {
  const DRUDGE = 0x80000080;
  let host: FakeHost;
  let api: AgentApi;
  /** What the server does with cast number n (from 1) of spell `id`; nothing by default: it drops the request. */
  let server: (id: number, t: number | null, n: number) => void;
  const SPELLS: Array<AgentSpell & { mana: number }> = [
    { id: 1, name: 'Strength Self I', school: 'Creature', level: 1, self: true, mana: 10 },
    { id: 2, name: 'Armor Self I', school: 'Life', level: 1, self: true, mana: 10 },
    { id: 3, name: 'Invulnerability Self I', school: 'Creature', level: 1, self: true, mana: 10 },
    { id: 4, name: 'Coordination Self I', school: 'Creature', level: 1, self: true, mana: 10 },
    { id: 27, name: 'Flame Bolt I', school: 'War', level: 1, projectile: true, range: 20, mana: 10 },
  ];
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    host = new FakeHost();
    const t0 = Date.now();
    host.now = () => Date.now() - t0;
    host.me.mana = { current: 100, max: 100 };
    // After the relog: the client still shows magic.
    host.me = { ...host.me, combatMode: 'magic' };
    host.spells = () => SPELLS.map(({ mana: _m, ...s }) => s);
    (host as unknown as { spellTableData: () => unknown }).spellTableData = () => ({ spells: new Map(SPELLS.map((s) => [s.id, { name: s.name, desc: '', category: 0, school: 0, bitfield: 0, power: 1, baseMana: s.mana }])) });
    (host as unknown as { lineOfFire: () => unknown }).lineOfFire = () => ({ dist: 1, blockedAt: null });
    server = () => {};
    let n = 0;
    host.cast = (id, t) => {
      host.sent.push(`cast ${id} ${t === null ? 'self' : t.toString(16)}`);
      const k = ++n;
      setTimeout(() => server(id, t, k), 300);
      return true;
    };
    api = new AgentApi(host);
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
  const settle = async (p: Promise<AgentResult>, ms = 120_000): Promise<AgentResult> => {
    let out: AgentResult | undefined;
    void p.then((r) => { out = r; });
    for (let t = 0; t < ms && out === undefined; t += 200) await vi.advanceTimersByTimeAsync(200);
    if (!out) throw new Error('never answered');
    return out;
  };
  const cast = (id: number): { ok: boolean; name: string } => ({ ok: true, name: SPELLS.find((s) => s.id === id)!.name });

  it('a list the server drops: nothing landed, said as "the server did not cast it", stopped after two (it was "4 of 4 … 4 landed")', async () => {
    // A monster swings at the mage meanwhile: lines about what hit YOU are no sign of the cast.
    host.add({ guid: DRUDGE, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 81, y: 20, seeks: { guid: host.me.guid, kind: 'stick' } });
    api.pushChat('Drudge Skulker scratches your chest for 3 points of slashing damage!', 0x15);
    server = () => api.pushChat('Drudge Skulker scratches your chest for 3 points of slashing damage!', 0x15);
    const r = await settle(api.castList(['Strength Self I', 'Armor Self I', 'Invulnerability Self I', 'Coordination Self I'], 'self'));
    expect(r.ok).toBe(false);
    const lines = r.message.split('\n');
    expect(lines[0]).toMatch(/^cast 2 of 4 on yourself: 0 landed, 2 didn't; stopped: the server cast neither of the last two .*\(2 not cast: Invulnerability Self I, Coordination Self I\)/);
    expect(r.message).not.toMatch(/^ {2}landed:/m);
    expect(r.message).toMatch(/didn't: Strength Self I: not cast: the server did not cast it \(no spell words, no mana spent, no reply\)/);
    expect(r.message).toMatch(/does not have you in magic mode/);
    // Magic mode was asked for again, so the next cast finds the server there.
    expect(host.sent.filter((x) => x === 'mode magic').length).toBeGreaterThan(0);
  });

  it('the server\'s own mode, when the host knows it, is named, and the cast asks for magic again before it goes out', async () => {
    host.me = { ...host.me, serverMode: 'peace' };
    // The server takes the second request: its stance says magic 400 ms on, and it casts.
    const setMode = host.setCombatMode;
    host.setCombatMode = (m: string) => { setMode(m); setTimeout(() => { host.me = { ...host.me, serverMode: 'magic' }; }, 400); };
    server = (id) => { host.me.mana.current -= 10; api.pushChat(`You cast ${cast(id).name} on yourself`, 0x11); };
    const r = await settle(api.cast('Strength Self I', 'self'));
    expect(host.sent.indexOf('mode magic')).toBeGreaterThanOrEqual(0);
    expect(host.sent.indexOf('mode magic')).toBeLessThan(host.sent.indexOf('cast 1 self'));
    expect(r.ok).toBe(true);
    expect(r.message).toMatch(/^casting Strength Self I on yourself\n {2}You cast Strength Self I on yourself/);
  });

  it('a server that stays out of magic: the answer names its mode and that the two were out of step', async () => {
    host.me = { ...host.me, serverMode: 'peace' };
    const r = await settle(api.cast('Strength Self I', 'self'));
    expect(r.ok).toBe(false);
    expect(r.serverSilent).toBe(true);
    expect(r.message).toMatch(/^Strength Self I not cast: the server did not cast it \(no spell words, no mana spent, no reply\): the server has you in peace mode, not magic \(your client showed magic: the two were out of step\)/);
  });

  it('a host that knows no server mode, or a server in magic: no extra mode request before the cast', async () => {
    server = (id) => { api.pushChat('You say, "Zojak"', 0x11); api.pushChat(`You cast ${cast(id).name} on yourself`, 0x11); };
    await settle(api.cast('Strength Self I', 'self'));
    host.me = { ...host.me, serverMode: 'magic' };
    await settle(api.cast('Armor Self I', 'self'));
    expect(host.sent.filter((x) => x.startsWith('mode '))).toEqual([]);
  });

  it('a bolt the server never cast, 1 m from a creature clawing you: not cast, never "a wall or door" (single cast and repeat)', async () => {
    host.add({ guid: DRUDGE, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 81, y: 20, seeks: { guid: host.me.guid, kind: 'stick' } });
    // The client's own "Casting …" line and the creature's blows: neither is the server casting it.
    server = () => { api.pushChat('Casting Flame Bolt I', 0x1a); api.pushChat('Drudge Skulker scratches your chest for 3 points of slashing damage!', 0x15); };
    const one = await settle(api.cast('Flame Bolt I', DRUDGE));
    expect(one.ok).toBe(false);
    expect(one.message.split('\n')[0]).toMatch(/^Flame Bolt I not cast at Drudge Skulker: the server did not cast it/);
    expect(one.message).not.toMatch(/wall or door|no hit seen|close enough to claw/);
    const rep = await settle(api.cast('Flame Bolt I', DRUDGE, { repeat: true }));
    expect(rep.message).toMatch(/stopped: the server cast neither of the last 2: the server did not cast it/);
    expect(rep.message).not.toMatch(/wall or door|no hit seen|close enough to claw/);
  });

  it('a bolt that did go out (its words said) and hit nothing is still "no hit seen" (unchanged)', async () => {
    host.add({ guid: DRUDGE, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 81, y: 20 });
    server = () => { api.pushChat('You say, "Zojak Quaguz"', 0x11); host.me.mana.current -= 10; };
    const r = await settle(api.cast('Flame Bolt I', DRUDGE));
    expect(r.ok).toBe(true);
    expect(r.message).toMatch(/no hit seen: no damage line came for it/);
  });

  // BUG.ace-bolts-silent-after-cast-walk (2026-12-26): "the server has a wall or door between you" was said of bolts
  // the server had shown no spell words for.
  it('a bolt whose words were never seen: says that, and blames no wall (single cast, repeat, and the refused next one)', async () => {
    host.add({ guid: DRUDGE, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 81, y: 20 });
    server = () => { host.me.mana.current -= 10; api.pushChat('Drudge Skulker casts Drain Mana Other I and drains 10 points of your mana.', 0x11); };
    const said = /no spell words of yours were seen for (?:it|the last one), so the server may not have cast it/;
    const one = await settle(api.cast('Flame Bolt I', DRUDGE));
    expect(one.message).toMatch(said);
    expect(one.message).toMatch(/something drained mana from you meanwhile\. Step a few metres away and cast again/);
    const rep = await settle(api.cast('Flame Bolt I', DRUDGE, { repeat: true }));
    expect(rep.message).toMatch(said);
    const next = await settle(api.cast('Flame Bolt I', DRUDGE));
    for (const r of [one, rep, next]) expect(r.message).not.toMatch(/wall or door|flew past/);
  });

  it('a bolt whose words were seen, a metre off: the wall or door is still what is said', async () => {
    host.add({ guid: DRUDGE, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 81, y: 20 });
    server = () => { api.pushChat('You say, "Zojak Quaguz"', 0x11); host.me.mana.current -= 10; };
    const r = await settle(api.cast('Flame Bolt I', DRUDGE));
    expect(r.message).toMatch(/the server has a wall or door between you that your client doesn't show/);
    expect(r.message).not.toMatch(/no spell words/);
  });

  it('a list counts a cast as landed on the server\'s line; one whose words came with no outcome is "not confirmed"', async () => {
    server = (id) => {
      host.me.mana.current -= 10;
      api.pushChat('You say, "Zojak"', 0x11);
      if (id !== 2) api.pushChat(`You cast ${cast(id).name} on yourself`, 0x11);
    };
    const r = await settle(api.castList(['Strength Self I', 'Armor Self I', 'Invulnerability Self I'], 'self'));
    const lines = r.message.split('\n');
    expect(lines[0]).toBe('cast 3 of 3 on yourself: 2 landed, 1 not confirmed');
    expect(lines[1]).toBe('  landed: Strength Self I, Invulnerability Self I');
    expect(lines[2]).toMatch(/^ {2}not confirmed \(the server sent no line saying it landed.*\): Armor Self I$/);
  });

  it('mana spent with no line yet is a cast the server made (not "did not cast"), and still not counted as landed', async () => {
    server = () => { host.me.mana.current -= 10; };
    const r = await settle(api.cast('Strength Self I', 'self'));
    expect(r.ok).toBe(true);
    expect(r.message).toMatch(/the server took its mana, and no line about it has come yet/);
  });

  it('a relog in the same page: the login\'s enchantments are no "just landed" casts (observe\'s buffs)', () => {
    type Buffs = Array<{ name: string; landedAgoS?: number }>;
    const buffs = (): Buffs => (api as unknown as { buffsWithVitae(): Buffs }).buffsWithVitae();
    host.buffs = [{ spellId: 1, name: 'Strength Self I', remaining: 1500 } as never];
    run(api, host, 400);
    expect(buffs()[0].landedAgoS).toBeUndefined(); // on you when the page loaded
    // Logout to character select: the world is torn down, its enchantments with it.
    host.screenName = 'character-select';
    host.buffs = [];
    run(api, host, 400);
    // Enter again: the same enchantments come back with the login.
    host.screenName = 'world';
    host.buffs = [{ spellId: 1, name: 'Strength Self I', remaining: 1400 } as never, { spellId: 2, name: 'Armor Self I', remaining: 900 } as never];
    run(api, host, 400);
    expect(buffs().map((b) => b.landedAgoS)).toEqual([undefined, undefined]);
    // One cast after that does land.
    host.buffs = [...host.buffs, { spellId: 3, name: 'Invulnerability Self I', remaining: 1800 } as never];
    run(api, host, 400);
    expect(buffs().find((b) => b.name === 'Invulnerability Self I')!.landedAgoS).toBeDefined();
  });
});
