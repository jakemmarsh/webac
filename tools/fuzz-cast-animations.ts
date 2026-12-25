/**
 * Offline fuzz of our own character's cast animations: the real ServerObjectManager, MotionManager,
 * MotionTableState and CharacterAnimController on the human motion table, fed ACE's message order
 * (Player_Magic.cs: TurnTo, wind-up, gesture, Ready) with stance flips, looting, keys, late streamed files,
 * long frames and relogs. Counts casts whose wind-up or gesture never reached the figure and sequences that
 * never settle; `why` is the state the message met. `fast` is ACE's FastTick (a PK): wind-ups as stamped actions.
 *
 *   FUZZ_N=300 npx tsx tools/fuzz-cast-animations.ts
 *
 * Expected leftovers (retail does the same): a wind-up while walking backwards (`sub=5@-`, get_link
 * @ 00522710's reversed lookup) and a gesture queued between two Readys (remove_redundant_links @ 0051bf20).
 * With `miss`, a file later than ACTION_ANIMATION_HOLD_MAX_S. (BUG.cast-animation-missing-in-hunt)
 */
import * as THREE from 'three';
import { noteDatMiss } from '../packages/dat-parser/src/streaming/DatMiss.js';
import { AnimatedEntity } from '../packages/renderer/src/animation/AnimatedEntity.js';
import { CharacterAnimController } from '../packages/renderer/src/animation/CharacterAnimController.js';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { FileDatBytes } from '../packages/dat-parser/src/node/FileDatBytes.js';

const db = new DatDatabase(new FileDatBytes(process.env.ACJS_PORTAL_DAT ?? 'dat/client_portal.dat'));

const ME = 0x50000001, NC = 0x8000003d, MAGIC = 0x80000049;
function ev(style: number, fwd: number, speed: number, actions: { cmd: number; seq: number; speed: number }[] = []) {
  const b = new Uint8Array(6 + 4 + 4 + 2 + 2 + 4 + actions.length * 8); const v = new DataView(b.buffer);
  v.setUint8(6, 0); v.setUint8(7, 0); v.setUint16(8, style & 0xffff, true);
  v.setUint32(10, (0x1 | 0x2 | 0x4) | (actions.length << 7), true);
  v.setUint16(14, style & 0xffff, true); v.setUint16(16, fwd & 0xffff, true); v.setFloat32(18, speed, true);
  let o = 22; for (const a of actions) { v.setUint16(o, a.cmd & 0xffff, true); v.setUint16(o + 2, a.seq, true); v.setFloat32(o + 4, a.speed, true); o += 8; }
  return { guid: ME, movementData: b } as never;
}
function rng(seed: number) { let s = seed >>> 0; return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

interface Opt { fast: boolean; miss: boolean; input: boolean; relog: boolean; longFrames: boolean }
function run(seed: number, opt: Opt) {
  const R = rng(seed);
  const arriving = new Map<number, number>(); const resident = new Set<number>(); let t = 0; let settled = false; let retryAt = Infinity;
  const portal = { getFileData: (id: number) => {
    if (opt.miss && settled && (id >>> 24) === 3 && !resident.has(id)) {
      if (!arriving.has(id)) arriving.set(id, R() < 0.6 ? t : t + R() * 2.5);
      if (arriving.get(id)! > t) { noteDatMiss(); return null; }
      resident.add(id);
    }
    return db.getFileData(id); } };
  const som = new ServerObjectManager({ loadSetupModel: () => null } as never, {} as never, new THREE.Scene());
  let ent!: AnimatedEntity, ctl!: CharacterAnimController;
  let turnUntil = 0, turnDir = 0, turnWaiting = 0; const keys: Record<string, boolean> = { isRunning: true }; let controlled = false;
  som.onLocalPlayerStyle = (s) => { if (ctl.stanceId !== s) ctl.setStance(s); };
  som.onLocalPlayerServerMotion = (n) => { turnWaiting = 0; turnUntil = 0; ctl.serverMotion(n.movementType, n.forwardCommand); controlled = true; };
  const login = () => {
    const g = new THREE.Group(); for (let i = 0; i < 34; i++) { const p = new THREE.Object3D(); p.name = `part_${i}`; g.add(p); }
    ent = new AnimatedEntity(g, portal as never); ent.initFromMotionTable(0x09000001);
    ctl = new CharacterAnimController(ent.motionManager); ctl.setStance(NC); som.registerAnimatedEntity(ME, ent, true);
  };
  login(); settled = true;
  const mm = () => ent.motionManager;
  const anims = (cmd: number) => { const o = new Set<number>(); const T = mm().activeMotionTable!; for (const [k, inner] of T.links) if (k === 0x490003) for (const [to, d] of inner) if ((to & 0xffff) === (cmd & 0xffff)) for (const a of d.anims) o.add(a.animId); return o; };
  const len = (cmd: number, sp: number) => { let l = 0; const T = mm().activeMotionTable!; const from = 0x490003; for (const [to, d] of T.links.get(from)!) if ((to & 0xffff) === (cmd & 0xffff)) for (const a of d.anims) { const n = (a.highFrame < 0 ? 40 : a.highFrame) - a.lowFrame; l += n / Math.abs(a.framerate); } return l / sp; };
  let seq = 1; const act = (cmd: number, speed: number) => ({ cmd, seq: (seq = seq === 0x7fff ? 0 : seq + 1), speed });
  const watch: { kind: string; set: Set<number>; seen: boolean; t: number; until: number; why?: string }[] = [];
  const step = (sec: number) => { const end = t + sec; while (t < end - 1e-9) {
    let dt = 1 / 60; if (opt.longFrames && R() < 0.01) dt = 0.1 + R() * 1.2; dt = Math.min(dt, 1.5); t += dt;
    for (const [id, at] of arriving) if (at <= t && !resident.has(id)) { resident.add(id); if (retryAt === Infinity) retryAt = t + 0.05; }
    if (retryAt <= t) { retryAt = Infinity; som.retryMissedAnimations(); }
    if (controlled && !ctl.motionsPending && !turnWaiting && t >= turnUntil) controlled = false;
    if (turnWaiting && !ctl.motionsPending) { turnUntil = t + turnWaiting; turnWaiting = 0; }
    let input: Record<string, boolean>;
    if (t < turnUntil) input = { isRunning: true, isTurningLeft: turnDir < 0, isTurningRight: turnDir > 0 };
    else input = controlled ? { isRunning: true } : keys;
    ctl.update(0, input as never);
    let left = dt; while (left > 1e-9) { const q = Math.min(left, 0.2); ent.update(q); left -= q;
      const cur = mm().animationPlayer.currentAnimation?.id ?? 0; for (const w of watch) if (!w.seen && w.set.has(cur)) w.seen = true; }
    ctl.update(dt, input as never);
  } };
  const turnTo = (sec: number) => { som.onLocalPlayerServerMotion!({ movementType: 8, forwardCommand: 0 }); som.onLocalPlayerStyle!(MAGIC); ctl.stopServerSubstate(); turnDir = R() < 0.5 ? -1 : 1; turnWaiting = sec; };
  const send = (e: never) => som.handleMovementEvent(e);
  const why = () => { const m = mm() as any; return `sub=${(m.currentStance & 0xffff).toString(16)}@${m.currentSubstateSpeed < 0 ? '-' : '+'} ts=${((ctl as any).tableState?.substate & 0xffff).toString(16)} kind=${m.chainKind} q=[${m.actionQueue.map((e: any) => (e.substate ? 's' : 'a') + (e.motionId & 0xffff).toString(16) + (e.speed < 0 ? '-' : '')).join(',')}]`; };
  const jitter = () => step(R() * 0.12);
  const mash = () => { if (!opt.input) return; for (const k of ['isMovingForward', 'isTurningLeft', 'isTurningRight', 'isStrafingLeft', 'isMovingBackward']) keys[k] = R() < 0.25; if (R() < 0.5) for (const k of Object.keys(keys)) if (k !== 'isRunning') keys[k] = false; };
  const miss: Record<string, number> = { windup: 0, gesture: 0, casts: 0, stuck: 0 }; const detail: string[] = [];
  const cast = () => {
    miss.casts++;
    if (R() < 0.6) { turnTo(0.1 + R() * 0.8); step(0.1 + R() * 1.0); }
    const wind = 0x10000074 + Math.floor(R() * 5), gest = 0x4000002b + Math.floor(R() * 15);
    const w: any = { why: why(), kind: 'windup', set: anims(wind), seen: false, t, until: 0 };
    if (opt.fast) send(ev(MAGIC, 3, 2, [act(wind, 2)])); else send(ev(MAGIC, wind, 2));
    if (w.set.size) watch.push(w);
    mash(); step(len(wind, 2)); jitter();
    const gs = anims(gest);
    // gesture anim may share the windup's file: only count when distinct
    if (gs.size && ![...gs].some((a) => w.set.has(a))) watch.push({ why: why(), kind: 'gesture', set: gs, seen: false, t, until: 0 });
    send(ev(MAGIC, gest, 2)); mash(); step(len(gest, 2)); jitter();
    if (opt.fast && R() < 0.4) { turnTo(0.1 + R() * 0.5); step(0.1 + R() * 0.7); }
    send(ev(MAGIC, 3, 1)); step(0.5 + R() * 0.8);
    if (R() < 0.3) mash();
  };
  const settle = () => { for (const k of Object.keys(keys)) if (k !== 'isRunning') keys[k] = false; step(6); if (ctl.motionsPending || (mm().stance & 0xffff) !== 3) { miss.stuck++; detail.push('stuck ' + ctl.describeMotion()); }
    for (const w of watch) if (!w.seen) { miss[w.kind]++; detail.push(`${w.kind}@${w.t.toFixed(2)} ${[...w.set].map((x) => x.toString(16))} ${w.why}`); } watch.length = 0; };
  for (let g = 0; g < 4; g++) {
    if (opt.relog && g === 2) { ctl.setStance(NC); som.clear(); login(); seq = 1; }
    ctl.setStance(MAGIC); step(R() * 0.3); send(ev(MAGIC, 3, 1)); step(R() * 0.8);
    const n = 1 + Math.floor(R() * 5); for (let i = 0; i < n; i++) cast();
    R(); settle();
    ctl.setStance(NC); jitter(); send(ev(NC, 3, 1)); mash(); step(R());
    for (let i = 0; i < 2; i++) { send(ev(NC, 0x18, 1)); step(R() * 0.8); if (R() < 0.85) send(ev(NC, 3, 1)); step(R() * 0.5); }
  }
  ctl.setStance(MAGIC); step(0.2); send(ev(MAGIC, 3, 1)); settle();
  return { miss, detail };
}
const N = Number(process.env.FUZZ_N ?? 200);
const off: Opt = { fast: false, miss: false, input: false, relog: false, longFrames: false };
const cases: [string, Opt][] = [
  ['plain', off], ['plain fast', { ...off, fast: true }], ['input', { ...off, input: true }], ['input fast', { ...off, input: true, fast: true }],
  ['miss', { ...off, miss: true }], ['all', { ...off, input: true, miss: true, longFrames: true }],
  ['all fast', { fast: true, input: true, miss: true, longFrames: true, relog: false }],
  ['relog', { ...off, relog: true }], ['relog fast', { ...off, relog: true, fast: true }],
];
for (const [name, opt] of cases) {
  const total: Record<string, number> = {};
  const examples: string[] = [];
  let bad = 0;
  for (let seed = 1; seed <= N; seed++) {
    const r = run(seed, opt);
    for (const k in r.miss) total[k] = (total[k] ?? 0) + r.miss[k];
    if (r.detail.length) { bad++; if (examples.length < 5) examples.push(`  #${seed} ${r.detail[0]}`); }
  }
  console.log([`${name} ${JSON.stringify(total)} runs with a finding ${bad}/${N}`, ...examples].join('\n'));
}
