/**
 * BUG.agent-missile-uphill (2026-12-19). An AC1999 archer shooting at monsters 2-3 m above him from 20-55 m got "Your
 * missile attack hit the environment" over and over; the attack stepped 2.5 m twice and gave up, while level and
 * downhill shots at the same range, and any shot inside 10 m, were fine. From the servers' own launch code:
 *
 * - Both servers lead a moving target along its velocity when Lead Missile Targets is on (ACE Creature_Missile
 *   GetProjectileVelocity; the GDLE family's CMissileAttackEvent::CalculateMissileVelocity), and aim at where it was
 *   when it is off. A monster coming down a slope at the archer is missed either way at range, and no spot is at
 *   fault: the attack now holds fire until it is inside the range where an arrow flies nearly straight, or stands still.
 * - A still target whose arrows hit the environment where the client's arc test passed: the two arcs differ at that
 *   range, so the retry closes the distance (half way, then to the flat range) instead of stepping aside.
 * - The GDLE family launches at MaximumVelocity × 0.9 (× 1.25 with Use Fast Missiles), not ACE's × 1 / × 1.2
 *   (combat/AttackEventData.h); the arc test used ACE's factor on every server.
 *
 * Driven through the real AgentApi on the fake host.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { getProjectileSpeed, missileFlatRange, missileLaunchSpeed, gdleMissileArc, missileArcPoint, MISSILE_GRAVITY } from '@ac/shared';
import { FakeHost, run } from './_harness/agentFake.ts';

async function settle(api: AgentApi, host: FakeHost, ms: number, each?: () => void): Promise<void> {
  try {
    for (let t = 0; t < ms; t += 100) { each?.(); run(api, host, 100); await Promise.resolve(); await Promise.resolve(); }
  } catch (e) { if ((e as Error).message !== 'stop') throw e; }
}

describe('the launch speed and the flat range, per server family', () => {
  it('ACE: MaximumVelocity × 1, × 1.2 fast; the GDLE family: × 0.9, × 1.25 fast; 20 when none is stored', () => {
    expect(missileLaunchSpeed('ace', 24, false)).toBe(getProjectileSpeed(24, false));
    expect(missileLaunchSpeed('ace', 24, true)).toBeCloseTo(28.8, 6);
    expect(missileLaunchSpeed('gdle', 24, false)).toBeCloseTo(21.6, 6);
    expect(missileLaunchSpeed('gdle', 24, true)).toBeCloseTo(30, 6);
    expect(missileLaunchSpeed('gdle', null, false)).toBeCloseTo(18, 6);
    expect(missileLaunchSpeed('gdle', 45, true)).toBe(50); // the physics cap
  });

  it('the flat range is where the GDLE-family arc peaks that far above the straight line', () => {
    const speed = missileLaunchSpeed('gdle', 24, false);
    const d = missileFlatRange(speed, 0.5);
    expect(d).toBeCloseTo(speed * Math.sqrt(4 / MISSILE_GRAVITY), 6);
    // The server's own arc over level ground at that range: its mid-flight point is 0.5 m above the chord.
    const arc = gdleMissileArc({ from: { x: 0, y: 0, z: 0 }, to: { x: 0, y: d + 0.9, z: 0 }, speed, shooterHeight: 1.6, shooterRadius: 0.3, targetHeight: 1.6 })!;
    const mid = missileArcPoint(arc, arc.time / 2);
    const chord = (arc.origin.z + arc.aim.z) / 2;
    expect(mid.z - chord).toBeGreaterThan(0.4);
    expect(mid.z - chord).toBeLessThan(0.6);
    expect(missileFlatRange(0, 0.5)).toBe(0);
  });
});

describe('ac_attack with a bow at a target far off and above', () => {
  let host: FakeHost;
  let api: AgentApi;
  const BOW = 0x50000101;
  const T = 0x80007201;
  let target: ReturnType<FakeHost['add']>;
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    host.me.combatMode = 'missile';
    host.me.height = 1.8;
    host.inv = [{ guid: BOW, name: 'Shortbow', where: 'equipped', slot: 'MissileWeapon', itemType: 0x100, ammoType: 1 },
      { guid: 0x50000102, name: 'Arrow', where: 'equipped', slot: 'MissileAmmo', itemType: 0x100, stack: 80 }];
    host.appraisalDatas.set(BOW, { int: {}, float: {}, string: {}, bool: {}, did: {}, spells: [], maxVelocity: 24 });
    host.appraised.push(BOW);
    // 40 m north and 3 m above the archer; the client's arc test calls every shot clear.
    target = host.add({ guid: T, name: 'Drudge Prowler', itemType: 0x10, objectDescFlags: 0x10, x: host.me.x, y: host.me.y + 40, z: host.me.z + 3, height: 1.2 });
    host.missileLineOfFire = () => ({ dist: 40, blockedAt: null });
    host.missileLaunchSpeed = (v, fast) => missileLaunchSpeed('gdle', v, fast);
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  const shots = (): string[] => host.sent.filter((s) => s.startsWith('attack '));
  const hitEnvironment = (): void => { api.pushChat('Your missile attack hit the environment.', 0x05); host.pending = false; api.pushAttackDone(); };
  const distNow = (): number => Math.hypot(target.x - host.me.x, target.y - host.me.y);
  const said = (): string[] => api.eventsSince(0).map((e) => e.text);
  const FLAT = missileFlatRange(missileLaunchSpeed('gdle', 24, false), AgentApi.MISSILE_FLAT_RISE_M);

  it('the arc test is asked at the server family\'s launch speed', () => {
    const asked: number[] = [];
    host.missileLineOfFire = (_g, shot) => { asked.push(shot.speed); return { dist: 40, blockedAt: null }; };
    api.attack('Drudge Prowler');
    expect(asked[0]).toBeCloseTo(21.6, 6);
    // Without the host's word (an older host), ACE's factor as before.
    host.missileLaunchSpeed = undefined;
    asked.length = 0;
    api.attack('Drudge Prowler');
    expect(asked[0]).toBe(24);
  });

  it('a still target: environment hits close the distance (half way, then the flat range), never a 2.5 m step', async () => {
    api.attack('Drudge Prowler');
    run(api, host, 100);
    expect(shots()).toHaveLength(1);
    const start = { x: host.me.x, y: host.me.y };
    hitEnvironment(); run(api, host, 1600);
    hitEnvironment(); run(api, host, 200);
    let before = shots().length;
    await settle(api, host, 30_000, () => { if (shots().length > before) throw new Error('stop'); });
    expect(shots().length).toBe(before + 1);
    expect(said().some((t) => /closing in on Drudge Prowler: 2 shots in a row hit the environment: .*2 m above your bow.*closing to within ~20 m of it \(the arc test called this shot clear/.test(t))).toBe(true);
    // Half way, not 2.5 m.
    expect(distNow()).toBeLessThanOrEqual(20.5);
    expect(Math.hypot(host.me.x - start.x, host.me.y - start.y)).toBeGreaterThan(15);

    hitEnvironment(); run(api, host, 1600);
    hitEnvironment(); run(api, host, 200);
    before = shots().length;
    await settle(api, host, 30_000, () => { if (shots().length > before) throw new Error('stop'); });
    expect(shots().length).toBe(before + 1);
    expect(distNow()).toBeLessThanOrEqual(FLAT + 0.5);
    expect(said().some((t) => new RegExp(`closing to within ~${Math.round(FLAT)} m of it`).test(t))).toBe(true);

    // Still hitting the environment from inside the flat range: the attack ends, as before.
    hitEnvironment(); run(api, host, 1600);
    hitEnvironment(); run(api, host, 200);
    await settle(api, host, 2000);
    expect(api.eventsSince(0).filter((e) => e.type === 'target-lost').map((e) => e.text)).toEqual([expect.stringMatching(/no clear shot: your arrows hit the environment from 3 spots/)]);
  });

  it('a target that moved while the arrows flew: fire is held, no spot is blamed, and shooting resumes inside the flat range', async () => {
    api.attack('Drudge Prowler');
    run(api, host, 100);
    const stood = { x: host.me.x, y: host.me.y };
    hitEnvironment();
    // It comes down at the archer: 5 m nearer by the second arrow.
    run(api, host, 800); target.y -= 2.5; target.z -= 0.2; run(api, host, 800);
    target.y -= 2.5; target.z -= 0.2;
    hitEnvironment(); run(api, host, 200);
    const held = shots().length;
    expect(said().some((t) => /\[Agent\] holding fire on Drudge Prowler: 2 shots in a row hit the environment while it moved 5 m \(35 m away; an arrow takes about 1\.6 s to land there/.test(t))).toBe(true);
    expect(said().some((t) => /closing in on Drudge Prowler|moving off this spot/.test(t))).toBe(false);
    // Still coming: nothing is shot and the archer does not move.
    for (let i = 0; i < 4 && distNow() > FLAT + 3; i++) { target.y -= 2; run(api, host, 500); }
    expect(shots().length).toBe(held);
    expect(Math.hypot(host.me.x - stood.x, host.me.y - stood.y)).toBeLessThan(0.1);
    // Inside the flat range: shooting again from the same spot.
    while (distNow() > FLAT - 1) { target.y -= 2; run(api, host, 400); }
    run(api, host, 400);
    expect(shots().length).toBeGreaterThan(held);
    expect(said().some((t) => /Drudge Prowler is within \d+ m: shooting again/.test(t))).toBe(true);
    expect(Math.hypot(host.me.x - stood.x, host.me.y - stood.y)).toBeLessThan(0.1);
    expect(api.eventsSince(0).filter((e) => e.type === 'target-lost')).toHaveLength(0);
  });

  it('held fire resumes when the target stands still, and a hit in between is no streak', () => {
    api.attack('Drudge Prowler');
    run(api, host, 100);
    hitEnvironment(); run(api, host, 800); target.y -= 4; run(api, host, 800);
    hitEnvironment(); run(api, host, 200);
    const held = shots().length;
    expect(said().some((t) => /holding fire on Drudge Prowler/.test(t))).toBe(true);
    run(api, host, AgentApi.MISSILE_STILL_MS * 2 + 400);
    expect(said().some((t) => /Drudge Prowler stands still: shooting again/.test(t))).toBe(true);
    expect(shots().length).toBeGreaterThan(held);
  });

  it('a moving target is held for at most MISSILE_HOLDS times, then the distance is closed (no endless hold)', async () => {
    api.attack('Drudge Prowler');
    run(api, host, 100);
    for (let n = 0; n < AgentApi.MISSILE_HOLDS; n++) {
      hitEnvironment(); run(api, host, 800); target.x += 3; run(api, host, 800);
      hitEnvironment(); run(api, host, 200);
      // It keeps pacing across the slope, never nearer: the hold times out.
      for (let t = 0; t < AgentApi.MISSILE_HOLD_MS + 2000; t += 500) { target.x += t % 1000 ? 1 : -1; run(api, host, 500); }
    }
    expect(said().filter((t) => /holding fire on Drudge Prowler/.test(t))).toHaveLength(AgentApi.MISSILE_HOLDS);
    hitEnvironment(); run(api, host, 800); target.x += 3; run(api, host, 800);
    hitEnvironment(); run(api, host, 200);
    await settle(api, host, 1000);
    expect(said().some((t) => /closing in on Drudge Prowler: 2 shots in a row hit the environment.*closing to within ~/.test(t))).toBe(true);
  });
});
