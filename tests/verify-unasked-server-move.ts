/**
 * OBS.unasked-server-move (2026-12-20) — `portal_unasked_move`: the server placed the player and no portal try was
 * being watched. Prod, an end-of-retail ACE fork: a character on a building's stairs got the portal-space tunnel and
 * came out in the same room ~4 s later, and nothing the page sent said which server message began it (a
 * PlayerTeleport, retail's tunnel: SmartBox::HandlePlayerTeleport @ 0x00452150; or a forced position, retail's blip
 * with no tunnel: SmartBox::BlipPlayer @ 0x00453940, which our client ran as a teleport inside buildings until
 * BUG.forced-position-tunnel-in-buildings).
 *
 * Drives the real PortalUseReporter and the bridge's sanitizeClientPortal. Every era shares the path.
 *
 * TELEM.unasked-move-place-and-contact (2026-12-21) — the event also says where (`cell` / `fromCell`) and what ground
 * contact the server had been sent (`contactSent`, `contactMs`, `apMs`, `groundDz`) beside the page's own `airborne` /
 * `animAirborne`: ACE resets a player over 10 m above the last AutonomousPosition sent with contact (Player_Tick.cs
 * :459-490, GameActionAutonomousPosition.cs:25-28; read from ACE, not reproduced). The real MovementSync feeds it.
 *
 * TELEM.unasked-move-own-recall (2026-12-21) — `recallMs` / `diedMs` / `useMs`: the player's own recall (a recall game
 * action, a cast of a spell whose SpellTable type moves the caster), their death, their last Use. Prod: three
 * `via=tp` 13.8-18.2 m into a cell holding a Life Stone were the players' own recalls or deaths, reported as unasked.
 *
 * TELEM.unasked-move-last-sends (2026-12-21) — `mtsMs` / `mtsDist` / `jumpMs`: the last MoveToState and Jump the page
 * sent. The AC1999 server forces a position on a MoveToState or a Jump 10 m or more from its copy and on an
 * AutonomousPosition 25 m or more from it (read from its source); `apMs` alone could not say which. Telemetry only.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync } from 'node:fs';
import { MetaSpellType } from '../packages/shared/src/magic/SpellEngine';
import { RetailCommandSystem, type RetailCommandContext } from '../packages/renderer/src/chat/commands/index';
import { DAT_PATHS, openDat } from './_harness/dat';
import {
  PortalUseReporter, serverFramePoint, sameLandblock, sentDistance, MAX_UNASKED_EVENTS, UNASKED_SHORT_HOP_M, UNASKED_MOVE_VIAS,
  SELF_TELEPORT_ACTIONS, RECALL_REFUSAL_CODES, castTeleportsCaster, velocitySize,
  type PortalEvent, type PortalSnapshot, type PortalUnaskedMoveEvent,
} from '../packages/renderer/src/telemetry/PortalUseReporter';
import { sanitizeClientPortal, isPortalOutcome, PORTAL_UNASKED_VIAS, PORTAL_MTS_VIAS, MOVE_SEND_ORIGINS as BRIDGE_MOVE_SEND_ORIGINS } from '../services/ws-tcp-bridge/src/clientWorld';
import { formatLogLine, type LogFields } from '../services/ws-tcp-bridge/src/log';
import { MovementSync, MOVE_SEND_ORIGINS, moveToStateMotionCode, type MovementState, type PlayerPosition } from '../packages/renderer/src/network/MovementSync';
import { yawToAcHeading } from '../packages/renderer/src/scene/AcHeading';
import { GameActionType } from '../packages/network/src/GameActionType';
import { CLIENT_PREWORLD_MAX_BODY } from '../services/ws-tcp-bridge/src/clientPreworld';

const ROOM = 0xc98c010d;
const STAIR = 0xc98c010b;
/** Outdoor cells of that landblock (land cells 0x21 and 0x29). */
const HILL = 0xc98c0021;
const HILL_NEXT = 0xc98c0029;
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
    expect(kept.cell).toBeNull(); // a cell is 8 hex digits or nothing: a number is not passed on
    expect('tp' in kept).toBe(false);
  });

  it('TELEM.unasked-move-place-and-contact: the place and contact fields are kept, bounded, in the log order the monitor filter reads', () => {
    const { r, clock, bodies } = rig();
    r.positionSent(serverFramePoint(HILL, 100, 60, 20), { cell: HILL, kind: 'ap', contact: true });
    clock.t += 700;
    r.positionSent(serverFramePoint(HILL, 101, 60, 31.5), { cell: HILL, kind: 'ap', contact: false });
    clock.t += 300;
    r.serverMoved('blip', serverFramePoint(HILL, 100, 60, 20), { indoors: false, cell: HILL, airborne: false, animAirborne: true });
    const sent = JSON.parse(bodies[bodies.length - 1]) as Record<string, unknown>;
    const kept = sanitizeClientPortal(sent) as unknown as Record<string, unknown>;
    expect(kept).toMatchObject({ cell: 'c98c0021', fromCell: 'c98c0021', contactSent: false, contactMs: 1000, apMs: 300, groundDz: 11.5, airborne: false, animAirborne: true });
    // The log line: `via` then `dist` side by side, the new fields after `transition`, `tp` last (tools/monitor/launch-filter.sh).
    const line = JSON.parse(formatLogLine('info', 'client_world', kept as LogFields, new Date('2026-12-21T12:41:53Z'))) as Record<string, unknown>;
    const keys = Object.keys(line);
    expect(keys.indexOf('dist')).toBe(keys.indexOf('via') + 1);
    expect(keys.slice(keys.indexOf('transition') + 1)).toEqual(['cell', 'fromCell', 'land', 'sentNearMs', 'sentNearDist', 'contactSent', 'contactMs', 'apMs', 'groundDz', 'airborne', 'animAirborne', 'portalM', 'recallMs', 'diedMs', 'useMs', 'mtsMs', 'mtsDist', 'jumpMs', 'jump', 'mtsDz', 'mtsVia', 'mtsFirst', 'apDist', 'apTo', 'mtsCmd', 'mtsPrevCmd', 'mtsPrevMs', 'mts5', 'ap5', 'apLead5', 'moveMs', 'ctl', 'keyHeld', 'keyMs', 'resume', 'resumeMts', 'smType', 'smFwd', 'smMs', 'ownMove', 'stick', 'castMs', 'stood', 'stoodMs', 'stoodAgo', 'stoodSeq', 'stoodSeqEnd', 'bodyTo', 'bodyDist', 'fwdTo', 'stanceMs', 'mtsPrev2Cmd', 'mtsPrev2Ms', 'fpWas', 'fpNow', 'tpWas', 'tpNow', 'fFlags', 'fVel', 'echo', 'trail', 'hit', 'hitAt', 'sent', 'mtsPrevDist', 'turns', 'motion', 'tp']);
    // Junk in each new field is nulled.
    const junk = sanitizeClientPortal({ ...sent, cell: 'C98C0021', fromCell: 'holtburg', contactSent: 1, contactMs: -4, apMs: 1e12, groundDz: 'high', airborne: 'yes', animAirborne: 0 }) as unknown as Record<string, unknown>;
    expect(junk).toMatchObject({ cell: null, fromCell: null, contactSent: null, contactMs: null, apMs: null, groundDz: null, airborne: null, animAirborne: null });
  });
});

describe('portal_unasked_move — where, and the ground contact the server was sent (TELEM.unasked-move-place-and-contact)', () => {
  it('a contact history: the last AutonomousPosition had contact, so the server\'s ground point is where we stand', () => {
    const { r, clock, unasked } = rig();
    r.positionSent(serverFramePoint(HILL, 100, 60, 20), { cell: HILL, kind: 'ap', contact: true });
    clock.t += 1000;
    r.positionSent(serverFramePoint(HILL_NEXT, 102, 60, 20.4), { cell: HILL_NEXT, kind: 'ap', contact: true });
    clock.t += 250;
    r.serverMoved('blip', serverFramePoint(HILL, 100, 60, 20), { indoors: false, cell: HILL, airborne: false, animAirborne: false });
    expect(unasked()[0]).toMatchObject({
      via: 'blip', cell: 'c98c0021', fromCell: 'c98c0029', contactSent: true, contactMs: 250, apMs: 250, groundDz: 0, airborne: false, animAirborne: false,
    });
  });

  it('a no-contact history over 10 m above the last ground point is ACE\'s z-pos reset, and a MoveToState never counts as ground', () => {
    const { r, clock, unasked } = rig();
    r.positionSent(serverFramePoint(HILL, 100, 60, 20), { cell: HILL, kind: 'ap', contact: true });
    clock.t += 1000;
    r.positionSent(serverFramePoint(HILL, 110, 60, 26), { cell: HILL, kind: 'ap', contact: false });
    clock.t += 1000;
    r.positionSent(serverFramePoint(HILL, 120, 60, 31), { cell: HILL, kind: 'ap', contact: false });
    clock.t += 400;
    // A MoveToState carries a contact bit too, but ACE reads its ground point from AutonomousPositions only.
    r.positionSent(serverFramePoint(HILL_NEXT, 125, 60, 31.5), { cell: HILL_NEXT, kind: 'mts', contact: true });
    clock.t += 100;
    r.serverMoved('blip', serverFramePoint(HILL, 100, 60, 20), { indoors: false, cell: HILL, airborne: true, animAirborne: true });
    const e = unasked()[0];
    expect(e).toMatchObject({
      via: 'blip', dist: 27.5, dz: -11.5, sameBlock: true, cell: 'c98c0021', fromCell: 'c98c0029',
      contactSent: false, contactMs: 2500, apMs: 500, groundDz: 11.5, airborne: true, animAirborne: true,
    });
    expect(e.groundDz as number).toBeGreaterThan(10);
    // ACE keeps its ground point across its own reset: a second blip still reads the same history.
    r.positionPlaced(serverFramePoint(HILL, 100, 60, 20));
    clock.t += 50;
    r.serverMoved('blip', serverFramePoint(HILL, 100, 60, 20), { indoors: false, cell: HILL, airborne: false });
    expect(unasked()[1]).toMatchObject({ contactSent: false, contactMs: 2550, apMs: 550, groundDz: 11.5, airborne: false, animAirborne: null });
  });

  it('two rooms of one dungeon are one block even when their origins fall in different 192 m squares (MON.unasked-move-dungeon-sameblock)', () => {
    // Prod 2026-12-21: 0x01AC011B -> 0x01AC011F, 18 m, read sameBlock=false: a dungeon's cell origins run past 192.
    const FROM = 0x01ac011b;
    const TO = 0x01ac011f;
    const { r, unasked } = rig();
    r.positionSent(serverFramePoint(FROM, 185, -4, 0), { cell: FROM, kind: 'ap', contact: true });
    r.teleported();
    r.serverMoved('tp', serverFramePoint(TO, 200, -8, 0), { indoors: true, cell: TO });
    expect(unasked()[0]).toMatchObject({ via: 'tp', sameBlock: true, cell: '01ac011f', fromCell: '01ac011b' });
    // Another landblock's cell is another block, wherever the points fall.
    const other = rig();
    other.r.positionSent(serverFramePoint(FROM, 100, 100, 0), { cell: FROM, kind: 'ap', contact: true });
    other.r.serverMoved('blip', serverFramePoint(FROM, 100, 100, 0), { indoors: true, cell: 0x01ad0101 });
    expect(other.unasked()[0]).toMatchObject({ via: 'blip', sameBlock: false });
  });

  it('sameLandblock: cell ids first, then the server-frame points, else null', () => {
    expect(sameLandblock(0x01ac011b, 0x01ac011f, { x: 191, y: 0, z: 0 }, { x: 193, y: 0, z: 0 })).toBe(true);
    expect(sameLandblock(null, 0x01ac011f, { x: 191, y: 0, z: 0 }, { x: 193, y: 0, z: 0 })).toBe(false);
    expect(sameLandblock(null, null, { x: 10, y: 10, z: 0 }, { x: 20, y: 20, z: 0 })).toBe(true);
    expect(sameLandblock(null, 0x01ac011f, null, { x: 20, y: 20, z: 0 })).toBeNull();
  });

  it('no sends since the arrival: nulls, never a guess', () => {
    const { r, clock, unasked } = rig();
    r.positionSent(serverFramePoint(HILL, 100, 60, 20), { cell: HILL, kind: 'ap', contact: true });
    r.teleported();
    r.serverMoved('tp', serverFramePoint(HILL, 300, 300, 20), { indoors: false, cell: HILL }); // a recall: far, nothing sent
    r.positionPlaced(serverFramePoint(HILL, 300, 300, 20));
    r.teleportArrived();
    clock.t += 5000;
    r.serverMoved('blip', serverFramePoint(HILL, 301, 300, 20), { indoors: false, cell: HILL });
    expect(unasked()).toHaveLength(1);
    expect(unasked()[0]).toMatchObject({
      via: 'blip', cell: 'c98c0021', fromCell: null, contactSent: null, contactMs: null, apMs: null, groundDz: null, airborne: null, animAirborne: null,
    });
    // Only MoveToStates since: a cell and no contact history.
    r.positionSent(serverFramePoint(HILL_NEXT, 302, 300, 20), { cell: HILL_NEXT, kind: 'mts', contact: true });
    r.serverMoved('blip', serverFramePoint(HILL, 301, 300, 20), { indoors: false, cell: HILL });
    expect(unasked()[1]).toMatchObject({ fromCell: 'c98c0029', contactSent: null, contactMs: null, apMs: null, groundDz: null });
    // A new world entry forgets it all.
    r.positionSent(serverFramePoint(HILL, 100, 60, 20), { cell: HILL, kind: 'ap', contact: true });
    r.reset();
    r.serverMoved('blip', serverFramePoint(HILL, 301, 300, 20), { indoors: false, cell: HILL });
    expect(unasked()[2]).toMatchObject({ fromCell: null, contactSent: null, contactMs: null, apMs: null, groundDz: null });
  });

  it('a short unasked PlayerTeleport reads the sends before it; one over 50 m still sends nothing', () => {
    const { r, clock, unasked, bodies } = rig();
    r.positionSent(serverFramePoint(HILL, 100, 60, 20), { cell: HILL, kind: 'ap', contact: true });
    clock.t += 200;
    r.teleported();
    // Positions sent in portal space belong to the next history, not to this teleport's.
    r.positionSent(serverFramePoint(HILL, 100, 60, 99), { cell: HILL_NEXT, kind: 'ap', contact: false });
    clock.t += 300;
    r.serverMoved('tp', serverFramePoint(HILL, 103, 60, 20), { indoors: false, cell: HILL, airborne: false, animAirborne: false });
    expect(unasked()[0]).toMatchObject({ via: 'tp', dist: 3, cell: 'c98c0021', fromCell: 'c98c0021', contactSent: true, contactMs: 500, apMs: 500, groundDz: 0 });
    r.positionPlaced(serverFramePoint(HILL, 103, 60, 20));
    r.teleportArrived();
    const before = bodies.length;
    r.positionSent(serverFramePoint(HILL, 103, 60, 20), { cell: HILL, kind: 'ap', contact: true });
    r.teleported();
    r.serverMoved('tp', serverFramePoint(HILL, 103 + UNASKED_SHORT_HOP_M + 0.5, 60, 20), { indoors: false, cell: HILL, airborne: false });
    expect(bodies.length).toBe(before);
  });

  it('the new fields change neither what is reported nor the cap', () => {
    const { r, unasked } = rig();
    for (let i = 0; i < MAX_UNASKED_EVENTS + 4; i++) {
      r.positionSent(serverFramePoint(HILL, 100, 60, 20 + i), { cell: HILL, kind: 'ap', contact: i % 2 === 0 });
      r.serverMoved('blip', serverFramePoint(HILL, 101, 60, 20), { indoors: false, cell: HILL, airborne: i % 2 === 1 });
    }
    expect(unasked()).toHaveLength(MAX_UNASKED_EVENTS);
  });

  it('the real MovementSync says which message went out and its contact bit, in every era\'s shared sender', () => {
    const IDLE: MovementState = { forward: false, backward: false, turnLeft: false, turnRight: false, strafeLeft: false, strafeRight: false, running: true };
    const pos = (localX: number, z: number, onGround: boolean): PlayerPosition => ({
      worldX: 0xc9 * 192 + localX, worldZ: 0x8c * 192 + 12, groundY: z, playerYaw: 0,
      landblock: HILL, localX, localY: 12, localZ: z, inDungeon: false, onGround,
    });
    const sent: unknown[] = [];
    const ms = new MovementSync({ sendMessage: (m: unknown) => { sent.push(m); } } as never, () => 1);
    const { r, clock, unasked } = rig();
    const frames: { kind: string; contact: boolean; cellId: number }[] = [];
    ms.onPositionSent = (f) => { frames.push(f); r.positionSent(serverFramePoint(f.cellId, f.x, f.y, f.z), { cell: f.cellId, kind: f.kind, contact: f.contact }); };
    ms.sendPositionNow(IDLE, pos(100, 20, true), 0); // MoveToState + AutonomousPosition, on the ground
    clock.t += 1500;
    ms.sendAutonomousPositionNow(pos(100, 31.5, false), 1500); // a fall reported out of contact
    expect(frames.map((f) => [f.kind, f.contact])).toEqual([['mts', true], ['ap', true], ['ap', false]]);
    expect(frames[0].cellId >>> 0).toBe(HILL);
    expect(sent).toHaveLength(3); // the listener changes nothing that goes out
    clock.t += 100;
    r.serverMoved('blip', serverFramePoint(HILL, 100, 12, 20), { indoors: false, cell: HILL, airborne: true, animAirborne: true });
    expect(unasked()[0]).toMatchObject({ via: 'blip', cell: 'c98c0021', fromCell: 'c98c0021', contactSent: false, contactMs: 1600, apMs: 100, groundDz: 11.5, airborne: true });
  });
});

describe('portal_unasked_move — the player asked for it: a recall, a death (TELEM.unasked-move-own-recall)', () => {
  const LS = 0x01ac011f;
  const NEAR = 0x01ac011b;
  const ALIVE = { serverWalking: false, playerMoving: false, dead: false };
  const DEAD = { serverWalking: false, playerMoving: false, dead: true };
  const stand = (x: ReturnType<typeof rig>): void => x.r.positionSent(serverFramePoint(NEAR, 100, 60, 6), { cell: NEAR, kind: 'ap', contact: true });
  /** The server's PlayerTeleport `tpAfterMs` from now, then an arrival 14 m away in LS after `spaceMs` of portal space (main.ts's order). */
  function shortTp(x: ReturnType<typeof rig>, tpAfterMs: number, spaceMs = 4000): void {
    x.clock.t += tpAfterMs;
    x.r.teleported();
    x.clock.t += spaceMs;
    const to = serverFramePoint(LS, 114, 60, 6);
    x.r.serverMoved('tp', to, { indoors: true, cell: LS });
    x.r.positionPlaced(to);
    x.r.teleportArrived();
  }

  it('nothing asked: all three are null', () => {
    const x = rig();
    stand(x);
    shortTp(x, 500);
    expect(x.unasked()[0]).toMatchObject({ via: 'tp', dist: 14, cell: '01ac011f', fromCell: '01ac011b', recallMs: null, diedMs: null, useMs: null });
  });

  it('every recall game action sets recallMs, measured to the PlayerTeleport and not to the arrival', () => {
    const num = (a: number, b: number): number => a - b;
    expect([...SELF_TELEPORT_ACTIONS].sort(num)).toEqual([
      GameActionType.TeleToPklArena, GameActionType.TeleToPkArena, GameActionType.TeleToLifestone, GameActionType.TeleToHouse,
      GameActionType.TeleToMansion, GameActionType.TeleToMarketPlace, GameActionType.RecallAllegianceHometown,
    ].sort(num));
    for (const action of SELF_TELEPORT_ACTIONS) {
      const x = rig();
      stand(x);
      x.r.actionSent(action);
      shortTp(x, 15_300, 9000);
      expect(x.unasked()[0]).toMatchObject({ via: 'tp', recallMs: 15_300, diedMs: null, useMs: null });
    }
    // Any other action is no recall; a Use is only context.
    const x = rig();
    stand(x);
    x.r.actionSent(GameActionType.Talk);
    x.r.actionSent(GameActionType.Jump);
    x.r.actionSent(GameActionType.Suicide);
    x.clock.t += 200;
    x.r.actionSent(GameActionType.Use, 0x80001234);
    shortTp(x, 700);
    expect(x.unasked()[0]).toMatchObject({ recallMs: null, diedMs: null, useMs: 700 });
  });

  it('a death sets diedMs: the tick that first sees the player dead', () => {
    const x = rig();
    stand(x);
    x.r.tick(ALIVE);
    x.clock.t += 1000;
    x.r.tick(DEAD);
    x.clock.t += 100;
    x.r.tick(DEAD); // still dead: the same death
    shortTp(x, 4000);
    expect(x.unasked()[0]).toMatchObject({ via: 'tp', recallMs: null, diedMs: 4100, useMs: null });
    // Dead through the arrival and alive after it: no second death.
    x.r.tick(DEAD);
    x.r.tick(ALIVE);
    stand(x);
    shortTp(x, 300);
    expect(x.unasked()[1]).toMatchObject({ recallMs: null, diedMs: null });
    // The old boolean tick says nothing of death.
    const y = rig();
    stand(y);
    y.r.tick(true);
    shortTp(y, 300);
    expect(y.unasked()[0]).toMatchObject({ diedMs: null });
  });

  it('the values are gone after the arrival, a world entry and a world exit', () => {
    const x = rig();
    stand(x);
    x.r.actionSent(GameActionType.TeleToLifestone);
    x.r.tick(DEAD);
    shortTp(x, 2000);
    expect(x.unasked()[0]).toMatchObject({ recallMs: 2000, diedMs: 2000 });
    x.r.tick(ALIVE);
    x.clock.t += 5000;
    stand(x);
    shortTp(x, 100);
    expect(x.unasked()[1]).toMatchObject({ recallMs: null, diedMs: null, useMs: null });
    for (const leave of ['reset', 'worldLeft'] as const) {
      const y = rig();
      y.r.actionSent(GameActionType.TeleToHouse);
      y.r.actionSent(GameActionType.Use, 1);
      y.r.tick(DEAD);
      y.r[leave]();
      y.r.reset();
      stand(y);
      y.r.serverMoved('blip', serverFramePoint(NEAR, 101, 60, 6), { indoors: true, cell: NEAR });
      expect(y.unasked()[0]).toMatchObject({ via: 'blip', recallMs: null, diedMs: null, useMs: null });
    }
  });

  it('a blip and a recreate read them too, measured to the placement', () => {
    const x = rig();
    stand(x);
    x.r.actionSent(GameActionType.TeleToMarketPlace);
    x.clock.t += 800;
    x.r.serverMoved('blip', serverFramePoint(NEAR, 101, 60, 6), { indoors: true, cell: NEAR });
    x.clock.t += 200;
    x.r.serverMoved('recreate', serverFramePoint(NEAR, 101, 60, 6), { indoors: true, cell: NEAR });
    expect(x.unasked().map((e) => [e.via, e.recallMs])).toEqual([['blip', 800], ['recreate', 1000]]);
  });

  it('a recall the server refused or cancelled is no recall; "too busy" and unrelated errors leave it', () => {
    for (const code of RECALL_REFUSAL_CODES) {
      const x = rig();
      stand(x);
      x.r.actionSent(GameActionType.TeleToLifestone);
      x.clock.t += 150;
      x.r.weenieError(code);
      shortTp(x, 20_000);
      expect(x.unasked()[0]).toMatchObject({ via: 'tp', recallMs: null });
    }
    expect(RECALL_REFUSAL_CODES.has(0x001d)).toBe(false);
    const x = rig();
    stand(x);
    x.r.actionSent(GameActionType.TeleToLifestone);
    x.r.weenieError(0x001d); // YoureTooBusy: a second /ls while the first recall runs
    x.r.weenieError(0x051d);
    shortTp(x, 15_000);
    expect(x.unasked()[0]).toMatchObject({ recallMs: 15_000 });
    // A refusal the page cannot tell (a chat line) and an unrelated teleport minutes later: the number says how long ago.
    const y = rig();
    stand(y);
    y.r.actionSent(GameActionType.TeleToLifestone);
    shortTp(y, 240_000);
    expect(y.unasked()[0].recallMs).toBe(240_000);
  });

  it('a spell counts by its SpellTable type and target, never by id', () => {
    const SELF = 0x50000001, OTHER = 0x50000002;
    expect(castTeleportsCaster(MetaSpellType.PortalRecall, null, SELF)).toBe(true);
    expect(castTeleportsCaster(MetaSpellType.PortalRecall, SELF, SELF)).toBe(true);
    expect(castTeleportsCaster(MetaSpellType.PortalSending, SELF, SELF)).toBe(true);
    expect(castTeleportsCaster(MetaSpellType.PortalSending, OTHER, SELF)).toBe(false);
    expect(castTeleportsCaster(MetaSpellType.PortalSending, OTHER, null)).toBe(false);
    expect(castTeleportsCaster(MetaSpellType.FellowPortalSending, OTHER, SELF)).toBe(true);
    for (const t of [MetaSpellType.PortalSummon, MetaSpellType.PortalLink, MetaSpellType.Enchantment, MetaSpellType.Projectile, MetaSpellType.Boost, 0, null, undefined]) {
      expect(castTeleportsCaster(t, null, SELF)).toBe(false);
    }
    const x = rig();
    stand(x);
    x.r.castSent(MetaSpellType.Projectile, OTHER, SELF);
    x.r.castSent(MetaSpellType.PortalSummon, null, SELF);
    shortTp(x, 3000);
    expect(x.unasked()[0]).toMatchObject({ recallMs: null });
    stand(x);
    x.r.castSent(MetaSpellType.PortalRecall, null, SELF);
    shortTp(x, 6200);
    expect(x.unasked()[1]).toMatchObject({ recallMs: 6200 });
  });

  it('the >50 m silence and the 6-per-page cap are unchanged with a recall or a death behind the teleport', () => {
    const x = rig();
    stand(x);
    x.r.actionSent(GameActionType.TeleToLifestone);
    x.r.tick(DEAD);
    x.r.teleported();
    x.r.serverMoved('tp', serverFramePoint(NEAR, 100 + UNASKED_SHORT_HOP_M + 0.5, 60, 6), { indoors: true, cell: NEAR });
    x.r.teleportArrived();
    expect(x.bodies).toEqual([]);
    for (let i = 0; i < MAX_UNASKED_EVENTS + 3; i++) {
      stand(x);
      x.r.actionSent(GameActionType.TeleToLifestone);
      shortTp(x, 100, 0);
    }
    expect(x.unasked()).toHaveLength(MAX_UNASKED_EVENTS);
  });

  it('the bridge keeps the three as bounded ms and nulls junk', () => {
    const x = rig();
    stand(x);
    x.r.actionSent(GameActionType.TeleToLifestone);
    x.r.tick(DEAD);
    x.r.actionSent(GameActionType.UseWithTarget);
    shortTp(x, 15_300);
    const sent = JSON.parse(x.bodies[x.bodies.length - 1]) as Record<string, unknown>;
    const kept = sanitizeClientPortal(sent) as unknown as Record<string, unknown>;
    expect(kept).toMatchObject({ via: 'tp', recallMs: 15_300, diedMs: 15_300, useMs: 15_300 });
    const junk = sanitizeClientPortal({ ...sent, recallMs: -1, diedMs: 'soon', useMs: 1e12 }) as unknown as Record<string, unknown>;
    expect(junk).toMatchObject({ recallMs: null, diedMs: null, useMs: null });
    // An older page's event has none of them.
    const old = sanitizeClientPortal({ ...sent, recallMs: undefined, diedMs: undefined, useMs: undefined }) as unknown as Record<string, unknown>;
    expect(old).toMatchObject({ recallMs: null, diedMs: null, useMs: null });
  });
});

describe('portal_unasked_move — the last MoveToState and Jump sent (TELEM.unasked-move-last-sends)', () => {
  it('nothing sent, or only AutonomousPositions: all three are null and the other fields are as before', () => {
    const { r, clock, unasked } = rig();
    r.serverMoved('blip', serverFramePoint(HILL, 100, 60, 20), { indoors: false, cell: HILL });
    expect(unasked()[0]).toMatchObject({ mtsMs: null, mtsDist: null, jumpMs: null });
    r.positionSent(serverFramePoint(HILL, 100, 60, 20), { cell: HILL, kind: 'ap', contact: true });
    clock.t += 250;
    r.serverMoved('blip', serverFramePoint(HILL, 103, 64, 20), { indoors: false, cell: HILL, airborne: false, animAirborne: false });
    const e = unasked()[1] as unknown as Record<string, unknown>;
    expect(e).toMatchObject({
      via: 'blip', dist: 5, dz: 0, sameBlock: true, indoors: false, transition: false, cell: 'c98c0021', fromCell: 'c98c0021',
      contactSent: true, contactMs: 250, apMs: 250, groundDz: 0, airborne: false, animAirborne: false,
      recallMs: null, diedMs: null, useMs: null, mtsMs: null, mtsDist: null, jumpMs: null,
    });
    // The whole body: the three new keys and nothing else beside what was there.
    expect(Object.keys(e).sort()).toEqual([
      'airborne', 'animAirborne', 'apMs', 'build', 'cell', 'contactMs', 'contactSent', 'diedMs', 'dist', 'dz', 'eid', 'era', 'fromCell', 'land', 'sentNearMs', 'sentNearDist', 'groundDz',
      'indoors', 'jumpMs', 'jump', 'mtsDist', 'mtsDz', 'mtsFirst', 'mtsMs', 'mtsVia', 'outcome', 'apDist', 'apTo', 'mtsCmd', 'mtsPrevCmd', 'mtsPrevMs', 'mts5', 'ap5', 'apLead5', 'moveMs', 'ctl', 'keyHeld', 'keyMs', 'resume', 'resumeMts', 'smType', 'smFwd', 'smMs', 'ownMove', 'stick', 'castMs', 'stood', 'stoodMs', 'stoodAgo', 'stoodSeq', 'stoodSeqEnd', 'bodyTo', 'bodyDist', 'fwdTo', 'stanceMs', 'mtsPrev2Cmd', 'mtsPrev2Ms', 'fpWas', 'fpNow', 'tpWas', 'tpNow', 'fFlags', 'fVel', 'echo', 'trail', 'hit', 'hitAt', 'sent', 'mtsPrevDist', 'turns', 'motion', 'portalM', 'recallMs', 'sameBlock', 'server', 'tp', 'trace', 'transition', 'useMs', 'via',
    ].sort());
  });

  it('mtsMs and mtsDist: the last MoveToState, measured to the last position sent, as dist is', () => {
    const { r, clock, unasked } = rig();
    r.positionSent(serverFramePoint(HILL, 100, 60, 20), { cell: HILL, kind: 'mts', contact: true });
    clock.t += 400;
    // The MoveToState was the last position sent: 0 m.
    r.serverMoved('blip', serverFramePoint(HILL, 100, 60, 20), { indoors: false, cell: HILL });
    expect(unasked()[0]).toMatchObject({ mtsMs: 400, mtsDist: 0, jumpMs: null, apMs: null });
    // AutonomousPositions since carry the body away from it; a later MoveToState replaces it.
    clock.t += 600;
    r.positionSent(serverFramePoint(HILL_NEXT, 106, 68, 20), { cell: HILL_NEXT, kind: 'ap', contact: true });
    clock.t += 500;
    r.serverMoved('blip', serverFramePoint(HILL, 100, 60, 20), { indoors: false, cell: HILL });
    expect(unasked()[1]).toMatchObject({ mtsMs: 1500, mtsDist: 10, apMs: 500, dist: 10, fromCell: 'c98c0029' });
    r.positionSent(serverFramePoint(HILL, 109, 72, 21.25), { cell: HILL, kind: 'mts', contact: false });
    r.positionSent(serverFramePoint(HILL, 109, 72, 33.25), { cell: HILL, kind: 'ap', contact: false });
    clock.t += 50;
    r.serverMoved('blip', serverFramePoint(HILL, 100, 60, 20), { indoors: false, cell: HILL });
    expect(unasked()[2]).toMatchObject({ mtsMs: 50, mtsDist: 12, apMs: 50 });
    expect(unasked()[2].contactMs).toBe(550);
  });

  it('sentDistance is the one distance: across landblocks in the server frame, null when a point is unknown', () => {
    expect(sentDistance(serverFramePoint(HILL, 190, 60, 20), serverFramePoint(0xca8c0001, 2, 60, 20))).toBeCloseTo(4, 6);
    expect(sentDistance(null, serverFramePoint(HILL, 1, 2, 3))).toBeNull();
    expect(sentDistance(serverFramePoint(HILL, 1, 2, 3), { x: NaN, y: 0, z: 0 })).toBeNull();
    // A MoveToState in the next landblock outdoors is measured in the shared frame.
    const { r, unasked } = rig();
    r.positionSent(serverFramePoint(HILL, 190, 60, 20), { cell: HILL, kind: 'mts', contact: true });
    r.positionSent(serverFramePoint(0xca8c0001, 2, 60, 20), { cell: 0xca8c0001, kind: 'ap', contact: true });
    r.serverMoved('blip', serverFramePoint(HILL, 190, 60, 20), { indoors: false, cell: HILL });
    expect(unasked()[0]).toMatchObject({ mtsDist: 4, dist: 4, sameBlock: false });
  });

  it('jumpMs: the Jump action through actionSent; no other action sets it, and a Jump sets nothing else', () => {
    const { r, clock, unasked } = rig();
    r.positionSent(serverFramePoint(HILL, 100, 60, 20), { cell: HILL, kind: 'ap', contact: true });
    r.actionSent(GameActionType.Use, 0x50000001);
    r.actionSent(GameActionType.Talk);
    clock.t += 100;
    r.serverMoved('blip', serverFramePoint(HILL, 101, 60, 20), { indoors: false, cell: HILL });
    expect(unasked()[0]).toMatchObject({ jumpMs: null, useMs: 100, recallMs: null });
    r.actionSent(GameActionType.Jump);
    clock.t += 1300;
    r.serverMoved('blip', serverFramePoint(HILL, 101, 60, 20), { indoors: false, cell: HILL });
    expect(unasked()[1]).toMatchObject({ jumpMs: 1300, mtsMs: null, mtsDist: null, useMs: 1400, recallMs: null, apMs: 1400 });
  });

  it('they start again where the contact fields do: an arrival, a world entry and a world exit; a blip keeps them', () => {
    const { r, clock, unasked } = rig();
    const send = (): void => {
      r.positionSent(serverFramePoint(HILL, 100, 60, 20), { cell: HILL, kind: 'mts', contact: true });
      r.actionSent(GameActionType.Jump);
    };
    send();
    clock.t += 200;
    // A short unasked PlayerTeleport reads the sends before it; sends in portal space belong to the next history.
    r.teleported();
    r.positionSent(serverFramePoint(HILL, 100, 60, 90), { cell: HILL, kind: 'mts', contact: false });
    clock.t += 300;
    r.serverMoved('tp', serverFramePoint(HILL, 103, 60, 20), { indoors: false, cell: HILL });
    expect(unasked()[0]).toMatchObject({ via: 'tp', dist: 3, mtsMs: 500, mtsDist: 0, jumpMs: 500 });
    r.positionPlaced(serverFramePoint(HILL, 103, 60, 20));
    r.teleportArrived();
    r.serverMoved('blip', serverFramePoint(HILL, 104, 60, 20), { indoors: false, cell: HILL });
    expect(unasked()[1]).toMatchObject({ mtsMs: null, mtsDist: null, jumpMs: null });
    // A forced position does not start them again.
    send();
    clock.t += 70;
    r.serverMoved('blip', serverFramePoint(HILL, 104, 60, 20), { indoors: false, cell: HILL });
    r.positionPlaced(serverFramePoint(HILL, 104, 60, 20));
    clock.t += 30;
    r.serverMoved('recreate', serverFramePoint(HILL, 104, 60, 20), { indoors: false, cell: HILL });
    expect(unasked()[2]).toMatchObject({ mtsMs: 70, mtsDist: 0, jumpMs: 70 });
    // After the placement the "from" is the placed point, 4 m from where the MoveToState was.
    expect(unasked()[3]).toMatchObject({ via: 'recreate', mtsMs: 100, mtsDist: 4, jumpMs: 100 });
    r.worldLeft();
    r.reset();
    r.serverMoved('blip', serverFramePoint(HILL, 104, 60, 20), { indoors: false, cell: HILL });
    expect(unasked()[4]).toMatchObject({ mtsMs: null, mtsDist: null, jumpMs: null });
  });

  it('every era: the shared MovementSync MoveToState feeds it (the AC1999 and Dark Majesty pages run the same sender)', () => {
    for (const era of ['eor', 'dm', 'ac1999']) {
      const IDLE: MovementState = { forward: false, backward: false, turnLeft: false, turnRight: false, strafeLeft: false, strafeRight: false, running: true };
      const pos = (localX: number, z: number): PlayerPosition => ({
        worldX: 0xc9 * 192 + localX, worldZ: 0x8c * 192 + 12, groundY: z, playerYaw: 0,
        landblock: HILL, localX, localY: 12, localZ: z, inDungeon: false, onGround: true,
      });
      const sent: unknown[] = [];
      const ms = new MovementSync({ sendMessage: (m: unknown) => { sent.push(m); } } as never, () => 1);
      const { r, clock, unasked } = rig(era);
      ms.onPositionSent = (f) => r.positionSent(serverFramePoint(f.cellId, f.x, f.y, f.z), { cell: f.cellId, kind: f.kind, contact: f.contact });
      ms.sendPositionNow(IDLE, pos(100, 20), 0); // MoveToState + AutonomousPosition
      clock.t += 900;
      ms.sendAutonomousPositionNow(pos(106, 28), 900);
      clock.t += 100;
      expect(sent).toHaveLength(3);
      r.serverMoved('blip', serverFramePoint(HILL, 100, 12, 20), { indoors: false, cell: HILL });
      expect(unasked()[0], era).toMatchObject({ era, via: 'blip', mtsMs: 1000, mtsDist: 10, apMs: 100, jumpMs: null });
    }
  });

  it('jump: what the last Jump was launched with and how high it got by the snap (TELEM.blip-jump-skill)', () => {
    const { r, clock, unasked, bodies } = rig();
    let high = 0;
    r.actionSent(GameActionType.Jump);
    r.jumped({ skill: 512, load: 0.834, power: 1, height: 6.271, reached: () => high });
    clock.t += 1600; high = 12.94;
    r.serverMoved('blip', serverFramePoint(HILL, 101, 60, 20), { indoors: false, cell: HILL });
    expect(unasked()[0]).toMatchObject({ jumpMs: 1600, jump: [512, 0.83, 1, 6.3, 12.9] });
    const sent = JSON.parse(bodies[bodies.length - 1]) as Record<string, unknown>;
    expect(sanitizeClientPortal(sent)).toMatchObject({ jump: [512, 0.83, 1, 6.3, 12.9] });
    for (const jump of [[512, 0.83, 1, 6.3], ['x', 0.83, 1, 6.3, 1], [512, 0.83, 7, 6.3, 1], 'junk', undefined]) {
      expect(sanitizeClientPortal({ ...sent, jump })).toMatchObject({ jump: null });
    }
    // An arrival starts it again, as it does jumpMs.
    r.teleportArrived();
    clock.t += 3000;
    r.serverMoved('blip', serverFramePoint(HILL, 110, 60, 20), { indoors: false, cell: HILL });
    expect(unasked().at(-1)).toMatchObject({ jumpMs: null, jump: null });
  });

  it('the bridge keeps the three, bounded, after useMs and before tp, and nulls junk', () => {
    const { r, clock, bodies } = rig('ac1999');
    r.positionSent(serverFramePoint(HILL, 100, 60, 20), { cell: HILL, kind: 'mts', contact: true });
    r.actionSent(GameActionType.Jump);
    clock.t += 800;
    r.positionSent(serverFramePoint(HILL, 100, 60, 32.34), { cell: HILL, kind: 'ap', contact: false });
    r.serverMoved('blip', serverFramePoint(HILL, 100, 60, 20), { indoors: false, cell: HILL });
    const sent = JSON.parse(bodies[bodies.length - 1]) as Record<string, unknown>;
    const kept = sanitizeClientPortal(sent) as unknown as Record<string, unknown>;
    expect(kept).toMatchObject({ outcome: 'portal_unasked_move', era: 'ac1999', via: 'blip', mtsMs: 800, mtsDist: 12.3, jumpMs: 800, apMs: 0 });
    const junk = sanitizeClientPortal({ ...sent, mtsMs: -1, mtsDist: 'far', jumpMs: 1e12 }) as unknown as Record<string, unknown>;
    expect(junk).toMatchObject({ mtsMs: null, mtsDist: null, jumpMs: null, apMs: 0 });
    // A page from before the fields: nulls.
    const { mtsMs: _a, mtsDist: _b, jumpMs: _c, ...old } = sent;
    expect(sanitizeClientPortal(old)).toMatchObject({ mtsMs: null, mtsDist: null, jumpMs: null });
    expect(JSON.stringify(sent).length).toBeLessThan(CLIENT_PREWORLD_MAX_BODY);
  });
});

describe('portal_unasked_move — the real recall commands reach the reporter (TELEM.unasked-move-own-recall)', () => {
  /** The era's real command table over a `send` that does what main.ts's does: every action goes through actionSent. */
  function commands(x: ReturnType<typeof rig>, style: 'eor' | 'ac1999' = 'eor') {
    const sent: number[] = [];
    const own: Record<string, unknown> = {
      send: (type: number) => { sent.push(type); x.r.actionSent(type); return true; },
      confirm: (_text: string, yes: () => void) => { yes(); },
      playerDescriptionFlags: () => null,
      print: () => {},
    };
    const ctx = new Proxy(own, { get: (t, k) => (typeof k === 'string' && k in t ? t[k] : () => undefined) }) as unknown as RetailCommandContext;
    const sys = new RetailCommandSystem(ctx, style);
    return { run: (line: string) => sys.onChatCommand(line, 1), sent };
  }
  const tpNearby = (x: ReturnType<typeof rig>, afterMs: number): void => {
    x.clock.t += afterMs;
    x.r.teleported();
    x.r.serverMoved('tp', serverFramePoint(ROOM, 110, 60, 6), { indoors: true, cell: ROOM });
  };

  it.each([
    ['@lifestone', GameActionType.TeleToLifestone],
    ['@lif', GameActionType.TeleToLifestone],
    ['@ls', GameActionType.TeleToLifestone],
    ['@marketplace', GameActionType.TeleToMarketPlace],
    ['@mar', GameActionType.TeleToMarketPlace],
    ['@mp', GameActionType.TeleToMarketPlace],
    ['@house recall', GameActionType.TeleToHouse],
    ['@hor', GameActionType.TeleToHouse],
    ['@hr', GameActionType.TeleToHouse],
    ['@house mansion_recall', GameActionType.TeleToMansion],
    ['@hom', GameActionType.TeleToMansion],
    ['@hoa', GameActionType.TeleToMansion],
    ['@allegiance hometown', GameActionType.RecallAllegianceHometown],
    ['@ah', GameActionType.RecallAllegianceHometown],
    ['@alh', GameActionType.RecallAllegianceHometown],
    ['@pkarena', GameActionType.TeleToPkArena],
    ['@pka', GameActionType.TeleToPkArena],
    ['@pklarena', GameActionType.TeleToPklArena],
    ['@pla', GameActionType.TeleToPklArena],
  ])('%s sends its recall, and the short teleport after it carries recallMs', (line, action) => {
    const x = rig();
    const { run, sent } = commands(x);
    x.r.positionSent(serverFramePoint(ROOM, 100, 60, 6), { cell: ROOM, kind: 'ap', contact: true });
    run(line);
    expect(sent).toEqual([action]);
    tpNearby(x, 14_000);
    expect(x.unasked()[0]).toMatchObject({ via: 'tp', dist: 10, recallMs: 14_000 });
  });

  it('@die is no recall (the death it causes is diedMs)', () => {
    const x = rig();
    const { run, sent } = commands(x);
    x.r.positionSent(serverFramePoint(ROOM, 100, 60, 6), { cell: ROOM, kind: 'ap', contact: true });
    run('@die');
    expect(sent).toEqual([GameActionType.Suicide]);
    tpNearby(x, 14_000);
    expect(x.unasked()[0]).toMatchObject({ recallMs: null, diedMs: null });
  });

  it('the 1999 command table sends none of them (@lifestone is its suicide: a death, not a recall)', () => {
    const x = rig('ac1999-retail');
    const { run, sent } = commands(x, 'ac1999');
    for (const line of ['@lifestone', '@ls', '@marketplace', '@house recall', '@hr', '@ah', '@pkarena']) run(line);
    expect(sent.length).toBeGreaterThan(0);
    for (const a of sent) expect(SELF_TELEPORT_ACTIONS.has(a)).toBe(false);
    x.r.positionSent(serverFramePoint(ROOM, 100, 60, 6), { cell: ROOM, kind: 'ap', contact: true });
    tpNearby(x, 3000);
    expect(x.unasked()[0]).toMatchObject({ era: 'ac1999-retail', recallMs: null });
  });
});

const HAS_PORTAL = existsSync(DAT_PATHS.portal);
describe.skipIf(!HAS_PORTAL)('portal_unasked_move — the end-of-retail SpellTable types behind castTeleportsCaster', () => {
  let typeOf: (name: string) => number | undefined;
  beforeAll(async () => {
    const { SpellTable } = await import('../packages/dat-parser/src/file-types/SpellTable.js');
    const { DatReader } = await import('../packages/dat-parser/src/DatReader.js');
    const table = new SpellTable(new DatReader(openDat(DAT_PATHS.portal).getFileData(0x0e00000e)!));
    const byName = new Map([...table.spells.values()].map((sp) => [sp.name, sp.metaSpellType]));
    typeOf = (name) => byName.get(name);
  });

  it('recall and sending spells teleport their caster; summons, ties and bolts do not', () => {
    for (const name of ['Lifestone Recall', 'Portal Recall', 'Primary Portal Recall', 'Secondary Portal Recall', 'Lifestone Sending', 'Recall Aphus Lassel']) {
      expect(typeOf(name), name).toBeDefined();
      expect(castTeleportsCaster(typeOf(name), null, 1), name).toBe(true);
    }
    for (const name of ['Summon Primary Portal I', 'Primary Portal Tie', 'Lifestone Tie', 'Flame Bolt I', 'Strength Self I']) {
      expect(typeOf(name), name).toBeDefined();
      expect(castTeleportsCaster(typeOf(name), null, 1), name).toBe(false);
    }
  });
});

describe('portal_unasked_move — what the last MoveToState was (TELEM.unasked-move-mts-source)', () => {
  const IDLE: MovementState = { forward: false, backward: false, turnLeft: false, turnRight: false, strafeLeft: false, strafeRight: false, running: true };
  const FWD: MovementState = { ...IDLE, forward: true };
  const pos = (localX: number, z: number): PlayerPosition => ({
    worldX: 0xc9 * 192 + localX, worldZ: 0x8c * 192 + 12, groundY: z, playerYaw: 0,
    landblock: HILL, localX, localY: 12, localZ: z, inDungeon: false, onGround: true,
  });
  const wired = (era = 'ac1999') => {
    const sent: unknown[] = [];
    const ms = new MovementSync({ sendMessage: (m: unknown) => { sent.push(m); } } as never, () => 1);
    const x = rig(era);
    ms.onPositionSent = (f) => x.r.positionSent(serverFramePoint(f.cellId, f.x, f.y, f.z), { cell: f.cellId, kind: f.kind, contact: f.contact, origin: f.origin });
    return { ms, sent, ...x };
  };

  it('no MoveToState: the three are null', () => {
    const { r, unasked } = rig();
    r.positionSent(serverFramePoint(HILL, 100, 60, 20), { cell: HILL, kind: 'ap', contact: true });
    r.serverMoved('blip', serverFramePoint(HILL, 100, 60, 20), { indoors: false, cell: HILL });
    expect(unasked()[0]).toMatchObject({ mtsMs: null, mtsDz: null, mtsVia: null, mtsFirst: null });
  });

  it('an input MoveToState at a stale height before the first frame after an arrival: mtsDz = −mtsDist, event, first (every era)', () => {
    for (const era of ['eor', 'dm', 'ac1999']) {
      const { ms, r, clock, unasked } = wired(era);
      // The arrival: the server placed us at z 74.4; its own MoveToState carries the server's z.
      r.positionPlaced(serverFramePoint(HILL, 100, 12, 74.4));
      r.teleportArrived();
      ms.sendMovementEventNow(IDLE, pos(100, 74.4), 0, 'arrival');
      clock.t += 200;
      // A key event before a frame ran: the height is the one from before the teleport (20), the place is right.
      ms.sendMovementEventNow(FWD, pos(100, 20), 200);
      clock.t += 26;
      // The frame: an AutonomousPosition where the body stands.
      ms.sendAutonomousPositionNow(pos(100, 74.4), 226);
      clock.t += 322;
      r.serverMoved('blip', serverFramePoint(HILL, 100, 12, 74.4), { indoors: false, cell: HILL });
      expect(unasked()[0], era).toMatchObject({ era, via: 'blip', dist: 0, mtsMs: 348, mtsDist: 54.4, mtsDz: -54.4, mtsVia: 'event', mtsFirst: true, apMs: 322 });
    }
  });

  it('the arrival\'s own MoveToState is named, and a level gap reads mtsDz 0', () => {
    const { ms, r, clock, unasked } = wired();
    r.positionPlaced(serverFramePoint(HILL, 100, 12, 20));
    r.teleportArrived();
    ms.sendMovementEventNow(IDLE, pos(100, 20), 0, 'arrival');
    clock.t += 30;
    ms.sendAutonomousPositionNow(pos(112, 20), 30);
    r.serverMoved('blip', serverFramePoint(HILL, 100, 12, 20), { indoors: false, cell: HILL });
    expect(unasked()[0]).toMatchObject({ mtsDist: 12, mtsDz: 0, mtsVia: 'arrival', mtsFirst: true });
  });

  it('each MovementSync caller is named; a MoveToState after an AutonomousPosition is not first', () => {
    const { ms, r, unasked } = wired();
    const last = () => { r.serverMoved('blip', serverFramePoint(HILL, 100, 12, 20), { indoors: false, cell: HILL }); const u = unasked(); return u[u.length - 1]; };
    ms.update(IDLE, pos(100, 20), 0); // the first frame: an AutonomousPosition
    ms.update(FWD, pos(100, 20), 16); // a key change seen by the frame
    expect(last()).toMatchObject({ mtsVia: 'update_state', mtsFirst: false, mtsDz: 0 });
    ms.sendMovementEventNow(IDLE, pos(100, 20), 400);
    expect(last()).toMatchObject({ mtsVia: 'event' });
    ms.sendPositionNow(IDLE, pos(100, 20), 800);
    expect(last()).toMatchObject({ mtsVia: 'position' });
    ms.sendSoulEmoteMotion(0x13000087, pos(100, 22.5), true);
    expect(last()).toMatchObject({ mtsVia: 'emote', mtsDz: 0, mtsDist: 0, mtsFirst: false }); // itself the last position sent
  });

  it('nothing new on the wire: the arrival MoveToState\'s bytes are the plain event\'s', () => {
    const a = wired(), b = wired();
    a.ms.sendMovementEventNow(FWD, pos(100, 20), 0, 'arrival');
    b.ms.sendMovementEventNow(FWD, pos(100, 20), 0);
    expect(a.sent).toHaveLength(1);
    expect(a.sent).toEqual(b.sent);
  });

  it('the bridge keeps the three after jumpMs and before tp, nulls junk, and both sides share the vocabularies', () => {
    expect([...BRIDGE_MOVE_SEND_ORIGINS]).toEqual([...MOVE_SEND_ORIGINS]);
    expect([...PORTAL_MTS_VIAS]).toEqual([...MOVE_SEND_ORIGINS, 'emote']);
    const { ms, r, clock, bodies } = wired();
    ms.sendMovementEventNow(FWD, pos(100, 20), 0, 'arrival');
    clock.t += 26;
    ms.sendAutonomousPositionNow(pos(100, 74.4), 26);
    r.serverMoved('blip', serverFramePoint(HILL, 100, 12, 74.4), { indoors: false, cell: HILL });
    const sent = JSON.parse(bodies[bodies.length - 1]) as Record<string, unknown>;
    const kept = sanitizeClientPortal(sent) as unknown as Record<string, unknown>;
    expect(kept).toMatchObject({ mtsDist: 54.4, mtsDz: -54.4, mtsVia: 'arrival', mtsFirst: true });
    const junk = sanitizeClientPortal({ ...sent, mtsDz: 'down', mtsVia: 'keyboard', mtsFirst: 1 }) as unknown as Record<string, unknown>;
    expect(junk).toMatchObject({ mtsDz: null, mtsVia: null, mtsFirst: null, mtsDist: 54.4 });
    const { mtsDz: _a, mtsVia: _b, mtsFirst: _c, ...old } = sent;
    expect(sanitizeClientPortal(old)).toMatchObject({ mtsDz: null, mtsVia: null, mtsFirst: null });
    expect(JSON.stringify(sent).length).toBeLessThan(CLIENT_PREWORLD_MAX_BODY);
  });
});

describe('portal_unasked_move — whose copy moved (TELEM.unasked-move-server-drift)', () => {
  const IDLE: MovementState = { forward: false, backward: false, turnLeft: false, turnRight: false, strafeLeft: false, strafeRight: false, running: true };
  const RUN: MovementState = { ...IDLE, forward: true };
  const pos = (localX: number, z = 20): PlayerPosition => ({
    worldX: 0xc9 * 192 + localX, worldZ: 0x8c * 192 + 12, groundY: z, playerYaw: 0,
    landblock: HILL, localX, localY: 12, localZ: z, inDungeon: false, onGround: true,
  });
  const wired = (era = 'ac1999') => {
    const sent: unknown[] = [];
    const ms = new MovementSync({ sendMessage: (m: unknown) => { sent.push(m); } } as never, () => 1);
    const x = rig(era);
    ms.onPositionSent = (f) => x.r.positionSent(serverFramePoint(f.cellId, f.x, f.y, f.z), { cell: f.cellId, kind: f.kind, contact: f.contact, origin: f.origin, motion: f.motion, copyLead: f.copyLead });
    return { ms, sent, ...x };
  };

  it('the motion letters of a MoveToState', () => {
    const base = { running: false, forwardCommand: 0, sidestepCommand: 0, turnCommand: 0, commands: [] };
    expect(moveToStateMotionCode(base)).toBe('');
    expect(moveToStateMotionCode({ ...base, running: true })).toBe('r');
    expect(moveToStateMotionCode({ ...base, running: true, forwardCommand: 0x45000005 })).toBe('fr');
    expect(moveToStateMotionCode({ ...base, forwardCommand: 0x45000006, sidestepCommand: 0x6500000f, turnCommand: 0x6500000d })).toBe('bst');
    expect(moveToStateMotionCode({ ...base, forwardCommand: 0x41000012 })).toBe('o');
    expect(moveToStateMotionCode({ ...base, commands: [{ motionCommand: 0x13000087, sequence: 1, autonomous: true, speed: 1 }] })).toBe('e');
  });

  it('nothing sent: nulls and zero counts', () => {
    const { r, unasked } = rig();
    r.serverMoved('blip', serverFramePoint(HILL, 100, 60, 20), { indoors: false, cell: HILL });
    expect(unasked()[0]).toMatchObject({
      apDist: null, apTo: null, mtsCmd: null, mtsPrevCmd: null, mtsPrevMs: null, mts5: 0, ap5: 0, moveMs: null,
      ctl: null, smType: null, smFwd: null, smMs: null, castMs: null,
    });
  });

  it('the server\'s copy ran on: we stood since the last AutonomousPosition, the last state it had was a run (every era)', () => {
    for (const era of ['eor', 'dm', 'ac1999']) {
      const { ms, r, clock, unasked } = wired(era);
      ms.update(IDLE, pos(100), 0); // first frame: AutonomousPosition
      ms.sendMovementEventNow(RUN, pos(100), 10); // W down
      r.bodyMoved();
      clock.t += 1100;
      ms.update({ ...RUN, movementEvent: undefined }, pos(104), 1110); // running: the 1 s rule sends where we are
      r.bodyMoved();
      // The server takes the body (a movement of our own guid); the key-up under its control sends nothing.
      r.ownServerMotion(8, 0);
      clock.t += 4000;
      // A key press takes control back: a MoveToState from where we stood.
      ms.sendMovementEventNow(IDLE, pos(104), 5110);
      clock.t += 33;
      r.serverMoved('blip', serverFramePoint(HILL, 143.7, 12, 20), { indoors: false, cell: HILL, controlled: false });
      expect(unasked()[0], era).toMatchObject({
        era, via: 'blip', dist: 39.7, mtsMs: 33, mtsDist: 0, apMs: 4033,
        apDist: 0, apTo: 39.7, mtsCmd: 'r', mtsPrevCmd: 'fr', mtsPrevMs: 5133, mts5: 1, ap5: 1, moveMs: 4033,
        ctl: false, smType: 8, smFwd: 0, smMs: 4033, castMs: null,
      });
    }
  });

  it('our copy ran on: the server still has the last AutonomousPosition', () => {
    const { ms, r, clock, unasked } = wired();
    ms.update(IDLE, pos(100), 0);
    r.castSent(null, 0x80000001, 0x50000001);
    clock.t += 2000;
    r.bodyMoved();
    ms.sendMovementEventNow(RUN, pos(139.7), 2000);
    clock.t += 40;
    r.serverMoved('blip', serverFramePoint(HILL, 100, 12, 20), { indoors: false, cell: HILL, controlled: true, keyHeld: false });
    expect(unasked()[0]).toMatchObject({ keyHeld: false, dist: 39.7, apDist: 39.7, apTo: 0, mtsCmd: 'fr', mtsPrevCmd: null, mtsPrevMs: null, mts5: 1, ap5: 1, moveMs: 40, ctl: true, castMs: 2040 });
  });

  it('BUG.server-runs-through-what-holds-us: apLead5 counts the positions sent only for the copy\'s lead', () => {
    const { ms, r, clock, unasked } = wired();
    ms.commandVelocity = () => ({ side: 0, forward: 9 });
    ms.update(IDLE, pos(100), 0);
    ms.sendMovementEventNow(RUN, pos(100), 0);
    // Held for 1.4 s: 9 m/s passes 4 m twice (the frame never changed since the first position).
    for (let t = 100; t <= 1400; t += 100) { clock.t += 100; ms.update(RUN, pos(100), t); }
    r.serverMoved('blip', serverFramePoint(HILL, 110, 12, 20), { indoors: false, cell: HILL, controlled: false });
    expect(unasked()[0]).toMatchObject({ mtsCmd: 'fr', ap5: 3, apLead5: 2 });
    expect(sanitizeClientPortal({ ...unasked()[0] })).toMatchObject({ apLead5: 2 });
  });

  it('TELEM.unasked-move-stood-why: the repro shape, forward sent at the arrival and a body that stood, says why (every era)', () => {
    for (const era of ['eor', 'dm', 'ac1999']) {
      const { ms, r, clock, unasked, bodies } = wired(era);
      r.teleportArrived();
      ms.sendMovementEventNow(RUN, pos(100), 0, 'arrival');
      // 4 s Hidden in the tunnel, then 5 s of frames that integrate nothing while forward is held.
      for (let i = 0; i < 250; i++) { clock.t += 16; r.bodyStood('h', 16); }
      for (let i = 0; i < 2; i++) { clock.t += 2500; r.bodyStood('q', 2500); }
      // The key comes up: no longer asked to move, and its MoveToState is 39 m from the server's copy.
      clock.t += 16; r.bodyStood(null, 16);
      ms.sendMovementEventNow(IDLE, pos(100), 9016);
      clock.t += 30;
      r.serverMoved('blip', serverFramePoint(HILL, 139.3, 12, 20), { indoors: false, cell: HILL, controlled: false });
      expect(unasked()[0], era).toMatchObject({ mtsCmd: 'r', mtsPrevCmd: 'fr', moveMs: null, stood: 'q5000h4000', stoodMs: 9000, stoodAgo: 30 });
      const kept = sanitizeClientPortal(JSON.parse(bodies[bodies.length - 1]) as Record<string, unknown>) as unknown as Record<string, unknown>;
      expect(kept, era).toMatchObject({ stood: 'q5000h4000', stoodMs: 9000, stoodAgo: 30 });
    }
  });

  it('the bridge keeps only a well-formed `stood`; a body that never stood sends nulls', () => {
    const { r, unasked, bodies } = wired();
    r.serverMoved('blip', serverFramePoint(HILL, 100, 12, 20), { indoors: false, cell: HILL });
    expect(unasked()[0]).toMatchObject({ stood: null, stoodMs: null, stoodAgo: null });
    const raw = JSON.parse(bodies[bodies.length - 1]) as Record<string, unknown>;
    const keep = (o: Record<string, unknown>) => sanitizeClientPortal({ ...raw, ...o }) as unknown as Record<string, unknown>;
    expect(keep({ stood: 'c400', stoodMs: 400, stoodAgo: 0 })).toMatchObject({ stood: 'c400', stoodMs: 400, stoodAgo: 0 });
    expect(keep({ stood: 'x400' }).stood).toBeNull();
    expect(keep({ stood: 'c400; drop table' }).stood).toBeNull();
    expect(keep({ stood: 'c'.repeat(40) }).stood).toBeNull();
    expect(keep({ stoodMs: -1, stoodAgo: 'soon' })).toMatchObject({ stoodMs: null, stoodAgo: null });
  });

  it('the 5 s counts forget older sends, and an arrival starts everything again', () => {
    const { ms, r, clock, unasked } = wired();
    ms.update(IDLE, pos(100), 0);
    for (let i = 1; i <= 4; i++) { clock.t += 1500; ms.sendMovementEventNow(i % 2 ? RUN : IDLE, pos(100 + i), i * 1500); }
    r.serverMoved('blip', serverFramePoint(HILL, 100, 12, 20), { indoors: false, cell: HILL });
    expect(unasked()[0]).toMatchObject({ mts5: 4, ap5: 0, mtsCmd: 'r', mtsPrevCmd: 'fr', mtsPrevMs: 1500 });
    r.ownServerMotion(0, 0x44000007);
    r.teleportArrived();
    r.serverMoved('blip', serverFramePoint(HILL, 100, 12, 20), { indoors: false, cell: HILL });
    expect(unasked()[1]).toMatchObject({ mts5: 0, ap5: 0, mtsCmd: null, mtsPrevCmd: null, smType: null, apDist: null, moveMs: null });
  });

  it('TELEM.unasked-move-own-moveto: the server\'s last walk order and what our body did with it, no portal watched (every era)', () => {
    const p = (x: number) => ({ x, y: 12, z: 20 });
    for (const era of ['eor', 'dm', 'ac1999']) {
      const { r, clock, unasked, bodies } = wired(era);
      const blip = () => { r.serverMoved('blip', serverFramePoint(HILL, 112, 12, 20), { indoors: false, cell: HILL }); return unasked()[unasked().length - 1].ownMove; };
      const kept = () => (sanitizeClientPortal(JSON.parse(bodies[bodies.length - 1]) as Record<string, unknown>) as unknown as Record<string, unknown>).ownMove;
      expect(blip(), era).toBeNull();
      r.serverMovement(6, { started: true, at: p(100), target: p(125) });
      clock.t += 2000;
      expect(blip()).toEqual([6, 2000, 25, null, null, null]);
      expect(kept()).toEqual([6, 2000, 25, null, null, null]);
      // The server's own stop: smType says only that; the order it ended is still told, and that the body never moved.
      r.moveToEnded(0x36, 'superseded', p(100));
      r.ownServerMotion(0, 0);
      clock.t += 600;
      expect(blip()).toEqual([6, 2600, 25, 'superseded', 600, 0]);
      expect(kept()).toEqual([6, 2600, 25, 'superseded', 600, 0]);
      r.serverMovement(6, { started: false, at: p(100), target: null });
      expect(blip()).toEqual([6, 0, null, 'not_started', 0, 0]);
      r.teleportArrived();
      expect(blip()).toBeNull();
      const raw = JSON.parse(bodies[bodies.length - 1]) as Record<string, unknown>;
      const san = (v: unknown) => (sanitizeClientPortal({ ...raw, ownMove: v }) as unknown as Record<string, unknown>).ownMove;
      expect(san([6, 'x', 1, null, null, null])).toBeNull();
      expect(san('6')).toBeNull();
      expect(san([6, 5, 1e9, 'drop table', -1, 'far'])).toEqual([6, 5, null, null, null, null]);
    }
  });

  it('the bridge keeps them, bounded, and nulls junk', () => {
    const { ms, r, clock, bodies } = wired();
    ms.update(IDLE, pos(100), 0);
    ms.sendMovementEventNow(RUN, pos(100), 5);
    ms.sendMovementEventNow(IDLE, pos(100), 300);
    r.ownServerMotion(0, 0x44000007);
    r.castSent(null, null, 1);
    r.bodyMoved();
    clock.t += 50;
    r.serverMoved('blip', serverFramePoint(HILL, 112, 12, 20), { indoors: false, cell: HILL, controlled: true, keyHeld: true });
    const sent = JSON.parse(bodies[bodies.length - 1]) as Record<string, unknown>;
    const kept = sanitizeClientPortal(sent) as unknown as Record<string, unknown>;
    expect(kept).toMatchObject({
      apDist: 0, apTo: 12, mtsCmd: 'r', mtsPrevCmd: 'fr', mtsPrevMs: 50, mts5: 2, ap5: 1, moveMs: 50,
      ctl: true, keyHeld: true, smType: 0, smFwd: 7, smMs: 50, castMs: 50,
    });
    const junk = sanitizeClientPortal({ ...sent, apDist: 'x', apTo: 1e9, mtsCmd: 'running', mtsPrevCmd: 7, mtsPrevMs: -1, mts5: 500, ap5: 1.5, moveMs: 'now', ctl: 1, keyHeld: 'W', smType: 999, smFwd: 0x10000, smMs: null, castMs: {} }) as unknown as Record<string, unknown>;
    expect(junk).toMatchObject({ apDist: null, apTo: null, mtsCmd: null, mtsPrevCmd: null, mtsPrevMs: null, mts5: null, ap5: null, moveMs: null, ctl: null, keyHeld: null, smType: null, smFwd: null, smMs: null, castMs: null });
    expect(JSON.stringify(sent).length).toBeLessThan(CLIENT_PREWORLD_MAX_BODY);
  });
});

describe('portal_unasked_move — the server\'s echoes of our own position before the snap (TELEM.unasked-move-echo-trail)', () => {
  const at = (x: number, z = -6) => serverFramePoint(0x01aa01d2, x, -86, z);
  const ap = { cell: 0x01aa01d2, kind: 'ap' as const, contact: true };

  it('no echo: an empty trail', () => {
    const { r, unasked } = rig('ac1999');
    r.serverMoved('blip', at(55, -12), { indoors: true, cell: 0x01aa01a9 });
    expect(unasked()[0].echo).toEqual([]);
  });

  it('its copy was with us and left: d 0, then growing with nothing sent between (every era)', () => {
    for (const era of ['eor', 'dm', 'ac1999']) {
      const { r, clock, unasked } = rig(era);
      r.positionSent(at(40), ap);
      clock.t += 100;
      r.serverEcho(at(40)); // it placed our AutonomousPosition
      clock.t += 1000;
      r.serverEcho(at(46, -6.5)); // its copy moved on its own
      clock.t += 1000;
      r.serverEcho(at(55, -12));
      clock.t += 400;
      r.serverMoved('blip', at(55, -12), { indoors: true, cell: 0x01aa01a9 });
      expect(unasked()[0].echo, era).toEqual([[2400, 0, 0, 100], [1400, 6, -0.5, 1100], [400, 16.2, -6, 2100]]);
    }
  });

  it('its copy never came along: d large right after each of our sends', () => {
    const { r, clock, unasked } = rig('ac1999');
    for (const x of [52, 47, 42]) {
      r.positionSent(at(x), ap);
      clock.t += 80;
      r.serverEcho(at(55, -12));
      clock.t += 500;
    }
    r.serverMoved('blip', at(55, -12), { indoors: true, cell: 0x01aa01a9 });
    const e = unasked()[0].echo;
    expect(e.map((x) => x[3])).toEqual([80, 80, 80]);
    expect(e.map((x) => x[1])).toEqual([6.7, 10, 14.3]);
  });

  it('keeps the last 8 within 10 s, measures an echo before any send as null, and starts again at an arrival', () => {
    const { r, clock, unasked } = rig('ac1999');
    r.serverEcho(at(40));
    clock.t += 11_000;
    for (let i = 0; i < 9; i++) { r.serverEcho(at(40)); clock.t += 100; }
    r.serverEcho(null);
    r.serverMoved('blip', at(41), { indoors: true, cell: 0x01aa01d2 });
    expect(unasked()[0].echo).toHaveLength(8);
    expect(unasked()[0].echo[0]).toEqual([800, null, null, null]);
    r.teleportArrived();
    r.serverMoved('blip', at(41), { indoors: true, cell: 0x01aa01d2 });
    expect(unasked()[1].echo).toEqual([]);
  });

  it('the bridge keeps the trail, bounded, and drops junk entries', () => {
    const { r, clock, bodies } = rig('ac1999');
    r.positionSent(at(40), ap);
    for (let i = 0; i < 8; i++) { clock.t += 300; r.serverEcho(at(40 + i * 2, -6 - i)); }
    r.serverMoved('blip', at(55, -12), { indoors: true, cell: 0x01aa01a9 });
    const sent = JSON.parse(bodies[bodies.length - 1]) as Record<string, unknown>;
    const kept = sanitizeClientPortal(sent) as unknown as Record<string, unknown>;
    expect(kept.echo).toEqual(sent.echo);
    expect((kept.echo as unknown[]).length).toBe(8);
    const junk = sanitizeClientPortal({ ...sent, echo: [[5, 1.5, -2, 30], 'x', [1, 2], [-1, 0, 0, 0], [7, 'far', 1e9, -3], ...Array(20).fill([1, 1, 1, 1])] }) as unknown as Record<string, unknown>;
    expect(junk.echo).toEqual([[5, 1.5, -2, 30], [7, null, null, null], [1, 1, 1, 1], [1, 1, 1, 1], [1, 1, 1, 1]]);
    expect(sanitizeClientPortal({ ...sent, echo: 'none' })).toMatchObject({ echo: null });
    const { echo: _e, ...old } = sent;
    expect(sanitizeClientPortal(old)).toMatchObject({ echo: null });
    expect(JSON.stringify(sent).length).toBeLessThan(CLIENT_PREWORLD_MAX_BODY);
  });
});

describe('portal_unasked_move — a snap right after a stop (TELEM.unasked-move-stop-overshoot)', () => {
  const DUNGEON = 0x01aa01d2;
  const IDLE: MovementState = { forward: false, backward: false, turnLeft: false, turnRight: false, strafeLeft: false, strafeRight: false, running: true };
  const RUN: MovementState = { ...IDLE, forward: true };
  const TURN_RUN: MovementState = { ...RUN, turnLeft: true };
  /** A body in the dungeon's frame, facing south (camera yaw 0: scene/AcHeading.ts). */
  const pos = (localY: number, z = -6): PlayerPosition => ({
    worldX: 0x01 * 192 + 40, worldZ: 0xaa * 192 + localY, groundY: z, playerYaw: 0,
    landblock: DUNGEON, localX: 40, localY, localZ: z, inDungeon: true, onGround: true,
  });
  const wired = (era = 'ac1999') => {
    const ms = new MovementSync({ sendMessage: () => {} } as never, () => 1);
    const x = rig(era);
    ms.onPositionSent = (f) => x.r.positionSent(serverFramePoint(f.cellId, f.x, f.y, f.z), { cell: f.cellId, kind: f.kind, contact: f.contact, origin: f.origin, motion: f.motion });
    const body = (p: PlayerPosition) => { const f = ms.peekFrame(p); return serverFramePoint(f.cellId, f.x, f.y, f.z); };
    return { ms, body, ...x };
  };
  const SOUTH = yawToAcHeading(0);

  it('the prod shape: run, turn, stop, then a forced position 7 m on along the run (every era)', () => {
    for (const era of ['eor', 'dm', 'ac1999']) {
      const { ms, r, clock, unasked, body, bodies } = wired(era);
      ms.update(IDLE, pos(-80), 0);
      ms.sendMovementEventNow(RUN, pos(-80), 10);
      clock.t += 900;
      ms.sendMovementEventNow(TURN_RUN, pos(-84), 910);
      clock.t += 400;
      ms.sendMovementEventNow(IDLE, pos(-86), 1310); // the stop, where the body then stays
      clock.t += 700;
      const stop = body(pos(-86));
      const to = { x: stop.x, y: stop.y - 7.1, z: stop.z };
      r.serverMoved('blip', to, { indoors: true, cell: DUNGEON, controlled: false, body: stop, heading: SOUTH, pkt: { fpWas: 4, fpNow: 5, tpWas: 9, tpNow: 9, flags: 0x34, vel: null } });
      expect(unasked()[0], era).toMatchObject({
        era, via: 'blip', dist: 7.1, mtsCmd: 'r', mtsPrevCmd: 'ftr', mtsPrevMs: 1100, mtsPrev2Cmd: 'fr', mtsPrev2Ms: 2000,
        bodyTo: 7.1, bodyDist: 0, fwdTo: 7.1, stanceMs: null, jumpMs: null, castMs: null,
        fpWas: 4, fpNow: 5, tpWas: 9, tpNow: 9, fFlags: 4, fVel: null,
      });
      const kept = sanitizeClientPortal(JSON.parse(bodies[bodies.length - 1]) as Record<string, unknown>) as unknown as Record<string, unknown>;
      expect(kept, era).toMatchObject({ bodyTo: 7.1, bodyDist: 0, fwdTo: 7.1, mtsPrev2Cmd: 'fr', mtsPrev2Ms: 2000, fpWas: 4, fpNow: 5, tpWas: 9, tpNow: 9, fFlags: 4, fVel: null, stanceMs: null });
    }
  });

  it('fwdTo reads ahead, behind and sideways of the body\'s facing; bodyDist is the body\'s own drift from the last position sent', () => {
    const at = (x: number, y: number) => serverFramePoint(DUNGEON, x, y, -6);
    const one = (to: ReturnType<typeof at>, heading: number, bodyAt = at(40, -86)) => {
      const { r, unasked } = rig('ac1999');
      r.positionSent(at(40, -86), { cell: DUNGEON, kind: 'ap', contact: true });
      r.serverMoved('blip', to, { indoors: true, cell: DUNGEON, body: bodyAt, heading });
      return unasked()[0];
    };
    expect(one(at(40, -93), SOUTH)).toMatchObject({ bodyTo: 7, fwdTo: 7, bodyDist: 0 });
    expect(one(at(40, -79), SOUTH)).toMatchObject({ bodyTo: 7, fwdTo: -7 });
    expect(one(at(47, -86), SOUTH)).toMatchObject({ bodyTo: 7, fwdTo: 0 });
    // AC heading 0 faces north (+y); a quarter turn counter-clockwise faces west (−x).
    expect(one(at(40, -79), 0)).toMatchObject({ fwdTo: 7 });
    expect(one(at(33, -86), Math.PI / 2)).toMatchObject({ fwdTo: 7 });
    // The body slid 3 m on past the last position sent, and the server put us 4 m beyond it: ahead of the body.
    expect(one(at(40, -93), SOUTH, at(40, -89))).toMatchObject({ dist: 7, bodyDist: 3, bodyTo: 4, fwdTo: 4 });
    // Height alone is no forward distance.
    expect(one({ ...at(40, -86), z: -1 }, SOUTH)).toMatchObject({ bodyTo: 5, fwdTo: 0 });
  });

  it('turns: the server copy\'s heading and the ones our messages carried, degrees right of our facing', () => {
    // Prod 2026-12-25 19:50Z / 2026-12-26 20:46Z: the copy ran 9 m the opposite way from the same start.
    const { r, unasked, bodies } = rig('classic-dereth-1-0');
    const at = serverFramePoint(HILL, 100, 60, 20);
    const deg = (d: number) => -d * Math.PI / 180; // AC headings grow counter-clockwise
    r.serverMoved('blip', at, { indoors: false, cell: HILL, body: at, heading: 0, pkt: { fpWas: 0, fpNow: 1, tpWas: 0, tpNow: 0, flags: 4, vel: null } });
    expect(unasked()[0]).toMatchObject({ turns: [null, null, null, null, null] });
    for (const d of [45, 90, 100, 10]) r.positionSent(at, { cell: HILL, kind: 'mts', contact: true, heading: deg(d) });
    r.positionSent(at, { cell: HILL, kind: 'ap', contact: true, heading: deg(10) });
    r.serverMoved('blip', at, { indoors: false, cell: HILL, body: at, heading: deg(10), pkt: { fpWas: 1, fpNow: 2, tpWas: 0, tpNow: 0, flags: 4, vel: null, heading: deg(-160) } });
    expect(unasked()[1]).toMatchObject({ turns: [-170, 80, 90, 0, 0] });
    const sent = JSON.parse(bodies[bodies.length - 1]) as Record<string, unknown>;
    expect(sanitizeClientPortal(sent)).toMatchObject({ turns: [-170, 80, 90, 0, 0] });
    expect(sanitizeClientPortal({ ...sent, turns: [1, 'x', 400, null, 2] })).toMatchObject({ turns: [1, null, null, null, 2] });
    expect(sanitizeClientPortal({ ...sent, turns: 'x' })).toMatchObject({ turns: null });
  });

  it('a sent position names the heading its frame carried: a MoveToState the one at input time', () => {
    const ms = new MovementSync({ sendMessage: () => {} } as never, () => 1);
    const headings: number[] = [];
    ms.onPositionSent = (f) => headings.push(Math.round(yawToAcHeading(f.heading) * 100) / 100);
    ms.update(IDLE, pos(-80), 0);
    headings.length = 0;
    ms.sendMovementEventNow(RUN, { ...pos(-80), playerYaw: 1, moveToStateYaw: 2 }, 10);
    ms.sendAutonomousPositionNow({ ...pos(-80), playerYaw: 1 });
    expect(headings).toEqual([2, 1]);
  });

  it('no body, heading or packet given: nulls (a PrivateUpdatePosition, a tp, an older caller)', () => {
    const { r, unasked } = rig();
    r.positionSent(serverFramePoint(HILL, 100, 60, 20), { cell: HILL, kind: 'ap', contact: true });
    r.serverMoved('blip', serverFramePoint(HILL, 103, 64, 20), { indoors: false, cell: HILL });
    r.serverMoved('blip', serverFramePoint(HILL, 103, 64, 20), { indoors: false, cell: HILL, body: { x: NaN, y: 0, z: 0 }, heading: NaN, pkt: null });
    r.serverMoved('blip', serverFramePoint(HILL, 103, 64, 20), { indoors: false, cell: HILL, body: serverFramePoint(HILL, 100, 60, 20) });
    for (const e of unasked().slice(0, 2)) {
      expect(e).toMatchObject({ bodyTo: null, bodyDist: null, fwdTo: null, stanceMs: null, mtsPrev2Cmd: null, mtsPrev2Ms: null, fpWas: null, fpNow: null, tpWas: null, tpNow: null, fFlags: null, fVel: null });
    }
    expect(unasked()[2]).toMatchObject({ bodyTo: 5, bodyDist: 0, fwdTo: null });
  });

  it('stanceMs: the combat mode change through actionSent, beside jumpMs and castMs; each starts again at an arrival', () => {
    const { r, clock, unasked } = rig('ac1999');
    const to = serverFramePoint(HILL, 100, 60, 20);
    r.positionSent(to, { cell: HILL, kind: 'ap', contact: true });
    r.actionSent(GameActionType.ChangeCombatMode);
    clock.t += 300;
    r.actionSent(GameActionType.Jump);
    clock.t += 200;
    r.castSent(null, null, 1);
    clock.t += 9000;
    r.serverMoved('blip', to, { indoors: false, cell: HILL });
    expect(unasked()[0]).toMatchObject({ stanceMs: 9500, jumpMs: 9200, castMs: 9000, useMs: null, recallMs: null });
    // A PlayerTeleport reads the sends before it; the arrival clears them.
    r.actionSent(GameActionType.ChangeCombatMode);
    clock.t += 50;
    r.teleported();
    clock.t += 4000;
    r.serverMoved('tp', serverFramePoint(HILL, 101, 60, 20), { indoors: false, cell: HILL });
    r.teleportArrived();
    expect(unasked()[1]).toMatchObject({ via: 'tp', stanceMs: 4050 });
    r.positionSent(to, { cell: HILL, kind: 'ap', contact: true });
    r.serverMoved('blip', to, { indoors: false, cell: HILL });
    expect(unasked()[2]).toMatchObject({ stanceMs: null, jumpMs: null, castMs: null });
  });

  it('the packet: stamps wrap to u16, only the three low flag bits are kept, and a velocity is sized', () => {
    expect(velocitySize(undefined, undefined, undefined)).toBeNull();
    expect(velocitySize(3, 4, 0)).toBe(5);
    expect(velocitySize(0, 0, 0)).toBe(0);
    expect(velocitySize(NaN, 0, 0)).toBeNull();
    const { r, unasked } = rig('eor');
    const to = serverFramePoint(HILL, 100, 60, 20);
    r.positionSent(to, { cell: HILL, kind: 'ap', contact: true });
    r.serverMoved('blip', to, { indoors: false, cell: HILL, pkt: { fpWas: 0xffff, fpNow: 0x10001, tpWas: 2, tpNow: 3, flags: 0x7f, vel: velocitySize(0, -4.26, 0.3) } });
    expect(unasked()[0]).toMatchObject({ fpWas: 0xffff, fpNow: 1, tpWas: 2, tpNow: 3, fFlags: 7, fVel: 4.3 });
  });

  it('the bridge keeps the twelve between stoodAgo and echo, bounded, and nulls junk; an older page sends none', () => {
    const { r, bodies } = rig('ac1999');
    const to = serverFramePoint(DUNGEON, 40, -93, -6);
    r.positionSent(serverFramePoint(DUNGEON, 40, -86, -6), { cell: DUNGEON, kind: 'mts', contact: true, motion: 'fr' });
    r.positionSent(serverFramePoint(DUNGEON, 40, -86, -6), { cell: DUNGEON, kind: 'mts', contact: true, motion: 'tr' });
    r.positionSent(serverFramePoint(DUNGEON, 40, -86, -6), { cell: DUNGEON, kind: 'mts', contact: true, motion: 'r' });
    r.actionSent(GameActionType.ChangeCombatMode);
    r.serverMoved('blip', to, { indoors: true, cell: DUNGEON, body: serverFramePoint(DUNGEON, 40, -86, -6), heading: SOUTH, pkt: { fpWas: 1, fpNow: 3, tpWas: 0, tpNow: 0, flags: 5, vel: 4.2 } });
    const sent = JSON.parse(bodies[bodies.length - 1]) as Record<string, unknown>;
    const kept = sanitizeClientPortal(sent) as unknown as Record<string, unknown>;
    const want = { bodyTo: 7, bodyDist: 0, fwdTo: 7, stanceMs: 0, mtsPrev2Cmd: 'fr', mtsPrev2Ms: 0, fpWas: 1, fpNow: 3, tpWas: 0, tpNow: 0, fFlags: 5, fVel: 4.2 };
    expect(sent).toMatchObject({ ...want, mtsCmd: 'r', mtsPrevCmd: 'tr' });
    expect(kept).toMatchObject(want);
    const junk = sanitizeClientPortal({ ...sent, bodyTo: 'far', bodyDist: 1e9, fwdTo: null, stanceMs: -1, mtsPrev2Cmd: 'running', mtsPrev2Ms: 1e12, fpWas: 0x10000, fpNow: 1.5, tpWas: '3', tpNow: -1, fFlags: 8, fVel: 5000 }) as unknown as Record<string, unknown>;
    expect(junk).toMatchObject({ bodyTo: null, bodyDist: null, fwdTo: null, stanceMs: null, mtsPrev2Cmd: null, mtsPrev2Ms: null, fpWas: null, fpNow: null, tpWas: null, tpNow: null, fFlags: null, fVel: null });
    expect(sanitizeClientPortal({ ...sent, fwdTo: -7.04 })).toMatchObject({ fwdTo: -7 });
    const old = { ...sent };
    for (const k of Object.keys(want)) delete old[k];
    expect(sanitizeClientPortal(old)).toMatchObject({ bodyTo: null, fwdTo: null, stanceMs: null, mtsPrev2Cmd: null, fpWas: null, fFlags: null, fVel: null });
    expect(JSON.stringify(sent).length).toBeLessThan(CLIENT_PREWORLD_MAX_BODY);
  });

  it('TELEM.unasked-move-net: the connection at the snap goes with it and the bridge keeps it (every era); none, no field', () => {
    for (const era of ['eor', 'classic-dereth', 'ac1999-retail']) {
      const bodies: string[] = [];
      const r = new PortalUseReporter({ endpoint: 'http://x/client-preworld', build: 'b1', trace: '0123456789abcdef', era: () => era, server: () => 'someworld', now: () => 1_000_000, snapshot: () => null, send: (_u, b) => { bodies.push(b); } });
      r.reset();
      r.positionSent(serverFramePoint(HILL, 100, 60, 20), { cell: HILL, kind: 'ap', contact: true });
      r.serverMoved('blip', serverFramePoint(HILL, 100, 20, 20), { indoors: false, cell: HILL });
      expect(JSON.parse(bodies[0]), era).not.toHaveProperty('net');
      r.setNetDiagnostics(() => ({ srvNaks: 3, resent: 7, gapResent: 4, unsatisfied: 0, txUnacked: 12 }));
      r.serverMoved('blip', serverFramePoint(HILL, 100, 20, 20), { indoors: false, cell: HILL });
      const kept = sanitizeClientPortal(JSON.parse(bodies[1]));
      expect(kept, era).toMatchObject({ outcome: 'portal_unasked_move', net: { srvNaks: 3, resent: 7, gapResent: 4, txUnacked: 12 } });
    }
  });
});
