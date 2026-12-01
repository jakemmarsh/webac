/**
 * hitch-causes — the ranked cause table of docs/perf-pass-2026-11-15.md from tools/hitch-probe.ts `--run`
 * outputs: for each run file and phase, main-thread ms per minute (inclusive) of each named cause, plus the
 * phase's long-task ms/min and worst task. A cause is the inclusive time of its entry function; the causes
 * are disjoint subtrees of frameStep except where noted.
 *   npx tsx tools/hitch-causes.ts verification/perf/hitch-...json [more.json ...] [--phase run|steady|arrive] [--allow-mixed]
 * A perf-login-hitch file (login-hitch-...json) prints the same causes per long-frame class (covered = the tunnel on screen, visible = the
 * world on screen) from each long frame's inclusive list, including the arrival rows (startGame, loadNow, TerrainManager.update,
 * feedTerrainCollision, DXT decode, onSessionEvent after startGame).
 * Files with different analysis bases (phaseAttribution / profileMapping) are refused unless --allow-mixed.
 */
import { readFileSync } from 'node:fs';
import { afterStartGame, analysisBasis, basisMismatch } from './lib/perf-measure-lib.ts';
import { basename } from 'node:path';

const CAUSES: Array<[string, RegExp]> = [
  ['three.js draw list + submission (renderScene)', /^renderScene deps\/three/],
  ['three.js cull / list build (projectObject)', /^projectObject deps\/three/],
  ['scene-graph matrices (updateMatrixWorldSkippingHidden)', /^updateMatrixWorldSkippingHidden /],
  ['camera boom collision (surfaceViewerDistance)', /^surfaceViewerDistance /],
  ['hover find under cursor (runHoverFind)', /^runHoverFind /],
  ['creature / NPC animation (updateAnimations)', /^updateAnimations src\/world\/ServerObjectManager/],
  ['degrade LOD (DegradeLod.updateParts)', /^updateParts src\/models\/DegradeLod/],
  ['DAT light pool (DatLightBudget.update)', /^update src\/effects\/DatLightBudget/],
  ['particles / spell effects (SpellEffects.update)', /^update src\/effects\/SpellEffects/],
  ['player movement + collision (stepPlayerMovement)', /^stepPlayerMovement /],
  ['HUD per frame (GameUI.updateHUD)', /^updateHUD src\/ui\/GameUI/],
  ['dungeon cell streaming (DungeonRenderer.updateStream)', /^updateStream src\/world\/DungeonRenderer/],
  ['landblock object streaming (streamAround / pump)', /^(streamAround|pump) src\/world\/LandblockObjectStreamer/],
  ['terrain rebuild on block crossing (TerrainRenderer.update)', /^update src\/terrain\/TerrainRenderer/],
  ['server messages (onSessionEvent)', /^onSessionEvent /],
  // Arrival causes (perf-login-hitch / arrival world-load design): the pieces of the frozen frame under the portal tunnel.
  // TerrainRenderer.update above is the terrain grid build startGame and teleports run synchronously. startGame contains the
  // terrain, feedTerrainCollision and loadNow rows: it is a parent, not a sibling, like onSessionEvent is of startGame.
  ['arrival: startGame (parent of the arrival rows below)', /^startGame /],
  ['arrival: landblock objects built synchronously (LandblockObjectStreamer.loadNow)', /^loadNow src\/world\/LandblockObjectStreamer/],
  ['arrival: terrain grid manager (TerrainManager.update)', /^update src\/terrain\/TerrainManager/],
  ['arrival: terrain collision height feed (feedTerrainCollision)', /^feedTerrainCollision /],
  ['arrival: DXT texture decode (decompressDxt1Block / decompressDxt5Block)', /^decompressDxt[15]Block /],
  ['native / browser (program)', /^\(program\) /],
  ['garbage collection', /^\(garbage collector\) /],
];

/**
 * Derived arrival row: the server-message drain AFTER startGame returns (the same onSessionEvent handler builds the player model and
 * the drain carries on with every other queued event). onSessionEvent includes startGame, so its inclusive time minus startGame's is
 * what ran after it. The inputs are each the max inclusive ms over the listed functions, so this is an estimate: 0 when either is absent.
 */
/** Aggregate (hitch-probe summary) form: no frame order is available, so this is within-one-frame only. */
function afterStartGameMs(sessionEventMs: number, startGameMs: number): number {
  return sessionEventMs > 0 && startGameMs > 0 && sessionEventMs >= startGameMs ? sessionEventMs - startGameMs : 0;
}
const AFTER_START_GAME = 'arrival: onSessionEvent after startGame (estimate)';
const ALLOW_MIXED = process.argv.includes('--allow-mixed');
const args = process.argv.slice(2).filter((a) => a !== '--allow-mixed');
const phaseArg = args.includes('--phase') ? args[args.indexOf('--phase') + 1] : null;
const files = args.filter((a, i) => a.endsWith('.json') && args[i - 1] !== '--phase');
{
  // Files with a different analysis basis (phaseAttribution / profileMapping) are not comparable: warn, and refuse unless --allow-mixed.
  const bad = basisMismatch(files.map((f) => ({ name: basename(f), basis: analysisBasis(JSON.parse(readFileSync(f, 'utf8')) as { phaseAttribution?: string; profileMapping?: string }) })));
  if (bad.length) {
    console.error('\n!!!! WARNING: these result files were analysed on DIFFERENT BASES and are not comparable:\n  ' + bad.join('\n  '));
    if (!ALLOW_MIXED) { console.error('Refusing. Re-run the old files with the current tool, or pass --allow-mixed to print them anyway.'); process.exit(2); }
  }
}
interface Summary { phase: string; throttle: number; longTaskMsPerMin: number; worstTaskMs: number; frameMean: number; frameP95: number; frameStepMean: number; wholeInclTop: string[]; wholeSelfTop: string[]; longTaskInclTop: string[] }
/** perf-login-hitch result: one cause table over the long frames that were COVERED (the tunnel on screen, where the arrival work lands) and one over the VISIBLE ones. */
interface LoginLongFrame { dur: number; start: number; incl: string[]; covered?: { before: boolean | null; after: boolean | null }; shows?: { before: string; after: string } }
function loginHitchTable(f: string, j: { longLoaf: LoginLongFrame[] }): void {
  const parse = (lines: string[]) => lines.map((l) => { const m = /^\s*(\d+) ms\s+(.*)$/.exec(l); return m ? { ms: Number(m[1]), fn: m[2] } : null; }).filter((x): x is { ms: number; fn: string } => !!x);
  for (const [label, keep] of [['covered', (e: LoginLongFrame) => e.covered?.before === true && e.covered?.after === true], ['visible', (e: LoginLongFrame) => e.shows?.before === 'world' && e.shows?.after === 'world']] as const) {
    const frames = j.longLoaf.filter(keep);
    if (frames.length === 0) continue;
    // Per frame the cause's inclusive ms is the max over its matching functions (as above); across frames it is summed, and the worst frame is kept.
    const tot = new Map<string, { sum: number; worst: number }>();
    let unknownAfter = false;
    const bump = (name: string, ms: number) => { const t = tot.get(name) ?? { sum: 0, worst: 0 }; t.sum += ms; t.worst = Math.max(t.worst, ms); tot.set(name, t); };
    const walk: Array<{ start: number; onSessionEventMs: number; startGameMs: number }> = [];
    for (const e of frames) {
      const incl = parse(e.incl ?? []);
      const per = (re: RegExp) => Math.max(0, ...incl.filter((x) => re.test(x.fn)).map((x) => x.ms));
      for (const [name, re] of CAUSES) bump(name, per(re));
      walk.push({ start: e.start, onSessionEventMs: per(/^onSessionEvent /), startGameMs: per(/^startGame /) });
    }
    const after = afterStartGame(walk);
    tot.set(AFTER_START_GAME, { sum: after.sum, worst: after.worst });
    if (after.unknown) unknownAfter = true;
    console.log(`\n${basename(f)}  ${label} long frames: ${frames.length}, worst ${Math.max(...frames.map((e) => e.dur))} ms  (inclusive ms per cause: sum over frames / worst single frame; each frame's incl list is its top 14)`);
    for (const [name, t] of [...tot.entries()].sort((a, b) => b[1].sum - a[1].sum)) console.log(`  ${(name === AFTER_START_GAME && unknownAfter ? (t.sum ? `${t.sum}?` : '?') : String(t.sum || '-')).padStart(6)} ms sum  ${String(t.worst || '-').padStart(6)} ms worst  ${name}`);
  }
}
for (const f of files) {
  const parsed = JSON.parse(readFileSync(f, 'utf8')) as { tool?: string; longLoaf?: LoginLongFrame[]; summaries?: Summary[] };
  if (parsed.tool === 'tools/perf-login-hitch.ts') { loginHitchTable(f, { longLoaf: parsed.longLoaf ?? [] }); continue; }
  const summaries = parsed.summaries ?? [];
  for (const s of summaries) {
    if (phaseArg && !s.phase.endsWith(':' + phaseArg)) continue;
    const parse = (lines: string[]) => lines.map((l) => { const m = /^\s*(\d+) ms\s+(.*)$/.exec(l); return m ? { ms: Number(m[1]), fn: m[2] } : null; }).filter((x): x is { ms: number; fn: string } => !!x);
    const incl = parse([...s.wholeInclTop, ...s.wholeSelfTop]);
    const lt = parse(s.longTaskInclTop);
    console.log(`\n${basename(f)}  ${s.phase} @${s.throttle}x — long tasks ${s.longTaskMsPerMin} ms/min, worst ${s.worstTaskMs} ms, frame mean ${s.frameMean} / p95 ${s.frameP95}, frameStep ${s.frameStepMean}`);
    const rows = CAUSES.map(([name, re]) => ({ name, ms: Math.max(0, ...incl.filter((x) => re.test(x.fn)).map((x) => x.ms)), lt: Math.max(0, ...lt.filter((x) => re.test(x.fn)).map((x) => x.ms)) }));
    rows.push({ name: AFTER_START_GAME, ms: afterStartGameMs(rows.find((r) => r.name.startsWith('server messages'))?.ms ?? 0, rows.find((r) => r.name.startsWith('arrival: startGame'))?.ms ?? 0), lt: 0 });
    rows.sort((a, b) => b.ms - a.ms);
    for (const r of rows) console.log(`  ${String(r.ms || '<top').padStart(6)} ms/min  ${String(r.lt || '-').padStart(6)} in long tasks  ${r.name}`);
  }
}
