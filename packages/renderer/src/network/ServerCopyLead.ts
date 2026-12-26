/**
 * BUG.server-runs-through-what-holds-us — how far the server's own copy of the player has run ahead of the body.
 *
 * The GDL family (GDL-Classic, Seedsow, GDLE, the AC1999 server) runs the player's body itself from the last
 * MoveToState until the next message (ClientEvents.cpp MOVE_TO: raw_state = …, apply_raw_movement). None of the three
 * sources builds the landscape's scenery (CLandBlock::get_land_scenes: `#if 0` in ClassicDereth and Seedsow
 * PhatSDK/LandBlock.cpp:366 / :373, an empty body in AC1999's :364), so a tree that stops us does not stop the copy.
 * Our frame does not change while we are held, ShouldSendPositionEvent @ 006b45e0 sends nothing, and the next message,
 * 10 m or more from the copy, is answered with a forced position: the player is pulled through the tree.
 *
 * This keeps the difference between where the commands last SENT carry a free body and where ours went, both since the
 * last position sent (a MoveToState and an AutonomousPosition both put the copy back on us). A constant latency
 * cancels: the copy starts and is put back equally late.
 *
 * BUG.server-copy-keeps-old-heading — the copy may also face another way than the message said. Those servers apply a
 * message's position AND heading through CTransition::find_transitional_position, which returns false on a first step
 * shorter than F_EPSILON (0.2 mm) that is not exactly 0; the caller then drops both (ClassicDereth ClientEvents.cpp
 * 3987 / 4182, Seedsow 3225, AC1999 4752 / 5091). A player who stands, faces elsewhere with no turn command
 * (mouse-look, an agent's walk) and runs is so far from the copy's place only by rounding, and in about 4 runs of 10
 * the copy ran off along the heading it had before (local GDL, 2026-12-26). So every heading sent since the last
 * message that surely moved the copy is one it may have, and the copy is followed along each.
 *
 * BUG.server-copy-stalls-at-block-edge — put into the next landblock, the copy may then hardly move for up to 1.7 s
 * (local GDL, 2026-12-26: about 1 m while we ran 7-13 m, only seen going south; why is not known). A
 * fast runner's next position, a second later, is past the 10 m. So for a while after a block edge it may also be
 * standing where the last position put it.
 */

/** How far (m) the copy may be ahead before a position goes out: well under the servers' 10 m (AC1999 / GDLE take 25 m on an AutonomousPosition, 10 m on a MoveToState). What is left is for uneven latency and a late frame. */
export const SERVER_COPY_LEAD_M = 4;

/** The speed of the commands just sent, player-local (m/s): side + right, forward + ahead (CameraController.motionVelocity). */
export interface CommandVelocity { side: number; forward: number }

interface Body { worldX: number; worldZ: number; playerYaw: number }

/** The copy, if it has this heading: how far its commands carried it since the last position sent. */
interface Copy { yaw: number; x: number; z: number }
/** A message this far (m) from the last one's place, or from where the copy ran since, is applied for certain. */
const SURELY_APPLIED_M = 0.5;
/** How long (ms) after our body enters another landblock the copy may be standing still. */
export const BLOCK_EDGE_STALL_MS = 2500;
const BLOCK_M = 192;
/** Headings closer than this (rad) count as one. */
const SAME_HEADING = 0.1;
const apart = (a: number, b: number): number => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)));

export class ServerCopyLead {
  private motion: CommandVelocity | null = null;
  private turning = false;
  /** One per heading the copy may have (newest last); they follow ours only while a turn command is out. */
  private copies: Copy[] = [];
  private bodyYaw = 0;
  private from = { x: 0, z: 0 };
  private at = 0;
  private block = '';
  private blockAt = -Infinity;

  /** A MoveToState went out from `body`: the copy runs on these commands (null = standing). */
  commandsSent(v: CommandVelocity | null, turning: boolean, body: Body, now: number): void {
    this.motion = v && (v.side !== 0 || v.forward !== 0) ? { ...v } : null;
    this.turning = turning;
    this.positionSent(body, now);
  }

  /** The copy is where `body` is now; its commands go on. */
  positionSent(body: Body, now: number): void {
    const moved = Math.hypot(body.worldX - this.from.x, body.worldZ - this.from.z);
    const applied = moved > SURELY_APPLIED_M || this.copies.some((c) => Math.hypot(c.x, c.z) > SURELY_APPLIED_M);
    const kept = applied ? [] : this.copies.filter((c) => apart(c.yaw, body.playerYaw) >= SAME_HEADING);
    this.copies = [...kept, { yaw: body.playerYaw, x: 0, z: 0 }].map((c) => ({ yaw: c.yaw, x: 0, z: 0 }));
    this.bodyYaw = body.playerYaw;
    this.from = { x: body.worldX, z: body.worldZ };
    this.at = now;
  }

  /** The server took the body over (a MoveTo, a swing): the commands we sent no longer run it. */
  commandsEnded(): void { this.motion = null; this.turning = false; }

  /** One frame on. True when the copy may be more than SERVER_COPY_LEAD_M from us: past us along the way it runs, or stalled at a block edge. */
  step(body: Body, now: number): boolean {
    const m = this.motion;
    const dt = Math.max(0, now - this.at) / 1000;
    this.at = now;
    const turned = this.turning ? body.playerYaw - this.bodyYaw : 0;
    this.bodyYaw = body.playerYaw;
    const block = `${Math.floor(body.worldX / BLOCK_M)},${Math.floor(body.worldZ / BLOCK_M)}`;
    if (block !== this.block) { if (this.block) this.blockAt = now; this.block = block; }
    // Standing at the last position sent, while we ran on.
    let ahead = m !== null && now - this.blockAt < BLOCK_EDGE_STALL_MS
      && Math.hypot(body.worldX - this.from.x, body.worldZ - this.from.z) > SERVER_COPY_LEAD_M;
    for (const c of this.copies) {
      c.yaw += turned;
      if (!m) continue;
      // CameraController.localToWorld.
      const sin = Math.sin(c.yaw), cos = Math.cos(c.yaw);
      c.x += (-sin * m.forward - cos * m.side) * dt;
      c.z += (-cos * m.forward + sin * m.side) * dt;
      const dx = c.x - (body.worldX - this.from.x);
      const dz = c.z - (body.worldZ - this.from.z);
      // Behind us (a slide or a push faster than the commands) is not this: nothing extra goes out for it.
      if (dx * dx + dz * dz > SERVER_COPY_LEAD_M * SERVER_COPY_LEAD_M && dx * c.x + dz * c.z > 0) ahead = true;
    }
    return ahead;
  }
}
