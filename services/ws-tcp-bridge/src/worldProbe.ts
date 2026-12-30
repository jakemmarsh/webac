/**
 * Reachability of the worlds no status feed watches (webac#22): the AC1999
 * worlds are not in Servers.xml, so TreeStats reports neither their status
 * nor a player count, and GET /servers listed them with `online: null`.
 *
 * The AC1999 server has no status endpoint and no player count anyone can
 * read without logging in (reference/ac1999 Network.cpp: LogPopulation only
 * writes Logs/population.log; the in-game player list needs a character).
 * What it does answer is the community server-tracker login: account
 * "acservertracker" gets STR_LOGIN_FAILED straight away, with no account
 * made and no client state kept (AuthenticateUserQuery::PerformQuery checks
 * it first). Any reply from the world's address means it is up. So these
 * worlds get a real `online`; their population stays unknown (null).
 *
 * Rate: one probe per world per directory refresh (~5 min), at most one
 * world at a time, and a probe stops at the first reply (each tracker login
 * is a query on the 1999 server's single DB thread; egress.ts
 * pathProbePollMs).
 *
 * The probe never reports a world offline: offline blocks entering it
 * (worldEnterBlock), and a missed probe is not proof the world is down (the
 * probe leaves from the bridge's main address, not the sessions' egress
 * addresses, and UDP drops). A reply is `online: true`; UNKNOWN_AFTER_MISSES
 * misses in a row put the world back to unknown (`online: null`).
 */
import type { Logger } from './log.js';
import type { ServerEntry } from './serverList.js';
import type { ServerStatus } from './serverDirectory.js';
import { AC1999_TRACKER_LOGIN, udpReplyProbe } from './egress.js';

// ─── Which worlds answer logins (BUG.launcher-online-world-answers-no-login) ───

/**
 * A session (or an era probe) whose login has had no byte back for this long is one miss. The
 * same wait as the era probe's (loginProbe.ts), and short of the ~15-28 s after which players
 * left a silent Connecting screen. The client has resent its login by then in every era.
 */
export const SILENT_LOGIN_MS = 8_000;
/** Misses in a row, with no reply to anyone between them, before a world counts as not answering. */
export const SILENT_MISSES = 3;
/** The misses must span at least this long: a server restarting for a minute or two is not listed as silent. */
export const SILENT_MIN_SPAN_MS = 4 * 60 * 1000;
/** With no new miss for this long the finding lapses (the only way back for a world nothing may probe). */
export const SILENT_EXPIRY_MS = 30 * 60 * 1000;
/**
 * A miss counts only if some OTHER world replied to this bridge within this long before it. When the
 * bridge's own network fails every world goes silent at once; then at most the misses of the first
 * two minutes count, and SILENT_MIN_SPAN_MS (longer) keeps those from marking anything.
 */
export const OWN_NETWORK_FRESH_MS = 2 * 60 * 1000;
/** The least gap to the next era probe after 1-2, 3-5 and 6+ unanswered ones (just under 1, 2 and 3 directory refreshes). */
export const SILENT_PROBE_GAPS_MS: readonly number[] = [4 * 60 * 1000, 9 * 60 * 1000, 14 * 60 * 1000];

interface Silence {
  /** Counted misses, and the first / last of them. */
  misses: number; first: number; last: number;
  /** Those of the counted misses that were players' logins. */
  playerMisses: number;
  /** The last miss, counted or not: it makes the world a suspect worth a probe. */
  seen: number;
  /** A probe from the address sessions use is among the counted misses. */
  probed: boolean;
  /** The different players (real addresses; memory only, never logged) among them. */
  players: Set<string>;
}

export interface WorldAnswersOptions {
  now?: () => number;
  log?: Logger;
  /**
   * Worlds whose sessions leave from their own addresses (BRIDGE_EGRESS_SERVERS, lower-case ids). The
   * bridge's probes leave from its main address, so one unanswered there is no evidence about them.
   */
  egressWorlds?: ReadonlySet<string>;
}

/**
 * Whether each world answers logins: the one owner of that answer. It sends nothing. The evidence
 * is what already happens: the sessions players open (server.ts), the era probe (eraDetect.ts, ACE
 * worlds) and the tracker-login probe above (AC1999 worlds).
 *
 *   - Any reply to a player's kind of login, to anyone, clears it at once: a refusal is an answer.
 *     That is a session's datagram or the era probe's (auth type 2, account + password). A reply to a
 *     tracker's login is not one: FrostfACE answers TreeStats' (type 1, account only) within 50 ms
 *     and type 2 never (measured 2026-12-29), which is why it was listed online. So the AC1999
 *     tracker probe's reply only takes back what that probe's own silence said (trackerReplied).
 *   - A world is not answering after SILENT_MISSES misses over SILENT_MIN_SPAN_MS with no reply,
 *     when a probe is among them or they come from two different players. One player alone never
 *     marks a world: GDL / GDLE servers ignore a login for an account online elsewhere, and
 *     nothing probes those.
 *
 * "Not answering" is not "offline": from here a server that is down and one that blocks us look
 * the same. Memory only: a bridge restart starts clean.
 */
export class WorldAnswers {
  private readonly silences = new Map<string, Silence>();
  private readonly replies = new Map<string, number>();
  private readonly probes = new Map<string, { misses: number; at: number }>();
  /** Worlds whose silence was logged, so their return is too. */
  private readonly reported = new Set<string>();
  private readonly now: () => number;
  private readonly log: Logger;

  constructor(private readonly opts: WorldAnswersOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? (() => {});
  }

  /** The world answered a login of the kind players send: a session's, or the era probe's. */
  replied(id: string): void {
    const key = id.toLowerCase();
    this.replies.set(key, this.now());
    this.probes.delete(key);
    const s = this.silences.get(key);
    if (!s) return;
    this.silences.delete(key);
    if (this.reported.delete(key)) this.log('info', 'world_answering', { server: id, answering: true, silentMs: this.now() - s.first });
  }

  /**
   * The world answered a tracker's login. It is up, but that is no proof it answers players: the tracker's
   * earlier silences are void, players' stand.
   */
  trackerReplied(id: string): void {
    const key = id.toLowerCase();
    const s = this.silences.get(key);
    if (!s || s.playerMisses === 0) { this.replied(id); return; }
    this.replies.set(key, this.now());
    this.probes.delete(key);
    s.misses = s.playerMisses;
    s.probed = false;
    if (!this.silent(id)) this.reported.delete(key);
  }

  /** A player's login got nothing back for SILENT_LOGIN_MS. `player` tells players apart. */
  sessionUnanswered(id: string, player: string): void {
    this.miss(id, (s) => { s.players.add(player); s.playerMisses++; });
  }

  /** A probe login got nothing back. */
  probeUnanswered(id: string): void {
    const key = id.toLowerCase();
    this.probes.set(key, { misses: (this.probes.get(key)?.misses ?? 0) + 1, at: this.now() });
    if (this.opts.egressWorlds?.has(key)) return;
    this.miss(id, (s) => { s.probed = true; });
  }

  /** The world has answered none of its recent logins. */
  silent(id: string): boolean {
    const s = this.silences.get(id.toLowerCase());
    return !!s && s.misses >= SILENT_MISSES && s.last - s.first >= SILENT_MIN_SPAN_MS
      && this.now() - s.last <= SILENT_EXPIRY_MS && (s.probed || s.players.size >= 2);
  }

  /** A login went unanswered lately and nothing has been heard since: worth a probe before its usual time. */
  suspect(id: string): boolean {
    const s = this.silences.get(id.toLowerCase());
    return !!s && this.now() - s.seen <= SILENT_EXPIRY_MS;
  }

  /** Whether enough time has passed since the last unanswered probe (always, when the last one was answered). */
  probeDue(id: string): boolean {
    const p = this.probes.get(id.toLowerCase());
    if (!p) return true;
    const gap = SILENT_PROBE_GAPS_MS[Math.min(SILENT_PROBE_GAPS_MS.length - 1, Math.floor(p.misses / 3))];
    return this.now() - p.at >= gap;
  }

  private miss(id: string, note: (s: Silence) => void): void {
    const key = id.toLowerCase();
    const at = this.now();
    let s = this.silences.get(key);
    // Nothing for a while: what came before no longer says anything about now.
    if (!s || at - s.seen > SILENT_EXPIRY_MS) {
      s = { misses: 0, first: at, last: at, seen: at, playerMisses: 0, probed: false, players: new Set() };
      this.silences.set(key, s);
      this.reported.delete(key);
    }
    s.seen = at;
    if (!this.networkUp(key, at)) return;
    if (s.misses === 0) s.first = at;
    s.misses++;
    s.last = at;
    note(s);
    if (this.silent(id) && !this.reported.has(key)) {
      this.reported.add(key);
      this.log('warn', 'world_answering', { server: id, answering: false, misses: s.misses, players: s.players.size, probed: s.probed, silentMs: at - s.first });
    }
  }

  /** Another world has replied within OWN_NETWORK_FRESH_MS, so the silence is that world's and not ours. */
  private networkUp(key: string, at: number): boolean {
    for (const [k, t] of this.replies) if (k !== key && at - t <= OWN_NETWORK_FRESH_MS) return true;
    return false;
  }
}

// ─── The probe for the worlds no feed watches ───

/** Probe `address:port`; true on any reply from it. Never rejects. */
export type WorldProbe = (address: string, port: number) => Promise<boolean>;

/** A probe that never got a reply gives up after this long. */
export const WORLD_PROBE_DEADLINE_MS = 5_000;
/** Probes of one world are at least this far apart, however often refresh runs. */
export const WORLD_PROBE_MIN_INTERVAL_MS = 4 * 60 * 1000;
/** Misses in a row before a world that had replied goes back to unknown (never offline). */
export const UNKNOWN_AFTER_MISSES = 2;

/** The AC1999 server-tracker login probe (egress.ts AC1999_TRACKER_LOGIN), from the bridge's own address. */
export function trackerLoginProbe(deadlineMs = WORLD_PROBE_DEADLINE_MS): WorldProbe {
  return async (address, port) => {
    const r = await udpReplyProbe('ac1999-tracker', AC1999_TRACKER_LOGIN, { host: address, port }).run('0.0.0.0', deadlineMs);
    return r.ok;
  };
}

export interface WorldReachabilityOptions {
  probe: WorldProbe;
  /** Host → the address sessions use (targets.resolveTarget); null when it can't be reached. */
  resolve: (host: string) => Promise<string | null>;
  /** Servers never to probe (BRIDGE_SPP_SERVERS: they drop datagrams without the SPP header). */
  skip?: (s: ServerEntry) => boolean;
  now?: () => number;
  minIntervalMs?: number;
  log?: Logger;
  /** Told of every probe's reply or silence. */
  answers?: WorldAnswers;
}

interface Entry { online: true | null; lastSeen: string | null; misses: number; probedAt: number }

export class WorldReachability {
  private readonly results = new Map<string, Entry>();
  private inflight: Promise<void> | null = null;
  private readonly now: () => number;
  private readonly log: Logger;

  constructor(private readonly opts: WorldReachabilityOptions) {
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? (() => {});
  }

  /** The world's status (online only), or undefined while unknown: before a reply, after UNKNOWN_AFTER_MISSES misses, or skipped. */
  get(id: string): ServerStatus | undefined {
    const e = this.results.get(id.toLowerCase());
    if (!e || e.online === null) return undefined;
    return { online: e.online, lastSeen: e.lastSeen };
  }

  /** Probe each due world, one at a time. A sweep already running is joined, not doubled. Never rejects. */
  sweep(servers: readonly ServerEntry[]): Promise<void> {
    if (this.inflight) return this.inflight;
    const run = async () => {
      for (const s of servers) {
        if (this.opts.skip?.(s)) continue;
        const key = s.id.toLowerCase();
        const prev = this.results.get(key);
        if (prev && this.now() - prev.probedAt < (this.opts.minIntervalMs ?? WORLD_PROBE_MIN_INTERVAL_MS)) continue;
        let ok = false;
        try {
          const address = await this.opts.resolve(s.host);
          ok = address !== null && await this.opts.probe(address, s.port);
          if (ok) this.opts.answers?.trackerReplied(s.id);
          else if (address !== null) this.opts.answers?.probeUnanswered(s.id); // no address: nothing was asked
        } catch {
          ok = false;
        }
        const at = this.now();
        const misses = ok ? 0 : (prev?.misses ?? 0) + 1;
        const online = ok ? true : misses >= UNKNOWN_AFTER_MISSES ? null : prev?.online ?? null;
        const next: Entry = { online, lastSeen: ok ? new Date(at).toISOString() : prev?.lastSeen ?? null, misses, probedAt: at };
        this.results.set(key, next);
        if ((prev?.online ?? null) !== online) this.log(online === null ? 'warn' : 'info', 'world_reachability', { server: s.id, online, misses });
      }
    };
    this.inflight = run().finally(() => { this.inflight = null; });
    return this.inflight;
  }
}
