/**
 * BUG.agent-hazard-floor-unseen (2026-12-29) — damage from the place you stand on, told apart from what a creature does.
 *
 * A hotspot (weenie type 13: an acid floor, magma, a mana field) hurts whoever's body touches it, once per cycle. What
 * the client gets of it, in every era, is one plain line and the vital's update:
 *   ACE Hotspot.Activate: ActivationTalk with %i filled in, ChatMessageType.Broadcast (0) (Hotspot.cs:220-224); its
 *     TakeDamage sends no DefenderNotification, as the source is no Creature (Player_Combat.cs:539).
 *   GDL / GDLE WeenieObject.cpp:5359-5371 and AC1999 WeenieObject.cpp:5564-5572: the same text, LTT_DEFAULT (0).
 * The object itself is sent unless its Visibility property is set (ACE Player_Tracking.cs:58, GDLE Player.cpp:445, AC1999
 * Player.cpp:450): about half of the world's are not (landblock 0x6145: 18 acid floors sent, 20 "submerged" ones not).
 * ACE plays TriggerActivated on a sent one just before its line, which names the very object.
 *
 * So: a line read by its words (`parseHarmLine`), its place from the object (HazardBook.tick) or, for one never sent,
 * from where it hurt; and the ways out of it. Nothing here moves the player.
 */
import type { AvoidDisk } from './portalAvoid.js';

export type HazardVital = 'health' | 'stamina' | 'mana';

/** A line of the server's saying something other than a creature took (or gave back) a vital. */
export interface HarmLine {
  /** `place`: where you stand; `restore`: a place that gives; `periodic`: an effect on you; `fall`: a landing. */
  kind: 'place' | 'restore' | 'periodic' | 'fall';
  /** What it is, in a word or two ("acid", "a mana drain"). */
  what: string;
  vital: HazardVital;
  amount: number;
  /** The line with its number taken out: the same hazard says the same again. */
  mask: string;
}

/** What a line or an object's name says the harm is. The first that fits. */
const ELEMENTS: ReadonlyArray<[RegExp, string]> = [
  [/\bacid|\bcorro[ds]/i, 'acid'],
  [/\bmag-?ma\b/i, 'magma'],
  [/\blava\b/i, 'lava'],
  [/\bsteam|\bboil/i, 'steam'],
  [/\bfire|\bbonfire|\bflam|\bburn|\bsinge|\bsear|\bheat\b|\bhot\b|\bscald/i, 'fire'],
  [/\bfro[sz]|\bfreez|\bcold\b|\bchill|\bice\b|\bicy\b/i, 'cold'],
  [/\belectri|\blightning|\bshock/i, 'electricity'],
  [/\bpoison|\bfume|\bgas\b|\btoxi|\bchok|\bsmoke/i, 'poison fumes'],
  [/\bspike|\bimpal|\bpierc|\bthorn/i, 'spikes'],
];
const elementOf = (s: string): string | null => ELEMENTS.find(([re]) => re.test(s))?.[1] ?? null;
/** Whether an object's name alone says it hurts (a sent floor nobody has touched yet). */
export const hazardName = (name: string): string | null => (/\b(acid(ic)?|corrosive|mag-?ma|lava|fire(spurt)?|bonfire|flames?|steam|spikes?|poison(ous)? (gas|fumes)|electric(ity)?|electrified)\b/i.test(name) ? elementOf(name) : null);

const RESTORES = /\brestor|\bheal|\breplenish|\bregain|\binvigorat|\brefresh|\bsooth/i;
const HARMS = /\bsuffer|\bburn|\bfreez|\bfroze|\bchill|\bshock|\bdissolv|\bboil|\bbatter|\bbit(e|es|ing)\b|\bblister|\bsinge|\bpierc|\bimpal|\bchok|\bcorro|\blos(e|t)\b|\bdrain|\bleach|\babsorb|\bdamage|\bscald|\bsear|\bpoison|\bcrush|\bslic|\bslash|\btak(e|es) /i;
const UNIT = /\b(damage|health|stamina|mana|flesh|hit ?points?)\b/i;

/**
 * A server line about harm from something other than a creature's blow or spell, or null. Hotspot texts are read only on
 * the default channel (0): a creature's acid spell comes on Magic (0x07 / 0x11), its blows on Combat (0x06 / 0x15 / 0x16),
 * so neither can be read as the floor. Periodic damage and falls are told by their own words, which every server shares:
 * ACE Player_Combat.cs:411 "You receive 5 points of periodic damage.", GDLE / AC1999 "You take 5 points of periodic
 * damage."; "You suffer 23 points of heavy impact damage." (Strings.cs:505, AC1999 WeenieObject.cpp:5557).
 */
export function parseHarmLine(line: string, type?: number): HarmLine | null {
  const text = line.trim();
  const num = /\b(\d[\d,]*)\b/.exec(text);
  if (!num || !/\byou(r|'ve)?\b/i.test(text)) return null;
  const amount = Number(num[1].replace(/,/g, ''));
  if (!(amount > 0)) return null;
  const mask = text.replace(/\d[\d,]*/g, '#').toLowerCase();
  if (/^You suffer [\d,]+ points? of \w+ impact damage\b/i.test(text)) return { kind: 'fall', what: 'a fall', vital: 'health', amount, mask };
  const dot = /^You (?:receive|take) [\d,]+ points? of periodic (nether )?damage\b/i.exec(text);
  if (dot) return { kind: 'periodic', what: dot[1] ? 'periodic nether damage' : 'periodic damage', vital: 'health', amount, mask };
  if (type !== 0 || /\bperiodic\b/i.test(text)) return null;
  // What a mana stone, a kit or a spell of yours did is on this channel too: each starts with the item, or "You <verb>".
  if (/^You (?!suffer|lose|are|stagger|feel|choke|take\b)/i.test(text) || /^The \S.*\b(?:gives|drains) [\d,]+ points of mana (?:to|from) (?:the|your)\b/i.test(text)) return null;
  const vital: HazardVital = /\bmana\b/i.test(text) ? 'mana' : /\bstamina\b/i.test(text) ? 'stamina' : 'health';
  if (RESTORES.test(text)) return { kind: 'restore', what: elementOf(text) ?? 'a restoring place', vital, amount, mask };
  if (!HARMS.test(text) || !(UNIT.test(text) || /\byou for [\d,]+\b/i.test(text))) return null;
  return { kind: 'place', what: vital === 'health' ? elementOf(text) ?? 'something where you stand' : `a ${vital} drain`, vital, amount, mask };
}

/** An object as the book needs it (global metres). */
export interface HazardObject {
  guid: number; name: string; x: number; y: number; z: number;
  /** What the server's touch test sees of it: the radius about its middle, and the heights it spans. Null: no shape known. */
  touch: { r: number; lo: number; hi: number } | null;
  /** Something your body passes through and touches (Ethereal | ReportCollisions), and no creature, portal, door or item. */
  field: boolean;
  /** Not named under the pointer (ObjectDescriptionFlag UiHidden 0x80), as nearly every sent hotspot is. */
  uiHidden: boolean;
}

/** Physics states a hotspot carries: Ethereal | ReportCollisions. */
export const HOTSPOT_STATE = 0x4 | 0x8;
/** The body's own spheres (human Setup 0x02000001: r 0.48, middles 0.475 and 1.35 over the feet). */
const BODY_R = 0.48;
const BODY_TOP = 1.83;
/** Kept past a touch, m. */
const CLEAR_M = 0.15;
/** A place learned only from being hurt: how far round the spot it is taken to reach, until standing there says less. */
export const LEARNED_R_M = 2.5;
const LEARNED_MIN_M = 0.5;
const LEARNED_KEEP = 60;
/** The cycle taken before two ticks have shown it, and its bounds (ms). */
const PERIOD_MS = 4000;
const PERIOD_MIN_MS = 1000;
const PERIOD_MAX_MS = 15_000;
/** Ticks further apart than this are two visits (ms). */
const EPISODE_MS = 20_000;
/** ACE's TriggerActivated sound comes in the same packet run as the line it belongs to (ms). */
const TRIGGER_MS = 1000;
/** A named place nobody has been hurt by yet stops counting once stood in this long (ms). */
const PRESUMED_CLEAR_MS = 26_000;

export interface HazardKind {
  what: string; vital: HazardVital; mask: string;
  min: number; max: number;
  /** The visit under way (or the last): its hits, their sum, first and last. */
  hits: number; sum: number; first: number; last: number;
  periodMs: number | null;
  /** The names of the sent objects found to be it. */
  names: Set<string>;
}

export interface HazardZone extends AvoidDisk {
  /** The object, or 0 for a place known only from being hurt there. */
  guid: number;
  what: string;
  vital: HazardVital;
  /** It hurt you here, or one just like it did; false: its name says it would. */
  proven: boolean;
}

interface Learned { x: number; y: number; z: number; r: number; mask: string; id: number }

const within = (d: AvoidDisk, p: { x: number; y: number; z: number }, extra = 0): boolean =>
  Math.hypot(d.x - p.x, d.y - p.y) < d.r + extra && Math.abs(d.z - p.z) <= (d.span ?? 3);

/** What the places of this session did to you, where they are, and whether you stand in one now. */
export class HazardBook {
  private kinds = new Map<string, HazardKind>();
  private restoring = new Set<string>();
  private learned: Learned[] = [];
  private cleared = new Set<number>();
  private trigger: { guid: number; at: number } | null = null;
  private lastTick: { mask: string; at: number; zone: number } | null = null;
  private inside = new Map<string, number>();
  private nextId = 1;

  /** ACE's TriggerActivated (0x95) on an object: the hotspot about to say its line. */
  triggered(guid: number, now: number): void { this.trigger = { guid: guid >>> 0, at: now }; }

  /**
   * A `place` or `restore` line while you stood at `me`. `justWere`: where you were in the second before it; the server
   * still had you there when it hurt you, so a pool you have just stepped out of is the one that did.
   */
  tick(l: HarmLine, now: number, me: { x: number; y: number; z: number }, objs: readonly HazardObject[], justWere: ReadonlyArray<{ x: number; y: number; z: number }> = []): void {
    const by = this.trigger && now - this.trigger.at <= TRIGGER_MS ? objs.find((o) => o.guid >>> 0 === this.trigger!.guid) : undefined;
    this.trigger = null;
    const touching = objs.filter((o) => o.field && o.touch && within(HazardBook.disk(o), me, 0.3));
    // The one the server named; else one you touch whose name says the same; else the only one you touch.
    const src = by ?? touching.find((o) => elementOf(o.name) === l.what)
      ?? objs.find((o) => o.field && o.touch && elementOf(o.name) === l.what && justWere.some((p) => within(HazardBook.disk(o), p))) ?? (touching.length === 1 ? touching[0] : undefined);
    if (l.kind === 'restore') { if (src) this.restoring.add(src.name.toLowerCase()); return; }
    if (l.kind !== 'place') return;
    let k = this.kinds.get(l.mask);
    if (!k) this.kinds.set(l.mask, k = { what: l.what, vital: l.vital, mask: l.mask, min: l.amount, max: l.amount, hits: 0, sum: 0, first: now, last: -Infinity, periodMs: null, names: new Set() });
    if (now - k.last > EPISODE_MS) { k.hits = 0; k.sum = 0; k.first = now; k.min = k.max = l.amount; }
    k.hits++; k.sum += l.amount; k.last = now;
    k.min = Math.min(k.min, l.amount); k.max = Math.max(k.max, l.amount);
    if (k.hits > 1) k.periodMs = Math.min(PERIOD_MAX_MS, Math.max(PERIOD_MIN_MS, (now - k.first) / (k.hits - 1)));
    let zone = 0;
    if (src?.touch) { k.names.add(src.name.toLowerCase()); this.restoring.delete(src.name.toLowerCase()); this.cleared.delete(src.guid); zone = src.guid; }
    else {
      const near = this.learned.find((z) => z.mask === l.mask && Math.hypot(z.x - me.x, z.y - me.y) < 1 && Math.abs(z.z - me.z) < 1.5);
      if (near) { near.r = Math.max(near.r, Math.hypot(near.x - me.x, near.y - me.y) + LEARNED_MIN_M); zone = near.id; }
      else {
        const z: Learned = { x: me.x, y: me.y, z: me.z, r: LEARNED_R_M, mask: l.mask, id: -this.nextId++ };
        this.learned.push(z); zone = z.id;
        if (this.learned.length > LEARNED_KEEP) this.learned.shift();
      }
    }
    // Hurt here again: every stay counts anew.
    this.inside.clear();
    this.lastTick = { mask: l.mask, at: now, zone };
  }

  private static disk(o: HazardObject): AvoidDisk {
    const t = o.touch!;
    return { x: o.x, y: o.y, z: o.z + (t.lo + t.hi - BODY_TOP) / 2, r: t.r + BODY_R + CLEAR_M, span: (t.hi - t.lo + BODY_TOP) / 2 };
  }

  /** Every place known to hurt: the sent objects like one that hurt you (or named for it), and the spots you were hurt at. */
  zones(objs: readonly HazardObject[]): HazardZone[] {
    const out: HazardZone[] = [];
    for (const o of objs) {
      if (!o.field || !o.touch || this.cleared.has(o.guid)) continue;
      const n = o.name.toLowerCase();
      if (this.restoring.has(n)) continue;
      const k = [...this.kinds.values()].find((x) => x.names.has(n));
      const named = k ? null : o.uiHidden ? hazardName(o.name) : null;
      if (k || named) out.push({ ...HazardBook.disk(o), guid: o.guid, what: k?.what ?? named!, vital: k?.vital ?? 'health', proven: !!k });
    }
    for (const l of this.learned) { const k = this.kinds.get(l.mask)!; out.push({ x: l.x, y: l.y, z: l.z, r: l.r, span: 1.5, guid: l.id, what: k.what, vital: k.vital, proven: true }); }
    return out;
  }

  /**
   * Standing in one with nothing happening says it isn't there: a spot learned from one hurt shrinks to short of you, an
   * object that never ticks is left out. Called as time goes by with where you are.
   */
  stand(now: number, me: { x: number; y: number; z: number }, zones: readonly HazardZone[]): void {
    const seen = new Set<string>();
    for (const z of zones) {
      if (!within(z, me)) continue;
      const key = String(z.guid);
      seen.add(key);
      const since = this.inside.get(key);
      if (since === undefined) { this.inside.set(key, now); continue; }
      const kind = z.guid < 0 ? this.kinds.get(this.learned.find((l) => l.id === z.guid)?.mask ?? '') : undefined;
      const wait = z.proven ? 3 * (kind?.periodMs ?? PERIOD_MS) + 1000 : PRESUMED_CLEAR_MS;
      if (now - since < Math.max(wait, z.guid < 0 ? 0 : PRESUMED_CLEAR_MS)) continue;
      this.inside.delete(key);
      if (z.guid > 0) { this.cleared.add(z.guid); continue; }
      const i = this.learned.findIndex((l) => l.id === z.guid);
      if (i < 0) continue;
      const r = Math.hypot(z.x - me.x, z.y - me.y) - 0.3;
      if (r < LEARNED_MIN_M) this.learned.splice(i, 1); else this.learned[i].r = r;
    }
    for (const k of this.inside.keys()) if (!seen.has(k)) this.inside.delete(k);
  }

  /** The place hurting you now: its last hit was within about two of its cycles, and you still stand in it. */
  here(now: number, me: { x: number; y: number; z: number }, zones: readonly HazardZone[]): HazardKind | null {
    const t = this.lastTick;
    if (!t) return null;
    const k = this.kinds.get(t.mask)!;
    if (now - t.at > 2.2 * (k.periodMs ?? PERIOD_MS) + 500) return null;
    const own = zones.find((z) => z.guid === t.zone);
    return (own && within(own, me)) || zones.some((z) => z.proven && z.what === k.what && within(z, me)) ? k : null;
  }

  /** Kinds that hurt you since `since`. */
  since(since: number): HazardKind[] { return [...this.kinds.values()].filter((k) => k.last > since); }
}

/** The zone a point (feet) is in, or null. */
export function zoneAt(zones: readonly HazardZone[], p: { x: number; y: number; z: number }, extra = 0): HazardZone | null {
  return zones.find((z) => within(z, p, extra)) ?? null;
}

/** "acid, 31-34 health about every 3 s, 5 hits". */
export function hazardText(k: HazardKind): string {
  const amt = k.min === k.max ? `${k.max}` : `${k.min}-${k.max}`;
  return `${k.what}, ${amt} ${k.vital}${k.hits > 1 && k.periodMs ? ` about every ${Math.max(1, Math.round(k.periodMs / 1000))} s` : ''}, ${k.hits} hit${k.hits === 1 ? '' : 's'}`;
}

/** How far past a zone's edge a step off goes (m), and how far a way out is looked for in a straight line. */
export const STEP_OFF_CLEAR_M = 0.9;
export const STEP_OFF_REACH_M = 20;

/**
 * Where to step off to from `me`: the nearest point clear of every zone that a straight walk reaches (`walks`), else the
 * newest point of the way you came by (`trail`, newest first) that is clear. Null: neither.
 */
export function wayOut(me: { x: number; y: number; z: number }, zones: readonly HazardZone[], walks: ((to: { x: number; y: number }) => { x: number; y: number; z: number } | null) | null,
  trail: ReadonlyArray<{ x: number; y: number; z: number }>): { x: number; y: number; z: number; by: 'straight' | 'trail' } | null {
  const bad = (p: { x: number; y: number; z: number }): boolean => !!zoneAt(zones, p, STEP_OFF_CLEAR_M);
  let best: { x: number; y: number; z: number; d: number } | null = null;
  for (let i = 0; walks && i < 16; i++) {
    const a = (i * Math.PI) / 8;
    for (let n = 1; n <= STEP_OFF_REACH_M * 10; n++) {
      const d = n / 10;
      if (best && d >= best.d) break;
      const to = { x: me.x + d * Math.sin(a), y: me.y + d * Math.cos(a), z: me.z };
      if (bad(to)) continue;
      const got = walks(to);
      // Short of it: a wall that way, and nothing farther along either.
      if (!got || Math.hypot(got.x - to.x, got.y - to.y) > 0.3) break;
      if (bad(got)) continue;
      best = { ...got, d };
      break;
    }
  }
  if (best) return { x: best.x, y: best.y, z: best.z, by: 'straight' };
  const back = trail.find((p) => !bad(p));
  return back ? { x: back.x, y: back.y, z: back.z, by: 'trail' } : null;
}
