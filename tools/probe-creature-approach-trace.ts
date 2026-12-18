/**
 * probe-creature-approach-trace — does a creature coming at us move smoothly, or step forward and back?
 * (Jake, 2026-12-18, AC1999: "the rabbit … did some weird forward/backward stuttering as it aggro'd towards you".
 * BUG.creature-approach-snapback; what the numbers mean: docs/verification-workflows.md, "Creature approach trace".)
 *
 * Logs in as given (AC_URL, any era; the character should stand near monsters), optionally walks toward the
 * nearest one to wake it (WAKE=1, through the page's agent API), and for SECONDS records every frame, for each
 * creature within RADIUS metres:
 *  - where its body is SIMULATED (obj.worldX / worldZ: retail's position, moved in whole animation frames and
 *    pulled onto server positions by the InterpolationManager), and
 *  - where it is DRAWN (its mesh: the simulated position less the draw lag, animation/StepSmoother.ts),
 *  - its body's state: contact / on walkable / sliding, the interpolation queue's length, the motion it plays
 *    (forward command + speed), its MoveToManager's phase.
 * Alongside: every MovementEvent (decoded: the MoveTo's target, flags, distances, run rate) and position update
 * the page got for those creatures, and the client's own "[AC:Move] correction" lines.
 *
 * Then, per creature that moved:
 *  - BACK steps of the drawn body and of the simulated one (a frame that moves against the body's own heading of
 *    the last 150 ms), with what arrived in the 400 ms before each;
 *  - GAP: at each position update, how far the server's position was from the simulated body, split along its
 *    heading (+ = the server is ahead of our copy) and across it;
 *  - STATE: each change of contact / walkable / sliding / forward command / MoveTo phase (a walk that begins
 *    with no MovementEvent, a body that leaves the ground mid-run).
 *
 *   AC_URL='http://localhost:5391/?ace&agent&bridge=ws://localhost:9312&account=…&password=…&era=ac1999-retail' \
 *     WAKE=1 SECONDS=40 bash tools/with-gpu-lock.sh -- npx tsx tools/probe-creature-approach-trace.ts
 * Writes verification/creature-approach/<LABEL>.json and prints the summary.
 *
 * Frame rows: {t ms, me:[worldX, worldZ], c:[[guid, simX, simZ, simY, dist, moveToActive, serverPlace[x,z]|null,
 * name, drawX, drawZ, queueLength, stateBits (1 contact, 2 walkable, 4 sliding), forwardCommand, forwardSpeed,
 * moveToPhase|null], …]}.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { enterWorld } from './lib/game-session.ts';
import { parseMovementData } from '../packages/network/src/MovementDataParser.ts';

const seconds = Number(process.env.SECONDS ?? 40);
const radius = Number(process.env.RADIUS ?? 45);
const label = process.env.LABEL ?? 'run';
const wake = process.env.WAKE === '1';

type Row = [number, number, number, number, number, number, [number, number] | null, string, number, number, number, number, number, number, string | null];
interface TraceEvent { t: number; k: string; g: number; x?: number; y?: number; z?: number; cell?: number; contact?: boolean; hex?: string; move?: unknown }

const { browser, page } = await enterWorld({ gpu: true, timeoutMs: 420000, viewport: { width: 1280, height: 720 } });
console.log('CONFIG', JSON.stringify({ query: (await page.evaluate('location.search') as string).replace(/(account|password)=[^&]+/g, '$1=x'), seconds, radius, wake, label }));
const corrections: { t: number; text: string }[] = [];
const t0 = Date.now();
page.on('console', (m) => { const t = m.text(); if (t.startsWith('[AC:Move]')) corrections.push({ t: Date.now() - t0, text: t }); });
await page.waitForTimeout(12000);

await page.evaluate(`(() => {
  const ac = window.__ac, som = ac.serverObjectManager;
  const T = window.__trace = { frames: [], events: [], start: performance.now(), on: true };
  const isCreature = (o) => (o.itemType & 0x10) !== 0 && o.guid !== som.localPlayerGuid;
  const hex = (b) => { try { return Array.from(new Uint8Array(b.buffer ? b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) : b), (x) => x.toString(16).padStart(2, '0')).join(''); } catch { return ''; } };
  const wrap = (name, pick) => { const f = som[name]; if (typeof f !== 'function') return;
    som[name] = function (d) { try { const o = som.getAllObjects().get(d.guid); if (T.on && o && isCreature(o)) T.events.push({ t: performance.now() - T.start, k: name, g: d.guid >>> 0, ...pick(d) }); } catch {} return f.apply(this, arguments); }; };
  // The event is { guid, movementData (the 0xF74C body), instanceSequence }: the bytes are decoded in Node.
  wrap('handleMovementEvent', (d) => ({ hex: hex(d.movementData) }));
  wrap('updatePosition', (d) => ({ x: d.x, y: d.y, z: d.z, cell: d.landblock >>> 0, contact: (d.flags & 0x4) !== 0 }));
  wrap('updateAutonomousPosition', (d) => ({ x: d.x, y: d.y, z: d.z, contact: d.contact !== 0 }));
  const tick = () => { if (!T.on) return;
    // Where our own body is, three.js world axes (ServerObjectManager.localPlayerPosition: main.ts's playerWorldX / Z).
    const p = som.localPlayerPosition ? som.localPlayerPosition() : null; const now = performance.now() - T.start;
    if (p) { const row = { t: now, me: [p.x, p.z], c: [] };
      for (const [, o] of som.getAllObjects()) { if (!isCreature(o) || !o.mesh) continue; const d = Math.hypot(o.worldX - p.x, o.worldZ - p.z); if (d > ${radius}) continue;
        const b = o.physics, st = o.motionState;
        row.c.push([o.guid >>> 0, o.worldX, o.worldZ, o.worldY, d, o.moveTo && o.moveTo.isMovingTo() ? 1 : 0, o.serverPlace ? [o.serverPlace.worldX, o.serverPlace.worldZ] : null, o.name,
          o.mesh.position.x, o.mesh.position.z, b ? b.interp.queue.length : 0, b ? (b.contact ? 1 : 0) | (b.onWalkable ? 2 : 0) | (b.sliding ? 4 : 0) : 0,
          st ? st.forward >>> 0 : 0, st ? st.forwardSpeed : 0, o.moveTo && o.moveTo.phase ? o.moveTo.phase() : null]); }
      T.frames.push(row); }
    requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
})()`);

if (wake) {
  // Pull the nearest monster with whatever is wielded (a bow from range), so it comes to us while we stand still.
  const r = await page.evaluate(`(async () => { const a = window.__acAgent; if (!a) return 'no agent api (add &agent to the URL)';
    const o = a.observe({ radius: 150, filter: 'monster', max: 40 }); const want = '${process.env.TARGET ?? ''}'.toLowerCase(); const m = (o.objects || o.nearby || []).find((x) => !want || String(x.name).toLowerCase().includes(want)); if (!m) return 'no such monster in range';
    const out = ['target ' + m.name + ' ' + Math.round(m.dist) + ' m'];
    out.push('walk ' + await Promise.race([a.walkTo(m.guid, { within: Number('${process.env.WITHIN ?? 16}'), flee: true }).then((x) => x.message || 'ok', (e) => 'threw ' + e), new Promise((res) => setTimeout(() => res('still walking'), 60000))]));
    if ('${process.env.ATTACK ?? ''}' === '1') out.push('attack ' + JSON.stringify(a.attack(m.guid, { power: 0.5 })).slice(0, 200));
    return out.join(' | '); })()`).catch((e) => String(e));
  console.log('WAKE', r);
}
await page.waitForTimeout(seconds * 1000);
const trace = await page.evaluate('(() => { const T = window.__trace; T.on = false; return { frames: T.frames, events: T.events }; })()') as {
  frames: { t: number; me: [number, number]; c: Row[] }[]; events: TraceEvent[] };
await browser.close();

// Decode each MovementEvent's body (the 0xF74C form: a 6-byte header, then MovementData).
for (const e of trace.events) {
  if (e.k !== 'handleMovementEvent' || !e.hex) continue;
  const bytes = Uint8Array.from(e.hex.match(/../g) ?? [], (h) => parseInt(h, 16));
  const m = parseMovementData(bytes, true);
  e.move = m ? { type: m.movementType, style: m.styleIndex, moveTo: m.moveTo, turnTo: m.turnTo, forward: m.forwardCommand, forwardSpeed: m.forwardSpeed, sidestep: m.sidestepCommand, turn: m.turnCommand, actions: m.actions.length } : null;
}
mkdirSync('verification/creature-approach', { recursive: true });
writeFileSync(`verification/creature-approach/${label}.json`, JSON.stringify({ corrections, ...trace }));

const r3 = (v: number): number => +v.toFixed(3);
interface Sample { t: number; sx: number; sz: number; dx: number; dz: number; row: Row }
const per = new Map<number, Sample[]>();
for (const f of trace.frames) for (const row of f.c) {
  const list = per.get(row[0]) ?? []; per.set(row[0], list);
  list.push({ t: f.t, sx: row[1], sz: row[2], dx: row[8], dz: row[9], row });
}
/** The body's heading over the 150 ms before sample i (unit vector, simulated position), or null when it stood. */
function headingAt(list: Sample[], i: number): { x: number; z: number; speed: number } | null {
  let j = i; while (j > 0 && list[i].t - list[j - 1].t <= 150) j--;
  const vx = list[i].sx - list[j].sx, vz = list[i].sz - list[j].sz, v = Math.hypot(vx, vz);
  const dt = (list[i].t - list[j].t) / 1000;
  return v > 0.05 && dt > 0 ? { x: vx / v, z: vz / v, speed: v / dt } : null;
}
for (const [g, list] of per) {
  let path = 0; for (let i = 1; i < list.length; i++) path += Math.hypot(list[i].sx - list[i - 1].sx, list[i].sz - list[i - 1].sz);
  if (path < 0.5) continue;
  const name = list[0].row[7];
  // BACK: a frame that moves against the heading of the last 150 ms.
  const back = { draw: [] as { t: number; m: number }[], sim: [] as { t: number; m: number }[] };
  let drawBackTotal = 0, simBackTotal = 0;
  for (let i = 2; i < list.length; i++) {
    const h = headingAt(list, i - 1); if (!h) continue;
    const d = (list[i].dx - list[i - 1].dx) * h.x + (list[i].dz - list[i - 1].dz) * h.z;
    const s = (list[i].sx - list[i - 1].sx) * h.x + (list[i].sz - list[i - 1].sz) * h.z;
    if (d < -0.01) { back.draw.push({ t: Math.round(list[i].t), m: r3(-d) }); drawBackTotal -= d; }
    if (s < -0.01) { back.sim.push({ t: Math.round(list[i].t), m: r3(-s) }); simBackTotal -= s; }
  }
  const worst = (a: { m: number }[]): number => a.reduce((w, b) => Math.max(w, b.m), 0);
  console.log('CREATURE', `0x${g.toString(16)}`, JSON.stringify({ name, frames: list.length, pathM: r3(path),
    drawnBackSteps: back.draw.length, drawnWorstBackM: worst(back.draw), drawnBackTotalM: r3(drawBackTotal),
    simBackSteps: back.sim.length, simWorstBackM: worst(back.sim), simBackTotalM: r3(simBackTotal) }));
  for (const b of back.draw.slice(0, 12)) {
    const before = trace.events.filter((e) => e.g === g && e.t <= b.t && e.t > b.t - 400).map((e) => `${e.k}@${Math.round(e.t)}`);
    console.log('  BACK drawn', JSON.stringify(b), 'events in the 400 ms before:', before.join(' ') || 'none');
  }
  // GAP: the server's position against the simulated body at each update.
  const lbx = Math.floor(list[0].sx / 192), lbz = Math.floor(list[0].sz / 192);
  for (const e of trace.events) {
    if (e.g !== g || e.k !== 'updatePosition' || e.x === undefined || e.y === undefined) continue;
    let i = list.findIndex((s) => s.t > e.t) - 1; if (i < 1) continue;
    const h = headingAt(list, i); if (!h) continue;
    const bx = e.cell !== undefined ? (e.cell >>> 24) & 0xff : lbx, bz = e.cell !== undefined ? (e.cell >>> 16) & 0xff : lbz;
    const gx = bx * 192 + e.x - list[i].sx, gz = bz * 192 + e.y - list[i].sz;
    console.log('  GAP', JSON.stringify({ t: Math.round(e.t), gapM: r3(Math.hypot(gx, gz)), along: r3(gx * h.x + gz * h.z), across: r3(-gx * h.z + gz * h.x), speed: +h.speed.toFixed(1), movingTo: list[i].row[5] }));
  }
  // STATE: every change of the body's state, and each MovementEvent.
  let last = '';
  const events = trace.events.filter((e) => e.g === g && e.k === 'handleMovementEvent');
  let ei = 0;
  for (const s of list) {
    while (ei < events.length && events[ei].t <= s.t) { console.log('  EVENT', Math.round(events[ei].t), JSON.stringify(events[ei].move)); ei++; }
    const r = s.row;
    const key = `contact=${r[11] & 1} walkable=${(r[11] >> 1) & 1} sliding=${(r[11] >> 2) & 1} forward=0x${r[12].toString(16)}@${(+r[13]).toFixed(2)} moveTo=${r[14] ?? '-'}`;
    if (key !== last) { console.log('  STATE', Math.round(s.t), key); last = key; }
  }
}
console.log('EVENTS', JSON.stringify(trace.events.reduce((a, e) => { a[e.k] = (a[e.k] ?? 0) + 1; return a; }, {} as Record<string, number>)), 'frames', trace.frames.length, 'corrections', corrections.length);
for (const c of corrections.slice(0, 12)) console.log('  ', c.t, c.text.slice(0, 220));
