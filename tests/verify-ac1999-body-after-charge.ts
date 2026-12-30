/**
 * BUG.ac1999-held-key-runs-on-after-charge (2026-12-29) — what moves our body once a server-run charge has arrived.
 * Two things can, and portal_unasked_move's trail tells them apart:
 * - a key still held: ours resumes it in every era without a MoveToState, as end of retail's UseTime @ 0x006b3bf0 does.
 *   The 1999 client's LoseControlToServer @ 0x0041f1a0 empties its key lists, so there the body would stand (a known
 *   departure, docs/ac1999-support.md; pinned here as it is today, not as 1999's rule). Never faster than 18 m/s.
 * - the sticky hold: no key, 20 m/s flat in 1999 (0x004a5160) for up to 5 s, the heading snapped to the target.
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { simulateKeys } from './_harness/movement-sim.js';
import type { Ev } from '../tools/lib/movement-scenarios.ts';
import { PlayerSticky } from '../packages/renderer/src/controllers/PlayerSticky.js';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { PortalUseReporter, serverFramePoint, type PortalUnaskedMoveEvent } from '../packages/renderer/src/telemetry/PortalUseReporter.js';
import { STICK_ENDS, STICK_SOURCES, type TargetPlaces } from '../packages/renderer/src/telemetry/StickLedger.js';
import { yawToAcHeading } from '../packages/renderer/src/scene/AcHeading.js';
import { PORTAL_STICK_ENDS, PORTAL_STICK_SOURCES, sanitizeClientPortal } from '../services/ws-tcp-bridge/src/clientWorld.js';
import { formatLogLine, type LogFields } from '../services/ws-tcp-bridge/src/log.js';
import { CLIENT_PREWORLD_MAX_BODY } from '../services/ws-tcp-bridge/src/clientPreworld.js';
import { AC1999_WORLD_RULES, CLASSIC_WORLD_RULES, EOR_WORLD_RULES } from '../packages/renderer/src/era/EraWorldRules.js';

const ERAS = [['end of retail', EOR_WORLD_RULES], ['classic', CLASSIC_WORLD_RULES], ['AC1999', AC1999_WORLD_RULES]] as const;
/** The server's own places are forced back from here on a MoveToState (reference AC1999 server, ClientEvents.cpp). */
const FORCE_M = 10;

describe.skipIf(!existsSync(DAT_PATHS.portal))('a key held through a server-run walk', () => {
  const run = (keyUpTakesControl: boolean, events: Ev[], endMs: number) => {
    const r = simulateKeys({
      portal: openDat(DAT_PATHS.portal), events, keyTimes: events.map((e) => e[0]), endMs, style: 0x8000003c, runRate: 3.5, keyUpTakesControl,
      serverMotions: [{ t: 500, type: 6, style: 0x3c, fwd: 3, fwdSpeed: 1, actions: [] }],
    });
    const at = (t: number): number => r.frames.reduce((b, f) => (f.t <= t ? f : b), r.frames[0]).fwd;
    return { at, sent: r.wire.map((w) => ({ t: w.t, kind: w.a.kind })) };
  };
  for (const [name, rules] of ERAS) {
    it(`${name}: resumes the run by itself, and no MoveToState says so until the next key`, () => {
      const { at, sent } = run(rules.keyUpTakesControl, [[0, 'down', 'KeyW'], [3400, 'down', 'KeyD'], [3500, 'up', 'KeyD'], [3600, 'up', 'KeyW']], 3800);
      const told = sent.filter((w) => w.kind === 'moveToState').map((w) => w.t);
      expect(told[0]).toBe(0);
      expect(told[1]).toBeGreaterThanOrEqual(3400);
      expect(at(3400) - at(1500)).toBeGreaterThan(FORCE_M);
      // The place the server was last told of is already past the 10 m a MoveToState is forced back at.
      const lastPlace = sent.filter((w) => w.t < 3400).at(-1)!;
      expect(at(told[1]) - at(lastPlace.t)).toBeGreaterThan(FORCE_M);
    });
    it(`${name}: with no key held the body stands`, () => {
      const { at } = run(rules.keyUpTakesControl, [[0, 'down', 'KeyW'], [300, 'up', 'KeyW']], 3800);
      expect(at(3800) - at(1500)).toBeCloseTo(0, 3);
    });
  }
});

describe('the sticky hold after an arrival, its target far off', () => {
  const slide = (rules: typeof EOR_WORLD_RULES.sticky, seconds: number) => {
    const b = { x: 0, y: 0, h: 148 };
    const sticky = new PlayerSticky({
      position: () => ({ x: b.x, y: b.y, z: 0 }), heading: () => b.h, setHeading: (h) => { b.h = h; },
      radius: () => 0.5, height: () => 1.8, maxSpeed: () => 12, cancelMoveTo: () => {},
      target: () => ({ pos: { x: -200, y: 0, z: 0 }, radius: 0.4, height: 1.8, teleportTs: 1 }),
    }, () => rules);
    sticky.stickTo(1, 0);
    for (let i = 1; i <= Math.round(seconds * 60); i++) {
      const o = sticky.step(1 / 60);
      if (o) { b.x += o.x; b.y += o.y; }
      sticky.useTime(i / 60);
    }
    return { m: Math.hypot(b.x, b.y), heading: b.h };
  };
  it('AC1999: 20 m/s with no key, faster than any run, facing the target (the 2026-12-29 trail: 19.2-21.0 m/s)', () => {
    const { m, heading } = slide(AC1999_WORLD_RULES.sticky, 0.6);
    expect(m / 0.6).toBeCloseTo(20, 0);
    expect(heading).toBeCloseTo(270, 0);
    expect(slide(AC1999_WORLD_RULES.sticky, 7).m).toBeGreaterThan(95);
  });
  it('end of retail and classic: five times the run speed, for one second', () => {
    for (const rules of [EOR_WORLD_RULES, CLASSIC_WORLD_RULES]) {
      expect(slide(rules.sticky, 0.6).m / 0.6).toBeCloseTo(60, 0);
      expect(slide(rules.sticky, 7).m).toBeLessThan(65);
    }
  });
});

// ── TELEM.unasked-move-stick (2026-12-29): portal_unasked_move says which of the two it was ──

const CELL = 0xc98c0021;
function reporter(now: () => number, targetPlaces?: (guid: number) => TargetPlaces | null) {
  const bodies: string[] = [];
  const r = new PortalUseReporter({
    endpoint: 'http://x/client-preworld', build: 'b1', trace: '0123456789abcdef', era: () => 'ac1999', server: () => 'w', now,
    snapshot: () => null, send: (_u: string, b: string) => { bodies.push(b); }, targetPlaces,
  } as ConstructorParameters<typeof PortalUseReporter>[0]);
  r.reset();
  /** The server forces a position now: the event, and what the bridge logs of it. */
  const force = (o: { keyMs?: number | null } = {}) => {
    r.serverMoved('blip', serverFramePoint(CELL, 100, 12, 20), { indoors: false, cell: CELL, ...o });
    const raw = JSON.parse(bodies[bodies.length - 1]) as Record<string, unknown>;
    return { sent: raw as unknown as PortalUnaskedMoveEvent, raw, kept: sanitizeClientPortal(raw) as unknown as Record<string, unknown> };
  };
  return { r, force };
}

describe.skipIf(!existsSync(DAT_PATHS.portal))('TELEM.unasked-move-stick: a run resumed with no MoveToState', () => {
  const run = (keyUpTakesControl: boolean, events: Ev[], endMs: number, attach = true) => {
    let force!: ReturnType<typeof reporter>['force'];
    let keyMs!: () => number | null;
    const sim = simulateKeys({
      portal: openDat(DAT_PATHS.portal), events, keyTimes: events.map((e) => e[0]), endMs, style: 0x8000003c, runRate: 3.5, keyUpTakesControl,
      serverMotions: [{ t: 500, type: 6, style: 0x3c, fwd: 3, fwdSpeed: 1, actions: [] }],
      telemetry: !attach ? undefined : ({ cam, sync, now }) => {
        const rep = reporter(now);
        force = rep.force;
        cam.clock = () => now() / 1000;
        keyMs = () => cam.listedKeyMs();
        cam.onSilentTakeBack = () => rep.r.silentResume();
        sync.onPositionSent = (f) => rep.r.positionSent(serverFramePoint(f.cellId, f.x, f.y, f.z), { cell: f.cellId, kind: f.kind, contact: f.contact, origin: f.origin, motion: f.motion });
        return { frame: (x, y, yaw) => rep.r.bodyAt(x, y, yawToAcHeading(yaw)), serverMotion: (m) => rep.r.ownServerMotion(m.type, m.fwd) };
      },
    });
    const at = (t: number): number => sim.frames.reduce((b, f) => (f.t <= t ? f : b), sim.frames[0]).fwd;
    return { sim, at, force: () => force({ keyMs: keyMs() }) };
  };
  for (const [name, rules] of ERAS) {
    const k = rules.keyUpTakesControl;
    it(`${name}: resume counts it, a MoveToState ends it and keeps the reading, and nothing sent changes`, () => {
      const going = run(k, [[0, 'down', 'KeyW']], 3000);
      const e = going.force();
      const [ms, m] = e.sent.resume!;
      expect(ms).toBeGreaterThan(1000);
      expect(Math.abs(m - (going.at(3000) - going.at(3000 - ms)))).toBeLessThan(0.6);
      expect(m).toBeGreaterThan(FORCE_M);
      expect(e.sent).toMatchObject({ resumeMts: null, stick: null });
      expect(Math.abs(e.sent.keyMs! - 3000)).toBeLessThan(40);
      expect(e.kept).toMatchObject({ resume: [ms, m], resumeMts: null, keyMs: e.sent.keyMs, stick: null });

      // The next key's MoveToState is what draws the force: the run it ended is still told.
      const events: Ev[] = [[0, 'down', 'KeyW'], [2900, 'down', 'KeyD']];
      const told = run(k, events, 3000);
      const t = told.force();
      expect(t.sent.resume).toBeNull();
      expect(t.sent.resumeMts![0]).toBeGreaterThan(900);
      expect(t.sent.resumeMts![1]).toBeGreaterThan(FORCE_M);
      expect(t.kept.resumeMts).toEqual(t.sent.resumeMts);
      const bare = run(k, events, 3000, false);
      expect(told.sim.wire).toEqual(bare.sim.wire);
      expect(told.sim.frames).toEqual(bare.sim.frames);
    });
    it(`${name}: null with no key held, before the resume, and after a later MoveToState that ended nothing`, () => {
      expect(run(k, [[0, 'down', 'KeyW'], [300, 'up', 'KeyW']], 3000).force().sent).toMatchObject({ keyMs: null, resume: null, resumeMts: null, stick: null });
      expect(run(k, [[0, 'down', 'KeyW']], 900).force().sent).toMatchObject({ resume: null, resumeMts: null });
      expect(run(k, [[0, 'down', 'KeyW'], [2500, 'down', 'KeyD'], [2700, 'up', 'KeyD']], 3000).force().sent).toMatchObject({ resume: null, resumeMts: null });
    });
  }
});

describe('TELEM.unasked-move-stick: the sticky hold', () => {
  const ID = 0x50001234;
  const rig = (rules: typeof EOR_WORLD_RULES.sticky) => {
    const w = { ms: 1000, x: 0, y: 0, h: 0, target: { x: 0, y: 30 } as { x: number; y: number } | null, ts: 1, placedAt: 900 };
    const rep = reporter(() => w.ms, (id) => (id === ID && w.target ? { ...w.target, server: { x: 0, y: 18, at: w.placedAt } } : null));
    const sticky = new PlayerSticky({
      position: () => ({ x: w.x, y: w.y, z: 0 }), heading: () => w.h, setHeading: (h) => { w.h = h; },
      radius: () => 0.5, height: () => 1.8, maxSpeed: () => 12, cancelMoveTo: () => {},
      target: (id) => (id === ID && w.target ? { pos: { ...w.target, z: 0 }, radius: 0.4, height: 1.8, teleportTs: w.ts } : null),
      began: (s, id) => rep.r.stickBegan(s, id), ended: (why) => rep.r.stickEnded(why),
    }, () => rules);
    const frames = (n: number): void => {
      for (let i = 0; i < n; i++) {
        const o = sticky.step(1 / 60);
        if (o) { w.x += o.x; w.y += o.y; }
        w.ms += 1000 / 60;
        sticky.useTime(w.ms / 1000);
        rep.r.bodyAt(w.x, w.y, 0);
      }
    };
    rep.r.bodyAt(0, 0, 0);
    return { w, sticky, frames, ...rep };
  };
  it('AC1999: a body pulled 12 m to a target whose copy ran off its server place', () => {
    const { sticky, frames, force, w } = rig(AC1999_WORLD_RULES.sticky);
    expect(force().sent.stick).toBeNull();
    sticky.stickTo(ID, w.ms / 1000, 'arrival');
    frames(36);
    const e = force();
    expect(e.sent.stick).toEqual(['arrival', 600, null, null, 12, 18, 12, 700]);
    expect(e.kept.stick).toEqual(e.sent.stick);
    sticky.unStick('server_motion');
    w.ms += 50;
    expect(force().sent.stick).toEqual(['arrival', 650, 50, 'server_motion', 12, 18, 12, 750]);
    // A forced position's jump is not a move of the hold's; no id is sent.
    expect(JSON.stringify(e.raw)).not.toMatch(new RegExp(`${ID}|${ID.toString(16)}`));
  });
  it('a placement in the middle of a hold does not count as a pull', () => {
    const { r, sticky, frames, force, w } = rig(AC1999_WORLD_RULES.sticky);
    sticky.stickTo(ID, 1);
    frames(6);
    r.positionPlaced(null);
    w.y = -200;
    frames(7);
    expect(force().sent.stick!.slice(0, 5)).toEqual(['swing', 217, null, null, 4]);
  });
  it('why it ended, every way; the first reason stands, and a new hold starts over', () => {
    for (const [rules, ms] of [[AC1999_WORLD_RULES.sticky, 5000], [EOR_WORLD_RULES.sticky, 1000], [CLASSIC_WORLD_RULES.sticky, 1000]] as const) {
      const { sticky, frames, force, w } = rig(rules);
      w.target = { x: 0, y: 1e5 };
      sticky.stickTo(ID, 1);
      frames(400);
      sticky.unStick('death');
      const [, began, ended, why] = force().sent.stick!;
      expect(why).toBe('timeout');
      expect(Math.abs(began - ended! - ms)).toBeLessThan(40);
      sticky.stickTo(ID, w.ms / 1000);
      expect(force().sent.stick!.slice(0, 5)).toEqual(['swing', 0, null, null, 0]);
    }
    const gone = rig(AC1999_WORLD_RULES.sticky);
    gone.sticky.stickTo(ID, 1);
    gone.w.target = null;
    gone.frames(1);
    expect(gone.force().sent.stick!.slice(3)).toEqual(['target_gone', 0, null, null, null]);
    const tele = rig(AC1999_WORLD_RULES.sticky);
    tele.sticky.stickTo(ID, 1);
    tele.w.ts = 2;
    tele.frames(1);
    expect(tele.force().sent.stick![3]).toBe('target_teleported');
    tele.r.teleportArrived();
    expect(tele.force().sent.stick).toBeNull();
  });
  it('a target we never knew begins none', () => {
    const { sticky, force } = rig(AC1999_WORLD_RULES.sticky);
    sticky.stickTo(ID + 1, 1, 'arrival');
    expect(force().sent.stick).toBeNull();
  });
  it('ServerObjectManager gives our copy of the target and its last server place', () => {
    const som = new ServerObjectManager({} as never, {} as never, { add: () => {}, remove: () => {} } as never);
    expect(som.placesOf(ID)).toBeNull();
    const objects = (som as unknown as { objects: Map<number, unknown> }).objects;
    const o = { worldX: 5, worldY: 1, worldZ: 9, collisionRadius: 0.4, collisionHeight: 1.8 };
    objects.set(ID, o);
    expect(som.placesOf(ID)).toEqual({ x: 5, y: 9, server: null });
    objects.set(ID, { ...o, serverPlace: { cell: 1, worldX: 2, worldY: 1, worldZ: 3 }, serverPlaceAt: 70 });
    expect(som.placesOf(ID)).toEqual({ x: 5, y: 9, server: { x: 2, y: 3, at: 70 } });
    objects.set(ID, { ...o, outOfWorld: true });
    expect(som.placesOf(ID)).toBeNull();
  });
  it('the bridge knows every source and end, nulls junk, and the row stays small and passes the monitor filter', () => {
    expect([...PORTAL_STICK_SOURCES]).toEqual([...STICK_SOURCES]);
    expect([...PORTAL_STICK_ENDS]).toEqual([...STICK_ENDS]);
    const { sticky, frames, force, w } = rig(AC1999_WORLD_RULES.sticky);
    sticky.stickTo(ID, w.ms / 1000, 'arrival');
    frames(36);
    const { raw, kept } = force({ keyMs: 80 });
    expect(JSON.stringify(raw).length).toBeLessThan(CLIENT_PREWORLD_MAX_BODY);
    const san = (o: object) => sanitizeClientPortal({ ...raw, ...o }) as unknown as Record<string, unknown>;
    expect(san({ stick: ['Bob', 1, null, null, 1, 1, 1, 1], keyMs: 'W', resume: ['x', 1], resumeMts: [1] })).toMatchObject({ stick: null, keyMs: null, resume: null, resumeMts: null });
    expect(san({ stick: ['swing', 1, -1, 'Bob', 1e9, 'x', null, 2], resume: [5, 'x'] })).toMatchObject({ stick: ['swing', 1, null, null, null, null, null, 2], resume: [5, null] });
    // The line as tools/aws-logs.sh prints it: key=value, JSON values.
    const { t: _t, level: _l, ...line } = JSON.parse(formatLogLine('info', 'client_world', kept as LogFields, new Date(0))) as Record<string, unknown>;
    const text = `2026-12-29T18:12:05.000Z [INFO] client_world ${Object.entries(line).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(' ')}\n`;
    const out = execFileSync('bash', [join(__dirname, '..', 'tools', 'monitor', 'launch-filter.sh')], { input: text, encoding: 'utf8', env: { ...process.env, MONITOR_OWN_IPS: '192\\.0\\.2\\.1' } });
    expect(out).toContain('outcome="portal_unasked_move"');
    expect(out).toContain('stick=["arrival",600,null,null,12,18,12,700]'); // past the 700 characters other rows are cut at
  });
});
