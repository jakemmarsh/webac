/**
 * The settings a routine's macro reads: VirindiTank's options (vtankOptions.ts), ours beyond them, and what to say of a
 * name that is none of them. `ac_routine set="Recharge-Norm-Hitp0=70"` ran as if it had been taken (2026-12-29).
 */
import { VT_OPTIONS, vtOption, vtParseOption } from './vtankOptions.js';

/** Macro settings beyond VTank and their defaults; what each does: packages/renderer/src/agent/beyondVtank.ts. */
export const BEYOND_MACRO_DEFAULTS = { SkipUnreachableMonsters: true, ProtectFellows: false, ProtectFellowsDistance: 25, OnlyEngaged: false, WeighBoltsByDamage: true, BuffMinLandChance: 75, FollowLeash: 0, FollowThroughPortals: true, FightBeforeBuffs: 60, SeekLineOfFire: true, GuardWalkDistance: 0 } as const;

/** Every setting name something here reads or VirindiTank has (BuffSet: which of the profile's buff sets the macro keeps up). */
const KNOWN: readonly string[] = [...VT_OPTIONS.map((x) => x.name), ...Object.keys(BEYOND_MACRO_DEFAULTS), 'BuffSet'];
const KNOWN_LOWER = new Set(KNOWN.map((n) => n.toLowerCase()));

/** How many single-letter edits turn `a` into `b`. */
export function editDistance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)] as number[]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}

/** The real names nearest an unknown one, best first: a near spelling, or one name inside the other; [] when none is. */
export function closestSettings(name: string, max = 3): string[] {
  const bare = (n: string): string => n.toLowerCase().replace(/[^a-z0-9]/g, '');
  const k = bare(name);
  if (k.length < 3) return [];
  return KNOWN.map((n) => {
    const b = bare(n), d = editDistance(k, b);
    return { n, d: d <= Math.max(2, Math.floor(Math.min(k.length, b.length) / 4)) ? d : k.length >= 4 && (b.includes(k) || k.includes(b)) ? 100 + d : Infinity };
  }).filter((x) => x.d < Infinity).sort((a, b) => a.d - b.d).slice(0, max).map((x) => x.n);
}

/** Whether something reads a setting of this name (any case, VTank's other spellings included). */
export function knownSetting(name: string): boolean {
  return !!vtOption(name) || KNOWN_LOWER.has(name.trim().toLowerCase());
}

/** What is wrong with a value for a setting, or null: a bool given "maybe", a number given "low". Unknown names take any. */
export function settingValueIssue(name: string, value: string | number | boolean): string | null {
  const o = vtOption(name);
  if (o) { const r = vtParseOption(name, value); return r.ok ? null : `${name}=${value} ${r.why}`; }
  const own = Object.entries(BEYOND_MACRO_DEFAULTS).find(([k]) => k.toLowerCase() === name.trim().toLowerCase())?.[1];
  if (typeof own === 'number' && !Number.isFinite(Number(value))) return `${name}=${value} is not a number`;
  if (typeof own === 'boolean' && !/^(true|false|1|0|yes|no|on|off)$/i.test(String(value))) return `${name}=${value} is not True or False`;
  return null;
}

/**
 * What to say of settings nothing here reads, one line each: the name and the nearest real ones. Not an error: a plugin or
 * a meta may keep its own, so a name the profile itself speaks of (`elsewhere`, its text) is left out.
 */
export function unreadSettings(names: readonly string[], elsewhere = ''): string[] {
  const text = elsewhere.toLowerCase();
  return names.filter((n) => !knownSetting(n) && !text.includes(n.trim().toLowerCase())).map((n) => {
    const near = closestSettings(n);
    return `no setting is called "${n}": nothing reads it${near.length ? ` (closest: ${near.join(', ')})` : ''}`;
  });
}
