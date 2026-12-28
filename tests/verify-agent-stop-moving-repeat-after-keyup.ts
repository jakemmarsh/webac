/**
 * BUG.agent-stop-moving-repeat-after-keyup (playwebac.com, Classic Dereth 1.0, agent=true, builds with
 * BUG.agent-stop-moving-repeat and BUG.agent-stop-moving-shift-held): `move_limiter limiter="repeat"` with sources
 * `agent_stop_moving ×2, agent_key_down, agent_key_up, agent_stop_moving ×4` (2026-12-02, trace 9fb34413df6b4cd9) and
 * `agent_key_up, agent_stop_moving, agent_key_down, agent_key_up, agent_stop_moving ×4` (2026-12-03, trace
 * 2c7c2bcacc7f70cb).
 *
 * Proven here: AgentApi.stopMoving counted a movement key the agent held (an ac_move's W, a walk task's W) as "own",
 * so a stop with W down sent W up (a standing MoveToState) AND retail's Stop Moving straight after it, byte-identical,
 * with nothing between: the `agent_key_up, agent_stop_moving` pair in both traces, the first copy of the run the
 * outgoing repeat cap cut. Fixed: the key releases go first and the Stop Moving is then decided by the host's test like
 * any other agent stop; only an attack order of the agent's own still forces it.
 *
 * Not reproduced from code: what made the stops after that pair go on prod (the same wiring here sends nothing for
 * them). Each agent Stop Moving that goes now names why (AgentApi AGENT_STOP_REASONS) in the move_limiter event's
 * `agentStops`, so the next sighting says which of autorun / server control / an attack pending / a held posture /
 * not-standing kept them going.
 *
 * Driven through the real pieces main.ts wires (as verify-agent-stop-moving-repeat.ts): AgentApi on a host whose keys
 * and Stop Moving are the real CameraController, each movement event sent by the real MovementSync with the shared
 * action counter's peek, and the host's stopMovingReason built with the real agentStopMovingReason, into the real
 * MoveLimiterReporter and the bridge's sanitizer. Shared code: the same in end of retail, Dark Majesty and AC1999.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { AGENT_STOP_REASONS, AgentApi, agentStopMovingNeeded, agentStopMovingReason, type AgentStopReason } from '../packages/renderer/src/agent/AgentApi.ts';
import { ClaudeControl } from '../packages/renderer/src/agent/claudeControl.ts';
import { CameraController } from '../packages/renderer/src/scene/CameraController.js';
import { MovementSync, type MovementState, type PlayerPosition } from '../packages/renderer/src/network/MovementSync.js';
import { MoveLimiterReporter, type MoveLimiterEvent } from '../packages/renderer/src/telemetry/MoveLimiterReporter.ts';
import { AGENT_STOP_REASONS as BRIDGE_AGENT_STOP_REASONS, sanitizeClientMoveLimiter } from '../services/ws-tcp-bridge/src/clientWorld.ts';
import { decodeMessage } from '../tools/lib/ac-wire.ts';
import { FakeHost } from './_harness/agentFake.ts';

const POS: PlayerPosition = { worldX: 85 + 169 * 192, worldZ: 20.5 + 180 * 192, groundY: 94, playerYaw: 0, landblock: 0, localX: 0, localY: 0, localZ: 0, inDungeon: false, onGround: true };
const stateOf = (c: CameraController): MovementState => ({
  forward: c.isMovingForward, backward: c.isMovingBackward, turnLeft: c.isTurningLeft, turnRight: c.isTurningRight,
  strafeLeft: c.isStrafingLeft, strafeRight: c.isStrafingRight, running: c.isRunning, forwardHoldRun: c.rawForwardHoldRun,
  runToggle: c.runToggle, serverControlled: c.controlledByServer, movementEvent: c.movementEvents,
});

function wiredPage() {
  const sent: Uint8Array[] = [];
  let seq = 0;
  const sync = new MovementSync({ sendMessage: (b: Uint8Array) => { sent.push(b); } } as never, () => ++seq, () => seq);
  const limiter: string[] = [];
  sync.onLimiter = (kind) => { limiter.push(kind); };
  const cam = new CameraController(new THREE.PerspectiveCamera());
  cam.onMovementEvent = () => sync.sendMovementEventNow(stateOf(cam), POS, 1000);
  /** Another game action through the same counter (a Use, whose server MoveTo a stop then cancels). */
  const otherAction = () => { seq++; sent.push(new Uint8Array([0xb1, 0xf7, 0, 0])); };
  const mts = () => sent.map((b) => decodeMessage(b)).filter((a) => a?.kind === 'moveToState');
  return { sync, cam, mts, limiter, otherAction };
}

/** main.ts's agent host: keys → the camera, stopMovingAction(reason) → Stop Moving, stopMovingReason → agentStopMovingReason. */
class PageHost extends FakeHost {
  attackRunning = false;
  heldSubstate = 0;
  constructor(private readonly page: ReturnType<typeof wiredPage>) { super(); }
  override key = (code: string, down: boolean) => {
    if (down) this.keys.add(code); else this.keys.delete(code);
    if (down) this.page.cam.simulateKeyDown(code, 'agent'); else this.page.cam.simulateKeyUp(code, 'agent');
  };
  stopMovingAction = (reason?: AgentStopReason) => this.page.cam.stopMoving('agent', reason);
  stopMovingReason = () => agentStopMovingReason({
    standingStopSent: this.page.sync.standingStopSent,
    autoRun: this.page.cam.autoRun,
    controlledByServer: this.page.cam.controlledByServer,
    attackPending: this.attackRunning,
    heldSubstate: this.heldSubstate,
  });
}

const standing = (a: ReturnType<ReturnType<typeof wiredPage>['mts']>[number] | undefined) =>
  a?.kind === 'moveToState' && a.raw.forward === undefined && a.raw.sidestep === undefined && a.raw.turn === undefined;

describe('the prod shapes: a stop with the agent\'s W down sends W up only, and later stops nothing (every era)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('2026-12-03 (2c7c2bcacc7f70cb): stop with W down, ac_move forward, stop ×4 before it ends: two W ups, no Stop Moving copies, no limiter', async () => {
    const page = wiredPage();
    const api = new AgentApi(new PageHost(page));
    page.cam.stopMoving(); // the server last heard a standing stop
    void api.move('forward', 5);
    expect(page.mts()).toHaveLength(2); // + W down
    api.stopMoving();
    // Before the fix: W up AND an identical Stop Moving (agent_key_up, agent_stop_moving).
    expect(page.mts()).toHaveLength(3);
    expect(standing(page.mts().at(-1))).toBe(true);
    void api.move('forward', 5);
    for (let i = 0; i < 4; i++) api.stopMoving();
    expect(page.mts()).toHaveLength(5); // W down, W up
    expect(page.cam.recentMovementEventSources.slice(-4)).toEqual(['agent_key_down', 'agent_key_up', 'agent_key_down', 'agent_key_up']);
    expect(page.sync.moveToStateRepeatsDropped).toBe(0);
    expect(page.limiter).toEqual([]);
    expect(page.cam.isMovingForward).toBe(false);
    await vi.advanceTimersByTimeAsync(6000); // the moves' own key-ups later: W is already up, nothing more
    expect(page.mts()).toHaveLength(5);
  });

  it('2026-12-02 (9fb34413df6b4cd9): stop ×2, ac_move forward, stop ×4: the first stop goes, then only W down / W up', () => {
    const page = wiredPage();
    const api = new AgentApi(new PageHost(page));
    api.stopMoving(); api.stopMoving();
    void api.move('forward', 1);
    for (let i = 0; i < 4; i++) api.stopMoving();
    expect(page.cam.recentMovementEventSources).toEqual(['agent_stop_moving', 'agent_key_down', 'agent_key_up']);
    expect(page.mts()).toHaveLength(3);
    expect(page.limiter).toEqual([]);
  });

  it('a walk task\'s W, stopped: W up alone (its cancel lets go of the keys), and the body stands', () => {
    const page = wiredPage();
    const host = new PageHost(page);
    const api = new AgentApi(host);
    page.cam.stopMoving();
    // A walk under way: its keys pressed through the agent's own key path (as walkTo's steps do).
    (api as unknown as { key(c: string, d: boolean): void }).key('KeyW', true);
    const before = page.mts().length;
    api.stopMoving();
    expect(page.mts().length).toBe(before + 1);
    expect(standing(page.mts().at(-1))).toBe(true);
  });
});

describe('the inverse: a stop that changes something still sends exactly one', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  function standingPage() {
    const page = wiredPage();
    const host = new PageHost(page);
    const api = new AgentApi(host);
    page.cam.stopMoving();
    return { page, host, api, before: page.mts().length };
  }

  it('moving (W held by the player\'s own key): the agent\'s stop lets go of it, and that W up is the one MoveToState', () => {
    const { page, api } = standingPage();
    page.cam.simulateKeyDown('KeyW');
    const before = page.mts().length;
    api.stopMoving(); api.stopMoving();
    expect(page.cam.isMovingForward).toBe(false);
    expect(page.mts().length).toBe(before + 1);
    expect(standing(page.mts().at(-1))).toBe(true);
  });

  it('autorunning: one stop, autorun off', () => {
    const { page, api, before } = standingPage();
    page.cam.toggleAutoRun();
    const b = page.mts().length;
    expect(b).toBeGreaterThan(before);
    api.stopMoving(); api.stopMoving();
    expect(page.cam.autoRun).toBe(false);
    expect(page.mts().length).toBe(b + 1);
    expect(page.cam.recentAgentStopReasons).toEqual(['auto_run']);
  });

  it('under server control: one stop takes control back', () => {
    const { page, api, before } = standingPage();
    page.cam.loseControlToServer();
    api.stopMoving(); api.stopMoving();
    expect(page.cam.controlledByServer).toBe(false);
    expect(page.mts().length).toBe(before + 1);
    expect(page.cam.recentAgentStopReasons).toEqual(['server']);
  });

  it('under server control with the agent\'s W down: its release sends nothing (NukeCommand), the stop goes, once', () => {
    const { page, api } = standingPage();
    void api.move('forward', 5);
    page.cam.loseControlToServer();
    const before = page.mts().length;
    api.stopMoving();
    expect(page.mts().length).toBe(before + 1);
    expect(page.cam.recentAgentStopReasons).toEqual(['server']);
  });

  it('an attack pending: one stop', () => {
    const { page, host, api, before } = standingPage();
    host.attackRunning = true;
    api.stopMoving();
    host.attackRunning = false; // the stop's AbortAutomaticAttack ended it
    api.stopMoving();
    expect(page.mts().length).toBe(before + 1);
    expect(page.cam.recentAgentStopReasons).toEqual(['attack']);
  });

  it('a held posture (Crouch): one stop', () => {
    const { page, host, api, before } = standingPage();
    host.heldSubstate = 0x41000012;
    api.stopMoving();
    host.heldSubstate = 0; // Stop Moving's DoMotion(Ready) ended it
    api.stopMoving();
    expect(page.mts().length).toBe(before + 1);
    expect(page.cam.recentAgentStopReasons).toEqual(['substate']);
  });

  it('a Use went out since the standing stop: one stop', () => {
    const { page, api, before } = standingPage();
    page.otherAction();
    api.stopMoving(); api.stopMoving();
    expect(page.mts().length).toBe(before + 1);
    expect(page.cam.recentAgentStopReasons).toEqual(['not_standing']);
  });

  it('the agent\'s own attack order: the stop always goes (own_attack), even standing', () => {
    const { page, api, before } = standingPage();
    (api as unknown as { attackTarget: number }).attackTarget = 0x50000001;
    api.stopMoving();
    expect(page.mts().length).toBe(before + 1);
    expect(page.cam.recentAgentStopReasons).toEqual(['own_attack']);
  });

  it('claudeControl takeover then pause while standing: nothing more sent', () => {
    const { page, api, before } = standingPage();
    const control = new ClaudeControl({ stopMoving: () => { api.stopMoving(); }, pauseRoutine: () => { api.stopMoving(); }, say: () => {} });
    control.claudeRoutine = true;
    expect(control.gate('walkTo')).toBeNull();
    control.playerInput();
    control.pause();
    expect(page.mts().length).toBe(before);
  });

  it('agentStopMovingReason names the first input that needs the stop; agentStopMovingNeeded agrees', () => {
    const idle = { standingStopSent: true, autoRun: false, controlledByServer: false, attackPending: false, heldSubstate: 0 };
    expect(agentStopMovingReason(idle)).toBeNull();
    expect(agentStopMovingReason({ ...idle, autoRun: true })).toBe('auto_run');
    expect(agentStopMovingReason({ ...idle, controlledByServer: true })).toBe('server');
    expect(agentStopMovingReason({ ...idle, attackPending: true })).toBe('attack');
    expect(agentStopMovingReason({ ...idle, heldSubstate: 0x41000012 })).toBe('substate');
    expect(agentStopMovingReason({ ...idle, standingStopSent: false })).toBe('not_standing');
    for (const s of [idle, { ...idle, autoRun: true }, { ...idle, standingStopSent: false }]) {
      expect(agentStopMovingNeeded(s)).toBe(agentStopMovingReason(s) !== null);
    }
  });
});

describe('telemetry: a repeat run of agent stops says why each went (move_limiter agentStops)', () => {
  it('the reasons ride the event and survive the bridge sanitizer; the vocabularies match', () => {
    expect([...BRIDGE_AGENT_STOP_REASONS]).toEqual([...AGENT_STOP_REASONS]);
    const page = wiredPage();
    const api = new AgentApi(new PageHost(page));
    const posted: MoveLimiterEvent[] = [];
    const reporter = new MoveLimiterReporter({
      endpoint: 'https://bridge.example/__client', build: 'test', trace: 'abcdef0123456789', era: () => 'classic-dereth-1-0', server: () => null,
      context: () => ({ sources: page.cam.recentMovementEventSources, agentStops: page.cam.recentAgentStopReasons, fps: 60, routine: null, txPaced: null }),
      now: () => 1000,
      send: (_url, body) => { posted.push(JSON.parse(body) as MoveLimiterEvent); },
    });
    page.sync.onLimiter = (kind, snap) => { reporter.engage(kind, snap); };
    // A server that keeps the agent's stops needed (control lost before each): the cap drops the one past it.
    for (let i = 0; i < 2 + MovementSync.MOVE_TO_STATE_REPEATS; i++) { page.cam.loseControlToServer(); api.stopMoving(); }
    expect(page.sync.moveToStateRepeatsDropped).toBe(1);
    expect(posted).toHaveLength(1);
    const ev = posted[0];
    expect(ev.agentStops!.length).toBeGreaterThanOrEqual(5);
    expect(new Set(ev.agentStops)).toEqual(new Set(['server']));
    const clean = sanitizeClientMoveLimiter({ ...ev, eid: '0123456789ab', agentStops: ['server', 'server', 'bogus'] });
    expect(clean?.agentStops).toEqual(['server', 'server']);
  });
});
