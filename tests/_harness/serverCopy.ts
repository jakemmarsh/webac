/**
 * The server's own copy of the player's body, for a DungeonHost walk: ACE simulates a PK this way (Player_Tick.cs:154
 * FastTick => IsPKType, UpdatePlayerPhysics → PhysicsObj.update_object), ClassicACE and the GDL family everyone. The copy
 * runs on the commands and heading of the last message; each message sweeps it to the place it carries
 * (PhysicsObj.update_object_server_new). Only a MoveToState sets its commands; an AutonomousPosition moves and turns it.
 *
 * What goes out, and when, is the client's own MovementSync, fed as main.ts feeds it: a MoveToState on each movement key
 * event (CameraController.onMovementEvent), nothing when the hold-run key alone changes (retail's SetHoldRun @ 006b3370),
 * its position-event rule every frame, and what the agent asks for (AgentHost.reportPosition, reportPace). A first
 * version of this file sent a MoveToState on a run / walk change, which no client does, and hid
 * BUG.agent-walk-to-cell-with-portal. Each message takes `delay()` ms, never overtaking the one before.
 *
 * The body itself moves by its motion links here (motion table 0x09000001): a run turned into a walk plays 2.16 m of link,
 * a release coasts 0.94 m (a run's) or 0.41 m (a walk's).
 */
import { MovementSync, type MovementState, type PlayerPosition } from '../../packages/renderer/src/network/MovementSync.ts';
import type { DungeonHost } from './dungeonWalk.ts';
import type { DungeonNav } from './dungeonNav.ts';

type Mode = 'run' | 'walk' | 'stop';
const WALK_MPS = 3.12, LINK_M = 2.16, LINK_MPS = 2.7, RUN_COAST_M = 0.94, WALK_COAST_M = 0.41, FRAME_MS = 1000 / 60;

/** One body: its place (global m), its commands and its motion links. */
class Body {
  x = 0; y = 0; z = 0; yaw = 0;
  private mode: Mode = 'stop';
  private link = 0;
  private coast = 0;
  private coastV = 0;
  private v = 0;
  private readonly slide = { slidingNormal: null };
  constructor(private readonly nav: DungeonNav) {}
  command(mode: Mode): void {
    if (mode === this.mode) return;
    if (mode === 'stop') { const run = this.link <= 0 && this.v > 3.6; this.coast = run ? RUN_COAST_M : WALK_COAST_M; this.coastV = run ? this.v : WALK_MPS; }
    if (this.mode === 'run' && mode === 'walk' && this.v > 3.6) this.link = LINK_M;
    this.mode = mode;
  }
  step(ms: number): void {
    const dt = ms / 1000;
    let v = 0;
    if (this.link > 0) { v = LINK_MPS; this.link -= v * dt; } else if (this.mode !== 'stop') v = this.mode === 'run' ? this.nav.runSpeed : WALK_MPS;
    else if (this.coast > 0) { v = this.coastV; this.coast -= v * dt; }
    this.v = v;
    if (!v) return;
    const q = this.nav.stepBody({ x: this.x, y: this.y, z: this.z }, -Math.sin(this.yaw) * v * dt, -Math.cos(this.yaw) * v * dt, dt, this.slide as Parameters<DungeonNav['stepBody']>[4]);
    this.x = q.x; this.y = q.y; this.z = q.z;
  }
}

export interface PortalSpot { x: number; y: number; z: number; /** The server's touch: the portal's sphere + the body's (m). */ touch: number; to: { cell: number; x: number; y: number; z: number } }

export class ServerCopy {
  /** Nearest the copy and the body came to the portal's middle (m). */
  copyMin = Infinity;
  bodyMin = Infinity;
  teleported = false;
  /** Called after each page look's movement (a portal that comes into view on the way). */
  onLook: (() => void) | null = null;
  /** Every message sent: when, its kind and, for a MoveToState, its raw motion (moveToStateMotionCode: `fr` a run, `f` a walk). */
  readonly sent: Array<{ at: number; kind: 'ap' | 'mts'; motion?: string }> = [];

  constructor(host: DungeonHost, nav: DungeonNav, portal: PortalSpot, delay: () => number, sendPace = true) {
    const h = host as unknown as { me: { cell: number; x: number; y: number; z: number; yaw: number }; bx: number; by: number; keys: Set<string>; runDefault: boolean; key(code: string, down: boolean): void; reportPosition?: () => void; reportPace?: () => void; updateCell(): void; physics(ms: number): void };
    const body = new Body(nav), copy = new Body(nav);
    // `mode` null: an AutonomousPosition, which carries no commands.
    const queue: Array<{ at: number; mode: Mode | null; x: number; y: number; z: number; yaw: number }> = [];
    let clock = 0, due = 0, started = false, events = 0, seq = 0;
    const mode = (): Mode => (!h.keys.has('KeyW') ? 'stop' : h.keys.has('ShiftLeft') !== h.runDefault ? 'run' : 'walk');
    const sync = new MovementSync({ sendMessage: () => {} } as never, () => ++seq, () => seq);
    sync.onPositionSent = (f) => {
      due = Math.max(due, clock + delay());
      this.sent.push({ at: clock, kind: f.kind, ...(f.motion !== undefined ? { motion: f.motion } : {}) });
      const m = f.kind === 'ap' ? null : !f.motion?.includes('f') ? 'stop' : f.motion.includes('r') ? 'run' : 'walk';
      queue.push({ at: due, mode: m, x: h.bx + h.me.x, y: h.by + h.me.y, z: h.me.z, yaw: h.me.yaw });
    };
    const state = (): MovementState => ({
      forward: h.keys.has('KeyW'), backward: h.keys.has('KeyS'), turnLeft: false, turnRight: false, strafeLeft: h.keys.has('KeyZ'), strafeRight: h.keys.has('KeyC'),
      running: h.keys.has('ShiftLeft') !== h.runDefault, runToggle: h.runDefault, movementEvent: events,
    });
    const at = (): PlayerPosition => {
      const cell = h.me.cell >>> 0, inside = (cell & 0xffff) >= 0x100;
      return { worldX: h.bx + h.me.x, worldZ: h.by + h.me.y, groundY: h.me.z, playerYaw: h.me.yaw, landblock: 0, localX: 0, localY: 0, localZ: 0, inDungeon: false, surfaceCell: inside ? cell : 0, onGround: true };
    };
    // CameraController.pressKey / releaseKey: a movement key that really goes down or comes up is an event, sent at once.
    const press = h.key;
    h.key = (code, down) => {
      const was = h.keys.has(code);
      press.call(host, code, down);
      if (was === down || !['KeyW', 'KeyS', 'KeyZ', 'KeyC'].includes(code)) return;
      events++;
      sync.sendMovementEventNow(state(), at(), clock);
    };
    h.reportPosition = () => sync.sendAutonomousPositionNow(at(), clock);
    if (sendPace) h.reportPace = () => sync.sendPaceChange(state(), at(), clock);
    const near = (b: Body): number => (Math.abs(b.z - portal.z) < 2.5 ? Math.hypot(b.x - portal.x, b.y - portal.y) : Infinity);
    const look = (): void => { this.copyMin = Math.min(this.copyMin, near(copy)); this.bodyMin = Math.min(this.bodyMin, near(body)); };
    h.physics = (dt) => {
      for (let left = dt; left > 1e-6 && !this.teleported; left -= FRAME_MS) {
        const ms = Math.min(left, FRAME_MS);
        clock += ms;
        Object.assign(body, { x: h.bx + h.me.x, y: h.by + h.me.y, z: h.me.z, yaw: h.me.yaw });
        if (!started) { started = true; Object.assign(copy, { x: body.x, y: body.y, z: body.z, yaw: body.yaw }); }
        body.command(mode());
        body.step(ms);
        h.me.x = body.x - h.bx; h.me.y = body.y - h.by; h.me.z = body.z;
        h.updateCell();
        sync.update(state(), at(), clock);
        copy.step(ms);
        look();
        while (queue.length && queue[0].at <= clock) {
          const m = queue.shift()!;
          if (m.mode) copy.command(m.mode);
          const from = { x: copy.x, y: copy.y }, n = Math.max(1, Math.ceil(Math.hypot(m.x - from.x, m.y - from.y) / 0.2));
          for (let i = 1; i <= n; i++) { copy.x = from.x + ((m.x - from.x) * i) / n; copy.y = from.y + ((m.y - from.y) * i) / n; look(); }
          copy.z = m.z; copy.yaw = m.yaw;
        }
        if (this.copyMin < portal.touch) {
          this.teleported = true;
          h.bx = (portal.to.cell >>> 24) * 192; h.by = ((portal.to.cell >>> 16) & 0xff) * 192;
          Object.assign(h.me, portal.to);
        }
      }
      this.onLook?.();
    };
  }
}
