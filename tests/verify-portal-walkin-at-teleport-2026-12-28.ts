/**
 * MON.academy-courtyard-walkin-unasked — a walk-in the server took before our 100 ms check saw it ends as `portal_used`,
 * and a teleport beside a portal the player did not walk into is still `portal_unasked_move`.
 *
 * The academy's Central Courtyard portal (wcid 31061, Setup 0x020001B3 at (70, -40, -0.063) of cell 0x8C040273, whose way
 * in is from the north) lands at (50, -54, 1) in 0x8C04021E. Prod gave the last sent position 25.4 / 25.3 / 25.2 / 24.0 m
 * from the landing: 1.6, 1.4, 1.3 m short of the portal's centre and 0.8 m past it, all inside the 1.837 m touch. ACE
 * collides and teleports on the sent position itself (reference/ACE Player_Tick.cs UpdatePlayerPosition, Portal.cs
 * OnCollideObject). Drives the shipped reporter and bridge sanitizer.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { SetupModel } from '../packages/dat-parser/src/file-types/SetupModel';
import {
  PORTAL_MISSED_AS, PortalUseReporter, serverFramePoint, sweptPortalTouch, WALKED_IN_WINDOW_MS,
  type PortalEvent, type PortalSnapshot,
} from '../packages/renderer/src/telemetry/PortalUseReporter';
import { PORTAL_MISSED_AS as BRIDGE_MISSED_AS, sanitizeClientPortal } from '../services/ws-tcp-bridge/src/clientWorld';
import { DAT_PATHS, openDat } from './_harness/dat';

const CELL = 0x8c040273, LAND = 0x8c04021e, GUID = 0x78c04273;
const at = (y: number, x = 70, z = 0) => serverFramePoint(CELL, x, y, z);
const LANDING = serverFramePoint(LAND, 50, -54, 1);
const BODY = [{ z: 0.475, radius: 0.48 }, { z: 1.35, radius: 0.48 }], SHAPE = [{ z: 1.42, radius: 1.357 }];

function rig(over: Partial<PortalSnapshot> = {}) {
  const clock = { t: 10_000 };
  const events: PortalEvent[] = [];
  let y = -30, x = 70, prev: number | null = null;
  const r = new PortalUseReporter({
    endpoint: 'http://x/client-preworld', build: 'b1', trace: '0123456789abcdef', era: () => 'eor', server: () => 'w', now: () => clock.t,
    snapshot: () => ({
      wcid: 31061, itemType: 0x10000, descFlags: 0x40014, physicsState: 3084, useRadius: -0.1, reach: 1.919, rel: null,
      playerCell: CELL, portalCell: CELL, portalAt: at(-40, 70, -0.063), bodySpheres: BODY, portalSpheres: SHAPE, ...over,
    }),
    portals: () => [GUID], body: () => at(y, x),
    send: (_u, b) => { events.push(JSON.parse(b) as PortalEvent); },
  });
  r.reset();
  /** main.ts's check: indoors the band is 0. */
  const check = (selfMoved = true): void => {
    const now = { x, y: 0, z: -y };
    const t = sweptPortalTouch(prev === null ? null : { x, y: 0, z: -prev }, now, { x: 70, baseY: -0.063, z: 40 }, BODY, SHAPE, 0);
    prev = y;
    r.overlaps(t.touching ? [GUID] : [], selfMoved);
  };
  const go = (toY: number, ms: number, toX = x): void => { y = toY; x = toX; clock.t += ms; };
  const sent = (): void => r.positionSent(at(y, x), { cell: CELL, kind: 'ap', contact: true });
  const teleport = (): void => { r.teleported(); r.serverMoved('tp', LANDING, { indoors: true, cell: LAND }); };
  check(); sent();
  return { r, clock, events, check, go, sent, teleport };
}

describe('a walk-in the server took before the check saw it', () => {
  it('the prod shape: 6 m/s, the last check 1.96 m out, sent at 1.6 m, teleported 40 ms later', () => {
    const g = rig();
    g.go(-38.04, 1300); g.check(); expect(g.r.watching).toBeNull();
    g.go(-38.4, 55); g.sent();
    g.go(-38.6, 40); g.teleport();
    expect(g.events).toHaveLength(1);
    const want = { outcome: 'portal_used', trigger: 'walk_in', wcid: 31061, ms: 40, atTeleport: true, checkMs: 95, missedAs: 'new' };
    expect(g.events[0]).toMatchObject(want);
    expect((g.events[0] as { sentClosest: number }).sentClosest).toBeCloseTo(1.4, 5);
    expect(sanitizeClientPortal(g.events[0])).toMatchObject(want);
  });

  it('stopped inside with no check since (the 24.0 m one), and a fog-clearing server a second late', () => {
    const g = rig();
    g.go(-40.8, 1500); g.sent();
    g.go(-40.8, 1100); g.sent(); // the same place again
    g.teleport();
    expect(g.events).toEqual([expect.objectContaining({ outcome: 'portal_used', ms: 1100, atTeleport: true, checkMs: 2600 })]);
  });

  it('stopped in the server\'s band past the radius sum, where no indoor check starts a watch', () => {
    const g = rig();
    g.go(-38.1, 1300); g.check(); g.sent(); g.go(-38.1, 50); g.check();
    expect(g.r.watching).toBeNull();
    g.teleport();
    expect(g.events).toEqual([expect.objectContaining({ outcome: 'portal_used', sentClosest: 1.9, missedAs: 'new' })]);
  });

  it('refused, still inside, then let through on the next step; and a touch the checks held back', () => {
    const g = rig();
    g.go(-39, 1300); g.check(); g.sent(); g.r.weenieError(0x474);
    for (let i = 0; i < 700; i++) { g.clock.t += 100; g.r.tick(false); g.check(); }
    expect(g.events.map((e) => e.outcome)).toEqual(['portal_refused']);
    g.go(-39.5, 100); g.check(); g.sent(); g.teleport();
    expect(g.events[1]).toMatchObject({ outcome: 'portal_used', missedAs: 'inside' });
    const p = rig();
    p.go(-38.5, 1300); p.check(false); p.sent(); p.teleport();
    expect(p.events).toEqual([expect.objectContaining({ outcome: 'portal_used', missedAs: 'pending' })]);
  });

  it('a watched walk-in is reported as before, and a failed one\'s late teleport is still its late reply', () => {
    const g = rig();
    g.go(-38.5, 1300); g.check(); g.sent(); g.go(-39, 200); g.teleport();
    expect(g.events).toHaveLength(1);
    expect(g.events[0]).toMatchObject({ outcome: 'portal_used', ms: 200 });
    expect(g.events[0]).not.toHaveProperty('atTeleport');
    const l = rig();
    l.go(-38.5, 1300); l.check(); l.sent();
    for (let i = 0; i < 60; i++) { l.clock.t += 100; l.r.tick(false); l.check(); }
    l.go(-39, 100); l.sent(); l.teleport();
    expect(l.events.map((e) => e.outcome)).toEqual(['portal_use_failed', 'portal_late_reply']);
    expect(l.events[1]).toMatchObject({ lateReplyType: 'teleport' });
  });
});

describe('a teleport the player did not walk into stays unasked', () => {
  const unasked = (g: ReturnType<typeof rig>, portalM: number): void => {
    expect(g.events).toHaveLength(1);
    expect(g.events[0]).toMatchObject({ outcome: 'portal_unasked_move', via: 'tp', portalM });
    expect(sanitizeClientPortal(g.events[0])).toMatchObject({ portalM });
  };
  it('walked past 2.1 m from the centre', () => {
    const g = rig();
    g.go(-36, 700, 72.1); g.r.positionPlaced(at(-36, 72.1)); g.go(-40, 700); g.sent(); g.teleport();
    unasked(g, 2.1);
  });
  it('standing in it, or walking out of it', () => {
    const g = rig();
    g.r.positionPlaced(at(-39)); g.go(-39, 100); g.sent(); g.go(-39, 900); g.sent(); g.teleport();
    unasked(g, 1);
    const o = rig();
    o.r.positionPlaced(at(-39)); o.go(-38, 300); o.sent(); o.teleport();
    unasked(o, 2);
  });
  it('through it longer ago than a server takes to answer', () => {
    const g = rig();
    g.go(-45, 2500); g.sent(); g.go(-46, WALKED_IN_WINDOW_MS + 100); g.sent(); g.teleport();
    unasked(g, 6);
  });
  it('a portal that must be used, and the player\'s own recall', () => {
    const g = rig({ physicsState: 0x804 });
    g.go(-39, 1300); g.sent(); g.teleport();
    unasked(g, 1);
    const c = rig();
    c.r.actionSent(0x0063); // TeleToLifestone
    c.go(-39, 1300); c.sent(); c.teleport();
    unasked(c, 1);
  });
  it('placed into it by the server', () => {
    const g = rig();
    g.r.positionPlaced(at(-39)); g.go(-39, 50); g.teleport();
    unasked(g, 1);
  });
});

it('the page and the bridge share the missed-as list', () => { expect([...BRIDGE_MISSED_AS]).toEqual([...PORTAL_MISSED_AS]); });

describe.skipIf(!existsSync(DAT_PATHS.portal))('the shapes above are the DAT\'s', () => {
  let portal: SetupModel, body: SetupModel;
  beforeAll(() => { const db = openDat(DAT_PATHS.portal); portal = new SetupModel(db.getReader(0x020001b3)); body = new SetupModel(db.getReader(0x02000001)); });
  it('Setup 0x020001B3 and the human body', () => {
    const flat = (m: SetupModel) => m.spheres.map((s) => ({ z: +s.origin.z.toFixed(3), radius: +s.radius.toFixed(3) }));
    expect(flat(portal)).toEqual(SHAPE);
    expect(flat(body)).toEqual(BODY);
  });
});
