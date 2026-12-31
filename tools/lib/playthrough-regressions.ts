/**
 * This week's player-reported regressions as play-through steps (Jake, 2026-11-07): each reported bug becomes a
 * step of the first-hour run (tools/ac1999-playthrough.ts), so it can't silently come back.
 *
 *   option-defaults         a fresh profile's era option defaults (BUG.ac1999-environment-detail-default,
 *                           BUG.ac1999-texture-resolution-defaults): 1999 Environment Detail Textures off and the
 *                           texture menus Full; end of retail / Dark Majesty on, Medium / High
 *   pack-scroll-sort        webac#27: scroll the main pack down with the DAT scrollbar, drag one item onto another,
 *                           and the grid still shows the rows it showed (the scroll offset is kept)
 *   pack-bars               webac#25 / #27: a side pack holding items shows its fullness bar; a used kit shows its
 *                           uses bar in the pack and on a toolbar shortcut
 *   toolbar-relog           an item dragged onto toolbar slot 1 is still there after a relog
 *   shield-relog            webac#26: a wielded shield DRAWS the same pose after a relog as right after equipping
 *                           (acDebug.heldPose: the holding frame and every part's applied placement frame), not the
 *                           same requested placement id (1999 shields fall back from 6 to frame 0)
 *   auto-salvage            webac#37 (ACE eras only): a VTank Salvage loot rule takes a Rusted Dirk off a spawned chest
 *                           ("Loot this Container") and the routine puts it into the Ust; never "Kept X unsalvaged"
 *   aetheria-slot-live      webac#47 (end of retail only): with the inventory open the whole time, a public update of our
 *                           own AetheriaBitfield draws the slot, and one that clears it takes the slot away; no relog
 *   camp-route              webac#43: a one-point Circular route camps its spot without "the character hasn't moved"
 *                           in chat (every era)
 *   running-jump-coast      BUG.remote-running-jump-snapback: a running jump with W let go mid-air coasts v / ln 20
 *                           after landing (retail calc_friction @ 0050ee70), not a dead stop
 *   create-character-click  UX.chargen-click-during-texture-load: a Create Character click opens chargen, with
 *                           Please Wait up until it does
 *   death-respawn           BUG.respawn-keeps-combat-stance: die in magic mode, and the body at the lifestone stands in
 *                           peace with no spell bar; magic mode then works again. Needs --admin and --only (ownRun):
 *                           each death adds vitae, so the live gate plays it on accounts of its own (death-<era>)
 *   walk-short              the live gate's smoke (2026-11-07): walk a few metres through the agent's walk and the
 *                           position follows (every era on every fast-tier run; tools/lib/live-gate-scope.ts)
 *
 * Every check reads what the player SEES: the element under the point (elementFromPoint), the meter's drawn fill,
 * the option bullet's art, plus a screenshot; never text alone (memory note "verify UI by what is visible"). The
 * gestures are the real mouse and keyboard (a drag is a press, a move and a release over the cells). A step the
 * world makes impossible skips and says why. `--admin` lets a step spawn what it needs (the era's spawn command,
 * ADMIN_COMMANDS); without it a step uses what the character holds.
 *
 * The pure helpers (scroll and drag picking, the meter, coast and chargen-wait verdicts) are tested in
 * tests/verify-playthrough-regression-steps.ts; the steps run live (the lead runs them).
 */
import type { AgentItem, AgentPackSlots, AgentResult } from '../../packages/renderer/src/agent/types.ts';
import { ALL_MODULES_OFF, type RoutineProfile } from '../../packages/shared/src/routines/index.ts';
import { getObjectName } from '../../packages/shared/src/inventory/objectName.ts';
import { capacityBarFraction, structureBarFraction } from '../../packages/renderer/src/ui/structureBar.ts';
import { type HeldPose, heldPoseDifferences } from '../../packages/renderer/src/models/HeldPose.ts';
import { INVENTORY_KINDS, compassPoint } from '../../packages/renderer/src/agent/format.ts';
import { MotionCommand, MotionStance } from '../../packages/renderer/src/animation/MotionCommands.ts';
import { shortcutDropRefusal1999 } from '../../packages/renderer/src/network/itemShortcutRestore.ts';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { LEDGE_ERAS } from './ledge-drop.ts';
import { type AcquiredEntry, type AcquiredLedger, type EraPlan, type Step, type RefusalSeen, type StepContext, type StepOutcome, VENDOR_BUSY, VENDOR_BUSY_WAIT_MS, adminSpawn, askConfirm, fail, holdPlainCaster, ok, openHeading, settle, skip, walkOutOfBuilding } from './playthrough.ts';

// ── Geometry ────────────────────────────────────────────────────────────────

export interface Point { x: number; y: number }
export interface Rect { x: number; y: number; w: number; h: number }
export const centerOf = (r: Rect): Point => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });
/** `inner` lies wholly inside `outer` (1 px slack for sub-pixel layout). */
export const rectInside = (inner: Rect, outer: Rect): boolean =>
  inner.x >= outer.x - 1 && inner.y >= outer.y - 1 && inner.x + inner.w <= outer.x + outer.w + 1 && inner.y + inner.h <= outer.y + outer.h + 1;

// ── Era admin commands and the items the steps spawn ────────────────────────

/** The chat commands --admin types, per era: the AC1999 server's (ClientCommands.cpp) and ACE's (AdminCommands.cs). */
export interface AdminCommands { spawn: (wcid: number) => string; setHealth: (n: number) => string }

const ACE_ADMIN: AdminCommands = { spawn: (w) => `@ci ${w}`, setHealth: (n) => `@sethealth ${n}` };
export const ADMIN_COMMANDS: Record<string, AdminCommands> = {
  // spawnwcidinv @ ClientCommands.cpp:3147 ("Spawn by wcid into inventory"), sethealth @ :4163.
  'ac1999-retail': { spawn: (w) => `@spawnwcidinv ${w}`, setHealth: (n) => `@sethealth ${n}` },
  // HandleCI (AdminCommands.cs, one object per command), sethealth (DeveloperCommands).
  eor: ACE_ADMIN,
  'classicace-customdm': ACE_ADMIN,
};

/** Weenie classes every era's world has (1999 AC1999-World and ACE-World-16PY both carry them). */
export const REGRESSION_WCIDS = {
  /** Crude Lockpick: not stackable, 50 burden, so thirty fill rows without overloading the character. */
  filler: 511,
  /** Sack: a side pack (12 slots in 1999). */
  sack: 166,
  /** Crude / Handy Healing Kit (Structure 20 of MaxStructure 20). */
  kit: 628,
  /**
   * Round Shield: webac#26's shield shape (Setup 0x02000162, the Metal Round Shield's, in all three worlds) with no
   * spells. The Metal Round Shield (1313) carries a spell book in ACE-World (4) and ClassicACE CustomDM (6), and
   * equipping it drew "Your Arcane Lore is too low to use that item's magic" (we:0x04c9) on the ClassicACE gate
   * character (run 4fb889296, 2026-12-02); 93 has no spell book in any era's data (checked: ace_world,
   * ace_world_customdm, AC1999-World 00093 Round Shield.sql).
   */
  shield: 93,
  /** Dagger (ItemType 0x1, ValidLocations MeleeWeapon 0x100000): a one-handed weapon the shield can go beside (both ACE worlds). */
  oneHanded: 314,
} as const;

/** What the admin commands answer (spawn notices, a refusal for a bad wcid): expected chatter, not the client's refusals. */
export const ADMIN_CHATTER = /spawn|creat|couldn't find|can't be spawned|stacksize|health|must be below/i;

// ── Option defaults ────────────────────────────────────────────────────────

export interface OptionExpectation {
  /** The Config row's data-option-key. */
  key: string;
  kind: 'toggle' | 'menu';
  /** A toggle's expected state. */
  on?: boolean;
  /** A menu's expected label (case-insensitive). */
  label?: string;
  /** Only where the era draws the row (Landscape Detail Textures needs a see-through region texture). */
  optional?: boolean;
  why: string;
}

/** The era's fresh-profile defaults of the options the week's reports were about. */
export function optionDefaultsFor(era: EraPlan): OptionExpectation[] {
  if (era.key === 'ac1999-retail') {
    return [
      { key: 'buildingDetailTextures', kind: 'toggle', on: false, why: '1999 World_InitWorldEntry @ 0x0040d441 → 0x0042c236 zeroes the detail flags' },
      { key: 'landscapeTextureDetail', kind: 'menu', label: 'Full', why: '1999 texture-resolution globals are .bss: item 0, Full' },
      { key: 'environmentTextureDetail', kind: 'menu', label: 'Full', why: '1999 texture-resolution globals are .bss: item 0, Full' },
      { key: 'landscapeDetailTextures', kind: 'toggle', on: false, optional: true, why: '1999 Performance panel "Detail Texture: Landscape" starts off (0x42c236)' },
    ];
  }
  return [
    { key: 'buildingDetailTextures', kind: 'toggle', on: true, why: 'gmConfigUI::InitOptions SetDefaultValue(1) (Render_BuildingDetailTextures)' },
    { key: 'landscapeTextureDetail', kind: 'menu', label: 'Medium', why: 'Render_LandscapeTextureDetail SetDefaultValue(2) = Medium' },
    { key: 'environmentTextureDetail', kind: 'menu', label: 'High', why: 'Render_EnvironmentTextureDetail SetDefaultValue(1) = High' },
    { key: 'landscapeDetailTextures', kind: 'toggle', on: false, optional: true, why: 'the classic eras\' Landscape Detail Textures row starts off (webac#23)' },
  ];
}

/** One Config row as the page drew it (OPTION_ROWS_JS). */
export interface OptionRowSeen {
  key: string;
  present: boolean;
  kind?: 'toggle' | 'menu';
  /** The element under the row's control is the row's own (nothing covers it). */
  visible?: boolean;
  /** A toggle's data-option-on. */
  on?: boolean;
  /** A toggle bullet's drawn art: the ON circle 0x06004d17, the OFF one 0x06004d15, or neither. */
  art?: 'on' | 'off' | 'other' | 'none';
  /** A menu plate's drawn label (data-option-value). */
  value?: string | null;
}

/** Problems with the rows against the era's defaults; empty = they match. */
export function judgeOptionDefaults(want: OptionExpectation[], seen: OptionRowSeen[]): string[] {
  const out: string[] = [];
  for (const w of want) {
    const r = seen.find((s) => s.key === w.key);
    if (!r || !r.present) { if (!w.optional) out.push(`${w.key}: no row on the Config page`); continue; }
    if (r.visible === false) out.push(`${w.key}: the row is covered (the element under it is not the row's)`);
    if (w.kind === 'toggle') {
      if (r.on !== w.on) out.push(`${w.key}: ${r.on ? 'on' : 'off'}, the era's default is ${w.on ? 'on' : 'off'} (${w.why})`);
      const want2 = w.on ? 'on' : 'off';
      if (r.art && r.art !== 'none' && r.art !== want2) out.push(`${w.key}: the bullet draws the ${r.art} art, not ${want2}`);
    } else if ((r.value ?? '').trim().toLowerCase() !== (w.label ?? '').toLowerCase()) {
      out.push(`${w.key}: shows "${r.value ?? '(nothing)'}", the era's default is "${w.label}" (${w.why})`);
    }
  }
  return out;
}

// ── The pack grid ──────────────────────────────────────────────────────────

/** One grid cell as drawn: its index in the grid, the object in it (0 = empty), its box on the screen. */
export interface GridCell { i: number; guid: number; rect: Rect; structureFill?: number | null; structureShown?: boolean; covered?: boolean }

/** The open pack's grid (GRID_JS): its scroll state, viewport box, the scrollbar's buttons and every cell. */
export interface GridState {
  cols: number;
  /** One row in CSS px of the list (32). */
  rowPx: number;
  clientHeight: number;
  scrollTop: number;
  maxScroll: number;
  viewport: Rect;
  down: Rect | null;
  up: Rect | null;
  cells: GridCell[];
  /** The grid index of the cell under the middle of the viewport's bottom row (elementFromPoint), or -1. */
  bottomHit: number;
}

export const rowOf = (index: number, cols: number): number => Math.floor(index / cols);

/** The rows the list shows whole. */
export const visibleRowsOf = (clientHeight: number, rowPx: number): number => Math.max(1, Math.floor(clientHeight / rowPx));

/**
 * Items to add before the scroll check means anything: the last item must sit two rows past the viewport, so
 * scrolling to it moves the list by two rows or more.
 */
export function fillNeeded(occupied: number, visibleRows: number, cols: number): number {
  return Math.max(0, (visibleRows + 1) * cols + 1 - occupied);
}

/** The scrollTop that puts the row holding `lastIndex` at the bottom of the viewport. */
export function scrollTargetFor(lastIndex: number, cols: number, rowPx: number, clientHeight: number, maxScroll: number): number {
  const want = (rowOf(lastIndex, cols) + 1) * rowPx - clientHeight;
  return Math.max(0, Math.min(maxScroll, Math.ceil(want / rowPx) * rowPx));
}

/** The grid row the viewport's bottom row shows at `scrollTop`. */
export const bottomRowAt = (scrollTop: number, clientHeight: number, rowPx: number): number =>
  Math.floor((scrollTop + clientHeight - rowPx / 2) / rowPx);

/**
 * The drag the scroll check makes: an item in the viewport's bottom row onto another item fully in view (a move
 * to that item's place, the "sort"). Null when the bottom row holds no item or nothing else is in view.
 */
export function pickDragPair(g: Pick<GridState, 'cells' | 'viewport' | 'cols' | 'scrollTop' | 'clientHeight' | 'rowPx'>): { from: GridCell; to: GridCell } | null {
  const inView = g.cells.filter((c) => c.guid && rectInside(c.rect, g.viewport));
  const bottom = bottomRowAt(g.scrollTop, g.clientHeight, g.rowPx);
  const from = [...inView].reverse().find((c) => rowOf(c.i, g.cols) === bottom);
  if (!from) return null;
  // Prefer a target in the row above (the move stays in the scrolled part of the list), else any other in view.
  const to = inView.find((c) => c.guid !== from.guid && rowOf(c.i, g.cols) === bottom - 1)
    ?? [...inView].reverse().find((c) => c.guid !== from.guid);
  return to ? { from, to } : null;
}

/** Problems after the drag: it must have moved the item, kept the scroll offset and the rows on screen. */
export function judgeScrollKept(before: GridState, after: GridState, moved: number): string[] {
  const out: string[] = [];
  const at = (g: GridState): number => g.cells.find((c) => c.guid === moved)?.i ?? -1;
  if (at(after) === at(before)) out.push(`the drag moved nothing (the item is still in cell ${at(before)}): the scroll check can't be judged`);
  if (Math.abs(after.scrollTop - before.scrollTop) >= before.rowPx) {
    out.push(`the scroll offset went from ${before.scrollTop} px to ${after.scrollTop} px (webac#27: a move scrolled the pack)`);
  }
  const wantRow = bottomRowAt(before.scrollTop, before.clientHeight, before.rowPx);
  const gotRow = after.bottomHit < 0 ? -1 : rowOf(after.bottomHit, after.cols);
  if (gotRow !== wantRow) out.push(`the viewport's bottom row shows grid row ${gotRow} (by elementFromPoint), not row ${wantRow} as before the drag`);
  return out;
}

// ── Icon meters ────────────────────────────────────────────────────────────

/** A drawn icon meter: the bar's box and its fill's height (MeterSeen from METER_JS). */
export interface MeterSeen { shown: boolean; barH: number; fillH: number; covered: boolean }

/** Problems with a meter against the fraction the client should draw (null = hidden). */
export function judgeMeter(what: string, seen: MeterSeen | null, want: number | null): string[] {
  if (want === null) return seen?.shown ? [`${what}: a bar is drawn where none should be`] : [];
  if (!seen || !seen.shown) return [`${what}: no bar drawn (it should show ${Math.round(want * 100)}%)`];
  const out: string[] = [];
  const got = seen.barH > 0 ? seen.fillH / seen.barH : 0;
  // The meter rounds its fill to whole CSS pixels of a 30 px bar (buildIconMeterEl).
  if (Math.abs(got - want) > 1.5 / 30 + 0.01) out.push(`${what}: the fill shows ${Math.round(got * 100)}%, it should show ${Math.round(want * 100)}%`);
  if (seen.covered) out.push(`${what}: something else is drawn over the cell (elementFromPoint)`);
  return out;
}

export { capacityBarFraction, structureBarFraction };

// ── The running jump ───────────────────────────────────────────────────────

/**
 * No frame showed the character off the ground: `landed` (the game's own jump record moved on) says it did jump, a
 * low-skill hop of about half a second flown whole inside one slow frame's catch-up; that can't be measured, so again.
 */
export function noTakeoffDetail(landed: boolean): string {
  return landed ? 'the jump went up and came down inside one slow frame: run it again'
    : 'held Space 250 ms while running, and the character never left the ground';
}

/** One rAF sample of the player (acDebug.collisionState): ms, the horizontal position in metres, on the ground. */
export interface MoveSample { t: number; x: number; z: number; g: boolean }

/** calc_friction @ 0050ee70 decays the landing velocity to a stop over v / ln 20 m (docs/movement-ab.md). */
export const RETAIL_COAST_PER_MPS = 1 / Math.log(20);

export interface CoastResult {
  /** Horizontal speed at touchdown (m/s). */
  landingSpeed: number;
  /** Metres from touchdown to rest. */
  coast: number;
  /** What retail coasts at that speed (m). */
  expected: number;
  /** ms from touchdown to rest. */
  settleMs: number;
  /** The longest frame from the takeoff's start to rest (ms): a long one says the page stalled. */
  longestFrameMs: number;
}

/**
 * The coast after a running jump's landing, from the samples: the first airborne stretch after `fromT`, its
 * touchdown, the speed over the 120 ms or more before it, and the distance to where the body came to rest (within
 * 2 cm of where the samples end, for 250 ms or more). A string says why it can't be measured.
 */
export function coastFromSamples(samples: MoveSample[], fromT = -Infinity): CoastResult | string {
  // Every sample, also those before `fromT`: the step back over a stall just before the takeoff needs them (the
  // 1b0af601ebde gate: cut off at fromT, one catch-up frame of 2.42 m in 8 ms read as landing at 18 m/s).
  const s = samples;
  for (let i = 1; i < s.length; i++) {
    if (s[i].t >= fromT && Math.hypot(s[i].x - s[i - 1].x, s[i].z - s[i - 1].z) > 3) return 'the position jumped more than 3 m between frames (a landblock re-centre?): run it again';
  }
  const up = s.findIndex((p) => p.t >= fromT && !p.g);
  if (up < 0) return 'the character never left the ground (no jump)';
  const down = s.findIndex((p, i) => i > up && p.g);
  if (down < 0) return 'the character never landed in the samples';
  const land = s[down];
  // The page froze across the touchdown: the frame that shows the landing also holds part of the coast (70ea59cc24d1:
  // a 529 ms frame, 2.18 m in the next one, 0.83 m after it; 6.4 m in all, as it should be). Nothing to judge.
  const frozen = Math.max(land.t - s[down - 1].t, down > 1 ? s[down - 1].t - s[down - 2].t : 0);
  if (frozen > 200) return `the page froze ${Math.round(frozen)} ms across the landing: run it again`;
  // It flew into something: nothing slows a body in the air but a collision, so a flight at a run that ends at a crawl
  // hit a tree or a wall and dropped (the 33cb5a0f7007 gate: 6.3 m/s, then 0.1 for 0.3 s against a pine). Not a coast.
  const stepSpeed = (i: number): number => (s[i].t > s[i - 1].t ? Math.hypot(s[i].x - s[i - 1].x, s[i].z - s[i - 1].z) / ((s[i].t - s[i - 1].t) / 1000) : 0);
  const air = Array.from({ length: down - up }, (_, k) => up + k).filter((i) => i > 0);
  const crawl = air.slice(-2);
  if (air.length >= 3 && Math.max(...air.map(stepSpeed)) >= 2 && crawl.every((i) => stepSpeed(i) < 0.5) && s[down - 1].t - s[crawl[0] - 1].t >= 100) {
    return 'it ran into something in the air and dropped: run it again on open ground';
  }
  // Over the whole flight and at least 120 ms (W is let go in the air, so the horizontal speed holds from the takeoff),
  // stepping back over any stalled frame just before it: a stall that catches up in one or several frames otherwise
  // reads as 147 m/s, 29.71 m/s (the 801ca10956ee gate, coast a normal 1.79 m) or 0 m/s.
  let from = Math.max(0, up - 1);
  while (from > 0 && s[from].t > land.t - 120) from--;
  while (from > 0 && s[from].t - s[from - 1].t > 100) from--;
  const first = s[from];
  const dt = (land.t - first.t) / 1000;
  const landingSpeed = dt > 0 ? Math.hypot(land.x - first.x, land.z - first.z) / dt : 0;
  // At rest: within 2 cm of where it is for good, with 250 ms or more of samples after. Two samples 250 ms apart with
  // little between them are not rest: a stalled frame puts them side by side mid-coast (the d914e721f803 gate, 0.50 m
  // of 2.20 m; the 069fe61a8fb9 gate, 0.97 m; reproduced 2026-12-25: rest called at 1.49 m of a 1.90 m coast).
  const end = s[s.length - 1];
  let rest = s.length;
  while (rest > down && Math.hypot(s[rest - 1].x - end.x, s[rest - 1].z - end.z) <= 0.02) rest--;
  if (rest >= s.length || end.t - s[rest].t < 250) rest = -1;
  if (rest < 0) return 'the character never came to rest after landing (still moving at the end of the samples)';
  // It slid along something: the coast goes another way than the flight (the a6a871c8e877 gate: 62° off along a stake of
  // the Holtburg palisade, 2.9 of 6.1 m/s left, as a slide keeps; the 453c026f50d4 gate: square into a standing stone,
  // 0.11 m sideways). The ground was not open, so nothing to judge. A dead stop on open ground moves nowhere.
  const flight = Math.atan2(land.z - first.z, land.x - first.x), slid = Math.atan2(s[rest].z - land.z, s[rest].x - land.x);
  const bend = Math.abs(Math.atan2(Math.sin(slid - flight), Math.cos(slid - flight))) * 180 / Math.PI;
  if (landingSpeed >= 2 && bend > 15 && Math.hypot(s[rest].x - land.x, s[rest].z - land.z) > 0.05) return `the coast went ${Math.round(bend)}° off the jump's way (slid along something): run it again`;
  return {
    landingSpeed,
    coast: Math.hypot(s[rest].x - land.x, s[rest].z - land.z),
    expected: landingSpeed * RETAIL_COAST_PER_MPS,
    settleMs: s[rest].t - land.t,
    longestFrameMs: s.slice(from, rest + 1).reduce((m, p, i, a) => (i ? Math.max(m, p.t - a[i - 1].t) : m), 0),
  };
}

/**
 * W was still down at the first touchdown after `fromT`: the run went on by our key, so the coast says nothing. Uphill a
 * weak jump is a hop of about 50 ms (the a7a3ab62204e gate, AC1999: 2.6 m/s up on ground rising 2.3 m/s under the run),
 * which the step's polls missed, and W stayed down for 1.5 s more ("coasted 11.57 m").
 */
export function heldPastLanding(samples: MoveSample[], fromT: number, releasedAt: number): string | null {
  const up = samples.findIndex((p) => p.t >= fromT && !p.g);
  const land = up < 0 ? undefined : samples.slice(up).find((p) => p.g);
  if (!land || releasedAt <= land.t) return null;
  return `W was let go ${Math.round(releasedAt - land.t)} ms after a ${Math.round(land.t - samples[up].t)} ms hop had landed (uphill?): run it again`;
}

/** The coast against retail's: under half of it (or under 0.3 m) is the dead stop; over twice it plus a metre means the run went on. */
export function judgeCoast(c: CoastResult): string[] {
  if (c.landingSpeed < 2) return [`the landing speed was ${c.landingSpeed.toFixed(2)} m/s: not a running jump`];
  if (c.coast < Math.max(0.3, 0.5 * c.expected)) {
    return [`coasted ${c.coast.toFixed(2)} m after landing at ${c.landingSpeed.toFixed(2)} m/s; retail coasts ${c.expected.toFixed(2)} m (v / ln 20): a dead stop (BUG.remote-running-jump-snapback)`];
  }
  if (c.coast > 2 * c.expected + 1) return [`coasted ${c.coast.toFixed(2)} m, far past retail's ${c.expected.toFixed(2)} m: the run went on after W was let go`];
  return [];
}

// ── The Create Character click ────────────────────────────────────────────

/** One poll after the click: ms since it, the screen, Please Wait visible. */
export interface ChargenPoll { t: number; screen: string; waiting: boolean }

/** A click grace (ms) before Please Wait must show: the click's own frame. */
export const CHARGEN_CLICK_GRACE_MS = 600;

/** Chargen opened, with Please Wait up every poll until then (after the grace); else what went wrong. */
export function judgeChargenWait(polls: ChargenPoll[]): { ok: boolean; detail: string } {
  const opened = polls.find((p) => p.screen === 'character-create');
  const lost = polls.find((p) => p.t > CHARGEN_CLICK_GRACE_MS && p.screen !== 'character-create' && !p.waiting && (!opened || p.t < opened.t));
  if (lost) return { ok: false, detail: `${(lost.t / 1000).toFixed(1)} s after the click neither chargen nor Please Wait was showing (screen ${lost.screen}): the click was lost` };
  if (!opened) return { ok: false, detail: `chargen never opened in ${((polls.at(-1)?.t ?? 0) / 1000).toFixed(0)} s (Please Wait stayed up)` };
  const waited = polls.some((p) => p.waiting);
  return { ok: true, detail: `chargen opened ${(opened.t / 1000).toFixed(1)} s after the click${waited ? ', behind Please Wait until then' : ' (no wait: its art was in)'}` };
}

// ── Page-side readers ──────────────────────────────────────────────────────

/** A node's box as a Rect (page-side). */
const RECT_FN = `const R = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height }; };`;

/** What a meter element draws, and whether the cell under it is the topmost thing there (page-side helper). */
const METER_FN = `const M = (cell, sel) => { if (!cell) return null; const bar = cell.querySelector(sel);
  if (!bar) return { shown: false, barH: 0, fillH: 0, covered: false };
  const b = bar.getBoundingClientRect(); const f = bar.firstElementChild ? bar.firstElementChild.getBoundingClientRect() : { height: 0 };
  const cs = getComputedStyle(bar); const shown = cs.display !== 'none' && cs.visibility !== 'hidden' && b.width > 0 && b.height > 0;
  const hit = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);
  return { shown, barH: b.height, fillH: f.height, covered: !hit || !cell.contains(hit) }; };`;

/** The open pack's grid as drawn (GridState), or null when the inventory isn't open or the pack holds nothing. */
export const GRID_JS = `(() => { ${RECT_FN}
  const ui = window.__ac && window.__ac.gameUI; if (!ui || !ui.inventoryVisible) return null;
  const any = document.querySelector('[data-inv-slot]'); if (!any) return null;
  const vp = any.closest('.layout-scroll-content'); if (!vp || !vp.firstElementChild) return null;
  const bar = vp.nextElementSibling && vp.nextElementSibling.dataset && vp.nextElementSibling.dataset.datScrollbar ? vp.nextElementSibling : null;
  const cells = [...vp.firstElementChild.children].map((c, i) => ({ i, guid: Number(c.dataset.acSelGuid || 0) >>> 0, rect: R(c) }));
  const vr = R(vp); const rowScreen = vr.h / Math.max(1, vp.clientHeight) * 32;
  const hit = document.elementFromPoint(vr.x + Math.min(16, vr.w / 2), vr.y + vr.h - rowScreen / 2);
  let bottomHit = -1; if (hit) { const cell = [...vp.firstElementChild.children].find((c) => c === hit || c.contains(hit)); if (cell) bottomHit = [...vp.firstElementChild.children].indexOf(cell); }
  const btn = (k) => bar ? R(bar.querySelector('[data-dat-scroll-btn="' + k + '"]')) : null;
  return { cols: 6, rowPx: 32, clientHeight: vp.clientHeight, scrollTop: vp.scrollTop, maxScroll: Math.max(0, vp.scrollHeight - vp.clientHeight),
    viewport: vr, down: btn('down'), up: btn('up'), cells, bottomHit };
})()`;

/** The carried items and packs (GameUI's own lists), for picking what a step works with. */
export interface HeldItem {
  guid: number; name: string; wcid: number; container: number; structure?: number; maxStructure?: number; itemsCapacity?: number; itemType: number; validLocations: number;
  /** ITEM_USEABLE, the combat use and the pwd bitfield: what the 1999 shortcut tray reads (shortcutDropRefusal1999). */
  usable?: number; combatUse?: number; objectDescFlags?: number;
  /** Its stack size and the most a stack of it holds (1: not stackable); the pack-space step merges duplicates. */
  stack?: number; maxStack?: number;
}
export interface HeldState { packs: number[]; items: HeldItem[]; equipped: HeldItem[]; mainCapacity: number; selectedPack: number; open: boolean }
export const HELD_JS = `(() => { const ui = window.__ac && window.__ac.gameUI; if (!ui) return null;
  const m = (i) => ({ guid: i.id >>> 0, name: i.name, wcid: i.weenieClassId, container: (i.containerId || 0) >>> 0, structure: i.structure, maxStructure: i.maxStructure,
    itemsCapacity: i.itemsCapacity, itemType: (i.itemType || 0) >>> 0, validLocations: ((i.validLocations || 0) | (i.slot || 0)) >>> 0,
    usable: i.usable, combatUse: i.combatUse, objectDescFlags: i.objectDescFlags, stack: i.stackSize, maxStack: i.maxStackSize });
  return { packs: (ui.sidePackGuids || []).map((g) => g >>> 0), items: (ui.inventoryItems || []).map(m), equipped: (ui.equippedItems || []).map(m),
    mainCapacity: ui.inventoryItemsCapacity, selectedPack: ui.selectedPackSlot, open: !!ui.inventoryVisible }; })()`;

/** An element's box by selector (the first one drawn with a size), or null. */
export const boxJs = (selector: string): string => `(() => { ${RECT_FN}
  const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => { const b = e.getBoundingClientRect(); return b.width > 0 && b.height > 0; });
  return el ? R(el) : null; })()`;

/** The pack-column cell of a pack (its UIItem inset, data-ac-sel-guid) and its fullness meter. */
export const packCellJs = (guid: number): string => `(() => { ${RECT_FN} ${METER_FN}
  const cells = [...document.querySelectorAll('[data-ac-sel-guid="${guid >>> 0}"]')].filter((c) => !c.closest('.layout-scroll-content') && !c.closest('[data-item-shortcut]'));
  const cell = cells.find((c) => c.getBoundingClientRect().width > 0) || null;
  return cell ? { rect: R(cell), meter: M(cell, '[data-capacity-bar]') } : null; })()`;

/** The drawn icon of a UIItem element: its rendered icon's background image (page-side helper). */
const ICON_FN = `const I = (el) => { const ic = el && el.querySelector('[data-ac-rendered-icon]'); return ic && ic.style.backgroundImage ? ic.style.backgroundImage : null; };`;

/** A grid cell of an item, its uses meter and its drawn icon, or null when it isn't drawn. */
export const itemCellJs = (guid: number): string => `(() => { ${RECT_FN} ${METER_FN} ${ICON_FN}
  const cell = [...document.querySelectorAll('[data-inv-slot][data-ac-sel-guid="${guid >>> 0}"]')].find((c) => c.getBoundingClientRect().width > 0) || null;
  return cell ? { rect: R(cell), meter: M(cell, '[data-structure-bar]'), icon: I(cell) } : null; })()`;

/** A toolbar shortcut slot: its box, whether it draws an item, its drawn icon, its uses meter, and what object the bar holds there. */
export const shortcutSlotJs = (index: number): string => `(() => { ${RECT_FN} ${METER_FN} ${ICON_FN}
  const slot = document.querySelector('[data-item-shortcut="${index}"]'); if (!slot) return null;
  const objects = window.acDebug && window.acDebug.toolbarShortcuts ? window.acDebug.toolbarShortcuts() : [];
  const r = R(slot); const hit = r && r.w > 0 ? document.elementFromPoint(r.x + r.w / 2, r.y + r.h / 2) : null;
  return { rect: r, drawsItem: slot.childElementCount > 0, icon: I(slot), covered: !hit || !slot.contains(hit), object: (objects[${index}] || 0) >>> 0,
    meter: M(slot, '[data-structure-bar]') }; })()`;

/** The Config rows of these keys as drawn (OptionRowSeen[]), each scrolled into the list's view first. */
export const optionRowsJs = (keys: string[]): string => `(() => {
  const ui = window.__ac && window.__ac.gameUI; const panel = ui && ui.optionsPanel; if (!panel) return null;
  const url = (t) => { try { return ui.getTexURL ? ui.getTexURL(t) : null; } catch (e) { return null; } };
  const onUrl = url(0x06004d17), offUrl = url(0x06004d15);
  return ${JSON.stringify(keys)}.map((key) => {
    const row = panel.querySelector('[data-option-key="' + key + '"]'); if (!row) return { key, present: false };
    row.scrollIntoView({ block: 'center' });
    const menu = row.dataset.optionRow === 'menu';
    const probe = (menu ? row.querySelector('.options-menu-field') : row.firstElementChild) || row;
    const b = probe.getBoundingClientRect(); const hit = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);
    const bg = !menu && row.firstElementChild ? (row.firstElementChild.style.backgroundImage || '') : '';
    return { key, present: true, kind: menu ? 'menu' : 'toggle', visible: !!hit && row.contains(hit), on: row.dataset.optionOn === '1',
      art: !bg ? 'none' : (onUrl && bg.includes(onUrl)) ? 'on' : (offUrl && bg.includes(offUrl)) ? 'off' : 'other', value: row.dataset.optionValue == null ? null : row.dataset.optionValue };
  }); })()`;

/** Start sampling the player every frame for `ms` (window.__ptMove), as MoveSample rows. */
export const startMoveSamplerJs = (ms: number): string => `(() => { const out = []; window.__ptMove = out; const end = performance.now() + ${ms};
  const tick = () => { const c = window.acDebug && window.acDebug.collisionState ? window.acDebug.collisionState() : null;
    if (c) out.push({ t: performance.now(), x: c.x, z: c.z, g: !!c.onGround }); if (performance.now() < end && window.__ptMove === out) requestAnimationFrame(tick); };
  requestAnimationFrame(tick); return true; })()`;

// ── Step helpers ───────────────────────────────────────────────────────────

const msg = (r: AgentResult | null | undefined): string => (r?.message ?? '').split('\n').map((l) => l.trim()).filter(Boolean).join(' / ').slice(0, 300);
const shots = async (ctx: StepContext, ...names: string[]): Promise<string[]> => (await Promise.all(names.map((n) => ctx.driver.screenshot(n)))).filter((p): p is string => !!p);
const held = (ctx: StepContext): Promise<HeldState | null> => ctx.driver.evaluate<HeldState | null>(HELD_JS);
const grid = (ctx: StepContext): Promise<GridState | null> => ctx.driver.evaluate<GridState | null>(GRID_JS);
const box = (ctx: StepContext, selector: string): Promise<Rect | null> => ctx.driver.evaluate<Rect | null>(boxJs(selector));

/** The options a regression step takes from the run. */
export interface RegressionOptions {
  /** --admin: a step may spawn what it needs with the era's admin commands. */
  admin?: boolean;
  /**
   * --keep-spawned: leave what the steps spawned on the character (the live gate's AC1999 screen-account prep wants
   * its filled side pack and used kit kept). Otherwise every step drops what it spawned before it ends.
   */
  keepSpawned?: boolean;
}

/** What the running step spawned (spawnHeld adds to it; leavesNoTrace drops it afterwards). */
const SPAWNED = new WeakMap<StepContext['state'], number[]>();

/** Type admin spawns into the chat box and wait for the objects; the new guids (fewer when some never came). */
export async function spawnHeld(ctx: StepContext, wcid: number, count: number): Promise<number[]> {
  const cmds = ADMIN_COMMANDS[ctx.era.key];
  if (!cmds || count <= 0) return [];
  const h0 = await held(ctx);
  const before = new Set([...(h0?.items ?? []), ...(h0?.equipped ?? [])].map((i) => i.guid));
  for (let i = 0; i < count; i++) { await ctx.driver.chat(cmds.spawn(wcid)); await ctx.driver.sleep(400); }
  let got: number[] = [];
  for (let i = 0; i < 30; i++) {
    const h = await held(ctx);
    got = (h?.items ?? []).filter((it) => it.wcid === wcid && !before.has(it.guid)).map((it) => it.guid);
    if (got.length >= count) break;
    await ctx.driver.sleep(500);
  }
  SPAWNED.get(ctx.state)?.push(...got);
  return got;
}

/**
 * Drop what a step spawned (taking off anything worn first): each step leaves the character as it found it, so no
 * step's outcome depends on what an earlier one left behind (fast run 2, 2026-11-07: thirty spawned lockpicks and the
 * admin components left ClassicACE's pack too full for the vendor steps). A side pack drops with what is in it.
 * Returns what could not be dropped.
 */
export async function dropSpawned(ctx: StepContext, guids: number[]): Promise<string[]> {
  const { driver } = ctx;
  const left: string[] = [];
  const h = await held(ctx);
  const sidePacks = new Set((h?.packs ?? []).slice(1)); // packs[0] is the main pack
  const spawned = new Set(guids);
  // A spawned side pack: what the character put in it goes back to the main pack first; the rest drops with it.
  for (const p of guids.filter((g) => sidePacks.has(g))) {
    for (const i of (h?.items ?? []).filter((x) => x.container === p && !spawned.has(x.guid))) {
      await driver.call<AgentResult>('moveItem', [i.guid, 0], 30_000).catch(() => null);
    }
  }
  const insideSpawnedPack = new Set((h?.items ?? []).filter((i) => spawned.has(i.container)).map((i) => i.guid));
  for (const g of guids) {
    if (insideSpawnedPack.has(g)) continue; // goes with its pack
    const now = await held(ctx);
    const worn = (now?.equipped ?? []).find((i) => i.guid === g);
    const item = worn ?? (now?.items ?? []).find((i) => i.guid === g);
    if (!item && !(now?.packs ?? []).includes(g)) continue; // used up, merged or already gone
    if (worn) await driver.call<AgentResult>('unequip', [g], 30_000).catch(() => null);
    const r = await driver.call<AgentResult>('drop', [g], 30_000).catch((e: Error) => ({ ok: false, message: e.message } as AgentResult));
    if (!r.ok) left.push(`${item?.name ?? `#${g.toString(16)}`}: ${msg(r)}`);
  }
  return left;
}

/** A step that drops what it spawned before it ends (unless --keep-spawned). */
export function leavesNoTrace(step: Step, opts: RegressionOptions = {}): Step {
  return {
    ...step,
    async run(ctx) {
      const mine: number[] = [];
      SPAWNED.set(ctx.state, mine);
      let out: StepOutcome;
      try { out = await step.run(ctx); } finally { SPAWNED.delete(ctx.state); }
      if (!mine.length || opts.keepSpawned) return out;
      const left = await dropSpawned(ctx, mine);
      const note = left.length ? `; left behind (could not drop): ${left.join(', ')}` : `; dropped the ${mine.length} item(s) it spawned`;
      return { ...out, detail: `${out.detail}${note}`, allow: [...(out.allow ?? []), /drop|dropped/i] };
    },
  };
}

// ── Free pack slots before the vendor and loot steps ───────────────────────

/** Main-pack slots the vendor, supplies and loot steps need free. */
export const PACK_SPACE_WANTED = 15;

/** The main pack's free slots (side packs and what is in them don't count against it). */
export function mainPackFree(h: Pick<HeldState, 'packs' | 'items' | 'mainCapacity'>): number {
  const main = h.packs[0];
  const packs = new Set(h.packs);
  const inMain = h.items.filter((i) => i.container === main && !packs.has(i.guid)).length;
  return Math.max(0, (h.mainCapacity ?? 0) - inMain);
}

// ── What earlier runs left in the pack ─────────────────────────────────────

/**
 * The ledger of what play-throughs on one server + account acquired: a JSON file under ~/.cache/acjs/playthrough-acquired
 * (ACJS_PLAYTHROUGH_LEDGER_DIR overrides). The live gate's accounts keep their character from run to run, and every
 * run's purchases and loot stayed in the pack until pack-space failed (lgate99, 2026-11-10: "8 of 102 main-pack slots
 * free, 15 wanted").
 */
export function acquiredLedgerPath(eraKey: string, bridge: string, account: string): string {
  const slug = (x: string) => x.replace(/^[a-z]+:\/\//i, '').replace(/[^a-z0-9.-]+/gi, '_');
  const dir = process.env.ACJS_PLAYTHROUGH_LEDGER_DIR || join(homedir(), '.cache', 'acjs', 'playthrough-acquired');
  return join(dir, `${slug(eraKey)}--${slug(bridge)}--${slug(account)}.json`);
}

export function fileLedger(path: string): AcquiredLedger {
  return {
    load() {
      try {
        const v: unknown = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : [];
        return Array.isArray(v) ? v.filter((e): e is AcquiredEntry => Number.isFinite(e?.guid) && Number.isFinite(e?.wcid)) : [];
      } catch { return []; }
    },
    save(entries) {
      mkdirSync(dirname(path), { recursive: true });
      const tmp = `${path}.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(entries, null, 2)}\n`);
      renameSync(tmp, path);
    },
  };
}

/** What the character held when the pack-space step finished (every guid: packs, pack contents, worn). */
const HELD_AT_START = new WeakMap<StepContext['state'], Set<number>>();
const allGuids = (h: Pick<HeldState, 'packs' | 'items' | 'equipped'>): Set<number> =>
  new Set([...h.packs, ...h.items.map((i) => i.guid), ...h.equipped.map((i) => i.guid)]);
/** Money (Money 0x40, PromissoryNote 0x40000) and packs (Container 0x200): never recorded, never dropped here. */
const KEPT_TYPES = 0x40 | 0x40000 | 0x200;
const asAgentItem = (i: Pick<HeldItem, 'name' | 'itemType'>) => ({ guid: 0, where: 'pack', name: i.name, itemType: i.itemType }) as Parameters<(typeof INVENTORY_KINDS)['food']>[0];

/** A kind the later steps use (vendor-supplies buys one only when none is held): a caster, a healing kit, food, a scroll. */
export function isSupplyKind(i: Pick<HeldItem, 'name' | 'itemType'>): boolean {
  const it = asAgentItem(i);
  return ((i.itemType ?? 0) & 0x8000) !== 0 || (INVENTORY_KINDS.kit(it) && /heal/i.test(i.name)) || INVENTORY_KINDS.food(it) || INVENTORY_KINDS.scroll(it);
}

/** Food and ammunition, the vendor-buy step's cheapest buys (Arrow, Water, Bread). */
export function isConsumable(i: Pick<HeldItem, 'name' | 'itemType'>): boolean {
  return INVENTORY_KINDS.food(asAgentItem(i)) || (((i.itemType ?? 0) & 0x100) !== 0 && /\b(arrows?|bolts?|darts?|quarrels?)\b/i.test(i.name));
}

/**
 * At the run's end (the CLI, before the logout): add what the character holds now and did not hold when pack-space
 * finished (bought, looted, spawns kept with --keep-spawned) to the ledger, and forget entries no longer held. Money
 * and packs are not recorded. Returns the new entries. A run whose pack-space step didn't finish records nothing.
 */
export async function recordAcquired(ctx: StepContext): Promise<AcquiredEntry[]> {
  const before = HELD_AT_START.get(ctx.state);
  if (!ctx.acquired || !before) return [];
  const h = await held(ctx);
  if (!h) return [];
  const now = [...h.items, ...h.equipped];
  const byGuid = new Map(now.map((i) => [i.guid, i]));
  const kept = ctx.acquired.load().filter((e) => byGuid.get(e.guid)?.wcid === e.wcid);
  const known = new Set(kept.map((e) => e.guid));
  const packs = new Set(h.packs);
  const fresh = now.filter((i) => !before.has(i.guid) && !known.has(i.guid) && !packs.has(i.guid) && ((i.itemType ?? 0) & KEPT_TYPES) === 0)
    .map((i) => ({ guid: i.guid, wcid: i.wcid, name: i.name }));
  ctx.acquired.save([...kept, ...fresh]);
  return fresh;
}

/** One pick of the pack-space step: the item and why it may go. */
export interface PackSpaceDrop { guid: number; name: string; why: 'filler' | 'earlier-run' | 'surplus' | 'earlier-run-supply' }

/**
 * What pack-space may drop from the main pack, in this order, `need` at most: regression filler (the Crude Lockpicks
 * pack-scroll-sort spawns); what earlier runs bought or looted (the ledger, guid and weenie class both matching) of a
 * kind the later steps don't use; spare objects of a food or ammunition kind held as more than one object (the buys of
 * runs before the ledger existed: a 1999 Arrow bought is a new object each run; the oldest of each weenie class, the
 * lowest guid, stays); then the earlier runs' supplies (caster, kit, food, scroll: vendor-supplies buys one again).
 * Never a side pack, money, anything worn or inside a side pack, or anything else the character holds.
 */
export function packSpaceDrops(h: Pick<HeldState, 'packs' | 'items'>, ledger: AcquiredEntry[], need: number): PackSpaceDrop[] {
  if (need <= 0) return [];
  const main = h.packs[0];
  const packs = new Set(h.packs);
  const inMain = h.items.filter((i) => i.container === main && !packs.has(i.guid) && ((i.itemType ?? 0) & KEPT_TYPES) === 0);
  const fromRuns = new Map(ledger.map((e) => [e.guid, e.wcid]));
  const mine = (i: HeldItem) => fromRuns.get(i.guid) === i.wcid;
  const byWcid = new Map<number, HeldItem[]>();
  for (const i of inMain) if (isConsumable(i) && !mine(i)) byWcid.set(i.wcid, [...(byWcid.get(i.wcid) ?? []), i]);
  const surplus = [...byWcid.values()].flatMap((g) => g.sort((a, b) => a.guid - b.guid).slice(1));
  const pick = (why: PackSpaceDrop['why']) => (i: HeldItem): PackSpaceDrop => ({ guid: i.guid, name: i.name, why });
  return [
    ...inMain.filter((i) => i.wcid === REGRESSION_WCIDS.filler && !mine(i)).map(pick('filler')),
    ...inMain.filter((i) => mine(i) && !isSupplyKind(i)).map(pick('earlier-run')),
    ...surplus.map(pick('surplus')),
    ...inMain.filter((i) => mine(i) && isSupplyKind(i)).map(pick('earlier-run-supply')),
  ].slice(0, need);
}

/** One merge of the pack-space step: the stack `from` dragged onto the stack `onto` (same weenie class). */
export interface StackMerge { from: number; onto: number; name: string; amount: number; money: boolean }

const isMoney = (i: Pick<HeldItem, 'itemType'>): boolean => ((i.itemType ?? 0) & (0x40 | 0x40000)) !== 0;

/**
 * Merges of duplicate stacks in the main pack that free its slots, each freeing one: money first (ACE pays every
 * vendor sale as NEW coin stacks and never merges them, Player_Commerce CreatePayoutCoinStacks +
 * TryCreateInInventoryWithNetworking, so each run's vendor-sell left one more Pyreal stack: lgateeor held 19, 2026-12-05),
 * then any other stackable held as more than one stack of one weenie class. Within a class the smallest stack goes onto
 * the biggest other one with room for ALL of it (a partial merge frees nothing); each merge is planned on the stacks as
 * the earlier ones leave them. Every money merge is planned (they only ever free slots); other merges stop once `need`
 * slots are freed in all. Never a side pack's contents, anything worn, or a pack. Nothing is dropped or destroyed: the
 * coins all stay, in fewer stacks.
 */
export function packStackMerges(h: Pick<HeldState, 'packs' | 'items'>, need: number): StackMerge[] {
  const main = h.packs[0];
  const packs = new Set(h.packs);
  const groups = new Map<number, Array<{ guid: number; name: string; stack: number; max: number; money: boolean }>>();
  for (const i of h.items) {
    if (i.container !== main || packs.has(i.guid) || !i.wcid) continue;
    const max = i.maxStack ?? 1, stack = i.stack ?? 1;
    if (max <= 1 || stack < 1) continue;
    groups.set(i.wcid, [...(groups.get(i.wcid) ?? []), { guid: i.guid, name: i.name, stack, max, money: isMoney(i) }]);
  }
  const ordered = [...groups.entries()].filter(([, g]) => g.length > 1)
    .sort(([wa, a], [wb, b]) => Number(b[0]!.money) - Number(a[0]!.money) || wa - wb).map(([, g]) => g);
  const out: StackMerge[] = [];
  for (const g of ordered) {
    const money = g[0]!.money;
    for (;;) {
      if (!money && out.length >= need) return out;
      g.sort((a, b) => a.stack - b.stack || b.guid - a.guid);
      const from = g[0]!;
      const onto = g.slice(1).reverse().find((x) => x.stack + from.stack <= x.max);
      if (!onto) break;
      out.push({ from: from.guid, onto: onto.guid, name: from.name, amount: from.stack, money });
      onto.stack += from.stack;
      g.shift();
      if (g.length < 2) break;
    }
  }
  return out;
}

/** "Arrow ×3, Bread": names with counts, in first-seen order. */
function namesCounted(names: string[]): string {
  const n = new Map<string, number>();
  for (const x of names) n.set(x, (n.get(x) ?? 0) + 1);
  return [...n].map(([k, c]) => (c > 1 ? `${k} ×${c}` : k)).join(', ');
}

const DROP_WHY: Record<PackSpaceDrop['why'], string> = {
  filler: 'regression filler earlier runs spawned',
  'earlier-run': 'bought or looted by earlier runs',
  surplus: 'spare food / ammunition (more than one object of a kind)',
  'earlier-run-supply': 'supplies earlier runs bought',
};

/** The merge's own lines (the agent's "merged …" answers), expected while pack-space merges stacks. */
const MERGE_CHATTER = /merg|stack/i;

/**
 * Carry out packStackMerges one at a time through the client's drop-onto-a-stack path (agent mergeStack, each waiting
 * for the server's answer). Returns how many main-pack slots it freed (read back from the client, not assumed) and a
 * line for the step's detail ("merged 18 Pyreal stacks into 1 (freed 18 slots)"), or '' when there was nothing to merge.
 */
async function mergeDuplicateStacks(ctx: StepContext, h: HeldState, need: number): Promise<{ freed: number; text: string }> {
  const plan = packStackMerges(h, need);
  if (!plan.length) return { freed: 0, text: '' };
  const failed: string[] = [];
  for (const m of plan) {
    const r = await ctx.driver.call<AgentResult>('mergeStack', [m.from, m.onto], 30_000).catch((e: Error) => ({ ok: false, message: e.message } as AgentResult));
    if (!r.ok) failed.push(`${m.name} #${m.from.toString(16)} onto #${m.onto.toString(16)}: ${msg(r)}`);
  }
  const after = (await held(ctx)) ?? h;
  const freed = Math.max(0, mainPackFree(after) - mainPackFree(h));
  const names = namesCounted(plan.map((m) => m.name));
  const text = `merged ${plan.length} duplicate stack(s) in the main pack (${names}): ${freed} slot(s) freed${failed.length ? `; not merged: ${failed.join('; ')}` : ''}`;
  ctx.log(`   pack-space: ${text}`);
  return { freed, text };
}

/**
 * Right after entering the world: free main-pack slots until PACK_SPACE_WANTED are free, merging duplicate stacks
 * first (packStackMerges: the coins each run's sale adds; nothing is lost), then dropping only the
 * play-through's own leftovers (packSpaceDrops); the character's starting gear and anything else stays. It also notes
 * what the character holds, so the run's end records what this run acquired (recordAcquired) for the next one.
 */
export function packSpaceStep(): Step {
  return {
    id: 'pack-space', title: `Free main-pack slots for the vendor and loot steps (${PACK_SPACE_WANTED} wanted)`, timeoutMs: 180_000, withOnly: true,
    async run(ctx) {
      const h = await held(ctx);
      if (!h || !h.mainCapacity) return skip('the client lists no main pack capacity');
      let free = mainPackFree(h);
      if (free >= PACK_SPACE_WANTED) {
        HELD_AT_START.set(ctx.state, allGuids(h));
        return ok(`${free} of ${h.mainCapacity} main-pack slots free`);
      }
      // Duplicate stacks first (the coins every vendor-sell adds): merged as a player drags one onto another, nothing lost.
      const merged = await mergeDuplicateStacks(ctx, h, PACK_SPACE_WANTED - free);
      const h2 = merged.freed ? ((await held(ctx)) ?? h) : h;
      free = mainPackFree(h2);
      const mergeNote = merged.text ? `${merged.text}; ` : '';
      if (free >= PACK_SPACE_WANTED) {
        HELD_AT_START.set(ctx.state, allGuids(h2));
        return ok(`${mergeNote}${free} of ${h.mainCapacity} main-pack slots free`, { allow: [MERGE_CHATTER] });
      }
      const ledger = ctx.acquired?.load() ?? [];
      const picks = packSpaceDrops(h2, ledger, PACK_SPACE_WANTED - free);
      const left = await dropSpawned(ctx, picks.map((p) => p.guid));
      const after = (await held(ctx)) ?? h2;
      const still = allGuids(after);
      HELD_AT_START.set(ctx.state, still);
      const gone = picks.filter((p) => !still.has(p.guid));
      if (ctx.acquired && gone.some((p) => p.why.startsWith('earlier-run'))) {
        const goneSet = new Set(gone.map((p) => p.guid));
        ctx.acquired.save(ledger.filter((e) => !goneSet.has(e.guid)));
      }
      free = mainPackFree(after);
      const groups = (Object.keys(DROP_WHY) as Array<PackSpaceDrop['why']>)
        .map((w) => ({ w, names: gone.filter((p) => p.why === w).map((p) => p.name) })).filter((g) => g.names.length)
        .map((g) => `${g.names.length} ${DROP_WHY[g.w]} (${namesCounted(g.names)})`);
      const what = `${mergeNote}${groups.length ? `dropped ${groups.join('; ')}` : 'none of the play-through\'s own leftovers to drop'}; ${free} of ${h.mainCapacity} main-pack slots free`;
      if (free >= PACK_SPACE_WANTED) return ok(what, { allow: [/drop|dropped/i, MERGE_CHATTER] });
      return fail(`${what}, ${PACK_SPACE_WANTED} wanted: the rest of the pack is the character's own things (or the drops failed: ${left.join(', ') || 'none'})`, { allow: [/drop|dropped/i, MERGE_CHATTER] });
    },
  };
}

/** Open the inventory with the real mouse on its toolbar button (no-op when open). */
async function openInventory(ctx: StepContext): Promise<boolean> {
  if ((await held(ctx))?.open) return true;
  const b = await box(ctx, '#tb-inv');
  if (b) await ctx.driver.click(centerOf(b));
  else await ctx.driver.call('press', ['Show/Hide Inventory Panel']);
  await ctx.driver.sleep(900);
  return !!(await held(ctx))?.open;
}

/** Show a pack's contents in the grid by clicking its pack-column cell (slot 0 = the main pack). */
async function showPack(ctx: StepContext, slot: number): Promise<boolean> {
  const h = await held(ctx);
  if (!h) return false;
  if (h.selectedPack === slot) return true;
  const guid = h.packs[slot];
  if (!guid) return false;
  const cell = await ctx.driver.evaluate<{ rect: Rect } | null>(packCellJs(guid));
  if (!cell) return false;
  await ctx.driver.click(centerOf(cell.rect));
  await ctx.driver.sleep(700);
  return (await held(ctx))?.selectedPack === slot;
}

/** Click the grid's DAT scrollbar button (`down` / `up`) until scrollTop reaches `target` (or stops moving). */
async function scrollGridTo(ctx: StepContext, target: number): Promise<GridState | null> {
  let g = await grid(ctx);
  for (let i = 0; g && i < 150; i++) {
    if (Math.abs(g.scrollTop - target) < g.rowPx / 2) break;
    const btn = g.scrollTop < target ? g.down : g.up;
    if (!btn) break;
    await ctx.driver.click(centerOf(btn));
    await ctx.driver.sleep(60);
    const next = await grid(ctx);
    if (next && next.scrollTop === g.scrollTop) { g = next; break; }
    g = next;
  }
  return g;
}

/** Bring a grid cell into the viewport with the scrollbar, as a player would. */
async function scrollCellIntoView(ctx: StepContext, guid: number): Promise<boolean> {
  const g = await grid(ctx);
  const c = g?.cells.find((x) => x.guid === guid);
  if (!g || !c) return false;
  if (rectInside(c.rect, g.viewport)) return true;
  const row = rowOf(c.i, g.cols);
  const target = Math.max(0, Math.min(g.maxScroll, row * g.rowPx - Math.max(0, g.clientHeight - g.rowPx) / 2));
  const after = await scrollGridTo(ctx, Math.round(target / g.rowPx) * g.rowPx);
  const c2 = after?.cells.find((x) => x.guid === guid);
  return !!after && !!c2 && rectInside(c2.rect, after.viewport);
}

/**
 * --admin: the era's "kill what is near" command, typed before a relog and while camp-route stands, or null. The body stays in the world while it
 * logs out, so a monster on the low-level gate character can kill it there, and the death drops what the step tracks
 * (e5cb142e7704, ClassicACE: a Chick killed it mid-logout, its Pyreals and their toolbar shortcut went, and
 * toolbar-relog failed).
 */
export function relogClearCommand(eraKey: string, admin: boolean | undefined): string | null {
  return admin ? LEDGE_ERAS[eraKey]?.safety(null)[0] ?? null : null;
}

/** Log out to character select and enter again as the run's character. */
export async function relog(ctx: StepContext): Promise<{ ok: boolean; detail: string; screenshots: string[] }> {
  const { driver } = ctx;
  const name = ctx.state.character;
  if (!name) return { ok: false, detail: 'no character name to enter with', screenshots: [] };
  const clear = relogClearCommand(ctx.era.key, ctx.admin);
  if (clear) { await driver.chat(clear); await driver.sleep(1500); }
  await driver.call('logout');
  let p = await driver.probe();
  for (let i = 0; i < 120 && p.screen !== 'character-select'; i++) { await driver.sleep(500); p = await driver.probe(); }
  if (p.screen !== 'character-select') return { ok: false, detail: `not at character select 60 s after logging out (screen ${p.screen})`, screenshots: await shots(ctx, 'relog-stuck') };
  const r = await driver.call<AgentResult>('enterWorld', [name], 120_000);
  if (!r.ok) return { ok: false, detail: `entering again as ${name}: ${msg(r)}`, screenshots: [] };
  for (let i = 0; i < 40 && (await driver.probe()).screen !== 'world'; i++) await driver.sleep(500);
  await driver.sleep(4000);
  return { ok: true, detail: `relogged as ${name}`, screenshots: [] };
}

// ── Steps ──────────────────────────────────────────────────────────────────

export function optionDefaultsStep(): Step {
  return {
    id: 'option-defaults', title: 'A fresh profile shows the era\'s option defaults (Config page)', timeoutMs: 60_000,
    async run(ctx) {
      const { driver } = ctx;
      if (!driver.freshProfile) return skip('the run reuses a browser profile (--profile): its options are whatever it saved, not the defaults');
      const want = optionDefaultsFor(ctx.era);
      await driver.call('close', ['all']);
      await driver.sleep(400);
      const tb = await box(ctx, '#tb-opt');
      if (tb) await driver.click(centerOf(tb));
      else await driver.call('press', ['Show/Hide Options Panel']);
      await driver.sleep(900);
      if (!(await driver.uiState())?.optionsPanelVisible) return fail('the Options panel did not open', { screenshots: await shots(ctx, 'options-not-open') });
      const tab = await box(ctx, '[data-options-tab="config"]');
      if (!tab) return fail('the Options panel has no Config tab', { screenshots: await shots(ctx, 'options-no-config') });
      await driver.click(centerOf(tab));
      await driver.sleep(900);
      const seen = await driver.evaluate<OptionRowSeen[] | null>(optionRowsJs(want.map((w) => w.key)));
      const screenshots = await shots(ctx, 'option-defaults');
      if (tb) await driver.click(centerOf(tb)); else await driver.call('close', ['all']);
      if (!seen) return fail('the Config page was not drawn', { screenshots });
      const problems = judgeOptionDefaults(want, seen);
      const said = seen.filter((s) => s.present).map((s) => `${s.key} ${s.kind === 'menu' ? `"${s.value}"` : s.on ? 'on' : 'off'}`).join(', ');
      return problems.length ? fail(problems.join('; '), { screenshots }) : ok(`as the era's client starts: ${said}`, { screenshots });
    },
  };
}

type PackRow = AgentPackSlots['packs'][number];
const packRows = async (ctx: StepContext): Promise<{ packs: PackRow[]; free: number }> => {
  const o = await ctx.driver.call<{ me?: { packSlots?: AgentPackSlots } }>('observe', [{ max: 0 }]);
  return { packs: o.me?.packSlots?.packs ?? [], free: o.me?.packSlots?.free ?? 0 };
};

/** BUG.dropped-pack-stays-listed: the pack list and the free slots around a drop and a pick-up of a side pack. */
export function judgePackDropped(
  pack: { guid: number; free: number }, before: { packs: PackRow[]; free: number }, dropped: { packs: PackRow[]; free: number }, back: { packs: PackRow[]; free: number },
): string[] {
  const has = (l: { packs: PackRow[] }): boolean => l.packs.some((p) => p.guid === pack.guid);
  const out: string[] = [];
  if (has(dropped)) out.push('the dropped pack is still in the pack list');
  if (dropped.free !== before.free - pack.free) out.push(`${dropped.free} free slots after the drop, ${before.free - pack.free} expected`);
  if (!has(back)) out.push('the pack picked up again is not in the pack list');
  if (back.free !== before.free) out.push(`${back.free} free slots after picking it up, ${before.free} expected`);
  return out;
}

export function sidePackDropStep(opts: RegressionOptions = {}): Step {
  return {
    id: 'side-pack-drop', title: 'Drop a side pack and pick it up: it leaves the pack list and comes back', timeoutMs: 120_000,
    async run(ctx) {
      const { driver } = ctx;
      // An empty one: the server won't let go of a pack with a bound item in it (a new character's things), and it lies
      // on the ground for a few seconds.
      const empty = async (): Promise<{ rows: Awaited<ReturnType<typeof packRows>>; pack?: PackRow }> => {
        const rows = await packRows(ctx);
        return { rows, pack: rows.packs.find((p) => p.guid !== undefined && p.used === 0) };
      };
      let { rows, pack } = await empty();
      if (!pack && opts.admin) { await spawnHeld(ctx, REGRESSION_WCIDS.sack, 1); await driver.sleep(1000); ({ rows, pack } = await empty()); }
      if (!pack?.guid) return skip('no empty side pack (run with --admin to spawn one)', { allow: [ADMIN_CHATTER] });
      const guid = pack.guid;
      const d = await driver.call<AgentResult>('drop', [guid], 30_000);
      if (!d.ok) return fail(`dropping ${pack.name}: ${d.message}`, { screenshots: await shots(ctx, 'side-pack-not-dropped'), allow: [ADMIN_CHATTER] });
      await driver.sleep(1500);
      const dropped = await packRows(ctx);
      const screenshots = await shots(ctx, 'side-pack-dropped');
      const u = await driver.call<AgentResult>('pickUp', [guid], 45_000);
      if (!u.ok) return fail(`picking ${pack.name} up again: ${u.message}`, { screenshots, allow: [ADMIN_CHATTER] });
      await driver.sleep(1500);
      const problems = judgePackDropped({ guid, free: pack.capacity - pack.used }, rows, dropped, await packRows(ctx));
      return problems.length ? fail(problems.join('; '), { screenshots, allow: [ADMIN_CHATTER] })
        : ok(`${pack.name} (${pack.used} inside) left the pack list and came back; ${rows.free} free slots before and after`, { screenshots, allow: [ADMIN_CHATTER] });
    },
  };
}

export function packScrollSortStep(opts: RegressionOptions = {}): Step {
  return {
    id: 'pack-scroll-sort', title: 'Scroll the pack down, drag an item onto another: the scroll offset stays (webac#27)', timeoutMs: 240_000,
    async run(ctx) {
      const { driver } = ctx;
      await driver.call('close', ['all']);
      if (!(await openInventory(ctx))) return fail('the inventory did not open', { screenshots: await shots(ctx, 'inventory-not-open') });
      if (!(await showPack(ctx, 0))) return fail('could not show the main pack in the grid');
      let g = await grid(ctx);
      if (!g) return skip('the main pack holds nothing to drag');
      const visibleRows = visibleRowsOf(g.clientHeight, g.rowPx);
      const occupied = g.cells.filter((c) => c.guid).length;
      const need = fillNeeded(occupied, visibleRows, g.cols);
      let spawned = '';
      if (need > 0) {
        if (!opts.admin) return skip(`the main pack holds ${occupied} items; ${need} more are needed to scroll two rows past its ${visibleRows} visible rows (run with --admin to spawn them)`);
        const got = await spawnHeld(ctx, REGRESSION_WCIDS.filler, need);
        spawned = `spawned ${got.length} of ${need} fillers (wcid ${REGRESSION_WCIDS.filler}); `;
        await driver.sleep(1000);
        g = await grid(ctx);
        if (!g) return fail(`${spawned}and the grid is gone`, { allow: [ADMIN_CHATTER] });
      }
      const last = Math.max(...g.cells.filter((c) => c.guid).map((c) => c.i));
      const target = scrollTargetFor(last, g.cols, g.rowPx, g.clientHeight, g.maxScroll);
      if (target < g.rowPx) return skip(`${spawned}the last item is in row ${rowOf(last, g.cols) + 1}: the list needn't scroll to show it`, { allow: [ADMIN_CHATTER] });
      const before = await scrollGridTo(ctx, target);
      if (!before || Math.abs(before.scrollTop - target) >= before.rowPx) {
        return fail(`${spawned}the DAT scrollbar's down button did not scroll the grid to ${target} px (at ${before?.scrollTop ?? '?'} px)`, { screenshots: await shots(ctx, 'pack-not-scrolled'), allow: [ADMIN_CHATTER] });
      }
      const pair = pickDragPair(before);
      if (!pair) return skip(`${spawned}no item in the bottom row to drag onto another in view`, { allow: [ADMIN_CHATTER] });
      const screenshots = await shots(ctx, 'pack-scrolled');
      await driver.drag(centerOf(pair.from.rect), centerOf(pair.to.rect));
      await settle(driver, 10_000);
      await driver.sleep(1500);
      const after = await grid(ctx);
      screenshots.push(...await shots(ctx, 'pack-after-drag'));
      if (!after) return fail(`${spawned}the grid is gone after the drag`, { screenshots, allow: [ADMIN_CHATTER] });
      const problems = judgeScrollKept(before, after, pair.from.guid);
      const what = `${spawned}scrolled to ${before.scrollTop} px with the down button (bottom row ${bottomRowAt(before.scrollTop, before.clientHeight, before.rowPx) + 1}), dragged cell ${pair.from.i} onto cell ${pair.to.i}`;
      return problems.length ? fail(`${what}: ${problems.join('; ')}`, { screenshots, allow: [ADMIN_CHATTER] })
        : ok(`${what}; the grid stayed at ${after.scrollTop} px with the same rows on screen`, { screenshots, allow: [ADMIN_CHATTER] });
    },
  };
}

/** A used kit or lockpick: structure below its max. */
/** An own item that may go into the side pack: not a pack, not wearable, not a kit or lockpick (usedTool's kinds). */
export const sidePackFiller = (i: Pick<HeldItem, 'itemType' | 'validLocations' | 'name' | 'maxStructure'>): boolean =>
  (i.itemType & 0x200) === 0 && (i.validLocations ?? 0) === 0 && !((i.maxStructure ?? 0) > 0) && !/kit|lockpick/i.test(i.name);

export const usedTool = (i: HeldItem): boolean => (i.maxStructure ?? 0) > 0 && (i.structure ?? 0) < (i.maxStructure ?? 0) && /kit|lockpick/i.test(i.name);

/** The toolbar slot the pack-bars step puts its kit on: the first empty of slots 2-9 (slot 1 is toolbar-relog's). */
export function freeShortcutSlot(objects: number[], holding: number): number {
  const has = objects.indexOf(holding);
  if (has >= 0) return has;
  for (let i = 1; i < 9; i++) if (!objects[i]) return i;
  return -1;
}

export function packBarsStep(opts: RegressionOptions = {}): Step {
  return {
    id: 'pack-bars', title: 'A side pack shows its fullness bar; a used kit its uses bar in the pack and on the toolbar (webac#25)', timeoutMs: 240_000,
    async run(ctx) {
      const { driver } = ctx;
      const notes: string[] = [];
      const problems: string[] = [];
      const skipped: string[] = [];
      await driver.call('close', ['all']);
      if (!(await openInventory(ctx))) return fail('the inventory did not open', { screenshots: await shots(ctx, 'inventory-not-open') });
      if (!(await showPack(ctx, 0))) return fail('could not show the main pack in the grid');
      // ── a side pack holding items ──
      let h = await held(ctx);
      const holding = (p: number): number => (h?.items ?? []).filter((i) => i.container === p).length;
      let pack = (h?.packs ?? []).slice(1).find((p) => holding(p) > 0) ?? 0;
      if (!pack && opts.admin) {
        let empty = (h?.packs ?? []).slice(1)[0] ?? 0;
        if (!empty) { empty = (await spawnHeld(ctx, REGRESSION_WCIDS.sack, 1))[0] ?? 0; await driver.sleep(1500); notes.push(empty ? 'spawned a Sack' : 'the Sack spawn brought nothing'); }
        h = await held(ctx);
        const slot = (h?.packs ?? []).indexOf(empty);
        // What goes in the side pack: filler (spawned for it when none is held), never a kit or a lockpick (the uses
        // bar below is checked on the kit in the main pack: fast run 4 moved the Handy Healing Kit into the Sack).
        let item = (h?.items ?? []).find((i) => i.container === h!.packs[0] && !h!.packs.includes(i.guid) && i.wcid === REGRESSION_WCIDS.filler);
        if (!item) {
          const g = (await spawnHeld(ctx, REGRESSION_WCIDS.filler, 1))[0];
          h = await held(ctx);
          item = (h?.items ?? []).find((i) => i.guid === g);
        }
        item ??= (h?.items ?? []).find((i) => i.container === h!.packs[0] && !h!.packs.includes(i.guid) && sidePackFiller(i));
        if (slot > 0 && item) {
          const r = await driver.call<AgentResult>('moveItem', [item.guid, slot], 30_000);
          await settle(driver, 10_000);
          notes.push(`moved ${item.name} into side pack ${slot}: ${msg(r)}`);
          h = await held(ctx);
          if (holding(empty) > 0) pack = empty;
        }
      }
      if (!pack) skipped.push(`no side pack holds an item${opts.admin ? ' (the spawn or the move failed)' : ' (run with --admin to spawn a Sack and fill it)'}`);
      else {
        const p = (h?.items ?? []).find((i) => i.guid === pack);
        const want = capacityBarFraction(p?.itemsCapacity, holding(pack));
        const cell = await driver.evaluate<{ rect: Rect; meter: MeterSeen | null } | null>(packCellJs(pack));
        if (!cell) problems.push(`the side pack ${p?.name ?? pack} has no cell in the pack column`);
        else problems.push(...judgeMeter(`side pack ${p?.name ?? ''} (${holding(pack)} of ${p?.itemsCapacity ?? '?'})`, cell.meter, want));
        notes.push(`side pack ${p?.name ?? pack}: ${holding(pack)} of ${p?.itemsCapacity ?? '?'} items`);
      }
      // ── a used kit ──
      h = await held(ctx);
      let kit = (h?.items ?? []).find(usedTool);
      if (!kit) {
        let full = (h?.items ?? []).find((i) => /healing kit/i.test(i.name) && (i.maxStructure ?? 0) > 0);
        if (!full && opts.admin) { const g = (await spawnHeld(ctx, REGRESSION_WCIDS.kit, 1))[0]; await driver.sleep(1000); h = await held(ctx); full = (h?.items ?? []).find((i) => i.guid === g); notes.push(full ? `spawned ${full.name}` : 'the kit spawn brought nothing'); }
        const me = await driver.call<{ health: { cur: number; max: number } } | null>('self');
        const cmds = ADMIN_COMMANDS[ctx.era.key];
        let lowered = false;
        if (full && me && me.health.cur >= me.health.max && opts.admin && cmds) {
          await driver.chat(cmds.setHealth(Math.max(1, Math.floor(me.health.max / 3)))); await driver.sleep(1500); notes.push('lowered health with the admin command');
          lowered = true;
        }
        if (full) {
          const r = await driver.call<AgentResult>('use', [full.guid, {}], 45_000);
          await settle(driver, 10_000);
          await driver.sleep(1500);
          notes.push(`used ${full.name}: ${msg(r)}`);
          h = await held(ctx);
          kit = (h?.items ?? []).find(usedTool);
        }
        // Back to full health: a character left hurt draws a different vitals bar in every later capture (the live
        // gate's first fast run, 2026-11-07: all five AC1999 screens differed in the health number alone).
        if (lowered && me && cmds) {
          await driver.chat(cmds.setHealth(me.health.max)); await driver.sleep(1500);
          notes.push(`health set back to ${me.health.max}`);
        }
      }
      const screenshots: string[] = [];
      if (!kit) skipped.push(`no used kit or lockpick held${opts.admin ? ' (the kit was not used up by one)' : ' (run use-healing-kit while hurt first, or --admin)'}`);
      else {
        const want = structureBarFraction(kit.structure, kit.maxStructure);
        // The grid shows the pack the kit is in (the main pack, or the side pack holding it).
        const kitSlot = Math.max(0, (h?.packs ?? []).indexOf(kit.container));
        if (!(await showPack(ctx, kitSlot))) problems.push(`could not show pack ${kitSlot} (${kit.name}'s container) in the grid`);
        else if (!(await scrollCellIntoView(ctx, kit.guid))) problems.push(`${kit.name}'s grid cell could not be scrolled into view`);
        else {
          const cell = await driver.evaluate<{ rect: Rect; meter: MeterSeen | null } | null>(itemCellJs(kit.guid));
          problems.push(...judgeMeter(`${kit.name} in the pack (${kit.structure}/${kit.maxStructure})`, cell?.meter ?? null, want));
          screenshots.push(...await shots(ctx, 'pack-bars-pack'));
          // The toolbar: the kit's shortcut, made by dragging its cell onto a free slot.
          const objects = await driver.evaluate<number[]>('(window.acDebug && window.acDebug.toolbarShortcuts ? window.acDebug.toolbarShortcuts() : []).map((g) => g >>> 0)');
          const slot = freeShortcutSlot(objects, kit.guid);
          if (slot < 0) skipped.push('no free toolbar slot (2-9) for the kit');
          else {
            if (objects[slot] !== kit.guid && cell) {
              const target = await driver.evaluate<{ rect: Rect } | null>(shortcutSlotJs(slot));
              if (target) { await driver.drag(centerOf(cell.rect), centerOf(target.rect)); await driver.sleep(2000); }
            }
            const s = await driver.evaluate<{ rect: Rect; drawsItem: boolean; covered: boolean; object: number; meter: MeterSeen | null } | null>(shortcutSlotJs(slot));
            if (!s || s.object !== kit.guid) problems.push(`dragging ${kit.name} onto toolbar slot ${slot + 1} made no shortcut (the slot holds ${s?.object ? `#${s.object.toString(16)}` : 'nothing'})`);
            else {
              if (!s.drawsItem) problems.push(`toolbar slot ${slot + 1} holds ${kit.name} but draws nothing`);
              problems.push(...judgeMeter(`${kit.name} on toolbar slot ${slot + 1}`, s.meter, want));
            }
            notes.push(`${kit.name} ${kit.structure}/${kit.maxStructure} on toolbar slot ${slot + 1}`);
          }
        }
      }
      screenshots.push(...await shots(ctx, 'pack-bars'));
      const allow = [ADMIN_CHATTER, /full|already|don't need|no need|not hurt|trained/i];
      const detail = [...notes, ...skipped.map((s) => `not checked: ${s}`)].join('; ');
      if (problems.length) return fail(`${problems.join('; ')} (${detail})`, { screenshots, allow });
      if (skipped.length === 2) return skip(detail, { screenshots, allow });
      return ok(detail, { screenshots, allow });
    },
  };
}

/**
 * The slot's object id is the bar's model, not what it draws: a slot can hold the right guid and draw another
 * item's icon (or a stale one). When both are drawn, the slot's icon must be the item's own pack-cell icon,
 * read at the same moment (the same rendered-icon cache). Null = fine or not judgeable (an icon still pending).
 */
export function judgeShortcutIcon(slotIcon: string | null | undefined, cellIcon: string | null | undefined, name: string): string | null {
  if (!slotIcon || !cellIcon) return null;
  return slotIcon === cellIcon ? null : `slot 1 holds ${name} but draws a different icon than ${name}'s own pack cell`;
}

type SlotSeen = { rect: Rect; object: number; drawsItem: boolean; covered: boolean; icon?: string | null };
type CellSeen = { rect: Rect; icon?: string | null };

/** The era's toolbar refusal for an item (null = it takes it): the 1999 tray's AcceptDragObject rule, none in other eras. */
export function shortcutTrayRefusal(era: string, it: Pick<HeldItem, 'usable' | 'combatUse' | 'validLocations' | 'itemType' | 'objectDescFlags'>): string | null {
  if (era !== 'ac1999-retail') return null;
  const flags = (it.objectDescFlags ?? 0) >>> 0;
  // A whole stack dragged (no partial split held): the split refusal is not the item's.
  return shortcutDropRefusal1999({ usable: it.usable, combatUse: it.combatUse, validLocations: it.validLocations, itemType: it.itemType, stuck: (flags & 0x4) !== 0, isPlayer: (flags & 0x8) !== 0 }, { splitSize: 1, maxSplitSize: 1 });
}

export function toolbarRelogStep(): Step {
  return {
    id: 'toolbar-relog', title: 'An item on toolbar slot 1 is still there after a relog', timeoutMs: 300_000,
    async run(ctx) {
      const { driver } = ctx;
      await driver.call('close', ['all']);
      if (!(await openInventory(ctx))) return fail('the inventory did not open');
      if (!(await showPack(ctx, 0))) return fail('could not show the main pack in the grid');
      const h = await held(ctx);
      const g = await grid(ctx);
      const inView = (g?.cells ?? []).filter((c) => c.guid && g && rectInside(c.rect, g.viewport));
      const isPack = (guid: number): boolean => !!h?.packs.includes(guid);
      // An item the era's tray takes: the 1999 ShortcutSlot::AcceptDragObject @ 0x00500240 refuses one that isn't usable,
      // wearable, a container or a caster ("Only usable items can go here": fast run 5's Calling Stone, ItemUseable No);
      // end of retail's gmToolbarUI takes any item.
      const takes = (guid: number): boolean => {
        const it = h?.items.find((i) => i.guid === guid);
        return !it || shortcutTrayRefusal(ctx.era.key, it) === null;
      };
      const pick = inView.find((c) => !isPack(c.guid) && takes(c.guid));
      if (!pick) return skip(`no item in view in the main pack that the ${ctx.era.label} toolbar takes`);
      const name = h?.items.find((i) => i.guid === pick.guid)?.name ?? `#${pick.guid.toString(16)}`;
      let slot = await driver.evaluate<{ rect: Rect; object: number } | null>(shortcutSlotJs(0));
      if (!slot) return skip('this era draws no item shortcut slots');
      // Slot 1 holding something else: drag it off to the 3D view first (that removes the shortcut).
      if (slot.object && slot.object !== pick.guid) {
        const vw = await driver.evaluate<{ w: number; h: number }>('({ w: innerWidth, h: innerHeight })');
        await driver.drag(centerOf(slot.rect), { x: vw.w / 2, y: vw.h * 0.3 });
        await driver.sleep(1500);
      }
      await driver.drag(centerOf(pick.rect), centerOf(slot.rect));
      await driver.sleep(2000);
      const s0 = await driver.evaluate<SlotSeen | null>(shortcutSlotJs(0));
      const cell0 = await driver.evaluate<CellSeen | null>(itemCellJs(pick.guid));
      const screenshots = await shots(ctx, 'toolbar-slot1');
      if (!s0 || s0.object !== pick.guid) return fail(`dragging ${name} onto slot 1 made no shortcut (slot 1 holds ${s0?.object ? `#${s0.object.toString(16)}` : 'nothing'})`, { screenshots });
      if (!s0.drawsItem || s0.covered) return fail(`slot 1 holds ${name} but ${s0.covered ? 'something covers it' : 'draws nothing'}`, { screenshots });
      const wrong0 = judgeShortcutIcon(s0.icon, cell0?.icon, name);
      if (wrong0) return fail(wrong0, { screenshots });
      const r = await relog(ctx);
      screenshots.push(...r.screenshots);
      if (!r.ok) return fail(r.detail, { screenshots });
      let s1: SlotSeen | null = null;
      for (let i = 0; i < 30; i++) {
        s1 = await driver.evaluate<SlotSeen | null>(shortcutSlotJs(0));
        if (s1?.object === pick.guid && s1.drawsItem) break;
        await driver.sleep(500);
      }
      screenshots.push(...await shots(ctx, 'toolbar-slot1-after-relog'));
      if (!s1 || s1.object !== pick.guid) return fail(`after the relog slot 1 holds ${s1?.object ? `#${s1.object.toString(16)}` : 'nothing'}, not ${name}`, { screenshots });
      if (!s1.drawsItem || s1.covered) return fail(`after the relog slot 1 holds ${name} but ${s1.covered ? 'something covers it' : 'draws nothing'}`, { screenshots });
      // The item's own cell, drawn now (the relog may have closed the inventory: open it to read the icon).
      if (await openInventory(ctx) && await showPack(ctx, 0)) {
        const s1b = await driver.evaluate<SlotSeen | null>(shortcutSlotJs(0));
        const wrong1 = judgeShortcutIcon(s1b?.icon, (await driver.evaluate<CellSeen | null>(itemCellJs(pick.guid)))?.icon, name);
        if (wrong1) return fail(`after the relog ${wrong1}`, { screenshots });
      }
      return ok(`${name} dragged onto slot 1; after the relog slot 1 still draws it`, { screenshots });
    },
  };
}

/** main.ts's attach line: `[Wield] Attached <name> (setup 0x…) to part_N (location=L, placement=P from CreateObject|ParentEvent, frame=F)`. */
export interface WieldLine {
  name: string;
  /** The placement requested (ParentEvent / CreateObject AnimationFrame / Resting). */
  placement: number;
  source: string;
  /** The placement frame the Setup actually used after SetPlacementFrame's fallback; null = identity, undefined = an older log without it. */
  frame?: number | null;
}
export function parseWieldLine(line: string): WieldLine | null {
  const m = /^\[Wield\] Attached (.+?)(?: \(setup 0x[0-9a-f]+\))? to part_\d+ \(location=[^,]*, placement=(\d+|undefined)(?: from (\w+))?(?:, frame=(\d+|identity|null))?\)/i.exec(line);
  if (!m || m[2] === 'undefined') return null;
  const w: WieldLine = { name: m[1], placement: Number(m[2]), source: m[3] ?? '' };
  if (m[4] !== undefined) w.frame = /^\d+$/.test(m[4]) ? Number(m[4]) : null;
  return w;
}

/** The last attach line for an item named `name` among `lines` (the player's own attach has no " to <creature>"). */
export function lastWield(lines: string[], name: string): WieldLine | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const w = parseWieldLine(lines[i]);
    if (w && w.name === name) return w;
  }
  return null;
}

/** EquipMask Shield (ACE EquipMask.cs 0x00200000). */
export const SHIELD_SLOT = 0x00200000;

/** acDebug.heldPose(guid): the pose the player's held copy draws (HeldPose), null when none hangs, 'no-hook' without acDebug. */
export const heldPoseJs = (guid: number): string =>
  `(() => { const d = window.acDebug; if (!d || !d.heldPose) return 'no-hook'; return d.heldPose(${guid >>> 0}); })()`;

/**
 * The shield-relog verdict: what the copy DRAWS after the relog against right after equipping. The requested
 * placement id is not the pose: the 1999 shields have no Shield (6) frame, so a re-equip's 6 and the login's 0
 * both draw frame 0 (CPartArray::SetPlacementFrame's fallback, webac#26). Compares the drawn transforms
 * (heldPoseDifferences); without poses, the resolved frame ids from the attach lines; never the requested ids.
 */
export function judgeShieldRelog(
  first: { line: WieldLine; pose: HeldPose | null },
  second: { line: WieldLine; pose: HeldPose | null },
): { ok: boolean; detail: string } {
  const label = (x: { line: WieldLine; pose: HeldPose | null }): string => {
    const frame = x.pose ? x.pose.frame : x.line.frame;
    const req = `placement ${x.line.placement}`;
    return `${frame === undefined || frame === x.line.placement ? req : `${req} → frame ${frame ?? 'identity'}`} (${x.line.source || '?'})`;
  };
  const what = `${label(first)} right after equipping, ${label(second)} after the relog`;
  if (first.pose && second.pose) {
    const diffs = heldPoseDifferences(first.pose, second.pose);
    return diffs.length ? { ok: false, detail: `${what}: the relog draws it differently (${diffs.join('; ')}) (webac#26)` }
      : { ok: true, detail: `${what}: the same pose (holding frame and all ${first.pose.parts.length} parts)` };
  }
  if (first.line.frame !== undefined && second.line.frame !== undefined) {
    return first.line.frame === second.line.frame ? { ok: true, detail: `${what}: the same placement frame (no pose to compare)` }
      : { ok: false, detail: `${what}: a different placement frame (webac#26)` };
  }
  return { ok: false, detail: `${what}: can't tell what it draws (no acDebug.heldPose and no frame= in the attach line)` };
}

/** Wait for the held copy of `guid` and read its pose once it stops changing (a streamed re-attach rebuilds it). */
async function settledHeldPose(ctx: StepContext, guid: number): Promise<HeldPose | null> {
  const { driver } = ctx;
  let last: HeldPose | null = null;
  for (let i = 0; i < 20; i++) {
    const p = await driver.evaluate<HeldPose | null | 'no-hook'>(heldPoseJs(guid));
    if (p === 'no-hook' || p === undefined) return null;
    if (p && last && heldPoseDifferences(last, p).length === 0) return p;
    last = p ?? null;
    await driver.sleep(500);
  }
  return last;
}

/**
 * The shield the step equips. With --admin only the plain one it spawns (REGRESSION_WCIDS.shield, worn or held), so a
 * shield with spells the persistent character picked up can't draw an Arcane Lore refusal; undefined = spawn it.
 * Without --admin any shield held, worn first.
 */
export function pickShield(h: Pick<HeldState, 'items' | 'equipped'> | null, admin: boolean | undefined): HeldItem | undefined {
  const isShield = (i: HeldItem): boolean => (i.validLocations & SHIELD_SLOT) !== 0 && (!admin || i.wcid === REGRESSION_WCIDS.shield);
  return h?.equipped.find(isShield) ?? h?.items.find(isShield);
}

/** EquipMask (ACE EquipMask.cs): what a shield can't be worn beside (a caster, a two-handed or a missile weapon), and a one-handed melee slot. */
export const EQUIP_HELD = 0x01000000;
export const EQUIP_TWO_HANDED = 0x02000000;
export const EQUIP_MISSILE = 0x00400000;
export const EQUIP_MELEE = 0x00100000;
const TYPE_CASTER = 0x8000;

/**
 * Before the shield goes on: the wielded item that keeps it off (run 14218e6444aa, end of retail and ClassicACE: the
 * persistent character's Wand, "a caster takes the shield hand too"), and a held one-handed melee weapon to wield in
 * its place (null: spawn one with --admin). No blocker: nothing to do.
 */
export function shieldHandPlan(h: Pick<HeldState, 'items' | 'equipped'> | null): { blocker: HeldItem | null; weapon: HeldItem | null } {
  const blocks = (i: HeldItem): boolean => (i.validLocations & (EQUIP_HELD | EQUIP_TWO_HANDED | EQUIP_MISSILE)) !== 0 || (i.itemType & TYPE_CASTER) !== 0;
  const blocker = h?.equipped.find(blocks) ?? null;
  if (!blocker) return { blocker: null, weapon: null };
  const weapon = h?.items.find((i) => (i.validLocations & EQUIP_MELEE) !== 0 && !blocks(i)) ?? null;
  return { blocker, weapon };
}

export function shieldRelogStep(opts: RegressionOptions = {}): Step {
  return {
    id: 'shield-relog', title: 'A wielded shield sits the same after a relog as right after equipping (webac#26)', timeoutMs: 300_000,
    async run(ctx) {
      const { driver } = ctx;
      let h = await held(ctx);
      let shield = pickShield(h, opts.admin);
      let note = '';
      if (!shield && opts.admin) {
        const g = (await spawnHeld(ctx, REGRESSION_WCIDS.shield, 1))[0];
        await driver.sleep(1000);
        h = await held(ctx);
        shield = h?.items.find((i) => i.guid === g);
        note = shield ? `spawned ${shield.name}; ` : '';
      }
      if (!shield) return skip(`no shield held${opts.admin ? ' (the spawn brought nothing)' : ' (run with --admin to spawn a Round Shield)'}`, { allow: [ADMIN_CHATTER] });
      if (h?.equipped.some((i) => i.guid === shield!.guid)) {
        await driver.call<AgentResult>('unequip', [shield.guid], 30_000);
        await settle(driver, 10_000);
      }
      // --admin: a caster, two-handed or missile weapon wielded keeps the shield off: wield a one-handed weapon in its
      // place first (one held, else a spawned Dagger), and wield the original again at the end.
      let restore: HeldItem | null = null;
      if (opts.admin) {
        const hand = shieldHandPlan(await held(ctx));
        if (hand.blocker) {
          let weapon = hand.weapon;
          if (!weapon) {
            const g = (await spawnHeld(ctx, REGRESSION_WCIDS.oneHanded, 1))[0];
            weapon = (await held(ctx))?.items.find((i) => i.guid === g) ?? null;
            if (weapon) note += `spawned ${weapon.name}; `;
          }
          if (weapon) {
            const w = await driver.call<AgentResult>('equip', [weapon.guid, null], 45_000);
            await settle(driver, 10_000);
            if (w.ok) { restore = hand.blocker; note += `wielded ${weapon.name} in place of ${hand.blocker.name} (it keeps a shield off); `; }
            else note += `wielding ${weapon.name} in place of ${hand.blocker.name} failed (${msg(w)}); `;
          } else note += `no one-handed weapon to wield in place of ${hand.blocker.name}; `;
        }
      }
      const out = await (async (): Promise<StepOutcome> => {
      const mark = driver.consoleLines().length;
      const r = await driver.call<AgentResult>('equip', [shield.guid, null], 45_000);
      if (!r.ok) return skip(`${note}equipping ${shield.name}: ${msg(r)}`, { allow: [ADMIN_CHATTER, /.*/] });
      let first: WieldLine | null = null;
      for (let i = 0; i < 20 && !first; i++) { await driver.sleep(500); first = lastWield(driver.consoleLines().slice(mark), shield.name); }
      const screenshots = await shots(ctx, 'shield-equipped');
      if (!first) return fail(`${note}equipped ${shield.name} (${msg(r)}), but the client logged no "[Wield] Attached ${shield.name}" within 10 s`, { screenshots, allow: [ADMIN_CHATTER] });
      const firstPose = await settledHeldPose(ctx, shield.guid);
      first = lastWield(driver.consoleLines().slice(mark), shield.name) ?? first;
      const relogMark = driver.consoleLines().length;
      const back = await relog(ctx);
      if (!back.ok) return fail(back.detail, { screenshots, allow: [ADMIN_CHATTER] });
      let second: WieldLine | null = null;
      for (let i = 0; i < 30 && !second; i++) { second = lastWield(driver.consoleLines().slice(relogMark), shield.name); if (!second) await driver.sleep(500); }
      screenshots.push(...await shots(ctx, 'shield-after-relog'));
      if (!second) return fail(`${note}after the relog the client logged no "[Wield] Attached ${shield.name}"`, { screenshots, allow: [ADMIN_CHATTER] });
      const secondPose = await settledHeldPose(ctx, shield.guid);
      second = lastWield(driver.consoleLines().slice(relogMark), shield.name) ?? second;
      const v = judgeShieldRelog({ line: first, pose: firstPose }, { line: second, pose: secondPose });
      return v.ok ? ok(`${note}${shield.name}: ${v.detail}`, { screenshots, allow: [ADMIN_CHATTER] })
        : fail(`${note}${shield.name}: ${v.detail}`, { screenshots, allow: [ADMIN_CHATTER] });
      })();
      if (!restore) return out;
      // As it was: the shield off (the original can't go beside it), the original wielded again.
      await driver.call<AgentResult>('unequip', [shield.guid], 30_000).catch(() => null);
      await settle(driver, 10_000);
      const back = await driver.call<AgentResult>('equip', [restore.guid, null], 45_000).catch((e: Error) => ({ ok: false, message: e.message } as AgentResult));
      await settle(driver, 10_000);
      return { ...out, detail: `${out.detail}; ${back.ok ? `${restore.name} wielded again` : `wielding ${restore.name} again failed (${msg(back)})`}`, allow: [...(out.allow ?? []), ADMIN_CHATTER] };
    },
  };
}

// outdoorCellAt / outdoorCellsAround / walkOutOfBuilding / openHeading live in playthrough.ts (the kill step uses them too).
export { outdoorCellAt, outdoorCellsAround } from './playthrough.ts';

/** The straight open ground the running jump needs (m). */
export const JUMP_CLEAR_M = 22;

export function runningJumpCoastStep(): Step {
  return {
    id: 'running-jump-coast', title: 'A running jump with W let go mid-air coasts after landing (retail calc_friction)', timeoutMs: 90_000,
    async run(ctx) {
      // A jump that can't be measured is jumped again, the other way (off a hill, a tree or a stake), never passed.
      let r = await jumpOnce(ctx, 0);
      for (let i = 1; i < 3 && r.status === 'fail' && /: run it again$/.test(r.detail ?? ''); i++) r = await jumpOnce(ctx, 180);
      return r;
    },
  };

  async function jumpOnce(ctx: StepContext, turn: number): Promise<StepOutcome> {
      const { driver } = ctx;
      // In a shop (run 14218e6444aa: the vendor steps left the character in Holtburg's Grocer): out of the door first.
      const out = await walkOutOfBuilding(ctx);
      const place = { me: out.place };
      const outNote = out.note;
      if (place.me !== 'outdoors') return skip(`${outNote}the character is ${place.me === 'unknown' ? 'somewhere unknown' : `in a ${place.me}`}: the jump wants open ground`);
      await driver.call('close', ['all']);
      const where = await driver.call<{ x: number; y: number; z: number; heading: number } | null>('where');
      if (!where) return fail('the agent API has no position');
      // Open ground in some direction (the client's own movement probe): about 11 m of run, 5 m of flight, 2 m of coast.
      const heading = await openHeading(ctx, JUMP_CLEAR_M, { ...where, heading: where.heading + turn });
      if (heading === null) return skip(`${outNote}no ${JUMP_CLEAR_M} m of open ground in any of eight directions`);
      await driver.call('turn', [heading]);
      await driver.sleep(500);
      const ready = await readyForKeys(ctx);
      if (ready.length) return fail(`the keys would not reach the 3D view: ${ready.join('; ')}`, { screenshots: await shots(ctx, 'jump-keys-blocked') });
      await driver.evaluate(startMoveSamplerJs(9000));
      const t0 = await driver.evaluate<number>('(window.__ptJump0 = window.acDebug.jumpStats().last, performance.now())');
      await driver.key('KeyW', true);
      await driver.sleep(1500);
      await driver.key('Space', true);
      await driver.sleep(250);
      await driver.key('Space', false);
      // From the frame sampler, which sees every frame: a poll of the state now misses a hop shorter than the polls' gap.
      let airborne = false;
      for (let i = 0; i < 30 && !airborne; i++) {
        await driver.sleep(50);
        airborne = await driver.evaluate<boolean>(`(window.__ptMove || []).some((s) => s.t > ${t0 + 1500} && !s.g)`);
      }
      await driver.key('KeyW', false);
      const releasedAt = await driver.evaluate<number>('performance.now()');
      if (!airborne) {
        await driver.sleep(500);
        const landed = await driver.evaluate<boolean>('window.acDebug.jumpStats().last !== window.__ptJump0');
        return fail(noTakeoffDetail(landed), { screenshots: await shots(ctx, 'jump-none') });
      }
      await driver.sleep(4500);
      const samples = await driver.evaluate<MoveSample[]>('(window.__ptMove || []).slice()');
      await driver.evaluate('(window.__ptMove = null, 0)');
      const screenshots = await shots(ctx, 'jump-landed');
      if (process.env.PT_JUMP_DUMP) writeFileSync(process.env.PT_JUMP_DUMP, JSON.stringify(samples));
      // A failed run keeps its samples beside its screenshot: the numbers alone never settled what stalled.
      const keep = (): void => { const o = process.argv.indexOf('--out'), at = screenshots[0]?.replace(/\.png$/, '-samples.json'); if (at) writeFileSync(o > 0 ? join(process.argv[o + 1], basename(at)) : at, JSON.stringify(samples)); };
      const late = heldPastLanding(samples, t0 + 1500, releasedAt);
      if (late) { keep(); return fail(late, { screenshots }); }
      const c = coastFromSamples(samples, t0 + 1500);
      if (typeof c === 'string') { keep(); return fail(c, { screenshots }); }
      const what = `${outNote}landed at ${c.landingSpeed.toFixed(2)} m/s, coasted ${c.coast.toFixed(2)} m in ${(c.settleMs / 1000).toFixed(2)} s (retail: ${c.expected.toFixed(2)} m), longest frame ${Math.round(c.longestFrameMs)} ms`;
      const problems = judgeCoast(c);
      if (problems.length) keep();
      return problems.length ? fail(`${what}: ${problems.join('; ')}`, { screenshots }) : ok(what, { screenshots });
  }
}

// ── Keys to the 3D view ─────────────────────────────────────────────────────

/** What would take a key press: the windows open, what is under the 3D view's click point, the focused element. */
export interface KeysState { open: string[]; under: string; underIsWorld: boolean; focus: string; typing: boolean }

/** Page-side: the KeysState at (x, y); a focused text field (a hidden book editor's, a chat box) is blurred first. */
export const keysStateJs = (x: number, y: number): string => `(() => {
  const ui = window.__ac && window.__ac.gameUI;
  const open = ui && ui.agentOpenWindows ? ui.agentOpenWindows() : [];
  const desc = (e) => !e ? 'nothing' : e.tagName.toLowerCase() + (e.id ? '#' + e.id : '');
  const typing = (e) => !!e && (e.tagName === 'INPUT' || e.tagName === 'TEXTAREA' || e.isContentEditable);
  if (typing(document.activeElement)) document.activeElement.blur();
  const u = document.elementFromPoint(${x}, ${y});
  return { open, under: desc(u), underIsWorld: !!u && u.tagName === 'CANVAS', focus: desc(document.activeElement), typing: typing(document.activeElement) };
})()`;

/** Why a key press would not reach the 3D view (none = it would). */
export function judgeKeysState(s: KeysState | null): string[] {
  if (!s) return ['the page answered nothing'];
  const out: string[] = [];
  if (s.open.length) out.push(`still open after closing every window: ${s.open.join(', ')}`);
  if (!s.underIsWorld) out.push(`the 3D view's click point is covered by ${s.under}`);
  if (s.typing) out.push(`a text field keeps the focus (${s.focus})`);
  return out;
}

/**
 * Before real key presses: close every window (then each one still listed, by name), click the 3D view, and check
 * the keys would reach it. The live gate's first fast run (ClassicACE, 2026-11-07): the server's welcome Book was
 * open at login and the running jump's W / Space never moved the character. Returns the problems (none = ready).
 */
export async function readyForKeys(ctx: StepContext): Promise<string[]> {
  const { driver } = ctx;
  await driver.call('close', ['all']);
  await driver.sleep(300);
  const vw = await driver.evaluate<{ w: number; h: number }>('({ w: innerWidth, h: innerHeight })');
  const at = { x: vw.w / 2, y: vw.h * 0.3 };
  let s = await driver.evaluate<KeysState | null>(keysStateJs(at.x, at.y));
  for (const w of s?.open ?? []) await driver.call('close', [w.replace(/ \(.*$/, '')]).catch(() => undefined);
  if (s?.open.length) { await driver.sleep(300); s = await driver.evaluate<KeysState | null>(keysStateJs(at.x, at.y)); }
  if (judgeKeysState(s).length) return judgeKeysState(s);
  await driver.click(at); // the 3D view takes the keys (not the chat box)
  await driver.sleep(300);
  return judgeKeysState(await driver.evaluate<KeysState | null>(keysStateJs(at.x, at.y)));
}

// ── A short walk (the live gate's smoke) ────────────────────────────────────

/** How far the short walk asks for, and how far the character must have got for it to pass. */
export const WALK_SHORT_METRES = 8;
export const WALK_SHORT_MIN_MOVED = 2;

/** The bearings (degrees, 0 = north, clockwise) the short walk tries, in order. */
export const WALK_BEARINGS = [0, 90, 180, 270, 45, 135, 225, 315] as const;

/** A point `metres` from `at` along `bearing` (the agent's frame: x east, y north, as running-jump-coast probes). */
export function pointAlong(at: { x: number; y: number }, bearing: number, metres: number): { x: number; y: number } {
  return { x: at.x + metres * Math.sin(bearing * Math.PI / 180), y: at.y + metres * Math.cos(bearing * Math.PI / 180) };
}

/** The short walk's verdict: its problems (none = it walked). */
export function judgeWalk(from: { x: number; y: number } | null, to: { x: number; y: number } | null, minMoved = WALK_SHORT_MIN_MOVED): string[] {
  if (!from || !to) return ['the agent API has no position'];
  const moved = Math.hypot(to.x - from.x, to.y - from.y);
  return moved >= minMoved ? [] : [`moved ${moved.toFixed(2)} m (want at least ${minMoved} m)`];
}

/**
 * Where the short walk goes, from how far the movement probe got along each bearing: the bearing with the most open
 * ground, and a distance that stays half a metre short of what stopped the probe (at most WALK_SHORT_METRES). Null when
 * no bearing has WALK_SHORT_MIN_MOVED + 0.5 m open (the character is boxed in: walk out through a door instead).
 */
export function walkPlan(reaches: Array<{ bearing: number; reach: number }>): { bearing: number; metres: number } | null {
  const best = [...reaches].sort((x, y) => y.reach - x.reach)[0];
  if (!best || best.reach < WALK_SHORT_MIN_MOVED + 0.5) return null;
  return { bearing: best.bearing, metres: Math.min(WALK_SHORT_METRES, Math.floor((best.reach - 0.5) * 10) / 10) };
}

/** How many walks the short walk tries (the most open way, then the next open ways) before it fails. */
export const WALK_SHORT_TRIES = 3;

/**
 * The open ways a walk's give-up names ("… Open ways from here: E 4 m, NE 20+ m, SE 4 m"), as bearings and how far each
 * goes (AgentApi.openWays); [] when it names none.
 */
export function openWaysFrom(message: string): Array<{ bearing: number; reach: number }> {
  const m = /Open ways from here: ((?:[^.;]|\.\d)*)/.exec(message);
  if (!m) return [];
  const names = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  const out: Array<{ bearing: number; reach: number }> = [];
  for (const part of m[1].split(',')) {
    const w = /^\s*(N|NE|E|SE|S|SW|W|NW)\s+(\d+(?:\.\d+)?)(\+)?\s*m\s*$/.exec(part);
    if (w) out.push({ bearing: names.indexOf(w[1]) * 45, reach: Number(w[2]) });
  }
  return out;
}

/**
 * The short walk's next try after a walk that moved less than WALK_SHORT_MIN_MOVED: the most open way the walk itself
 * named from where it stopped ("Open ways from here"), else the next most open bearing by the probe, never a bearing
 * already tried. Null when none has WALK_SHORT_MIN_MOVED + 0.5 m open. The live gate's AC1999 walk-short stood beside
 * the Merchant it had just used, walked SW (open by the collision alone) and the walk, keeping round the Merchant's
 * body, went nowhere, naming E, NE and SE open (2026-12-07).
 */
export function nextWalkPlan(tried: number[], reaches: Array<{ bearing: number; reach: number }>, lastMessage: string): { bearing: number; metres: number } | null {
  const fresh = (rs: Array<{ bearing: number; reach: number }>) => rs.filter((r) => !tried.includes(r.bearing));
  return walkPlan(fresh(openWaysFrom(lastMessage))) ?? walkPlan(fresh(reaches));
}

/** How long camp-route stands: past RoutineEngine NAV_IDLE_MS (20 s) by enough for the line to repeat. */
export const CAMP_ROUTE_MS = 32_000;

/** webac#43: what a player camping one spot runs, navigation alone (no fight, buff or loot to interrupt it). */
export function campRouteProfile(point: string): RoutineProfile {
  return {
    name: 'Play-through camp', macro: true, modules: { ...ALL_MODULES_OFF, navigation: true },
    initialState: 'Default', states: [{ name: 'Default', rules: [] }], loot: [], buffSets: [],
    settings: { EnableNav: true, EnableCombat: false, EnableBuffing: false, EnableLooting: false },
    routes: [{ name: 'Camp', mode: 'circular', points: [point] }], navRoute: 'Camp',
  };
}

/** The verdict on what the routine said (its notes and chat lines) while it camped. */
export function judgeCampRoute(lines: readonly string[]): string | null {
  if (!lines.some((l) => /route "Camp" point 1/.test(l))) return 'the routine never walked its one-point route';
  const bad = lines.filter((l) => /hasn't moved/.test(l));
  return bad.length ? `camping a one-point route was called a stall ${bad.length} time(s): ${bad[0]}` : null;
}

export function campRouteStep(): Step {
  return {
    id: 'camp-route', title: 'A one-point route camps its spot in silence (webac#43)', timeoutMs: 120_000,
    async run(ctx) {
      const { driver } = ctx;
      const point = (await driver.call<{ me: { coords?: string } | null }>('observe', [{ radius: 5, max: 1 }], 60_000)).me?.coords;
      if (!point) return skip('no map coordinates here (a route point is a map coordinate)');
      const chatFrom = driver.peek().chat.length;
      const lines = new Set<string>();
      const r = await driver.call<AgentResult>('routineStart', [campRouteProfile(point)], 30_000);
      if (!r.ok) return fail(`the routine did not start: ${msg(r)}`);
      // It stands there without fighting back: a wandering Scavenger Ursuin killed it (3edf821f7363, ClassicACE).
      const clear = relogClearCommand(ctx.era.key, ctx.admin);
      try {
        const end = driver.now() + CAMP_ROUTE_MS;
        for (let s = 0; driver.now() < end; s++) {
          if (clear && s % 8 === 0) await driver.chat(clear);
          await driver.sleep(1000);
          for (const l of (await driver.call<{ last?: string[] }>('routineStatus')).last ?? []) lines.add(l);
        }
      } finally { await driver.call('routineStop').catch(() => undefined); }
      const screenshots = await shots(ctx, 'camp-route');
      const bad = judgeCampRoute([...lines, ...driver.peek().chat.slice(chatFrom)]);
      return bad ? fail(bad, { screenshots }) : ok(`${CAMP_ROUTE_MS / 1000} s on one point (${point}), nothing said`, { screenshots });
    },
  };
}

export function walkShortStep(): Step {
  return {
    id: 'walk-short', title: 'Walk a few metres: the position follows (the live gate\'s smoke)', timeoutMs: 300_000,
    async run(ctx) {
      const { driver } = ctx;
      await driver.call('close', ['all']);
      const from = await driver.call<{ x: number; y: number } | null>('where');
      if (!from) return fail('the agent API has no position');
      // How far each compass point is open (the client's own movement probe); the most open one is walked.
      const reaches: Array<{ bearing: number; reach: number }> = [];
      for (const b of WALK_BEARINGS) {
        const end = await driver.call<{ x: number; y: number } | null>('probe', [pointAlong(from, b, WALK_SHORT_METRES)]);
        reaches.push({ bearing: b, reach: end ? Math.hypot(end.x - from.x, end.y - from.y) : 0 });
      }
      const plan = walkPlan(reaches);
      const ways = reaches.map((r) => `${compassPoint(r.bearing)} ${r.reach.toFixed(1)} m`).join(', ');
      if (plan) {
        // The most open way; a walk there that goes nowhere tries the next open ways (nextWalkPlan) before failing.
        const tries: string[] = [];
        const tried: number[] = [];
        let next: { bearing: number; metres: number } | null = plan;
        let at = from;
        let last: { from: { x: number; y: number }; to: { x: number; y: number } | null } = { from, to: from };
        for (let i = 0; next && i < WALK_SHORT_TRIES; i++) {
          const target = `${next.metres}m ${compassPoint(next.bearing)}`;
          tried.push(next.bearing);
          const r = await driver.call<AgentResult>('walkTo', [target, { stopOnAggro: false }], 90_000);
          await driver.sleep(500);
          const to = await driver.call<{ x: number; y: number } | null>('where');
          last = { from: at, to };
          const said = msg(r) || (r.ok ? 'ok' : 'no answer');
          tries.push(`"${target}" (${said})${to ? `: moved ${Math.hypot(to.x - at.x, to.y - at.y).toFixed(2)} m` : ''}`);
          if (!judgeWalk(at, to).length || !to) break;
          at = to;
          next = nextWalkPlan(tried, reaches, said);
        }
        const screenshots = await shots(ctx, 'walk-short');
        const problems = judgeWalk(last.from, last.to);
        const what = `walked ${tries.join(', then ')}, from the most open way (${ways})`;
        return problems.length ? fail(`${what}: ${problems.join('; ')}`, { screenshots }) : ok(what, { screenshots });
      }
      // Boxed in (fast run 5: a fresh AC1999 character in a small room, no way past 3 m): out through the nearest door,
      // which walk_to routes to.
      const o = await driver.call<{ nearby: Array<{ guid: number; name: string; kind: string; dist: number }> }>('observe', [{ filter: 'door', radius: 40, max: 5 }]).catch(() => ({ nearby: [] }));
      const door = o.nearby.filter((x) => x.kind === 'door').sort((x, y) => x.dist - y.dist)[0];
      if (!door) return fail(`boxed in: no bearing has ${WALK_SHORT_MIN_MOVED + 0.5} m open (${ways}) and no door within 40 m`);
      const r = await driver.call<AgentResult>('walkTo', [door.guid, { stopOnAggro: false }], 90_000);
      await driver.sleep(500);
      const to = await driver.call<{ x: number; y: number } | null>('where');
      const screenshots = await shots(ctx, 'walk-short');
      const problems = judgeWalk(from, to);
      const what = `walked to #${door.guid.toString(16)}, out through ${door.name} ${door.dist.toFixed(0)} m off (no bearing had ${WALK_SHORT_MIN_MOVED + 0.5} m open) (${msg(r) || (r.ok ? 'ok' : 'no answer')})`;
      return problems.length ? fail(`${what}: ${problems.join('; ')}`, { screenshots })
        : ok(`${what}: moved ${Math.hypot(to!.x - from.x, to!.y - from.y).toFixed(1)} m`, { screenshots });
    },
  };
}

export function createCharacterClickStep(): Step {
  return {
    id: 'create-character-click', title: 'Create Character opens chargen, Please Wait up until it does (UX.chargen-click-during-texture-load)', timeoutMs: 300_000,
    async run(ctx) {
      const { driver } = ctx;
      const name = ctx.state.character;
      if (!name) return fail('no character name to enter with afterwards');
      await driver.call('logout');
      let p = await driver.probe();
      for (let i = 0; i < 120 && p.screen !== 'character-select'; i++) { await driver.sleep(500); p = await driver.probe(); }
      if (p.screen !== 'character-select') return fail(`not at character select 60 s after logging out (screen ${p.screen})`, { screenshots: await shots(ctx, 'logout-stuck') });
      // A Please Wait for the character list itself goes first (GameUI.connectingMode).
      for (let i = 0; i < 40 && await driver.evaluate<boolean>('!!(window.__ac && window.__ac.gameUI && window.__ac.gameUI.connectingMode)'); i++) await driver.sleep(500);
      const btn = await driver.evaluate<{ rect: Rect; disabled: boolean } | null>(`(() => { const b = document.getElementById('btn-create-character'); if (!b) return null;
        const r = b.getBoundingClientRect(); return { rect: { x: r.x, y: r.y, w: r.width, h: r.height }, disabled: b.disabled }; })()`);
      if (!btn) return fail('character select draws no Create Character button', { screenshots: await shots(ctx, 'charsel-no-create') });
      const screenshots = await shots(ctx, 'charsel-before-create');
      let outcome: StepOutcome;
      if (btn.disabled) outcome = skip('Create Character is disabled: the account is at its character slot cap');
      else {
        const start = driver.now();
        await driver.click(centerOf(btn.rect));
        const polls: ChargenPoll[] = [];
        for (;;) {
          await driver.sleep(250);
          const st = await driver.evaluate<{ screen: string; waiting: boolean }>(`(() => { const a = window.__acAgent; const s = a && a.status ? a.status().screen : 'unknown';
            const w = document.getElementById('chargen-pleasewait'); let waiting = false;
            if (w) { const b = w.getBoundingClientRect(); const hit = b.width > 0 ? document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2) : null; waiting = !!hit && w.contains(hit); }
            return { screen: s, waiting }; })()`);
          polls.push({ t: driver.now() - start, ...st });
          if (st.screen === 'character-create' || driver.now() - start > 90_000) break;
          // Neither chargen nor its Please Wait after the click's own frame: the click was lost (judged below).
          if (!st.waiting && driver.now() - start > CHARGEN_CLICK_GRACE_MS) break;
        }
        const v = judgeChargenWait(polls);
        screenshots.push(...await shots(ctx, v.ok ? 'chargen-open' : 'chargen-not-open'));
        outcome = v.ok ? ok(v.detail) : fail(v.detail);
      }
      // Back out of chargen (its Exit and the Yes of ID_CharGen_ExitWarning), then into the world again.
      if ((await driver.probe()).screen === 'character-create') {
        await driver.evaluate('(window.__ac.gameUI.doChargenExit(), 0)');
        await driver.sleep(600);
        const d = (await driver.call<{ dialogs: Array<{ text: string; buttons: string[] }> }>('observe', [{ max: 0 }], 30_000)).dialogs ?? [];
        const yes = d.at(-1)?.buttons.find((b) => /^(yes|ok)$/i.test(b));
        if (yes) await driver.call('dialog', [yes, null]);
        for (let i = 0; i < 40 && (await driver.probe()).screen !== 'character-select'; i++) await driver.sleep(500);
      }
      const r = await driver.call<AgentResult>('enterWorld', [name], 120_000);
      for (let i = 0; i < 40 && (await driver.probe()).screen !== 'world'; i++) await driver.sleep(500);
      await driver.sleep(3000);
      if (!r.ok && outcome.status !== 'fail') return fail(`${outcome.detail}; then entering again as ${name}: ${msg(r)}`, { screenshots });
      return { ...outcome, screenshots };
    },
  };
}

// ── VTank-style automatic salvaging (webac#37) ─────────────────────────────

/**
 * webac#37 (Coldeve, 2026-12-06; BUG.auto-salvage-no-material): every item a Salvage loot rule took was kept with
 * "Kept X unsalvaged: it has no material", because main.ts's agent inventory() rows had lost `materialType`.
 *
 * The step plays the whole chain a player's VTank profile runs: a loot rule takes the item off a container
 * (RoutineEngine lootOne → toSalvage), then between containers salvageUpkeep puts it into the Ust (api.salvage with
 * the item's inventory row). A kill's corpse holds random loot and ACE refuses any item put into a corpse ("You
 * cannot put X in that.", Player_Inventory.cs:853), so the item is made certain another way: a Chest is spawned in
 * front of the character (wcid 143: unlocked, no generator, no create list, in ace_world and ace_world_customdm), the
 * item goes into it while it is open (PutItemInContainer, the store a drop on the open container's list sends;
 * Player_Inventory.cs:952 takes it while you view it), and VTank's "Loot this Container" hotkey loots it with the
 * profile's rules (the hotkey window's own call: VTankWindow.source.lootThis). ACE clears a chest's unmanaged items
 * 120 s after it was opened (Chest.Reset, Default_ChestResetInterval), so the loot runs at once.
 *
 * Only the ACE eras: AC1999 has no salvaging (EraFeatures) and no @ci / @createliveops; the classic GDLE world has
 * no play-through.
 */
export const AUTO_SALVAGE = {
  /** Ust (CraftTool / TinkeringTool, both ACE worlds): salvageUpkeep's tool (findUst prefers this wcid). */
  ust: { wcid: 20646, name: 'Ust' },
  /**
   * Rusted Dirk: MaterialType (PropertyInt 131) 62 Pyreal and ItemWorkmanship (105) 3 in ace_world and
   * ace_world_customdm alike; no spells, wield requirements, retained or attuned flags; 200 burden. Salvaged it gives
   * at least one unit (ACE CalcNumUnits: 1 + floor(skill / 194 × workmanship)), so a bag of Pyreal salvage.
   */
  item: { wcid: 23320, name: 'Rusted Dirk', material: 62, workmanship: 3 },
  /** Chest: spawned for this many seconds (@createliveops' lifespan), so a run that fails leaves nothing standing. */
  chest: { wcid: 143, name: 'Chest', lifespanS: 300, clearM: 6 },
} as const;

/** ItemType TinkeringMaterial (ACE ItemType 0x40000000): a salvage bag. */
export const TINKERING_MATERIAL = 0x40000000;

/** The step runs in this era: an ACE world (end of retail, ClassicACE), which salvages and has the admin spawns. */
export const autoSalvageSupported = (era: Pick<EraPlan, 'key'>): boolean => era.key === 'eor' || era.key.startsWith('classicace-');

/** The routine the step runs: a rules-only profile with looting on and one Salvage rule for the item, as a player's VTank profile has. */
export function autoSalvageProfile(itemName: string): RoutineProfile {
  const exact = `^${itemName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`;
  return {
    name: 'Play-through salvage',
    modules: { ...ALL_MODULES_OFF, looting: true },
    initialState: 'Default',
    states: [{ name: 'Default', rules: [] }],
    loot: [{ label: `Salvage ${itemName}`, action: 'salvage', match: { name: exact } }],
    buffSets: [],
    routes: [],
  };
}

/** What the routine said about the item: its notes (status().last) and the chat lines its reports printed. */
export interface SalvageSaid {
  /** "Salvaged <name>" (the report) or "salvage <name>: salvaged …" (the note). */
  salvaged: boolean;
  /** Why it was kept ("Kept <name> unsalvaged: <why>" / "salvage: kept <name>: <why>"), or null. */
  kept: string | null;
  /** "No Ust in your inventory: …" */
  noUst: boolean;
  /** The loot rule took it ("Took to salvage <name>"). */
  took: boolean;
}

const reEsc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Read the routine's notes and chat lines for the item (RoutineEngine salvageUpkeep / lootOne wording). */
export function salvageSaid(lines: readonly string[], name: string): SalvageSaid {
  const n = reEsc(name);
  const keptRe = new RegExp(`(?:Kept ${n} unsalvaged|salvage: kept ${n}): (.+)$`, 'i');
  let kept: string | null = null;
  for (const l of lines) { const m = keptRe.exec(l); if (m) kept = m[1].trim(); }
  return {
    salvaged: lines.some((l) => new RegExp(`(?:^|[\\s)\\]:])Salvaged ${n}\\b|salvage ${n}: salvaged\\b`, 'i').test(l)),
    kept,
    noUst: lines.some((l) => /No Ust in your inventory/i.test(l)),
    took: lines.some((l) => new RegExp(`Took to salvage ${n}\\b`, 'i').test(l)),
  };
}

/** A salvage bag of `material` that the salvage made: a new guid, or a bag held before that grew. */
export function newSalvageBag(before: readonly AgentItem[], after: readonly AgentItem[], material: number): AgentItem | null {
  const was = new Map(before.map((i) => [i.guid, i]));
  const bags = after.filter((i) => ((i.itemType ?? 0) & TINKERING_MATERIAL) !== 0 && i.materialType === material);
  return bags.find((b) => !was.has(b.guid)) ?? bags.find((b) => (b.structure ?? 0) > (was.get(b.guid)?.structure ?? 0)) ?? null;
}

/**
 * The verdict, while waiting (`final` false: 'pending' until something settles it) and at the end. A kept line (the
 * webac#37 "it has no material" above all) or a missing Ust fails at once; it passes when the item is gone from the
 * pack and a bag of its material came, or the routine said it salvaged it and the item is gone.
 */
export function judgeAutoSalvage(s: { name: string; said: SalvageSaid; carried: boolean; seenCarried: boolean; bag: AgentItem | null; final: boolean }): { status: 'ok' | 'fail' | 'pending'; detail: string } {
  const { name, said } = s;
  if (said.kept) return { status: 'fail', detail: `KEPT UNSALVAGED: "Kept ${name} unsalvaged: ${said.kept}"${/no material/i.test(said.kept) ? ' (webac#37: the inventory row lost its materialType)' : ''}` };
  if (said.noUst) return { status: 'fail', detail: `the routine found no Ust ("No Ust in your inventory")` };
  const looted = said.took || s.seenCarried || said.salvaged;
  if (looted && !s.carried && s.bag) return { status: 'ok', detail: `${name} went into the Ust: ${s.bag.name} (material ${s.bag.materialType}${s.bag.structure !== undefined ? `, ${s.bag.structure} units` : ''}) is in the pack${said.salvaged ? `; the routine said "Salvaged ${name}"` : ''}` };
  if (said.salvaged && !s.carried) return { status: 'ok', detail: `the routine said "Salvaged ${name}" and it is gone from the pack${s.final ? ' (no new salvage bag seen: merged onto one held?)' : ''}` };
  if (!s.final) return { status: 'pending', detail: '' };
  if (!looted) return { status: 'fail', detail: `the Salvage loot rule never took ${name} off the chest` };
  if (s.carried) return { status: 'fail', detail: `${name} was looted but never salvaged (still in the pack)` };
  return { status: 'fail', detail: `${name} left the pack, but no salvage bag of its material came and the routine never said "Salvaged ${name}"` };
}

/** The routine's report lines a player sees, and the setup's chatter: not the client's refusals. */
export const AUTO_SALVAGE_CHATTER = /salvag|loot this container|took to|chest|ust\b|routine|macro|running|stopped|started/i;

/** The server's open ground container as the client knows it (GameUI.openContainerGuid, set by its ViewContents; 0: none). */
export const OPEN_CONTAINER_JS = '(() => { const ui = window.__ac && window.__ac.gameUI; return ui ? (ui.openContainerGuid >>> 0) : null; })()';
const openContainerNow = (ctx: StepContext): Promise<number | null> => ctx.driver.evaluate<number | null>(OPEN_CONTAINER_JS);
const hex = (g: number | null): string => (g ? `#${g.toString(16)}` : g === 0 ? 'none' : 'unknown');

/** How long a Use's open is waited for (the server walks you there first), and how many Uses are sent. */
export const CONTAINER_OPEN_WAIT_MS = 10_000;
export const CONTAINER_OPEN_USES = 2;

/**
 * Use a ground container until the server has opened it to you: its ViewContents arrived (the client's open container is
 * this one), not only a window drawn. A Use that brings no ViewContents in CONTAINER_OPEN_WAIT_MS is sent once more; never
 * while the client says it is open (a Use of a container open to you closes it: Container.ActOnUse).
 */
export async function openContainerFor(ctx: StepContext, guid: number): Promise<{ ok: boolean; detail: string }> {
  const { driver } = ctx;
  const said: string[] = [];
  for (let use = 1; use <= CONTAINER_OPEN_USES; use++) {
    if ((await openContainerNow(ctx)) === guid >>> 0) return { ok: true, detail: said.length ? `${said.join('; ')}; open` : 'already open' };
    const r = await driver.call<AgentResult>('use', [guid, {}], 60_000).catch((e: Error) => ({ ok: false, message: e.message } as AgentResult));
    const t0 = driver.now();
    let now = await openContainerNow(ctx);
    while (now !== guid >>> 0 && driver.now() - t0 < CONTAINER_OPEN_WAIT_MS) {
      await driver.sleep(250);
      now = await openContainerNow(ctx);
    }
    if (now === guid >>> 0) {
      const took = (driver.now() - t0) / 1000;
      // A moment for the contents' creates behind the ViewContents.
      await driver.sleep(500);
      return { ok: true, detail: `${said.length ? `${said.join('; ')}; ` : ''}use ${use}: its ViewContents came ${took.toFixed(1)} s after the use answered` };
    }
    said.push(`use ${use} (${msg(r) || 'no answer'}): no ViewContents in ${CONTAINER_OPEN_WAIT_MS / 1000} s (open container: ${hex(now)})`);
  }
  return { ok: false, detail: said.join('; ') };
}

/** The salvage passes only if the bag's tooltip carries its material, as GetObjectName @ 0x0058e6e0 shows it (webac#41). */
export function judgeBagName<V extends { status: string; detail: string }>(v: V, raw: string, material: number, shown: string | null): V {
  const want = getObjectName({ name: raw, materialType: material });
  return shown === want ? { ...v, detail: `${v.detail}, shown as "${shown}"` }
    : { ...v, status: 'fail', detail: `the bag's tooltip says ${shown === null ? 'nothing (no pack cell)' : `"${shown}"`}, not "${want}"` };
}

export function autoSalvageStep(opts: RegressionOptions = {}): Step {
  return {
    id: 'auto-salvage', title: 'A VTank Salvage loot rule takes an item and salvages it in the Ust (webac#37)', timeoutMs: 240_000,
    async run(ctx) {
      const { driver } = ctx;
      const allow = [ADMIN_CHATTER, AUTO_SALVAGE_CHATTER];
      if (!autoSalvageSupported(ctx.era)) return skip(`${ctx.era.label} has no salvaging to automate`);
      const spawn = adminSpawn(ctx.era);
      const cmds = ADMIN_COMMANDS[ctx.era.key];
      if (!opts.admin || !spawn || !cmds) return skip('needs --admin (the Ust, the item and the chest are spawned)');
      const { ust: U, item: I, chest: C } = AUTO_SALVAGE;
      const inv = (): Promise<AgentItem[]> => driver.call<AgentItem[]>('inventory');
      const setup: string[] = [];
      // 1. A Ust in the pack (kept between runs: a tool, like the admin prep's wand).
      let ust = (await inv()).find((i) => i.wcid === U.wcid && i.where !== 'equipped');
      if (!ust) {
        const got = await spawnHeld(ctx, U.wcid, 1);
        ust = (await inv()).find((i) => got.includes(i.guid));
        if (!ust) return fail(`${cmds.spawn(U.wcid)} brought no ${U.name} into the pack`, { allow });
        setup.push(`${cmds.spawn(U.wcid)}: ${U.name} #${ust.guid.toString(16)}`);
      } else setup.push(`${U.name} #${ust.guid.toString(16)} already held`);
      // 2. The item, with its material on its pack row (the row webac#37's fix restored).
      const itemGuid = (await spawnHeld(ctx, I.wcid, 1))[0];
      if (!itemGuid) return fail(`${cmds.spawn(I.wcid)} brought no ${I.name} into the pack`, { allow });
      setup.push(`${cmds.spawn(I.wcid)}: ${I.name} #${itemGuid.toString(16)}`);
      const leftovers = async (): Promise<string> => {
        if (opts.keepSpawned) return '';
        if (!(await inv()).some((i) => i.guid === itemGuid)) return '';
        const r = await driver.call<AgentResult>('drop', [itemGuid], 30_000).catch((e: Error) => ({ ok: false, message: e.message } as AgentResult));
        return `; dropped the ${I.name} again (${msg(r)})`;
      };
      const row = (await inv()).find((i) => i.guid === itemGuid);
      if (row?.materialType !== I.material) {
        return fail(`the ${I.name}'s pack row says materialType ${row?.materialType ?? 'none'}, not ${I.material} (webac#37: main.ts inventory() rows lost materialType)${await leftovers()}`, { allow });
      }
      // 3. A chest in front of the character, on open ground (ACE places a command's object in front, in its own cell's context).
      const out = await walkOutOfBuilding(ctx);
      if (out.place !== 'outdoors') return skip(`${out.note}the character is in ${out.place === 'dungeon' ? 'a dungeon' : 'a building'}, where a spawned chest lands in a room${await leftovers()}`, { allow });
      const at = await driver.call<{ x: number; y: number; heading: number } | null>('where');
      const heading = at ? await openHeading(ctx, C.clearM, at) : null;
      if (heading === null) return skip(`no ${C.clearM} m of open ground in any of eight directions for the chest${await leftovers()}`, { allow });
      await driver.call('turn', [heading]);
      await driver.sleep(800);
      type Near = { guid: number; name: string; kind: string; dist: number };
      const chests = async (): Promise<Near[]> => (await driver.call<{ nearby: Near[] }>('observe', [{ radius: 20, max: 80 }], 60_000)).nearby.filter((o) => o.name === C.name);
      const had = new Set((await chests()).map((o) => o.guid));
      await driver.chat(spawn.inWorld(C.wcid, C.lifespanS));
      let chest: Near | undefined;
      for (let i = 0; i < 20 && !chest; i++) { await driver.sleep(500); chest = (await chests()).find((o) => !had.has(o.guid)); }
      if (!chest) return fail(`${spawn.inWorld(C.wcid, C.lifespanS)} brought no ${C.name} within 10 s${await leftovers()}`, { allow });
      setup.push(`${spawn.inWorld(C.wcid, C.lifespanS)}: ${C.name} #${chest.guid.toString(16)} ${chest.dist.toFixed(1)} m off`);
      // 4. Open it and put the item in (the store a drop on the open container's list sends). Only once the server's
      // ViewContents for this chest has arrived (GameUI.openContainerGuid): the ClassicACE gate run of 2026-12-06 put the
      // dirk in while the server's walk to the chest was still going ("Using the Chest", then "The Rusted Dirk can't be put
      // in the container - the container is closed"): ACE and ClassicACE open a chest only in ActOnUse at the walk's end
      // (Container.ActOnUse → Open → SendInventory), and refuse a put before it (Player_Inventory.cs, TheContainerIsClosed).
      const opened = await openContainerFor(ctx, chest.guid);
      setup.push(`opened it (${opened.detail})`);
      if (!opened.ok) return fail(`the ${C.name} did not open: ${opened.detail}${await leftovers()}`, { allow, screenshots: await shots(ctx, 'auto-salvage-chest') });
      const sent = await driver.evaluate<boolean>(`!!(window.acDebug && window.acDebug.putInPack && window.acDebug.putInPack(${itemGuid}, ${chest.guid}))`);
      let inChest = false;
      for (let i = 0; i < 20 && sent && !inChest; i++) { await driver.sleep(300); inChest = !(await inv()).some((x) => x.guid === itemGuid); }
      if (!inChest) return fail(`the ${I.name} did not go into the open ${C.name} (${sent ? 'sent; still in the pack after 6 s' : 'acDebug.putInPack missing'}; the client's open container: ${hex(await openContainerNow(ctx))})${await leftovers()}`, { allow });
      setup.push(`put the ${I.name} into it`);
      // 5. The routine: start it through the agent API, then VTank's "Loot this Container" on the open chest.
      const before = await inv();
      // The routine's log outlives a run: only lines that came after this start count.
      const prior = new Set((await driver.call<{ last?: string[] }>('routineStatus').catch(() => ({ last: [] }))).last ?? []);
      const start = await driver.call<AgentResult>('routineStart', [autoSalvageProfile(I.name)]);
      if (!start.ok) return fail(`routineStart: ${msg(start)}`, { allow });
      const chatFrom = driver.peek().chat.length;
      let verdict: ReturnType<typeof judgeAutoSalvage> = { status: 'pending', detail: '' };
      let notes: string[] = [];
      try {
        const lt = await driver.evaluate<{ ok: boolean; message: string } | null>(
          '(() => { const w = window.__ac && window.__ac.gameUI && window.__ac.gameUI.vtankModel; return w && w.source && w.source.lootThis ? w.source.lootThis() : null; })()');
        if (!lt?.ok) return fail(`VTank's Loot this Container: ${lt ? lt.message : 'the VTank window\'s source has no lootThis'}`, { allow });
        // 6. Wait for the loot and the salvage (the appraisal first: up to SALVAGE_EXAMINE_MS), reading what the routine said.
        let seenCarried = false;
        const end = driver.now() + 45_000;
        for (;;) {
          await driver.sleep(500);
          const st = await driver.call<{ last?: string[] }>('routineStatus').catch(() => ({ last: [] }));
          notes = (st.last ?? []).filter((l) => !prior.has(l));
          const now = await inv();
          const carried = now.some((x) => x.guid === itemGuid);
          seenCarried ||= carried;
          const final = driver.now() >= end;
          verdict = judgeAutoSalvage({ name: I.name, said: salvageSaid([...notes, ...driver.peek().chat.slice(chatFrom)], I.name), carried, seenCarried, bag: newSalvageBag(before, now, I.material), final });
          if (verdict.status !== 'pending' || final) break;
        }
      } finally {
        await driver.call('routineStop').catch(() => undefined);
        await driver.call('close', ['container']).catch(() => undefined);
      }
      // webac#41: the bag's pack cell names its material ("Pyreal Salvage (1)"), not the server's bare "Salvage (1)".
      if (verdict.status === 'ok') {
        const bag = newSalvageBag(before, await inv(), I.material);
        await openInventory(ctx);
        const shown = bag ? await driver.evaluate<string | null>(`(() => { const c = document.querySelector('[data-inv-slot][data-ac-sel-guid="${bag.guid}"]') ?? document.querySelector('[data-inv-slot] [data-ac-sel-guid="${bag.guid}"]')?.closest('[data-inv-slot]'); return c?.dataset.acTooltipText ?? null; })()`) : null;
        verdict = judgeBagName(verdict, bag?.name ?? '', I.material, shown);
      }
      const screenshots = await shots(ctx, 'auto-salvage');
      // 7. Cleanup: the bag it made dropped (the Ust is kept), the item dropped if it is still carried.
      let tidy = await leftovers();
      if (verdict.status === 'ok' && !opts.keepSpawned) {
        const bag = newSalvageBag(before, await inv(), I.material);
        if (bag) { const r = await driver.call<AgentResult>('drop', [bag.guid], 30_000).catch((e: Error) => ({ ok: false, message: e.message } as AgentResult)); tidy += `; dropped ${bag.name} (${msg(r)})`; }
      }
      const tail = `${setup.join('; ')}${tidy}`;
      const said = notes.filter((l) => /salvag|loot this container/i.test(l)).slice(-4);
      return verdict.status === 'ok'
        ? ok(`${verdict.detail} (${tail})`, { screenshots, allow: [...allow, /drop/i] })
        : fail(`${verdict.detail}; routine notes: ${said.length ? said.join(' | ') : notes.slice(-4).join(' | ') || 'none'} (${tail})`, { screenshots, allow: [...allow, /drop/i] });
    },
  };
}

// ── Composition ────────────────────────────────────────────────────────────

// ── The main pack dropped on a vendor (webac#40) ────────────────────────────

/** What the vendor's sell list holds after the main-pack cell was dropped on its window. */
export interface MainPackDrop {
  /** The gmVendorUI tab shown (2 = Selling). */
  tab: number;
  /** Each listed row: its name, and whether it is worn, sits in a side pack, or is itself a pack. */
  listed: { name: string; worn: boolean; inSidePack: boolean; isPack: boolean }[];
  /** The lines shown since the drag began. */
  notices: string[];
}

/**
 * End of retail and Dark Majesty list the pack's own loose items that the vendor takes and say "Selling contents of
 * <name>" (gmVendorUI::AddItem @ 004c14b0, GetContainedItemsList @ 0058bef0); the 1999 client refuses the player
 * (ShopList_DragItemAcceptable @ 0x005aa1f0: not Openable).
 */
export function judgeMainPackDrop(era: string, d: MainPackDrop): string[] {
  const out: string[] = [];
  const line = era === 'ac1999-retail' ? 'That item cannot be sold here' : 'Selling contents of ';
  if (!d.notices.some((n) => n.startsWith(line))) out.push(`no "${line.trim()}" line (shown: ${d.notices.join(' / ') || 'nothing'})`);
  if (d.tab !== 2) out.push(`the vendor shows tab ${d.tab}, not Selling`);
  if (era === 'ac1999-retail' && d.listed.length) out.push(`${d.listed.length} items listed; 1999 lists none`);
  for (const r of d.listed) {
    const why = [r.worn && 'worn', r.inSidePack && 'in a side pack', r.isPack && 'a pack'].filter(Boolean);
    if (why.length) out.push(`${r.name} is listed though it is ${why.join(' and ')}`);
  }
  return out;
}

const MAIN_PACK_DROP_JS = `(() => {
  const ui = window.__ac.gameUI, packs = new Set(ui.sidePackGuids.slice(1)), worn = new Set(ui.equippedItems.map((e) => e.id));
  return { tab: ui.vendorData.tab, notices: (window.__acMainPackDrop ?? []).slice(), listed: ui.vendorData.sellList.map((e) => {
    const i = ui.inventoryItems.find((x) => x.id === e.guid) ?? {};
    return { name: i.name ?? '#' + e.guid.toString(16), worn: worn.has(e.guid), inSidePack: packs.has(i.containerId), isPack: (i.itemsCapacity ?? 0) > 0 };
  }) };
})()`;

/** Drag the main-pack cell onto the open vendor window with the real mouse; nothing is sold. */
export function vendorMainPackStep(): Step {
  return {
    id: 'vendor-main-pack', title: 'Drag the main backpack onto the vendor: its loose items are listed (webac#40)', timeoutMs: 180_000,
    async run(ctx) {
      const { driver, state } = ctx;
      if (!state.vendor) return skip('no vendor window was opened');
      await driver.call('close', ['all']);
      let opened = await driver.call<AgentResult>('vendorAt', [state.vendor.guid, null], 80_000);
      // The AC1999 server refuses a use while the vendor is mid-motion (its thanks for the last sale): wait, as a player does.
      if (!opened.ok && VENDOR_BUSY.test(opened.message)) {
        await driver.sleep(VENDOR_BUSY_WAIT_MS);
        opened = await driver.call<AgentResult>('vendorAt', [state.vendor.guid, null], 80_000);
      }
      // The busy line can come with the window opening all the same (gate 2026-12-27); a window that stays shut fails below.
      const allow = [/cannot be sold here/i, VENDOR_BUSY];
      if (!opened.ok) return fail(`${state.vendor.name}'s window did not open: ${opened.message}`, { allow });
      if (!(await openInventory(ctx))) return fail('the inventory did not open', { screenshots: await shots(ctx, 'main-pack-no-inventory'), allow });
      const main = (await held(ctx))?.packs[0];
      const cell = main ? await driver.evaluate<{ rect: Rect } | null>(packCellJs(main)) : null;
      const bar = await box(ctx, '[data-dock-panel="vendor"]');
      if (!cell || !bar) return fail(`no ${cell ? 'vendor window' : 'main-pack cell'} on screen`, { screenshots: await shots(ctx, 'main-pack-no-target'), allow });
      await driver.evaluate(`(() => { const ui = window.__ac.gameUI, own = Object.prototype.hasOwnProperty.call(ui, 'displayErrorText'), show = ui.displayErrorText;
        window.__acMainPackDrop = [];
        window.__acMainPackUndo = () => { if (own) ui.displayErrorText = show; else delete ui.displayErrorText; };
        ui.displayErrorText = function (t, ...a) { window.__acMainPackDrop.push(String(t)); return show.call(this, t, ...a); }; return true; })()`);
      try {
        await driver.drag(centerOf(cell.rect), centerOf(bar));
        await driver.sleep(1500);
        const d = await driver.evaluate<MainPackDrop>(MAIN_PACK_DROP_JS);
        const screenshots = await shots(ctx, 'main-pack-on-vendor');
        const extra = { screenshots, allow };
        const problems = judgeMainPackDrop(ctx.era.key, d);
        const what = `dropped the main pack on ${state.vendor.name}: ${d.listed.length} listed (${d.listed.slice(0, 5).map((r) => r.name).join(', ') || 'none'}), "${d.notices.at(-1) ?? ''}"`;
        return problems.length ? fail(`${what}: ${problems.join('; ')}`, extra) : ok(what, extra);
      } finally {
        await driver.evaluate(`(() => { window.__acMainPackUndo?.(); delete window.__acMainPackUndo; delete window.__acMainPackDrop; return true; })()`);
        await driver.call('close', ['all']);
      }
    },
  };
}

// ── Dying in a combat stance (BUG.respawn-keeps-combat-stance) ───────────────

/** A combat window page as drawn: laid out with a size, and something of it topmost where it is. */
export interface BarSeen { shown: boolean; onTop: boolean }
/** The player's stance as the client has it: the mode, the drawn body's motion style and pose, the combat window's pages. */
export interface StanceSeen { mode: string | null; style: number; deadPose: boolean; spellBar: BarSeen; combatBar: BarSeen }

/** Page-side: StanceSeen. acDebug.playerAnimState reads the drawn body's own MotionManager (motion's low word is the substate). */
export const STANCE_JS = `(() => {
  const a = window.__acAgent, d = window.acDebug, ui = window.__ac && window.__ac.gameUI;
  const me = a && a.self ? a.self() : null; const st = d && d.playerAnimState ? d.playerAnimState() : null;
  if (!st || !ui) return null;
  const num = (h) => (parseInt(String(h || '0').replace('0x-', '-0x'), 16) || 0) >>> 0;
  const bar = (el) => {
    if (!el || !el.isConnected) return { shown: false, onTop: false };
    const b = el.getBoundingClientRect(), cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || !b.width || !b.height) return { shown: false, onTop: false };
    let onTop = false;
    for (let i = 0; i < 30 && !onTop; i++) for (let j = 0; j < 6 && !onTop; j++) {
      const hit = document.elementFromPoint(b.x + b.width * (i + 0.5) / 30, b.y + b.height * (j + 0.5) / 6);
      onTop = !!hit && el.contains(hit);
    }
    return { shown: true, onTop };
  };
  return { mode: me ? me.combatMode : null, style: num(st.styleId), deadPose: (num(st.motion) & 0xffff) === ${MotionCommand.Dead & 0xffff}, spellBar: bar(ui.spellBarPanelEl), combatBar: bar(ui.combatBar) };
})()`;

const styleText = (style: number): string => {
  const name = Object.entries(MotionStance).find(([, v]) => (v >>> 0) === (style >>> 0))?.[0];
  return `${name ?? 'unknown'} (0x${(style >>> 0).toString(16)})`;
};

/** What is wrong with a stance that should be peace or magic: mode, drawn body and the bars must agree. */
export function judgeStance(want: 'peace' | 'magic', s: StanceSeen | null): string[] {
  if (!s) return ['the client told nothing about the player\'s stance'];
  const out: string[] = [];
  const style = want === 'magic' ? MotionStance.Magic : MotionStance.NonCombat;
  if (s.mode !== want) out.push(`the combat mode is ${s.mode}, not ${want}`);
  if ((s.style >>> 0) !== (style >>> 0)) out.push(`the body stands in style ${styleText(s.style)}, not ${styleText(style)}`);
  if (s.deadPose) out.push('the body lies in the dead pose');
  if (want === 'magic') {
    if (!s.spellBar.shown) out.push('no spell bar on screen');
    else if (!s.spellBar.onTop) out.push('the spell bar is covered');
  } else if (s.spellBar.shown) out.push('the spell bar is still on screen');
  if (s.combatBar.shown) out.push('the melee / missile combat bar is on screen');
  return out;
}

/** A death in magic mode, as seen: before it, whether it came and ended, at the lifestone, in magic mode again. */
export interface DeathRespawnSeen { before: StanceSeen | null; died: boolean; alive: boolean; respawned: StanceSeen | null; again: StanceSeen | null }

/** The first stage that went wrong decides (what follows it means nothing). */
export function judgeDeathRespawn(s: DeathRespawnSeen): string[] {
  const at = (when: string, p: string[]): string[] => p.map((x) => `${when}: ${x}`);
  const before = at('in magic mode before the death', judgeStance('magic', s.before));
  if (before.length) return before;
  if (!s.died) return ['answered Yes, and the character never died'];
  if (!s.alive) return ['died, and never stood alive in the world again'];
  const respawned = at('after the respawn (BUG.respawn-keeps-combat-stance)', judgeStance('peace', s.respawned));
  return respawned.length ? respawned : at('in magic mode after the respawn', judgeStance('magic', s.again));
}

/** ACE speaks five lines 3 s apart before @die kills (Player_Death.HandleSuicide); AC1999's @lifestone kills at once. */
export const DEATH_WAIT_MS = 45_000;
/** The fall, the teleport and ACE's 3 s before the vitals come back. */
export const REVIVE_WAIT_MS = 60_000;
/** A stance change's transition animation, with the server's answer. */
export const STANCE_WAIT_MS = 6_000;

/** What the servers say of a suicide: WeenieError.YouKilledYourself (0x4A). Nothing else is excused. */
export const SUICIDE_LINE = /^Ack! You killed yourself!$/;
export const suicideRefusal = (r: RefusalSeen): boolean => r.source === 'server' && r.context === 'weenie_error' && r.code === 'we:0x004a';

/** Poll until the stance is right (or the wait is over), then read it once more a second later: what stays is judged. */
async function settledStance(ctx: StepContext, want: 'peace' | 'magic'): Promise<StanceSeen | null> {
  const { driver } = ctx;
  const read = (): Promise<StanceSeen | null> => driver.evaluate<StanceSeen | null>(STANCE_JS);
  const end = driver.now() + STANCE_WAIT_MS;
  while (judgeStance(want, await read()).length && driver.now() < end) await driver.sleep(300);
  await driver.sleep(1000);
  return read();
}

export function deathRespawnStep(): Step {
  return {
    id: 'death-respawn', title: 'Die in magic mode: back at the lifestone in peace, and magic mode works again', timeoutMs: 240_000, ownRun: true,
    async run(ctx) {
      const { driver } = ctx;
      if (!ctx.admin) return skip('needs --admin (it spawns the caster it dies with)');
      const expected = { allow: [SUICIDE_LINE], allowRefusal: suicideRefusal };
      const seen: DeathRespawnSeen = { before: null, died: false, alive: false, respawned: null, again: null };
      const screenshots: string[] = [];
      const magic = async (): Promise<StanceSeen | null> => { await driver.call<AgentResult>('combatMode', ['magic']); return settledStance(ctx, 'magic'); };
      const failed = (why: string): StepOutcome => fail(why, { screenshots, ...expected });

      await driver.call('close', ['all']); // a new character's welcome book
      const wand = await holdPlainCaster(ctx);
      if ('failed' in wand) return failed(wand.failed);
      seen.before = await magic();
      if (judgeStance('magic', seen.before).length) {
        screenshots.push(...await shots(ctx, 'death-magic-before'));
        return failed(judgeDeathRespawn(seen).join('; '));
      }

      const cmd = ctx.era.confirmCommand.text;
      const d = await askConfirm(ctx);
      if (!d) return failed(`${cmd}: no Yes / No question appeared within 6 s`);
      const yes = d.buttons.find((b) => /^yes$/i.test(b));
      if (!yes) return failed(`the question "${d.text}" has no Yes button (buttons: ${d.buttons.join(', ')})`);
      const deathsBefore = (await driver.probe()).deaths ?? null;
      const pressed = await driver.call<AgentResult>('dialog', [yes, null]);
      if (!pressed.ok) return failed(`pressing ${yes}: ${msg(pressed)}`);

      const t0 = driver.now();
      // The server's own count (NumDeaths) as well as the dead state: after a page stall the death and the revive come in
      // one frame and no poll sees it dead (the 801ca10956ee gate, AC1999: 30 ms from the death to the lifestone trip).
      while (!seen.died && driver.now() - t0 < DEATH_WAIT_MS) {
        await driver.sleep(200);
        const p = await driver.probe();
        seen.died = p.dead || (deathsBefore !== null && (p.deaths ?? 0) > deathsBefore);
      }
      const t1 = driver.now();
      // Alive for 1.5 s on end: the health can come back a moment before the portal space of the trip shows.
      let since: number | null = null;
      while (seen.died && !seen.alive && driver.now() - t1 < REVIVE_WAIT_MS) {
        await driver.sleep(300);
        const p = await driver.probe();
        if (p.screen !== 'world' || p.dead || !((p.health ?? 0) > 0)) { since = null; continue; }
        since ??= driver.now();
        seen.alive = driver.now() - since >= 1500;
      }
      const t2 = driver.now();
      if (seen.alive) seen.respawned = await settledStance(ctx, 'peace');
      screenshots.push(...await shots(ctx, 'death-respawned'));
      if (!seen.alive || judgeStance('peace', seen.respawned).length) return failed(judgeDeathRespawn(seen).join('; '));

      const again = await holdPlainCaster(ctx); // the death may have dropped it
      if ('failed' in again) return failed(`after the respawn: ${again.failed}`);
      seen.again = await magic();
      screenshots.push(...await shots(ctx, 'death-magic-again'));
      await driver.call<AgentResult>('combatMode', ['peace']);
      const problems = [...judgeDeathRespawn(seen), ...judgeStance('peace', await settledStance(ctx, 'peace')).map((p) => `back to peace: ${p}`)];
      if (problems.length) return failed(problems.join('; '));
      return ok(`${wand.note}; ${cmd} in magic mode killed after ${((t1 - t0) / 1000).toFixed(0)} s, alive again ${((t2 - t1) / 1000).toFixed(0)} s later in peace (mode, body, no bar); magic mode again with the spell bar`, { screenshots, ...expected });
    },
  };
}

// ── webac#47: the Aetheria slots follow a live update ──────────────────────

/** The paperdoll's three sigil slots (GameUI's equip-slot labels) and their AetheriaBitfield bits. */
export const AETHERIA_SLOTS = [{ label: 'Blue Aetheria', bit: 1 }, { label: 'Yellow Aetheria', bit: 2 }, { label: 'Red Aetheria', bit: 4 }] as const;

/** End of retail only: the Dark Majesty worlds and AC1999 have no Aetheria, and the command is ACE's. */
export const aetheriaSupported = (era: EraPlan): boolean => era.key === 'eor';

/**
 * ACE's DeveloperCommands.HandleEnableAetheria: Player.UpdateProperty(player, AetheriaBitfield, flags), a PUBLIC int
 * update naming the character itself: the message a mana field's emote sends (webac#47). 0 takes the slots away, so
 * the step works on every run of a character that keeps them.
 */
export const aetheriaCommand = (bits: number): string => `@enable-aetheria ${bits}`;

/** What the open inventory draws: whether it is open, and the sigil bits whose slot is on screen under its own centre. */
export interface AetheriaSeen { open: boolean; bits: number; covered: string[] }
export const AETHERIA_JS = `(() => { const ui = window.__ac && window.__ac.gameUI; if (!ui) return null;
  let bits = 0; const covered = [];
  for (const s of ${JSON.stringify(AETHERIA_SLOTS)}) {
    const el = document.querySelector('[data-equip-slot="' + s.label + '"]'); if (!el) continue;
    const b = el.getBoundingClientRect(); if (!(b.width > 0 && b.height > 0)) continue;
    const top = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);
    if (top && el.contains(top)) bits |= s.bit; else covered.push(s.label);
  }
  return { open: !!ui.inventoryVisible, bits, covered }; })()`;

/** Problems with the drawn slots against the bits the server last sent; empty = they match. */
export function judgeAetheria(want: number, seen: AetheriaSeen | null): string[] {
  if (!seen) return ['the client told nothing about the inventory'];
  if (!seen.open) return ['the inventory closed'];
  const names = (bits: number): string => AETHERIA_SLOTS.filter((s) => bits & s.bit).map((s) => s.label).join(', ') || 'none';
  const out = seen.covered.map((l) => `the ${l} slot is covered`);
  if (seen.bits !== want) out.push(`slots drawn: ${names(seen.bits)}; the server sent ${names(want)}`);
  return out;
}

/** How long the open panel has to follow an update (the server answers in well under a second). */
export const AETHERIA_WAIT_MS = 6_000;

export function aetheriaSlotLiveStep(opts: RegressionOptions = {}): Step {
  return {
    id: 'aetheria-slot-live', title: 'An Aetheria slot appears in the open inventory without a relog (webac#47)', timeoutMs: 60_000,
    async run(ctx) {
      const { driver } = ctx;
      if (!aetheriaSupported(ctx.era)) return skip(`${ctx.era.label} has no Aetheria`);
      if (!opts.admin) return skip('needs --admin (the slots are switched with @enable-aetheria)');
      const allow = [ADMIN_CHATTER];
      if (!(await openInventory(ctx))) return fail('the inventory would not open', { allow });
      const read = (): Promise<AetheriaSeen | null> => driver.evaluate<AetheriaSeen | null>(AETHERIA_JS);
      const send = async (bits: number): Promise<string[]> => {
        await driver.chat(aetheriaCommand(bits));
        const end = driver.now() + AETHERIA_WAIT_MS;
        let p = judgeAetheria(bits, await read());
        while (p.length && driver.now() < end) { await driver.sleep(250); p = judgeAetheria(bits, await read()); }
        return p;
      };
      const before = (await read())?.bits ?? 0;
      const screenshots: string[] = [];
      const problems: string[] = [];
      // None, one, one more, none again: both directions, each with the panel open throughout.
      for (const bits of [0, 1, 3, 0]) {
        const p = await send(bits);
        if (bits === 1) screenshots.push(...await shots(ctx, 'aetheria-slot-live'));
        if (p.length) { problems.push(`after ${aetheriaCommand(bits)}: ${p.join('; ')}`); break; }
      }
      const back = before ? await send(before) : [];
      if (back.length && !problems.length) problems.push(`putting back ${before}: ${back.join('; ')}`);
      return problems.length ? fail(`${problems.join('; ')} (webac#47)`, { screenshots, allow })
        : ok(`the slots followed 0, 1, 3 and 0 in the open inventory${before ? `, then back to ${before}` : ''}`, { screenshots, allow });
    },
  };
}

/** The regression step ids, in run order (option-defaults runs right after entering the world). */
export const REGRESSION_STEP_IDS = ['option-defaults', 'pack-space', 'vendor-main-pack', 'walk-short', 'camp-route', 'side-pack-drop', 'pack-scroll-sort', 'pack-bars', 'toolbar-relog', 'shield-relog', 'running-jump-coast', 'create-character-click'] as const;
/** Regression steps only some eras have: aetheria-slot-live after pack-bars (aetheriaSupported), auto-salvage after shield-relog (autoSalvageSupported). */
export const ERA_REGRESSION_STEP_IDS = ['aetheria-slot-live', 'auto-salvage'] as const;

/** Regression steps that run only when --only names them (Step.ownRun), in every era. */
export const OWN_RUN_STEP_IDS = ['death-respawn'] as const;

/** The regression steps for an era (all three eras run REGRESSION_STEP_IDS; ERA_REGRESSION_STEP_IDS only where the era has the thing). */
export function regressionSteps(era: EraPlan, opts: RegressionOptions = {}): Step[] {
  return [optionDefaultsStep(), packSpaceStep(), vendorMainPackStep(), deathRespawnStep(), walkShortStep(), campRouteStep(), ...[sidePackDropStep(opts), packScrollSortStep(opts), packBarsStep(opts), ...(aetheriaSupported(era) ? [aetheriaSlotLiveStep(opts)] : []), toolbarRelogStep(), shieldRelogStep(opts)].map((s) => leavesNoTrace(s, opts)),
    ...(autoSalvageSupported(era) ? [autoSalvageStep(opts)] : []),
    runningJumpCoastStep(), createCharacterClickStep()];
}

/**
 * The first hour with the regression steps in: option-defaults right after entering the world (and the --admin
 * prep), before anything could change an option; vendor-main-pack while the vendor steps' vendor is near; the rest after the give step, before the chat commands, so the
 * run still ends with the era's Yes / No command and the logout.
 */
export function withRegressionSteps(base: Step[], regressions: Step[]): Step[] {
  const FIRST = ['option-defaults', 'pack-space'];
  const first = regressions.filter((s) => FIRST.includes(s.id));
  const out = [...base];
  const atVendor = out.some((s) => s.id === 'vendor-supplies') ? regressions.filter((s) => s.id === 'vendor-main-pack') : [];
  const rest = regressions.filter((s) => !FIRST.includes(s.id) && !atVendor.includes(s));
  const afterEnter = out.findIndex((s) => s.id === 'enter-world') + 1;
  out.splice(afterEnter, 0, ...first);
  if (atVendor.length) out.splice(out.findIndex((s) => s.id === 'vendor-supplies') + 1, 0, ...atVendor);
  const beforeCmds = out.findIndex((s) => s.id === 'cmd-help');
  out.splice(beforeCmds < 0 ? out.length : beforeCmds, 0, ...rest);
  return out;
}
