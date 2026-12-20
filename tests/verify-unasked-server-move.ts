/**
 * OBS.unasked-server-move (2026-12-20) — `portal_unasked_move`: the server placed the player and no portal try was
 * being watched. Prod, an end-of-retail ACE fork: a character on a building's stairs got the portal-space tunnel and
 * came out in the same room ~4 s later, and nothing the page sent said which server message began it (a
 * PlayerTeleport, retail's tunnel: SmartBox::HandlePlayerTeleport @ 0x00452150; or a forced position, retail's blip
 * with no tunnel: SmartBox::BlipPlayer @ 0x00453940, which our client ran as a teleport inside buildings until
 * BUG.forced-position-tunnel-in-buildings).
 *
 * Drives the real PortalUseReporter and the bridge's sanitizeClientPortal. Every era shares the path.
 */
import { describe, it, expect } from 'vitest';
import {
  PortalUseReporter, serverFramePoint, MAX_UNASKED_EVENTS, UNASKED_SHORT_HOP_M, UNASKED_MOVE_VIAS,
  type PortalEvent, type PortalSnapshot, type PortalUnaskedMoveEvent,
} from '../packages/renderer/src/telemetry/PortalUseReporter';
import { sanitizeClientPortal, isPortalOutcome, PORTAL_UNASKED_VIAS } from '../services/ws-tcp-bridge/src/clientWorld';
import { CLIENT_PREWORLD_MAX_BODY } from '../services/ws-tcp-bridge/src/clientPreworld';

const ROOM = 0xc98c010d;
const STAIR = 0xc98c010b;
const PORTAL = 0x7a1b2c3d;
const snap = (): PortalSnapshot => ({
  wcid: 1307, itemType: 0x10000, descFlags: 262164, physicsState: 0x0c0c,
  useRadius: 0.75, reach: 1.92, rel: { dx: -0.3, dy: 0.2, dz: -0.1 },
  playerCell: ROOM, portalCell: ROOM,
});

function rig(era = 'eor') {
  const clock = { t: 1000 };
  const bodies: string[] = [];
  const r = new PortalUseReporter({
    endpoint: 'http://x/client-preworld', build: 'b1', trace: '0123456789abcdef',
    era: () => era, server: () => 'someworld', now: () => clock.t, snapshot: () => snap(),
    send: (_url, body) => { bodies.push(body); },
  });
  r.reset();
  r.loginCompleteSent();
  const events = (): PortalEvent[] => bodies.map((b) => JSON.parse(b) as PortalEvent);
  const unasked = (): PortalUnaskedMoveEvent[] => events().filter((e): e is PortalUnaskedMoveEvent => e.outcome === 'portal_unasked_move');
  return { r, clock, bodies, events, unasked };
}

describe('portal_unasked_move — the page', () => {
  it('a PlayerTeleport with no portal try that lands a few metres away in the same block is reported, with its distance', () => {
    const { r, unasked } = rig();
    r.positionSent(serverFramePoint(STAIR, 100, 60, 3));
    r.teleported();
    const to = serverFramePoint(ROOM, 101, 62, 6);
    r.serverMoved('tp', to, { indoors: true });
    r.positionPlaced(to);
    r.teleportArrived();
    const [e, ...rest] = unasked();
    expect(rest).toEqual([]);
    expect(e).toMatchObject({ outcome: 'portal_unasked_move', via: 'tp', dist: 3.7, dz: 3, sameBlock: true, indoors: true, transition: false, era: 'eor', trace: '0123456789abcdef' });
    expect(e.tp).toMatchObject({ tpRecv: 1, tpKind: 'other', lcOwed: true });
  });

  it('a far teleport with no try (a recall, a death), one with no position sent yet, and one that ended a watched try are not', () => {
    const { r, unasked, events } = rig();
    r.positionSent(serverFramePoint(ROOM, 100, 60, 6));
    r.teleported();
    r.serverMoved('tp', serverFramePoint(0xa9b40021, 100, 60, 6), { indoors: false });
    r.teleported(); // lastSent was cleared by the first: no origin
    r.serverMoved('tp', serverFramePoint(ROOM, 100, 60, 6), { indoors: true });
    // Just past the short-hop limit.
    r.positionSent(serverFramePoint(ROOM, 100, 60, 6));
    r.teleported();
    r.serverMoved('tp', serverFramePoint(ROOM, 100 + UNASKED_SHORT_HOP_M + 0.5, 60, 6), { indoors: true });
    // A watched try the server took, landing 2 m away: a portal_used, not this.
    r.positionSent(serverFramePoint(ROOM, 100, 60, 6));
    r.overlaps([]);
    r.overlaps([PORTAL]);
    r.teleported();
    r.serverMoved('tp', serverFramePoint(ROOM, 102, 60, 6), { indoors: true });
    expect(unasked()).toEqual([]);
    expect(events().map((e) => e.outcome)).toEqual(['portal_used']);
    // A stray arrival with no PlayerTeleport before it is no 'tp' report either.
    r.positionSent(serverFramePoint(ROOM, 100, 60, 6));
    r.serverMoved('tp', serverFramePoint(ROOM, 101, 60, 6), { indoors: true });
    expect(unasked()).toEqual([]);
  });

  it('a forced position is reported as a blip, measured from the last position sent, with whether it changed the mode', () => {
    const { r, unasked } = rig();
    r.positionSent(serverFramePoint(ROOM, 100, 60, 6));
    const to = serverFramePoint(STAIR, 98, 60, 2.5);
    r.serverMoved('blip', to, { indoors: true });
    r.positionPlaced(to);
    r.positionSent(serverFramePoint(0xc98c0021, 110, 60, 0));
    r.serverMoved('blip', serverFramePoint(0xc98d0150, 110, 10, -12), { indoors: true, transition: true });
    const [a, b] = unasked();
    expect(a).toMatchObject({ via: 'blip', dist: 4, dz: -3.5, sameBlock: true, indoors: true, transition: false });
    expect(a.tp).toMatchObject({ tpRecv: 0, lcOwed: false });
    expect(b).toMatchObject({ via: 'blip', dz: -12, sameBlock: false, indoors: true, transition: true });
    // A blip with nothing sent yet still goes, without distances.
    const fresh = rig();
    fresh.r.serverMoved('blip', to, { indoors: false });
    expect(fresh.unasked()[0]).toMatchObject({ via: 'blip', dist: null, dz: null, sameBlock: null, indoors: false });
  });

  it('the player\'s own CreateObject again in the world is reported as recreate', () => {
    const { r, unasked } = rig('ac1999-retail');
    r.positionSent(serverFramePoint(ROOM, 100, 60, 6));
    r.serverMoved('recreate', serverFramePoint(ROOM, 100, 60, 6), { indoors: true });
    expect(unasked()[0]).toMatchObject({ via: 'recreate', dist: 0, dz: 0, sameBlock: true, era: 'ac1999-retail' });
  });

  it('at most MAX_UNASKED_EVENTS per page, and nothing private in the body', () => {
    const { r, unasked, bodies } = rig();
    for (let i = 0; i < MAX_UNASKED_EVENTS + 4; i++) {
      r.positionSent(serverFramePoint(ROOM, 100, 60, 6));
      r.serverMoved('blip', serverFramePoint(ROOM, 101, 60, 6), { indoors: true });
    }
    expect(unasked()).toHaveLength(MAX_UNASKED_EVENTS);
    for (const b of bodies) {
      expect(b.length).toBeLessThan(CLIENT_PREWORLD_MAX_BODY);
      expect(b).not.toMatch(/c98c|playerCell|guid|"x"|"y"|"z"/i);
    }
  });
});

describe('portal_unasked_move — the bridge', () => {
  it('is a portal outcome, kept field by field with its ledger', () => {
    const { r, bodies } = rig();
    r.positionSent(serverFramePoint(STAIR, 100, 60, 3));
    r.teleported();
    r.serverMoved('tp', serverFramePoint(ROOM, 101, 62, 6), { indoors: true });
    const sent = JSON.parse(bodies[bodies.length - 1]) as PortalUnaskedMoveEvent;
    expect(isPortalOutcome('portal_unasked_move')).toBe(true);
    expect([...PORTAL_UNASKED_VIAS]).toEqual([...UNASKED_MOVE_VIAS]);
    const kept = sanitizeClientPortal(sent) as unknown as Record<string, unknown>;
    expect(kept).toMatchObject({ outcome: 'portal_unasked_move', via: 'tp', dist: 3.7, dz: 3, sameBlock: true, indoors: true, transition: false, era: 'eor' });
    expect(kept.tp).toEqual(sent.tp);
    expect('wcid' in kept).toBe(false);
  });

  it('junk is nulled, never passed on', () => {
    const kept = sanitizeClientPortal({
      outcome: 'portal_unasked_move', era: 'eor', trace: '0123456789abcdef', build: 'b1', server: 'someworld',
      via: 'Bob the Player', dist: 'far', dz: 1e9, sameBlock: 'yes', indoors: 1, transition: null, name: 'Bob', cell: 0xc98c010d,
    }) as unknown as Record<string, unknown>;
    expect(kept).toMatchObject({ via: null, dist: null, dz: null, sameBlock: null, indoors: null, transition: null });
    expect('name' in kept).toBe(false);
    expect('cell' in kept).toBe(false);
    expect('tp' in kept).toBe(false);
  });
});
