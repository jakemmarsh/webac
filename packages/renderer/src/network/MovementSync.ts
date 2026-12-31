/**
 * MovementSync — sends player movement state to the ACE server.
 *
 * Two message types:
 *   1. MoveToState (GameAction 0xF61C): sent when movement keys change (start/stop moving)
 *   2. AutonomousPosition (0xF753): retail's position-event rule, checked
 *      every frame — see shouldSendPositionEvent (CommandInterpreter::
 *      ShouldSendPositionEvent @ 006b45e0). It fires on ANY change of the
 *      player's position, keyed-in or not (collision push-out, sliding,
 *      landing, a server MoveTo), so ACE — which adopts our reported
 *      position as Player.Location (Player_Tick.cs UpdatePlayerPosition) —
 *      never keeps a stale one.
 *
 * Wire construction (RawMotionState packed flags + conditional fields,
 * Position landblock+xyz+quaternion, sequence numbers) lives in
 * @ac/network's buildMoveToStatePayload / buildAutonomousPositionPayload
 * (GAP.87) — this file only derives the MotionCommand/Position field
 * values from local state and calls those shared builders.
 */

import { ServerCopyLead, type CommandVelocity } from './ServerCopyLead.js';
import {
  serializeGameAction,
  GameActionType, GameMessageGroup,
  buildMoveToStatePayload, buildAutonomousPositionPayload, buildJumpActionPayload,
  PhysicsTimestamp,
} from '@ac/network';
import type { NetConnection, RawMotionStateFields, MovementPositionFields } from '@ac/network';
import { MotionCommand, MotionStance } from '../animation/MotionCommands.js';
import { acQuaternionFromYaw } from '../scene/AcHeading.js';

const MC_WALK_FORWARD     = MotionCommand.WalkForward;
const MC_WALK_BACKWARDS   = MotionCommand.WalkBackwards;
const MC_TURN_RIGHT       = MotionCommand.TurnRight;
const MC_TURN_LEFT        = MotionCommand.TurnLeft;
const MC_SIDESTEP_RIGHT   = MotionCommand.SideStepRight;
const MC_SIDESTEP_LEFT    = MotionCommand.SideStepLeft;

const STANCE_NON_COMBAT   = MotionStance.NonCombat;

/** Stand-in contact plane when the caller supplies none (grounded, plane unknown). */
const LEVEL_PLANE: ContactPlane = { nx: 0, ny: 0, nz: 1, d: 0 };

/**
 * CommandInterpreter::time_between_position_events — 1.0 s (the constructor
 * @ 006b3e40 stores the double 0x3ff00000_00000000), in ms.
 */
export const TIME_BETWEEN_POSITION_EVENTS_MS = 1000;
/** ::F_EPSILON (0.0002) — Frame::is_equal / Plane::operator== tolerance. */
export const POSITION_EVENT_EPSILON = 0.0002;
// Heartbeat: send encrypted position update even when idle to prevent
// ACE session timeout (60s). Cleartext ACK packets alone may not reset
// the server's timeout because they don't advance ISAAC state.
const HEARTBEAT_INTERVAL = 20_000; // 20 seconds — well within 60s timeout

/** CameraSet::m_LastServerMessage + 0.5 (0x3fe0000000000000) — the mouse-turn resend, ms. */
const TURN_SPEED_RESEND_MS = 500;

/**
 * The raw motion the player's input asks for. Each axis is its CommandList
 * head (CameraController: CommandList::AddCommand @ 006b4b80 keeps the most
 * recent press first, ApplyListHeadMovement @ 006b3510 applies only the
 * head), so at most one of forward / backward, turnLeft / turnRight and
 * strafeLeft / strafeRight is set — the MoveToState fields are those heads.
 */
export interface MovementState {
  forward: boolean;
  backward: boolean;
  turnLeft: boolean;
  turnRight: boolean;
  strafeLeft: boolean;
  strafeRight: boolean;
  running: boolean;  // current_holdkey: Shift XOR Run as Default (true = run)
  /** Autorun: the forward command carries HoldKey_Run itself (ForwardHoldKey). */
  forwardHoldRun?: boolean;
  /**
   * CameraController.movementEvents: the count of movement events the
   * command interpreter has raised (a key-down, a key-up while not server
   * controlled, the autorun toggle, Stop Moving). When given, a MoveToState
   * goes out when it changes — retail sends one per input event, even one
   * that changes no list head — rather than on a change of the heads.
   */
  movementEvent?: number;
  /**
   * The run toggle (CharacterOption RunAsDefaultMovement; auto-run), as
   * opposed to the hold-run key (Shift). Retail sends a movement event when
   * the toggle changes (CommandInterpreter::UpdateToggleRun @ 006b3c80 →
   * SendMovementEvent) but not when the hold key does: SetHoldRun @ 006b3370
   * only calls CMotionInterp::set_hold_run @ 00528b70 on the local motion
   * state, and the next movement event carries the new hold key. The retail
   * A/B shift-toggle scenario shows it: two MoveToStates for a run with two
   * Shift taps (docs/movement-ab.md). When given, a change of `running` with
   * an unchanged `runToggle` sends nothing; when omitted, any change sends.
   */
  runToggle?: boolean;
  /** The turn's speed (Use Mouse Turning: min(2 × |mouse x|, 1.5)); 1 when omitted. */
  turnSpeed?: number;
  /**
   * CommandInterpreter::controlled_by_server (CameraController.
   * controlledByServer), or the frame UseTime took control back: the state
   * changes the player's lists see now are not movement events — a key-up
   * under server control only runs NukeCommand, and UseTime's
   * TakeControlFromServer sends nothing. The change is absorbed (the next
   * real event carries the whole state); the AutonomousPosition rule runs on.
   */
  serverControlled?: boolean;
  /**
   * CMotionInterp::standing_longjump: a jump charge that began standing
   * still. SendMovementEvent @ 006b4680 packs it as the ContactLongJump 0x2
   * bit of every MoveToState while it is set (ACE then ignores the forward /
   * sidestep commands for peers — MovementData.cs:104/123).
   */
  standingLongJump?: boolean;
  /**
   * The jump power bar is charging (ClientCombatSystem::jump_pending). Its
   * start is ClientCombatSystem::CommenceJump @ 0056af90, which sends a
   * movement event (cmdinterp vtable +0x4c, SendMovementEvent) whatever the
   * keys are; its end (DoJump @ 0056b110 → FinishJump @ 0056a9b0, which
   * clears standing_longjump directly) sends none — the Jump action follows.
   */
  jumpCharging?: boolean;
  /**
   * VISUAL.emote-poses-not-held — a held forward-command substate from the
   * emote input actions (ACCmdInterp::OnAction → SetMotion(cmd, true):
   * Crouch 0x41000012, Sitting 0x41000013, Sleeping 0x41000014). It is the
   * raw forward_command while no forward / backward key is held.
   */
  substate?: number;
}

export interface PlayerPosition {
  worldX: number;
  worldZ: number;    // Three.js Z = AC Y
  groundY: number;   // Three.js Y = AC Z (height)
  playerYaw: number; // radians, CameraController convention (0 faces south) — see scene/AcHeading.ts
  /**
   * The heading at input time, before this frame's physics turned the
   * player. Retail's CommandInterpreter sends the MoveToState from input
   * handling, ahead of the physics tick, so a turn's first MoveToState carries
   * the pre-turn heading (retail capture: 0°; ours stamped 16°). Used for the
   * MoveToState only; AutonomousPosition reports the current heading.
   */
  moveToStateYaw?: number;
  landblock: number; // full landblock ID (0xXXYYFFFF for outdoor)
  localX: number;    // position within landblock (AC X, 0-192)
  localY: number;    // position within landblock (AC Y, 0-192)
  localZ: number;    // height (AC Z)
  inDungeon: boolean;
  /**
   * Outdoors, the surface building's interior cell the player stands in
   * (0xXXYY01xx; 0 or absent = an outdoor land cell). Retail
   * CommandInterpreter::SendPositionEvent @ 006b4770 sends m_position, whose
   * cell is that EnvCell; reporting the land cell instead had ACE store an
   * outdoor cell inside a building and relocate the player at the next login.
   */
  surfaceCell?: number;
  /**
   * The contact plane (see ContactPlane), read lazily by the position-event
   * rule. Omitted = only contact presence (onGround) is compared.
   */
  contactPlane?: () => ContactPlane | null;
  /** GAP.7 — TRUE when the player is on the ground. ACE reads this byte
   *  (GameActionAutonomousPosition.cs:26 LastContact; MoveToState contact)
   *  and only integrates server-side fall physics while it's FALSE — with
   *  it hardcoded to Contact, HandleFallingDamage could never trigger. */
  onGround?: boolean;
  /** The body waits for the server (portal space, Hidden, the destination's cells) or is dead: no command moves it. */
  waiting?: boolean;
}

/**
 * The plane the player stands on (CPhysicsObj::contact_plane), in AC
 * landblock-local space (Z up): N·p + d = 0. null = no contact (airborne).
 */
export interface ContactPlane { nx: number; ny: number; nz: number; d: number }

/** What the last AutonomousPosition carried (CommandInterpreter::last_sent_position / last_sent_contact_plane). */
export interface SentPositionEvent {
  cellId: number;
  x: number; y: number; z: number;
  qw: number; qx: number; qy: number; qz: number;
  contactPlane: ContactPlane | null;
}

/**
 * The contact plane from a floor normal in Three.js axes (Y up) and a point
 * on that floor (world X, world Z, floor height): AC axes are (x, z, y), and
 * d = −N·P. World coordinates (not block-local) are fine — planes are only
 * compared within one cell.
 */
export function contactPlaneFromNormal(
  n: { x: number; y: number; z: number }, worldX: number, worldZ: number, floorY: number,
): ContactPlane {
  const nx = n.x, ny = n.z, nz = n.y;
  return { nx, ny, nz, d: -(nx * worldX + ny * worldZ + nz * floorY) };
}

type PositionFrame =Omit<SentPositionEvent, 'cellId' | 'contactPlane'>;

const within = (a: number, b: number): boolean => Math.abs(a - b) <= POSITION_EVENT_EPSILON;

/** Frame::is_equal @ 00424c30 — origin (Vector3Math::AreEqual, |Δ| ≤ ε) and quaternion (|Δ| < ε). */
export function framesEqual(a: PositionFrame, b: PositionFrame): boolean {
  return within(a.x, b.x) && within(a.y, b.y) && within(a.z, b.z)
    && Math.abs(a.qw - b.qw) < POSITION_EVENT_EPSILON && Math.abs(a.qx - b.qx) < POSITION_EVENT_EPSILON
    && Math.abs(a.qy - b.qy) < POSITION_EVENT_EPSILON && Math.abs(a.qz - b.qz) < POSITION_EVENT_EPSILON;
}

/** Plane::operator== @ 006b3dd0 (N within ε, d under ε); no contact compares by presence. */
export function contactPlanesEqual(a: ContactPlane | null, b: ContactPlane | null): boolean {
  if (!a || !b) return a === b;
  return within(a.nx, b.nx) && within(a.ny, b.ny) && within(a.nz, b.nz) && Math.abs(a.d - b.d) < POSITION_EVENT_EPSILON;
}

/**
 * CommandInterpreter::ShouldSendPositionEvent @ 006b45e0, run every frame by
 * CommandInterpreter::UseTime @ 006b3bf0 (→ SendPositionEvent @ 006b4770):
 *   - once time_between_position_events (1 s) has passed since the last
 *     position OR movement event: send iff the cell or the frame changed
 *     since the last sent position;
 *   - inside that second: send iff the cell changed, or the contact plane
 *     changed (landing, stepping onto another polygon).
 * `last` null = nothing sent yet (retail's last_sent_position starts at cell
 * 0, so the first frame always sends). `contactPlane` is read lazily — only
 * the inside-the-window branch with an unchanged cell needs it.
 */
export function shouldSendPositionEvent(
  last: SentPositionEvent | null,
  lastSentTimeMs: number,
  cur: Omit<SentPositionEvent, 'contactPlane'>,
  contactPlane: () => ContactPlane | null,
  nowMs: number,
): boolean {
  if (last === null || last.cellId !== cur.cellId) return true;
  if (nowMs - lastSentTimeMs > TIME_BETWEEN_POSITION_EVENTS_MS) return !framesEqual(last, cur);
  return !contactPlanesEqual(last.contactPlane, contactPlane());
}

/**
 * BUG.stale-surface-cell-sent — how far a body may be from a surface interior cell and still name it in an
 * outgoing position: the backstop behind DungeonCollision's strayScope, which keeps a cell only within
 * STRAY_CELL_REACH of it. Past it the position names a cell the body is not in (Coldeve 2026-11-06: cell
 * 0xA9B40162 at local y −156, the player 200 m away in 0xA9B3), and the land cell goes out instead.
 *
 * BUG.surface-cell-guard-far-rooms — measured from the cell's own bounds (MovementSync.surfaceCellBounds), not
 * from its landblock: the walk-in complexes entered through a building's door have rooms far outside their
 * block (end of retail: 3,975 walkable cells in 11 blocks lie more than 96 m outside it, 0x200F's to y −927,
 * 0x76E901A6 at y 290; Dark Majesty 1.1: 790 in 0x1A8E / 0xF784). Measured from the block, the guard told ACE
 * a player walking in 0x76E9's rooms (prod 2026-12-04) stood on 0x76EA's land cell above them. The block frame
 * (surfaceCellFrameSane) is only the fallback for a cell whose bounds are unknown.
 */
export const SURFACE_CELL_FRAME_SLACK = 96;

/** A surface interior cell's frame (origin relative to the cell's landblock) a body could be in, the cell's bounds unknown. */
export function surfaceCellFrameSane(localX: number, localY: number): boolean {
  const lo = -SURFACE_CELL_FRAME_SLACK;
  const hi = 192 + SURFACE_CELL_FRAME_SLACK;
  return localX >= lo && localX < hi && localY >= lo && localY < hi;
}

/** A surface interior cell's bounds (AC landblock-global x / y; DungeonCollision.envCellBounds). */
export interface SurfaceCellBounds { minX: number; maxX: number; minY: number; maxY: number }

/**
 * How far (m, horizontally) the body at AC landblock-global (worldX, worldY) is outside surface interior cell
 * `cellId`: past its bounds when they are known; else past its block's frame plus the slack, the slack added
 * back. Either way a value over SURFACE_CELL_FRAME_SLACK means the body is not in it.
 */
export function surfaceCellDistance(cellId: number, worldX: number, worldY: number, bounds: SurfaceCellBounds | undefined): number {
  if (bounds) {
    const dx = Math.max(bounds.minX - worldX, worldX - bounds.maxX, 0);
    const dy = Math.max(bounds.minY - worldY, worldY - bounds.maxY, 0);
    return Math.hypot(dx, dy);
  }
  const lx = worldX - ((cellId >>> 24) & 0xFF) * 192;
  const ly = worldY - ((cellId >>> 16) & 0xFF) * 192;
  return surfaceCellFrameSane(lx, ly) ? 0 : Math.max(-lx, lx - 192, -ly, ly - 192);
}

/** BUG.movetostate-burst-abuse-close telemetry: the MovementState fields compared between consecutive sends. */
export const MOVE_STATE_FIELDS = [
  'forward', 'backward', 'turnLeft', 'turnRight', 'strafeLeft', 'strafeRight', 'running', 'forwardHoldRun', 'runToggle',
  'turnSpeed', 'serverControlled', 'movementEvent', 'standingLongJump', 'substate', 'jumpCharging',
] as const;
export type MoveStateField = typeof MOVE_STATE_FIELDS[number];
/** Which MovementSync path sent a MoveToState. */
export const MOVE_SEND_ORIGINS = ['event', 'update_state', 'update_jump', 'update_turn', 'held', 'position', 'arrival'] as const;
export type MoveSendOrigin = typeof MOVE_SEND_ORIGINS[number];
export interface MoveLimiterSnapshot {
  /** MoveToStates sent in the last MOVE_TO_STATE_BUDGET_MS. */
  recent: number;
  /** State fields that differed between consecutive recent sends. */
  fields: MoveStateField[];
  /** The recent sends' callers, oldest first. */
  origins: MoveSendOrigin[];
  /** TELEM.move-limiter-stall-context — ms between the first and the last of the `recent` sends (absent: not measured). */
  spanMs?: number;
}

/**
 * TELEM.unasked-move-server-drift — the raw motion a MoveToState carries, as letters (telemetry only): `f` forward
 * (WalkForward), `b` backward, `o` another forward command (a held posture), `s` a sidestep, `t` a turn, `r` the run
 * hold key, `e` a command-list entry (a soul emote). '' = a standing stop at walk. The AC1999 server keeps simulating
 * the player from this state until the next one (ClientEvents.cpp: raw_state = ..., apply_raw_movement).
 */
export function moveToStateMotionCode(m: Pick<RawMotionStateFields, 'running' | 'forwardCommand' | 'sidestepCommand' | 'turnCommand' | 'commands'>): string {
  const fwd = m.forwardCommand ?? 0;
  return (fwd === MC_WALK_FORWARD ? 'f' : fwd === MC_WALK_BACKWARDS ? 'b' : fwd !== 0 ? 'o' : '')
    + (m.sidestepCommand ? 's' : '') + (m.turnCommand ? 't' : '') + (m.running ? 'r' : '') + (m.commands && m.commands.length ? 'e' : '');
}

export class MovementSync {
  /**
   * BUG.stale-surface-cell-sent — outgoing positions whose surface interior cell could not hold the body
   * (surfaceCellDistance) and went out with the land cell instead, this session.
   */
  surfaceCellCorrections = 0;
  /**
   * Called with the rejected cell, the land cell sent in its place and how far (m) the body was outside the
   * cell (surfaceCellDistance); main.ts drops the cell and reports it.
   */
  onSurfaceCellCorrected: ((staleCell: number, sentCell: number, outsideBy: number) => void) | null = null;
  /**
   * BUG.surface-cell-guard-far-rooms — a registered surface interior cell's bounds (main.ts:
   * outdoorCollision.envCellBounds); absent or undefined = unknown, and the cell's block frame decides.
   */
  surfaceCellBounds: ((cellId: number) => SurfaceCellBounds | undefined) | null = null;
  private lastStaleSurfaceCell = 0;

  /**
   * Report a surface building's interior cell in outgoing positions (retail
   * SendPositionEvent sends m_position's EnvCell). On by default. It was
   * switched off as a mitigation (a8e3e9c7) while a login inside such a cell
   * dropped the client into dungeon movement mode and stranded the player
   * (acjs-c8, tavern 0xA9B40165, 2026-10-09); BUG.seen-outside-arrival-
   * dungeon-mode keeps a SeenOutside arrival in outdoor mode
   * (world/arrivalMode.ts), so ACE storing the interior cell is safe again.
   * The switch stays as a kill switch: off, ACE gets the land cell and
   * relocates such a login to the drop point.
   */
  static reportSurfaceInteriorCells = true;

  private connection: Pick<NetConnection, 'sendMessage'>;
  private actionSequence: () => number; // getter that increments and returns

  // Sequence numbers (tracked from server messages)
  instanceSequence = 0;
  serverControlSequence = 0;
  teleportSequence = 0;
  forcePositionSequence = 0;

  /**
   * Adopt the update timestamps from OUR OWN CreateObject's PhysicsDesc.
   * Retail CPhysicsObj::set_description copies that array into
   * update_times[], and the autonomous-position / jump / MoveToState packs
   * stamp update_times[INSTANCE_TS, SERVER_CONTROLLED_MOVE_TS, TELEPORT_TS,
   * FORCE_POSITION_TS]. Before this, the four stayed 0 until the first
   * self UpdatePosition, which a fresh login may never get: GDLE drops every
   * AutonomousPosition whose instance stamp differs from the player's
   * (ClientEvents.cpp MOVEMENT_AUTONOMOUS_POSITION: "Bad instance.") or
   * whose teleport/force-position stamp is older than its own, so the server
   * never heard where we walked. ACE does not check these stamps.
   * A missing array (synthetic fixtures) leaves the sequences unchanged.
   */
  adoptPhysicsTimestamps(timestamps: readonly number[] | undefined): void {
    if (!timestamps || timestamps.length <= PhysicsTimestamp.Instance) return;
    this.instanceSequence = timestamps[PhysicsTimestamp.Instance];
    this.serverControlSequence = timestamps[PhysicsTimestamp.ServerControlledMove];
    this.teleportSequence = timestamps[PhysicsTimestamp.Teleport];
    this.forcePositionSequence = timestamps[PhysicsTimestamp.ForcePosition];
  }

  /**
   * The player's motion style (RawMotionState::current_style) — what
   * MoveToState packs as CurrentStyle. ACE copies it into its own physics
   * motion state on every MoveToState (Player.OnMoveToState_ServerMethod →
   * RawMotionState.SetState, absent = NonCombat), and refuses a cast unless
   * that style is Magic ("You're too busy", Player_Magic
   * HandleActionCastTargetedSpell). A fixed NonCombat here reset ACE to peace
   * with every key press, so no spell could be cast after moving in magic
   * mode (BUG.movetostate-style-always-noncombat). main.ts supplies the
   * local motion manager's style.
   */
  stanceProvider: (() => number) | null = null;
  private get currentStance(): number {
    const s = this.stanceProvider?.() ?? 0;
    return s ? s >>> 0 : STANCE_NON_COMBAT;
  }
  /**
   * BUG.server-runs-through-what-holds-us — the velocity of the commands the player's lists hold now; null on a
   * server that takes the position we report (main.ts: ACE / ClassicACE). The GDL family runs the player's body
   * itself: while its copy is more than SERVER_COPY_LEAD_M ahead of us, the position-event rule sends.
   */
  commandVelocity: (() => CommandVelocity | null) | null = null;
  private readonly copyLead = new ServerCopyLead();
  /** AutonomousPositions sent for that alone (retail's own rule had nothing to send). */
  copyLeadPositionsSent = 0;
  /** When the turn speed last went out (the 0.5 s Use Mouse Turning resend). */
  private lastTurnSpeedSent = -Infinity;

  // Previous movement state for change detection
  private prevState: MovementState = {
    forward: false, backward: false,
    turnLeft: false, turnRight: false,
    strafeLeft: false, strafeRight: false,
    running: true,
  };

  /**
   * CommandInterpreter::last_sent_position_time — stamped by BOTH an
   * AutonomousPosition (SendPositionEvent) and a MoveToState
   * (SendMovementEvent @ 006b4680). null until the first frame: retail
   * initialises it to the construction time.
   */
  private lastSentTime: number | null = null;
  /** last_sent_position + last_sent_contact_plane — AutonomousPosition only. */
  private lastSentPosition: SentPositionEvent | null = null;
  /** Debug/probe counter: AutonomousPositions sent this session. */
  autonomousPositionsSent = 0;

  /** The cell (0xXXYYCCCC) of the last AutonomousPosition sent, i.e. where the server is told the player is; null before the first. */
  get lastSentCellId(): number | null {
    return this.lastSentPosition ? this.lastSentPosition.cellId >>> 0 : null;
  }

  /** The last AutonomousPosition sent: cell + origin in that cell's landblock frame (ACE Position); null before the first. */
  /** The last sent position's frame quaternion (Position::frame.q). */
  get lastSentQuaternion(): { w: number; x: number; y: number; z: number } | null {
    const p = this.lastSentPosition;
    return p ? { w: p.qw, x: p.qx, y: p.qy, z: p.qz } : null;
  }

  get lastSentFrame(): { cellId: number; x: number; y: number; z: number } | null {
    const p = this.lastSentPosition;
    return p ? { cellId: p.cellId >>> 0, x: p.x, y: p.y, z: p.z } : null;
  }

  /**
   * @param peekActionSequence the shared game-action counter WITHOUT taking a number (main.ts: every
   * GameAction the page sends draws from it), so a MoveToState knows whether anything went out since
   * the last one (the coalescing rule in sendMoveToState). Absent: only this class's own sends count.
   */
  constructor(
    connection: Pick<NetConnection, 'sendMessage'>,
    actionSequence: () => number,
    peekActionSequence?: () => number,
  ) {
    this.connection = connection;
    this.actionSequence = actionSequence;
    this.peekActionSequence = peekActionSequence ?? null;
  }

  private readonly peekActionSequence: (() => number) | null;

  /**
   * BUG.movetostate-burst-abuse-close — the cap on identical MoveToStates in a row. Retail's
   * SendMovementEvent @ 006b4680 packs and sends on every call, and it is called once per input
   * event (a movement key's press or release, the autorun toggle, Stop Moving, a cast's or attack's
   * StopCompletely), so retail does send a MoveToState identical to the one before now and then: W
   * held, S pressed on top, W let go leaves the state S made (verify-movement-command-interpreter),
   * and a Stop Moving with nothing moving repeats a stop. What input can't do is send the same
   * state dozens of times in a few milliseconds. A MoveToState byte-identical to the last one, with
   * no other game action between them (a Use, a Jump, an attack, an AutonomousPosition) and within
   * MOVE_TO_STATE_REPEAT_MS of the run's first, goes out up to MOVE_TO_STATE_REPEATS more times; past
   * that the copies carry nothing the server didn't just get (ACE's HandleActionMoveToState applies
   * the same raw state and position again, and StopExistingMoveToChains has no chain to stop that no
   * action started) and are dropped. Every change of state, position, stance or stamp sends.
   * A run of client stops sent 600+ identical MoveToStates in one go (playwebac.com 2026-11-10
   * 00:40:33Z) and the bridge closed the session for abuse.
   * BUG.move-limiter-holds-players (2026-12-28) — was 3, which four players' own key taps and mouse-look clicks passed in
   * one week; retail sends them all, and PvP is made of such taps. 12 in 250 ms is past any hand.
   */
  static readonly MOVE_TO_STATE_REPEAT_MS = 250;
  static readonly MOVE_TO_STATE_REPEATS = 12;
  /**
   * BUG.movetostate-burst-abuse-close — the most MoveToStates that go out in MOVE_TO_STATE_BUDGET_MS. A movement
   * event is an input event, and no player's hands make 120 a second; the 2026-11-10 flood was ~420 a second for ~1.9 s
   * (txSeq 2815 − txAckedBySrv 2017 in srvAckAgoMs 1879), about one per frame at that page's ~400-500 fps, which the
   * identical-repeat cap alone would not stop if the state alternated. Past the budget the newest state is held and goes
   * out (with the position then) as soon as the window frees, on the next frame's update: the server always ends with
   * the latest state, never a flood. BUG.move-limiter-holds-players (2026-12-28) — was 20 (40 a second), which a player at
   * 33 fps passed with keys and mouse-look clicks (Coldeve 2026-12-27 09:12Z): both the press and the release send, so
   * three keys tapped 8 times a second are 48. 60 (120 a second) is past any hand and under the bridge's 200.
   */
  static readonly MOVE_TO_STATE_BUDGET = 60;
  static readonly MOVE_TO_STATE_BUDGET_MS = 500;
  private recentMoveToStates: number[] = [];
  /** The newest state past the budget, sent once the window frees (update). */
  private heldMoveToState: MovementState | null = null;
  /** MoveToStates held back by the budget (this session). */
  moveToStatesHeld = 0;

  private overBudget(now: number): boolean {
    const r = this.recentMoveToStates;
    while (r.length && (now - r[0] >= MovementSync.MOVE_TO_STATE_BUDGET_MS || now < r[0])) r.shift();
    return r.length >= MovementSync.MOVE_TO_STATE_BUDGET;
  }

  /** Which caller the next sendMoveToState is for (telemetry: MOVE_SEND_ORIGINS). */
  private sendOrigin: MoveSendOrigin = 'event';
  /** The last few MoveToStates sent: their raw state and caller (telemetry: which fields kept changing). */
  private readonly recentSends: Array<{ state: MovementState; origin: MoveSendOrigin }> = [];
  static readonly RECENT_SENDS_KEPT = 6;
  /**
   * A MoveToState limiter (the budget or the repeat cap) engaged: called once per MovementSync (one per world session),
   * with what the sends looked like (main.ts: the move_limiter telemetry event). Null: nobody listens.
   */
  onLimiter: ((kind: 'budget' | 'repeat', snap: MoveLimiterSnapshot) => void) | null = null;
  private limiterSaid = false;

  /** What the recent MoveToStates looked like: how many in the budget window, which state fields differed between consecutive ones, their callers. */
  limiterSnapshot(now: number): MoveLimiterSnapshot {
    this.overBudget(now); // trims the window
    const diff = new Set<MoveStateField>();
    const s = this.recentSends;
    for (let i = 1; i < s.length; i++) {
      for (const f of MOVE_STATE_FIELDS) if (s[i].state[f] !== s[i - 1].state[f]) diff.add(f);
    }
    const r = this.recentMoveToStates;
    const spanMs = r.length ? Math.max(0, r[r.length - 1] - r[0]) : 0;
    return { recent: r.length, fields: MOVE_STATE_FIELDS.filter((f) => diff.has(f)), origins: s.map((x) => x.origin), spanMs };
  }

  private limiterEngaged(kind: 'budget' | 'repeat', now: number): void {
    if (this.limiterSaid || !this.onLimiter) return;
    this.limiterSaid = true;
    try { this.onLimiter(kind, this.limiterSnapshot(now)); } catch { /* telemetry only */ }
  }

  /** The last MoveToState's payload, when its run of identical copies began, how many copies followed, and the action sequence it took. */
  private lastMoveToState: { payload: Uint8Array; at: number; repeats: number; seq: number } | null = null;
  /** Identical MoveToStates past the cap, not sent (this session). */
  moveToStateRepeatsDropped = 0;
  /** The last MoveToState sent carried no forward, sidestep or turn command (and no held substate): a standing stop. */
  private lastMoveToStateStanding = false;

  /**
   * BUG.agent-stop-moving-repeat — the server already has you standing: the last MoveToState sent was a standing stop
   * (no forward / sidestep / turn command, no held substate such as Sit), none is held back by the budget, and no other
   * game action (a Use, an attack, a CancelAttack, a Jump, an AutonomousPosition, a soul emote) went out since, so there
   * is no server MoveTo or swing a new stop would end. Another standing stop would carry nothing new. Without the action
   * counter's peek it can't tell: false. The agent API's stop_moving reads it (main.ts stopMovingNeeded) and sends
   * nothing then; a player's own Stop Moving press always sends, as retail's does (ACCmdInterp::OnAction case 0x2b).
   */
  get standingStopSent(): boolean {
    const last = this.lastMoveToState;
    if (!last || !this.lastMoveToStateStanding || this.heldMoveToState || !this.peekActionSequence) return false;
    return this.peekActionSequence() === last.seq;
  }

  /** The same MoveToState again, with nothing else sent between, inside the window: the run it continues; else null. */
  private repeatRunOf(payload: Uint8Array, now: number): { payload: Uint8Array; at: number; repeats: number; seq: number } | null {
    const last = this.lastMoveToState;
    if (!last || now - last.at > MovementSync.MOVE_TO_STATE_REPEAT_MS || now < last.at) return null;
    // Something else went out since (a Use, a Jump, an attack, an AutonomousPosition): not a repeat.
    if (this.peekActionSequence && this.peekActionSequence() !== last.seq) return null;
    const a = last.payload;
    if (a.length !== payload.length) return null;
    for (let i = 0; i < a.length; i++) if (a[i] !== payload[i]) return null;
    return last;
  }

  /**
   * Called every frame with current movement state and position.
   * Sends MoveToState when keys change, AutonomousPosition periodically.
   */
  update(state: MovementState, pos: PlayerPosition, now: number): void {
    if (this.lastSentTime === null) this.lastSentTime = now;
    // A state the budget held back goes out as soon as the window frees (MOVE_TO_STATE_BUDGET).
    if (this.heldMoveToState && !this.overBudget(now)) {
      const held = this.heldMoveToState;
      this.heldMoveToState = null;
      this.sendOrigin = 'held';
      this.sendMoveToState(held, pos, now);
    }
    const commenceJump = state.jumpCharging === true && !this.prevJumpCharging;
    this.prevJumpCharging = state.jumpCharging === true;
    // Back on the ground: the jump's airborne stretch is over.
    if (pos.onGround !== false) this.ownJumpAirborne = false;
    // Detect movement state changes → send MoveToState (and CommenceJump's
    // unconditional movement event at the start of a jump charge).
    // The first frame with event counting sets the baseline: retail sends a
    // movement event only for an input, never for the state it starts in.
    const baseline = state.movementEvent !== undefined && this.prevState.movementEvent === undefined;
    if ((state.serverControlled || baseline) && !commenceJump) {
      this.prevState = { ...state };
    } else if (this.hasStateChanged(state) || commenceJump) {
      this.sendOrigin = commenceJump ? 'update_jump' : 'update_state';
      this.sendMoveToState(state, pos, now);
      this.prevState = { ...state };
      this.lastTurnSpeedSent = now;
    } else if ((state.turnSpeed ?? 1) !== (this.prevState.turnSpeed ?? 1) &&
        now - this.lastTurnSpeedSent > TURN_SPEED_RESEND_MS) {
      // Use Mouse Turning: the turn speed follows the mouse every frame
      // locally, but CameraSet::Rotate / MouseLookHandler resend the movement
      // event (cmdinterp +0x4c) at most every 0.5 s (m_LastServerMessage).
      this.sendOrigin = 'update_turn';
      this.sendMoveToState(state, pos, now);
      this.prevState = { ...state };
      this.lastTurnSpeedSent = now;
    }

    // Retail's per-frame position-event rule (shouldSendPositionEvent). It
    // replaces the old "every ~1 s while a key is held" cadence, which never
    // reported a position change the player didn't key in — a collision
    // push-out after a teleport onto a creature, a slide along a wall, a
    // landing — so ACE kept the stale position (it only learns ours from
    // these messages) until the 20 s heartbeat.
    //
    // One deliberate difference: retail's SendPositionEvent also requires
    // Contact + OnWalkable (transient_state & 3), i.e. it never reports
    // mid-air. GAP.7 keeps reporting airborne positions with the contact
    // byte clear, because ACE only integrates a fall server-side (and so
    // only deals falling damage, WeenieObject.cs:236 → Player_Move.cs:247)
    // while the client says it is NOT in contact — live-verified 2026-07-05.
    // Retail's SendPositionEvent @ 006b4770 sends only with Contact +
    // OnWalkable (transient_state & 3). GAP.7 keeps reporting a FALL (ACE
    // integrates falling damage only while told we are out of contact), but
    // a jump is reported by the Jump action itself: retail sends no position
    // from the take-off to the landing (retail A/B capture: a standing jump
    // sends one MoveToState at the charge, the Jump, and nothing else), and
    // the landing spot only goes out by the usual rule.
    // BUG.server-runs-through-what-holds-us: the copy's lead over the body, on the servers that have one.
    if (state.serverControlled) this.copyLead.commandsEnded();
    let copyAhead = false;
    if (this.commandVelocity) {
      if (pos.onGround === false || pos.waiting) this.copyLead.positionSent(pos, now); // no command moves either body
      else copyAhead = this.copyLead.step(pos, now);
    }
    if (this.ownJumpAirborne && pos.onGround === false) return;
    const built = this.buildPosition(pos);
    const cur = { cellId: built.landblockId, x: built.x, y: built.y, z: built.z, qw: built.qw, qx: built.qx, qy: built.qy, qz: built.qz };
    if (shouldSendPositionEvent(this.lastSentPosition, this.lastSentTime, cur, () => this.contactPlaneOf(pos), now)) {
      this.sendAutonomousPosition(pos, now);
      return;
    }
    // Not retail (CLAUDE.md, named browser-UX exceptions): held by a tree the server does not have, our frame does
    // not change and retail told it nothing until the 10 m pull. The ordinary position, early enough to prevent it.
    if (copyAhead) {
      this.copyLeadPositionsSent++;
      this.sendAutonomousPosition(pos, now, true);
      return;
    }

    // Heartbeat: an encrypted message at least every 20 s even when idle to
    // keep the ACE session alive (not a retail rule — cleartext ACKs alone
    // may not reset ACE's 60 s timeout because they don't advance ISAAC).
    if (now - this.lastSentTime >= HEARTBEAT_INTERVAL) {
      this.sendAutonomousPosition(pos, now);
    }
  }

  /** The contact plane the position rule compares: the caller's, else presence from onGround. */
  private contactPlaneOf(pos: PlayerPosition): ContactPlane | null {
    if (pos.onGround === false) return null;
    return pos.contactPlane ? pos.contactPlane() : LEVEL_PLANE;
  }

  /**
   * Force send current position (e.g., after teleport, login, combat approach).
   * Sends BOTH MoveToState (movement state) AND AutonomousPosition (position update).
   * ACE takes the player's position from either (SetRequestedLocation in GameActionAutonomousPosition.cs and
   * GameActionMoveToState.cs); only an AutonomousPosition sets its LastContact and LastGroundPos.
   */
  /**
   * AutonomousPosition only — no MoveToState. A server-run MoveTo (ACE
   * CreateMoveToChain) reads our reported position for its WithinUseRadius
   * checks, but any MoveToState cancels the chain
   * (GameActionMoveToState.cs:22 StopExistingMoveToChains).
   */
  sendAutonomousPositionNow(pos: PlayerPosition, now: number = performance.now()): void {
    this.sendAutonomousPosition(pos, now);
  }

  sendPositionNow(state: MovementState, pos: PlayerPosition, now: number = performance.now()): void {
    this.sendOrigin = 'position';
    this.sendMoveToState(state, pos, now);
    this.prevState = { ...state };
    this.sendAutonomousPosition(pos, now);
  }

  /**
   * MoveToState only, with the current movement state — retail's
   * CommandInterpreter::PlayerTeleported @ 006b32b0 (SetAutoRun(0) +
   * SendMovementEvent) on a teleport arrival (SmartBox::PlayerPositionUpdated
   * @ 00453870). It stamps the event time but NOT the last sent position, so
   * the next position event (after 1 s, or on a cell change) still reports
   * the arrival — including any collision push-out resolved meanwhile.
   * `origin` (telemetry only): 'arrival' for that teleport-arrival call, 'event' for an input's.
   */
  sendMovementEventNow(state: MovementState, pos: PlayerPosition, now: number = performance.now(), origin: MoveSendOrigin = 'event'): void {
    this.sendOrigin = origin;
    this.sendMoveToState(state, pos, now);
    this.prevState = { ...state };
  }

  /** The run / walk of the last MoveToState sent (current_holdkey); null before the first. */
  private lastSentRunning: boolean | null = null;

  /**
   * The agent's own change between a run and a walk with a movement key held (AgentHost.reportPace), as a MoveToState.
   * Never for a player's Shift: retail's SetHoldRun @ 006b3370 sends nothing, so a player's tap reaches the server with
   * the next key event, and update() keeps to that. A server that runs the body itself (ACE a PK's, Player_Tick.cs
   * FastTick; ClassicACE and the GDL family everyone's) went on running it at 15 m/s after the agent had slowed to a
   * walk, into the portal the walk was slowing for (BUG.agent-walk-to-cell-with-portal, live 2026-12-31). The message is
   * the one any movement key event sends. Nothing goes out when the last MoveToState already said this pace, when no
   * command moves the body, or while the server moves it (a MoveToState ends ACE's MoveTo: GameActionMoveToState.cs).
   */
  sendPaceChange(state: MovementState, pos: PlayerPosition, now: number = performance.now()): void {
    if (state.serverControlled || state.running === this.lastSentRunning) return;
    if (!state.forward && !state.backward && !state.strafeLeft && !state.strafeRight) return;
    this.sendMovementEventNow(state, pos, now);
  }

  /**
   * The Jump action's payload (GameActionType.Jump 0xF61B) for a jump from `pos`: retail's JumpPack, which carries
   * the body's Position at the jump and the four stamps a MoveToState sent now would (ClientCombatSystem::DoJump
   * @ 0056b110 passes the player's m_position and update_times[8] / [5] / [4] / [6] to JumpPack::JumpPack
   * @ 00516c70; JumpPack::Pack @ 00516d10). `velocity` is the local launch velocity (x side, y forward, z up).
   * BUG.jump-without-position: GDL / GDLE servers read that Position and force ours when it is 10 m or more from
   * their copy; ours used to send none (ACE's reading shape), so every jump there was answered with a forced position.
   * Nothing is stamped: DoJump sends through CM_Movement::Event_Jump @ 006afa70, not the CommandInterpreter, so
   * last_sent_position_time and last_sent_position stay as they were. It is not reported to onPositionSent either:
   * ACE and ClassicACE never read a Jump's Position and the AC1999 codec replaces it (Movement1999.ts).
   * The caller sends it and then calls noteJump.
   */
  jumpActionPayload(extent: number, velocity: { x: number; y: number; z: number }, pos: PlayerPosition): Uint8Array {
    return buildJumpActionPayload(extent, velocity.x, velocity.y, velocity.z, this.buildPosition(pos));
  }

  /**
   * Our own Jump action went out (DoJump @ 0056b110 → CM_Movement::Event_Jump):
   * until we touch down again no AutonomousPosition is sent (see update).
   */
  noteJump(): void {
    this.ownJumpAirborne = true;
  }

  /** The last frame's jumpCharging (CommenceJump is its rising edge). */
  private prevJumpCharging = false;
  /** Airborne from our own jump (noteJump) — cleared on the first grounded frame. */
  private ownJumpAirborne = false;

  /**
   * A change of a CommandList head or the hold key (ApplyListHeadMovement /
   * the run toggle each send a movement event). standing_longjump is not
   * one: it is set by charge_jump inside CommenceJump, whose own movement
   * event carries it, and cleared by FinishJump, which sends nothing.
   */
  private hasStateChanged(state: MovementState): boolean {
    if (state.movementEvent !== undefined && this.prevState.movementEvent !== undefined) {
      // Keyed changes are events; the rest still go by the state (the run
      // toggle — UpdateToggleRun @ 006b3c80 sends —, a held posture, the
      // mouse turn).
      return state.movementEvent !== this.prevState.movementEvent ||
        state.runToggle !== this.prevState.runToggle ||
        (state.substate ?? 0) !== (this.prevState.substate ?? 0);
    }
    return state.forward !== this.prevState.forward ||
      state.backward !== this.prevState.backward ||
      state.turnLeft !== this.prevState.turnLeft ||
      state.turnRight !== this.prevState.turnRight ||
      state.strafeLeft !== this.prevState.strafeLeft ||
      state.strafeRight !== this.prevState.strafeRight ||
      (state.runToggle === undefined || this.prevState.runToggle === undefined
        ? state.running !== this.prevState.running
        : state.runToggle !== this.prevState.runToggle) ||
      (state.substate ?? 0) !== (this.prevState.substate ?? 0);
  }

  // ─── MoveToState (GameAction 0xF61C) ───────────────────────

  /** MoveToStates sent this session (automation sends a standing one before its first action when none has gone: agentPrimeMoveState in main.ts). */
  moveToStatesSent = 0;
  /** Each MoveToState sent (main.ts: the portal telemetry counts those sent while a Use is unanswered). */
  onMoveToStateSent: (() => void) | null = null;
  /**
   * BUG.portal-rim-brush-telemetry — every position that went out (MoveToState, a soul-emote MoveToState,
   * AutonomousPosition): cell + origin in that cell's landblock frame. The server sweeps the player between
   * consecutive ones, so their path is where it can collide (main.ts: the portal telemetry).
   * TELEM.unasked-move-place-and-contact — `kind` ('ap' AutonomousPosition, 'mts' MoveToState) and `contact`, the
   * contact bit that message carried (ACE keeps its LastGroundPos only from an AutonomousPosition with it set).
   * TELEM.unasked-move-server-drift — `motion`: what a MoveToState told the server the body is doing (moveToStateMotionCode).
   * `copyLead`: an AutonomousPosition sent only because the server's copy had run ahead (commandVelocity).
   * TELEM.unasked-move-mts-source — `origin`: a MoveToState's caller (MOVE_SEND_ORIGINS; 'emote' a soul emote's); absent on an AutonomousPosition.
   */
  onPositionSent: ((frame: { cellId: number; x: number; y: number; z: number; kind: 'ap' | 'mts'; contact: boolean; origin?: MoveSendOrigin | 'emote'; motion?: string; copyLead?: true; /** AC heading (radians) of its frame. */ heading: number }) => void) | null = null;

  private sendMoveToState(state: MovementState, pos: PlayerPosition, now: number): void {
    const motion: RawMotionStateFields = {
      running: state.running,
      currentStance: this.currentStance,
      forwardCommand: this.getForwardCommand(state),
      forwardHoldRun: state.forwardHoldRun === true,
      sidestepCommand: this.getSidestepCommand(state),
      turnCommand: this.getTurnCommand(state),
      turnSpeed: state.turnSpeed ?? 1,
      commands: [],
    };
    const fields = this.buildPosition(pos.moveToStateYaw === undefined ? pos : { ...pos, playerYaw: pos.moveToStateYaw });
    const payload = buildMoveToStatePayload(motion, { ...fields, standingLongJump: state.standingLongJump === true });
    const run = this.repeatRunOf(payload, now);
    const origin = this.sendOrigin;
    this.sendOrigin = 'event';
    if (run && run.repeats >= MovementSync.MOVE_TO_STATE_REPEATS) { this.moveToStateRepeatsDropped++; this.limiterEngaged('repeat', now); return; }
    if (this.overBudget(now)) { this.heldMoveToState = { ...state }; this.moveToStatesHeld++; this.limiterEngaged('budget', now); return; }
    this.heldMoveToState = null;
    this.recentMoveToStates.push(now);
    this.recentSends.push({ state: { ...state }, origin });
    if (this.recentSends.length > MovementSync.RECENT_SENDS_KEPT) this.recentSends.shift();
    this.lastSentTime = now; // SendMovementEvent stamps last_sent_position_time
    this.lastSentRunning = state.running;
    this.moveToStatesSent++;
    const seq = this.actionSequence();
    this.lastMoveToState = run ? { ...run, repeats: run.repeats + 1, seq } : { payload, at: now, repeats: 0, seq };
    this.copyLead.commandsSent(this.commandVelocity?.() ?? null, motion.turnCommand !== 0,
      { ...pos, playerYaw: pos.moveToStateYaw ?? pos.playerYaw }, now);
    this.lastMoveToStateStanding = motion.forwardCommand === 0 && motion.sidestepCommand === 0 && motion.turnCommand === 0;
    const msg = serializeGameAction(seq, GameActionType.MoveToState, payload);
    this.connection.sendMessage(msg, GameMessageGroup.SmartboxQueue);
    this.onMoveToStateSent?.();
    this.positionWentOut(fields, 'mts', origin, moveToStateMotionCode(motion));
  }

  /**
   * BUG.movetostate-raw-runforward — the RAW forward command is WalkForward
   * whether walking or running; running rides on the Run hold key.
   * Retail's RawMotionState::ApplyMotion @ 0051eb60 never stores RunForward
   * (0x44000007) as the raw forward_command. The promotion to RunForward at
   * the run rate happens on the interpreting side: ACE's MovementData
   * (WalkForward + HoldKey.Run → RunForward, ForwardSpeed = GetRunRate())
   * and MotionInterp.adjust_motion → apply_run_to_command. A raw RunForward
   * skips both (`case RunForward: return` / the plain copy), so peers saw
   * us run at speed 1.0 and FastTick's server sim mis-moved us.
   */
  private getForwardCommand(state: MovementState): number {
    if (state.forward) {
      return MC_WALK_FORWARD;
    }
    if (state.backward) {
      return MC_WALK_BACKWARDS; // backward is always walk speed
    }
    return state.substate ?? 0;
  }

  private getSidestepCommand(state: MovementState): number {
    if (state.strafeLeft) return MC_SIDESTEP_LEFT;
    if (state.strafeRight) return MC_SIDESTEP_RIGHT;
    return 0;
  }

  private getTurnCommand(state: MovementState): number {
    if (state.turnLeft) return MC_TURN_LEFT;
    if (state.turnRight) return MC_TURN_RIGHT;
    return 0;
  }

  // ─── Soul-Emote MoveToState ─────────────────────────────────

  /**
   * FAITHFUL.391 — Client motion sequence counter. ACE
   * MotionItem.cs:91-106 writes packedSequence as
   * `(motionSequence & 0x7FFF) | (autonomous << 15)`. Each client-
   * initiated motion bumps this counter; the server tracks per-
   * WorldObject motion sequences and rejects out-of-order.
   */
  private motionSequence = 0;

  /**
   * FAITHFUL.391 — Send a soul-emote MotionCommand as a MoveToState
   * with a single CommandList entry (Speed=1.0, autonomous bit set).
   * Per ACE RawMotionState.cs:90 the server only accepts MotionCommand
   * in `SoulEmote.SoulEmotes.Contains()` AND speed==1.0; the broadcast
   * is then echoed to nearby observers so they see the animation too.
   *
   * The motion flag bits (Forward/Sidestep/Turn Command + HoldKey +
   * Speed) stay zero — only CurrentHoldKey + CurrentStyle are set, plus
   * CommandListLength=1.
   */
  sendSoulEmoteMotion(motion: number, pos: PlayerPosition, running: boolean): void {
    // MotionItem: rawCommand u16 + packedSequence u16 + speed f32.
    // packedSequence = (sequence & 0x7FFF) | (autonomous << 15); autonomous
    // = true (client-initiated) so the high bit is always set here.
    this.motionSequence = (this.motionSequence + 1) & 0x7FFF;
    const motionState: RawMotionStateFields = {
      running,
      currentStance: this.currentStance,
      forwardCommand: 0,
      sidestepCommand: 0,
      turnCommand: 0,
      commands: [{ motionCommand: motion, sequence: this.motionSequence, autonomous: true, speed: 1.0 }],
    };
    const fields = this.buildPosition(pos);
    const payload = buildMoveToStatePayload(motionState, fields);
    this.lastMoveToState = null; // its own command (a new motion sequence each): never a repeat, and it ends one
    const msg = serializeGameAction(this.actionSequence(), GameActionType.MoveToState, payload);
    this.connection.sendMessage(msg, GameMessageGroup.SmartboxQueue);
    this.onMoveToStateSent?.();
    this.copyLead.commandsEnded(); // it carries no movement command
    this.positionWentOut(fields, 'mts', 'emote', moveToStateMotionCode(motionState));
  }

  /** onPositionSent, guarded: a listener's throw never breaks a send. */
  private positionWentOut(fields: MovementPositionFields, kind: 'ap' | 'mts', origin?: MoveSendOrigin | 'emote', motion?: string, copyLead = false): void {
    const cb = this.onPositionSent;
    if (!cb) return;
    try { cb({ cellId: fields.landblockId >>> 0, x: fields.x, y: fields.y, z: fields.z, kind, contact: fields.contact === true, heading: 2 * Math.atan2(fields.qz, fields.qw), ...(origin ? { origin } : {}), ...(motion !== undefined ? { motion } : {}), ...(copyLead ? { copyLead: true as const } : {}) }); } catch { /* telemetry only */ }
  }

  // ─── AutonomousPosition ─────────────────────────────────────

  private sendAutonomousPosition(pos: PlayerPosition, now: number, copyLead = false): void {
    const fields = this.buildPosition(pos);
    const payload = buildAutonomousPositionPayload(fields);
    this.lastMoveToState = null; // another action between: the next MoveToState is never a repeat
    const msg = serializeGameAction(this.actionSequence(), GameActionType.AutonomousPosition, payload);
    this.connection.sendMessage(msg, GameMessageGroup.SmartboxQueue);
    // SendPositionEvent: last_sent_position_time, last_sent_position, last_sent_contact_plane.
    this.lastSentTime = now;
    this.lastSentPosition = {
      cellId: fields.landblockId, x: fields.x, y: fields.y, z: fields.z,
      qw: fields.qw, qx: fields.qx, qy: fields.qy, qz: fields.qz,
      contactPlane: this.contactPlaneOf(pos),
    };
    this.copyLead.positionSent(pos, now);
    this.autonomousPositionsSent++;
    this.positionWentOut(fields, 'ap', undefined, undefined, copyLead);
  }

  /** The last AutonomousPosition's position (null before the first) — for probes/tests. */
  get lastSentPositionEvent(): SentPositionEvent | null {
    return this.lastSentPosition;
  }

  // ─── Position serialization ─────────────────────────────────

  /**
   * Where the body stands now, in the frame an AutonomousPosition would name it (cell + landblock-local origin, z the
   * origin's: the feet plus originRest), without sending anything or counting telemetry. lastSentFrame is the last one SENT, which inside the 1 s
   * position-event window lags a run by metres (shouldSendPositionEvent); the agent's portal sentinel reads this one.
   */
  peekFrame(pos: PlayerPosition): { cellId: number; x: number; y: number; z: number } {
    const f = this.frameOf(pos);
    return { cellId: f.landblockId >>> 0, x: f.localX, y: f.localY, z: pos.groundY + this.originRest() };
  }

  /**
   * BUG.wire-origin-rest-height — metres from the feet height (PlayerPosition.groundY, the floor under the body) up
   * to the body's origin as retail's physics holds it, added to every position sent. Retail's feet sphere rests its
   * full radius off the floor (CPolygon::adjust_sphere_to_plane @ 0x00538210) and its centre is a little less than
   * that above the origin (Setup 0x02000001: radius 0.48, centre z 0.475), so a standing retail body reports
   * z = floor + 0.005; ours reported the floor itself, which puts a server's copy of the body 5 mm into the floor.
   * The AC1999 server tests each position it is sent against its own collision (its local log: every MoveToState of
   * a standing body 0.005 m from its copy and refused by the sweep). main.ts feeds the player's own value
   * (DungeonCollision.originRestHeight, from the Setup and scale); 0 until it does.
   */
  originRest: () => number = () => 0;

  /**
   * GAP.7 — bit 0 of the trailing ContactLongJump byte now reflects the
   * real airborne state so ACE's server physics can integrate falls
   * (WeenieObject.cs:236 → HandleFallingDamage needs a not-in-contact
   * descent to accumulate Z velocity). The standing long-jump bit (0x2) is
   * added by sendMoveToState only (AutonomousPositionPack has no such bit).
   */
  private buildPosition(pos: PlayerPosition): MovementPositionFields {
    const { landblockId, localX, localY, staleSurfaceCell, outsideBy } = this.frameOf(pos);
    // Counted once per run of frames naming it (a frame builds its position more than once).
    if (staleSurfaceCell !== 0 && staleSurfaceCell !== this.lastStaleSurfaceCell) {
      this.surfaceCellCorrections++;
      this.onSurfaceCellCorrected?.(staleSurfaceCell, landblockId, outsideBy);
    }
    this.lastStaleSurfaceCell = staleSurfaceCell;
    return this.positionFields(pos, landblockId, localX, localY);
  }

  /** The cell and landblock-local origin a position names (no side effects). */
  private frameOf(pos: PlayerPosition): { landblockId: number; localX: number; localY: number; staleSurfaceCell: number; outsideBy: number } {
    let landblockId: number;
    let localX: number;
    let localY: number;
    let surfaceCell = MovementSync.reportSurfaceInteriorCells ? (pos.surfaceCell ?? 0) >>> 0 : 0;
    let staleSurfaceCell = 0;
    let outsideBy = 0;
    if (!pos.inDungeon && (surfaceCell & 0xFFFF) >= 0x100) {
      outsideBy = surfaceCellDistance(surfaceCell, pos.worldX, pos.worldZ, this.surfaceCellBounds?.(surfaceCell));
    }
    if (outsideBy > SURFACE_CELL_FRAME_SLACK) {
      // BUG.stale-surface-cell-sent — never tell the server we are in a room we are nowhere near: the land
      // cell under the body goes out instead (a dungeon's frame is its own: never checked here).
      staleSurfaceCell = surfaceCell;
      surfaceCell = 0;
    }
    if (pos.inDungeon || (surfaceCell & 0xFFFF) >= 0x100) {
      // In dungeons and surface-building interiors, report the stored interior cell ID — and derive the
      // local origin relative to THAT cell's landblock, never by floor
      // division of the world position. Interior geometry can extend
      // outside its host block (the starter cottages sit at y=-28.482 in
      // their cell's frame, per portal.dat CharGen), so the cell-relative
      // origin may legitimately fall outside [0,192). Floor division here
      // put the origin in the neighboring block's frame while still naming
      // the interior cell, telling ACE we stood 192m away from reality
      // (echoed back via Player_Tick.cs:513-516 as a snap teleport).
      const cell = pos.inDungeon ? pos.landblock >>> 0 : surfaceCell;
      landblockId = cell;
      localX = pos.worldX - ((cell >>> 24) & 0xFF) * 192;
      localY = pos.worldZ - ((cell >>> 16) & 0xFF) * 192; // Three.js Z → AC Y
    } else {
      // Outdoor: compute landblock from world position, cell ID from local
      // position. Each landblock is 8×8 cells, each cell is 24m.
      const lbX = Math.floor(pos.worldX / 192) & 0xFF;
      const lbY = Math.floor(pos.worldZ / 192) & 0xFF;
      localX = pos.worldX - lbX * 192;
      localY = pos.worldZ - lbY * 192; // Three.js Z → AC Y
      const cellX = Math.floor(localX / 24);
      const cellY = Math.floor(localY / 24);
      const cellId = cellX * 8 + cellY + 1; // 1-based, row-major
      landblockId = ((lbX << 24) | (lbY << 16) | (cellId & 0xFFFF)) >>> 0;
    }
    return { landblockId, localX, localY, staleSurfaceCell, outsideBy };
  }

  private positionFields(pos: PlayerPosition, landblockId: number, localX: number, localY: number): MovementPositionFields {
    // CORE.18.a — the AC orientation for the camera yaw: heading θ = π − yaw
    // about +Z (scene/AcHeading.ts). Sending θ = yaw told ACE a heading
    // reflected about the east-west axis.
    const q = acQuaternionFromYaw(pos.playerYaw);

    return {
      landblockId,
      x: localX,          // AC X = local X within landblock
      y: localY,          // AC Y = local Y within landblock (from Three.js Z)
      z: pos.groundY + this.originRest(), // AC Z = the origin's height (feet + originRest)
      qw: q.qw,
      qx: q.qx,
      qy: q.qy,
      qz: q.qz,
      instanceSequence: this.instanceSequence,
      serverControlSequence: this.serverControlSequence,
      teleportSequence: this.teleportSequence,
      forcePositionSequence: this.forcePositionSequence,
      contact: pos.onGround !== false,
    };
  }
}
