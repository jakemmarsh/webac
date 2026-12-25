/**
 * OBS.portal-fail-teleport-state — what the page knows about the server's "Teleporting" state when a portal
 * does nothing.
 *
 * Prod (end of retail, ACE; three sessions on two servers by 2026-12-15): a walk-in with the body proven inside
 * the portal, and in one a Use answered UseDone(0) in 135 ms, got no teleport, no WeenieError and no chat line,
 * on a healthy link; a relog cured it. ACE's Portal.CheckUseRequirements (Portal.cs:127) refuses silently while
 * `player.Teleporting`, which Player.Teleport sets (Player_Location.cs:679) with the PlayerTeleport message and
 * only the client's LoginComplete clears (GameActionLoginComplete → Player.OnTeleportComplete,
 * Player_Location.cs:760). While it is set ACE also drops every position we send (GameActionMoveToState.cs:32,
 * GameActionAutonomousPosition.cs:30, Player_Tick.cs:417), so its own copy of the player stays at the arrival
 * point and it sends us no position echo. The same silence follows when ACE refuses our positions for another
 * reason (Player_Tick.cs ValidateMovement / the speed check return false with no message), with Teleporting
 * clear. Reading the client found no path that skips the LoginComplete, so this ledger names the cause the
 * next time: it rides on every portal failure event as `tp`.
 *
 * - `tpRecv` / `tpPlaced` / `lcSent`: PlayerTeleports received, their arrivals applied (the position update that
 *   follows each), and LoginCompletes sent, this world session (the login's LoginComplete included).
 * - `lcOwed`: the login or a PlayerTeleport has had no LoginComplete sent after it. True at a failure = the
 *   client left the server Teleporting (our bug). False = the client did its part.
 * - `tpMs` / `placedMs` / `lcMs`: ms since the last of each; null = none this session. `placedMs` null or older
 *   than `tpMs` = a teleport was announced and its position never applied.
 * - `tpKind`: the last PlayerTeleport ended a portal try the page was watching ('portal') or came with none
 *   ('other': a recall, a death, a server command).
 * - `echoMs`: ms since the server last sent our own position (ACE echoes each position it accepts). `echoDist`:
 *   that position's distance from the last one we sent, m. An old echo far from where we are while we move =
 *   the server is not taking our positions (Teleporting, or its movement checks).
 *
 * OBS.portal-teleport-unseen (2026-12-15) — one of those sessions' relog put the character inside the portal's
 * destination: the server HAD teleported it, and the page showed no tunnel and stayed put. These say where a
 * teleport the server made went:
 * - `echoTp`: own position updates, with no PlayerTeleport pending, whose teleport stamp was newer than ours.
 *   ACE's Player.Teleport sends the PlayerTeleport (which takes the next stamp) and then our position at the
 *   destination with that stamp (Player_Location.cs:686-694), so > 0 = the position came and its PlayerTeleport
 *   never reached the handler. Retail teleports on that stamp alone (SmartBox::HandleReceivedPosition
 *   @ 0x00453fd0: newer_event(TELEPORT_TS) → TeleportPlayer); ours needs the PlayerTeleport first.
 * - `tpIgnored`: PlayerTeleports the handler ignored because the page held no world session.
 * - `gateMs` / `gateQueued`: the session's event gate (PortalSpaceGate.ts) is holding now, for this long, with
 *   this many server messages queued behind it; null / 0 = not holding. A PlayerTeleport behind a hold is not
 *   in `tpRecv` yet.
 * With the connection's own `net` (NetDiagnostics: `rxTeleportAgoMs`, `fragDropped`, `fragSkipped`,
 * `pktAborts`): `net.rxTeleportAgoMs` fresh and `tpMs` old = lost between the connection and the handler (the
 * gate, `tpIgnored`); both old with `echoDist` far or `echoTp` > 0 = the server moved us and no PlayerTeleport
 * was dispatched (`fragDropped` / `fragSkipped` / `pktAborts` > 0 = ours dropped it; all 0 = it never arrived).
 *
 * BUG.portal-space-body-not-held (2026-12-20) — the cause the fields above pointed at: a key held in portal space
 * moved the body while the server still had it Hidden and Teleporting (a 5.3 m walk through a portal's centre,
 * unseen, on local ACE; 44.5 m unechoed in prod), because nothing held a Hidden body as retail does
 * (CPhysicsObj::UpdatePositionInternal @ 0x00512c30). These say whether that hold and its exit worked:
 * - `hidden`: the player's own PhysicsState has Hidden now. True long after `lcMs` = the server never answered
 *   our LoginComplete with the un-hiding SetState (it still has us Teleporting), and the body is held.
 * - `ownState` (OBS.portal-own-physics-state, 2026-12-20): the player's own PhysicsState as the server last sent
 *   it (our CreateObject, then every SetState on our guid), null before the first. ACE's walk-in fires only from the
 *   player's side of the collision report, and only while the player's state has ReportCollisions (0x8)
 *   (PhysicsObj.report_object_collision; Player.Teleport clears it, OnTeleportComplete sets it again unless the
 *   player is cloaked). A silent walk-in with a fresh echo and 0x8 clear here = the server's copy of us could not
 *   collide; 0x8 set = that arm is ruled out.
 * - `moveOwed`: frames this session in which our own physics moved the body while a LoginComplete was owed.
 *   0 since the fix; > 0 = a server that leaves the player un-Hidden while it waits for LoginComplete.
 * - `lcVia`: how the last LoginComplete went out: 'anim' at the teleport animation's end, 'contents' once the
 *   contained objects a pending send waited for arrived, 'valve' by the 15 s safety valve.
 * - `tunFailed` / `tunFails`: the last tunnel viewport's renderer could not start (no WebGL context), and how
 *   many did on this page (not reset by a world entry). The animation's timing no longer depends on it.
 *
 * OBS.arrival-held-by-server (2026-12-25) — whether the server is still running the player at all:
 * - `coTp` / `coMs`: world objects (not ourselves, nothing carried) the server created since the last PlayerTeleport
 *   (or the world entry), and ms since the last one.
 * - `ageMs`: ms since the server's last Age update for us. ACE's Player_Tick sends one every 7 s, and only for a player
 *   its landblock ticks: much older than that on a fresh link = the server answers our messages and no longer runs the
 *   player. null = never sent this session (a server that has no such update).
 *
 * Privacy: counts, durations, one distance and closed tokens. No position, cell, name or guid.
 * Eras: all three; GDLE and the AC1999 server take the same LoginComplete (Movement1999.ts passes 0xA1 through).
 */

export const TELEPORT_KINDS = ['portal', 'other'] as const;
export type TeleportKind = typeof TELEPORT_KINDS[number];
/** LoginCompleteNotifier's LOGIN_COMPLETE_VIAS (kept in step by tests/verify-portal-space-body-held.ts). */
export const TELEPORT_LC_VIAS = ['anim', 'contents', 'valve'] as const;
export type TeleportLcVia = typeof TELEPORT_LC_VIAS[number];

/** Counts are capped (a macro's session teleports thousands of times). */
export const TELEPORT_COUNT_MAX = 9999;
/** Durations are capped at a day. */
export const TELEPORT_MS_MAX = 86_400_000;
/** Distances are capped (the world is 49 km across). */
export const TELEPORT_ECHO_DIST_MAX = 99_999;

export interface TeleportState {
  tpRecv: number;
  tpPlaced: number;
  lcSent: number;
  lcOwed: boolean;
  tpMs: number | null;
  placedMs: number | null;
  lcMs: number | null;
  tpKind: TeleportKind | null;
  echoMs: number | null;
  /** m, 0.1. */
  echoDist: number | null;
  echoTp: number;
  tpIgnored: number;
  gateMs: number | null;
  gateQueued: number;
  hidden: boolean;
  /** Our own PhysicsState bits as the server last sent them (uint32); null = none yet. */
  ownState: number | null;
  moveOwed: number;
  lcVia: TeleportLcVia | null;
  tunFailed: boolean | null;
  tunFails: number;
  coTp: number;
  coMs: number | null;
  ageMs: number | null;
}

/** The session event gate now (GatedEventQueue.heldMs / queuedCount). */
export interface EventGateState { heldMs: number | null; queued: number }

interface Point { x: number; y: number; z: number }

const finite = (p: Point | null | undefined): p is Point =>
  !!p && Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z);
const since = (now: number, at: number | null): number | null =>
  (at === null ? null : Math.min(TELEPORT_MS_MAX, Math.max(0, Math.round(now - at))));
const bump = (n: number): number => Math.min(TELEPORT_COUNT_MAX, n + 1);

export class TeleportLedger {
  private tpRecv = 0;
  private tpPlaced = 0;
  private lcSent = 0;
  private lcOwed = false;
  private tpAt: number | null = null;
  private placedAt: number | null = null;
  private lcAt: number | null = null;
  private tpKind: TeleportKind | null = null;
  private echoAt: number | null = null;
  private echo: Point | null = null;
  private echoTp = 0;
  private tpIgnored = 0;
  /** Not reset by a world entry: the player's CreateObject (which sets it) can come either side of it. */
  private hidden = false;
  /** Not reset by a world entry, as `hidden`. */
  private ownStateBits: number | null = null;
  private moveOwed = 0;
  private lcVia: TeleportLcVia | null = null;
  /** Page-wide (a login's tunnel can mount before the world entry resets the rest). */
  private tunFailed: boolean | null = null;
  private tunFails = 0;
  private coTp = 0;
  private coAt: number | null = null;
  private ageAt: number | null = null;

  /** The login or a PlayerTeleport has had no LoginComplete sent after it (`lcOwed`). */
  get owed(): boolean { return this.lcOwed; }
  /** Our own PhysicsState has Hidden now (`hidden`). */
  get isHidden(): boolean { return this.hidden; }

  /** A world entry: the server holds a new login Teleporting until its LoginComplete (Player_Networking.cs:25). */
  entered(): void {
    this.tpRecv = 0;
    this.tpPlaced = 0;
    this.lcSent = 0;
    this.lcOwed = true;
    this.tpAt = null;
    this.placedAt = null;
    this.lcAt = null;
    this.tpKind = null;
    this.echoAt = null;
    this.echo = null;
    this.echoTp = 0;
    this.tpIgnored = 0;
    this.moveOwed = 0;
    this.lcVia = null;
    this.coTp = 0;
    this.coAt = null;
    this.ageAt = null;
  }

  /** The server created a world object (not the player, not a carried item). */
  objectCreated(now: number): void { this.coTp = bump(this.coTp); this.coAt = now; }

  /** The server's Age update for the player (ACE Player_Tick, every 7 s). */
  ageUpdated(now: number): void { this.ageAt = now; }

  /** PlayerTeleport (0xF751). */
  teleportReceived(now: number, kind: TeleportKind): void {
    this.tpRecv = bump(this.tpRecv);
    this.lcOwed = true;
    this.tpAt = now;
    this.tpKind = kind;
    this.coTp = 0;
  }

  /** The position update that follows a PlayerTeleport was applied (the arrival). */
  arrivalPlaced(now: number): void {
    this.tpPlaced = bump(this.tpPlaced);
    this.placedAt = now;
  }

  /** The LoginComplete game action went to the connection. */
  loginCompleteSent(now: number, via: TeleportLcVia | null = null): void {
    this.lcSent = bump(this.lcSent);
    this.lcOwed = false;
    this.lcAt = now;
    this.lcVia = via !== null && (TELEPORT_LC_VIAS as readonly string[]).includes(via) ? via : null;
  }

  /** Our own PhysicsState's Hidden bit (the CreateObject's, then every SetState on our guid). */
  ownHidden(hidden: boolean): void { this.hidden = hidden === true; }

  /** Our own PhysicsState, whole (the same two sources as ownHidden). */
  ownState(state: number): void { this.ownStateBits = Number.isFinite(state) ? state >>> 0 : null; }

  /** A frame in which our own physics moved the body; counted while a LoginComplete is owed. */
  bodyMoved(): void { if (this.lcOwed) this.moveOwed = bump(this.moveOwed); }

  /** A tunnel viewport mounted; `ok` false = its renderer could not start. */
  tunnelMounted(ok: boolean): void {
    this.tunFailed = ok !== true;
    if (this.tunFailed) this.tunFails = bump(this.tunFails);
  }

  /** A PlayerTeleport the handler ignored (no world session). */
  teleportIgnored(): void { this.tpIgnored = bump(this.tpIgnored); }

  /**
   * The server sent our own position (server frame, m). `teleportAhead`: no PlayerTeleport was pending and the
   * update's teleport stamp was newer than ours.
   */
  selfEcho(now: number, p: Point | null, teleportAhead = false): void {
    if (teleportAhead) this.echoTp = bump(this.echoTp);
    if (!finite(p)) return;
    this.echoAt = now;
    this.echo = { x: p.x, y: p.y, z: p.z };
  }

  /** The state now; `lastSent` = the last position the server was told (server frame), for `echoDist`. */
  state(now: number, lastSent: Point | null, gate: EventGateState | null = null): TeleportState {
    const held = gate && typeof gate.heldMs === 'number' && Number.isFinite(gate.heldMs) ? gate.heldMs : null;
    const queued = gate && Number.isFinite(gate.queued) ? gate.queued : 0;
    const d = this.echo && finite(lastSent)
      ? Math.hypot(this.echo.x - lastSent.x, this.echo.y - lastSent.y, this.echo.z - lastSent.z) : null;
    return {
      tpRecv: this.tpRecv,
      tpPlaced: this.tpPlaced,
      lcSent: this.lcSent,
      lcOwed: this.lcOwed,
      tpMs: since(now, this.tpAt),
      placedMs: since(now, this.placedAt),
      lcMs: since(now, this.lcAt),
      tpKind: this.tpKind,
      echoMs: since(now, this.echoAt),
      echoDist: d === null || !Number.isFinite(d) ? null : Math.min(TELEPORT_ECHO_DIST_MAX, Math.round(d * 10) / 10),
      echoTp: this.echoTp,
      tpIgnored: this.tpIgnored,
      gateMs: held === null ? null : Math.min(TELEPORT_MS_MAX, Math.max(0, Math.round(held))),
      gateQueued: Math.min(TELEPORT_COUNT_MAX, Math.max(0, Math.round(queued))),
      hidden: this.hidden,
      ownState: this.ownStateBits,
      moveOwed: this.moveOwed,
      lcVia: this.lcVia,
      tunFailed: this.tunFailed,
      tunFails: this.tunFails,
      coTp: this.coTp,
      coMs: since(now, this.coAt),
      ageMs: since(now, this.ageAt),
    };
  }
}
