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
 * a turn or a move. The agent asks it two things: whether its last bolt died where it was made ({@link
 * BoltOutcomeReporter.diedAtBirth}, BUG.routine-stays-on-dead-bolt-spot), and how wide its bolts are (`boltRadius`). Every era: AC1999's speech carries no type (`speechTyped`), its refusals come as a WeenieError
 * before a UseDone of 0, and its Launch / Explode numbers are the same (PlayScript1999.ts).
 *
 * OBS.bolt-no-sign-tapped-key (2026-12-28) — a UseDone names no request, so one owed to an earlier press must not be read
 * as the new cast's. ACE owes one after the player is already told how a cast ended: its FinishCast sends a bare UseDone
 * when the recoil is over, about a second after "Your spell fizzled." or a target gone (Player_Magic.cs DoCastSpell,
 * DoCastSpell_Inner), and a second one after an out-of-range UseDone. It owes one to every Use (Player_Use.cs
 * TryUseItem), a bare one within 0.1 s when a cast or a step breaks off its walk (Player_Move.cs MoveToChain). `others`
 * holds those; a cast sent while one is owed is not judged. What is left under `no_sign` with a UseDone is then a cast
 * the server took outside magic mode (`stance`, `srvStance`) or an answer nobody asked for (`owed`).
 *
 * Counts, metres, ms and a hex cell. The target can be a player, so its name is sent only when the era's own monster
 * table lists it (UnheldAttackerReporter's rule).
 */
import { WindowCap } from './WindowCap.js';
import { ChatMessageType, PhysicsState, DEFAULT_PROJECTILE_RADIUS, WeenieError, WeenieErrorWithString } from '@ac/shared';
import { TelemetryOutbox, defaultTelemetrySend, type TelemetrySend } from './TelemetryOutbox.js';
import { BOLT_REACHED, CAST_OUTCOME, COMPONENTS_BURNED, MANA_DRAINED, incomingCombat } from '../agent/castLines.js';
import { parseOwnHitLine } from '../agent/ownHitLine.js';
import { wrapPi } from '../scene/AcHeading.js';

/** After the UseDone, and after the last bolt ended, this long for the damage line (it mostly comes before the UseDone). */
export const BOLT_SETTLE_MS = 2_500;
/** A bolt still flying then is waited for up to this long after the UseDone. */
export const BOLT_FLIGHT_MAX_MS = 10_000;
/** No UseDone by now: the cast is unanswered. The longest windup is under 8 s on every server. */
export const BOLT_UNANSWERED_MS = 15_000;
/** "{spell} cannot be cast on {target}.": the server refused the target (an NPC, a creature that takes no spells). */
const TARGET_REFUSED = /\bcannot be cast on\b/i;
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
 * A wall or tree on the bolt's path no further past its drawn end than this is what it hit, however near the target stands:
 * two bolts at a Raider Juggernaut 2 m behind a trunk read as `at_target` (Coldeve 0x133D0008, 2027-01-01; a lightning
 * bolt's sphere is 0.15 m, and the sweep meets the trunk at 5.25 m for 0.1 and 4.75 m for 0.2; they ended after 5).
 */
const SOLID_PAST_END_M = 0.5;
/**
 * And no more than this above or below its feet (a storey): a bolt cast from a ledge or over a shaft that ends on the floor
 * straight above the target hit that floor (Coldeve 2026-12-29: targets 14 to 24 m down read as `at_target`).
 */
const AT_TARGET_DZ_M = 4;
/**
 * A GDL-family server (Dark Majesty worlds, AC1999) explodes a bolt itself once it is the spell's range from the caster
 * (CSpellProjectile::Tick, SpellProjectile.cpp), and that range is capped at 75 m (DetermineSpellRange). It hit nothing.
 * The bolt starts about 1 m out and the check runs once a tick, so the flight reads 74.3 to 75.0 m (prod, 2026-12-27).
 */
const RANGE_END_M = [73.5, 77] as const;
/**
 * That end sets the delete 1 s after the Explode; a hit on the target sets it 0.5 s after (SpellProjectile.cpp Tick /
 * DoCollision). So a bolt that ran out of range just short of the target is told from one that reached it: the cast is
 * allowed on the distance less both radii (CheckTargetValidity), the flight ends on the distance between centres.
 */
const RANGE_END_DELETE_MS = 800;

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
  /** How long ago the message being handled reached the network worker: a page behind on its messages reads several at once. */
  behindMs?(): number | null;
  /** The style our character is in (a MotionStance). */
  stance?(): number | null;
  /** How far from `from` a sphere of `radius` meets the first wall, tree or other solid thing on the way to `to` (m; null: none). */
  solidOnPath?(from: Place, to: Place, radius: number): number | null;
  /** Requests with no UseDone yet (BusyCount), read before the cast counts itself. */
  owed?(): number | null;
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
  /** How far from its start the first wall, tree or other solid thing stands on its path, up to 0.5 m past its end (null: none). */
  solidM: number | null;
  /** That end above (+) or below the target's feet. */
  endTargetDzM: number | null;
  /** The nearest creature already dying as it ended, from that end: ACE's CalculateDamage answers a bolt that meets one with nothing. */
  dyingM: number | null;
  /**
   * How the server launched it (its create's velocity): degrees above (+) or below level, and off the bearing to the target
   * as we drew it then; and where that was, from the bolt (flat m, and its feet above + or below). A bolt sent down into the
   * ledge at a target we drew beside us was aimed at a place we did not have.
   */
  launchPitchDeg: number | null; launchOffDeg: number | null; launchTargetM: number | null; launchTargetDzM: number | null;
  /**
   * Where it was made and where it ended, in metres from the corner of `cell`'s landblock (x east, y north, z up), as a cell's own
   * coordinates are: a shot that did nothing can be fired again at the same spot (BUG.ace-bolts-silent-after-cast-walk).
   */
  fromX: number | null; fromY: number | null; fromZ: number | null; endX: number | null; endY: number | null; endZ: number | null;
  otherBolts: number; loneLaunches: number; loneExplodes: number;
  /** OBS.gdl-bolt-no-bolt-point-blank — the nearest of `otherBolts` as it was created: how far from us, its speed toward the target and toward us (m/s, negative = away). */
  otherM: number | null; otherToTarget: number | null; otherToUs: number | null;
  /** Within 3 m of our body, and of the line to the target (the target left out): the most seen at once. */
  nearCreatures: number; nearCorpses: number; lineCreatures: number; lineCorpses: number;
  sincePortalMs: number | null; sinceFailMs: number | null; pageLagMs: number | null;
  /** At the send: ms since the cast press before, the last UseDone and the last use / buy / sell; UseDones still owed. */
  sincePressMs: number | null; sinceDoneMs: number | null; sinceUseMs: number | null; owed: number | null;
  /** Uses, buys and sells sent while the cast was unanswered. */
  usesAfter: number;
  /** Our stance and the last one the server gave us, at the send (hex, the MotionStance's low 16 bits: 49 = Magic); how old that was. */
  stance: string | null; srvStance: string | null; srvStanceMs: number | null;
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
  guid: number; at: number; ethereal: boolean; radius: number; from: Place; last: Place; fromBody: number; dz: number;
  launch: number | null; explode: number | null; state: number | null; deleted: number | null;
  end: BoltEnd | null; endAt: number | null;
  /** When its create came in from the network ({@link BoltWorld.behindMs}), and from then to its end's message. */
  heard: number; lifeHeard: number | null;
  /** Its launch: pitch and bearing off the target, degrees (null: created still), and the target from it. */
  aim: { pitch: number | null; off: number | null; m: number; dz: number };
  /** The nearest dying creature as it ended (flat m). */
  dyingM: number | null;
}

interface Watch {
  spellId: number; target: number; agent: boolean; at: number;
  body: Place & { heading: number }; targetAt: Place; targetLast: Place; name: string;
  manaSent: number | null; manaLow: number | null; manaAt: number | null; drained: boolean;
  words: number | null; comps: number | null; done: number | null;
  turn: number | null; turns: number; gesture: number | null; gestures: number;
  movedAgo: number | null; movedKind: string | null; movesAfter: number; stopSent: boolean;
  sinceFail: number | null; overlap: number; usesAfter: number; atSend: AtSend; busyAnswers: number; notBefore: number;
  bolts: Bolt[]; otherBolts: number; other: { m: number; toTarget: number; toUs: number } | null;
  lone: Map<number, { launch: number | null; explode: number | null }>;
  crowd: [number, number, number, number];
}

type AtSend = Pick<BoltNoEffectEvent, 'sincePressMs' | 'sinceDoneMs' | 'sinceUseMs' | 'owed' | 'stance' | 'srvStance' | 'srvStanceMs'>;

/** When a UseDone comes, an earlier request older than this is taken as answered or never to be: one lost answer must not stop the watch for good. */
export const OWED_KEEP_MS = 2_000;
/** Refusals ACE sends in a UseDone from VerifySpellRange; after the windup its FinishCast sends another, bare. */
const RANGE_CODES: ReadonlySet<number> = new Set([WeenieError.MissileOutOfRange, WeenieError.YourSpellCannotBeCastInside, WeenieError.YourSpellCannotBeCastOutside]);
const styleHex = (v: number | null | undefined): string | null => (typeof v === 'number' && Number.isFinite(v) ? ((v >>> 0) & 0xffff).toString(16) : null);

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
  /**
   * UseDones owed to something else than a watched cast, oldest first: a press not judged (a self spell, a cast behind
   * another, a use), or (`press` false) the rest of a cast whose outcome is already known.
   */
  private others: { at: number; press: boolean }[] = [];
  private pressAt: number | null = null;
  private doneAt: number | null = null;
  private useAt: number | null = null;
  private srvStance: { style: number; at: number } | null = null;
  /** The last "too busy" error with no UseDone since. */
  private busyAt: number | null = null;
  private failAt: number | null = null;
  private lastTick: number | null = null;
  /** The last watch judged as having done nothing. */
  private settled: Watch | null = null;
  private run: (Place & { n: number; at: number }) | null = null;
  private readonly plainTimes = new WindowCap(PLAIN_PER_WINDOW, BOLT_WINDOW_MS);
  private readonly oddTimes = new WindowCap(ODD_PER_WINDOW, BOLT_WINDOW_MS);
  /**
   * The sphere of the last bolt of ours (m), for the agent's line of fire: lightning's is 0.15 m, flame and shock 0.1, the
   * others 0.04 to 0.05 (each Setup's sphere x the weenie's scale). No DAT table ties a spell to its bolt, so it is read off
   * the bolts themselves; swept at 0.1 m, a lightning bolt's way read open where it clips a trunk.
   */
  boltRadius: number = DEFAULT_PROJECTILE_RADIUS;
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
      const ago = (t: number | null): number | null => (t === null ? null : Math.round(now - t));
      const sincePressMs = ago(this.pressAt);
      this.pressAt = now;
      // Pressed while one is unanswered: refused as too busy, or queued by the server. Neither is judged by itself.
      const open = this.unanswered();
      if (open) { open.overlap++; return; }
      this.others = this.others.filter((o) => now - o.at < BOLT_UNANSWERED_MS);
      this.others.push({ at: now, press: true }); // until it is watched, below
      const w = this.world, owed = w.owed?.() ?? null;
      // The client still counts a request as unanswered that the messages here did not show (a press the server queued
      // behind a fizzle: Coldeve, 2026-12-28 07:59Z, owed 1): its UseDone comes first.
      while (owed && this.others.length <= owed) this.others.unshift({ at: now, press: false });
      if (this.others.length > 1) return; // the next UseDone is an earlier request's
      const body = w.body(), t = c.target === null ? null : w.object(c.target);
      if (!c.projectile || !body || !t || !t.creature || t.dying || w.linesMuted(t.name)) return;
      const mana = w.mana();
      const watch: Watch = {
        spellId: c.spellId, target: c.target!, agent: c.agent, at: now,
        body: { ...place(body), heading: body.heading }, targetAt: place(t), targetLast: place(t), name: t.name,
        manaSent: mana, manaLow: mana, manaAt: null, drained: false, words: null, comps: null, done: null,
        turn: null, turns: 0, gesture: null, gestures: 0,
        movedAgo: c.move.n ? now - c.move.at : null, movedKind: c.move.n ? c.move.kind : null, movesAfter: 0, stopSent: this.move.n > c.move.n,
        sinceFail: this.failAt === null ? null : now - this.failAt, overlap: 0, usesAfter: 0, busyAnswers: 0, notBefore: 0,
        atSend: {
          sincePressMs, sinceDoneMs: ago(this.doneAt), sinceUseMs: ago(this.useAt), owed,
          stance: styleHex(w.stance?.()), srvStance: styleHex(this.srvStance?.style), srvStanceMs: ago(this.srvStance?.at ?? null),
        },
        bolts: [], otherBolts: 0, other: null, lone: new Map(), crowd: [0, 0, 0, 0],
      };
      this.watches.push(watch);
      this.others = [];
      this.countCrowd(watch);
    });
  }

  /** A use, buy or sell went out: the server answers it with a UseDone as well. */
  useSent(): void {
    const now = this.useAt = this.now();
    this.others = this.others.filter((o) => now - o.at < BOLT_UNANSWERED_MS);
    const open = this.unanswered();
    if (open) open.usesAfter++;
    else this.others.push({ at: now, press: true });
  }

  /** The cast the server has not answered yet. */
  private unanswered(): Watch | null {
    const w = this.watches[this.watches.length - 1];
    return w && w.done === null ? w : null;
  }

  /** Presses made during `w` that the server has not refused yet. */
  private extra(w: Watch): boolean { return w.overlap + w.usesAfter > w.busyAnswers; }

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

  /** A line of the server's own, in chat or as a transient string (never another player's speech). */
  serverLine(text: string): void {
    this.guard(() => {
      const w = this.newest;
      if (!w) return;
      if (COMPONENTS_BURNED.test(text)) { w.comps ??= this.now() - w.at; this.countCrowd(w); return; }
      if (MANA_DRAINED.test(text)) { w.drained = true; return; }
      // ACE Player_Magic.cs VerifySpellTarget: this line as a transient string, then a UseDone of 0. It names the spell and
      // the target, so it is read before the lines that say a bolt arrived.
      if (TARGET_REFUSED.test(text)) { if (w.done === null) this.refused(true); return; }
      if (incomingCombat(text)) return;
      if (BOLT_REACHED.test(text) || parseOwnHitLine(text)) { this.reached(); return; }
      if (/you've earned [\d,]+ experience/i.test(text)) return; // a fellow's kill, a quest: nothing about this bolt
      if (!CAST_OUTCOME.test(text) && !/too far away|disrupted|not trained|from the attack/i.test(text)) return;
      // An enchantment bolt's "You cast X on Y" can come after the UseDone; so can the wall an arrow or bolt is said to hit.
      if (text.toLowerCase().includes(w.name.toLowerCase()) || /hit the environment/i.test(text)) this.reached();
      else if (w.done === null) this.refused(true); // later, it is about the next cast or something else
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
      if (!w || !code || (code === WeenieError.YoureTooBusy && this.extra(w))) return;
      this.refused(true, code === WeenieError.YoureTooBusy);
    });
  }

  useDone(sent: number): void {
    this.guard(() => {
      // An extra press's "too busy" came just before as an error of its own: this 0 completes that press, not the cast.
      const code = sent === 0 && this.busyAt !== null && this.now() - this.busyAt < BUSY_DONE_MS ? WeenieError.YoureTooBusy : sent;
      this.busyAt = null;
      const w = this.unanswered(), now = this.now();
      this.doneAt = now;
      if (!w) {
        if (code !== WeenieError.YoureTooBusy) { this.others.shift(); this.others = this.others.filter((o) => now - o.at <= OWED_KEEP_MS); return; }
        const last = this.others.map((o) => o.press).lastIndexOf(true); // a later press's; a cast's own is still to come
        if (last >= 0) this.others.splice(last, 1);
        return;
      }
      if (code === WeenieError.YoureTooBusy && this.extra(w)) { w.busyAnswers++; return; } // the later press's answer
      if (this.extra(w)) this.others.push({ at: now, press: true }); // a press the server queued runs now
      if (code) { this.refused(RANGE_CODES.has(code) && (w.words !== null || w.gesture !== null)); return; }
      w.done = now - w.at;
      this.countCrowd(w);
    });
  }

  /** "You killed …": the bolt that did it has no damage line. */
  killed(): void { this.reached(); }

  /** A bolt of ours arrived. With two casts open the line can be either's, so neither is reported. */
  private reached(): void {
    this.settled = null;
    // Landed before the server's UseDone for it (a close target): that answer is still to come, and is not the next
    // press's. A mage tapping the cast key at 1.8 m read as `no_sign` in 85 ms (Coldeve, 2026-12-27).
    if (this.unanswered()) this.others.push({ at: this.now(), press: false });
    this.watches = [];
    this.run = null;
  }

  /** Fizzled, refused or interrupted: the server said why. `owed`: this cast's UseDone is still to come. */
  private refused(owed: boolean, press = false): void {
    this.watches.pop();
    this.failAt = this.now();
    if (owed) this.others.push({ at: this.failAt, press });
  }

  mana(value: number): void {
    this.guard(() => {
      const w = this.unanswered();
      if (!w || w.manaSent === null) return;
      if (value < (w.manaLow ?? w.manaSent)) w.manaLow = value;
      if (value < w.manaSent) w.manaAt ??= this.now() - w.at;
    });
  }

  /** A server movement message for our own body: 6–9 are its MoveTo / TurnTo orders, 0 a motion (the windup's gestures). */
  serverMotion(note: { movementType: number; style?: number }): void {
    this.guard(() => {
      if (note.style) this.srvStance = { style: note.style, at: this.now() };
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
  objectCreated(o: Place & { guid: number; state: number; vx: number; vy: number; vz: number; radius?: number }): void {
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
      // Created with NoDraw: its end came first. ACE (SpellProjectile.cs ProjectileImpact) and the GDL family
      // (SpellProjectile.cpp HandleExplode) hide a bolt only as it ends, and the GDL family's Explode, sent before the
      // create, never reaches us. ACE's spell_projectile_ethereal adds Ethereal alone, so a bolt that flies is not this.
      const speed = Math.hypot(o.vx, o.vy, o.vz);
      this.boltRadius = o.radius || DEFAULT_PROJECTILE_RADIUS;
      const spent = (o.state & PhysicsState.NoDraw) !== 0, over = spent || early?.explode != null;
      w.bolts.push({
        guid: o.guid, at: now, ethereal: (o.state & PhysicsState.Ethereal) !== 0, radius: this.boltRadius, from, last: from, fromBody: d, dz: o.z - body.z,
        launch: early?.launch != null ? 0 : null, explode: early?.explode != null ? 0 : null, state: null, deleted: null,
        end: early?.explode != null ? 'explode' : spent ? 'state' : null, endAt: over ? now : null,
        heard: this.heardAt(), lifeHeard: over ? 0 : null, dyingM: over ? this.nearestDying(from) : null,
        aim: {
          pitch: speed > 0.01 ? Math.round(Math.atan2(o.vz, Math.hypot(o.vx, o.vy)) * 180 / Math.PI) : null,
          off: Math.hypot(o.vx, o.vy) > 0.01 ? offDeg(Math.atan2(-o.vx, o.vy), from, t) : null, m: flat(from, t), dz: t.z - o.z,
        },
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
    b.lifeHeard = this.heardAt() - b.heard;
    b.dyingM = this.nearestDying(b.last);
  }

  private nearestDying(at: Place): number | null {
    let best: number | null = null;
    for (const o of this.world.objects()) if (o.creature && o.dying) best = Math.min(best ?? Infinity, flat(o, at));
    return best;
  }

  /** When the message being handled came in. */
  private heardAt(): number { return this.now() - (this.world.behindMs?.() ?? 0); }

  /**
   * Whether the last cast sent was a bolt at `target` that ended where it was made, every projectile of it, and the server
   * told of no hit, resist, refusal or kill: `born_blocked` / `born_hit`. The place it was cast from is the matter then,
   * at any distance. False when that cast was not watched, flew, or never came.
   */
  diedAtBirth(target: number): boolean {
    const w = this.newest ?? this.settled;
    return !!w && w.target === target && w.at === this.pressAt && w.bolts.length > 0 && w.bolts.every(endedAtBirth);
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
        if (!t || t.dying || (since !== null && since < now - w.at)) {
          this.drop(w);
          if (w.done === null) this.others.push({ at: now, press: false });
          continue;
        }
        w.targetLast = place(t);
        for (const b of w.bolts) this.follow(b);
        if (now < w.notBefore) continue;
        if (w.done === null) { if (now - w.at >= BOLT_UNANSWERED_MS) this.finish(w); continue; }
        const settled = now - w.at - w.done;
        if (!w.bolts.every((b) => b.end)) { if (settled >= BOLT_FLIGHT_MAX_MS) this.finish(w); continue; }
        // The GDL family sends the Explode before the damage or resist line (SpellProjectile.cpp DoCollision), so a long
        // flight's line is waited for from its end: judged on the next frame, hits at 38 to 53 m read as `at_target`.
        if (settled >= BOLT_SETTLE_MS && w.bolts.every((b) => now - (b.endAt ?? 0) >= BOLT_SETTLE_MS)) this.finish(w);
      }
    });
  }

  private drop(w: Watch): void { this.watches = this.watches.filter((x) => x !== w); }

  private finish(w: Watch): void {
    this.drop(w);
    const world = this.world, now = this.now();
    const body = world.body();
    if (!body || (world.linkQuietMs() ?? 0) > BOLT_LINK_QUIET_MS || world.linesMuted(w.name)) return;
    this.settled = w;
    const same = this.run && now - this.run.at < SPOT_MS && flat(this.run, w.body) < SPOT_M;
    const row = same ? this.run!.n + 1 : 1;
    this.run = { ...place(w.body), n: row, at: now };

    const b = w.bolts[0] ?? null;
    const solidM = b ? this.solidAhead(b) : null;
    const read = readOf(w, b, solidM !== null);
    const plain = row === 1 && b !== null;
    const block = world.cell();
    const inBlock = (p: Place | undefined): [number | null, number | null, number | null] => (p && block
      ? [tenth(p.x - ((block >>> 24) & 0xff) * 192), tenth(p.y - ((block >>> 16) & 0xff) * 192), tenth(p.z)] : [null, null, null]);
    const [fromX, fromY, fromZ] = inBlock(b?.from), [endX, endY, endZ] = inBlock(b?.last);
    if (!this.allow(plain ? this.plainTimes : this.oddTimes)) return;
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
      flownM: b ? tenth(gap(b.from, b.last)) : null, endTargetM: b ? tenth(flat(b.last, w.targetLast)) : null, endTargetDzM: b ? tenth(b.last.z - w.targetLast.z) : null,
      solidM: solidM === null ? null : tenth(solidM),
      dyingM: b && b.dyingM !== null ? tenth(b.dyingM) : null,
      launchPitchDeg: b?.aim.pitch ?? null, launchOffDeg: b?.aim.off ?? null, launchTargetM: b ? tenth(b.aim.m) : null, launchTargetDzM: b ? tenth(b.aim.dz) : null,
      fromX, fromY, fromZ, endX, endY, endZ,
      otherBolts: w.otherBolts, otherM: w.other && tenth(w.other.m), otherToTarget: w.other && tenth(w.other.toTarget), otherToUs: w.other && tenth(w.other.toUs), loneLaunches: lone.filter((l) => l.launch !== null).length, loneExplodes: lone.filter((l) => l.explode !== null).length,
      nearCreatures: w.crowd[0], nearCorpses: w.crowd[1], lineCreatures: w.crowd[2], lineCorpses: w.crowd[3],
      sincePortalMs: r(world.sincePortalMs()), sinceFailMs: r(w.sinceFail), pageLagMs: r(world.pageLagMs?.() ?? null),
      ...w.atSend, usesAfter: w.usesAfter,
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

  /** The solid thing on a flown bolt's path, as far as just past its end. */
  private solidAhead(b: Bolt): number | null {
    const flown = gap(b.from, b.last);
    if (flown < SOLID_PAST_END_M) return null;
    const k = (flown + SOLID_PAST_END_M) / flown, on = (f: number, l: number): number => f + (l - f) * k;
    try {
      return this.world.solidOnPath?.(b.from, { x: on(b.from.x, b.last.x), y: on(b.from.y, b.last.y), z: on(b.from.z, b.last.z) }, b.radius) ?? null;
    } catch { return null; }
  }

  /** A sliding window's cap. */
  private allow(cap: WindowCap): boolean {
    if (cap.take(this.now())) return true;
    this.capped++;
    return false;
  }

  /** Another character's session, or this one's end: nothing of it carries over. */
  sessionStarted(): void {
    this.watches = [];
    this.settled = null;
    this.run = null;
    this.others = [];
    this.pressAt = this.doneAt = this.useAt = this.failAt = null;
    this.srvStance = null;
    this.boltRadius = DEFAULT_PROJECTILE_RADIUS;
    this.move = { at: 0, kind: '', n: 0 };
  }

  /** online → retry; a hidden page sends what waits (keepalive fetch), a leaving one by beacon. */
  install(win: Pick<Window, 'addEventListener'>, doc: Pick<Document, 'addEventListener'> & { visibilityState?: string }): void {
    this.outbox.install(win);
    win.addEventListener('pagehide', () => this.outbox.retry(true));
    doc.addEventListener('visibilitychange', () => { if (doc.visibilityState === 'hidden') this.outbox.retry(true); });
  }
}

/**
 * It ended where it was made. Timed by when the messages came in, not when the page read them: a page a second behind
 * handles a whole flight in one go, and drew none of it.
 */
function endedAtBirth(b: Bolt): boolean {
  return (b.end === 'explode' || b.end === 'state') && b.lifeHeard !== null && b.lifeHeard <= AT_ONCE_MS && gap(b.from, b.last) < 0.5;
}

/** Which of the header's cases the signs add up to. */
function readOf(w: Watch, b: Bolt | null, solid: boolean): BoltRead {
  if (!b) {
    if (w.lone.size) return 'unclear'; // a bolt we were never told of played its scripts
    if (w.other && w.other.m <= SPAWN_M) return 'unclear'; // it began where ours would, but not toward the target: ours or a neighbour's
    return w.words !== null || w.comps !== null || (w.manaAt !== null && !w.drained) ? 'no_bolt' : 'no_sign';
  }
  if (endedAtBirth(b)) return b.ethereal ? 'born_hit' : 'born_blocked';
  const flown = gap(b.from, b.last), end = b.explode ?? (b.end === 'state' ? b.state : null);
  if (end !== null) {
    const ranOut = flown >= RANGE_END_M[0] && flown <= RANGE_END_M[1];
    if (ranOut && b.explode !== null && b.deleted !== null && b.deleted - b.explode >= RANGE_END_DELETE_MS) return 'expired';
    if (!solid && flat(b.last, w.targetLast) <= AT_TARGET_M && Math.abs(b.last.z - w.targetLast.z) <= AT_TARGET_DZ_M) return 'at_target';
    return ranOut ? 'expired' : 'hit_thing';
  }
  return b.end === 'delete' ? 'expired' : 'unclear';
}
