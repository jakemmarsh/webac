/**
 * UX.launcher-simple-select (prototype): the rule that picks the short
 * "where to play" view's worlds, and the remembered view.
 */
import { describe, it, expect } from 'vitest';
import { featuredWorlds, featuredGroupOf, featuredEligible, FEATURED_NEW_PLAYER_HINT } from '../packages/renderer/src/launcher/featuredWorlds.js';
import { launcherViewGroup, LAUNCHER_VIEW_GROUP_KEY } from '../packages/renderer/src/launcher/launcherViewTest.js';
import { sanitizeClientPreworld, launcherViewField } from '../services/ws-tcp-bridge/src/clientPreworld.js';
import { loadLauncherView, saveLauncherView, LAUNCHER_VIEW_KEY } from '../packages/renderer/src/launcher/launcherStorage.js';
import { PreworldReporter, type PreworldEvent } from '../packages/renderer/src/telemetry/PreworldReporter.js';
import type { World } from '../packages/renderer/src/launcher/worldDirectory.js';

const world = (over: Partial<World>): World => ({
  id: over.name?.toLowerCase() ?? 'w', name: 'W', emu: 'ACE', type: 'PvE', description: null, website: null, discord: null,
  online: true, population: 10, compat: 'ok', compatNote: null, compatReason: null, registration: null, registrationUrl: null,
  kind: 'listed', era: null, ...over,
});

describe('featuredWorlds', () => {
  const dir = [
    world({ name: 'Big', population: 700 }),
    world({ name: 'Small', id: 'small', population: 20 }),
    world({ name: 'RegisterFirst', population: 900, registration: 'Register on the site first.' }),
    world({ name: 'Warned', population: 800, compatWarning: 'Limited from webAC.' }),
    world({ name: 'Blocked', population: 950, compat: 'incompatible', compatReason: 'Its VPN check refuses webAC.' }),
    world({ name: 'Down', population: null, online: false }),
    world({ name: 'Killers', type: 'PvP', population: 90 }),
    world({ name: 'FewKillers', type: 'PvP', population: 30 }),
    world({ name: 'Launch', era: 'ac1999-retail', type: null, emu: 'AC1999', population: null, compat: 'beta' }),
    world({ name: 'Classic', era: 'classic-dereth-1-0', emu: 'GDL', population: 15, compat: 'beta' }),
    world({ name: 'ClassicPk', era: 'classic-dereth-1-0', type: 'PvP', population: 40 }),
    world({ name: 'CustomRules', era: 'darkdestiny', population: 999 }),
  ];

  it('picks the busiest world a newcomer can enter straight away, one per kind of game, in a fixed order', () => {
    expect(featuredWorlds(dir).map((s) => [s.key, s.world.name])).toEqual([
      ['eor', 'Big'], ['ac1999', 'Launch'], ['dm', 'Classic'], ['pvp', 'Killers'],
    ]);
  });

  it('never features a register-first, warned, blocked or offline world, however busy', () => {
    for (const name of ['RegisterFirst', 'Warned', 'Blocked', 'Down']) {
      expect(featuredEligible(dir.find((w) => w.name === name)!)).toBe(false);
    }
  });

  it('leaves a group out when it has no eligible world, and custom rulesets compete nowhere', () => {
    expect(featuredWorlds(dir.filter((w) => w.era !== 'ac1999-retail')).map((s) => s.key)).toEqual(['eor', 'dm', 'pvp']);
    expect(featuredGroupOf({ era: 'darkdestiny', type: 'PvE' })).toBeNull();
    expect(featuredGroupOf({ era: 'classic-dereth-1-0', type: 'PvP' })).toBeNull();
  });

  it('the first listed world wins a tie and among worlds that report no count', () => {
    const tie = [world({ name: 'A', population: null }), world({ name: 'B', population: null })];
    expect(featuredWorlds(tie)[0].world.name).toBe('A');
  });

  it('a pinned world keeps its slot while eligible, and gives it up when it stops answering', () => {
    const pins = new Map([['eor', 'small'] as const]);
    expect(featuredWorlds(dir, pins)[0].world.name).toBe('Small');
    const silent = dir.map((w) => (w.name === 'Small' ? { ...w, notAnswering: true } : w));
    expect(featuredWorlds(silent, pins)[0].world.name).toBe('Big');
    expect(featuredEligible(silent.find((w) => w.name === 'Small')!)).toBe(false);
  });

  it('the new-player line fits the details box (two lines of about 36 characters)', () => {
    expect(FEATURED_NEW_PLAYER_HINT.length).toBeLessThanOrEqual(64);
  });
});

describe('the remembered launcher view', () => {
  it('is null until the player switches, then the stored choice', () => {
    const data = new Map<string, string>();
    const storage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); } };
    expect(loadLauncherView(storage)).toBeNull();
    saveLauncherView('all', storage);
    expect(data.get(LAUNCHER_VIEW_KEY)).toBe('all');
    expect(loadLauncherView(storage)).toBe('all');
    data.set(LAUNCHER_VIEW_KEY, 'junk');
    expect(loadLauncherView(storage)).toBeNull();
  });
});

describe('the launcher A/B group', () => {
  const mem = () => {
    const data = new Map<string, string>();
    return { data, getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); } };
  };

  it('a first-time browser is drawn once, 50/50, and keeps its group', () => {
    const a = mem();
    expect(launcherViewGroup(a, false, () => 0.49)).toBe('short');
    expect(a.data.get(LAUNCHER_VIEW_GROUP_KEY)).toBe('short');
    expect(launcherViewGroup(a, false, () => 0.99)).toBe('short');
    expect(launcherViewGroup(mem(), false, () => 0.5)).toBe('full');
  });

  it('a returning player is in no group, unless one was drawn before they first logged in', () => {
    const fresh = mem();
    expect(launcherViewGroup(fresh, true, () => 0)).toBeNull();
    expect(fresh.data.size).toBe(0);
    const drawn = mem();
    launcherViewGroup(drawn, false, () => 0);
    expect(launcherViewGroup(drawn, true, () => 0.9)).toBe('short');
  });

  it('without storage the draw still lasts the page', () => {
    expect(launcherViewGroup(null, false, () => 0)).toBe('short');
  });

  it('the bridge keeps the token on a page report and drops anything else', () => {
    expect(launcherViewField('short-all')).toEqual({ lv: 'short-all' });
    expect(launcherViewField('1.2.3.4')).toEqual({});
    expect(sanitizeClientPreworld({ outcome: 'page_left', lv: 'short' })?.lv).toBe('short');
    expect(sanitizeClientPreworld({ outcome: 'page_left', lv: 'x' })).not.toHaveProperty('lv');
  });
});

describe('PreworldReporter lv', () => {
  it('every report after the launcher told its group carries it, and none before', () => {
    const sent: PreworldEvent[] = [];
    const r = new PreworldReporter({
      endpoint: 'https://bridge.example/client-preworld', build: 'abc1234', era: () => 'eor', server: () => 'coldeve',
      screen: () => 'server-select', now: () => 1000, trace: 'feedc0de12345678',
      send: (_u, raw) => { sent.push(JSON.parse(raw) as PreworldEvent); },
    });
    r.characterList(1);
    r.setLauncherView('short');
    r.characterList(1);
    r.setLauncherView('short-all');
    r.chargenSent();
    expect(sent.map((e) => e.lv)).toEqual([undefined, 'short', 'short-all']);
  });
});
