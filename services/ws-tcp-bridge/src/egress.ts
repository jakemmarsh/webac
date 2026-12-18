/**
 * Per-session egress addresses (BRIDGE_EGRESS_*; services/ws-tcp-bridge/README.md,
 * "Per-session egress addresses").
 *
 * Every browser player reaches a game server from the bridge's one address,
 * so a world that caps sessions and account creation per source IPv4 (the
 * AC1999 server: 2 live sessions, 2 accounts created per address, ever)
 * shares those caps across every webAC player. An "egress world" instead
 * gets each session's UDP socket bound to one of the host's own addresses (a
 * "slot"): on AWS a secondary private IPv4 of an attached ENI, given a freshly
 * allocated Elastic IP for as long as it carries sessions (and a grace period
 * after), then released, so the cost follows play time. A fresh address also
 * resets the world's lifetime account cap, so the bridge applies the world's
 * own rules per REAL player address itself (an IPv6 player by their /64): at
 * most `sessionsPerAddress` live sessions per real IP, and at most
 * `newAccountsPerRealIp` accounts each real IP creates on the world through
 * this bridge.
 *
 * A freshly associated Elastic IP passes no traffic for a few seconds after
 * AssociateAddress returns (1.7-3.2 s, measured seven times on the production
 * host), and every datagram sent meanwhile is lost. So an attach is
 * done only when a request from the slot comes back from checkip naming the
 * new address, and then, for a world with a path probe (pathProbeFor: the
 * AC1999 server-tracker login), once the world's own server answers a
 * datagram from the slot or PATH_PROBE_MAX_MS passes (best-effort; the
 * provider's awaitReady). Checkip is inside AWS and can pass about 1 s before
 * the path to outside hosts opens. An address checkip never confirms is given
 * back and one fresh address tried in its place.
 *
 * Coordination is cross-process through files in BRIDGE_EGRESS_DIR, because
 * two bridges share the slots during a deploy (the old one drains for hours
 * while the new one serves):
 *
 *   salt                          random, created once; every real IP and
 *                                 account name is stored only as a salted hash
 *   alloc.lock                    mutex around slot choice and the account
 *                                 rule's check-and-reserve (held for ms)
 *   reconcile.lock                one reconciler at a time
 *   sessions/<id>.json            one per live session: {sessionId, pid,
 *                                 startedAt, world, realIpHash, slot};
 *                                 its owner touches it every
 *                                 30 s, and one older than 120 s is a dead
 *                                 process's, removed by whoever sees it
 *   slots/<ip>.lock               mutex around one slot's address changes
 *   slots/<ip>.addr.json          the slot's public address (AWS allocation)
 *   slots/<ip>.active             mtime = the slot's last acquire or release
 *   standby.json                  the one warm standby (below): {owner, slot,
 *                                 allocationId, publicIp, at, path}; its owner
 *                                 touches it every 30 s, stale after 120 s
 *   accounts/<world>/known/<h>    accounts that reached a character list
 *   accounts/<world>/by-ip/<ip>/<h>  per real IP: 'pending' (a login for an
 *                                 unknown account went through; counts until
 *                                 its character list resolves it, 30 days at
 *                                 most) or 'created' (it made the account)
 *
 * Warm standby (BRIDGE_EGRESS_STANDBY, default 1): one address is kept
 * attached to a slot with no session and already proven ready, so the next
 * session that would have waited for a new address (about 5 s: associate,
 * then the dead window) takes it at once, and a replacement is made ready in
 * the background. It is an ordinary slot address with one more file naming
 * it: standby.json keeps it past the idle grace while its owner (the newest
 * started bridge process) is alive. A session landing on that slot removes
 * the file, checks the address once more (STANDBY_RECHECK_MS) and from then
 * on the address lives and is released like any other. There is never more
 * than one, across processes: the file is single and written under
 * alloc.lock. A standby whose owner died stops being protected once the file
 * is stale, and the idle release or the reconciler gives it back.
 *
 * Mutexes are files made with exclusive create holding a random token; the
 * holder touches its file while it works, a crashed holder's file goes stale
 * and is taken over, and only the token's owner deletes it. Every timestamp
 * the manager compares is one it wrote itself (mtimes are set from its
 * clock), so tests drive staleness and grace with a fake clock.
 */
import * as dgram from 'dgram';
import * as fs from 'fs';
import * as https from 'https';
import * as net from 'net';
import * as path from 'path';
import { createHash, randomBytes } from 'crypto';
import type { EgressConfig, EgressWorld } from './bridgeUtil.js';
import type { Logger } from './log.js';
import { sppAddressBytes } from './spp.js';
import { readSingleFragmentMessages } from './routines.js';
import { buildLoginBody1999 } from '../../../packages/network/src/era1999/Login1999.js';
import { buildPacket1999, F1999 } from '../../../packages/network/src/era1999/Packet1999.js';

/** An unresolved new-account marker (a login whose character list never came) stops counting after 30 days. */
export const PENDING_MARKER_TTL_MS = 30 * 24 * 3600_000;
/** A session lock file untouched for this long belongs to a dead process. */
export const SESSION_STALE_MS = 120_000;
/** How often an owner touches its session lock files. */
export const SESSION_REFRESH_MS = 30_000;
/**
 * How often a process looks for its sessions another process superseded (BUG.egress-cap-own-resume:
 * a page's resume reached the new bridge while a draining one still held its abandoned session).
 * One readdir of the sessions dir; the holder then closes it (sending the server its Disconnect).
 */
export const SUPERSEDE_POLL_MS = 1_000;
/** A superseded session's tombstone (`<id>.superseded`) its owner never collected (it died) is removed after this. */
const SUPERSEDED_TOMBSTONE_TTL_MS = SESSION_STALE_MS;
/** How often the reconciler looks for leaked addresses. */
export const RECONCILE_INTERVAL_MS = 5 * 60_000;
/** The tag every bridge-allocated Elastic IP carries; its value is the slot's private IP. */
export const EGRESS_TAG = 'webac:egress';
/** The second tag: the allocating instance's id (the reconciler touches only this instance's addresses). */
export const EGRESS_INSTANCE_TAG = 'webac:egress-instance';

/** A mutex's timings: taken over once untouched for `staleMs`; its holder touches it every `keepaliveMs`; a waiter gives up after `waitMs`. */
interface LockTiming { staleMs: number; keepaliveMs: number; waitMs: number }
/** alloc.lock is held for milliseconds: a crashed holder's is taken over after a few seconds. */
export const ALLOC_LOCK: LockTiming = { staleMs: 5_000, keepaliveMs: 1_000, waitMs: 10_000 };
/** A slot's lock spans AWS calls (seconds). */
// waitMs covers the worst attach: two fresh addresses that never pass traffic (2 x 10 s readiness, plus the AWS calls).
export const SLOT_LOCK: LockTiming = { staleMs: 60_000, keepaliveMs: 10_000, waitMs: 45_000 };
/** The reconciler's lock (never waited for: another process reconciling is enough). */
export const RECONCILE_LOCK: LockTiming = { staleMs: 60_000, keepaliveMs: 10_000, waitMs: 0 };

// ─── Real IPs ──────────────────────────────────────────

/**
 * The key a real client address is limited by: an IPv4 address as it is
 * (IPv4-mapped IPv6 included), an IPv6 address by its /64 (one subscriber's
 * prefix; anyone can pick any of its 2^64 addresses).
 */
export function realIpKey(ip: string): string {
  let a = ip.trim().toLowerCase();
  if (a.startsWith('[') && a.endsWith(']')) a = a.slice(1, -1);
  const zone = a.indexOf('%');
  if (zone >= 0) a = a.slice(0, zone);
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (mapped) a = mapped[1];
  if (net.isIPv4(a)) return a;
  if (net.isIPv6(a)) return `${sppAddressBytes(a).subarray(0, 8).toString('hex')}::/64`;
  return a;
}

// ─── Providers ─────────────────────────────────────────

/** A local address sessions can be bound to; `eni` is its AWS network interface (null for static). */
export interface EgressSlot { address: string; eni: string | null }

/** A slot's public address, as kept in slots/<ip>.addr.json. */
export interface HeldAddress {
  allocationId: string;
  /** null: not associated (being made, or being given back). */
  associationId: string | null;
  publicIp: string;
  /** When this record was written (manager clock). */
  at: number;
  /** A detach started: the address is on its way out and claims no association. */
  releasing?: boolean;
}

/** A bridge-tagged address as the provider lists it. */
export interface TaggedAddress {
  allocationId: string;
  associationId: string | null;
  publicIp: string;
  /** The EGRESS_TAG value: the slot it was allocated for. */
  slot: string;
  /** The ENI it is associated with (null when unassociated). */
  networkInterfaceId?: string | null;
  /** The EGRESS_INSTANCE_TAG value. */
  instance?: string | null;
}

export interface EgressProvider {
  readonly name: 'aws' | 'static';
  discoverSlots(): Promise<EgressSlot[]>;
  /**
   * Give `slot` a public address. `persist` is called as soon as the address
   * exists (before association), so a crash mid-attach leaves it findable.
   * `accept`: whether a newly allocated public address will do (AWS hands
   * recently released addresses back; one the world has already counted
   * its account creations against won't). null: the slot egresses as it is (static).
   */
  attach(slot: EgressSlot, persist: (h: HeldAddress) => void, accept?: (publicIp: string) => boolean): Promise<HeldAddress | null>;
  /** Undo attach: disassociate (when `associationId` is set) and release. */
  detach(h: HeldAddress): Promise<void>;
  /**
   * After a fresh attach: wait until `held` passes traffic from `slot` both
   * ways (checkip, then `path` when given: the world's own server answering),
   * for `deadlineMs` at most (default READY_DEADLINE_MS).
   * null: this provider doesn't check (static, or no probe configured).
   */
  awaitReady?(slot: EgressSlot, held: HeldAddress, path?: PathProbe | null, deadlineMs?: number): Promise<ReadyResult | null>;
  /** This instance's tagged addresses ([] for static). */
  listTagged(): Promise<TaggedAddress[]>;
}

/** Slots are the configured local addresses; nothing to allocate (tests, dev with loopback aliases, a host with real public IPs). */
export class StaticEgressProvider implements EgressProvider {
  readonly name = 'static' as const;
  constructor(private readonly slots: string[]) {}
  async discoverSlots(): Promise<EgressSlot[]> { return this.slots.map((address) => ({ address, eni: null })); }
  async attach(): Promise<HeldAddress | null> { return null; }
  async detach(): Promise<void> { /* nothing held */ }
  async listTagged(): Promise<TaggedAddress[]> { return []; }
}

/**
 * awaitReady's answer: `last` is what the final probe saw (an address, or the
 * error), for the log. `probe` names the probe that decided it ('checkip', or
 * a path probe's name); `attempts` are that probe's. With a path probe,
 * `checkipMs` / `checkipAttempts` are checkip's part (`ms` is the total).
 */
export interface ReadyResult {
  ready: boolean; ms: number; attempts: number; last: string; probe: string;
  checkipMs?: number; checkipAttempts?: number;
  /** A path probe that decided it: sockets it opened, and which one (1-based) got the reply. */
  sockets?: number; replySocket?: number;
  /** A path probe that got no reply within PATH_PROBE_MAX_MS: the address is ready anyway (checkip proved it ours). */
  pathUnconfirmed?: PathProbeResult;
}

/** One readiness probe: the public address a request bound to `localAddress` arrives from (rejects on failure). */
export type EgressProbe = (localAddress: string, timeoutMs: number) => Promise<string>;

/** Echoes the source address it sees, so an answer naming the new address proves the NAT mapping works both ways. */
export const CHECKIP_URL = 'https://checkip.amazonaws.com/';
/**
 * Readiness: a probe STARTS every 250 ms, each given 1 s, for 10 s in all (the
 * dead window measured 1.7-3.2 s). Probes overlap: a request sent while the
 * address is still dead is lost and only ends at its 1 s timeout, and waiting
 * for that before the next try made ready times step by 1.25 s (prod,
 * 2026-12: 2.5 / 3.8 / 5.0 s). Now the first probe started after the address
 * opens answers, so readiness is seen within one 250 ms gap of it, about
 * 0.5 s sooner on average and up to 1 s.
 *
 * The load on checkip stays small and bounded: 4 requests a second, at most
 * READY_MAX_CONCURRENT in flight, only for a NEW address, and at most
 * READY_DEADLINE_MS / READY_POLL_MS = 40 in all for one that never opens
 * (typically 8-14 for a 1.7-3.2 s window; it was at most 8). Each is one
 * small GET on its own connection, closed at its timeout.
 */
export const READY_POLL_MS = 250;
export const READY_PROBE_TIMEOUT_MS = 1_000;
export const READY_DEADLINE_MS = 10_000;
/** Checkip requests in flight at once, at most: one request's longest life (its 1 s timeout plus the 250 ms guard) over the poll gap. */
export const READY_MAX_CONCURRENT = 5;
/**
 * A standby address is checked again when a session takes it (it may have sat
 * for hours): checkip, and the world's path probe when the standby was not
 * confirmed against that server, for this long at most. A healthy address
 * answers the first request. One that does not is given back and the session
 * gets a new address the usual way.
 */
export const STANDBY_RECHECK_MS = 1_500;

/** The real probe: an HTTPS GET to `url` from `localAddress`, its trimmed body. */
export function checkIpProbe(url = CHECKIP_URL): EgressProbe {
  return (localAddress, timeoutMs) => new Promise<string>((resolve, reject) => {
    const req = https.request(url, { method: 'GET', localAddress, family: 4, agent: false, timeout: timeoutMs }, (res) => {
      if (res.statusCode !== 200) { res.resume(); reject(new Error(`checkip: HTTP ${res.statusCode}`)); return; }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => { body += c; if (body.length > 256) req.destroy(new Error('checkip: body too long')); });
      res.on('end', () => resolve(body.trim()));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error(`checkip timed out after ${timeoutMs} ms`), { name: 'Timeout' })));
    req.on('error', reject);
    req.end();
  });
}

// ─── Path probes (the world's own server answers from the new address) ───

/**
 * Checkip proves the address works inside AWS only: it can pass about 1 s
 * before a new Elastic IP's path to outside hosts opens in both directions
 * (2026-10-17: a host capture showed logins leave with no reply; server logs
 * showed some reached the AC1999 server, were granted, and the grant was lost
 * on the way back). A path probe sends a datagram the world's server answers
 * without keeping any state, from the slot to the session's real target, and
 * passes on the first reply from that host:port.
 */
export interface PathTarget {
  host: string;
  port: number;
  /** The server trusts the bridge and expects an SPP header on every datagram (spp.ts). */
  spp?: boolean;
}

export interface PathProbeResult {
  ok: boolean; ms: number; attempts: number; last: string;
  /** Sockets the probe opened (one per send). */
  sockets: number;
  /** On a reply: which socket's send was answered (1-based). */
  replySocket?: number;
}

export interface PathProbe {
  /** For the log (egress_ready probe). */
  readonly name: string;
  readonly target: PathTarget;
  /** Probe from `localAddress` until a reply, or `deadlineMs` passes. Never rejects. */
  run(localAddress: string, deadlineMs: number): Promise<PathProbeResult>;
}

/** A path probe sends every 250 ms for its first 2 s (PATH_PROBE_FAST_MS), then every 1 s, until its first reply. */
export const PATH_PROBE_POLL_MS = 250;
export const PATH_PROBE_FAST_MS = 2_000;
export const PATH_PROBE_SLOW_POLL_MS = 1_000;
/**
 * The gap after a send `elapsedMs` into a probe. Backs off after 2 s: each
 * tracker login is a query on the AC1999 server's single DB thread, and once
 * (live, 2026-10-17) a stalled thread got 24 of them in 6 s; this sends 12.
 */
export function pathProbePollMs(elapsedMs: number): number {
  return elapsedMs < PATH_PROBE_FAST_MS ? PATH_PROBE_POLL_MS : PATH_PROBE_SLOW_POLL_MS;
}
/**
 * A path probe runs this long at most after checkip passes (or what is left of
 * READY_DEADLINE_MS, if less). It is best-effort: with no reply the address is
 * used anyway (egress_path_unconfirmed), since the session's port rotation
 * and the no-reply move cover a path still opening, and a world that is down
 * then fails in the game as before rather than as a false world_full.
 */
export const PATH_PROBE_MAX_MS = 6_000;

/**
 * The AC1999 server-tracker login: a full datagram (sequence 1, flags 0x2,
 * recipient 0) for account "acservertracker", password "x", version
 * 4.35752, DAT iterations 0/0 (byte-identical to the packet used live on
 * 2026-10-17). The server's AuthenticateUserQuery::PerformQuery
 * (reference/ac1999 Network.cpp) checks this account before anything else
 * and answers STR_LOGIN_FAILED, keeping no state and creating no client, so a
 * probe can never leave a Connecting client that would make the server ignore
 * the session's real login from the same endpoint.
 */
export const AC1999_TRACKER_LOGIN: Buffer = Buffer.from(buildPacket1999({
  sequence: 1, flags: F1999.Checksum, recipient: 0, time: 0,
  body: buildLoginBody1999({ version: '4.35752', account: 'acservertracker', password: 'x', portalIteration: 0, cellIteration: 0 }),
}));

/**
 * A probe that sends `packet` to `target` from the slot, paced by `pollMs` (a
 * fixed gap, or the gap after a send at `elapsedMs`), and passes on the first
 * reply from target's host:port.
 *
 * Each send leaves from a NEW socket (port 0 on the slot's address), and every
 * earlier socket keeps listening until the probe ends, so a late reply to any
 * send still counts. The first datagrams of a flow through a just-associated
 * address can be lost and that 5-tuple stay dead while the probe keeps
 * refreshing it: twice (2026-11) one socket's 12 probes got nothing in 6 s,
 * yet the session's first datagram from a new socket on the same address was
 * answered in ~10 ms (docs/aws-hosting.md, "A lost grant sticks the session
 * to its source port"). `sockets` is how many it opened; `replySocket` the
 * 1-based index of the one whose send was answered.
 */
export function udpReplyProbe(
  name: string, packet: Buffer, target: PathTarget, pollMs: number | ((elapsedMs: number) => number) = pathProbePollMs,
  createSocket: () => dgram.Socket = () => dgram.createSocket('udp4'),
): PathProbe {
  const gap = typeof pollMs === 'number' ? () => pollMs : pollMs;
  return {
    name,
    target,
    run: (localAddress, deadlineMs) => new Promise<PathProbeResult>((resolve) => {
      const started = Date.now();
      const socks: dgram.Socket[] = [];
      let attempts = 0;
      let last = `no reply from ${target.host}:${target.port}`;
      let done = false;
      let poll: ReturnType<typeof setTimeout> | undefined;
      const finish = (ok: boolean, replySocket?: number) => {
        if (done) return;
        done = true;
        clearTimeout(poll);
        clearTimeout(deadline);
        for (const s of socks) { try { s.close(); } catch { /* closed */ } }
        resolve({
          ok, ms: Date.now() - started, attempts, sockets: socks.length,
          ...(ok ? { replySocket } : {}),
          last: ok ? `reply from ${target.host}:${target.port}` : last,
        });
      };
      const deadline = setTimeout(() => finish(false), Math.max(0, deadlineMs));
      const send = () => {
        if (done) return;
        const sock = createSocket();
        const index = socks.push(sock);
        sock.on('error', (err) => { last = awsErrorCode(err); finish(false); });
        sock.on('message', (_msg, rinfo) => {
          if (rinfo.address === target.host && rinfo.port === target.port) finish(true, index);
          else last = `foreign reply from ${rinfo.address}:${rinfo.port}`;
        });
        sock.bind({ address: localAddress, port: 0 }, () => {
          if (done) return;
          attempts++;
          sock.send(packet, target.port, target.host, (err) => { if (err) last = awsErrorCode(err); });
        });
        poll = setTimeout(send, gap(Date.now() - started));
      };
      send();
    }),
  };
}

/**
 * The path probe for a session's world, by wire protocol (null: checkip
 * only). Add a server family by returning a probe whose datagram that server
 * answers statelessly. Not for an SPP server (the probe carries no header).
 */
export function pathProbeFor(protocol: 'eor' | 'ac1999', target: PathTarget): PathProbe | null {
  if (target.spp) return null;
  if (protocol === 'ac1999') return udpReplyProbe('ac1999-tracker', AC1999_TRACKER_LOGIN, target);
  return null;
}

/** Allocations tried for an address the world will still let create accounts. */
export const ATTACH_TRIES = 5;

/** Every EC2 call gives up after this long (a stalled endpoint must not hold a slot lock, an admission or a shutdown). */
export const AWS_CALL_TIMEOUT_MS = 10_000;

/** `p`, or a rejection named 'Timeout' after `ms`. */
export function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`${what} timed out after ${ms} ms`), { name: 'Timeout' })), ms);
    timer.unref?.();
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/** The EC2 calls the AWS provider makes, narrow so tests inject a fake. */
export interface Ec2Api {
  allocateAddress(input: { tag: string; instanceId: string }): Promise<{ allocationId: string; publicIp: string }>;
  associateAddress(input: { allocationId: string; networkInterfaceId: string; privateIpAddress: string }): Promise<{ associationId: string }>;
  disassociateAddress(input: { associationId: string }): Promise<void>;
  releaseAddress(input: { allocationId: string }): Promise<void>;
  /** Every address carrying EGRESS_TAG, any instance's. */
  describeTaggedAddresses(): Promise<TaggedAddress[]>;
}

/** An AWS error's code (the SDK's `name`), for logs and the not-found checks. */
export function awsErrorCode(err: unknown): string {
  const e = err as { name?: unknown; Code?: unknown; code?: unknown; message?: unknown } | null;
  const c = e?.name ?? e?.Code ?? e?.code;
  return typeof c === 'string' && c && c !== 'Error' ? c : String(e?.message ?? err);
}

/**
 * The real EC2 client (credentials from the SDK default chain: the instance
 * role). The SDK is imported on first use only, so a bridge with egress off
 * (or on the static provider) never loads it.
 */
export function sdkEc2Api(region: () => Promise<string>, timeoutMs = AWS_CALL_TIMEOUT_MS): Ec2Api {
  // The SDK's HTTP handler has no default timeouts: a stalled endpoint would hang the call forever.
  const opts = () => ({ abortSignal: AbortSignal.timeout(timeoutMs) });
  type Sdk = typeof import('@aws-sdk/client-ec2');
  let ready: Promise<{ sdk: Sdk; client: InstanceType<Sdk['EC2Client']> }> | null = null;
  const get = () => (ready ??= (async () => {
    const sdk = await import('@aws-sdk/client-ec2');
    return { sdk, client: new sdk.EC2Client({ region: await region() }) };
  })().catch((e) => { ready = null; throw e; }));
  return {
    async allocateAddress({ tag, instanceId }) {
      const { sdk, client } = await get();
      const r = await client.send(new sdk.AllocateAddressCommand({
        Domain: 'vpc',
        TagSpecifications: [{ ResourceType: 'elastic-ip', Tags: [{ Key: EGRESS_TAG, Value: tag }, { Key: EGRESS_INSTANCE_TAG, Value: instanceId }] }],
      }), opts());
      if (!r.AllocationId || !r.PublicIp) throw new Error('AllocateAddress returned no address');
      return { allocationId: r.AllocationId, publicIp: r.PublicIp };
    },
    async associateAddress({ allocationId, networkInterfaceId, privateIpAddress }) {
      const { sdk, client } = await get();
      const r = await client.send(new sdk.AssociateAddressCommand({
        AllocationId: allocationId, NetworkInterfaceId: networkInterfaceId, PrivateIpAddress: privateIpAddress, AllowReassociation: false,
      }), opts());
      if (!r.AssociationId) throw new Error('AssociateAddress returned no association');
      return { associationId: r.AssociationId };
    },
    async disassociateAddress({ associationId }) {
      const { sdk, client } = await get();
      await client.send(new sdk.DisassociateAddressCommand({ AssociationId: associationId }), opts());
    },
    async releaseAddress({ allocationId }) {
      const { sdk, client } = await get();
      await client.send(new sdk.ReleaseAddressCommand({ AllocationId: allocationId }), opts());
    },
    async describeTaggedAddresses() {
      const { sdk, client } = await get();
      const r = await client.send(new sdk.DescribeAddressesCommand({ Filters: [{ Name: 'tag-key', Values: [EGRESS_TAG] }] }), opts());
      return (r.Addresses ?? []).filter((a) => a.AllocationId && a.PublicIp).map((a) => ({
        allocationId: a.AllocationId!,
        associationId: a.AssociationId ?? null,
        publicIp: a.PublicIp!,
        slot: a.Tags?.find((t) => t.Key === EGRESS_TAG)?.Value ?? '',
        networkInterfaceId: a.NetworkInterfaceId ?? null,
        instance: a.Tags?.find((t) => t.Key === EGRESS_INSTANCE_TAG)?.Value ?? null,
      }));
    },
  };
}

type FetchFn = (url: string, init?: { method?: string; headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

/** IMDSv2: a session token, then GETs with it. */
export function imdsClient(fetchFn: FetchFn = fetch as unknown as FetchFn, base = 'http://169.254.169.254'): (p: string) => Promise<string> {
  let token: string | null = null;
  return async (p: string) => {
    if (!token) {
      const r = await fetchFn(`${base}/latest/api/token`, { method: 'PUT', headers: { 'X-aws-ec2-metadata-token-ttl-seconds': '21600' }, signal: AbortSignal.timeout(3000) });
      if (!r.ok) throw new Error(`IMDS token: HTTP ${r.status}`);
      token = (await r.text()).trim();
    }
    const r = await fetchFn(`${base}/latest/meta-data/${p}`, { headers: { 'X-aws-ec2-metadata-token': token }, signal: AbortSignal.timeout(3000) });
    if (!r.ok) throw new Error(`IMDS ${p}: HTTP ${r.status}`);
    return (await r.text()).trim();
  };
}

/** What IMDS says about this instance: its id, every attached ENI, and the slots. */
export interface ImdsInstance { instanceId: string; enis: string[]; slots: EgressSlot[] }

/**
 * The addresses sessions can leave from, each with its ENI. On the primary ENI
 * (device-number 0) these are its secondary private IPv4s: its first
 * local-ipv4s entry is the instance's primary address, which carries the
 * instance's own public address and everything else (the WebSocket listener,
 * other worlds). An ENI attached for egress (any other device number) has no
 * such use, so every address on it is a slot, its first one included. An ENI
 * whose device number IMDS doesn't give is treated as the primary one.
 */
export async function discoverImdsInstance(imds: (p: string) => Promise<string>): Promise<ImdsInstance> {
  const instanceId = await imds('instance-id');
  const macs = (await imds('network/interfaces/macs/')).split('\n').map((m) => m.trim().replace(/\/$/, '')).filter(Boolean);
  const enis: string[] = [];
  const slots: EgressSlot[] = [];
  for (const mac of macs) {
    const eni = await imds(`network/interfaces/macs/${mac}/interface-id`);
    enis.push(eni);
    const device = await imds(`network/interfaces/macs/${mac}/device-number`).then((d) => d.trim(), () => '0');
    const ips = (await imds(`network/interfaces/macs/${mac}/local-ipv4s`)).split('\n').map((s) => s.trim()).filter(Boolean);
    const egressOnly = /^\d+$/.test(device) && Number(device) > 0;
    for (const address of egressOnly ? ips : ips.slice(1)) slots.push({ address, eni });
  }
  return { instanceId, enis, slots };
}

/** The slots alone (discoverImdsInstance). */
export async function discoverImdsSlots(imds: (p: string) => Promise<string>): Promise<EgressSlot[]> {
  return (await discoverImdsInstance(imds)).slots;
}

/** Elastic IPs on secondary private IPs (EC2 API through `ec2`, slot discovery through IMDS). */
export class AwsEgressProvider implements EgressProvider {
  readonly name = 'aws' as const;
  private instance: ImdsInstance | null = null;
  constructor(private readonly opts: {
    ec2: Ec2Api;
    /** Configured slot addresses (BRIDGE_EGRESS_SLOTS); each still needs its ENI, from IMDS. */
    slots: string[] | null;
    imds: (p: string) => Promise<string>;
    /** Waits between release retries (tests pass a no-op). */
    sleep?: (ms: number) => Promise<void>;
    /** Each EC2 call's deadline (default AWS_CALL_TIMEOUT_MS), on top of the SDK's own abort signal. */
    callTimeoutMs?: number;
    /** awaitReady's probe (makeEgressProvider: checkIpProbe); without one a fresh address is used at once. */
    probe?: EgressProbe;
    /** awaitReady's clock (tests pair it with `sleep`). */
    now?: () => number;
  }) {
    const ms = opts.callTimeoutMs ?? AWS_CALL_TIMEOUT_MS;
    const e = opts.ec2;
    this.ec2 = {
      allocateAddress: (i) => withTimeout(e.allocateAddress(i), ms, 'AllocateAddress'),
      associateAddress: (i) => withTimeout(e.associateAddress(i), ms, 'AssociateAddress'),
      disassociateAddress: (i) => withTimeout(e.disassociateAddress(i), ms, 'DisassociateAddress'),
      releaseAddress: (i) => withTimeout(e.releaseAddress(i), ms, 'ReleaseAddress'),
      describeTaggedAddresses: () => withTimeout(e.describeTaggedAddresses(), ms, 'DescribeAddresses'),
    };
  }

  /** The EC2 API with every call bounded. */
  private readonly ec2: Ec2Api;

  private async self(): Promise<ImdsInstance> {
    return (this.instance ??= await discoverImdsInstance(this.opts.imds));
  }

  async discoverSlots(): Promise<EgressSlot[]> {
    const all = (await this.self()).slots;
    if (!this.opts.slots) return all;
    return this.opts.slots.map((address) => {
      const found = all.find((s) => s.address === address);
      if (!found) throw new Error(`BRIDGE_EGRESS_SLOTS: ${address} is not an egress address of this instance (a secondary private IPv4, or any address of an added interface)`);
      return found;
    });
  }

  async attach(slot: EgressSlot, persist: (h: HeldAddress) => void, accept?: (publicIp: string) => boolean): Promise<HeldAddress> {
    if (!slot.eni) throw new Error(`slot ${slot.address} has no network interface`);
    const { instanceId } = await this.self();
    // An unacceptable (recycled, spent) address is kept until the end, so the next allocation can't return it again.
    const spent: string[] = [];
    let got: { allocationId: string; publicIp: string } | null = null;
    try {
      for (let i = 0; i < ATTACH_TRIES && !got; i++) {
        const a = await this.ec2.allocateAddress({ tag: slot.address, instanceId });
        if (accept && !accept(a.publicIp)) spent.push(a.allocationId);
        else got = a;
      }
    } finally {
      for (const allocationId of spent) await this.ec2.releaseAddress({ allocationId }).catch(() => {}); // else the reconciler's
    }
    if (!got) throw Object.assign(new Error(`${ATTACH_TRIES} allocations were all spent addresses`), { name: 'NoFreshAddress' });
    const { allocationId, publicIp } = got;
    const held: HeldAddress = { allocationId, associationId: null, publicIp, at: 0 };
    persist(held);
    try {
      const { associationId } = await this.ec2.associateAddress({ allocationId, networkInterfaceId: slot.eni, privateIpAddress: slot.address });
      return { ...held, associationId };
    } catch (err) {
      // Never keep an address no session can use: give it back (the reconciler retries if this fails too).
      await this.ec2.releaseAddress({ allocationId }).catch(() => {});
      throw err;
    }
  }

  async detach(h: HeldAddress): Promise<void> {
    if (h.associationId) {
      try { await this.ec2.disassociateAddress({ associationId: h.associationId }); } catch (err) {
        if (!/NotFound/.test(awsErrorCode(err))) throw err;
      }
    }
    // A release right after a disassociate can still see the address in use; retry briefly.
    const sleep = this.opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    for (let attempt = 0; ; attempt++) {
      try { await this.ec2.releaseAddress({ allocationId: h.allocationId }); return; } catch (err) {
        const code = awsErrorCode(err);
        if (/NotFound/.test(code)) return;
        if (attempt >= 3 || !/InUse|Throttl|RequestLimitExceeded/.test(code)) throw err;
        await sleep(1000 * 2 ** attempt);
      }
    }
  }

  /**
   * Probe from the slot until an answer names the held address, or
   * `deadlineMs` passes (a failed or slow probe counts as not yet). A probe
   * starts every READY_POLL_MS whether or not the earlier ones have ended
   * (READY_MAX_CONCURRENT at most in flight); the first that names the address
   * decides it.
   */
  async awaitReady(slot: EgressSlot, held: HeldAddress, path: PathProbe | null = null, deadlineMs = READY_DEADLINE_MS): Promise<ReadyResult | null> {
    const probe = this.opts.probe;
    if (!probe && !path) return null;
    const now = this.opts.now ?? Date.now;
    const sleep = this.opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const started = now();
    let checkip: ReadyResult | null = null;
    if (probe) {
      const run: { won: { ms: number; attempts: number } | null; attempts: number; last: string } = { won: null, attempts: 0, last: 'no answer' };
      let signalWon = () => {};
      const wonSignal = new Promise<void>((r) => { signalWon = r; });
      const inflight = new Set<Promise<void>>();
      const launch = () => {
        run.attempts++;
        const p: Promise<void> = withTimeout(probe(slot.address, READY_PROBE_TIMEOUT_MS), READY_PROBE_TIMEOUT_MS + 250, 'checkip').then(
          (answer) => {
            if (run.won) return;
            run.last = answer.trim();
            if (run.last === held.publicIp) { run.won = { ms: now() - started, attempts: run.attempts }; signalWon(); }
          },
          (err) => { if (!run.won) run.last = awsErrorCode(err); },
        ).finally(() => { inflight.delete(p); });
        inflight.add(p);
      };
      for (;;) {
        if (inflight.size < READY_MAX_CONCURRENT) launch();
        // One turn of the event loop before the gap starts, so a probe that ends at once is read first.
        await new Promise<void>((r) => setImmediate(r));
        if (run.won) break;
        if (now() - started + READY_POLL_MS >= deadlineMs) {
          // Out of time: no new probe. Those still out get their own timeout, as the last one always did.
          await Promise.all([...inflight]);
          if (run.won) break;
          return { ready: false, ms: now() - started, attempts: run.attempts, last: run.last, probe: 'checkip' };
        }
        await Promise.race([sleep(READY_POLL_MS), wonSignal]);
        if (run.won) break;
      }
      const won = run.won!;
      checkip = { ready: true, ms: won.ms, attempts: won.attempts, last: held.publicIp, probe: 'checkip' };
    }
    if (!path) return checkip;
    // Checkip passed (inside AWS): give the world's own server a chance to answer too. Best-effort:
    // no reply leaves the address ready on checkip's word (pathUnconfirmed), never not-ready.
    const before = checkip?.ms ?? 0;
    const r = await path.run(slot.address, Math.min(PATH_PROBE_MAX_MS, deadlineMs - before));
    const ip = checkip ? { checkipMs: checkip.ms, checkipAttempts: checkip.attempts } : {};
    if (r.ok) return { ready: true, ms: before + r.ms, attempts: r.attempts, last: r.last, probe: path.name, ...ip, sockets: r.sockets, replySocket: r.replySocket };
    return {
      ready: true, ms: before + r.ms, attempts: checkip?.attempts ?? 0, last: checkip?.last ?? r.last, probe: checkip ? 'checkip' : 'none',
      ...ip, pathUnconfirmed: r,
    };
  }

  /**
   * This instance's tagged addresses only (two bridge hosts in one account
   * must never release each other's): associated with one of this
   * instance's ENIs, or unassociated and tagged with this instance's id.
   */
  async listTagged(): Promise<TaggedAddress[]> {
    const { instanceId, enis } = await this.self();
    return (await this.ec2.describeTaggedAddresses()).filter((a) =>
      a.networkInterfaceId ? enis.includes(a.networkInterfaceId) : !a.associationId && a.instance === instanceId);
  }
}

/** The provider BRIDGE_EGRESS_PROVIDER names. */
export function makeEgressProvider(config: EgressConfig): EgressProvider {
  if (config.provider === 'static') return new StaticEgressProvider(config.slots ?? []);
  const imds = imdsClient();
  const region = async () => process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || imds('placement/region');
  return new AwsEgressProvider({ ec2: sdkEc2Api(region), slots: config.slots, imds, probe: checkIpProbe() });
}

// ─── Login requests (the account a login names) ────────

const LOGIN_MAGIC_BEEF = 0xbeefbeef;
const CREDENTIAL_BYTES_1999 = 20;
/** End of retail header flag LoginRequest (also the AC1999 server's 2017-style BT_LOGIN). */
const FLAG_LOGIN_REQUEST = 0x00010000;

/** What a client datagram says about logging in: whether the server takes it as a login, and the account it names (null: none it could log in). */
export interface LoginRead { login: boolean; account: string | null }

const NOT_LOGIN: LoginRead = { login: false, account: null };

/**
 * A 1999 client datagram as the AC1999 server reads it (Network.cpp
 * ProcessConnectionless + AuthenticateUserQuery): connectionless (header
 * recipient 0) with flags 0x10000, or flags exactly 0x2 with a body. The body
 * is u32 tick, u16 version length, the version (read only when 1..32 bytes),
 * then the first 0xBEEFBEEF marker whose 20-byte field (up to its first NUL)
 * holds a ':'; the account is what precedes it. A login with no such field
 * logs nobody in (the server answers "invalid auth").
 */
export function readLoginAccount1999(buf: Buffer): LoginRead {
  const c = readLoginCredential1999(buf);
  return { login: c.login, account: c.account };
}

/** A 1999 login's credential as the server reads it. Held in memory only and never logged: loginCredentialShape is what gets logged. */
export interface LoginCredential1999 extends LoginRead {
  /** The password the server reads (what the 20-byte field kept after the ':'); null when there is no credential. */
  password: string | null;
  /** The field had no NUL: "account:password" filled all 20 bytes, so anything past them never reached the server. */
  fieldFull: boolean;
}

/** readLoginAccount1999, with the password and whether the field was full. */
export function readLoginCredential1999(buf: Buffer): LoginCredential1999 {
  const none = (login: boolean): LoginCredential1999 => ({ login, account: null, password: null, fieldFull: false });
  if (buf.length < 20) return none(false);
  const flags = buf.readUInt32LE(4);
  const size = buf.readUInt16LE(16);
  if (buf.readUInt16LE(8) !== 0) return none(false);
  if (!(flags === FLAG_LOGIN_REQUEST || (flags === 0x2 && size > 0))) return none(false);
  // The server drops a runt (fewer body bytes than the header's size) before reading it.
  if (buf.length - 20 < size) return none(false);
  const body = buf.subarray(20, 20 + size);
  let pos = 4;
  if (pos + 2 > body.length) return none(true);
  const versionLen = body.readUInt16LE(pos);
  pos += 2;
  if (versionLen > 0 && versionLen <= 32) pos += versionLen;
  for (let i = pos; i + 4 + CREDENTIAL_BYTES_1999 <= body.length; i++) {
    if (body.readUInt32LE(i) !== LOGIN_MAGIC_BEEF) continue;
    const field = body.subarray(i + 4, i + 4 + CREDENTIAL_BYTES_1999);
    const nul = field.indexOf(0);
    const cred = field.toString('latin1', 0, nul >= 0 ? nul : CREDENTIAL_BYTES_1999);
    const colon = cred.indexOf(':');
    if (colon < 0) continue;
    return { login: true, account: cred.slice(0, colon), password: cred.slice(colon + 1), fieldFull: nul < 0 };
  }
  return none(true);
}

/**
 * What a refused 1999 login's credential looked like, safe to log (no name,
 * no password): the facts that tell a login the server could never accept
 * from a wrong password. The AC1999 server (AuthenticateUserQuery::PerformQuery)
 * answers ClientLogOnFailed both for a wrong password and for an auto-create
 * CDatabaseIO::CreateAccount refuses: a name outside [A-Za-z0-9_-] or over
 * 32 characters, an empty password, or its per-IP account cap.
 */
export interface LoginCredentialShape {
  /**
   * The field held a ':' at all. false: no credential the server can read (an
   * account name of 20 or more characters fills the field); it answers
   * BadCryptoKey, and the fields below are false / 0.
   */
  credential: boolean;
  /** The name passes CreateAccount's rule (1-32 characters, letters, digits, '_' and '-'). */
  nameValid: boolean;
  nameLength: number;
  /** Nothing followed the ':' (an account name of 19 characters leaves no room in the 20-byte field). */
  passwordEmpty: boolean;
  /** "account:password" filled the 20-byte field; anything past it was dropped (the server stores the same truncation). */
  fieldFull: boolean;
}

/** CDatabaseIO::IsUserNameValid plus CreateAccount's MIN/MAX_USERNAME_LENGTH (1..32). */
export const AC1999_ACCOUNT_NAME = /^[A-Za-z0-9_-]{1,32}$/;

/** The shape of a 1999 login datagram's credential; null when the datagram is no login. */
export function loginCredentialShape(c: LoginCredential1999): LoginCredentialShape | null {
  if (!c.login) return null;
  if (c.account === null || c.password === null) return { credential: false, nameValid: false, nameLength: 0, passwordEmpty: false, fieldFull: false };
  return { credential: true, nameValid: AC1999_ACCOUNT_NAME.test(c.account), nameLength: c.account.length, passwordEmpty: c.password.length === 0, fieldFull: c.fieldFull };
}

/**
 * The fields of the bridge's `login_refused` line for a refused 1999 login:
 * the server's NetError id (the connectionless {u32 id, u32 table} blob),
 * the credential's shape, and whether the account had reached a character
 * list through this bridge before (null: not tracked on this world).
 */
export function loginRefusedFields(shape: LoginCredentialShape, accountKnown: boolean | null, refusal: Buffer): Record<string, unknown> {
  const netError = refusal.length >= 24 ? `0x${refusal.readUInt32LE(20).toString(16).padStart(8, '0')}` : null;
  return { netError, ...shape, accountKnown };
}

/**
 * An end-of-retail LoginRequest (flag 0x10000) as ACE reads it
 * (PacketHeaderOptional, PacketInboundLoginRequest): the optional headers
 * that precede it, then String16L ClientVersion, u32 length, u32
 * NetAuthType, u32 AuthFlags, u32 Timestamp, String16L Account. Auth type 1
 * (GDL's "-a account:password") carries the password in the account string,
 * so the account is what precedes its ':'.
 */
export function readLoginAccountEor(buf: Buffer): LoginRead {
  if (buf.length < 20) return NOT_LOGIN;
  const flags = buf.readUInt32LE(4);
  if (!(flags & FLAG_LOGIN_REQUEST)) return NOT_LOGIN;
  let pos = 20;
  const need = (n: number) => pos + n <= buf.length;
  if (flags & 0x100) pos += 8; // ServerSwitch
  for (const list of [0x1000, 0x2000]) { // RequestRetransmit, RejectRetransmit
    if (!(flags & list)) continue;
    if (!need(4)) return { login: true, account: null };
    pos += 4 + 4 * buf.readUInt32LE(pos);
  }
  if (flags & 0x4000) pos += 4; // AckSequence
  const str16 = (): string | null => {
    if (!need(2)) return null;
    const n = buf.readUInt16LE(pos);
    if (!need(2 + n)) return null;
    const s = buf.toString('latin1', pos + 2, pos + 2 + n);
    pos += 2 + n + ((4 - ((2 + n) % 4)) % 4);
    return s;
  };
  if (str16() === null || !need(16)) return { login: true, account: null };
  const authType = buf.readUInt32LE(pos + 4);
  pos += 16;
  const account = str16();
  if (account === null || account === '') return { login: true, account: null };
  if (authType === 1) {
    const colon = account.indexOf(':');
    return { login: true, account: colon >= 0 ? account.slice(0, colon) : account };
  }
  return { login: true, account };
}

/** The login a client datagram carries, for its session's wire protocol. */
export function readLoginAccount(buf: Buffer, protocol: 'eor' | 'ac1999'): LoginRead {
  return protocol === 'ac1999' ? readLoginAccount1999(buf) : readLoginAccountEor(buf);
}

// ─── Login refusals (the server made no account) ───────

/**
 * NetError string ids (table enum 8, ID_ConnectionError_*) that mean the
 * login created no account. The AC1999 server (Network.cpp) and GDLE:
 *   STR_LOGIN_FAILED 0x04DF9C54 (ClientLogOnFailed): a wrong password for an
 *     existing account, or an auto-create that failed (e.g. its own per-IP cap);
 *   STR_LOGIN_INVALID_AUTH 0x082E3779 (BadCryptoKey): no credential at all;
 *   STR_LOGIN_ACCOUNT_ONLINE 0x0C559B1E (PlayerAlreadyLoggedOn): it exists.
 * Not STR_LOGIN_SERVER_FULL: the AC1999 server answers it after
 * auto-creating the account (AcceptClientLogin runs after CreateAccount).
 */
export const NO_CREATION_NET_ERRORS: ReadonlySet<number> = new Set([0x04df9c54, 0x082e3779, 0x0c559b1e]);
const FLAG_NET_ERROR = 0x00100000;
const OPCODE_CHARACTER_ERROR = 0xf659;
const OPCODE_ACCOUNT_BANNED = 0xf7c1;
const OPCODE_ACCOUNT_BOOT = 0xf7dc;
/**
 * ACE CharacterError codes at login that mean no account was made
 * (AuthenticationHandler): AccountDoesntExist (not found, no auto-create)
 * and Logon (in use: it exists). Not LogonServerFull or ServerCrash1: ACE
 * sends those after its auto-create.
 */
const NO_CREATION_CHARACTER_ERRORS: ReadonlySet<number> = new Set([0x0a, 0x01]);

/** The NetError string id of an end-of-retail server packet's optional header (ClientConnection netErrorPayloadOffset), or null. */
function netErrorIdEor(buf: Buffer): number | null {
  if (buf.length < 20) return null;
  const flags = buf.readUInt32LE(4);
  if (!(flags & FLAG_NET_ERROR)) return null;
  if (flags & (0x800 | 0x10000 | 0x20000 | 0x40000 | 0x80000)) return null; // a header we can't step over
  let o = 20;
  if (flags & 0x100) o += 8; // ServerSwitch
  if (flags & 0x200) o += 16; // LogonServerAddr
  for (const list of [0x1000, 0x2000]) {
    if (!(flags & list)) continue;
    if (o + 4 > buf.length) return null;
    o += 4 + 4 * buf.readUInt32LE(o);
  }
  if (flags & 0x4000) o += 4; // AckSequence
  return o + 4 <= buf.length ? buf.readUInt32LE(o) : null;
}

/**
 * Whether a server datagram explicitly refuses the login in a way that
 * proves no account was created by it (the session's pending new-account
 * markers are then dropped). A silent drop or a client close says nothing.
 *   1999: the connectionless NetError blob (flags 0x100000, {u32 id, u32 table}).
 *   End of retail: a NetError optional header (GDLE); ACE's CharacterError
 *   AccountDoesntExist / Logon; AccountBanned (the account exists); an
 *   AccountBoot for a wrong password (the account exists). Not a boot for
 *   any other reason: ACE's client-version boot comes after its auto-create.
 */
export function readLoginRefusal(buf: Buffer, protocol: 'eor' | 'ac1999'): boolean {
  if (protocol === 'ac1999') {
    return buf.length >= 28 && (buf.readUInt32LE(4) & FLAG_NET_ERROR) !== 0 && NO_CREATION_NET_ERRORS.has(buf.readUInt32LE(20));
  }
  const id = netErrorIdEor(buf);
  if (id !== null) return NO_CREATION_NET_ERRORS.has(id);
  for (const m of readSingleFragmentMessages(buf)) {
    if (m.length < 4) continue;
    const op = m.readUInt32LE(0);
    if (op === OPCODE_CHARACTER_ERROR && m.length >= 8 && NO_CREATION_CHARACTER_ERRORS.has(m.readUInt32LE(4))) return true;
    if (op === OPCODE_ACCOUNT_BANNED) return true;
    if (op === OPCODE_ACCOUNT_BOOT && m.length >= 6) {
      const n = m.readUInt16LE(4);
      if (6 + n <= m.length && /password/i.test(m.toString('latin1', 6, 6 + n))) return true;
    }
  }
  return false;
}


// ─── File helpers ──────────────────────────────────────

function errno(err: unknown): string | undefined { return (err as NodeJS.ErrnoException)?.code; }

function setMtime(file: string, at: number): void {
  const s = at / 1000;
  try { fs.utimesSync(file, s, s); } catch { /* removed meanwhile */ }
}

function mtimeOf(file: string): number | null {
  try { return fs.statSync(file).mtimeMs; } catch { return null; }
}

function readText(file: string): string | null {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

function unlinkQuiet(file: string): void {
  try { fs.unlinkSync(file); } catch { /* gone */ }
}

/** Write a file atomically (temp + rename), its mtime set to `at`. */
function writeAtomic(file: string, content: string, at: number): void {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, content);
  setMtime(tmp, at);
  fs.renameSync(tmp, file);
}

/** A filesystem-safe name for an address or world key. */
function safeName(s: string): string { return s.toLowerCase().replace(/[^a-z0-9._-]/g, '_'); }

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The JSON in a session lock file. */
interface SessionRecord {
  sessionId: string;
  pid: number;
  startedAt: number;
  world: string;
  realIpHash: string;
  slot: string;
  /**
   * The salted hash of the page's trace (BUG.egress-cap-own-resume): a later connect from the same
   * page, real IP and world supersedes this session. Absent: no trace (or a record from an older
   * bridge), never superseded.
   */
  traceHash?: string;
}

// ─── The manager ───────────────────────────────────────

/** A session's hold on a slot. */
export interface EgressLease {
  readonly sessionId: string;
  readonly world: string;
  /** The local address the session's UDP socket binds to (a login for a new account may move it: checkLogin 'moved'). */
  readonly localAddress: string;
  /** The address the game server sees (null for static: the local address is it). */
  readonly publicIp: string | null;
  /** The world limits new accounts per real IP (check every login). */
  readonly accountRule: boolean;
  /** Free the slot (idempotent). */
  release(): void;
}

export type EgressRefusal = 'ip_cap' | 'full';

/**
 * checkLogin's answer. 'moved': allowed, on another slot (the session's
 * address had made the world's accountsPerAddress creations): rebind before
 * forwarding. 'new_account_cap': the real IP's limit. 'new_account_unavailable':
 * no address that may still create an account could be had.
 */
export type LoginVerdict = 'ok' | 'moved' | 'new_account_cap' | 'new_account_unavailable';

export type AcquireResult =
  | { ok: true; lease: EgressLease }
  /** `perAddress`: on 'ip_cap', the world's sessionsPerAddress the real IP already holds (the client's text names it). */
  | { ok: false; refusal: EgressRefusal; detail: string; perAddress?: number };

interface LeaseState {
  record: SessionRecord;
  file: string;
  released: boolean;
  /** The slot's public address (null for static). */
  publicIp: string | null;
  /** For each unknown account let through: the address (addrKey) its creation counts against. */
  loginAddr: Map<string, string>;
  /** The account whose pending markers this session's latest login wrote (an explicit refusal drops them). */
  lastNewLogin: string | null;
  /** Account hashes this session's logins were let through for. */
  allowed: Set<string>;
  /** The session's world's path probe (pathProbeFor), run on every fresh address it gets; null: checkip only. */
  pathProbe: PathProbe | null;
  /** The standby this session was just put on (takeStandby): its address is checked once more before use (ensureAddress). */
  standby: StandbyRecord | null;
  /** The session was put on the slot a standby is still being made ready on: it waits for that attach. */
  standbyWarming: boolean;
}

/**
 * standby.json: the one warm standby address. `allocationId` null: a process
 * is making it ready on `slot` (a claim, so two processes never warm two).
 */
interface StandbyRecord {
  /** The manager (a random token per process start: container PIDs repeat) that keeps it fresh. */
  owner: string;
  slot: string;
  allocationId: string | null;
  publicIp: string | null;
  /** When it became ready (or the warm began), manager clock. */
  at: number;
  /** `host:port` of the world server whose path probe answered through it; null: checkip only. */
  path: string | null;
}

/** Where a session's address came from (egress_acquire `source`). */
export type AddressSource = 'standby' | 'standby_warming' | 'reuse' | 'cold' | 'static';

/** ensureStandby's answer. */
export type StandbyOutcome = 'off' | 'have' | 'warmed' | 'none' | 'taken' | 'failed';

export interface EgressManagerOptions {
  config: EgressConfig;
  provider: EgressProvider;
  log?: Logger;
  now?: () => number;
  /** Run timers (refresh, reconcile, grace releases); tests turn them off and call the steps. */
  timers?: boolean;
  /** start()'s first reconcile is waited for at most this long (default 15 s); it goes on in the background. */
  startReconcileMs?: number;
  /** Retry delays after a failed start (startWithRetry), the last repeating. Default 30 s, 2 min, 10 min. */
  startRetryMs?: number[];
  /** The path probe for a session's target (default pathProbeFor). */
  pathProbeFor?: (protocol: 'eor' | 'ac1999', target: PathTarget) => PathProbe | null;
}

/** Where a session's datagrams go, for its world's path probe (acquire). */
export interface SessionPath extends PathTarget { protocol: 'eor' | 'ac1999' }

/**
 * An egress session whose server has sent nothing this long after its first
 * upstream datagram is moved once to another address (moveForNoReply), on a
 * new socket. One fresh address got no reply for 12 s across six login
 * resends from one port: most likely a lost first grant, after which the
 * AC1999 server ignores that endpoint's logins (EARLY_RESEND_MS). The early
 * resends rotate the port first; this is the last resort.
 */
export const NO_REPLY_MOVE_MS = 5_000;

/**
 * An egress session with no server byte yet resends its last upstream
 * datagram at these offsets from its first (server.ts), each from a NEW UDP
 * socket on the same slot (a new source port). The AC1999 server's
 * AcceptClientLogin ignores a login from the same source endpoint while that
 * account's client is Connecting, so a session whose first grant was lost on
 * the way back (a new Elastic IP's outside path still opening, 2026-10-17) is
 * stuck on that port: the same login resent from it gets nothing, while from
 * a new port the server drops the stale session and answers in ms (local
 * repro, server log "Re-connect for account ... dropping stale session"). A
 * login that never arrived is answered on the new port just the same. Every
 * offset is below NO_REPLY_MOVE_MS, which moves the session to another
 * address. The browser's own resend comes only every 6 s.
 */
export const EARLY_RESEND_MS: readonly number[] = [1_000, 2_000, 3_000, 4_000];

/**
 * A socket an early resend or the no-reply move retired stays open this long,
 * read-only (server.ts retireUdp): nothing it receives reaches the tab and
 * nothing is sent from it. A datagram from the server on it logs
 * `egress_late_reply` once, so a server that answers an older login after the
 * newest one (AC1999 AcceptClientLogin drops the live session for a login from
 * another endpoint) shows in the logs. Telemetry only; trace 798678d44f1bef6d
 * (2026-12-07): first reply 18 s after the login, the world went silent 15 s later.
 */
export const RETIRED_SOCKET_WATCH_MS = 60_000;

/** moveForNoReply moved the session. */
export interface NoReplyMoved { from: string; to: string; publicIp: string | null }
/** moveForNoReply left the session where it was: why, and a fresh address it attached on the way (or null). */
export interface NoReplyStay { stay: string; attached: string | null }
export type NoReplyMove = NoReplyMoved | NoReplyStay;

/** shutdown waits this long for stop() at most (AWS calls are bounded too, but a release per slot adds up). */
export const STOP_DEADLINE_MS = 20_000;

export class EgressManager {
  readonly worlds: ReadonlyMap<string, EgressWorld>;
  private slots: EgressSlot[] = [];
  private readonly dir: string;
  private readonly graceMs: number;
  private readonly log: Logger;
  private readonly now: () => number;
  private readonly timers: boolean;
  private salt = '';
  private readonly leases = new Map<string, LeaseState>();
  private readonly releaseTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private supersedeTimer: ReturnType<typeof setInterval> | null = null;
  /** The bridge's handler for a lease of this process that a connect superseded (it closes that session). */
  private supersededHandler: ((sessionId: string) => void) | null = null;
  private reconcileTimer: ReturnType<typeof setInterval> | null = null;
  /** AWS work under way (attach, detach, reconcile); stop() waits for it. */
  private readonly inflight = new Set<Promise<unknown>>();
  /** Consecutive listings that missed a recorded allocation (it is forgotten after two). */
  private readonly misses = new Map<string, number>();
  private stopped = false;
  /** Why start() failed: every egress world is then refused as full. */
  private failed: string | null = null;
  /** BRIDGE_EGRESS_STANDBY (0: none, and nothing below ever allocates). */
  private readonly standbyCount: number;
  /** This process's name in standby.json. */
  private readonly token = randomBytes(8).toString('hex');
  /** The standby pass under way (one at a time), and whether another was asked for meanwhile. */
  private warming: Promise<StandbyOutcome> | null = null;
  private rewarm = false;
  /** The newest session's path probe: a standby is confirmed against that world server too. */
  private lastPathProbe: PathProbe | null = null;

  constructor(private readonly opts: EgressManagerOptions) {
    this.worlds = opts.config.worlds;
    this.dir = opts.config.dir;
    this.graceMs = opts.config.graceMs;
    this.log = opts.log ?? (() => {});
    this.now = opts.now ?? Date.now;
    this.timers = opts.timers ?? true;
    this.standbyCount = opts.provider.name === 'static' ? 0 : Math.min(1, Math.max(0, opts.config.standby ?? 0));
  }

  /** Discover the slots, prepare the state dir, reconcile once and start the timers. Throws when there is no usable slot. */
  async start(): Promise<void> {
    for (const d of ['sessions', 'slots', 'accounts']) fs.mkdirSync(path.join(this.dir, d), { recursive: true });
    this.salt = await this.loadSalt();
    this.slots = await this.opts.provider.discoverSlots();
    if (this.slots.length === 0) throw new Error('egress: no slots (no secondary private IPv4s found and BRIDGE_EGRESS_SLOTS unset)');
    this.log('info', 'egress_start', { provider: this.opts.provider.name, slots: this.slots.map((s) => s.address), worlds: [...this.worlds.values()], graceSeconds: this.graceMs / 1000 });
    // Bounded: the bridge starts listening even when AWS is slow (the pass goes on, and never throws).
    const first = this.reconcile();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([first, new Promise<void>((r) => { timer = setTimeout(r, this.opts.startReconcileMs ?? 15_000); timer.unref?.(); })]);
    clearTimeout(timer);
    // After the reconcile (it frees what a dead process left), in the background: logins never wait for it.
    // (A turn later: a start that startWithRetry retried clears its failure only once this returns.)
    void first.then(() => { setImmediate(() => { void this.ensureStandby('start'); }); });
    if (this.timers) {
      this.refreshTimer = setInterval(() => this.refresh(), SESSION_REFRESH_MS);
      this.refreshTimer.unref?.();
      this.supersedeTimer = setInterval(() => this.collectSuperseded(), SUPERSEDE_POLL_MS);
      this.supersedeTimer.unref?.();
      // The same pass keeps the standby: a failed warm, or one given back by a bridge that stopped, is retried here.
      this.reconcileTimer = setInterval(() => { void this.reconcile().then(() => this.ensureStandby('periodic')); }, RECONCILE_INTERVAL_MS);
      this.reconcileTimer.unref?.();
    }
  }

  /** start() failed: refuse every egress world as full (the bridge keeps serving every other world). */
  disable(reason: string): void {
    this.failed = reason;
  }

  get disabled(): string | null { return this.failed; }

  private retryTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * start(), and on failure (logged loudly) keep the egress worlds refused
   * as full and try again after 30 s, 2 min, then every 10 min, until it
   * works or stop() is called. Never throws.
   */
  async startWithRetry(attempt = 0): Promise<void> {
    try {
      await this.start();
      if (this.failed) this.log('info', 'egress_start_recovered', { attempt });
      this.failed = null;
    } catch (err) {
      const reason = (err as Error)?.message ?? String(err);
      const delays = this.opts.startRetryMs ?? [30_000, 120_000, 600_000];
      const next = delays[Math.min(attempt, delays.length - 1)];
      this.failed = reason;
      this.log('error', 'egress_start_failed', { reason, worlds: [...this.worlds.keys()], attempt, retryInSeconds: next / 1000, note: 'egress worlds are refused as full until a retry succeeds' });
      if (this.stopped) return;
      this.retryTimer = setTimeout(() => { this.retryTimer = null; void this.startWithRetry(attempt + 1); }, next);
      this.retryTimer.unref?.();
    }
  }

  /**
   * The bridge is exiting (its sessions already closed): wait for AWS work
   * under way, drop this process's session files, and give back at once (no
   * grace) the address of every slot no process has a session on, so nothing
   * is left billing for a successor that may never come.
   */
  async stop(deadlineMs = STOP_DEADLINE_MS): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<'deadline'>((r) => { timer = setTimeout(() => r('deadline'), deadlineMs); timer.unref?.(); });
    const how = await Promise.race([this.stopInner(), deadline]);
    clearTimeout(timer);
    if (how === 'deadline') this.log('warn', 'egress_stop_deadline', { seconds: deadlineMs / 1000, note: 'exiting with AWS work unfinished; the next reconciler frees what is left' });
  }

  private async stopInner(): Promise<'done'> {
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    if (this.stopped) { await Promise.allSettled([...this.inflight]); return 'done'; }
    this.stopped = true;
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    if (this.supersedeTimer) clearInterval(this.supersedeTimer);
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    for (const t of this.releaseTimers.values()) clearTimeout(t);
    this.releaseTimers.clear();
    await Promise.allSettled([...this.inflight]);
    for (const l of this.leases.values()) { l.released = true; unlinkQuiet(l.file); }
    this.leases.clear();
    // This process's standby goes back with the rest (another live bridge's is left to it: releaseIfIdle 'busy').
    const standby = this.readStandby();
    if (standby?.owner === this.token) {
      unlinkQuiet(this.standbyFile());
      if (standby.allocationId) this.log('info', 'egress_standby', { action: 'released', slot: standby.slot, publicIp: standby.publicIp, why: 'shutdown', heldMs: this.now() - standby.at });
    }
    if (this.opts.provider.name === 'static' || this.failed) return 'done';
    const slots = new Set([...this.slots.map((s) => s.address), ...this.recordedSlots()]);
    for (const slot of this.spentFirst(slots)) await this.releaseIfIdle(slot, 0);
    return 'done';
  }

  isEgressWorld(key: string): boolean { return this.worlds.has(key.toLowerCase()); }

  slotAddresses(): string[] { return this.slots.map((s) => s.address); }

  /** A salted hash: real IPs and account names never reach the disk in clear. */
  hash(kind: string, value: string): string {
    return createHash('sha256').update(`${this.salt}\0${kind}\0${value}`).digest('hex').slice(0, 32);
  }

  private track<T>(p: Promise<T>): Promise<T> {
    this.inflight.add(p);
    const done = () => { this.inflight.delete(p); };
    p.then(done, done);
    return p;
  }

  // ── Acquire / release ──

  /**
   * A slot for a session to `worldKey` from `realIp`, with its public address
   * attached before this resolves (so the session's first datagram already
   * leaves from it). Refuses 'ip_cap' when the real IP already holds the
   * world's per-address session limit, 'full' when every slot does (or AWS
   * could not give one an address, or egress failed to start). Never throws.
   */
  async acquire(worldKey: string, realIp: string, target: SessionPath | null = null, trace: string | null = null): Promise<AcquireResult> {
    const world = this.worlds.get(worldKey.toLowerCase());
    if (!world) return { ok: false, refusal: 'full', detail: 'not an egress world' };
    const realIpHash = this.hash('ip', realIpKey(realIp));
    // Only a well-formed trace (the page's 64 random bits) can ever supersede (BUG.egress-cap-own-resume).
    const traceHash = trace && /^[a-z0-9]{8,32}$/.test(trace) ? this.hash('trace', trace) : null;
    if (this.failed) return this.refuse(world.key, realIpHash, 'full', `egress unavailable: ${this.failed}`);
    if (this.stopped) return this.refuse(world.key, realIpHash, 'full', 'egress stopped');
    let picked: { slot: EgressSlot; state: LeaseState } | { refusal: EgressRefusal; detail: string };
    try {
      picked = await this.withLock('alloc.lock', ALLOC_LOCK, async () => this.pick(world, realIpHash, traceHash));
    } catch (err) {
      return this.refuse(world.key, realIpHash, 'full', `state: ${(err as Error).message}`);
    }
    if ('refusal' in picked) {
      const refused = this.refuse(world.key, realIpHash, picked.refusal, picked.detail);
      return picked.refusal === 'ip_cap' && !refused.ok ? { ...refused, perAddress: world.sessionsPerAddress } : refused;
    }
    let { slot } = picked;
    const { state } = picked;
    // A fresh address must answer from the session's own world server too (pathProbeFor), on every attach this session makes.
    state.pathProbe = target ? (this.opts.pathProbeFor ?? pathProbeFor)(target.protocol, target) : null;
    if (state.pathProbe) this.lastPathProbe = state.pathProbe;
    this.leases.set(state.record.sessionId, state);
    const started = this.now();
    let held: HeldAddress | null = null;
    const info: { source?: AddressSource } = {};
    const tried = new Set<string>();
    for (;;) {
      // stop() began meanwhile: no new address for a bridge on its way out.
      if (this.stopped) {
        if (!state.released) this.dropLease(state);
        return this.refuse(world.key, realIpHash, 'full', 'egress stopped');
      }
      tried.add(slot.address);
      try {
        held = await this.track(this.ensureAddress(slot, undefined, state.pathProbe, { state, info }));
        break;
      } catch (err) {
        const failedSlot = slot.address;
        // Another slot that already holds an address with room takes the player instead.
        let alt: EgressSlot | null = null;
        try { alt = await this.withLock('alloc.lock', ALLOC_LOCK, async () => this.repick(world, state, tried)); } catch { alt = null; }
        if (!alt && !state.released) this.dropLease(state);
        // An address the failed slot already held keeps its normal grace (this session is off it now).
        if (this.readAddr(failedSlot) && !this.liveSessions().some((s) => s.slot === failedSlot)) this.scheduleRelease(failedSlot, this.graceMs);
        if (!alt) return this.refuse(world.key, realIpHash, 'full', `aws:${awsErrorCode(err)}`);
        this.log('info', 'egress_fallback', { world: world.key, from: failedSlot, to: alt.address, reason: `aws:${awsErrorCode(err)}` });
        slot = alt;
      }
    }
    if (this.stopped) {
      if (!state.released) this.dropLease(state);
      return this.refuse(world.key, realIpHash, 'full', 'egress stopped');
    }
    state.publicIp = held?.publicIp ?? null;
    const lease: EgressLease = {
      sessionId: state.record.sessionId,
      world: world.key,
      get localAddress() { return state.record.slot; },
      get publicIp() { return state.publicIp; },
      accountRule: world.newAccountsPerRealIp !== null || world.accountsPerAddress !== null,
      release: () => this.release(state),
    };
    this.log('info', 'egress_acquire', {
      egressSession: state.record.sessionId, world: world.key, slot: slot.address, publicIp: lease.publicIp,
      realIpHash, ms: this.now() - started,
      // standby: the warm standby's address; standby_warming: one still being made ready (waited for the rest);
      // reuse: the slot already held it; cold: attached now (associate + the readiness wait).
      source: info.source ?? 'static',
    });
    return { ok: true, lease };
  }

  /**
   * The server has sent this session nothing since its first datagram
   * (NO_REPLY_MOVE_MS): move it to another address, once (the caller's
   * rule), and retire the old one, which may be bad. Another slot holding a
   * working address with room on the world comes first, else a free slot
   * gets a new address (with the readiness check). The per-real-IP caps are
   * untouched (the same session, the same allowances); an unresolved
   * new-account login the session let through will be resent from the new
   * address, so that address needs creation room and gets its own pending
   * marker, while the old address's marker stays (the server may have made
   * the account and lost only its replies). `stillSilent` is asked once the
   * new address is ready: a reply meanwhile (AC1999 answers only the address
   * that logged in) undoes the move, and is checked under the plan lock too,
   * so no AWS call starts once a reply is in. Returns the move, or why the
   * session stays where it is (`answered`, `no_slot`, `aws:<code>`, …;
   * `attached`: a fresh address made for an abandoned move, left to its
   * normal idle grace). The caller logs either. Never throws.
   */
  async moveForNoReply(lease: EgressLease, stillSilent: () => boolean): Promise<NoReplyMove> {
    const state = this.leases.get(lease.sessionId);
    const world = this.worlds.get(lease.world);
    const stay = (reason: string, attached: string | null = null): NoReplyStay => ({ stay: reason, attached });
    if (!state || !world || state.released || this.stopped || this.failed) return stay('released');
    const from = state.record.slot;
    const fromIp = state.publicIp;
    const pending = [...state.loginAddr.keys()];
    const room = (addr: string) => world.accountsPerAddress === null || this.addrCount(world, addr) + pending.length <= world.accountsPerAddress;
    const isStatic = this.opts.provider.name === 'static';
    const back = () => this.withLock('alloc.lock', ALLOC_LOCK, async () => { if (!state.released) this.moveSession(state, from, fromIp); }).catch(() => {});
    try {
      const plan = await this.withLock('alloc.lock', ALLOC_LOCK, async (): Promise<EgressSlot | { allocate: EgressSlot } | 'released' | 'answered' | null> => {
        if (state.released) return 'released';
        if (!stillSilent()) return 'answered';
        const onWorld = this.liveSessions().filter((s) => s.world === world.key && s.sessionId !== state.record.sessionId);
        const held = this.slots
          .filter((sl) => sl.address !== from)
          .map((sl) => {
            const h = this.readAddr(sl.address);
            const addr = h ? (h.associationId && !h.releasing ? h.publicIp : null) : (isStatic ? sl.address : null);
            return { sl, addr, count: onWorld.filter((s) => s.slot === sl.address).length };
          })
          .filter((c) => c.addr !== null && c.count < world.sessionsPerAddress && room(c.addr))
          .sort((a, b) => a.count - b.count)[0];
        if (held) {
          this.moveSession(state, held.sl.address, isStatic ? null : held.addr);
          // The standby: through ensureAddress below, which checks it once more (and replaces a dead one).
          if (state.standby) return { allocate: held.sl };
          return held.sl;
        }
        const free = isStatic ? null : this.freeSlot(state);
        if (!free) return null;
        this.moveSession(state, free.address, null);
        return { allocate: free };
      });
      if (!plan) return stay('no_slot');
      if (typeof plan === 'string') return stay(plan);
      let attached: string | null = null;
      if ('allocate' in plan) {
        try {
          const h = await this.track(this.ensureAddress(plan.allocate, room, state.pathProbe, { state }));
          state.publicIp = h?.publicIp ?? null;
          attached = state.publicIp;
        } catch (err) {
          await back();
          return stay(`aws:${awsErrorCode(err)}`);
        }
      }
      if (state.released) return stay('released', attached);
      if (!stillSilent()) { await back(); return stay('answered', attached); }
      const to = state.record.slot;
      await this.withLock('alloc.lock', ALLOC_LOCK, async () => {
        if (world.accountsPerAddress === null) return;
        const addr = this.addrKey(state);
        for (const ah of pending) {
          this.writeMarker(path.join(this.addrDir(world.key, addr), ah));
          state.loginAddr.set(ah, addr);
        }
      });
      // Retired, not kept for its grace: it may be what lost the replies (a session still on it keeps it).
      if (!isStatic && !this.liveSessions().some((s) => s.slot === from)) void this.releaseIfIdle(from, 0, 'no_reply');
      return { from, to, publicIp: state.publicIp };
    } catch (err) {
      return stay((err as Error).message);
    }
  }

  private refuse(world: string, realIpHash: string, refusal: EgressRefusal, detail: string): AcquireResult {
    this.log('info', 'egress_refused', { world, realIpHash, refusal, reason: detail });
    return { ok: false, refusal, detail };
  }

  /**
   * Under alloc.lock, after an attach failed: move the session to an untried
   * slot that already holds a working address and has room on its world
   * (no AWS call needed there), or null.
   */
  private repick(world: EgressWorld, state: LeaseState, tried: Set<string>): EgressSlot | null {
    if (state.released) return null;
    const onWorld = this.liveSessions().filter((s) => s.world === world.key && s.sessionId !== state.record.sessionId);
    const alt = this.slots
      .filter((sl) => !tried.has(sl.address))
      .filter((sl) => { const h = this.readAddr(sl.address); return !!h?.associationId && !h.releasing; })
      .map((sl) => ({ sl, count: onWorld.filter((s) => s.slot === sl.address).length }))
      .filter((c) => c.count < world.sessionsPerAddress)
      .sort((a, b) => a.count - b.count)[0]?.sl ?? null;
    if (!alt) return null;
    const from = state.record.slot;
    state.record.slot = alt.address;
    writeAtomic(state.file, JSON.stringify(state.record), this.now());
    this.touchActive(from);
    this.touchActive(alt.address);
    this.cancelReleaseTimer(alt.address);
    this.takeStandby(alt.address, state);
    return alt;
  }

  /** Under alloc.lock: apply the per-real-IP cap, choose a slot and write the session's lock file. */
  private pick(world: EgressWorld, realIpHash: string, traceHash: string | null = null): { slot: EgressSlot; state: LeaseState } | { refusal: EgressRefusal; detail: string } {
    let live = this.liveSessions();
    // BUG.egress-cap-own-resume: the same page's session on this world from this real IP is one it
    // abandoned (the page closes its old socket before opening a new one). The bridge closes its own
    // such sessions before acquiring (server.ts supersedeOwn); one another process holds (a draining
    // bridge) is superseded here: its record stops counting now and its owner closes it.
    if (traceHash) {
      const own = live.filter((r) => r.world === world.key && r.realIpHash === realIpHash && r.traceHash === traceHash);
      for (const r of own) this.supersedeRecord(r);
      if (own.length) live = live.filter((r) => !own.includes(r));
    }
    const onWorld = live.filter((s) => s.world === world.key);
    const mine = onWorld.filter((s) => s.realIpHash === realIpHash).length;
    if (mine >= world.sessionsPerAddress) return { refusal: 'ip_cap', detail: `real IP holds ${mine} of ${world.sessionsPerAddress} sessions on ${world.key}` };
    // Fewest sessions on this world first (one player per address while any is free), then a
    // slot that already holds an address (no new allocation), then the configured order.
    // Among equals the standby comes last: an address another session left (in its grace) is used first, and the standby kept.
    // A slot a standby is being made ready on counts as holding one: the session waits for the rest of that attach.
    const standby = this.readStandby();
    const standbySlot = standby?.allocationId ? standby.slot : null;
    const warmingSlot = standby && !standby.allocationId && this.standbyFresh() ? standby.slot : null;
    const ranked = this.slots
      // held: 0 an address that may still create accounts, 1 a spent one (fine for existing accounts), 2 none yet.
      .map((slot, i) => ({ slot, i, count: onWorld.filter((s) => s.slot === slot.address).length, held: this.readAddr(slot.address) ? (this.slotSpent(slot.address, world) ? 1 : 0) : (slot.address === warmingSlot ? 0 : 2), standby: slot.address === standbySlot ? 1 : 0 }))
      .filter((c) => c.count < world.sessionsPerAddress)
      .sort((a, b) => a.count - b.count || a.held - b.held || a.standby - b.standby || a.i - b.i);
    if (ranked.length === 0) return { refusal: 'full', detail: `all ${this.slots.length} slots carry ${world.sessionsPerAddress} sessions on ${world.key}` };
    const slot = ranked[0].slot;
    const at = this.now();
    const record: SessionRecord = {
      sessionId: `${process.pid}-${randomBytes(6).toString('hex')}`, pid: process.pid, startedAt: at,
      world: world.key, realIpHash, slot: slot.address, ...(traceHash ? { traceHash } : {}),
    };
    const file = path.join(this.dir, 'sessions', `${record.sessionId}.json`);
    writeAtomic(file, JSON.stringify(record), at);
    this.touchActive(slot.address);
    this.cancelReleaseTimer(slot.address);
    const state: LeaseState = { record, file, released: false, allowed: new Set(), publicIp: null, loginAddr: new Map(), lastNewLogin: null, pathProbe: null, standby: null, standbyWarming: false };
    this.takeStandby(slot.address, state);
    return { slot, state };
  }

  /**
   * Under alloc.lock: a session record superseded by its own page's new connect. Its file becomes a
   * tombstone (no longer a live session, so no cap counts it); a lease of this process is dropped and
   * handed to the bridge's handler at once, another process's is collected by its owner
   * (collectSuperseded, every SUPERSEDE_POLL_MS), which closes the session.
   */
  private supersedeRecord(r: SessionRecord): void {
    const file = path.join(this.dir, 'sessions', `${r.sessionId}.json`);
    const tomb = path.join(this.dir, 'sessions', `${r.sessionId}.superseded`);
    const mine = this.leases.get(r.sessionId);
    if (mine) {
      this.release(mine, 'superseded');
    } else {
      try { fs.renameSync(file, tomb); } catch { return; /* ended meanwhile */ }
      setMtime(tomb, this.now());
    }
    this.log('info', 'egress_superseded', { egressSession: r.sessionId, world: r.world, slot: r.slot, realIpHash: r.realIpHash, owner: mine ? 'this_process' : 'other_process', ownerPid: r.pid });
    this.touchActive(r.slot);
    if (mine) this.supersededHandler?.(r.sessionId);
  }

  /** The bridge closes a session of this process whose lease a connect superseded (sessionId: EgressLease.sessionId). */
  onSuperseded(handler: ((sessionId: string) => void) | null): void { this.supersededHandler = handler; }

  /**
   * This process's leases another process superseded (their tombstone exists): dropped (the slot's
   * idle grace starts if nobody else uses it) and handed to the bridge's handler. Returns their ids.
   */
  collectSuperseded(): string[] {
    const out: string[] = [];
    for (const l of [...this.leases.values()]) {
      const tomb = path.join(this.dir, 'sessions', `${l.record.sessionId}.superseded`);
      if (mtimeOf(tomb) === null) continue;
      unlinkQuiet(tomb);
      this.release(l, 'superseded');
      out.push(l.record.sessionId);
      this.supersededHandler?.(l.record.sessionId);
    }
    return out;
  }

  /**
   * A planned handover (handover.ts): this process lets go of the lease
   * without freeing its slot. The session record stays where it is (another
   * bridge process takes it over with adopt()); a record nobody adopts goes
   * stale after SESSION_STALE_MS like a dead process's.
   */
  handOff(lease: EgressLease): void {
    const state = this.leases.get(lease.sessionId);
    if (!state || state.released) return;
    state.released = true;
    this.leases.delete(state.record.sessionId);
    setMtime(state.file, this.now());
    this.log('info', 'egress_session_handoff', { egressSession: state.record.sessionId, world: state.record.world, slot: state.record.slot });
  }

  /**
   * Take over the session record another bridge process handed off (its
   * planned handover): this process keeps it fresh and frees it at the end.
   * Null when there is no such live record, it is for another world, or this
   * process already holds it.
   */
  adopt(sessionId: string, worldKey: string): EgressLease | null {
    if (!/^[A-Za-z0-9-]{1,64}$/.test(sessionId) || this.leases.has(sessionId)) return null;
    const world = this.worlds.get(worldKey.toLowerCase());
    if (!world) return null;
    const file = path.join(this.dir, 'sessions', `${sessionId}.json`);
    let record: SessionRecord;
    try { record = JSON.parse(fs.readFileSync(file, 'utf8')) as SessionRecord; } catch { return null; }
    if (record.sessionId !== sessionId || record.world !== world.key) return null;
    const m = mtimeOf(file);
    if (m === null || this.now() - m > SESSION_STALE_MS) return null;
    record.pid = process.pid;
    writeAtomic(file, JSON.stringify(record), this.now());
    const held = this.readAddr(record.slot);
    const state: LeaseState = {
      record, file, released: false, allowed: new Set(), publicIp: held?.publicIp ?? null,
      loginAddr: new Map(), lastNewLogin: null, pathProbe: null, standby: null, standbyWarming: false,
    };
    this.leases.set(sessionId, state);
    this.touchActive(record.slot);
    this.cancelReleaseTimer(record.slot);
    this.log('info', 'egress_session_adopt', { egressSession: sessionId, world: world.key, slot: record.slot, publicIp: state.publicIp });
    return {
      sessionId,
      world: world.key,
      get localAddress() { return state.record.slot; },
      get publicIp() { return state.publicIp; },
      accountRule: world.newAccountsPerRealIp !== null || world.accountsPerAddress !== null,
      release: () => this.release(state),
    };
  }

  private release(state: LeaseState, reason?: 'superseded'): void {
    if (state.released) return;
    this.dropLease(state);
    const slot = state.record.slot;
    this.log('info', 'egress_session_end', { egressSession: state.record.sessionId, world: state.record.world, slot, durationMs: this.now() - state.record.startedAt, ...(reason ? { reason } : {}) });
    try {
      if (this.liveSessions().some((s) => s.slot === slot)) return;
    } catch { /* the reconciler covers it */ }
    this.scheduleRelease(slot, this.graceMs);
  }

  private dropLease(state: LeaseState): void {
    state.released = true;
    this.leases.delete(state.record.sessionId);
    unlinkQuiet(state.file);
    this.touchActive(state.record.slot);
  }

  private scheduleRelease(slot: string, ms: number): void {
    if (!this.timers || this.stopped) return;
    this.cancelReleaseTimer(slot);
    const t = setTimeout(() => { this.releaseTimers.delete(slot); void this.releaseIfIdle(slot); }, ms + 250);
    t.unref?.();
    this.releaseTimers.set(slot, t);
  }

  private cancelReleaseTimer(slot: string): void {
    const t = this.releaseTimers.get(slot);
    if (t) { clearTimeout(t); this.releaseTimers.delete(slot); }
  }

  /**
   * Give back the slot's address if no process has a session on it and it
   * has been idle for `graceMs` (stop() passes 0). Under the slot's lock, so
   * it never races an attach (in this or the other process), and re-checked
   * there: a session that arrived meanwhile keeps it. Never throws.
   */
  releaseIfIdle(slot: string, graceMs = this.graceMs, why?: string): Promise<'released' | 'busy' | 'none' | 'error'> {
    return this.track((async () => {
      try {
        return await this.withLock(this.slotLockName(slot), SLOT_LOCK, async () => {
          if (this.liveSessions().some((s) => s.slot === slot)) return 'busy' as const;
          // A live process's standby is kept past the grace (its own stop() drops the file first). Never an
          // address retired for losing replies: one promoted to standby since its session left goes all the same.
          const standby = this.standbyOn(slot);
          if (standby && why === 'no_reply') {
            unlinkQuiet(this.standbyFile());
            this.log('info', 'egress_standby', { action: 'dropped', slot, publicIp: standby.publicIp, why: 'no_reply' });
          } else if (standby) {
            return 'busy' as const;
          }
          const idle = this.now() - (mtimeOf(this.activeFile(slot)) ?? 0);
          if (idle < graceMs) { this.scheduleRelease(slot, graceMs - idle); return 'busy' as const; }
          const held = this.readAddr(slot);
          if (!held) return 'none' as const;
          await this.detachHeld(slot, held, why ?? (graceMs === 0 ? 'shutdown' : 'idle'), null);
          return 'released' as const;
        });
      } catch (err) {
        this.log('warn', 'egress_release', { slot, ok: false, reason: `aws:${awsErrorCode(err)}` });
        return 'error' as const;
      }
    })());
  }

  /**
   * Give back a recorded address. The record first stops claiming an
   * association, so an exit between disassociate and release leaves an
   * unassociated allocation, which the next attach or the reconciler gives
   * back. `listed`: the address as the provider listed it (its association
   * is current; the record's may not be).
   */
  private async detachHeld(slot: string, held: HeldAddress, why: string, listed: TaggedAddress | null): Promise<void> {
    const started = this.now();
    const associationId = listed ? listed.associationId : held.associationId;
    this.writeAddr(slot, { ...held, associationId: null, releasing: true });
    await this.opts.provider.detach({ ...held, associationId });
    unlinkQuiet(this.addrFile(slot));
    this.misses.delete(held.allocationId);
    this.log('info', 'egress_release', { slot, publicIp: held.publicIp, allocationId: held.allocationId, why, ok: true, ms: this.now() - started });
  }

  /** Give back a tagged address no record names. */
  private async detachListed(slot: string, t: TaggedAddress, why: string): Promise<void> {
    const started = this.now();
    await this.opts.provider.detach({ allocationId: t.allocationId, associationId: t.associationId, publicIp: t.publicIp, at: 0 });
    this.log('info', 'egress_release', { slot, publicIp: t.publicIp, allocationId: t.allocationId, why, ok: true, ms: this.now() - started });
  }

  /**
   * The slot's public address: the one already held (by either process: it
   * has carried traffic, so no probe), else a new one, used only once it
   * passes traffic (awaitReady: checkip, then `path` when given, best-effort). A new
   * address that never does is given back and one more tried (`attempts`: how
   * many in all, default 2); when the last fails too, this throws 'NotReady'
   * as a failed attach does. `state`: the session it is for. When that
   * session was just put on the standby, the held address is checked once
   * more first (standbyStillGood); one that fails is given back and a new one
   * attached as for any other slot. `info.source` says which it was.
   */
  private async ensureAddress(
    slot: EgressSlot, accept?: (publicIp: string) => boolean, path: PathProbe | null = null,
    opts: { state?: LeaseState; attempts?: number; info?: { source?: AddressSource; path?: string | null } } = {},
  ): Promise<HeldAddress | null> {
    const { state, info } = opts;
    if (this.opts.provider.name === 'static') { if (info) info.source = 'static'; return null; }
    return this.withLock(this.slotLockName(slot.address), SLOT_LOCK, async () => {
      const have = this.readAddr(slot.address);
      const standby = state?.standby && state.standby.slot === slot.address ? state.standby : null;
      if (state) state.standby = null;
      const dead: string[] = [];
      if (have?.associationId && !have.releasing) {
        if (!standby || standby.allocationId !== have.allocationId) {
          // Held and carrying traffic already (or made ready by the standby warm this waited for): no wait.
          if (info) info.source = state?.standbyWarming ? 'standby_warming' : 'reuse';
          return have;
        }
        if (await this.standbyStillGood(slot, have, standby, path)) {
          if (info) info.source = 'standby';
          return have;
        }
        dead.push(have.publicIp);
        await this.detachHeld(slot.address, have, 'standby_dead', null);
      } else if (have) {
        // An exit mid-attach or mid-release left this one: give it back, by its listed association.
        const listed = (await this.opts.provider.listTagged()).find((t) => t.allocationId === have.allocationId) ?? null;
        if (listed) await this.detachHeld(slot.address, have, 'unfinished', listed);
        else unlinkQuiet(this.addrFile(slot.address));
      }
      if (info) info.source = 'cold';
      const tries = opts.attempts ?? 2;
      for (let attempt = 1; ; attempt++) {
        // AWS hands a just-released address back first: never the dead one again.
        const held = await this.attachFresh(slot, (ip) => !dead.includes(ip) && (accept?.(ip) ?? true));
        if (!held) return null;
        const ready = await this.opts.provider.awaitReady?.(slot, held, path);
        if (!ready) return held;
        const fields = {
          probe: ready.probe, ms: ready.ms, attempts: ready.attempts,
          ...(path ? { target: `${path.target.host}:${path.target.port}` } : {}),
          ...(ready.checkipMs !== undefined ? { checkipMs: ready.checkipMs, checkipAttempts: ready.checkipAttempts } : {}),
          ...(ready.sockets !== undefined ? { sockets: ready.sockets, replySocket: ready.replySocket } : {}),
        };
        if (ready.ready) {
          if (ready.pathUnconfirmed && path) {
            const u = ready.pathUnconfirmed;
            this.log('warn', 'egress_path_unconfirmed', { slot: slot.address, publicIp: held.publicIp, target: `${path.target.host}:${path.target.port}`, probe: path.name, ms: u.ms, attempts: u.attempts, sockets: u.sockets, last: u.last });
          }
          this.log('info', 'egress_ready', { slot: slot.address, publicIp: held.publicIp, ...fields });
          if (info) info.path = path && ready.probe === path.name ? `${path.target.host}:${path.target.port}` : null;
          return held;
        }
        this.log('warn', 'egress_not_ready', { slot: slot.address, publicIp: held.publicIp, allocationId: held.allocationId, ...fields, last: ready.last, attempt });
        dead.push(held.publicIp);
        await this.detachHeld(slot.address, held, 'not_ready', null);
        if (attempt >= tries) throw Object.assign(new Error(`${slot.address}: no new address passed traffic`), { name: 'NotReady' });
      }
    });
  }

  /** Under the slot's lock: allocate and associate a new address, and record it (a failure leaves nothing recorded). */
  private async attachFresh(slot: EgressSlot, accept: (publicIp: string) => boolean): Promise<HeldAddress | null> {
    const started = this.now();
    let held: HeldAddress | null;
    try {
      held = await this.opts.provider.attach(slot, (h) => this.writeAddr(slot.address, h), accept);
    } catch (err) {
      // Nothing half-made stays recorded (the provider already gave back what it allocated).
      unlinkQuiet(this.addrFile(slot.address));
      // A call that failed on our side may have succeeded at AWS (an associate whose answer
      // timed out): with AllowReassociation false that address would wedge the slot. Give back,
      // under the slot lock we hold, every address tagged for this slot that no record names.
      try {
        for (const t of (await this.opts.provider.listTagged()).filter((x) => x.slot === slot.address)) {
          await this.detachListed(slot.address, t, 'failed_attach');
        }
      } catch (cleanupErr) {
        this.log('warn', 'egress_release', { slot: slot.address, ok: false, why: 'failed_attach', reason: `aws:${awsErrorCode(cleanupErr)}` });
      }
      throw err;
    }
    if (!held) return null;
    this.writeAddr(slot.address, held);
    this.log('info', 'egress_associate', { slot: slot.address, eni: slot.eni, publicIp: held.publicIp, allocationId: held.allocationId, ms: this.now() - started });
    return held;
  }

  // ── Warm standby ──

  private standbyFile(): string { return path.join(this.dir, 'standby.json'); }

  private readStandby(): StandbyRecord | null {
    try {
      const r = JSON.parse(fs.readFileSync(this.standbyFile(), 'utf8')) as StandbyRecord;
      return typeof r?.slot === 'string' && typeof r.owner === 'string' ? r : null;
    } catch { return null; }
  }

  private writeStandby(r: StandbyRecord): void {
    writeAtomic(this.standbyFile(), JSON.stringify(r), this.now());
  }

  /** standby.json was touched by a live owner (SESSION_STALE_MS, as a session file). */
  private standbyFresh(): boolean {
    const m = mtimeOf(this.standbyFile());
    return m !== null && this.now() - m <= SESSION_STALE_MS;
  }

  /**
   * The ready standby a live process keeps on `slot`, or null: the record
   * names this slot and the very address the slot's record holds, associated
   * and not on its way out. Anything else (a stale file, an address released
   * or replaced since) protects nothing.
   */
  private standbyOn(slot: string): StandbyRecord | null {
    const r = this.readStandby();
    if (!r || r.slot !== slot || !r.allocationId || !this.standbyFresh()) return null;
    const addr = this.readAddr(slot);
    return addr && addr.allocationId === r.allocationId && addr.associationId && !addr.releasing ? r : null;
  }

  /**
   * Under alloc.lock, as a session is put on `slot`: if the standby is there
   * it stops being one (the file goes; the address is the session's now and
   * ends like any other), the session remembers it for its one more check
   * (ensureAddress), and a replacement is started in the background. A slot
   * still being warmed keeps its claim: the session waits for that attach
   * under the slot's lock, and the warm sees the session and lets go.
   */
  private takeStandby(slot: string, state: LeaseState): void {
    const r = this.readStandby();
    if (!r || r.slot !== slot) return;
    if (!r.allocationId) { state.standbyWarming = this.standbyFresh(); return; }
    const live = this.standbyOn(slot);
    unlinkQuiet(this.standbyFile());
    if (live) state.standby = live;
    else this.log('info', 'egress_standby', { action: 'dropped', slot, publicIp: r.publicIp, why: 'stale' });
    // Off this lock: the pass takes alloc.lock itself.
    if (this.standbyCount > 0) setImmediate(() => { void this.ensureStandby('replace'); });
  }

  /**
   * Under the slot's lock, as a session takes the standby: it may have sat
   * for hours, so checkip must still name it, and the session's own world
   * server answer through it unless the standby was confirmed against that
   * server already (STANDBY_RECHECK_MS in all; a path probe with no reply is
   * best-effort, as for a new address). False: it no longer passes traffic.
   */
  private async standbyStillGood(slot: EgressSlot, have: HeldAddress, standby: StandbyRecord, path: PathProbe | null): Promise<boolean> {
    const needPath = path && standby.path !== `${path.target.host}:${path.target.port}` ? path : null;
    let r: ReadyResult | null | undefined;
    try {
      r = await this.opts.provider.awaitReady?.(slot, have, needPath, STANDBY_RECHECK_MS);
    } catch (err) {
      r = { ready: false, ms: 0, attempts: 0, last: awsErrorCode(err), probe: 'checkip' };
    }
    const fields = {
      slot: slot.address, publicIp: have.publicIp, heldMs: this.now() - standby.at,
      ...(r ? { recheckMs: r.ms, probe: r.probe, attempts: r.attempts, ...(r.pathUnconfirmed ? { pathUnconfirmed: true } : {}) } : {}),
    };
    if (r && !r.ready) {
      this.log('warn', 'egress_standby', { action: 'dead', ...fields, last: r.last, note: 'given back; the session gets a new address' });
      return false;
    }
    this.log('info', 'egress_standby', { action: 'handed_out', ...fields });
    return true;
  }

  /**
   * Make sure the one standby exists (BRIDGE_EGRESS_STANDBY 1): keep the
   * live one, take over one whose owner died (or, at start, the older
   * bridge's: the newest process serves new sessions), else promote an idle
   * address a session just left (it has carried traffic; nothing to
   * allocate), else attach a new one on a free slot and wait until it is
   * ready, exactly as for a session. Runs in the background (start, after a
   * hand-out, every reconcile pass), one pass at a time; a failure is logged
   * and retried at the next pass, and sessions meanwhile attach their own
   * address as before. Never throws.
   */
  ensureStandby(reason: 'start' | 'replace' | 'periodic' | 'manual' = 'manual'): Promise<StandbyOutcome> {
    if (this.standbyCount < 1 || this.opts.provider.name === 'static' || this.stopped || this.failed) return Promise.resolve('off');
    if (this.warming) {
      // A hand-out during a pass that had already seen the old standby: go round once more after it.
      if (reason === 'replace') this.rewarm = true;
      return this.warming;
    }
    const pass: Promise<StandbyOutcome> = this.track(this.standbyPass(reason).catch((err): StandbyOutcome => {
      this.log('warn', 'egress_standby', { action: 'failed', reason: `state:${awsErrorCode(err)}`, trigger: reason });
      return 'failed';
    })).then((outcome) => {
      this.warming = null;
      if ((this.rewarm || outcome === 'taken') && !this.stopped) { this.rewarm = false; return this.ensureStandby('replace'); }
      return outcome;
    });
    this.warming = pass;
    return pass;
  }

  private async standbyPass(trigger: string): Promise<StandbyOutcome> {
    const started = this.now();
    type Plan = 'have' | 'none' | { warm: EgressSlot };
    const plan = await this.withLock('alloc.lock', ALLOC_LOCK, async (): Promise<Plan> => {
      if (this.stopped) return 'have';
      const live = this.liveSessions();
      const sessionless = (slot: string) => !live.some((s) => s.slot === slot);
      const working = (slot: string) => { const h = this.readAddr(slot); return h?.associationId && !h.releasing ? h : null; };
      const r = this.readStandby();
      if (r) {
        const fresh = this.standbyFresh();
        // Another process is making one ready.
        if (!r.allocationId && fresh && r.owner !== this.token) return 'have';
        const valid = !!r.allocationId && working(r.slot)?.allocationId === r.allocationId && sessionless(r.slot) && this.slots.some((s) => s.address === r.slot);
        if (valid) {
          if (fresh && (r.owner === this.token || trigger !== 'start')) return 'have';
          // Its owner died, or this is the newest bridge (the one new sessions reach): keep it fresh from here.
          this.writeStandby({ ...r, owner: this.token });
          this.touchActive(r.slot);
          this.cancelReleaseTimer(r.slot);
          this.log('info', 'egress_standby', { action: 'adopted', slot: r.slot, publicIp: r.publicIp, from: fresh ? 'live_owner' : 'dead_owner', trigger });
          return 'have';
        }
        // A dead warmer's claim, or a record whose address is gone or in use.
        unlinkQuiet(this.standbyFile());
        if (r.allocationId) this.log('info', 'egress_standby', { action: 'dropped', slot: r.slot, publicIp: r.publicIp, why: 'invalid', trigger });
      }
      // An address a session left moments ago (in its idle grace) is ready already.
      const idle = this.slots.find((sl) => sessionless(sl.address) && working(sl.address) && !this.slotSpent(sl.address));
      if (idle) {
        const h = working(idle.address)!;
        this.writeStandby({ owner: this.token, slot: idle.address, allocationId: h.allocationId, publicIp: h.publicIp, at: this.now(), path: null });
        this.touchActive(idle.address);
        this.cancelReleaseTimer(idle.address);
        this.log('info', 'egress_standby', { action: 'warmed', via: 'promoted', slot: idle.address, publicIp: h.publicIp, ms: 0, trigger });
        return 'have';
      }
      const free = this.slots.find((sl) => sessionless(sl.address) && !this.readAddr(sl.address));
      if (!free) return 'none';
      // The claim: other processes wait for this warm; the slot counts as active from now.
      this.writeStandby({ owner: this.token, slot: free.address, allocationId: null, publicIp: null, at: this.now(), path: null });
      this.touchActive(free.address);
      return { warm: free };
    });
    if (plan === 'have') return 'have';
    if (plan === 'none') {
      this.log('debug', 'egress_standby', { action: 'skipped', why: 'no_free_slot', trigger });
      return 'none';
    }
    const slot = plan.warm;
    const mine = (r: StandbyRecord | null) => !!r && r.owner === this.token && r.slot === slot.address && !r.allocationId;
    const info: { source?: AddressSource; path?: string | null } = {};
    let held: HeldAddress | null;
    try {
      // One attempt: a session that lands on this slot meanwhile waits on its lock, and must not wait out two dead addresses.
      held = await this.ensureAddress(slot, undefined, this.lastPathProbe, { attempts: 1, info });
    } catch (err) {
      await this.withLock('alloc.lock', ALLOC_LOCK, async () => { if (mine(this.readStandby())) unlinkQuiet(this.standbyFile()); }).catch(() => {});
      this.log('warn', 'egress_standby', { action: 'failed', slot: slot.address, reason: `aws:${awsErrorCode(err)}`, ms: this.now() - started, trigger, note: 'sessions attach their own address meanwhile; retried at the next reconcile pass' });
      return 'failed';
    }
    return this.withLock('alloc.lock', ALLOC_LOCK, async (): Promise<StandbyOutcome> => {
      const r = this.readStandby();
      const busy = this.liveSessions().some((s) => s.slot === slot.address);
      if (!held || !mine(r) || busy || this.stopped) {
        // A session took the slot while it warmed (the address is that session's), or the bridge is
        // stopping, or the claim was lost: no standby record, and the address ends like any other.
        if (mine(r)) unlinkQuiet(this.standbyFile());
        this.touchActive(slot.address);
        if (!busy) this.scheduleRelease(slot.address, this.graceMs);
        this.log('info', 'egress_standby', { action: 'not_kept', slot: slot.address, publicIp: held?.publicIp ?? null, why: busy ? 'session_took_it' : this.stopped ? 'stopping' : 'claim_lost', trigger });
        return busy ? 'taken' : 'failed';
      }
      this.writeStandby({ owner: this.token, slot: slot.address, allocationId: held.allocationId, publicIp: held.publicIp, at: this.now(), path: info.path ?? null });
      this.touchActive(slot.address);
      this.log('info', 'egress_standby', { action: 'warmed', via: info.source === 'cold' ? 'attached' : 'held', slot: slot.address, publicIp: held.publicIp, ms: this.now() - started, trigger });
      return 'warmed';
    });
  }

  // ── Reconcile ──

  /**
   * Free leaked addresses (each costs money): every tagged address of this
   * instance whose slot has no live session and has been idle past the
   * grace, and any the slot's record doesn't name. Under reconcile.lock (one
   * reconciler across processes) and each slot's lock (never against an
   * attach); a failing slot is logged and skipped. Never throws.
   */
  reconcile(): Promise<{ released: number; adopted: number; forgotten: number; errors: number } | null> {
    if (this.opts.provider.name === 'static' || this.stopped) return Promise.resolve(null);
    return this.track(this.reconcileOnce());
  }

  private async reconcileOnce(): Promise<{ released: number; adopted: number; forgotten: number; errors: number } | null> {
    let unlock: (() => void) | null;
    try { unlock = await this.lock('reconcile.lock', RECONCILE_LOCK); } catch { unlock = null; }
    if (!unlock) return null;
    const out = { released: 0, adopted: 0, forgotten: 0, errors: 0 };
    try {
      // What each slot's record names before the listing: one that is gone by the slot's turn
      // was given back by its holder meanwhile (the grace timer, under the slot lock we wait for),
      // so the listing's entry for it is stale and must not be detached again.
      const recordedBefore = new Map<string, string>();
      for (const slot of this.recordedSlots()) {
        const held = this.readAddr(slot);
        if (held) recordedBefore.set(slot, held.allocationId);
      }
      const listedAt = this.now();
      let tagged: TaggedAddress[];
      try {
        tagged = await this.opts.provider.listTagged();
      } catch (err) {
        this.log('warn', 'egress_reconcile', { ok: false, reason: `aws:${awsErrorCode(err)}` });
        return null;
      }
      const slotsSeen = this.spentFirst(new Set<string>([...tagged.map((t) => t.slot).filter(Boolean), ...this.recordedSlots()]));
      for (const slot of slotsSeen) {
        try {
          await this.withLock(this.slotLockName(slot), SLOT_LOCK, () => this.reconcileSlot(slot, tagged, listedAt, recordedBefore.get(slot) ?? null, out));
        } catch (err) {
          out.errors++;
          this.log('warn', 'egress_reconcile', { slot, ok: false, reason: `aws:${awsErrorCode(err)}` });
        }
      }
      this.log('info', 'egress_reconcile', { tagged: tagged.length, ...out });
      return out;
    } finally {
      unlock();
    }
  }

  private async reconcileSlot(slot: string, tagged: TaggedAddress[], listedAt: number, recordedBefore: string | null, out: { released: number; adopted: number; forgotten: number }): Promise<void> {
    const live = this.liveSessions().some((s) => s.slot === slot);
    const idle = this.now() - (mtimeOf(this.activeFile(slot)) ?? 0) >= this.graceMs;
    let held = this.readAddr(slot);
    const listedHeld = held ? tagged.find((t) => t.allocationId === held!.allocationId) ?? null : null;
    if (held && listedHeld) this.misses.delete(held.allocationId);
    if (held && !listedHeld && !live && held.at <= listedAt) {
      // A record whose address is gone (released by hand). Listings are eventually consistent,
      // so only after two consecutive misses, and never under live sessions.
      const n = (this.misses.get(held.allocationId) ?? 0) + 1;
      this.misses.set(held.allocationId, n);
      if (n >= 2) {
        unlinkQuiet(this.addrFile(slot));
        this.misses.delete(held.allocationId);
        held = null;
        out.forgotten++;
      }
    }
    for (const t of tagged.filter((x) => x.slot === slot)) {
      if (held && t.allocationId === held.allocationId) continue;
      // Recorded before the listing and no longer: its holder released it after we listed.
      if (t.allocationId === recordedBefore) continue;
      if (!held && live && t.associationId) {
        // Live sessions use an address the record lost: keep it.
        held = { allocationId: t.allocationId, associationId: t.associationId, publicIp: t.publicIp, at: this.now() };
        this.writeAddr(slot, held);
        out.adopted++;
        continue;
      }
      // No record names it, so no session can be given it: release it now, grace or not
      // (a failed acquire touches the slot's activity, which would otherwise hold it forever).
      await this.detachListed(slot, t, 'orphan');
      out.released++;
    }
    if (held && listedHeld && !live && idle && !this.standbyOn(slot)) {
      await this.detachHeld(slot, held, 'idle', listedHeld);
      out.released++;
    }
  }

  private recordedSlots(): string[] {
    try {
      return fs.readdirSync(path.join(this.dir, 'slots')).filter((f) => f.endsWith('.addr.json')).map((f) => f.slice(0, -'.addr.json'.length));
    } catch { return []; }
  }

  // ── New accounts per real IP ──

  /** Whether this session's login for `account` was already let through (no state-dir work). */
  loginAllowed(lease: EgressLease, account: string): boolean {
    const state = this.leases.get(lease.sessionId);
    const world = this.worlds.get(lease.world);
    if (!state || !world || !lease.accountRule) return true;
    return state.allowed.has(this.hash(`account:${world.key}`, account.toLowerCase()));
  }

  /**
   * Whether `account` may log in on this session (before the login reaches
   * the server, which creates an unknown account). An account that has
   * reached a character list through this bridge always may, from any
   * address. An unknown one (a possible creation) needs both:
   *   - the real IP under newAccountsPerRealIp (its created accounts plus
   *     its logins not yet resolved, by-ip markers);
   *   - an address the world will still let create one (accountsPerAddress,
   *     by-addr markers: the world counts creations per source address for
   *     life, and AWS hands released addresses back). When the session's
   *     address is spent, the session moves first to a slot holding an
   *     address with room (session and creation), else to a free slot with
   *     a newly allocated address ('moved'), else 'new_account_unavailable'.
   * The login leaves a pending marker for the IP and the address at once.
   * Throws only on a state-dir failure (the caller closes the session).
   */
  /**
   * Whether `account` has reached a character list through this bridge
   * before (it exists on the world), for a refused login's log line: a
   * refusal of a known account is its password. null without the rule.
   */
  accountKnown(lease: EgressLease, account: string): boolean | null {
    const world = this.worlds.get(lease.world);
    if (!world || !lease.accountRule) return null;
    return fs.existsSync(this.knownFile(world.key, this.hash(`account:${world.key}`, account.toLowerCase())));
  }

  async checkLogin(lease: EgressLease, account: string): Promise<LoginVerdict> {
    const state = this.leases.get(lease.sessionId);
    const world = this.worlds.get(lease.world);
    if (!state || !world || !lease.accountRule) return 'ok';
    const ah = this.hash(`account:${world.key}`, account.toLowerCase());
    if (state.allowed.has(ah)) return 'ok';
    if (fs.existsSync(this.knownFile(world.key, ah))) { state.allowed.add(ah); return 'ok'; }
    const ipHash = state.record.realIpHash;
    type Plan = LoginVerdict | { allocate: EgressSlot };
    const plan = await this.withLock('alloc.lock', ALLOC_LOCK, async (): Promise<Plan> => {
      // The session ended while this waited: never write for it.
      if (state.released) return 'new_account_cap';
      const ipMarker = this.markerFile(world.key, ipHash, ah);
      if (fs.existsSync(ipMarker)) { state.lastNewLogin = null; return 'ok'; } // this IP's login for it already counts (an earlier login's marker: never dropped here)
      if (world.newAccountsPerRealIp !== null && this.countMarkers(this.ipDir(world.key, ipHash)) >= world.newAccountsPerRealIp) return 'new_account_cap';
      let verdict: LoginVerdict = 'ok';
      if (world.accountsPerAddress !== null && this.addrCount(world, this.addrKey(state)) >= world.accountsPerAddress) {
        const alt = this.slotWithCreationRoom(world, state);
        if (alt) {
          this.moveSession(state, alt.address, this.readAddr(alt.address)?.publicIp ?? null);
          // The standby: as a newly allocated address below, so ensureAddress checks it once more (and replaces a dead one).
          if (state.standby) { this.writeMarker(ipMarker); return { allocate: alt }; }
          verdict = 'moved';
        } else {
          const free = this.opts.provider.name === 'static' ? null : this.freeSlot(state);
          if (!free) return 'new_account_unavailable';
          // Reserve the free slot (others see the session there) and this IP's allowance, then allocate outside the lock.
          this.moveSession(state, free.address, null);
          this.writeMarker(ipMarker);
          return { allocate: free };
        }
      }
      this.writeMarker(ipMarker);
      this.addLoginAddr(state, world, ah);
      state.lastNewLogin = ah;
      return verdict;
    });
    let verdict: LoginVerdict;
    if (typeof plan === 'object') {
      try {
        const held = await this.track(this.ensureAddress(plan.allocate, (ip) => this.addrCount(world, ip) < world.accountsPerAddress!, state.pathProbe, { state }));
        if (state.released) return 'new_account_cap';
        state.publicIp = held?.publicIp ?? null;
        await this.withLock('alloc.lock', ALLOC_LOCK, async () => { this.addLoginAddr(state, world, ah); state.lastNewLogin = ah; });
        verdict = 'moved';
      } catch (err) {
        // The login is never forwarded, so nothing was created: give back the IP's reservation.
        unlinkQuiet(this.markerFile(world.key, ipHash, ah));
        this.log('info', 'egress_refused', { world: world.key, realIpHash: ipHash, refusal: 'new_account_unavailable', reason: `aws:${awsErrorCode(err)}` });
        return 'new_account_unavailable';
      }
    } else {
      verdict = plan;
    }
    if (verdict === 'ok' || verdict === 'moved') state.allowed.add(ah);
    if (verdict === 'moved') {
      this.log('info', 'egress_moved', { egressSession: state.record.sessionId, world: world.key, slot: state.record.slot, publicIp: state.publicIp, reason: 'address_spent' });
    } else if (verdict !== 'ok' && !state.released) {
      this.log('info', 'egress_refused', { world: world.key, realIpHash: ipHash, refusal: verdict });
    }
    return verdict;
  }

  /**
   * The server explicitly refused this session's latest login in a way that
   * proves it created no account (readLoginRefusal): drop the pending
   * markers that login wrote, for the real IP and the address. Markers an
   * earlier login wrote, or already resolved as created, stay. Throws only
   * on a state-dir failure (the caller closes the session).
   */
  loginRefused(lease: EgressLease): boolean {
    const state = this.leases.get(lease.sessionId);
    const world = this.worlds.get(lease.world);
    if (!state || !world || !state.lastNewLogin) return false;
    const ah = state.lastNewLogin;
    state.lastNewLogin = null;
    state.allowed.delete(ah);
    const addr = state.loginAddr.get(ah);
    state.loginAddr.delete(ah);
    let dropped = false;
    for (const marker of [this.markerFile(world.key, state.record.realIpHash, ah), ...(addr ? [path.join(this.addrDir(world.key, addr), ah)] : [])]) {
      if (readText(marker) === 'pending') { unlinkQuiet(marker); dropped = true; }
    }
    if (dropped) this.log('info', 'egress_login_refused', { world: world.key, realIpHash: state.record.realIpHash, address: addr ?? null });
    return dropped;
  }

  /**
   * The server's character list named `account`, listing `characters`. It is
   * known from now on. The pending markers this login left (for the real IP
   * and for the address) stay, as created, only when the evidence says the
   * login made it: the account was still unknown (no other session recorded
   * it first) and lists no characters (a just-created account has none);
   * otherwise they are dropped. Throws only on a state-dir failure (the
   * caller closes the session).
   */
  accountConfirmed(lease: EgressLease, account: string, characters: number): void {
    const state = this.leases.get(lease.sessionId);
    const world = this.worlds.get(lease.world);
    if (!state || !world || !lease.accountRule) return;
    const ah = this.hash(`account:${world.key}`, account.toLowerCase());
    const known = this.knownFile(world.key, ah);
    fs.mkdirSync(path.dirname(known), { recursive: true });
    let firstSeen = false;
    try { fs.writeFileSync(known, '', { flag: 'wx' }); firstSeen = true; } catch (err) { if (errno(err) !== 'EEXIST') throw err; }
    const created = firstSeen && characters === 0;
    const addr = state.loginAddr.get(ah);
    const markers = [this.markerFile(world.key, state.record.realIpHash, ah), ...(addr ? [path.join(this.addrDir(world.key, addr), ah)] : [])];
    let counted = false;
    for (const marker of markers) {
      if (!fs.existsSync(marker)) continue;
      if (created) { writeAtomic(marker, 'created', this.now()); counted = true; } else unlinkQuiet(marker);
    }
    if (firstSeen) {
      this.log('info', 'egress_account_known', {
        world: world.key, realIpHash: state.record.realIpHash, created: counted,
        ...(counted ? { createdByIp: this.countMarkers(this.ipDir(world.key, state.record.realIpHash)), address: addr ?? null, createdByAddress: addr ? this.addrCount(world, addr) : null } : {}),
      });
    }
    state.allowed.add(ah);
    if (state.lastNewLogin === ah) state.lastNewLogin = null;
  }

  private ipDir(world: string, ipHash: string): string { return path.join(this.dir, 'accounts', safeName(world), 'by-ip', ipHash); }
  /** Public addresses are this bridge's own, not players': kept in clear. */
  private addrDir(world: string, addr: string): string { return path.join(this.dir, 'accounts', safeName(world), 'by-addr', safeName(addr)); }

  private markerFile(world: string, ipHash: string, ah: string): string { return path.join(this.ipDir(world, ipHash), ah); }

  private writeMarker(file: string): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeAtomic(file, 'pending', this.now());
  }

  /** The address the world sees for this session: the public IP, or (static) the slot itself. */
  private addrKey(state: LeaseState): string { return state.publicIp ?? state.record.slot; }

  /** Count the login's possible creation against the session's address (when the world limits it). */
  private addLoginAddr(state: LeaseState, world: EgressWorld, ah: string): void {
    if (world.accountsPerAddress === null) return;
    const addr = this.addrKey(state);
    this.writeMarker(path.join(this.addrDir(world.key, addr), ah));
    state.loginAddr.set(ah, addr);
  }

  /** Accounts created (or possibly created, pending) on `world` through public address `addr`. */
  addrCount(world: EgressWorld, addr: string): number { return this.countMarkers(this.addrDir(world.key, addr)); }

  /** The slot's address has made the world's accountsPerAddress creations (for `world`, or any world when omitted). */
  private slotSpent(slot: string, world?: EgressWorld): boolean {
    const addr = this.readAddr(slot)?.publicIp ?? (this.opts.provider.name === 'static' ? slot : null);
    if (!addr) return false;
    const worlds = world ? [world] : [...this.worlds.values()];
    return worlds.some((w) => w.accountsPerAddress !== null && this.addrCount(w, addr) >= w.accountsPerAddress);
  }

  /** Slots in the order idle addresses should go back: spent ones first (the least useful). */
  private spentFirst(slots: Iterable<string>): string[] {
    const all = [...slots];
    return [...all.filter((s) => this.slotSpent(s)), ...all.filter((s) => !this.slotSpent(s))];
  }

  /** Under alloc.lock: another slot holding a working address with session room and creation room on the world. */
  private slotWithCreationRoom(world: EgressWorld, state: LeaseState): EgressSlot | null {
    const onWorld = this.liveSessions().filter((s) => s.world === world.key && s.sessionId !== state.record.sessionId);
    return this.slots
      .filter((sl) => sl.address !== state.record.slot)
      .map((sl) => {
        const h = this.readAddr(sl.address);
        const addr = h ? (h.associationId && !h.releasing ? h.publicIp : null) : (this.opts.provider.name === 'static' ? sl.address : null);
        return { sl, addr, count: onWorld.filter((s) => s.slot === sl.address).length };
      })
      .filter((c) => c.addr !== null && c.count < world.sessionsPerAddress && this.addrCount(world, c.addr) < world.accountsPerAddress!)
      .sort((a, b) => a.count - b.count)[0]?.sl ?? null;
  }

  /** Under alloc.lock: a slot with no address and no session (a new address can be allocated there). */
  private freeSlot(state: LeaseState): EgressSlot | null {
    const live = this.liveSessions().filter((s) => s.sessionId !== state.record.sessionId);
    return this.slots.find((sl) => sl.address !== state.record.slot && !this.readAddr(sl.address) && !live.some((s) => s.slot === sl.address)) ?? null;
  }

  /** Under alloc.lock: put the session on `slot` (its lock file says so for every process); the old slot gets its normal grace. */
  private moveSession(state: LeaseState, slot: string, publicIp: string | null): void {
    const from = state.record.slot;
    state.record.slot = slot;
    state.publicIp = publicIp;
    writeAtomic(state.file, JSON.stringify(state.record), this.now());
    this.touchActive(from);
    this.touchActive(slot);
    this.cancelReleaseTimer(slot);
    state.standby = null;
    this.takeStandby(slot, state);
    if (!this.liveSessions().some((s) => s.slot === from)) this.scheduleRelease(from, this.graceMs);
  }

  /**
   * Markers in `dir` (a real IP's or an address's): created accounts, and
   * logins for unknown accounts not yet resolved by a character list (the
   * server may have created them; a session that closed first leaves its
   * marker counted). An unresolved marker expires after PENDING_MARKER_TTL_MS.
   */
  private countMarkers(dir: string): number {
    let names: string[];
    try { names = fs.readdirSync(dir); } catch { return 0; }
    let n = 0;
    for (const name of names) {
      if (name.endsWith('.tmp')) continue;
      const file = path.join(dir, name);
      if (readText(file) === 'pending' && this.now() - (mtimeOf(file) ?? 0) > PENDING_MARKER_TTL_MS) { unlinkQuiet(file); continue; }
      n++;
    }
    return n;
  }


  private knownFile(world: string, ah: string): string { return path.join(this.dir, 'accounts', safeName(world), 'known', ah); }



  // ── Session files ──

  /** Touch this process's session files (they are live). */
  refresh(): void {
    const at = this.now();
    for (const l of this.leases.values()) setMtime(l.file, at);
    // The standby this process owns stays live, and its slot counts as active (a bridge build from
    // before the standby knows only the idle grace, and would give it back during a deploy's drain).
    const standby = this.readStandby();
    if (standby?.owner === this.token) {
      setMtime(this.standbyFile(), at);
      if (standby.allocationId) this.touchActive(standby.slot);
    }
  }

  /** Every live session record across processes; stale ones (a dead process's) are removed. */
  liveSessions(): SessionRecord[] {
    const dir = path.join(this.dir, 'sessions');
    const out: SessionRecord[] = [];
    let names: string[];
    try { names = fs.readdirSync(dir); } catch { return out; }
    const now = this.now();
    for (const name of names) {
      const file = path.join(dir, name);
      // A superseded session's tombstone its owner never collected (that process died).
      if (name.endsWith('.superseded')) {
        const t = mtimeOf(file);
        if (t !== null && now - t > SUPERSEDED_TOMBSTONE_TTL_MS) unlinkQuiet(file);
        continue;
      }
      if (!name.endsWith('.json')) continue;
      const m = mtimeOf(file);
      if (m === null) continue;
      if (now - m > SESSION_STALE_MS) {
        this.takeOverIfStale(file, SESSION_STALE_MS);
        continue;
      }
      try { out.push(JSON.parse(fs.readFileSync(file, 'utf8')) as SessionRecord); } catch { /* being written */ }
    }
    return out;
  }

  // ── Slot files ──

  private slotLockName(slot: string): string { return path.join('slots', `${safeName(slot)}.lock`); }
  private addrFile(slot: string): string { return path.join(this.dir, 'slots', `${safeName(slot)}.addr.json`); }
  private activeFile(slot: string): string { return path.join(this.dir, 'slots', `${safeName(slot)}.active`); }

  private touchActive(slot: string): void {
    const f = this.activeFile(slot);
    try { fs.writeFileSync(f, ''); } catch { return; }
    setMtime(f, this.now());
  }

  private readAddr(slot: string): HeldAddress | null {
    try { return JSON.parse(fs.readFileSync(this.addrFile(slot), 'utf8')) as HeldAddress; } catch { return null; }
  }

  private writeAddr(slot: string, h: HeldAddress): void {
    const at = this.now();
    writeAtomic(this.addrFile(slot), JSON.stringify({ ...h, at }), at);
  }

  // ── Locks ──

  private async loadSalt(): Promise<string> {
    const file = path.join(this.dir, 'salt');
    // Written aside and linked into place, so a reader never sees it half-written.
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, randomBytes(32).toString('hex'), { mode: 0o600 });
    try { fs.linkSync(tmp, file); } catch (err) { if (errno(err) !== 'EEXIST') throw err; } finally { unlinkQuiet(tmp); }
    const s = fs.readFileSync(file, 'utf8').trim();
    if (!s) throw new Error('egress: empty salt file');
    return s;
  }

  /**
   * Take a mutex: exclusive-create `name` holding a fresh token, taking over
   * a stale one; touched every keepaliveMs while held. Resolves with the
   * unlock, or null when `waitMs` is 0 and it is held; throws when a wait
   * runs out.
   */
  private async lock(name: string, timing: LockTiming): Promise<(() => void) | null> {
    const file = path.join(this.dir, name);
    const token = `${process.pid}-${randomBytes(8).toString('hex')}`;
    const deadline = Date.now() + timing.waitMs;
    for (;;) {
      try {
        fs.writeFileSync(file, token, { flag: 'wx' });
        setMtime(file, this.now());
        break;
      } catch (err) {
        if (errno(err) !== 'EEXIST') throw err;
      }
      if (this.takeOverIfStale(file, timing.staleMs)) continue;
      if (timing.waitMs === 0) return null;
      if (Date.now() > deadline) throw new Error(`egress: ${name} is held`);
      await sleep(5 + Math.floor(Math.random() * 15));
    }
    const keep = setInterval(() => { if (readText(file) === token) setMtime(file, this.now()); }, timing.keepaliveMs);
    keep.unref?.();
    return () => {
      clearInterval(keep);
      // Only our own: a holder that lost its lock to a takeover must not delete the new owner's.
      if (readText(file) === token) unlinkQuiet(file);
    };
  }

  private async withLock<T>(name: string, timing: LockTiming, fn: () => Promise<T>): Promise<T> {
    const unlock = await this.lock(name, timing);
    if (!unlock) throw new Error(`egress: ${name} is held`);
    try { return await fn(); } finally { unlock(); }
  }

  /**
   * Remove `file` if it is older than `staleMs` (its holder died). It is
   * renamed aside first (one process wins the rename) and deleted only if
   * what was renamed is the same stale file that was looked at (same
   * contents, still stale); a fresh lock grabbed in between is put back.
   * True when the caller may try again.
   */
  private takeOverIfStale(file: string, staleMs: number): boolean {
    const m = mtimeOf(file);
    if (m === null) return true;
    if (this.now() - m <= staleMs) return false;
    const seen = readText(file);
    if (seen === null) return true;
    const aside = `${file}.stale.${process.pid}.${randomBytes(4).toString('hex')}`;
    try { fs.renameSync(file, aside); } catch { return false; }
    const got = readText(aside);
    const m2 = mtimeOf(aside);
    if (got === seen && m2 !== null && this.now() - m2 > staleMs) { unlinkQuiet(aside); return true; }
    try { fs.linkSync(aside, file); } catch { /* a newer one is in place */ }
    unlinkQuiet(aside);
    return false;
  }
}

/**
 * The bridge's egress manager for its config, started (slots discovered,
 * first reconcile done), or null when BRIDGE_EGRESS_SERVERS is unset: then
 * nothing here runs and the AWS SDK is never loaded. A start failure (no
 * IMDS, no slots, a configured slot missing) never takes the bridge down:
 * it is logged at error level and the manager refuses its worlds as full,
 * while every other world keeps working, and retries in the background
 * (startWithRetry).
 */
export async function startEgress(
  config: EgressConfig | null, log: Logger, provider?: EgressProvider,
  opts: Pick<EgressManagerOptions, 'startRetryMs' | 'startReconcileMs' | 'timers'> = {},
): Promise<EgressManager | null> {
  if (!config) return null;
  const manager = new EgressManager({ config, provider: provider ?? makeEgressProvider(config), log, ...opts });
  await manager.startWithRetry();
  return manager;
}
