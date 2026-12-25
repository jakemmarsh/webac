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
 */

/** How far (m) the copy may be ahead before a position goes out: well under the servers' 10 m (AC1999 / GDLE take 25 m on an AutonomousPosition, 10 m on a MoveToState). What is left is for uneven latency and a late frame. */
export const SERVER_COPY_LEAD_M = 4;

/** The speed of the commands just sent, player-local (m/s): side + right, forward + ahead (CameraController.motionVelocity). */
export interface CommandVelocity { side: number; forward: number }

interface Body { worldX: number; worldZ: number; playerYaw: number }

export class ServerCopyLead {
  private motion: (CommandVelocity & { turning: boolean }) | null = null;
  /** The heading the copy was last given; it follows ours only while a turn command is out. */
  private yaw = 0;
  private from = { x: 0, z: 0 };
  /** The free body's displacement since `from`. */
  private run = { x: 0, z: 0 };
  private at = 0;

  /** A MoveToState went out from `body`: the copy runs on these commands (null = standing). */
  commandsSent(v: CommandVelocity | null, turning: boolean, body: Body, now: number): void {
    this.motion = v && (v.side !== 0 || v.forward !== 0) ? { ...v, turning } : null;
    this.positionSent(body, now);
  }

  /** The copy is where `body` is now; its commands go on. */
  positionSent(body: Body, now: number): void {
    this.yaw = body.playerYaw;
    this.from = { x: body.worldX, z: body.worldZ };
    this.run = { x: 0, z: 0 };
    this.at = now;
  }

  /** The server took the body over (a MoveTo, a swing): the commands we sent no longer run it. */
  commandsEnded(): void { this.motion = null; }

  /** One frame on. True when the copy is more than SERVER_COPY_LEAD_M past us along the way it runs. */
  step(body: Body, now: number): boolean {
    const m = this.motion;
    const dt = Math.max(0, now - this.at) / 1000;
    this.at = now;
    if (!m) return false;
    if (m.turning) this.yaw = body.playerYaw;
    // CameraController.localToWorld.
    const sin = Math.sin(this.yaw), cos = Math.cos(this.yaw);
    this.run.x += (-sin * m.forward - cos * m.side) * dt;
    this.run.z += (-cos * m.forward + sin * m.side) * dt;
    const dx = this.run.x - (body.worldX - this.from.x);
    const dz = this.run.z - (body.worldZ - this.from.z);
    // Behind us (a slide or a push faster than the commands) is not this: nothing extra goes out for it.
    return dx * dx + dz * dz > SERVER_COPY_LEAD_M * SERVER_COPY_LEAD_M && dx * this.run.x + dz * this.run.z > 0;
  }
}
