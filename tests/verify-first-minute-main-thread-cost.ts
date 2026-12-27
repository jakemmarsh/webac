/**
 * PERF.slow-first-minute-diagnostics, second pass (2026-10-20). Production, build ac62d477: a Windows
 * RX 7900 XTX machine at Yaraq ran 294 ms frames with frameStep's own JS at 117 ms and 34.6 s of long
 * tasks in the minute, so ~22 s of main thread ran OUTSIDE frameStep, and nothing said where. The
 * first_minute event now carries frameStep's time by phase, the server-message and streamed-DAT
 * handler time with the longest call's op, the longest long task, the renderer's programs (live and
 * created in the minute, with the render time of the frames that created them), geometries,
 * textures, the scene's object count and the live server objects; the bridge keeps them, bounded.
 *
 * Drives the real WorldReporter, MainThreadCost meters, the streaming rebuild / retry paths and the
 * bridge sanitizer.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { WorldReporter, MAX_PHASE_KEYS, type WorldEvent, type FirstMinuteEvent } from '../packages/renderer/src/telemetry/WorldReporter';
import {
  FRAME_PHASES, PHASE, ROUTINE_PHASES, ROUTINE_PHASE, FramePhaseTimer, HandlerMeter, ProgramCreationCounter, connectionEventOp, opToken, streamHandlerCost, timedAgentTick,
} from '../packages/renderer/src/telemetry/MainThreadCost';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi';
import { ALL_MODULES_OFF } from '../packages/shared/src/routines/index';
import { FakeHost } from './_harness/agentFake';
import { rebuildOnArrival } from '../packages/renderer/src/dat/streaming/StreamingDats';
import { runRetryingOnArrival } from '../packages/renderer/src/dat/streaming/RetryOnArrival';
import { sanitizeClientWorld, FRAME_PHASES as BRIDGE_PHASES, ROUTINE_PHASES as BRIDGE_ROUTINE_PHASES } from '../services/ws-tcp-bridge/src/clientWorld';
import { CLIENT_PREWORLD_MAX_BODY } from '../services/ws-tcp-bridge/src/clientPreworld';

function rig() {
  const events: WorldEvent[] = [];
  const clock = { t: 1000 };
  const r = new WorldReporter({
    endpoint: 'http://x/client-preworld', build: 'abc1234', trace: 'feedc0de12345678', era: () => 'eor', server: () => 'levistras',
    now: () => clock.t, send: (_u, b) => { events.push(JSON.parse(b) as WorldEvent); },
    // A fixed probe: the real one times a loop on this machine, so two runs compared field by field differed by 0.1 ms.
    cpuProbe: () => 0.9,
  });
  const net = new HandlerMeter(() => clock.t);
  const stream = new HandlerMeter(() => clock.t);
  r.setHandlerMeters(net, stream);
  const programs = { created: 40 };
  r.setSources({
    screen: () => 'world',
    programsCreated: () => programs.created,
    rendererState: () => ({ programs: 61, geometries: 1800, textures: 950 }),
    sceneObjects: () => 23_456,
    serverObjects: () => 312,
  });
  r.setGpu('discrete', 'ANGLE (AMD, AMD Radeon RX 7900 XTX Direct3D11 vs_5_0 ps_5_0, D3D11)');
  return { r, events, clock, net, stream, programs };
}

const first = (events: WorldEvent[]) => events.find((e) => e.outcome === 'first_minute') as FirstMinuteEvent;

/** A phase array with `ms` for the named phases, 0 elsewhere. */
function phases(ms: Partial<Record<typeof FRAME_PHASES[number], number>>): Float64Array {
  const a = new Float64Array(FRAME_PHASES.length);
  for (const [k, v] of Object.entries(ms)) a[PHASE[k as typeof FRAME_PHASES[number]]] = v!;
  return a;
}

describe('FramePhaseTimer — frameStep split at its phase boundaries', () => {
  it('each mark takes the time since the previous one; a phase marked twice adds up; begin clears', () => {
    const clock = { t: 0 };
    const ph = new FramePhaseTimer(() => clock.t);
    ph.begin(100);
    clock.t = 103; ph.mark(PHASE.tags);
    clock.t = 110; ph.mark(PHASE.anim);
    clock.t = 150; ph.mark(PHASE.sweep);
    clock.t = 152; ph.mark(PHASE.anim);
    clock.t = 232; ph.mark(PHASE.render);
    expect(ph.frameMs[PHASE.tags]).toBe(3);
    expect(ph.frameMs[PHASE.anim]).toBe(9);
    expect(ph.frameMs[PHASE.sweep]).toBe(40);
    expect(ph.frameMs[PHASE.render]).toBe(80);
    ph.begin(300);
    expect([...ph.frameMs].every((v) => v === 0)).toBe(true);
  });
  it('counts the frames begun, so a once-per-animation-frame reader (tools/measure-perf.ts) counts each frame once', () => {
    const clock = { t: 0 };
    const ph = new FramePhaseTimer(() => clock.t);
    expect(ph.frames).toBe(0);
    ph.begin(0); clock.t = 5; ph.mark(PHASE.render);
    expect(ph.frames).toBe(1);
    ph.begin(16); clock.t = 20; ph.mark(PHASE.render);
    expect(ph.frames).toBe(2);
    expect(ph.frameMs[PHASE.render]).toBe(4);
  });
  it('slowFrame names the slowest recent frame by its largest phase, for 2 s', () => {
    const clock = { t: 0 };
    const ph = new FramePhaseTimer(() => clock.t);
    const none = { slowPart: null, slowPartMs: null };
    const frame = (agent: number, render: number) => {
      ph.begin(clock.t);
      clock.t += agent; ph.mark(PHASE.agent);
      clock.t += render; ph.mark(PHASE.render);
      ph.end();
    };
    frame(60, 60); // slow in all, no phase of 100 ms
    expect(ph.slowFrame(clock.t)).toEqual(none);
    frame(1500, 20);
    frame(5, 120); // a smaller one does not replace it
    expect(ph.slowFrame(clock.t)).toEqual({ slowPart: 'agent', slowPartMs: 1500 });
    clock.t += 2000;
    expect(ph.slowFrame(clock.t)).toEqual(none);
    frame(5, 120);
    expect(ph.slowFrame(clock.t)).toEqual({ slowPart: 'render', slowPartMs: 120 });
  });
});

describe('WorldReporter — where the first minute went', () => {
  it('phaseMs: the mean per measured frame, largest first, at most ten keys, 0.1 ms, empty phases left out', () => {
    const { r, events, clock } = rig();
    r.enteredWorld();
    for (let i = 0; i < 120; i++) {
      clock.t += 300;
      // every phase but 'sync' has time; physics alternates 2.2 / 0 (a 1.1 mean)
      r.frame(clock.t, true, 117, phases({
        tags: 0.2, physics: i % 2 ? 2.2 : 0, sweep: 0.3, anim: 12, camera: 0.4, fx: 3, stream: 9, hud: 5, lod: 1.5, warmup: 0.5, render: 80,
      }));
      if (i % 3 === 0) r.tick();
    }
    clock.t += 30_000; r.tick();
    const ev = first(events);
    expect(Object.keys(ev.phaseMs!)).toHaveLength(MAX_PHASE_KEYS);
    expect(Object.keys(ev.phaseMs!)).toEqual(['render', 'anim', 'stream', 'hud', 'fx', 'lod', 'physics', 'warmup', 'camera', 'sweep']);
    expect(ev.phaseMs).toMatchObject({ render: 80, anim: 12, stream: 9, physics: 1.1, lod: 1.5 });
    expect(ev.phaseMs).not.toHaveProperty('sync');   // no time: not sent
    expect(ev.phaseMs).not.toHaveProperty('tags');   // the 11th largest: cut
  });

  it('a page without phase timing (an older frame call) sends phaseMs and compileMs null', () => {
    const { r, events, clock } = rig();
    r.enteredWorld();
    for (let i = 0; i < 70; i++) { clock.t += 1000; r.frame(clock.t, true, 5); r.tick(); }
    const ev = first(events);
    expect(ev.phaseMs).toBeNull();
    expect(ev.compileMs).toBeNull();
  });

  it('handler time outside frameStep: totals, the longest call and its op; reset at each world entry', () => {
    const { r, events, clock, net, stream } = rig();
    net.time('objectCreate', () => { clock.t += 900; });          // before this entry: not counted
    r.enteredWorld();
    net.time('objectCreate', () => { clock.t += 40; });
    net.time(() => connectionEventOp({ type: 'message', data: { type: 'direct', opcode: 0xF745 } }), () => { clock.t += 350; });
    net.time('gameEvent', () => { clock.t += 10; });
    stream.time('bundle', () => { clock.t += 120; });
    stream.time('rebuild', () => { clock.t += 30; });
    r.longTask(0); // not supported here: longTaskMaxMs stays null
    for (let i = 0; i < 70; i++) { clock.t += 1000; r.frame(clock.t, true, 5); r.tick(); }
    const ev = first(events);
    expect(ev.netHandlerMs).toBe(400);
    expect(ev.streamHandlerMs).toBe(150);
    expect(ev.longestHandlerMs).toBe(350);
    expect(ev.longestHandlerOp).toBe('m:f745');
    expect(ev.longTaskMaxMs).toBeNull();
  });

  it('a streamed-DAT landing that is the longest call is named with an s: prefix', () => {
    const { r, events, clock, net, stream } = rig();
    r.enteredWorld();
    net.time('objectCreate', () => { clock.t += 40; });
    stream.time('pack_world', () => { clock.t += 700; });
    for (let i = 0; i < 70; i++) { clock.t += 1000; r.frame(clock.t, true, 5); r.tick(); }
    expect(first(events)).toMatchObject({ longestHandlerMs: 700, longestHandlerOp: 's:pack_world' });
  });

  it('the longest long task, inside the first minute only', () => {
    const { r, events, clock } = rig();
    (r as unknown as { longTasksSupported: boolean }).longTasksSupported = true;
    r.enteredWorld();
    r.longTask(120); r.longTask(2400); r.longTask(80);
    for (let i = 0; i < 70; i++) { clock.t += 1000; r.frame(clock.t, true, 5); r.tick(); }
    r.longTask(9000); // after the event
    expect(first(events)).toMatchObject({ longTaskMs: 2600, longTaskMaxMs: 2400 });
  });

  it('programs created in the minute, and compileMs = render + warmup of the frames that created them', () => {
    const { r, events, clock, programs } = rig();
    r.enteredWorld();                                // 40 programs existed before the world
    for (let i = 0; i < 100; i++) {
      clock.t += 300;
      if (i === 10 || i === 50) programs.created += 3; // a material rebuilt its program twice
      const compile = i === 10 || i === 50;
      r.frame(clock.t, true, 100, phases({ render: compile ? 400 : 60, warmup: compile ? 25 : 1, anim: 5 }));
      if (i % 3 === 0) r.tick();
    }
    clock.t += 40_000; r.tick();
    const ev = first(events);
    expect(ev.programsCreated).toBe(6);
    expect(ev.compileMs).toBe(850);
    expect(ev).toMatchObject({ programs: 61, geometries: 1800, textures: 950, sceneObjects: 23_456, serverObjects: 312 });
  });

  it('with no renderer or object sources the fields read null, not zero', () => {
    const events: WorldEvent[] = [];
    const clock = { t: 0 };
    const r = new WorldReporter({
      endpoint: 'http://x/client-preworld', build: 'b', trace: 'feedc0de12345678', era: () => 'eor', server: () => null,
      now: () => clock.t, send: (_u, b) => { events.push(JSON.parse(b) as WorldEvent); },
    });
    r.enteredWorld();
    for (let i = 0; i < 70; i++) { clock.t += 1000; r.frame(clock.t, true, 5, phases({ render: 3 })); r.tick(); }
    const ev = first(events);
    expect(ev).toMatchObject({
      netHandlerMs: null, streamHandlerMs: null, longestHandlerMs: null, longestHandlerOp: null,
      programs: null, geometries: null, textures: null, programsCreated: null, compileMs: null, sceneObjects: null, serverObjects: null,
    });
    expect(ev.phaseMs).toEqual({ render: 3 });
  });
});

describe('MainThreadCost meters', () => {
  it('a timed call inside another counts only in the outer one; a throwing handler still counts', () => {
    const clock = { t: 0 };
    const a = new HandlerMeter(() => clock.t);
    const b = new HandlerMeter(() => clock.t);
    a.time('outer', () => { clock.t += 5; b.time('inner', () => { clock.t += 20; }); clock.t += 5; });
    expect(a.totalMs).toBe(30);
    expect(b.totalMs).toBe(0);
    expect(() => a.time('boom', () => { clock.t += 7; throw new Error('x'); })).toThrow('x');
    expect(a.totalMs).toBe(37);
    b.time('after', () => { clock.t += 2; }); // the depth came back down
    expect(b.totalMs).toBe(2);
  });

  it('op tokens: a message by opcode, a game event by its type, others by event type; free text is cut down', () => {
    expect(connectionEventOp({ type: 'message', data: { type: 'direct', opcode: 0xF748 } })).toBe('m:f748');
    expect(connectionEventOp({ type: 'gameEvent', data: { type: 'event', opcode: 0xF7B0, eventType: 0x13 } })).toBe('ge:13');
    expect(connectionEventOp({ type: 'objectCreate', data: {} })).toBe('objectCreate');
    expect(opToken('a b/c<script>'.repeat(5))).toMatch(/^[A-Za-z0-9:_]{1,24}$/);
    expect(opToken('***')).toBe('other');
  });

  it('ProgramCreationCounter counts pushes onto three.js\'s program list and re-hooks a new list (context restore)', () => {
    const c = new ProgramCreationCounter();
    const info = { programs: [{}, {}] as unknown[] };
    expect(c.sample(info)).toBe(0);                 // programs from before the hook are not "created"
    info.programs.push({});                          // WebGLPrograms.acquireProgram: a new program
    expect(c.sample(info)).toBe(1);
    expect(info.programs).toHaveLength(3);
    info.programs.pop();                             // releaseProgram: the count is creations, not live
    expect(c.sample(info)).toBe(1);
    info.programs = [];                              // initGLContext after a restore: a new list
    c.sample(info);
    info.programs.push({}, {});
    expect(c.sample(info)).toBe(3);
    expect(c.sample(null)).toBe(3);
  });

  it('streamed-DAT rebuilds on arrival and arrival retries are timed in streamHandlerCost', async () => {
    streamHandlerCost.reset();
    const busy = (ms: number) => { const end = performance.now() + ms; while (performance.now() < end) { /* spin */ } };
    const store = {
      ensure: () => Promise.resolve(),
      scoped: <T>(fn: () => T) => ({ result: fn(), scope: { missed: false, keys: [] as number[] } }),
    };
    const closure = { ensure: () => Promise.resolve() };
    await rebuildOnArrival(store as never, closure as never, { missed: true, keys: [] } as never, () => busy(15));
    expect(streamHandlerCost.calls).toBe(1);
    expect(streamHandlerCost.totalMs).toBeGreaterThanOrEqual(14);
    expect(streamHandlerCost.longestOp).toBe('rebuild');

    let runs = 0;
    const missingOnce = {
      ensure: () => Promise.resolve(),
      scoped: <T>(fn: () => T) => ({ result: fn(), scope: { missed: runs === 1, keys: [] as number[] } }),
    };
    runRetryingOnArrival(missingOnce, () => { runs++; if (runs === 2) busy(25); });
    await new Promise((r) => setTimeout(r, 0));
    expect(runs).toBe(2);
    expect(streamHandlerCost.calls).toBe(2);         // the first run is the caller's; the retry is a landing
    expect(streamHandlerCost.longestOp).toBe('retry');
    streamHandlerCost.reset();
  });
});

describe('PERF.agent-tick-cost — the frame top split so a report names the automation subsystem', () => {
  // Two field reports (2026-10-21) said only "tags": 56 and 86 ms a frame, all of it the agent tick of routine users.
  it('timedAgentTick marks the agent API, the routine inside it, UtilityBelt and Mag-Tools into their own phases', () => {
    const clock = { t: 0 };
    const ph = new FramePhaseTimer(() => clock.t);
    ph.begin(0);
    clock.t = 1; ph.mark(PHASE.nav);
    clock.t = 3; ph.mark(PHASE.tags);
    const agent = { tick(m?: { routineStart(): void; routineEnd(): void }) { clock.t += 2; m?.routineStart(); clock.t += 40; m?.routineEnd(); clock.t += 5; } };
    const ub = { tick() { clock.t += 7; } };
    const mag = { tick() { clock.t += 11; } };
    timedAgentTick({ agent, ub, ubOn: true, mag }, (p) => ph.mark(p));
    expect(ph.frameMs[PHASE.nav]).toBe(1);
    expect(ph.frameMs[PHASE.tags]).toBe(2);
    expect(ph.frameMs[PHASE.agent]).toBe(7);
    expect(ph.frameMs[PHASE.routine]).toBe(40);
    expect(ph.frameMs[PHASE.ub]).toBe(7);
    expect(ph.frameMs[PHASE.mag]).toBe(11);
    // UtilityBelt runs only where /ub does: none of its time, and Mag-Tools' still its own.
    ph.begin(clock.t);
    let ubRan = false;
    timedAgentTick({ agent, ub: { tick() { ubRan = true; } }, ubOn: false, mag: null }, (p) => ph.mark(p));
    expect(ubRan).toBe(false);
    expect(ph.frameMs[PHASE.routine]).toBe(40);
    expect(ph.frameMs[PHASE.ub]).toBe(0);
    expect(ph.frameMs[PHASE.mag]).toBe(0);
  });

  it('the report sends the new keys among its ten largest, and the bridge keeps them (old keys still accepted)', () => {
    const { r, events, clock } = rig();
    r.enteredWorld();
    for (let i = 0; i < 100; i++) {
      clock.t += 145;
      r.frame(clock.t, true, 60, phases({ nav: 0.2, tags: 0.3, agent: 3, routine: 52, ub: 0.4, mag: 0.6, render: 1.5, warmup: 0.8, physics: 0.1, anim: 0.2, hud: 0.25 }));
      if (i % 3 === 0) r.tick();
    }
    clock.t += 50_000; r.tick();
    const ev = first(events);
    expect(Object.keys(ev.phaseMs!).slice(0, 3)).toEqual(['routine', 'agent', 'render']);
    expect(Object.keys(ev.phaseMs!)).toHaveLength(MAX_PHASE_KEYS);
    expect(sanitizeClientWorld(ev)).toEqual(ev);
    // An older page's single "tags" key still passes.
    expect((sanitizeClientWorld({ ...ev, phaseMs: { tags: 56.2, render: 1.5 } }) as FirstMinuteEvent).phaseMs).toEqual({ tags: 56.2, render: 1.5 });
  });
});

describe('TELEM.first-minute-cover-split — the cover-time warm vs work after the world shows', () => {
  // Production 2026-11-29: a ChromeOS ADL-N Chromebook, programsCreated 69, compileMs 2269, longTaskMaxMs 7140,
  // with no way to tell the cover-time warm (meant to compile there) from compiles after the world showed.
  // Every era runs this reporter; nothing here is era-specific.
  const DRAWN_AT_FRAME = 10;

  /** 100 frames 300 ms apart: covered until DRAWN_AT_FRAME, programs created at 3 (cover), 10 (the first drawn frame) and 30. */
  function drive(opts: { drawn?: boolean; startTimes?: boolean; parallel?: boolean | null } = {}) {
    const { r, events, clock, programs } = rig();
    (r as unknown as { longTasksSupported: boolean }).longTasksSupported = true;
    if (opts.parallel !== undefined) r.setSources({ parallelCompile: () => opts.parallel! });
    const drawn = opts.drawn ?? true;
    const st = (t: number) => (opts.startTimes === false ? undefined : t);
    r.enteredWorld();
    const enterAt = clock.t;
    let drawnAt = NaN;
    for (let i = 0; i < 100; i++) {
      clock.t += 300;
      const worldDrawn = drawn && i >= DRAWN_AT_FRAME;
      if (worldDrawn && Number.isNaN(drawnAt)) drawnAt = clock.t;
      let ph = phases({ render: 10, warmup: 1, anim: 2 });
      if (i === 3) { programs.created += 5; ph = phases({ render: 500, warmup: 100 }); }
      if (i === DRAWN_AT_FRAME) { programs.created += 2; ph = phases({ render: 300 }); }
      if (i === 30) { programs.created += 1; ph = phases({ render: 150, warmup: 50 }); }
      r.frame(clock.t, worldDrawn, 20, ph);
      if (i === 5) r.longTask(3000, st(clock.t - 3000));             // the cover-time warm's freeze
      if (i === DRAWN_AT_FRAME) {
        r.longTask(400, st(drawnAt - 1));                            // running when the first drawn frame's vsync came: cover
        r.longTask(800, st(drawnAt));                                // the first drawn frame's own task: after the cover
      }
      if (i === 30) r.longTask(1200, st(clock.t));
      if (i % 3 === 0) r.tick();
    }
    clock.t += 40_000; r.tick();
    return { ev: first(events), enterAt, drawnAt };
  }

  it('splits programs, compile ms and long tasks at the first world-drawn frame; coverMs is enter to that frame', () => {
    const { ev, enterAt, drawnAt } = drive({ parallel: false });
    expect(ev.parallelCompile).toBe(false);
    expect(ev.coverMs).toBe(drawnAt - enterAt);
    expect(ev.coverMs).toBe(ev.worldDrawnMs);
    expect(ev.programsAfterCover).toBe(3);         // frame 10's 2 + frame 30's 1
    expect(ev.compileMsAfterCover).toBe(300 + 200);
    expect(ev.longTaskMaxAfterCover).toBe(1200);
    expect(ev.longTaskMsAfterCover).toBe(800 + 1200);
  });

  it('the existing fields keep their values: the same totals with or without the split', () => {
    const base = { programsCreated: 8, compileMs: 600 + 300 + 200, longTaskMaxMs: 3000, longTaskMs: 3000 + 400 + 800 + 1200 };
    const split = drive({ parallel: true }).ev;
    const older = drive({ startTimes: false }).ev;   // a call with no startTime (the old signature)
    expect(split).toMatchObject(base);
    expect(older).toMatchObject(base);
    const { parallelCompile: _a, coverMs: _b, programsAfterCover: _c, compileMsAfterCover: _d, longTaskMaxAfterCover: _e, longTaskMsAfterCover: _f, eid: _g, ...rest } = split as FirstMinuteEvent & { eid?: unknown };
    const { parallelCompile: _h, coverMs: _i, programsAfterCover: _j, compileMsAfterCover: _k, longTaskMaxAfterCover: _l, longTaskMsAfterCover: _m, eid: _n, ...restOlder } = older as FirstMinuteEvent & { eid?: unknown };
    expect(rest).toEqual(restOlder);
    expect(split.parallelCompile).toBe(true);
    // A long task with no startTime can't be placed: never counted after the cover.
    expect(older).toMatchObject({ longTaskMaxAfterCover: 0, longTaskMsAfterCover: 0, programsAfterCover: 3, compileMsAfterCover: 500 });
    expect(older.parallelCompile).toBeNull();      // no source
  });

  it('nothing counts after the cover while the world is covered; a minute that never drew sends the split null', () => {
    const { ev } = drive({ drawn: false, parallel: true });
    expect(ev).toMatchObject({ programsCreated: 8, compileMs: 1100, longTaskMaxMs: 3000, longTaskMs: 5400, worldDrawnMs: null });
    expect(ev).toMatchObject({
      parallelCompile: true, coverMs: null, programsAfterCover: null, compileMsAfterCover: null, longTaskMaxAfterCover: null, longTaskMsAfterCover: null,
    });
  });

  it('a new world entry resets the split', () => {
    const { r, events, clock, programs } = rig();
    (r as unknown as { longTasksSupported: boolean }).longTasksSupported = true;
    r.enteredWorld();
    for (let i = 0; i < 5; i++) { clock.t += 300; programs.created++; r.frame(clock.t, true, 20, phases({ render: 100 })); r.longTask(500, clock.t); }
    r.enteredWorld();                               // the first session's minute goes out as it leaves
    for (let i = 0; i < 100; i++) { clock.t += 300; r.frame(clock.t, i >= 2, 20, phases({ render: 5 })); if (i % 3 === 0) r.tick(); }
    clock.t += 40_000; r.tick();
    const mins = events.filter((e) => e.outcome === 'first_minute') as FirstMinuteEvent[];
    expect(mins).toHaveLength(2);
    expect(mins[0]).toMatchObject({ programsAfterCover: 5, compileMsAfterCover: 500, longTaskMsAfterCover: 2500 });
    expect(mins[1]).toMatchObject({ coverMs: 900, programsAfterCover: 0, compileMsAfterCover: 0, longTaskMaxAfterCover: 0, longTaskMsAfterCover: 0 });
  });

  it('the bridge keeps the split, bounded, and adds none for an older page', () => {
    const { ev } = drive({ parallel: true });
    expect(sanitizeClientWorld(ev)).toEqual(ev);
    const bad = sanitizeClientWorld({
      ...ev, parallelCompile: 'yes', coverMs: -5, programsAfterCover: 2e6, compileMsAfterCover: 999_999, longTaskMaxAfterCover: 1.5, longTaskMsAfterCover: NaN,
    } as unknown as Record<string, unknown>)!;
    expect(bad).toMatchObject({
      parallelCompile: null, coverMs: null, programsAfterCover: null, compileMsAfterCover: null, longTaskMaxAfterCover: null, longTaskMsAfterCover: null,
    });
    const keys = ['parallelCompile', 'coverMs', 'programsAfterCover', 'compileMsAfterCover', 'longTaskMaxAfterCover', 'longTaskMsAfterCover'];
    const older = { ...ev } as Record<string, unknown>;
    for (const k of keys) delete older[k];
    const out = Object.keys(sanitizeClientWorld(older)!);
    for (const k of keys) expect(out).not.toContain(k);
  });
});

describe('the bridge keeps the new fields, bounded', () => {
  function realEvent(): FirstMinuteEvent {
    const { r, events, clock, net, stream, programs } = rig();
    (r as unknown as { longTasksSupported: boolean }).longTasksSupported = true;
    r.enteredWorld();
    net.time('objectCreate', () => { clock.t += 450; });
    stream.time('bundle', () => { clock.t += 30; });
    r.longTask(3100);
    for (let i = 0; i < 100; i++) {
      clock.t += 294;
      if (i === 4) programs.created += 2;
      r.frame(clock.t, true, 117, phases({ tags: 0.4, physics: 4, sweep: 0.2, anim: 15, sync: 0.3, camera: 1, fx: 6, stream: 8, hud: 3, lod: 2, warmup: 1, render: 76 }));
      if (i % 3 === 0) r.tick();
    }
    clock.t += 40_000; r.tick();
    return first(events);
  }

  it('the renderer and the bridge agree on the phase names', () => {
    expect([...BRIDGE_PHASES]).toEqual([...FRAME_PHASES]);
  });

  it('a real event passes the sanitizer whole and fits the body limit at its largest', () => {
    const ev = realEvent();
    expect(ev.phaseMs).toBeTruthy();
    expect(ev.programsCreated).toBe(2);
    expect(sanitizeClientWorld(ev)).toEqual(ev);
    const largest = {
      ...ev, gpuName: 'x'.repeat(96), longestHandlerOp: 'x'.repeat(24), net: undefined,
      phaseMs: Object.fromEntries(FRAME_PHASES.slice(0, 10).map((p) => [p, 4999.9])),
    };
    expect(JSON.stringify(largest).length).toBeLessThan(CLIENT_PREWORLD_MAX_BODY);
  });

  it('out-of-range values are nulled; phaseMs drops unknown keys and bad values and holds at most ten', () => {
    const ev = realEvent() as unknown as Record<string, unknown>;
    const bad = sanitizeClientWorld({
      ...ev, netHandlerMs: -1, streamHandlerMs: 1e9, longestHandlerMs: 1.5, longestHandlerOp: 'drop table;', longTaskMaxMs: '5',
      programs: 1e7, programsCreated: -3, geometries: NaN, textures: 1e12, sceneObjects: 2.5, compileMs: 999_999, serverObjects: 'many',
    })!;
    expect(bad).toMatchObject({
      netHandlerMs: null, streamHandlerMs: null, longestHandlerMs: null, longestHandlerOp: null, longTaskMaxMs: null,
      programs: null, programsCreated: null, geometries: null, textures: null, sceneObjects: null, compileMs: null, serverObjects: null,
    });
    const ph = sanitizeClientWorld({ ...ev, phaseMs: { render: 80.04, evil: 3, anim: -1, hud: 9999, fx: 'x', stream: 2 } }) as FirstMinuteEvent;
    expect(ph.phaseMs).toEqual({ render: 80, stream: 2 });
    const all = Object.fromEntries(FRAME_PHASES.map((p) => [p, 1]));
    expect(Object.keys((sanitizeClientWorld({ ...ev, phaseMs: all }) as FirstMinuteEvent).phaseMs!)).toHaveLength(10);
    expect((sanitizeClientWorld({ ...ev, phaseMs: [1, 2] }) as FirstMinuteEvent).phaseMs).toBeNull();
    expect((sanitizeClientWorld({ ...ev, phaseMs: null }) as FirstMinuteEvent).phaseMs).toBeNull();
  });

  it('an older page that sends none of them gets none added', () => {
    const ev = realEvent() as unknown as Record<string, unknown>;
    const keys = ['phaseMs', 'netHandlerMs', 'streamHandlerMs', 'longestHandlerMs', 'longestHandlerOp', 'longTaskMaxMs',
      'programs', 'programsCreated', 'geometries', 'textures', 'sceneObjects', 'compileMs', 'serverObjects', 'fontSheetBad', 'canvas2dLost'];
    const older = { ...ev };
    for (const k of keys) delete older[k];
    const out = Object.keys(sanitizeClientWorld(older)!);
    for (const k of keys) expect(out).not.toContain(k);
  });
});

describe('PERF.routine-phase-split — the routine phase by part of the routine engine\'s tick', () => {
  // Production: 46.8 ms a frame of phaseMs.routine and no way to tell which part of the tick.
  /** A clock that moves on every read, so every timed part of a real tick gets time. */
  const ticking = () => { const c = { t: 0 }; return { c, read: () => (c.t += 0.25) } };
  const sum = (a: ArrayLike<number>) => Array.from(a).reduce((x, y) => x + y, 0);

  function drivenTick() {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const host = new FakeHost();
    const api = new AgentApi(host);
    const clk = ticking();
    api.routine.tickClock = clk.read;
    const ph = new FramePhaseTimer(clk.read);
    // A nav + loot macro walking a route, as in the production report.
    api.routine.start({
      name: 'Loop', modules: { ...ALL_MODULES_OFF, looting: true, navigation: true }, initialState: 'Default', loot: [], buffSets: [],
      states: [{ name: 'Default', rules: [] }], macro: true, settings: { EnableCombat: false, EnableNav: true, EnableLooting: true },
      navRoute: 'loop', routes: [{ name: 'loop', mode: 'circular', points: ['0.0N, 0.0E', '0.1N, 0.1E'] }],
    }, 'player');
    return { host, api, ph };
  }
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('a driven tick of the real engine: named parts, summing to at most the routine phase; the routine total unchanged', () => {
    const { host, api, ph } = drivenTick();
    const seen = new Float64Array(ROUTINE_PHASES.length);
    for (let i = 0; i < 6; i++) {
      host.t += 600;
      ph.begin();
      ph.mark(PHASE.tags);
      timedAgentTick({ agent: api, ubOn: false }, (p) => ph.mark(p), undefined, (ms) => ph.addRoutine(ms));
      expect(sum(ph.routineMs)).toBeGreaterThan(0);
      expect(sum(ph.routineMs)).toBeLessThanOrEqual(ph.frameMs[PHASE.routine] + 1e-9);
      // The engine's own record of its tick is what the frame took.
      expect(sum(api.routine.tickMs)).toBeCloseTo(sum(ph.routineMs), 9);
      ph.routineMs.forEach((v, k) => { seen[k] += v; });
    }
    // The macro step's parts are named: its look around, the loot check, navigation, the step's own remainder.
    expect(seen[ROUTINE_PHASE.scan]).toBeGreaterThan(0);
    expect(seen[ROUTINE_PHASE.loot]).toBeGreaterThan(0);
    expect(seen[ROUTINE_PHASE.nav]).toBeGreaterThan(0);
    expect(seen[ROUTINE_PHASE.other]).toBeGreaterThan(0);
    api.routine.stop();
  });

  it('the first_minute event carries routinePhaseMs beside phaseMs (whose routine total is as before); the bridge keeps it', () => {
    const { r, events, clock } = rig();
    r.enteredWorld();
    const parts = new Float64Array(ROUTINE_PHASES.length);
    parts[ROUTINE_PHASE.scan] = 20; parts[ROUTINE_PHASE.nav] = 18.4; parts[ROUTINE_PHASE.loot] = 3; parts[ROUTINE_PHASE.plan] = 1.2; parts[ROUTINE_PHASE.other] = 4.2;
    for (let i = 0; i < 100; i++) {
      clock.t += 145;
      r.frame(clock.t, true, 60, phases({ agent: 3, routine: 46.8, render: 1.5 }), i % 2 ? parts : new Float64Array(ROUTINE_PHASES.length));
      if (i % 3 === 0) r.tick();
    }
    clock.t += 50_000; r.tick();
    const ev = first(events);
    expect(ev.phaseMs).toMatchObject({ routine: 46.8, agent: 3, render: 1.5 });
    expect(ev.routinePhaseMs).toEqual({ scan: 10, plan: 0.6, loot: 1.5, nav: 9.2, other: 2.1 });
    expect(Object.values(ev.routinePhaseMs!).reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(ev.phaseMs!.routine!);
    expect(sanitizeClientWorld(ev)).toEqual(ev);
    // Bounded like phaseMs: known parts only, 0..MAX, 0.1 ms; an older page's event gets none added.
    const bad = sanitizeClientWorld({ ...ev, routinePhaseMs: { scan: 3.04, render: 9, evil: 1, nav: -1, loot: 1e9 } }) as FirstMinuteEvent;
    expect(bad.routinePhaseMs).toEqual({ scan: 3 });
    const { routinePhaseMs: _, ...older } = ev;
    expect(Object.keys(sanitizeClientWorld(older)!)).not.toContain('routinePhaseMs');
  });

  it('no routine time in the minute (no automation, or an older frame call): the event\'s shape is unchanged', () => {
    for (const routineParts of [undefined, new Float64Array(ROUTINE_PHASES.length)]) {
      const { r, events, clock } = rig();
      r.enteredWorld();
      for (let i = 0; i < 100; i++) { clock.t += 145; r.frame(clock.t, true, 60, phases({ render: 3 }), routineParts); if (i % 3 === 0) r.tick(); }
      clock.t += 50_000; r.tick();
      const ev = first(events);
      expect(ev.phaseMs).toEqual({ render: 3 });
      expect(ev).not.toHaveProperty('routinePhaseMs');
    }
  });

  it('the renderer and the bridge agree on the part names', () => {
    expect([...BRIDGE_ROUTINE_PHASES]).toEqual([...ROUTINE_PHASES]);
  });

  it('the largest event with every part at its bound still fits the body limit', () => {
    const { r, events, clock } = rig();
    r.enteredWorld();
    for (let i = 0; i < 100; i++) { clock.t += 145; r.frame(clock.t, true, 60, phases({ render: 3 })); if (i % 3 === 0) r.tick(); }
    clock.t += 50_000; r.tick();
    const largest = {
      ...first(events), gpuName: 'x'.repeat(96), longestHandlerOp: 'x'.repeat(24), net: undefined,
      phaseMs: Object.fromEntries(FRAME_PHASES.slice(0, 10).map((p) => [p, 4999.9])),
      routinePhaseMs: Object.fromEntries(ROUTINE_PHASES.map((p) => [p, 4999.9])),
    };
    expect(JSON.stringify(largest).length).toBeLessThan(CLIENT_PREWORLD_MAX_BODY);
  });
});
