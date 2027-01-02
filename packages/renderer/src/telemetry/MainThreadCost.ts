/**
 * PERF.slow-first-minute-diagnostics (2026-10-20) — which part of our code a
 * slow first minute spent its main thread in. Production (build ac62d477): a
 * Windows RX 7900 XTX machine ran Yaraq at 294 ms frames with frameStep's own
 * JS at 117 ms and 34.6 s of long tasks in the minute, so ~22 s ran OUTSIDE
 * frameStep; the same player is 16 ms a frame in other sessions. The
 * first_minute event (WorldReporter) now carries:
 *
 *  - FramePhaseTimer: frameStep split into named phases (a performance.now()
 *    at each phase boundary, about a dozen a frame; preallocated storage).
 *  - HandlerMeter: the synchronous cost of the server-message dispatch
 *    (main.ts onSessionEvent: CreateObject / UpdateObject handling and the
 *    model builds it runs) and of streamed-DAT landings (packs parsed, rebuild
 *    on arrival), the two main-thread paths that run outside frameStep.
 *    Promise continuations a handler schedules run after it returns and are
 *    not in its time (they show in the long tasks).
 *  - ProgramCreationCounter: WebGL programs three.js created, to catch
 *    programs thrown away and rebuilt (each one is a shader compile + link).
 */

/** frameStep's phases, in the order they run (main.ts). A phase may be marked more than once a frame. */
export const FRAME_PHASES = [
  // The frame's top was one 'tags' phase until 2026-10-21 (PERF.agent-tick-cost: 56 and 86 ms of "tags" on two routine
  // users' machines). Split so a report names the subsystem; the page sends only its ten largest phases.
  'nav',      // the frame clock and VirindiTank's nav lines
  'tags',     // UtilityBelt's nametags and the go-arrow
  'agent',    // the agent API's tick (its task, watchers and object diff), less the routine
  'routine',  // the routine engine's tick (VirindiTank's macro and meta) inside the agent tick
  'ub',       // UtilityBelt's tick
  'mag',      // Mag-Tools' tick
  'physics',  // building-collision refresh, input, movement, MoveTo, range checks, ground, jump / fall
  'sweep',    // ResourceSweep: unused pooled meshes / materials / textures released
  'anim',     // object maintenance, creature animation, building shells
  'sync',     // movement sync to the server
  'camera',   // the camera rig and its collision sweeps
  'fx',       // sky, particles, physics scripts, ambient sound, the game-logic tick
  'stream',   // terrain / landblock-object / dungeon-cell streaming, current-cell tracking
  'hud',      // HUD, panels, radar, selection
  'lod',      // degrade levels, pool LOD, the DAT light budget
  'warmup',   // RendererWarmup: texture uploads, compileAsync
  'render',   // the indoor view + renderer.render
] as const;
export type FramePhase = typeof FRAME_PHASES[number];
export const PHASE: { readonly [K in FramePhase]: number } = Object.fromEntries(FRAME_PHASES.map((p, i) => [p, i])) as { [K in FramePhase]: number };

/**
 * PERF.routine-phase-split (2026-11-25) — the 'routine' phase split by the part of the routine engine's tick
 * (RoutineEngine.tick) that spent it. Production showed 46.8 ms a frame of 'routine' with no way to tell which part.
 * The first_minute event carries them as routinePhaseMs beside phaseMs (whose 'routine' total stays as it was).
 * Each part is the synchronous time of that part of the step; the actions it starts run later, outside the tick.
 */
export const ROUTINE_PHASES = [
  'scan',     // the macro's look at what is around (AgentApi.look: monsters, corpses, ranges)
  'meta',     // the meta's rule check (dryRun: every rule's conditions in the current state)
  'plan',     // VirindiTank's planners: combat, buffs, recharge, helpers, peace mode (VtMacro.decide and the rest)
  'loot',     // the corpse book, kills to loot, salvage, autostack / autocram
  'nav',      // navigation: following a leader, the nav idle watch, why nav waits, the next leg of the route
  'upkeep',   // the stand-by profile (Run Macro off) and a paused run's upkeep (M. Charges When Off)
  'other',    // the rest of the step (its gates, death, the watchdog, starting the chosen action)
] as const;
export type RoutinePhase = typeof ROUTINE_PHASES[number];
export const ROUTINE_PHASE: { readonly [K in RoutinePhase]: number } = Object.fromEntries(ROUTINE_PHASES.map((p, i) => [p, i])) as { [K in RoutinePhase]: number };

/**
 * TELEM.window-automation-parts (2027-01-01) — the 'agent' phase split the same way (AgentApi.tickMs). Production: a
 * player's routine in a camp of 190 creatures, 74-118 s of every 900 s in 'agent' beside 78-263 s in 'routine', and a
 * local crowd of the same size a tenth of that: the page's own report has to say which part it is.
 */
export const AGENT_PHASES = [
  'task',     // the running task's step (a walk, an attack, a use) and the portal sentinel after it
  'self',     // your own state: the trace, vitals, hazards, supplies
  'watch',    // creatures sampled, doors, buffs, fellows, followers
  'objects',  // the object list diffed: arrivals, departures, places, corpses; dialogs, the screen
] as const;
export type AgentPhase = typeof AGENT_PHASES[number];
export const AGENT_PHASE: { readonly [K in AgentPhase]: number } = Object.fromEntries(AGENT_PHASES.map((p, i) => [p, i])) as { [K in AgentPhase]: number };

/** A phase this long makes its frame a slow one (FramePhaseTimer.slowFrame), remembered this long. */
export const SLOW_PHASE_MS = 100;
export const SLOW_PHASE_WINDOW_MS = 2000;

/** One frame's phase times: begin() at the frame's start, mark(phase) at the end of each phase. */
export class FramePhaseTimer {
  /** This frame's ms per phase (FRAME_PHASES order); valid until the next begin(). */
  readonly frameMs = new Float64Array(FRAME_PHASES.length);
  /** This frame's routine time by part (ROUTINE_PHASES order; inside frameMs[PHASE.routine]); valid until the next begin(). */
  readonly routineMs = new Float64Array(ROUTINE_PHASES.length);
  /** This frame's agent tick by part (AGENT_PHASES order; inside frameMs[PHASE.agent]); valid until the next begin(). */
  readonly agentMs = new Float64Array(AGENT_PHASES.length);
  /** Frames begun so far: a reader sampling frameMs once per animation frame (tools/measure-perf.ts) tells a new frame from one it already counted. */
  frames = 0;
  private last = 0;
  constructor(private readonly clock: () => number = () => performance.now()) {}

  begin(at: number = this.clock()): void {
    this.frames++;
    this.frameMs.fill(0);
    this.routineMs.fill(0);
    this.agentMs.fill(0);
    this.last = at;
  }

  /** A routine tick's ms by part (RoutineEngine.tickMs), added to this frame's. */
  addRoutine(ms: ArrayLike<number>): void {
    const n = Math.min(ms.length, this.routineMs.length);
    for (let i = 0; i < n; i++) { const v = ms[i]; if (v > 0 && Number.isFinite(v)) this.routineMs[i] += v; }
  }

  /** An agent tick's ms by part (AgentApi.tickMs), added to this frame's. */
  addAgent(ms: ArrayLike<number>): void {
    const n = Math.min(ms.length, this.agentMs.length);
    for (let i = 0; i < n; i++) { const v = ms[i]; if (v > 0 && Number.isFinite(v)) this.agentMs[i] += v; }
  }

  /** The time since the previous mark (or begin) belongs to `phase`. */
  mark(phase: number): void {
    const t = this.clock();
    this.frameMs[phase] += t - this.last;
    this.last = t;
  }

  /** This frame's work is done: a slow one is remembered by its largest phase (slowFrame). */
  end(at: number = this.clock()): void {
    let top = 0;
    for (let i = 1; i < this.frameMs.length; i++) if (this.frameMs[i] > this.frameMs[top]) top = i;
    const ms = this.frameMs[top];
    if (ms < SLOW_PHASE_MS) return;
    if (this.slow && at - this.slow.at < SLOW_PHASE_WINDOW_MS && this.slow.ms > ms) return;
    this.slow = { at, phase: FRAME_PHASES[top], ms };
  }
  private slow: { at: number; phase: FramePhase; ms: number } | null = null;

  /**
   * OBS.gdl-chaser-left-behind-indoors — the largest phase of the slowest frame of the last SLOW_PHASE_WINDOW_MS, for a
   * report made after the page stopped. Nulls beside a long maxFrameMs: the stop was outside the frame (a message
   * handler, an agent command, the browser).
   */
  slowFrame(now: number): { slowPart: FramePhase | null; slowPartMs: number | null } {
    const s = this.slow;
    return s && now - s.at < SLOW_PHASE_WINDOW_MS ? { slowPart: s.phase, slowPartMs: Math.round(s.ms) } : { slowPart: null, slowPartMs: null };
  }
}

/**
 * Told just before and after the routine engine's tick inside the agent API's tick (AgentApi.tick). `routineEnd`
 * gets that tick's ms by part (ROUTINE_PHASES order: RoutineEngine.tickMs); `agentEnd`, at the tick's end, the rest of
 * it by part (AGENT_PHASES order: AgentApi.tickMs).
 */
export interface AgentTickMarks { routineStart(): void; routineEnd(ms?: ArrayLike<number>): void; agentEnd?(ms: ArrayLike<number>): void }

/** Which part of the automation tick threw (timedAgentTick's `fault`). */
export type AgentTickPart = 'agent' | 'ub' | 'mag';

/**
 * The frame's automation tick (main.ts agentFrameTick), each part marked into its own phase: the agent API's tick
 * ('agent', with the routine engine's share inside it as 'routine'), UtilityBelt's ('ub', only where /ub runs) and
 * Mag-Tools' ('mag'). Time before the call is marked by the caller. `routineParts`: the routine tick's ms by part
 * (ROUTINE_PHASES), as the routine engine measured it (FramePhaseTimer.addRoutine); `agentParts`: the rest of the agent
 * tick's (AGENT_PHASES, FramePhaseTimer.addAgent).
 *
 * A part that throws is handed to `fault` and the next part still runs; nothing leaves this call. Before
 * BUG.routine-partial-profile-crash (2026-11-09) a throw here left frameStep, so every tick that threw skipped the
 * rest of its frame: the world's step and draw.
 */
export function timedAgentTick(
  parts: {
    agent: { tick(marks?: AgentTickMarks): void };
    ub?: { tick(): void } | null;
    ubOn: boolean;
    mag?: { tick(): void } | null;
  },
  mark: (phase: number) => void,
  fault: (part: AgentTickPart, e: unknown) => void = () => {},
  routineParts?: (ms: ArrayLike<number>) => void,
  agentParts?: (ms: ArrayLike<number>) => void,
): void {
  const guard = (part: AgentTickPart, f: () => void): void => {
    try { f(); } catch (e) { try { fault(part, e); } catch { /* the reporter's fault stays its own */ } }
  };
  guard('agent', () => parts.agent.tick({
    routineStart: () => mark(PHASE.agent),
    routineEnd: (ms) => { mark(PHASE.routine); if (ms && routineParts) routineParts(ms); },
    ...(agentParts ? { agentEnd: agentParts } : {}),
  }));
  mark(PHASE.agent);
  if (parts.ubOn) guard('ub', () => parts.ub?.tick());
  mark(PHASE.ub);
  guard('mag', () => parts.mag?.tick());
  mark(PHASE.mag);
}

/** An op token as sent: letters, digits, ':' and '_', at most 24 characters. */
export function opToken(op: string): string {
  const t = op.replace(/[^A-Za-z0-9:_]/g, '').slice(0, 24);
  return t || 'other';
}

/** Nesting depth over every meter: a timed call inside another is counted only in the outer one. */
let depth = 0;

/** The synchronous main-thread time of one kind of handler. */
export class HandlerMeter {
  totalMs = 0;
  calls = 0;
  longestMs = 0;
  longestOp: string | null = null;
  /** Since page load, never reset (PageLoad.ts reads differences). */
  pageMs = 0;
  pageCalls = 0;
  /** The longest call since the last takePeak. */
  private peak: { ms: number; op: string } | null = null;
  constructor(private readonly clock: () => number = () => performance.now()) {}

  reset(): void {
    this.totalMs = 0;
    this.calls = 0;
    this.longestMs = 0;
    this.longestOp = null;
  }

  add(ms: number, op: string | (() => string)): void {
    if (!(ms >= 0) || !Number.isFinite(ms)) return;
    this.totalMs += ms;
    this.calls++;
    this.pageMs += ms;
    this.pageCalls++;
    const longest = ms > this.longestMs;
    if (!longest && ms <= (this.peak?.ms ?? 0)) return;
    const token = opToken(typeof op === 'function' ? op() : op);
    if (longest) { this.longestMs = ms; this.longestOp = token; }
    if (ms > (this.peak?.ms ?? 0)) this.peak = { ms, op: token };
  }

  /** The longest call since this was last asked. */
  takePeak(): { ms: number; op: string } | null {
    const p = this.peak;
    this.peak = null;
    return p;
  }

  /** Run `fn`, adding its time under `op` (a function is called only for a new longest or peak). */
  time<T>(op: string | (() => string), fn: () => T): T {
    if (depth > 0) return fn();
    depth++;
    const t0 = this.clock();
    try {
      return fn();
    } finally {
      depth--;
      this.add(this.clock() - t0, op);
    }
  }
}

/** main.ts onSessionEvent: every server message / connection event the page handles. */
export const netHandlerCost = new HandlerMeter();
/** Streamed-DAT landings (DatStore) and rebuilds on arrival (StreamingDats / RetryOnArrival). */
export const streamHandlerCost = new HandlerMeter();

/** The op token of a connection event: its type, with a message's opcode or a game event's type in hex. */
export function connectionEventOp(e: { type: string; data?: unknown }): string {
  const d = e.data as { type?: string; opcode?: number; eventType?: number } | null | undefined;
  if (e.type === 'gameEvent' && d && typeof d.eventType === 'number') return `ge:${(d.eventType >>> 0).toString(16)}`;
  if (e.type === 'message' && d && typeof d.opcode === 'number') return `m:${(d.opcode >>> 0).toString(16)}`;
  return e.type;
}

/**
 * WebGL programs three.js created: its WebGLPrograms list (renderer.info.programs, the
 * array acquireProgram pushes a NEW program onto; a cached one is only re-counted) gets a
 * counting push. sample() re-hooks after a context restore replaced the list.
 */
export class ProgramCreationCounter {
  created = 0;
  private hooked: unknown[] | null = null;

  /** `onCreate`: each new program (CompileTrace.noteProgram). */
  constructor(private readonly onCreate?: (program: unknown, existing: readonly unknown[]) => void) {}

  sample(info: { programs?: unknown[] | null } | null | undefined): number {
    const list = info?.programs;
    if (Array.isArray(list) && list !== this.hooked) {
      this.hooked = list;
      const push = list.push;
      list.push = (...items: unknown[]): number => {
        this.created += items.length;
        if (this.onCreate) for (const p of items) { try { this.onCreate(p, list); } catch { /* diagnostics never break a draw */ } }
        return push.apply(list, items);
      };
    }
    return this.created;
  }
}

/**
 * TELEM.first-minute-after-cover-programs (2026-11-30) — WHICH programs the
 * cover-time warm (scene/RendererWarmup.ts) misses. Production after
 * TELEM.first-minute-cover-split: 58 programs created after the cover on an
 * AC1999 desktop, 31 on a ChromeOS ADL-N laptop (746 ms compile). A program's
 * kind is read from its own cache key (WebGLPrograms.getProgramCacheKey), so it
 * is what three.js actually split on, compact and never the raw key:
 *
 *   `<type>[/<custom>]:<flags>[.p<n>][.d<n>][+w|+n]`, at most 48 chars, e.g. `Lambert/object:mfo.p3+w`
 *
 *  - type: the material class less `Mesh` / `Material` (Lambert, Basic, Sprite,
 *    LineBasic); a named ShaderMaterial / RawShaderMaterial as `Shader-<name>` / `Raw-<name>`.
 *  - custom: our customProgramCacheKey's parts (RetailLighting's kind, the point
 *    rule, ParticleAlphaNoCut, portal-punch-erase…): the part after a `:`, else
 *    less an `ac` prefix; `SamplerBias` (on nearly every material) dropped.
 *  - flags, from the key's mapUv and its two boolean masks: m map, a alphaTest,
 *    v vertexColors, i instancing, s skinning, M morph targets, e envMap,
 *    f fog (scene fog + material.fog), 2 double-sided, b back-side, o opaque
 *    (no `o`: transparent or non-normal blending), x defines.
 *  - .p<n> / .d<n>: point / directional lights in the key (a light-count change recompiles every lit material).
 *  - +w: the material drawn had been compiled by a warm (its key changed since);
 *    +n: no warm ever compiled it. Neither: not created by a draw (compileAsync).
 */
export const PROGRAM_KIND_LABEL_MAX = 48;
/**
 * Offsets from the precision token in three r186's WebGLPrograms.getProgramCacheKey:
 * getProgramCacheKeyParameters pushes 50 values from `precision` on, then the
 * two getProgramCacheKeyBooleans masks, renderer.outputColorSpace, and the
 * material's customProgramCacheKey. tests/verify-first-minute-main-thread-cost.ts
 * pins them against the installed three.js.
 */
export const PROGRAM_KEY_OFFSET = { mapUv: 4, numDirLights: 33, numPointLights: 34, mask1: 50, mask2: 51, custom: 53 } as const;
const PRECISIONS = new Set(['highp', 'mediump', 'lowp']);
const cleanToken = (s: string, n: number): string => s.replace(/[^A-Za-z0-9_-]/g, '').slice(0, n);

/** The kind of a three.js WebGLProgram (`type`, `name`, `cacheKey`), as described above. */
export function programKindLabel(program: unknown, warmed: boolean | null = null): string {
  const p = program as { type?: unknown; name?: unknown; cacheKey?: unknown } | null;
  const rawType = typeof p?.type === 'string' ? p.type : '';
  const shader = rawType === 'ShaderMaterial' || rawType === 'RawShaderMaterial';
  const name = typeof p?.name === 'string' ? cleanToken(p.name, 14) : '';
  let head: string;
  if (shader && name) head = `${rawType === 'ShaderMaterial' ? 'Shader' : 'Raw'}-${name}`;
  else if (rawType) head = cleanToken(rawType.replace(/Material$/, '').replace(/^Mesh(?=.)/, ''), 20) || 'custom';
  else head = name || 'custom';
  const tokens = typeof p?.cacheKey === 'string' ? p.cacheKey.split(',') : [];
  let at = -1;
  for (let i = 1; i < tokens.length && i < 64; i++) if (PRECISIONS.has(tokens[i])) { at = i; break; }
  let flags = '';
  const O = PROGRAM_KEY_OFFSET;
  if (at > 0 && tokens.length > at + O.mask2) {
    const m1 = Number(tokens[at + O.mask1]);
    const m2 = Number(tokens[at + O.mask2]);
    const bit = (m: number, b: number) => Number.isInteger(m) && ((m >>> b) & 1) === 1;
    const mapUv = tokens[at + O.mapUv];
    if (mapUv && mapUv !== 'false') flags += 'm';
    if (bit(m1, 9)) flags += 'a';
    if (bit(m1, 10)) flags += 'v';
    if (bit(m1, 0)) flags += 'i';
    if (bit(m2, 5)) flags += 's';
    if (bit(m2, 6)) flags += 'M';
    if (bit(m1, 4)) flags += 'e';
    if (bit(m2, 0) && bit(m2, 1)) flags += 'f';
    if (bit(m2, 11)) flags += '2';
    if (bit(m2, 12)) flags += 'b';
    if (bit(m2, 17)) flags += 'o';
    // Defines sit between the shader id(s) and precision: a ShaderMaterial's key starts with two ids, a built-in's with one.
    if (at > (shader ? 2 : 1)) flags += 'x';
    const lights = (k: number, c: string): string => {
      const n = Number(tokens[at + k]);
      return Number.isInteger(n) && n > 0 ? `.${c}${Math.min(n, 99)}` : '';
    };
    flags += lights(O.numPointLights, 'p') + lights(O.numDirLights, 'd');
    // The default customProgramCacheKey is onBeforeCompile's source text: no parts.
    const custom = tokens.slice(at + O.custom).join(',');
    if (custom && !/[({=]/.test(custom)) {
      const parts = custom.split('|')
        .map((s) => (s.includes(':') ? s.slice(s.lastIndexOf(':') + 1) : s.replace(/^ac(?=[A-Z])/, '')))
        .map((s) => cleanToken(s, 12)).filter((s) => s && s !== 'SamplerBias');
      if (parts.length) head += `/${parts.join('+').slice(0, 20)}`;
    }
  }
  const tail = `:${flags}${warmed === true ? '+w' : warmed === false ? '+n' : ''}`;
  return `${head.slice(0, PROGRAM_KIND_LABEL_MAX - tail.length)}${tail}`;
}

/** One program ProgramKindLog.drain hands out: its kind, and whether its object was in the world at the cover lift. */
export interface ProgramKindNote {
  label: string;
  /** 'existing': drawn for an object in the world scene at the first world-drawn frame; 'new': one added since; null: not created by a draw, or no lift recorded. */
  content: 'new' | 'existing' | null;
  /** How many programs the note stands for (a full log's overflow); 1 when absent. */
  count?: number;
}

/**
 * TELEM.first-minute-after-cover-programs — the programs created since the
 * last drain (CompileTrace.noteProgram feeds it), for WorldReporter.frame.
 * The first world-drawn frame's drain records which Object3Ds the world scene
 * holds then (one traverse per world entry), so a later program's object reads
 * as there at the lift (`existing`: the warm could have compiled it) or added
 * since (`new`: content that streamed in after the cover). Bounded: past `cap`
 * notes between drains, the rest are one `?` note with their count.
 */
export class ProgramKindLog {
  private notes: Array<{ label: string; object: object | null }> = [];
  private dropped = 0;
  private atCover: WeakSet<object> | null = null;

  constructor(
    /** Visits every object the world scene holds (main.ts: scene.traverse). */
    private readonly world: (visit: (o: object) => void) => void,
    private readonly cap = 256,
  ) {}

  note(label: string, object: object | null): void {
    if (this.notes.length < this.cap) this.notes.push({ label, object });
    else this.dropped++;
  }

  /** The notes since the last call. `coverLift`: this is the first world-drawn frame: record what the world holds first. */
  drain(coverLift: boolean): ProgramKindNote[] {
    if (coverLift) {
      const set = new WeakSet<object>();
      try { this.world((o) => { set.add(o); }); this.atCover = set; } catch { this.atCover = null; }
    }
    const at = this.atCover;
    const out: ProgramKindNote[] = this.notes.map(({ label, object }) => ({
      label, content: object && at ? (at.has(object) ? 'existing' : 'new') : null,
    }));
    if (this.dropped > 0) out.push({ label: '?', content: null, count: this.dropped });
    this.notes = [];
    this.dropped = 0;
    return out;
  }
}

/** A frame CompileTrace kept: a long one, or one in which programs were created. */
export interface CompileTraceFrame {
  /** performance.now() at the frame's end. */
  at: number;
  workMs: number;
  warmupMs: number;
  renderMs: number;
  /** "<shaderName>:<cacheKey hash>" per program created since the previous frame ended; "~" marks one created outside frameStep. */
  programs: string[];
  /**
   * For each program created inside a draw (CompileTrace.wrapRenderer): what
   * was being drawn, and how its key differs from the nearest live program of
   * the same material class (comma-field index: that program's value → this one's).
   */
  details?: CompileTraceDetail[];
  /** The portal-space cover was up / the world draw was skipped under it / the teleport animation state / the warm's phase. */
  covered: boolean;
  worldHidden: boolean;
  tunnelState: number;
  warm: string;
}

export interface CompileTraceDetail {
  program: string;
  /** The object drawn: name (or type), then its parents up to the scene, nearest first. */
  object: string;
  parents: string[];
  objectFlags: string;
  /** The material: class, name, and the inputs three.js keys programs on. */
  material: string;
  materialFlags: Record<string, unknown>;
  /** Whether a RendererWarmup cover job compiled this material at some point (false: it arrived after, or never hung in the scene). */
  warmed: boolean | null;
  /** The key fields that differ from the nearest live program of the same class: [index, theirs, ours]. */
  keyDiff: Array<[number, string, string]> | null;
}

/** FNV-1a of a string, 8 hex digits (a program's cache key, short). */
function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/**
 * PERF.firefox-cover-compile-stall — which frame linked which programs. A
 * driver without KHR_parallel_shader_compile links a program in the first
 * draw that reads its uniforms, so a burst shows as a long frame here with
 * the programs created in it, and with what covered the screen. Kept on the
 * page (window.__ac.compileTrace) for live probes; nothing is sent.
 */
interface THREE_Like { name?: string; type?: string; parent?: THREE_Like | null }

export class CompileTrace {
  readonly frames: CompileTraceFrame[] = [];
  private pending: string[] = [];
  private pendingDetails: CompileTraceDetail[] = [];
  private inFrame = false;
  /** The draw three.js is in (wrapRenderer), so a program it creates names its object. */
  private draw: { object: unknown; material: unknown } | null = null;
  /** Answers CompileTraceDetail.warmed (RendererWarmup.compiledMaterial). */
  warmedMaterial: ((m: unknown) => boolean) | null = null;
  /** TELEM.first-minute-after-cover-programs — each program's kind, for the first_minute report (main.ts). */
  kinds: ProgramKindLog | null = null;

  constructor(private readonly longFrameMs = 250, private readonly keep = 80) {}

  /**
   * Wrap the renderer's per-draw entry (WebGLRenderer.renderBufferDirect,
   * which renderObject calls through `_this`, just before setProgram) so a
   * program created by a draw is attributed to that object and material.
   */
  wrapRenderer(renderer: { renderBufferDirect: (...args: never[]) => unknown }): void {
    const r = renderer as unknown as { renderBufferDirect: (...args: unknown[]) => unknown };
    const inner = r.renderBufferDirect;
    if ((inner as { compileTraced?: boolean }).compileTraced) return;
    // PERF.mirror-wrapper-lean — per draw: one reused record, not a new object each call.
    const rec: { object: unknown; material: unknown } = { object: null, material: null };
    const wrapped = (...args: unknown[]): unknown => {
      rec.material = args[3]; rec.object = args[4];
      this.draw = rec;
      try { return inner.apply(renderer, args); } finally { this.draw = null; }
    };
    (wrapped as { compileTraced?: boolean }).compileTraced = true;
    r.renderBufferDirect = wrapped;
  }

  noteProgram(program: unknown, existing: readonly unknown[] = []): void {
    const p = program as { type?: unknown; name?: unknown; cacheKey?: unknown } | null;
    // three.js's shaderType (the material class, e.g. MeshBasicMaterial), else its
    // shaderName (the material's name, usually ''): 2026-10-22's "custom" programs were unnamed materials.
    const name = typeof p?.type === 'string' && p.type ? p.type
      : typeof p?.name === 'string' && p.name ? p.name : 'custom';
    const key = typeof p?.cacheKey === 'string' ? fnv1a(p.cacheKey) : '?';
    const label = `${this.inFrame ? '' : '~'}${name}:${key}`;
    this.pending.push(label);
    if (this.draw) this.pendingDetails.push(this.describe(label, p, existing));
    if (this.kinds) {
      const d = this.draw;
      let warmed: boolean | null = null;
      try { warmed = d?.material && this.warmedMaterial ? this.warmedMaterial(d.material) : null; } catch { /* ignore */ }
      this.kinds.note(programKindLabel(p, warmed), d?.object && typeof d.object === 'object' ? d.object : null);
    }
  }

  private describe(label: string, p: { type?: unknown; cacheKey?: unknown } | null, existing: readonly unknown[]): CompileTraceDetail {
    const o = this.draw!.object as THREE_Like | null;
    const m = this.draw!.material as Record<string, unknown> | null;
    const nm = (x: THREE_Like | null) => (x ? (x.name || x.type || '?') : '?');
    const parents: string[] = [];
    for (let q = o?.parent ?? null, i = 0; q && i < 8; q = q.parent ?? null, i++) parents.push(nm(q));
    const geo = (o as { geometry?: { attributes?: Record<string, { itemSize?: number }>; morphAttributes?: Record<string, unknown> } } | null)?.geometry;
    const objectFlags = [
      o?.type ?? '?', (o as { isInstancedMesh?: boolean })?.isInstancedMesh ? 'instanced' : '',
      (o as { isSkinnedMesh?: boolean })?.isSkinnedMesh ? 'skinned' : '',
      geo?.morphAttributes && Object.keys(geo.morphAttributes).length ? 'morph' : '',
      geo?.attributes?.color ? `color${geo.attributes.color.itemSize ?? ''}` : '',
      geo?.attributes?.tangent ? 'tangent' : '',
    ].filter(Boolean).join(',');
    const materialFlags: Record<string, unknown> = {};
    if (m) {
      for (const k of ['side', 'transparent', 'opacity', 'alphaTest', 'vertexColors', 'fog', 'blending', 'depthWrite',
        'premultipliedAlpha', 'flatShading', 'wireframe', 'alphaHash', 'alphaToCoverage', 'dithering', 'forceSinglePass']) {
        if (k in m) materialFlags[k] = m[k];
      }
      for (const k of ['map', 'alphaMap', 'emissiveMap', 'lightMap', 'aoMap', 'specularMap', 'envMap', 'normalMap', 'bumpMap']) {
        if (m[k]) materialFlags[k] = true;
      }
      if (m.defines) materialFlags.defines = m.defines;
      try {
        const ck = (m as { customProgramCacheKey?: () => string }).customProgramCacheKey?.();
        if (ck) materialFlags.customKey = fnv1a(ck);
      } catch { /* ignore */ }
      const ud = m.userData as Record<string, unknown> | undefined;
      if (ud && Object.keys(ud).length) materialFlags.userData = Object.keys(ud).join(',');
    }
    let keyDiff: Array<[number, string, string]> | null = null;
    if (typeof p?.cacheKey === 'string') {
      const ours = p.cacheKey.split(',');
      let best: string[] | null = null;
      let bestN = Infinity;
      for (const e of existing) {
        const q = e as { type?: unknown; cacheKey?: unknown };
        if (q === p || q.type !== p.type || typeof q.cacheKey !== 'string') continue;
        const theirs = q.cacheKey.split(',');
        let n = Math.abs(theirs.length - ours.length);
        for (let i = 0; i < Math.min(theirs.length, ours.length); i++) if (theirs[i] !== ours[i]) n++;
        if (n < bestN) { bestN = n; best = theirs; }
      }
      if (best) {
        keyDiff = [];
        for (let i = 0; i < Math.max(best.length, ours.length) && keyDiff.length < 12; i++) {
          if (best[i] !== ours[i]) keyDiff.push([i, (best[i] ?? '').slice(0, 40), (ours[i] ?? '').slice(0, 40)]);
        }
      }
    }
    let warmed: boolean | null = null;
    try { warmed = this.warmedMaterial && m ? this.warmedMaterial(m) : null; } catch { /* ignore */ }
    return {
      program: label, object: nm(o), parents, objectFlags,
      material: `${(m?.type as string) ?? '?'}${m?.name ? `/${m.name as string}` : ''}`,
      materialFlags, warmed, keyDiff,
    };
  }

  frameBegin(): void { this.inFrame = true; }

  frameEnd(f: Omit<CompileTraceFrame, 'programs'>): void {
    this.inFrame = false;
    if (f.workMs < this.longFrameMs && this.pending.length === 0) return;
    this.frames.push({ ...f, programs: this.pending, ...(this.pendingDetails.length ? { details: this.pendingDetails } : {}) });
    this.pending = [];
    this.pendingDetails = [];
    if (this.frames.length > this.keep) this.frames.splice(0, this.frames.length - this.keep);
  }

  /** The longest kept frames first (for a probe's report). */
  longest(n = 5): CompileTraceFrame[] {
    return [...this.frames].sort((a, b) => b.workMs - a.workMs).slice(0, n);
  }
}
