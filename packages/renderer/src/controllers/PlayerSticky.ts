/**
 * BUG.local-player-sticky-target (2026-12-23) — our own body held to a sticky target.
 *
 * A server's melee swing is a type 0 movement with the StickToObject flag and the target's id. Retail applies a
 * non-autonomous movement to the player like to any object (CPhysics::SetObjectMovement @ 0x00509690), and
 * MovementManager::unpack_movement @ 0x00524440 case 0 then runs CPhysicsObj::stick_to_object @ 0x005127e0: for up to
 * a second PositionManager's StickyManager steps the body to 0.3 m from the target's cylinder and turns it to face
 * it (adjust_offset @ 0x00555430). A MoveTo with the Sticky flag does the same on arrival
 * (MoveToManager::BeginNextNode @ 0x00529cb0). AC1999 does it too (0x004829b0 case 0), with its own numbers
 * (StickyRules). Our client ran neither for the player, while a GDL-family or AC1999 server's copy was pulled.
 *
 * This is the StickyManager every other object already uses (world/RemotePhysics.ts), with our character as its host.
 * CPhysicsObj::UpdatePositionInternal @ 0x00512c30 lets adjust_offset REPLACE the motions' offset, in the air and on
 * a slope too, and the transition collides the result (main.ts's substep loop).
 *
 * What ends it: the timeout; the next server movement (unpack_movement's unstick_from_object); a finished action
 * (CMotionInterp::MotionDone @ 0x00527ec0: the swing's end); a teleport (teleport_hook @ 0x00514ed0); leaving the
 * world (0x00527f30); the target gone or teleported (HandleUpdateTarget @ 0x00555780); a new MoveTo / TurnTo
 * (MoveToManager::PerformMovement @ 0x0052a900). NOT the player's own keys, nor a jump: TakeControlFromServer
 * @ 0x006b32d0 and CMotionInterp::jump @ 0x00528780 only cancel a MoveTo. Nor a forced position (BlipPlayer
 * @ 0x00453940 places the body without teleport_hook).
 */
import { rotateVector, type SeqV3, type SequenceFrame } from '../animation/SequenceFrame.js';
import { headingOfQuat, quatForHeading } from '../world/Heading.js';
import type { StickEnd, StickSource } from '../telemetry/StickLedger.js';
import { StickyManager, type StickyRules } from '../world/RemotePhysics.js';

export interface StickyTarget { pos: SeqV3; radius: number; height: number; /** Its teleport stamp: a new one ends the stick. */ teleportTs?: number }

export interface PlayerStickyHost {
  /** The body, AC axes (x east, y north, z up). */
  position(): SeqV3;
  /** AC heading, degrees. */
  heading(): number;
  setHeading(heading: number): void;
  radius(): number;
  height(): number;
  /** CMotionInterp::get_max_speed. */
  maxSpeed(): number;
  /** The object in the world; null: unknown, or no longer in it. */
  target(id: number): StickyTarget | null;
  cancelMoveTo(): void;
  /** TELEM.unasked-move-stick — telemetry only. */
  began?(source: StickSource, id: number): void;
  ended?(why: StickEnd): void;
}

export class PlayerSticky {
  private readonly sticky: StickyManager;
  private stamp: number | undefined;
  private readonly frame: SequenceFrame = { origin: { x: 0, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } };

  constructor(private readonly host: PlayerStickyHost, rules?: () => StickyRules) {
    this.sticky = new StickyManager({
      position: () => ({ cell: 0, pos: host.position(), orient: quatForHeading(host.heading()) }),
      maxSpeed: () => host.maxSpeed(),
      radius: () => host.radius(),
      height: () => host.height(),
      stickyTargetPosition: (id) => this.targetNow(id)?.pos ?? null,
      cancelMoveTo: () => host.cancelMoveTo(),
    }, rules);
  }

  get sticking(): boolean { return this.sticky.targetId !== 0; }

  /** CPhysicsObj::stick_to_object: only to an object we know. */
  stickTo(id: number, nowS: number, source: StickSource = 'swing'): void {
    const t = id ? this.host.target(id) : null;
    if (!t) return;
    this.stamp = t.teleportTs;
    this.sticky.stickTo(id, t.radius, nowS, t.height);
    this.host.began?.(source, id);
  }

  unStick(why: StickEnd): void {
    if (!this.sticking) return;
    this.sticky.unStick();
    this.host.ended?.(why);
  }

  /**
   * One physics step: turns the body to its target and returns the offset (AC world axes) that replaces the motions'
   * own; null: not sticking.
   */
  step(dt: number): { x: number; y: number } | null {
    if (!this.sticking) return null;
    const id = this.sticky.targetId;
    this.sticky.updateTarget();
    if (!this.sticking) this.host.ended?.(this.host.target(id) ? 'target_teleported' : 'target_gone');
    const heading = this.host.heading();
    if (!this.sticky.adjustOffset(this.frame, dt)) return null;
    const world = rotateVector(quatForHeading(heading), this.frame.origin);
    this.host.setHeading((heading + headingOfQuat(this.frame.orientation)) % 360);
    return { x: world.x, y: world.y };
  }

  /** PositionManager::UseTime, after the frame's steps. */
  useTime(nowS: number): void {
    const was = this.sticking;
    this.sticky.useTime(nowS);
    if (was && !this.sticking) this.host.ended?.('timeout');
  }

  private targetNow(id: number): StickyTarget | null {
    const t = this.host.target(id);
    if (t && t.teleportTs !== undefined && this.stamp !== undefined && t.teleportTs !== this.stamp) return null;
    return t;
  }
}
