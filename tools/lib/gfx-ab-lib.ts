/**
 * gfx-ab-lib - the pure parts of tools/gfx-ab.ts (Enhanced Graphics measurement): argument parsing, capture variants, expectation rows
 * and their verdicts, pixel-diff statistics, percentiles, report shaping and the markdown table. No browser, no I/O:
 * tools/gfx-ab-lib.selftest.ts covers it.
 */
import { NO_EFFECTS, type GfxEffects, type GfxPreset } from '../../packages/renderer/src/dreamweave/gfx/contract.ts';
import { presetEffects } from '../../packages/renderer/src/dreamweave/gfx/GfxSettings.ts';
import { EXPECT_TABLES, resolveExpect, type GfxCapture, type GfxExpectation, type GfxExpectRow, type GfxSceneSel } from './gfx-ab-expect/index.ts';

export const ALL_PRESETS: readonly GfxPreset[] = ['classic', 'low', 'medium', 'high'];

export interface SceneDef {
  name: string;
  /** Full admin command, sent through acDebug.sendChat. */
  teleport: string;
  /** Fraction of the day the clock is frozen at (0.5 noon, 0.02 night). */
  timeOfDay: number;
  /**
   * Optional fixed view for the pixel A/B (the frame-cost phase keeps the game's own camera): the camera looks along azimuth `az`
   * (degrees clockwise from north) and altitude `alt` (degrees above the horizon) with a horizontal field of view `hfov` (degrees),
   * set inside the capture task and put back after it.
   */
  look?: SceneLook;
}

export interface SceneLook { az: number; alt: number; hfov: number }

const HOLTBURG = '@teleloc 0xA9B40019 [84.3 5.0 94] 0.9969 0 0 -0.0785';
const DUNGEON = '@teleloc 0x86020115 [190 -240 -11.5] 1 0 0 0';
export const SCENES: readonly SceneDef[] = [
  { name: 'holtburg-noon', teleport: HOLTBURG, timeOfDay: 0.5 },
  { name: 'holtburg-midnight', teleport: HOLTBURG, timeOfDay: 0.02 },
  { name: 'dungeon', teleport: DUNGEON, timeOfDay: 0.5 },
];

/** Every name `--expect` takes: the committed tables, plus the built-in `identical`. */
export const EXPECT_NAMES: readonly string[] = [...Object.keys(EXPECT_TABLES), 'identical'];

export interface Options {
  label: string;
  frames: number;
  rounds: number;
  presets: GfxPreset[];
  /** Captures the frame-cost phase measures (presets or fx: variants); null = `presets`. Classic always first. */
  costVariants: string[] | null;
  scenes: string[];
  /** Expectation table name ('base', 'waveb', 'identical'), or null: informational, nothing is judged. */
  expect: string | null;
  /** Write the A and B frame of every row as PNG files next to the report. */
  png: boolean;
  /** Largest tolerated per-pixel channel difference (0-255). */
  identicalMaxDiff: number;
  /** Percent of pixels that must be within identicalMaxDiff. */
  identicalPct: number;
  throttle: number | null;
  scale: number | null;
  viewport: { width: number; height: number } | null;
  settleMs: number;
  keepHud: boolean;
  skipAb: boolean;
  skipCost: boolean;
  gpu: boolean;
  help: boolean;
}

export const USAGE = `gfx-ab - Enhanced Graphics A/B: same-frame pixel diff against Classic, and frame cost, per scene and preset.

Usage: npx tsx tools/gfx-ab.ts [options]
Env:   AC_URL (full game URL) or AC_BASE + AC_BRIDGE (+ AC_ACCOUNT / AC_PASSWORD), as tools/lib/game-session.ts.
       The account must be an admin (the scenes use @teleloc). Needs window.__ac.gfx (the GfxController).

Options:
  --label <name>            report name: verification/gfx-ab/<name>.json (default gfx-ab-<utc>)
  --expect <table>          judge the run against an expectation table and exit 3 when a row fails: ${EXPECT_NAMES.join(' | ')}
                            (base = the rows every scene gets; waveb = base plus every Wave B phase's rows and scenes;
                            identical = every preset in --presets must match Classic). Without it the run is informational.
  --expect-identical        alias for --expect identical (the Phase 0 acceptance)
  --png                     write the A and B frame of every row as PNG (verification/gfx-ab/<label>/)
  --identical-max-diff <n>  per-pixel channel tolerance, 0-255 (default 2)
  --identical-pct <p>       percent of pixels that must be within the tolerance (default 99.9)
  --frames <n>              frames measured per scene and preset, pooled over the rounds (default 300)
  --rounds <n>              interleaved rounds per scene (default 3)
  --presets <a,b,...>       subset of classic,low,medium,high for the frame-cost phase and the informational / identical rows
                            (classic is always included; default all)
  --scenes <a,b,...>        subset of the scenes (default all): ${SCENES.map((s) => s.name).join(',')} plus any the --expect table adds
  --cost-variants <a,b,...> captures the frame-cost phase measures instead of --presets: presets, fx:<effect>, fx:none, fx:raw, fx:direct,
                            fx:lights-static, fx:shadows-opaque, fx:sky-probe, fx:sky-probe-stars, fx:clouds-probe, fx:skydetail-probe, fx:water-probe, fx:high-shed; any may add +<switch>=0|1
                            (a debug switch, e.g. high+bloomInputCap=0)
                            (classic always included), e.g. classic,low,fx:grade,fx:aniso to bisect a preset's cost
  --throttle <n>            CDP CPU throttle rate for the frame-cost phase (e.g. 4)
  --scale <r>               pin the render pixel ratio to <r> x devicePixelRatio (0.25-1) for the frame-cost phase
  --viewport <WxH>          browser viewport (default the repo's 1568x775)
  --settle <ms>             wait after a teleport before measuring (default 8000)
  --keep-hud                do not hide the HUD (default: only the world canvas is visible)
  --skip-ab | --skip-cost   run only one of the two phases
  --no-gpu                  SwiftShader instead of the real GPU (no GPU timer, frame times are not comparable)
  --attach [endpoint]       attach to a running Chrome over CDP (game-session); on the DreamWeave edition AC_DW_FILES_DIR (+ AC_DW_FILES_DIR_BROWSER)
                            feeds the first-run screen over raw CDP
  -h, --help                this text

Exit: 0 ok; 1 error; 2 usage; 3 --expect failed; 75 / 78 account held / account not staff (tools/lib/account-lock.ts).`;

export class UsageError extends Error {}

const num = (flag: string, v: string | undefined, min: number, max: number, int = false): number => {
  const n = Number(v);
  if (v === undefined || v === '' || !Number.isFinite(n) || n < min || n > max || (int && !Number.isInteger(n))) {
    throw new UsageError(`${flag} needs ${int ? 'an integer' : 'a number'} in ${min}..${max}, got '${v ?? ''}'`);
  }
  return n;
};

export function parseArgs(argv: string[], nowIso: string = new Date().toISOString()): Options {
  const o: Options = {
    label: `gfx-ab-${nowIso.replace(/[:.]/g, '-').replace(/Z$/, 'Z')}`,
    frames: 300, rounds: 3, presets: [...ALL_PRESETS], costVariants: null, scenes: SCENES.map((s) => s.name),
    expect: null, png: false, identicalMaxDiff: 2, identicalPct: 99.9,
    throttle: null, scale: null, viewport: null, settleMs: 8000,
    keepHud: false, skipAb: false, skipCost: false, gpu: true, help: false,
  };
  let sceneList: string[] | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = (): string => { const v = argv[++i]; if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} needs a value`); return v; };
    switch (a) {
      case '-h': case '--help': o.help = true; break;
      case '--label': {
        o.label = val();
        if (!/^[A-Za-z0-9._-]+$/.test(o.label)) throw new UsageError(`--label may hold only letters, digits, . _ - (got '${o.label}')`);
        break;
      }
      case '--expect': {
        const name = val();
        if (!EXPECT_NAMES.includes(name)) throw new UsageError(`--expect: unknown table '${name}' (known: ${EXPECT_NAMES.join(', ')})`);
        if (o.expect !== null && o.expect !== name) throw new UsageError(`--expect ${name} conflicts with --expect ${o.expect}`);
        o.expect = name;
        break;
      }
      case '--expect-identical':
        if (o.expect !== null && o.expect !== 'identical') throw new UsageError(`--expect-identical conflicts with --expect ${o.expect}`);
        o.expect = 'identical';
        break;
      case '--png': o.png = true; break;
      case '--identical-max-diff': o.identicalMaxDiff = num(a, val(), 0, 255); break;
      case '--identical-pct': o.identicalPct = num(a, val(), 0, 100); break;
      case '--frames': o.frames = num(a, val(), 10, 100000, true); break;
      case '--rounds': o.rounds = num(a, val(), 1, 20, true); break;
      case '--throttle': o.throttle = num(a, val(), 1, 50); break;
      case '--scale': o.scale = num(a, val(), 0.25, 1); break;
      case '--settle': o.settleMs = num(a, val(), 0, 120000, true); break;
      case '--viewport': {
        const m = /^(\d+)x(\d+)$/.exec(val());
        if (!m) throw new UsageError('--viewport needs WIDTHxHEIGHT, e.g. 1600x900');
        o.viewport = { width: Number(m[1]), height: Number(m[2]) };
        break;
      }
      case '--presets': {
        const list = val().split(',').map((s) => s.trim()).filter(Boolean);
        const bad = list.filter((p) => !(ALL_PRESETS as readonly string[]).includes(p));
        if (bad.length || !list.length) throw new UsageError(`--presets: unknown preset '${bad.join(',')}' (known: ${ALL_PRESETS.join(',')})`);
        o.presets = ALL_PRESETS.filter((p) => p === 'classic' || list.includes(p));
        break;
      }
      case '--cost-variants': {
        const list = val().split(',').map((s) => s.trim()).filter(Boolean);
        if (!list.length) throw new UsageError('--cost-variants needs at least one capture');
        for (const c of list) {
          if (c === 'classic@end') throw new UsageError('--cost-variants: classic@end is an A/B capture only');
          try { variantSpec(c); } catch (e) { throw new UsageError(`--cost-variants: ${(e as Error).message}`); }
        }
        o.costVariants = ['classic', ...list.filter((c) => c !== 'classic')];
        break;
      }
      case '--scenes': {
        const list = val().split(',').map((s) => s.trim()).filter(Boolean);
        if (!list.length) throw new UsageError('--scenes needs at least one scene name');
        sceneList = list;
        break;
      }
      case '--keep-hud': o.keepHud = true; break;
      case '--skip-ab': o.skipAb = true; break;
      case '--skip-cost': o.skipCost = true; break;
      case '--no-gpu': o.gpu = false; break;
      case '--gpu': break;
      case '--attach': if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) i++; break; // read by game-session's sessionArgs
      default: throw new UsageError(`unknown option '${a}'`);
    }
  }
  if (o.skipAb && o.skipCost) throw new UsageError('--skip-ab and --skip-cost together leave nothing to run');
  if (o.expect && o.skipAb) throw new UsageError(`--expect ${o.expect} needs the pixel A/B (drop --skip-ab)`);
  if (o.png && o.skipAb) throw new UsageError('--png writes the A/B frames (drop --skip-ab)');
  // The scene list is known only now: the --expect table may add scenes of its own.
  const known = runScenes(o.expect).map((s) => s.name);
  if (sceneList) {
    const bad = sceneList.filter((n) => !known.includes(n));
    if (bad.length) throw new UsageError(`--scenes: unknown scene '${bad.join(',')}' (known${o.expect ? ` for --expect ${o.expect}` : ''}: ${known.join(',')})`);
    o.scenes = known.filter((n) => sceneList!.includes(n));
  } else o.scenes = known;
  return o;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Capture variants and expectation rows

/**
 * What one capture sets: the preset, the FULL effect vector (an override cannot be cleared, so every variant restates all of it),
 * and the debug switches (`__ac.gfxDebug.set(name, on)`; the names are the keys of DEBUG_DEFAULTS). A variant lists only the switches it
 * moves; the page puts every switch it touched back to its default when the next variant (or the end of the run) comes.
 */
export interface VariantSpec {
  preset: GfxPreset; effects: GfxEffects;
  debug: Record<string, boolean>;
  /**
   * Set only by a shed variant (`fx:high-shed`): the CHOSEN preset. The page chooses it with every override cleared, then sheds one
   * step at a time until `preset` is the active one, so `chosenEffects` stay the chosen preset's (its programs compile) while `effects`
   * are the lower active preset's. No full effect vector is applied: an override would change `chosenEffects` too.
   */
  chosen?: GfxPreset;
  /** With `chosen`: the effects the chosen preset compiles (the page checks `chosenEffects` equals them, so a leftover override cannot hide). */
  chosenEffects?: GfxEffects;
}

/** The value each known debug switch has when no variant touches it. A switch a variant sets must be listed here (it is what a reset restores). */
export const DEBUG_DEFAULTS: Readonly<Record<string, boolean>> = Object.freeze({
  forceRawLight: false, weaponLights: true, forceDirect: false, shadowAlphaCasters: true, veilProbe: false, veilProbeStars: false, cloudsProbe: false, skydetailProbe: false, waterProbe: false,
  luminousClassicCeiling: true, bloomInputCap: true, foliageAA: true, foliageAABlend: false,
  foliageAACentered: true, foliageAAMips: true,
});

const EFFECT_NAMES = Object.keys(NO_EFFECTS) as Array<keyof GfxEffects>;

/**
 * 'classic' and 'classic@end': Classic, every effect off. A preset ('low' | 'medium' | 'high'): the preset and exactly its effects.
 * 'fx:<effect>': the 'high' preset with only that effect on; 'fx:none': 'high' with every effect off; and the debug variants, each on
 * 'high':
 *   fx:raw             no effects, debug forceRawLight (the scaffold's raw-light branch; it must still equal Classic)
 *   fx:direct          no effects, debug forceDirect (the direct-light share compiled and on, no step contributing; must equal Classic)
 *   fx:lights-static   fx:lights with debug weaponLights off (the outdoor statics alone)
 *   fx:shadows-opaque  only shadows, debug shadowAlphaCasters off (alpha-tested casters render opaque)
 *   fx:sky-probe       only sky, debug veilProbe on (the Veil's sky sphere draws flat magenta: its output reaches the frame or not)
 *   fx:sky-probe-stars only sky, debug veilProbeStars on (every star fragment draws flat magenta: the stars reach the frame or not)
 *   fx:clouds-probe    only clouds, debug cloudsProbe on (every patched cloud fragment draws flat magenta: the patch reaches the frame or not)
 *   fx:skydetail-probe only skydetail, debug skydetailProbe on (every patched dome and moon-disc fragment draws flat magenta)
 *   fx:water-probe     only water, debug waterProbe on (every patched water fragment draws flat magenta: the patch reaches the frame or not)
 *   fx:high-shed       High chosen, then one shed: active Medium (its effects), chosen High (its programs compiled); no debug switch.
 *                      Its row against `medium` proves a shed High frame equals Medium (no mirror is drawn while shed)
 * Any of these may carry `+<switch>=0|1` modifiers (a DEBUG_DEFAULTS key each): `high+bloomInputCap=0`.
 * Throws on anything else.
 */
export function variantSpec(c: GfxCapture | string): VariantSpec {
  // '<capture>+<switch>=<0|1>[+...]': the capture with debug switches moved (each must be a DEBUG_DEFAULTS key).
  // e.g. 'high+luminousClassicCeiling=0+bloomInputCap=0' is High as it looked before the portal-glow fix.
  if (typeof c === 'string' && c.includes('+')) {
    const [base, ...mods] = c.split('+');
    const spec = variantSpec(base);
    for (const m of mods) {
      const mm = /^([a-z][A-Za-z0-9]*)=([01])$/.exec(m);
      if (!mm || !(mm[1] in DEBUG_DEFAULTS)) throw new Error(`unknown capture modifier '${m}' in '${c}' (+<switch>=0|1, switches: ${Object.keys(DEBUG_DEFAULTS).join(', ')})`);
      spec.debug[mm[1]] = mm[2] === '1';
    }
    return spec;
  }
  const none = (): GfxEffects => ({ ...NO_EFFECTS });
  if (c === 'classic' || c === 'classic@end') return { preset: 'classic', effects: none(), debug: {} };
  if (c === 'low' || c === 'medium' || c === 'high') return { preset: c, effects: { ...presetEffects(c) }, debug: {} };
  if (c === 'fx:none') return { preset: 'high', effects: none(), debug: {} };
  if (c === 'fx:raw') return { preset: 'high', effects: none(), debug: { forceRawLight: true } };
  if (c === 'fx:direct') return { preset: 'high', effects: none(), debug: { forceDirect: true } };
  if (c === 'fx:lights-static') return { preset: 'high', effects: { ...NO_EFFECTS, lights: true }, debug: { weaponLights: false } };
  if (c === 'fx:shadows-opaque') return { preset: 'high', effects: { ...NO_EFFECTS, shadows: true }, debug: { shadowAlphaCasters: false } };
  if (c === 'fx:sky-probe') return { preset: 'high', effects: { ...NO_EFFECTS, sky: true }, debug: { veilProbe: true } };
  if (c === 'fx:sky-probe-stars') return { preset: 'high', effects: { ...NO_EFFECTS, sky: true }, debug: { veilProbeStars: true } };
  if (c === 'fx:clouds-probe') return { preset: 'high', effects: { ...NO_EFFECTS, clouds: true }, debug: { cloudsProbe: true } };
  if (c === 'fx:skydetail-probe') return { preset: 'high', effects: { ...NO_EFFECTS, skydetail: true }, debug: { skydetailProbe: true } };
  if (c === 'fx:water-probe') return { preset: 'high', effects: { ...NO_EFFECTS, water: true }, debug: { waterProbe: true } };
  if (c === 'fx:high-shed') return { preset: 'medium', effects: { ...presetEffects('medium') }, debug: {}, chosen: 'high', chosenEffects: { ...presetEffects('high') } };
  if (typeof c === 'string' && c.startsWith('fx:')) {
    const e = c.slice(3) as keyof GfxEffects;
    if (!EFFECT_NAMES.includes(e)) throw new Error(`unknown capture '${c}' (effects: ${EFFECT_NAMES.join(', ')})`);
    return { preset: 'high', effects: { ...NO_EFFECTS, [e]: true }, debug: {} };
  }
  throw new Error(`unknown capture '${String(c)}' (a preset, fx:<effect>, fx:none, fx:raw, fx:direct, fx:lights-static, fx:shadows-opaque, fx:sky-probe, fx:sky-probe-stars, fx:clouds-probe, fx:skydetail-probe, fx:water-probe, fx:high-shed or classic@end)`);
}

/**
 * Page-side: set one variant (preset plus the full effect vector, never persisted, plus the debug switches) and fail loudly when it did
 * not take. Shipped into the page as source, so it names nothing from this module (the defaults come in as an argument). A debug switch
 * the page cannot set is an ERROR, never a silent skip: the variant would measure something else. A switch goes through
 * `gfxDebug.set(name, on)`; only when `set` is absent (a build older than the Wave C seam) does it fall back to the old named function
 * of the same name (forceRawLight, weaponLights), and any other name then throws. A `set` that answers false refused the name.
 * Switches an earlier variant set and this one does not mention go back to their default first.
 */
export const APPLY_VARIANT_JS = `const setSwitch = (name, on) => {
    const dbg = window.__ac && window.__ac.gfxDebug;
    if (dbg && typeof dbg.set === 'function') {
      if (dbg.set(name, on) !== true) throw new Error('gfxDebug.set refused the debug switch ' + name + ' (it must answer true; this build does not know it)');
    } else if (dbg && (name === 'forceRawLight' || name === 'weaponLights') && typeof dbg[name] === 'function') dbg[name](on);
    else throw new Error('the variant needs the debug switch ' + name + ': window.__ac.gfxDebug.set is missing' + (dbg ? '' : ' (no window.__ac.gfxDebug at all)') + ', and ' + name + ' has no older named function');
};
/* Puts every switch a variant set back to its default. Tries them all; rethrows the first failure after the last attempt. */
const resetDebug = (defaults) => {
  const touched = window.__gfxabDebug || (window.__gfxabDebug = {});
  let first = null;
  for (const name of Object.keys(touched)) {
    try { if (!(name in defaults)) throw new Error('no default known for debug switch ' + name); setSwitch(name, defaults[name]); delete touched[name]; }
    catch (e) { if (!first) first = e; }
  }
  if (first) throw first;
};
const applyVariant = (gfx, spec, defaults) => {
  const touched = window.__gfxabDebug || (window.__gfxabDebug = {});
  const want = spec.debug || {};
  for (const name of Object.keys(touched)) {
    if (name in want) continue;
    if (!(name in defaults)) throw new Error('no default known for debug switch ' + name);
    setSwitch(name, defaults[name]);
    delete touched[name];
  }
  for (const name of Object.keys(want)) {
    if (!(name in defaults)) throw new Error('no default known for debug switch ' + name);
    setSwitch(name, want[name]);
    touched[name] = true;
  }
  if (spec.chosen) {
    // A shed variant: choose with the overrides cleared, then shed down to the wanted active preset (no effect vector: see VariantSpec.chosen).
    gfx.setPreset(spec.chosen, { persist: false, clearOverrides: true });
    for (let i = 0; i < 4 && gfx.get().active !== spec.preset; i++) if (!gfx.shed()) break;
    const sh = gfx.get();
    if (sh.chosen !== spec.chosen) throw new Error('chosen preset ' + spec.chosen + ' did not take: ' + JSON.stringify(sh));
    for (const k of Object.keys(sh.chosenEffects)) if (!!sh.chosenEffects[k] !== !!spec.chosenEffects[k]) throw new Error('chosen effect ' + k + ' is ' + sh.chosenEffects[k]);
  } else {
    gfx.setPreset(spec.preset, { persist: false });
    gfx.setEffects(spec.effects, { persist: false });
  }
  const st = gfx.get();
  if (st.active !== spec.preset) throw new Error('preset ' + spec.preset + ' did not become active: ' + JSON.stringify(st));
  for (const k of Object.keys(spec.effects)) if (!!st.effects[k] !== spec.effects[k]) throw new Error('effect ' + k + ' is ' + st.effects[k] + ', wanted ' + spec.effects[k] + ' (preset ' + spec.preset + ')');
};`;

/**
 * Page-side, the end of a capture task (`gfx` and `defaults` in scope, APPLY_VARIANT_JS spliced before it): the switch reset and the
 * return to Classic are SEPARATE attempts, so a switch that fails to reset cannot leave the page on High.
 */
export const RESTORE_CLASSIC_JS = `try { resetDebug(defaults); } catch (_) {}
  try { gfx.setPreset('classic', { persist: false }); gfx.setEffects(${JSON.stringify(NO_EFFECTS)}, { persist: false }); } catch (_) {}`;

/** Page expression: apply one variant and answer the active preset. */
export const variantJs = (spec: VariantSpec): string => `(() => { ${APPLY_VARIANT_JS} applyVariant(window.__ac.gfx, ${JSON.stringify(spec)}, ${JSON.stringify(DEBUG_DEFAULTS)}); return window.__ac.gfx.get().active; })()`;

/**
 * Page expression for the cost phase: apply one variant, then time the FIRST sm.render() after the switch (CPU ms, no GPU wait: it
 * stands in for the compile time of whatever programs the variant needs). Answers { active, warmMs }.
 */
export const warmVariantJs = (spec: VariantSpec): string => `(() => { ${APPLY_VARIANT_JS}
  applyVariant(window.__ac.gfx, ${JSON.stringify(spec)}, ${JSON.stringify(DEBUG_DEFAULTS)});
  const t0 = performance.now(); window.__ac.sceneManager.render(); const warmMs = performance.now() - t0;
  return { active: window.__ac.gfx.get().active, warmMs };
})()`;

/** Page expression: gfxDebug.info().shadows, or null when this build has no info(). Read after the variant has rendered for a while. */
export const SHADOW_INFO_JS = `(() => { const d = window.__ac && window.__ac.gfxDebug; if (!d || typeof d.info !== 'function') return null; const i = d.info(); return i && i.shadows !== undefined ? i.shadows : null; })()`;

/**
 * Page-side, spliced into the capture task: `aimCamera(look)` points the world camera along a SceneLook (AC frame x east, y north, z up
 * -> three x, z, y) with that horizontal field of view and returns the restore function. `look` null aims nothing.
 */
export const AIM_CAMERA_JS = `const aimCamera = (cam, look, w, h) => {
  if (!look) return () => {};
  const q = cam.quaternion.clone(), fov = cam.fov, up = cam.up.clone();
  const restore = () => { cam.quaternion.copy(q); cam.up.copy(up); cam.fov = fov; cam.updateProjectionMatrix(); cam.updateMatrixWorld(true); };
  try {
    const D = Math.PI / 180, a = look.az * D, b = look.alt * D;
    cam.fov = 2 * Math.atan(Math.tan(look.hfov * D / 2) * h / w) / D;
    cam.updateProjectionMatrix();
    cam.up.set(0, 1, 0);
    cam.lookAt(cam.position.x + Math.sin(a) * Math.cos(b), cam.position.y + Math.sin(b), cam.position.z + Math.cos(a) * Math.cos(b));
    cam.updateMatrixWorld(true);
  } catch (e) { restore(); throw e; } // a half-aimed camera is put back before the error leaves
  return restore;
};`;

/**
 * Page expression for the warm-until-ready step: render one frame, then true when no `gfxDebug.info()` report says `pending: true`
 * (a feature building asynchronously, e.g. the Veil's bake). A build without the debug tools has nothing pending.
 */
export const WARM_PENDING_JS = `(() => {
  const ac = window.__ac; ac.sceneManager.render();
  const d = ac.gfxDebug; if (!d || typeof d.info !== 'function') return true;
  const i = d.info(); return !Object.keys(i).some((k) => i[k] !== null && typeof i[k] === 'object' && i[k].pending === true);
})()`;

/** A table row with its defaults applied. */
export interface PlanRow { table: string; scene: GfxSceneSel; a: GfxCapture; b: GfxCapture; expect: GfxExpectation; minPctOver?: number; note?: string }

const CONTROL_ROW: PlanRow = { table: 'control', scene: '*', a: 'classic', b: 'classic', expect: 'identical', note: 'the capture itself is stable' };

/** The rows and extra scenes one `--expect` value (or none) asks for. */
export function planFor(expect: string | null, presets: readonly GfxPreset[]): { rows: PlanRow[]; scenes: SceneDef[] } {
  const others = presets.filter((p) => p !== 'classic');
  if (expect === null) return { rows: [CONTROL_ROW, ...others.map((p): PlanRow => ({ table: 'presets', scene: '*', a: 'classic', b: p, expect: 'any' }))], scenes: [] };
  if (expect === 'identical') return { rows: [CONTROL_ROW, ...others.map((p): PlanRow => ({ table: 'identical', scene: '*', a: 'classic', b: p, expect: 'identical', note: 'no effect may change the picture' }))], scenes: [] };
  if (!(expect in EXPECT_TABLES)) throw new UsageError(`unknown expectation table '${expect}'`);
  const r = resolveExpect(expect as keyof typeof EXPECT_TABLES);
  return { rows: r.rows.map((x): PlanRow => ({ ...x, a: x.a ?? 'classic' })), scenes: r.scenes };
}

/** SCENES plus the scenes the table adds, in that order. */
export function runScenes(expect: string | null): SceneDef[] {
  return [...SCENES, ...planFor(expect, ALL_PRESETS).scenes];
}

/** The rows that apply to one scene. */
export function rowsForScene(rows: readonly PlanRow[], scene: string): PlanRow[] {
  return rows.filter((r) => r.scene === '*' || r.scene === scene);
}

/**
 * The distinct captures a scene needs, in the order to take them: 'classic' first, 'classic@end' last (it must come after every other
 * variant ran, which is the point of it), the rest in first-appearance order. Throws on an unknown capture. Pure.
 */
export function captureOrder(rows: readonly PlanRow[]): GfxCapture[] {
  const seen: GfxCapture[] = [];
  for (const r of rows) for (const c of [r.a, r.b]) { variantSpec(c); if (!seen.includes(c)) seen.push(c); }
  const mid = seen.filter((c) => c !== 'classic' && c !== 'classic@end');
  return [...(seen.includes('classic') ? ['classic' as const] : []), ...mid, ...(seen.includes('classic@end') ? ['classic@end' as const] : [])];
}

/** File-name stem for a capture ('fx:ao' -> 'fx-ao', 'classic@end' -> 'classic-end'). */
export const captureFileStem = (c: string): string => c.replace(/[^A-Za-z0-9._-]+/g, '-');

export interface RowResult {
  table: string;
  a: GfxCapture;
  b: GfxCapture;
  expect: GfxExpectation;
  minPctOver?: number;
  note?: string;
  maxDiff: number;
  meanAbsDiff: number;
  /** Percent of pixels differing by more than `tol`. */
  pctOver: number;
  tol: number;
  pixels: number;
  pass: boolean;
  reason: string;
  /** Under --png: the A and B frames, relative to the report directory. */
  aFile?: string;
  bFile?: string;
}

/**
 * One row's verdict. identical: at least `pctWithin` percent of pixels within the tolerance. differs: at least `minPctOver` percent of
 * pixels over the tolerance (a missing or non-positive minPctOver means any pixel over it). any: always passes; the numbers are the report.
 */
export function rowVerdict(row: PlanRow, s: PixelDiffStats, c: IdenticalCriteria): RowResult {
  const base = { table: row.table, a: row.a, b: row.b, expect: row.expect, ...(row.minPctOver !== undefined ? { minPctOver: row.minPctOver } : {}), ...(row.note ? { note: row.note } : {}) };
  const stats = { maxDiff: s.maxDiff, meanAbsDiff: s.meanAbsDiff, tol: c.maxDiff, pixels: s.pixels };
  const over = pctOver(s, c.maxDiff);
  if (row.expect === 'identical') {
    const v = identicalVerdict(s, c);
    return { ...base, ...stats, pctOver: over, pass: v.pass, reason: v.reason };
  }
  if (row.expect === 'differs') {
    const need = row.minPctOver !== undefined && row.minPctOver > 0 ? row.minPctOver : null;
    const pass = s.pixels > 0 && (need === null ? over > 0 : over + 1e-9 >= need);
    const want = need === null ? 'any pixel over' : `at least ${need}% over`;
    return { ...base, ...stats, pctOver: over, pass, reason: s.pixels === 0 ? 'no pixels compared' : `${over.toFixed(3)}% of pixels over ${c.maxDiff}/255 (need ${want}), max diff ${s.maxDiff}/255` };
  }
  return { ...base, ...stats, pctOver: over, pass: true, reason: `informational: ${over.toFixed(3)}% over ${c.maxDiff}/255, max diff ${s.maxDiff}/255` };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Pixel diff

export interface PixelDiffStats {
  /** Pixels compared. */
  pixels: number;
  /** Largest per-channel absolute difference (RGB), 0-255. */
  maxDiff: number;
  /** Mean absolute difference over all RGB channel values, in 0-255 units. */
  meanAbsDiff: number;
  /** hist[d] = number of pixels whose largest RGB channel difference is d. Length 256. */
  hist: number[];
}

/**
 * RGBA byte buffers of the same size -> difference statistics (alpha ignored). SELF-CONTAINED ON PURPOSE: tools/gfx-ab.ts ships this
 * function's source into the page (so the two 5 MB buffers never cross the CDP pipe), which means it may touch no import and no outer
 * name. The selftest runs it in a bare vm context to hold that line.
 */
export function pixelDiffStats(a: ArrayLike<number>, b: ArrayLike<number>): PixelDiffStats {
  if (a.length !== b.length) throw new Error('pixel buffers differ in length: ' + a.length + ' vs ' + b.length);
  const hist = new Array(256).fill(0);
  let maxDiff = 0;
  let sum = 0;
  for (let i = 0; i + 3 < a.length; i += 4) {
    let d = 0;
    for (let k = 0; k < 3; k++) {
      let c = a[i + k] - b[i + k];
      if (c < 0) c = -c;
      sum += c;
      if (c > d) d = c;
    }
    hist[d]++;
    if (d > maxDiff) maxDiff = d;
  }
  const pixels = Math.floor(a.length / 4);
  return { pixels, maxDiff, meanAbsDiff: pixels ? sum / (pixels * 3) : 0, hist };
}

/** Percent of pixels whose largest channel difference is MORE than `tol`. */
export function pctOver(s: PixelDiffStats, tol: number): number {
  if (!s.pixels) return 0;
  let over = 0;
  for (let d = Math.floor(tol) + 1; d < s.hist.length; d++) over += s.hist[d];
  return (over / s.pixels) * 100;
}

export interface IdenticalCriteria { maxDiff: number; pctWithin: number }

export interface Verdict { pass: boolean; pctOver: number; reason: string }

/** "Identical to Classic": at least `pctWithin` percent of pixels within `maxDiff` per channel. */
export function identicalVerdict(s: PixelDiffStats, c: IdenticalCriteria): Verdict {
  const over = pctOver(s, c.maxDiff);
  const within = 100 - over;
  // Compare with a tiny epsilon: 100 - 0.1 is 99.9 only up to float noise.
  const pass = s.pixels > 0 && within + 1e-9 >= c.pctWithin;
  return {
    pass,
    pctOver: over,
    reason: s.pixels === 0
      ? 'no pixels compared'
      : `${within.toFixed(3)}% of pixels within ${c.maxDiff}/255 (need ${c.pctWithin}%), max diff ${s.maxDiff}/255`,
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Frame-cost statistics

/** Nearest-rank percentile (p in 0..100) of unsorted values; null for none. Same rank rule as perf-measure-lib's p95. */
export function percentile(values: readonly number[], p: number): number | null {
  const v = values.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!v.length) return null;
  const rank = Math.max(1, Math.ceil((p / 100) * v.length));
  return v[Math.min(v.length, rank) - 1];
}

/** Median that averages the middle pair (what a reader means by "median"), null for none. */
export function median(values: readonly number[]): number | null {
  const v = values.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!v.length) return null;
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

export interface Summary { n: number; median: number; p95: number; mean: number }

export function summarize(values: readonly number[]): Summary | null {
  const v = values.filter((x) => Number.isFinite(x));
  if (!v.length) return null;
  return { n: v.length, median: median(v)!, p95: percentile(v, 95)!, mean: v.reduce((s, x) => s + x, 0) / v.length };
}

export interface CostSample {
  /** requestAnimationFrame interval, ms (vsync-bound: a floor, not the cost). */
  frameMs: number[];
  /** Sum of the SceneManager.render() CPU time (world draw plus every pipeline pass) in each frame, ms. */
  renderCpuMs: number[];
  /** GPU time of the world renders per frame, ms (empty when the timer extension is missing). */
  gpuMs: number[];
  /**
   * Saturated GPU time per render, ms: a batch of back-to-back renders (no vsync wait) under one timer query, divided by the batch
   * size. The GPU stays busy, so its clock stays up: in a light scene the per-frame `gpuMs` mostly measures the clock the GPU idled
   * down to, and swings 3x between runs for the same work. Absent in older reports.
   */
  busyGpuMs?: number[];
  /** CPU ms of the first render after the variant switch (compile time stand-in; one value per round). Absent in older reports. */
  warmMs?: number;
  /** `gfxDebug.info().shadows` read after the run (draw calls and triangles per cascade); absent when the build has no info(). */
  shadowInfo?: unknown;
}

export interface CostSummary {
  frames: number;
  gpuTimer: boolean;
  frameMs: Summary | null;
  renderCpuMs: Summary | null;
  gpuMs: Summary | null;
  /** See CostSample.busyGpuMs; null when not measured. */
  busyGpuMs?: Summary | null;
  /** See CostSample.warmMs, over the rounds. Round 1 is the cold one (later rounds find the programs cached); null when not measured. */
  warmMs?: Summary | null;
  /**
   * The warm render of ROUND 1 alone, ms: the only one that compiles (later rounds find the programs cached, so the `warmMs` median is a
   * cached-program render). The plan's "at most 1.3x Medium" warm budget applies to THIS, not to `warmMs`. Null when not measured.
   */
  warmColdMs?: number | null;
  /** The last shadowInfo any round read; absent when none did. */
  shadowInfo?: unknown;
}

export function costSummary(rounds: readonly CostSample[]): CostSummary {
  const cat = (pick: (r: CostSample) => number[]) => rounds.flatMap(pick);
  const frameMs = cat((r) => r.frameMs);
  const gpu = cat((r) => r.gpuMs);
  const shadowInfo = [...rounds].reverse().find((r) => r.shadowInfo !== undefined && r.shadowInfo !== null)?.shadowInfo;
  return {
    frames: frameMs.length,
    gpuTimer: gpu.length > 0,
    frameMs: summarize(frameMs),
    renderCpuMs: summarize(cat((r) => r.renderCpuMs)),
    gpuMs: summarize(gpu),
    busyGpuMs: summarize(cat((r) => r.busyGpuMs ?? [])),
    warmMs: summarize(rounds.flatMap((r) => (r.warmMs === undefined ? [] : [r.warmMs]))),
    warmColdMs: rounds[0]?.warmMs ?? null,
    ...(shadowInfo !== undefined ? { shadowInfo } : {}),
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Report

export interface SceneReport {
  name: string;
  teleport: string;
  timeOfDay: number;
  /** One result per expectation row that applies to the scene. Empty with --skip-ab. */
  rows: RowResult[];
  cost: Record<string, CostSummary>;
}

export interface Report {
  tool: 'gfx-ab';
  /** Bump when the shape changes. */
  schema: 2;
  label: string;
  utc: string;
  /** Page origin only: AC_URL carries the account password, which never goes into a report. */
  origin: string;
  renderer: string;
  viewport: { width: number; height: number };
  devicePixelRatio: number;
  options: {
    frames: number; rounds: number; presets: string[]; throttle: number | null; scale: number | null;
    expect: string | null; identicalMaxDiff: number; identicalPct: number; hudHidden: boolean; png: boolean;
  };
  /** Pixel ratio actually in force during the frame-cost phase (null when not pinned). */
  pinnedPixelRatio: number | null;
  scenes: SceneReport[];
  verdict: { expect: string | null; pass: boolean; failures: string[] };
}

/**
 * The overall verdict: every failed row is a failure. A failed control (classic vs classic) is worded as the harness being unstable: the
 * tolerance then cannot discriminate, so a "pass" on any other row would mean nothing.
 */
export function overallVerdict(scenes: readonly SceneReport[], expect: string | null): Report['verdict'] {
  const failures: string[] = [];
  for (const s of scenes) {
    for (const r of s.rows) {
      if (r.pass) continue;
      if (r.a === 'classic' && r.b === 'classic') failures.push(`${s.name}: control (classic vs classic) differs: ${r.reason}; the harness is not stable enough to judge anything else`);
      else failures.push(`${s.name}: ${r.a} vs ${r.b} expected ${r.expect} (${r.table}${r.note ? `: ${r.note}` : ''}): ${r.reason}`);
    }
  }
  return { expect, pass: failures.length === 0, failures };
}

const f = (v: number | null | undefined, d = 2): string => (v === null || v === undefined ? '-' : v.toFixed(d));

export function renderMarkdown(r: Report): string {
  const out: string[] = [];
  out.push(`# gfx-ab ${r.label}`, '');
  out.push(`- renderer: ${r.renderer}; viewport ${r.viewport.width}x${r.viewport.height} @ dpr ${r.devicePixelRatio}`);
  out.push(`- frames ${r.options.frames} over ${r.options.rounds} rounds; throttle ${r.options.throttle ?? 'none'}; scale ${r.options.scale ?? 'none'}${r.pinnedPixelRatio !== null ? ` (pixel ratio ${f(r.pinnedPixelRatio, 3)})` : ''}`);
  const ab = r.scenes.some((s) => s.rows.length > 0);
  if (ab) {
    out.push('', `## Pixel A/B (tolerance ${r.options.identicalMaxDiff}/255; identical needs ${r.options.identicalPct}% of pixels within)`, '');
    out.push('| scene | table | A | B | expect | max diff | mean abs diff | % over tol | verdict |', '|---|---|---|---|---|---:|---:|---:|---|');
    for (const s of r.scenes) {
      for (const x of s.rows) {
        const want = x.expect === 'differs' && x.minPctOver ? `differs (>= ${x.minPctOver}%)` : x.expect;
        out.push(`| ${s.name} | ${x.table} | ${x.a} | ${x.b} | ${want} | ${x.maxDiff} | ${f(x.meanAbsDiff, 4)} | ${f(x.pctOver, 4)} | ${x.expect === 'any' ? 'info' : x.pass ? 'ok' : 'FAIL'} |`);
      }
    }
  }
  const cost = r.scenes.some((s) => Object.keys(s.cost).length > 0);
  if (cost) {
    out.push('', '## Frame cost (median / p95, ms)', '');
    // warmMs and shadowInfo are columns only when some capture measured them (an older build, or a run without shadows, has neither).
    const all = r.scenes.flatMap((s) => Object.values(s.cost));
    const showWarm = all.some((c) => c.warmMs);
    const showCold = all.some((c) => c.warmColdMs !== undefined && c.warmColdMs !== null);
    const showShadow = all.some((c) => c.shadowInfo !== undefined && c.shadowInfo !== null);
    out.push(`| scene | preset | frames | GPU | GPU busy | render CPU | frame interval |${showWarm ? ' warm render CPU |' : ''}${showCold ? ' warm cold (round 1) |' : ''}${showShadow ? ' shadow info |' : ''}`, `|---|---|---:|---:|---:|---:|---:|${showWarm ? '---:|' : ''}${showCold ? '---:|' : ''}${showShadow ? '---|' : ''}`);
    const pair = (s: Summary | null | undefined) => (s ? `${f(s.median)} / ${f(s.p95)}` : '-');
    const shadowCell = (x: unknown) => (x === undefined || x === null ? '-' : `\`${JSON.stringify(x).replace(/\|/g, '/')}\``);
    for (const s of r.scenes) {
      for (const [p, c] of Object.entries(s.cost)) {
        out.push(`| ${s.name} | ${p} | ${c.frames} | ${c.gpuTimer ? pair(c.gpuMs) : 'n/a'} | ${pair(c.busyGpuMs)} | ${pair(c.renderCpuMs)} | ${pair(c.frameMs)} |${showWarm ? ` ${pair(c.warmMs)} |` : ''}${showCold ? ` ${f(c.warmColdMs)} |` : ''}${showShadow ? ` ${shadowCell(c.shadowInfo)} |` : ''}`);
      }
    }
  }
  out.push('', `Verdict: ${r.verdict.pass ? 'PASS' : 'FAIL'}${r.verdict.expect ? ` (--expect ${r.verdict.expect})` : ' (informational: --expect not set)'}`);
  for (const x of r.verdict.failures) out.push(`- ${x}`);
  return out.join('\n');
}
