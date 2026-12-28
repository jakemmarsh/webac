/**
 * TELEM.bolt-no-effect (2026-12-26, BUG.ace-bolts-silent-after-cast-walk) — one `bolt_no_effect` client_world event when
 * a projectile spell the player cast at a creature ended with nothing: no damage line, no resist, no fizzle, no refusal,
 * no kill. A mage on a live ACE server cast war bolts for two minutes that did nothing, each a steady 5.4 s, until it
 * walked 6 m. The event says which of these it was (`read`; docs/monitoring.md):
 *
 *  - the server showed no sign of casting: `no_sign`. ACE turns the caster first and does everything else when the turn
 *    ends (Player_Magic.cs TurnTo_Magic → OnMoveComplete_Magic → DoWindup, CreatePlayerSpell, DoSpellWords), so a turn it
 *    never finished shows no words, no gesture, no mana spent, and mostly no UseDone;
 *  - it cast, and dropped the bolt without a word (WorldObject_Magic.cs LaunchSpellProjectiles, SpellProjectile.cs):
 *    `no_bolt` AddObject failed, so no object was ever sent; `born_hit` it hit something as it entered the world
 *    (ProjectileImpact ran before the create, which then already says Ethereal); `born_blocked` IsProjectileVisible said
 *    no line back to the caster (Launch and Explode at the spawn place); `hit_thing` it flew and ended on something that
 *    is no creature; `at_target` it ended on the target, which took nothing; `expired` it never hit anything.
 *
 * Fed from the wire handlers, so a cast by hand is judged like the agent's. It only watches: nothing here changes a cast,
 * a turn or a move. Every era: AC1999's speech carries no type (`speechTyped`), its refusals come as a WeenieError
 * before a UseDone of 0, and its Launch / Explode numbers are the same (PlayScript1999.ts).
 *
 * Counts, metres, ms and a hex cell. The target can be a player, so its name is sent only when the era's own monster
 * table lists it (UnheldAttackerReporter's rule).
 */
import { ChatMessageType, PhysicsState, WeenieError, WeenieErrorWithString } from '@ac/shared';
import { TelemetryOutbox, defaultTelemetrySend, type TelemetrySend } from './TelemetryOutbox.js';
import { BOLT_REACHED, CAST_OUTCOME, COMPONENTS_BURNED, MANA_DRAINED, incomingCombat } from '../agent/castLines.js';
import { parseOwnHitLine } from '../agent/ownHitLine.js';
import { wrapPi } from '../scene/AcHeading.js';

/** After the UseDone, this long for the damage line of a bolt still on its way (it mostly comes before). */
export const BOLT_SETTLE_MS = 2_500;
/** A bolt still flying then is waited for up to this long after the UseDone. */
export const BOLT_FLIGHT_MAX_MS = 10_000;
/** No UseDone by now: the cast is unanswered. The longest windup is under 8 s on every server. */
export const BOLT_UNANSWERED_MS = 15_000;
/** Nothing at all from the server for this long: the link is what is silent, not the cast. */
export const BOLT_LINK_QUIET_MS = 5_000;
/** Events per {@link BOLT_WINDOW_MS}: a lone bolt that flew into something is everyday; a run, or a cast with no bolt, is not. */
export const BOLT_WINDOW_MS = 10 * 60_000;
export const PLAIN_PER_WINDOW = 3;
export const ODD_PER_WINDOW = 6;
/** A bolt starts within this of its caster's body (ACE and the GDL family place it at the caster's own radius). */
const SPAWN_M = 4;
/** "Beside" the body, or the bolt's line. */
export const CROWD_M = 3;
/** Standing in the same spot (the agent's own rule for a repeated miss). */
const SPOT_M = 0.75;
const SPOT_MS = 60_000;
/** Launch and Explode sent in the create's own server tick arrive together; this allows for the link. */
const AT_ONCE_MS = 150;
const AT_TARGET_M = 2;
/**
 * A GDL-family server (Dark Majesty worlds, AC1999) explodes a bolt itself once it is the spell's range from the caster
 * (CSpellProjectile::Tick, SpellProjectile.cpp), and that range is capped at 75 m (DetermineSpellRange). It hit nothing.
 * The bolt starts about 1 m out and the check runs once a tick, so the flight reads 74.3 to 75.0 m (prod, 2026-12-27).
 */
const RANGE_END_M = [73.5, 77] as const;

const PS_LAUNCH = 4, PS_EXPLODE = 5; // PlayScript.Launch / Explode: the same number in every era

export const BOLT_READS = ['no_sign', 'no_bolt', 'born_hit', 'born_blocked', 'hit_thing', 'at_target', 'expired', 'unclear'] as const;
export type BoltRead = typeof BOLT_READS[number];
export const BOLT_ENDS = ['explode', 'state', 'delete', 'flying'] as const;
export type BoltEnd = typeof BOLT_ENDS[number];

/** World metres: x east, y north, z up. */
export interface Place { x: number; y: number; z: number }
export interface BoltObject extends Place { creature: boolean; corpse: boolean; dying: boolean; name: string }

/** What the reporter may look at. Each read is null when the client doesn't know. */
export interface BoltWorld {
  /** Our body as drawn; `heading` in AC radians (0 north, counter-clockwise). */
  body(): (Place & { heading: number }) | null;
  object(guid: number): BoltObject | null;
  /** Every other object in the world (bodies and corpses are picked out here). */
  objects(): Iterable<BoltObject & { guid: number }>;
  mana(): number | null;
  /** The server's last word on where we are. */
  echo(): (Place & { heading: number; at: number }) | null;
  cell(): number | null;
  sincePortalMs(): number | null;
  /** Ms since anything at all came from the server. */
  linkQuietMs(): number | null;
  /** The server was told to keep magic lines about this name from us (/squelch, /filter): a hit would be silent too. */
  linesMuted(name: string): boolean;
  hidden(): boolean;
  /** How far behind the server's messages the page ran, worst of the last 30-60 s (NetWorkerClient pageLagMaxMs). */
  pageLagMs?(): number | null;
}

export interface BoltNoEffectEvent {
  outcome: 'bolt_no_effect';
  era: string; server: string | null; trace: string; build: string;
  read: BoltRead;
  spellId: number; agent: boolean; hidden: boolean; cell: string | null; monster: string | null;
  /** Bolts in a row from this spot that did nothing (this one included); casts pressed while it was unanswered. */
  row: number; overlap: number;
  distM: number; dzM: number; targetMovedM: number | null;
  /** Send → our spell words, the components line, the first mana spent, UseDone. */
  wordsMs: number | null; compsMs: number | null; manaMs: number | null; doneMs: number | null;
  manaSent: number | null; manaLow: number | null; manaEnd: number | null; drained: boolean;
  /** Send → the first server move / turn order for us, and its first motion (the windup); how many of each. */
  turnMs: number | null; turns: number; gestureMs: number | null; gestures: number;
  /** Our last MoveToState before the cast; those after it; whether the cast's own stop went out. */
  movedAgoMs: number | null; movedKind: string | null; movesAfter: number; stopSent: boolean;
  /** Degrees between the heading and the bearing to the target: ours at the send, the server's last echo of us. */
  faceOffDeg: number; echoOffDeg: number | null; echoM: number | null; echoAgoMs: number | null;
  /** Our bolts seen, and the first one: send → create, born Ethereal, where from us; create → Launch / Explode / SetState / delete. */
  bolts: number; boltMs: number | null; boltEthereal: boolean | null; boltM: number | null; boltDzM: number | null;
  launchMs: number | null; explodeMs: number | null; stateMs: number | null; deleteMs: number | null;
  /** How it ended, when (from the create), how far it had flown, and how far from the target's middle that was. */
  boltEnd: BoltEnd | null; lifeMs: number | null; flownM: number | null; endTargetM: number | null;
  otherBolts: number; loneLaunches: number; loneExplodes: number;
  /** OBS.gdl-bolt-no-bolt-point-blank — the nearest of `otherBolts` as it was created: how far from us, its speed toward the target and toward us (m/s, negative = away). */
  otherM: number | null; otherToTarget: number | null; otherToUs: number | null;
  /** Within 3 m of our body, and of the line to the target (the target left out): the most seen at once. */
  nearCreatures: number; nearCorpses: number; lineCreatures: number; lineCorpses: number;
  sincePortalMs: number | null; sinceFailMs: number | null; pageLagMs: number | null;
}

export interface BoltOutcomeReporterOptions {
  endpoint: string | null;
  build: string;
  trace: string;
  era: () => string;
  server: () => string | null;
  /** Null outside the world. */
  world: () => BoltWorld | null;
  /** False where speech comes with no type (AC1999): any speech of ours is then taken for the words. */
  speechTyped: () => boolean;
  monsterNames?: () => Promise<string[]>;
  now?: () => number;
  send?: TelemetrySend;
}

interface Bolt {
  guid: number; at: number; ethereal: boolean; from: Place; last: Place; fromBody: number; dz: number;
  launch: number | null; explode: number | null; state: number | null; deleted: number | null;
  end: BoltEnd | null; endAt: number | null;
}

interface Watch {
  spellId: number; target: number; agent: boolean; at: number;
  body: Place & { heading: number }; targetAt: Place; targetLast: Place; name: string;
  manaSent: number | null; manaLow: number | null; manaAt: number | null; drained: boolean;
  words: number | null; comps: number | null; done: number | null;
  turn: number | null; turns: number; gesture: number | null; gestures: number;
  movedAgo: number | null; movedKind: string | null; movesAfter: number; stopSent: boolean;
  sinceFail: number | null; overlap: number; busyAnswers: number; notBefore: number;
  bolts: Bolt[]; otherBolts: number; other: { m: number; toTarget: number; toUs: number } | null;
  lone: Map<number, { launch: number | null; explode: number | null }>;
  crowd: [number, number, number, number];
}

/** The GDL family and AC1999 answer a press made during a cast with the error, then at once a UseDone of 0. */
const BUSY_DONE_MS = 250;

const tenth = (v: number): number => Math.round(v * 10) / 10;
const flat = (a: Place, b: Place): number => Math.hypot(a.x - b.x, a.y - b.y);
const gap = (a: Place, b: Place): number => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const place = (p: Place): Place => ({ x: p.x, y: p.y, z: p.z });
/** Degrees (0–180) between a heading and the bearing from `a` to `b`. */
const offDeg = (heading: number, a: Place, b: Place): number => Math.round(Math.abs(wrapPi(heading - Math.atan2(a.x - b.x, b.y - a.y))) * 180 / Math.PI);
const segment = (p: Place, a: Place, b: Place): number => {
  const dx = b.x - a.x, dy = b.y - a.y, l2 = dx * dx + dy * dy;
  const t = l2 > 0 ? Math.min(1, Math.max(0, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2)) : 0;
  return gap(p, { x: a.x + t * dx, y: a.y + t * dy, z: a.z + t * (b.z - a.z) });
};

export class BoltOutcomeReporter {
  private readonly outbox: TelemetryOutbox;
  private readonly now: () => number;
  private watches: Watch[] = [];
  private move: { at: number; kind: string; n: number } = { at: 0, kind: '', n: 0 };
  /** A cast not judged (a self spell, one the server queued) that the next UseDone may be about. */
  private otherAt: number | null = null;
  /** The last "too busy" error with no UseDone since. */
  private busyAt: number | null = null;
  private failAt: number | null = null;
  private lastTick: number | null = null;
  private run: (Place & { n: number; at: number }) | null = null;
  private readonly plainTimes: number[] = [];
  private readonly oddTimes: number[] = [];
  /** Events the rate cap held back. */
  capped = 0;

  constructor(private readonly opts: BoltOutcomeReporterOptions) {
    this.now = opts.now ?? (() => performance.now());
    this.outbox = new TelemetryOutbox(opts.send ?? defaultTelemetrySend, this.now, true);
  }

  /** Thrown away by {@link guard} outside the world. */
  private get world(): BoltWorld {
    const w = this.opts.world();
    if (!w) throw new Error('not in the world');
    return w;
  }

  /** Telemetry never breaks what it watches. */
  private guard(f: () => void): void { try { f(); } catch { /* telemetry only */ } }

  /** The MoveToStates sent so far: read before the cast's own stop goes out, and given to {@link castSent}. */
  get lastMove(): { at: number; kind: string; n: number } { return { ...this.move }; }

  /** A cast went out. Only a projectile at another creature is watched. */
  castSent(c: { spellId: number; target: number | null; projectile: boolean; agent: boolean; move: { at: number; kind: string; n: number } }): void {
    this.guard(() => {
      const now = this.now();
      // Pressed while one is unanswered: refused as too busy, or queued by the server. Neither is judged by itself.
      const open = this.unanswered();
      if (open) { open.overlap++; return; }
      const behind = this.otherAt !== null && now - this.otherAt < BOLT_UNANSWERED_MS;
      this.otherAt = now; // until it is watched, below
      if (behind) return; // the next UseDone is the earlier cast's
      const w = this.world;
      const body = w.body(), t = c.target === null ? null : w.object(c.target);
      if (!c.projectile || !body || !t || !t.creature || t.dying || w.linesMuted(t.name)) return;
      const mana = w.mana();
      const watch: Watch = {
        spellId: c.spellId, target: c.target!, agent: c.agent, at: now,
        body: { ...place(body), heading: body.heading }, targetAt: place(t), targetLast: place(t), name: t.name,
        manaSent: mana, manaLow: mana, manaAt: null, drained: false, words: null, comps: null, done: null,
        turn: null, turns: 0, gesture: null, gestures: 0,
        movedAgo: c.move.n ? now - c.move.at : null, movedKind: c.move.n ? c.move.kind : null, movesAfter: 0, stopSent: this.move.n > c.move.n,
        sinceFail: this.failAt === null ? null : now - this.failAt, overlap: 0, busyAnswers: 0, notBefore: 0,
        bolts: [], otherBolts: 0, other: null, lone: new Map(), crowd: [0, 0, 0, 0],
      };
      this.watches.push(watch);
      this.otherAt = null;
      this.countCrowd(watch);
    });
  }

  /** The cast the server has not answered yet. */
  private unanswered(): Watch | null {
    const w = this.watches[this.watches.length - 1];
    return w && w.done === null ? w : null;
  }

  /** The newest cast: what the server says of a cast now is about it. */
  private get newest(): Watch | null { return this.watches[this.watches.length - 1] ?? null; }

  /** Our own speech, as the server sends it back. */
  ownSpeech(chatType: number): void {
    this.guard(() => {
      const w = this.unanswered();
      if (!w || w.words !== null || (this.opts.speechTyped() && chatType !== ChatMessageType.Spellcasting)) return;
      w.words = this.now() - w.at;
      this.countCrowd(w);
    });
  }

  /** A line of the server's own (never another player's speech). */
  serverLine(text: string): void {
    this.guard(() => {
      const w = this.newest;
      if (!w) return;
      if (COMPONENTS_BURNED.test(text)) { w.comps ??= this.now() - w.at; this.countCrowd(w); return; }
      if (MANA_DRAINED.test(text)) { w.drained = true; return; }
      if (incomingCombat(text)) return;
      if (BOLT_REACHED.test(text) || parseOwnHitLine(text)) { this.reached(); return; }
      if (/you've earned [\d,]+ experience/i.test(text)) return; // a fellow's kill, a quest: nothing about this bolt
      if (!CAST_OUTCOME.test(text) && !/too far away|disrupted|not trained|from the attack/i.test(text)) return;
      // An enchantment bolt's "You cast X on Y" can come after the UseDone; so can the wall an arrow or bolt is said to hit.
      if (text.toLowerCase().includes(w.name.toLowerCase()) || /hit the environment/i.test(text)) this.reached();
      else if (w.done === null) this.refused(); // later, it is about the next cast or something else
    });
  }

  /** A WeenieError, with its text's name or without. The GDL family sends a cast's refusal here, before a UseDone of 0. */
  weenieError(code: number): void {
    this.guard(() => {
      if (code === WeenieError.YourSpellFizzled) this.failAt = this.now(); // a self spell's too
      this.busyAt = code === WeenieError.YoureTooBusy ? this.now() : null;
      const w = this.unanswered();
      // "You fail to affect X because …": the bolt got there and the server says why it did nothing, after the cast's own
      // end (two players who are no player killers, Coldeve 2026-12-27: three `at_target` / `hit_thing`).
      if (!w && code >= WeenieErrorWithString.YouFailToAffect_YouCannotAffectAnyone && code <= WeenieErrorWithString.YouFailToAffect_AcrossHouseBoundary) { this.reached(); return; }
      if (!w || !code || (code === WeenieError.YoureTooBusy && w.overlap > w.busyAnswers)) return;
      this.refused();
    });
  }

  useDone(sent: number): void {
    this.guard(() => {
      // An extra press's "too busy" came just before as an error of its own: this 0 completes that press, not the cast.
      const code = sent === 0 && this.busyAt !== null && this.now() - this.busyAt < BUSY_DONE_MS ? WeenieError.YoureTooBusy : sent;
      this.busyAt = null;
      const w = this.unanswered();
      if (!w) { if (code !== WeenieError.YoureTooBusy) this.otherAt = null; return; } // too busy: an extra press's, the cast's own is still to come
      if (code === WeenieError.YoureTooBusy && w.overlap > w.busyAnswers) { w.busyAnswers++; return; } // the later press's answer
      if (w.overlap > w.busyAnswers) this.otherAt = this.now(); // a press the server queued runs now
      if (code) { this.refused(); return; }
      w.done = this.now() - w.at;
      this.countCrowd(w);
    });
  }

  /** "You killed …": the bolt that did it has no damage line. */
  killed(): void { this.reached(); }

  /** A bolt of ours arrived. With two casts open the line can be either's, so neither is reported. */
  private reached(): void {
    // Landed before the server's UseDone for it (a close target): that answer is still to come, and is not the next
    // press's. A mage tapping the cast key at 1.8 m read as `no_sign` in 85 ms (Coldeve, 2026-12-27).
    if (this.unanswered()) this.otherAt = this.now();
    this.watches = [];
    this.run = null;
  }

  /** Fizzled, refused or interrupted: the server said why. */
  private refused(): void { this.watches.pop(); this.failAt = this.now(); }

  mana(value: number): void {
    this.guard(() => {
      const w = this.unanswered();
      if (!w || w.manaSent === null) return;
      if (value < (w.manaLow ?? w.manaSent)) w.manaLow = value;
      if (value < w.manaSent) w.manaAt ??= this.now() - w.at;
    });
  }

  /** A server movement message for our own body: 6–9 are its MoveTo / TurnTo orders, 0 a motion (the windup's gestures). */
  serverMotion(note: { movementType: number }): void {
    this.guard(() => {
      const w = this.unanswered();
      if (!w) return;
      if (note.movementType >= 6 && note.movementType <= 9) { w.turn ??= this.now() - w.at; w.turns++; }
      else { w.gesture ??= this.now() - w.at; w.gestures++; }
    });
  }

  /** A MoveToState of ours went out; `kind` is moveToStateMotionCode's. */
  moveSent(kind: string): void {
    this.move = { at: this.now(), kind, n: this.move.n + 1 };
    const w = this.unanswered();
    if (w) w.movesAfter++;
  }

  /** A new object came from the server. */
  objectCreated(o: Place & { guid: number; state: number; vx: number; vy: number }): void {
    this.guard(() => {
      const w = this.newest, body = this.world.body();
      if (!w || !body || !(o.state & PhysicsState.Missile)) return;
      const from = place(o), d = flat(from, body), t = w.targetLast;
      const toward = o.vx * (t.x - o.x) + o.vy * (t.y - o.y);
      if (d > SPAWN_M || Math.abs(o.z - body.z) > SPAWN_M || (Math.hypot(o.vx, o.vy) > 0.01 && toward <= 0)) {
        if (d <= 10) {
          w.otherBolts++;
          const speedTo = (p: Place): number => (o.vx * (p.x - o.x) + o.vy * (p.y - o.y)) / (flat(p, from) || 1);
          if (!w.other || d < w.other.m) w.other = { m: d, toTarget: speedTo(t), toUs: speedTo(body) };
        }
        return;
      }
      const early = w.lone.get(o.guid);
      w.lone.delete(o.guid);
      const now = this.now();
      w.bolts.push({
        guid: o.guid, at: now, ethereal: (o.state & PhysicsState.Ethereal) !== 0, from, last: from, fromBody: d, dz: o.z - body.z,
        launch: early?.launch != null ? 0 : null, explode: early?.explode != null ? 0 : null, state: null, deleted: null,
        end: early?.explode != null ? 'explode' : null, endAt: early?.explode != null ? now : null,
      });
      this.countCrowd(w);
    });
  }

  private boltOf(guid: number): Bolt | null {
    for (const w of this.watches) { const b = w.bolts.find((x) => x.guid === guid); if (b) return b; }
    return null;
  }

  private endBolt(b: Bolt, end: BoltEnd): void {
    if (b.end) return;
    this.follow(b);
    b.end = end; b.endAt = this.now();
  }

  /** PlayEffect (0xF755): `known` = the client holds the object. */
  script(guid: number, type: number, known: boolean): void {
    this.guard(() => {
      if (type !== PS_LAUNCH && type !== PS_EXPLODE) return;
      const now = this.now(), b = this.boltOf(guid);
      if (b) {
        if (type === PS_LAUNCH) b.launch ??= now - b.at;
        else { b.explode ??= now - b.at; this.endBolt(b, 'explode'); }
        return;
      }
      const w = this.newest;
      if (known || !w) return;
      const l = w.lone.get(guid) ?? { launch: null, explode: null };
      if (type === PS_LAUNCH) l.launch ??= now; else l.explode ??= now;
      w.lone.set(guid, l);
    });
  }

  /** SetState: ACE's ProjectileImpact stops the bolt with Ethereal | NoDraw, sent just before its Explode. */
  state(guid: number, state: number): void {
    this.guard(() => {
      const b = this.boltOf(guid);
      if (!b || b.state !== null) return;
      this.follow(b);
      b.state = this.now() - b.at;
      if (state & (PhysicsState.Ethereal | PhysicsState.NoDraw)) this.endBolt(b, 'state');
    });
  }

  /** Called before the object leaves the client's table. */
  deleted(guid: number): void {
    this.guard(() => {
      const b = this.boltOf(guid);
      if (!b || b.deleted !== null) return;
      this.endBolt(b, 'delete');
      b.deleted = this.now() - b.at;
    });
  }

  /** Where a flying bolt is drawn now. */
  private follow(b: Bolt): void {
    if (b.end) return;
    const o = this.world.object(b.guid);
    if (o) b.last = place(o);
  }

  private countCrowd(w: Watch): void {
    const body = this.world.body();
    if (!body) return;
    const n: [number, number, number, number] = [0, 0, 0, 0];
    for (const o of this.world.objects()) {
      if (o.guid === w.target || !(o.creature || o.corpse)) continue;
      const c = o.corpse ? 1 : 0;
      if (gap(o, body) <= CROWD_M) n[c]++;
      if (segment(o, body, w.targetLast) <= CROWD_M) n[2 + c]++;
    }
    for (let i = 0; i < 4; i++) w.crowd[i] = Math.max(w.crowd[i], n[i]);
  }

  /** Every frame. */
  tick(): void {
    const now = this.now();
    const paused = this.lastTick !== null && now - this.lastTick > 2_000;
    this.lastTick = now;
    if (!this.watches.length) return;
    this.guard(() => {
      for (const w of [...this.watches]) {
        // The page was stopped (a sleeping tab): what came meanwhile is still being read.
        if (paused) w.notBefore = now + BOLT_SETTLE_MS;
        const t = this.world.object(w.target);
        const since = this.world.sincePortalMs();
        // Dead, dying or gone: its outcome. Teleported: the cast ended there.
        if (!t || t.dying || (since !== null && since < now - w.at)) { this.drop(w); continue; }
        w.targetLast = place(t);
        for (const b of w.bolts) this.follow(b);
        if (now < w.notBefore) continue;
        if (w.done === null) { if (now - w.at >= BOLT_UNANSWERED_MS) this.finish(w); continue; }
        const settled = now - w.at - w.done;
        if (settled >= BOLT_FLIGHT_MAX_MS || (settled >= BOLT_SETTLE_MS && w.bolts.every((b) => b.end))) this.finish(w);
      }
    });
  }

  private drop(w: Watch): void { this.watches = this.watches.filter((x) => x !== w); }

  private finish(w: Watch): void {
    this.drop(w);
    const world = this.world, now = this.now();
    const body = world.body();
    if (!body || (world.linkQuietMs() ?? 0) > BOLT_LINK_QUIET_MS || world.linesMuted(w.name)) return;
    const same = this.run && now - this.run.at < SPOT_MS && flat(this.run, w.body) < SPOT_M;
    const row = same ? this.run!.n + 1 : 1;
    this.run = { ...place(w.body), n: row, at: now };

    const b = w.bolts[0] ?? null;
    const read = readOf(w, b);
    const plain = row === 1 && b !== null;
    if (!this.allow(plain ? this.plainTimes : this.oddTimes, plain ? PLAIN_PER_WINDOW : ODD_PER_WINDOW)) return;
    const echo = world.echo(), cell = world.cell(), lone = [...w.lone.values()];
    const r = (v: number | null): number | null => (v === null ? null : Math.round(v));
    const ev: BoltNoEffectEvent = {
      outcome: 'bolt_no_effect',
      era: this.opts.era(), server: this.opts.server(), trace: this.opts.trace, build: this.opts.build,
      read, spellId: w.spellId, agent: w.agent, hidden: world.hidden(), cell: cell ? (cell >>> 0).toString(16).padStart(8, '0') : null, monster: null,
      row, overlap: w.overlap,
      distM: tenth(flat(w.body, w.targetAt)), dzM: tenth(w.targetAt.z - w.body.z), targetMovedM: tenth(flat(w.targetAt, w.targetLast)),
      wordsMs: r(w.words), compsMs: r(w.comps), manaMs: r(w.manaAt), doneMs: r(w.done),
      manaSent: w.manaSent, manaLow: w.manaLow, manaEnd: world.mana(), drained: w.drained,
      turnMs: r(w.turn), turns: w.turns, gestureMs: r(w.gesture), gestures: w.gestures,
      movedAgoMs: r(w.movedAgo), movedKind: w.movedKind, movesAfter: w.movesAfter, stopSent: w.stopSent,
      faceOffDeg: offDeg(w.body.heading, w.body, w.targetAt),
      echoOffDeg: echo ? offDeg(echo.heading, echo, w.targetLast) : null, echoM: echo ? tenth(gap(echo, body)) : null, echoAgoMs: echo ? r(now - echo.at) : null,
      bolts: w.bolts.length, boltMs: b ? r(b.at - w.at) : null, boltEthereal: b ? b.ethereal : null, boltM: b ? tenth(b.fromBody) : null, boltDzM: b ? tenth(b.dz) : null,
      launchMs: r(b?.launch ?? null), explodeMs: r(b?.explode ?? null), stateMs: r(b?.state ?? null), deleteMs: r(b?.deleted ?? null),
      boltEnd: b ? b.end ?? 'flying' : null, lifeMs: b && b.endAt !== null ? r(b.endAt - b.at) : null,
      flownM: b ? tenth(gap(b.from, b.last)) : null, endTargetM: b ? tenth(flat(b.last, w.targetLast)) : null,
      otherBolts: w.otherBolts, otherM: w.other && tenth(w.other.m), otherToTarget: w.other && tenth(w.other.toTarget), otherToUs: w.other && tenth(w.other.toUs), loneLaunches: lone.filter((l) => l.launch !== null).length, loneExplodes: lone.filter((l) => l.explode !== null).length,
      nearCreatures: w.crowd[0], nearCorpses: w.crowd[1], lineCreatures: w.crowd[2], lineCorpses: w.crowd[3],
      sincePortalMs: r(world.sincePortalMs()), sinceFailMs: r(w.sinceFail), pageLagMs: r(world.pageLagMs?.() ?? null),
    };
    const post = (monster: string | null): void => {
      if (!this.opts.endpoint) return;
      this.outbox.retry();
      this.outbox.post(this.opts.endpoint, JSON.stringify({ ...ev, monster }));
    };
    const key = w.name.trim().toLowerCase();
    if (!this.opts.monsterNames) post(null);
    else void this.opts.monsterNames().then((all) => all.find((n) => n.toLowerCase() === key) ?? null, () => null).then(post).catch(() => undefined);
  }

  /** A sliding window's cap. */
  private allow(times: number[], max: number): boolean {
    const now = this.now();
    while (times.length && now - times[0] >= BOLT_WINDOW_MS) times.shift();
    if (times.length >= max) { this.capped++; return false; }
    times.push(now);
    return true;
  }

  /** Another character's session, or this one's end: nothing of it carries over. */
  sessionStarted(): void {
    this.watches = [];
    this.run = null;
    this.otherAt = null;
    this.failAt = null;
    this.move = { at: 0, kind: '', n: 0 };
  }

  /** online → retry; a hidden page sends what waits (keepalive fetch), a leaving one by beacon. */
  install(win: Pick<Window, 'addEventListener'>, doc: Pick<Document, 'addEventListener'> & { visibilityState?: string }): void {
    this.outbox.install(win);
    win.addEventListener('pagehide', () => this.outbox.retry(true));
    doc.addEventListener('visibilitychange', () => { if (doc.visibilityState === 'hidden') this.outbox.retry(true); });
  }
}

/** Which of the header's cases the signs add up to. */
function readOf(w: Watch, b: Bolt | null): BoltRead {
  if (!b) {
    if (w.lone.size) return 'unclear'; // a bolt we were never told of played its scripts
    if (w.other && w.other.m <= SPAWN_M) return 'unclear'; // it began where ours would, but not toward the target: ours or a neighbour's
    return w.words !== null || w.comps !== null || (w.manaAt !== null && !w.drained) ? 'no_bolt' : 'no_sign';
  }
  const flown = gap(b.from, b.last), end = b.explode ?? (b.end === 'state' ? b.state : null);
  if (end !== null && end <= AT_ONCE_MS && flown < 0.5) return b.ethereal ? 'born_hit' : 'born_blocked';
  if (end !== null) {
    if (flat(b.last, w.targetLast) <= AT_TARGET_M) return 'at_target';
    return flown >= RANGE_END_M[0] && flown <= RANGE_END_M[1] ? 'expired' : 'hit_thing';
  }
  return b.end === 'delete' ? 'expired' : 'unclear';
}
