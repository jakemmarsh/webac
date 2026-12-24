/**
 * bridgeUtil — pure helpers for the WS↔UDP bridge, extracted from bridge.ts
 * so they are importable/unit-testable (bridge.ts starts a server on import).
 */

import { createHash, timingSafeEqual } from 'crypto';
import { homedir, tmpdir } from 'os';
import { join } from 'path';
import { DEFAULT_SERVERS_URL, DEFAULT_SERVERS_REFRESH_MS } from './serverList.js';
import { parseNoAutomationServers } from './serverCompat.js';

// AC packet header flags
export const FLAG_CONNECT_REQUEST = 0x00040000;
export const FLAG_CONNECT_RESPONSE = 0x00080000;
export const FLAG_DISCONNECT = 0x00008000;
export const CHECKSUM_SENTINEL = 0xBADD70DD;

/** ASSESS: UDP→WS backpressure limit — if the WS socket has more than this
 *  buffered, drop the datagram (datagram-drop matches UDP semantics; letting
 *  the buffer grow unbounded stalls every session behind a slow reader). */
export const WS_BACKPRESSURE_LIMIT = 1024 * 1024; // 1 MB

/** NET.receive-validation-and-bridge-hardening — largest WebSocket message
 *  accepted from a browser. An AC client datagram is at most
 *  ClientPacket.MaxPacketSize = 1024 bytes (ACE ConnectionListener), so 64 KB
 *  is generous while stopping a peer from making ws buffer megabytes. */
export const DEFAULT_WS_MAX_PAYLOAD = 64 * 1024;
/** Concurrent WebSocket clients (each owns a UDP socket + a game session).
 *  RELEASE Phase 2 raised it from 32 for public hosting: one session is one
 *  file descriptor + a few KB, and the AWS host's nginx allows 4096
 *  connections per worker. */
export const DEFAULT_MAX_CONNECTIONS = 500;

/** RELEASE Phase 2 abuse-limit defaults — generous for real play. A real
 *  client sends tens of datagrams per second, each at most 484 B (GDLE's
 *  inbound cap; ACE allows 1024). */
export const DEFAULT_LIMITS: BridgeLimits = {
  maxSessionsPerIp: 8,
  connectRatePerIp: 20,
  connectRateWindowMs: 60_000,
  maxSessionsPerServer: 100,
  msgRatePerSec: 200,
  msgBurst: 400,
  byteRatePerSec: 128 * 1024,
  byteBurst: 512 * 1024,
  abuseMaxDrops: 200,
  abuseWindowMs: 10_000,
};

export interface BridgeLimits {
  /** Concurrent sessions from one client IP (BRIDGE_MAX_SESSIONS_PER_IP). */
  maxSessionsPerIp: number;
  /** New connections per IP per window (BRIDGE_CONNECT_RATE_PER_IP / _WINDOW_MS). */
  connectRatePerIp: number;
  connectRateWindowMs: number;
  /** Concurrent sessions to one target server, multi mode (BRIDGE_MAX_SESSIONS_PER_SERVER). */
  maxSessionsPerServer: number;
  /** Per-session inbound WS message rate + burst (BRIDGE_MSG_RATE / BRIDGE_MSG_BURST). */
  msgRatePerSec: number;
  msgBurst: number;
  /** Per-session inbound byte rate + burst (BRIDGE_BYTE_RATE / BRIDGE_BYTE_BURST). */
  byteRatePerSec: number;
  byteBurst: number;
  /** Close a session that has more than this many rate-limited drops inside
   *  abuseWindowMs (BRIDGE_ABUSE_MAX_DROPS / BRIDGE_ABUSE_WINDOW_MS). */
  abuseMaxDrops: number;
  abuseWindowMs: number;
}

export interface BridgeConfig {
  wsPort: number;
  /**
   * Pinned mode: the era profile of the one server (BRIDGE_ERA, e.g.
   * 'classicace-customdm'); reported by /healthz so the launcher loads that
   * era's DATs (docs/dark-majesty-support.md). null = end of retail.
   */
  era?: string | null;
  /** ASSESS: default 127.0.0.1 — the bridge forwards raw game traffic with no
   *  auth, so it must not listen on all interfaces unless explicitly asked
   *  (BRIDGE_HOST env). */
  wsHost: string;
  aceHost: string;
  aceAuthPort: number;
  aceWorldPort: number;
  /** Per-packet console logging (BRIDGE_DEBUG env) — off by default; the
   *  logging overhead is real at combat packet rates. */
  debug: boolean;
  /** Browser Origins allowed to use the bridge (BRIDGE_ALLOWED_ORIGINS,
   *  comma-separated exact origins); '*' allows any. With none listed (a dev
   *  bridge) loopback origins and requests without an Origin pass; once the
   *  list names a site, originVerdict's strict rules apply. */
  allowedOrigins: string[] | '*';
  /** SEC.bridge-own-sites-only — what a request WITHOUT an Origin header gets when
   *  allowedOrigins names a site (BRIDGE_REQUIRE_ORIGIN): 'observe' (the default)
   *  admits it and logs `origin_missing`; 'enforce' refuses it; 'off' admits it silently. */
  requireOrigin: RequireOrigin;
  /** Loopback origins stay admitted beside a named allowlist (BRIDGE_ALLOW_LOOPBACK_ORIGINS=1; off by default). */
  allowLoopbackOrigins: boolean;
  /** Our own non-browser tools' way past the origin rule (BRIDGE_TOOL_KEY, sent as the
   *  `x-webac-tool-key` header). null = no key admits. Never logged. */
  toolKey: string | null;
  /** ws maxPayload (BRIDGE_MAX_PAYLOAD bytes). */
  maxPayload: number;
  /** Concurrent WebSocket client cap (BRIDGE_MAX_CONNECTIONS). */
  maxConnections: number;
  /** BRIDGE_ALLOW_ANY_UDP_SOURCE=1 disables the "datagrams only from the
   *  configured ACE host + ports" check (e.g. behind an unusual NAT). */
  allowAnyUdpSource: boolean;
  /** HARNESS.bridge-network-impairment: simulated network conditions, applied
   *  to every game datagram in both directions. null = none (the default). */
  impairment: ImpairmentConfig | null;
  /** 'pinned' = one fixed target (CLI args / BRIDGE_TARGET / the 127.0.0.1
   *  default; ?server is ignored). 'multi' = BRIDGE_MODE=multi with no pinned
   *  target: the client picks an allowlisted server with ?server=<id>. */
  mode: 'pinned' | 'multi';
  /** BRIDGE_TRUST_PROXY: number of trusted proxy hops in front of the bridge
   *  (1/true = one, e.g. the AWS host's nginx). 0 = ignore X-Forwarded-For. */
  trustProxyHops: number;
  /** BRIDGE_CLIENT_IP_HEADER: trusted single-value client-IP header set by the
   *  edge (the AWS host's nginx: x-real-ip); only consulted when trustProxyHops > 0. */
  clientIpHeader?: string;
  /**
   * Simple Proxy Protocol (spp.ts): servers that trust this bridge and read
   * each player's real address from a header on every datagram. Pinned mode:
   * BRIDGE_SPP=1. Multi mode: BRIDGE_SPP_SERVERS, comma-separated server ids
   * (lower-cased). Turn it on only once the server trusts the bridge's address:
   * a server that doesn't would read the header as a broken packet.
   */
  spp: { pinned: boolean; servers: Set<string> };
  limits: BridgeLimits;
  /** Multi mode: allow targets that resolve to private/loopback/link-local
   *  addresses (BRIDGE_ALLOW_PRIVATE_TARGETS=1; local development only). */
  allowPrivateTargets: boolean;
  serverList: {
    /** BRIDGE_SERVERS_URL; 'none' or '' disables the remote list. */
    url: string | null;
    refreshMs: number;
    /** BRIDGE_SERVERS_CACHE; 'none' disables the disk cache. */
    cachePath: string | null;
    /** BRIDGE_SERVERS_OVERLAY (file path) and BRIDGE_SERVERS_OVERLAY_JSON (inline). */
    overlayPath: string | null;
    overlayJson: string | null;
  };
  /** NODE_ENV === 'production'. */
  production: boolean;
  /** BRIDGE_CAPTURE file, or null. Always null in production (refused). */
  capturePath: string | null;
  /** True when BRIDGE_CAPTURE was set but refused because NODE_ENV=production. */
  captureRefused: boolean;
  /** BRIDGE_METRICS_TOKEN: bearer token required for /metrics (null = open). */
  metricsToken: string | null;
  /**
   * AGENT.routine-store-auth — where /routines keeps each account's automation
   * routines (BRIDGE_ROUTINES_DIR, else ACJS_ROUTINES_DIR, else
   * ~/.acjs-agent/routines). Production bridges keep none unless
   * BRIDGE_ROUTINES_DIR names a volume; 'none' turns the endpoint off.
   */
  routinesDir: string | null;
  /**
   * AGENT.automation-allowlist — BRIDGE_AUTOMATION_ACCOUNTS: accounts that get the automation UI on
   * production builds, comma-separated `server:account` (the routines server key, e.g. `local-eor`
   * or a Servers.xml row) or `*:account` / `account` for any server. Names compare case-insensitively
   * against the account the game server reported in its CharacterList. `*` is every account (the
   * automation UI open to all players), and `server:*` every account on that server.
   */
  automationAccounts: string[];
  /**
   * BRIDGE_PREVIEW_ACCOUNTS: accounts that see preview UI before every player does (the Virindi Views bar,
   * 2026-10-12), in BRIDGE_AUTOMATION_ACCOUNTS' format. Unset: the connector's BRIDGE_MCP_ACCOUNTS.
   * Empty: nobody.
   */
  previewAccounts: string[];
  /**
   * POLICY.no-automation-worlds — the worlds (routines server keys, lower-case) whose operators forbid
   * automation: serverCompat.NO_AUTOMATION_WORLDS as changed by BRIDGE_NO_AUTOMATION_SERVERS (`<id>` adds,
   * `-<id>` takes a committed one off). There the account lists above grant nothing, the /routines store
   * and the Claude connector refuse, and the launcher row says so. Absent (a config built by hand): the
   * committed list.
   */
  noAutomationServers?: ReadonlySet<string>;
  /**
   * AGENT.hosted-mcp-connector — BRIDGE_MCP_DEV_TOKENS: `token=server:account,…`. Each bearer token
   * lets an MCP client (Claude Code) play that account's own open tab through /mcp. Empty: no /mcp.
   * (Step 1 of docs/hosted-agent-connector.md; OAuth pairing replaces these tokens later.)
   */
  mcpTokens: string;
  /**
   * AGENT.hosted-mcp-connector step 3 — BRIDGE_MCP=on serves OAuth pairing (/.well-known, /oauth/*) and
   * /mcp for paired clients. BRIDGE_PUBLIC_URL is the bridge's public https origin (metadata);
   * BRIDGE_MCP_ACCOUNTS limits pairing to `server:account` / `account` entries (empty: any);
   * BRIDGE_MCP_SECRET (≥ 32 characters) seals the tokens so pairings survive restarts (oauth.ts).
   */
  mcpOAuth: boolean;
  mcpPublicUrl: string;
  mcpAccounts: string[];
  mcpSecret: string | null;
  /** BRIDGE_MCP_BLOCKED_APPS: AI apps switched off for now, by id (aiApps.ts; `all`: every app). */
  mcpBlockedApps: string[];
  /**
   * The secret two deployments share to vouch for a session's planned handover (handover.ts):
   * BRIDGE_HANDOVER_SECRET, else BRIDGE_MCP_SECRET (≥ 32 characters). Null: a draining bridge
   * can't hand its sessions over, and they stay until they end or the drain's hard cut.
   */
  handoverSecret: string | null;
  /** BRIDGE_CONNECT_PAGE: the game's connect screen (e.g. https://playwebac.com/); authorize redirects there. Unset: the bridge's plain page. */
  mcpConnectPage: string | null;
  /**
   * Per-session egress addresses (egress.ts): worlds whose per-address caps every webAC player
   * would otherwise share get their sessions spread over the instance's own addresses, and the
   * bridge applies those caps per real player address itself. null = off (BRIDGE_EGRESS_SERVERS unset).
   */
  egress: EgressConfig | null;
}

/** One egress world (BRIDGE_EGRESS_SERVERS entry `<targetKey>:<sessionsPerAddress>[:<newAccountsPerRealIp>[:<accountsPerAddress>]]`). */
export interface EgressWorld {
  /** The target key (multi mode: the server id; pinned: 'pinned'), lower-cased. */
  key: string;
  /** The world's own concurrent-session cap per source address: the most sessions one egress address (and one real IP) carries. */
  sessionsPerAddress: number;
  /** New accounts one real IP may introduce to the world through this bridge (null = no rule). */
  newAccountsPerRealIp: number | null;
  /**
   * The world's lifetime account-creation cap per source address (AC1999 max_accounts_per_ip):
   * a login for an unknown account moves to an egress address that hasn't made this many.
   * Defaults to newAccountsPerRealIp; null = no rule.
   */
  accountsPerAddress: number | null;
}

export interface EgressConfig {
  worlds: Map<string, EgressWorld>;
  /** BRIDGE_EGRESS_PROVIDER: 'aws' (Elastic IPs on secondary private IPs) or 'static' (local addresses as they are). */
  provider: 'aws' | 'static';
  /** BRIDGE_EGRESS_DIR: state shared by every bridge process on the host (locks, salt, account sets). */
  dir: string;
  /** BRIDGE_EGRESS_SLOTS: explicit local IPv4s; null = discover (aws: IMDSv2 secondary private IPs). */
  slots: string[] | null;
  /** BRIDGE_EGRESS_GRACE_SECONDS × 1000: how long an idle slot keeps its public address. */
  graceMs: number;
  /**
   * BRIDGE_EGRESS_STANDBY: how many addresses are kept attached and proven ready with no session
   * on them, so the next session that needs a new address takes one at once (egress.ts, "Warm
   * standby"). 0 or 1; absent = 0 (none: every new address is attached when its session opens).
   */
  standby?: number;
}

export const DEFAULT_EGRESS_DIR = '/var/lib/webac/egress';
export const DEFAULT_EGRESS_GRACE_MS = 120_000;
/** BRIDGE_EGRESS_STANDBY's default: one warm standby address (about $3.60 a month at $0.005 per address-hour). */
export const DEFAULT_EGRESS_STANDBY = 1;

/** BRIDGE_EGRESS_SERVERS → worlds; throws on a malformed entry (a typo must not silently turn the feature off). */
export function parseEgressServers(raw: string | undefined): Map<string, EgressWorld> {
  const worlds = new Map<string, EgressWorld>();
  for (const part of (raw ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
    const m = /^([A-Za-z0-9._-]+):(\d+)(?::(\d+)(?::(\d+))?)?$/.exec(part);
    const sessions = m ? parseInt(m[2], 10) : 0;
    if (!m || sessions < 1) throw new Error(`BRIDGE_EGRESS_SERVERS entry must be <server>:<sessionsPerAddress>[:<newAccountsPerRealIp>[:<accountsPerAddress>]], got "${part}"`);
    const perIp = m[3] === undefined ? null : parseInt(m[3], 10);
    worlds.set(m[1].toLowerCase(), {
      key: m[1].toLowerCase(), sessionsPerAddress: sessions, newAccountsPerRealIp: perIp,
      accountsPerAddress: m[4] === undefined ? perIp : parseInt(m[4], 10),
    });
  }
  return worlds;
}

/** The egress settings, or null when BRIDGE_EGRESS_SERVERS names no world. */
export function resolveEgressConfig(env: Record<string, string | undefined>): EgressConfig | null {
  const worlds = parseEgressServers(env.BRIDGE_EGRESS_SERVERS);
  if (worlds.size === 0) return null;
  const provider = (env.BRIDGE_EGRESS_PROVIDER ?? 'aws').trim().toLowerCase();
  if (provider !== 'aws' && provider !== 'static') throw new Error(`BRIDGE_EGRESS_PROVIDER must be aws or static, got "${env.BRIDGE_EGRESS_PROVIDER}"`);
  const slotsRaw = (env.BRIDGE_EGRESS_SLOTS ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  for (const s of slotsRaw) {
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(s)) throw new Error(`BRIDGE_EGRESS_SLOTS must list IPv4 addresses, got "${s}"`);
  }
  if (provider === 'static' && slotsRaw.length === 0) throw new Error('BRIDGE_EGRESS_PROVIDER=static needs BRIDGE_EGRESS_SLOTS');
  const grace = env.BRIDGE_EGRESS_GRACE_SECONDS === undefined ? NaN : Number(env.BRIDGE_EGRESS_GRACE_SECONDS);
  const standbyRaw = env.BRIDGE_EGRESS_STANDBY?.trim();
  if (standbyRaw !== undefined && standbyRaw !== '' && standbyRaw !== '0' && standbyRaw !== '1') {
    throw new Error(`BRIDGE_EGRESS_STANDBY must be 0 or 1, got "${env.BRIDGE_EGRESS_STANDBY}"`);
  }
  return {
    worlds,
    provider,
    dir: env.BRIDGE_EGRESS_DIR?.trim() || DEFAULT_EGRESS_DIR,
    slots: slotsRaw.length ? slotsRaw : null,
    graceMs: Number.isFinite(grace) && grace >= 0 ? Math.round(grace * 1000) : DEFAULT_EGRESS_GRACE_MS,
    // The static provider holds no addresses, so there is nothing to keep warm.
    standby: provider === 'static' ? 0 : standbyRaw === undefined || standbyRaw === '' ? DEFAULT_EGRESS_STANDBY : Number(standbyRaw),
  };
}

/** Whether `account` on `server` is on the automation allowlist. */
export function automationAllowed(list: readonly string[], server: string, account: string): boolean {
  const a = account.toLowerCase();
  return list.some((entry) => {
    const i = entry.lastIndexOf(':');
    const s = i < 0 ? '*' : entry.slice(0, i);
    const n = (i < 0 ? entry : entry.slice(i + 1)).toLowerCase();
    return (n === '*' || n === a) && (s === '*' || s.toLowerCase() === server.toLowerCase());
  });
}

/**
 * HARNESS.bridge-network-impairment — simulated network conditions, so the
 * client can be exercised under a remote player's latency and loss instead of
 * localhost's ~0 ms. Every value is ONE-WAY and applies separately to each
 * direction, so the round trip adds 2 × latencyMs.
 *
 *   BRIDGE_LATENCY_MS  base one-way delay
 *   BRIDGE_JITTER_MS   ± uniform spread on the delay; delays are drawn per
 *                      datagram, so jitter also reorders them, as UDP does
 *   BRIDGE_LOSS_PCT    chance (0–100) each datagram is dropped
 *   BRIDGE_IMPAIR_SEED PRNG seed (default 1) — the same seed drops and delays
 *                      the same datagrams, so a failing run can be repeated
 */
export interface ImpairmentConfig {
  latencyMs: number;
  jitterMs: number;
  lossPct: number;
  seed: number;
}

export function resolveImpairment(env: Record<string, string | undefined>): ImpairmentConfig | null {
  const num = (v: string | undefined): number => {
    const n = v === undefined ? NaN : Number(v);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const latencyMs = num(env.BRIDGE_LATENCY_MS);
  const jitterMs = num(env.BRIDGE_JITTER_MS);
  const lossPct = Math.min(100, num(env.BRIDGE_LOSS_PCT));
  if (latencyMs === 0 && jitterMs === 0 && lossPct === 0) return null;
  const seed = Math.trunc(num(env.BRIDGE_IMPAIR_SEED)) || 1;
  return { latencyMs, jitterMs, lossPct, seed };
}

/** mulberry32 — small seeded PRNG returning [0, 1). */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One direction's impairment: send(deliver) drops it, runs it after a delay,
 *  or (no impairment) runs it now. Returns 'dropped' | 'delayed' | 'sent'. */
export interface ImpairedLink {
  send(deliver: () => void): 'dropped' | 'delayed' | 'sent';
  /** Cancel every pending delayed delivery (session closed). */
  close(): void;
}

export function makeImpairedLink(
  config: ImpairmentConfig | null,
  schedule: (fn: () => void, ms: number) => unknown = setTimeout,
  cancel: (handle: unknown) => void = (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
): ImpairedLink {
  if (!config) return { send: (deliver) => { deliver(); return 'sent'; }, close: () => {} };
  const rand = seededRandom(config.seed);
  const pending = new Set<unknown>();
  let closed = false;
  return {
    send(deliver) {
      if (closed) return 'dropped';
      if (config.lossPct > 0 && rand() * 100 < config.lossPct) return 'dropped';
      const delay = Math.max(0, config.latencyMs + (rand() * 2 - 1) * config.jitterMs);
      const handle = schedule(() => { pending.delete(handle); if (!closed) deliver(); }, delay);
      pending.add(handle);
      return 'delayed';
    },
    close() {
      closed = true;
      for (const h of pending) cancel(h);
      pending.clear();
    },
  };
}

const DEFAULT_WS_PORT = 9090;

/** Parse "host:port" (BRIDGE_TARGET). */
export function parseHostPort(value: string): { host: string; port: number } | null {
  const m = /^\s*([^\s:]+):(\d{1,5})\s*$/.exec(value);
  if (!m) return null;
  const port = parseInt(m[2], 10);
  if (port < 1 || port > 65534) return null;
  return { host: m[1], port };
}

function truthy(v: string | undefined): boolean {
  return v === '1' || v === 'true' || v === 'yes';
}

export function resolveBridgeConfig(
  argv: string[],
  env: Record<string, string | undefined>,
): BridgeConfig {
  // Pinned target: positional args win, then BRIDGE_TARGET=host:port (handy in
  // Docker, where there are no args), then the historical 127.0.0.1 default.
  const envTarget = env.BRIDGE_TARGET ? parseHostPort(env.BRIDGE_TARGET) : null;
  if (env.BRIDGE_TARGET && !envTarget) throw new Error(`BRIDGE_TARGET must be host:port, got "${env.BRIDGE_TARGET}"`);
  const pinnedByOperator = argv[1] !== undefined || envTarget !== null;
  const mode: 'pinned' | 'multi' = !pinnedByOperator && env.BRIDGE_MODE === 'multi' ? 'multi' : 'pinned';
  const aceHost = argv[1] || envTarget?.host || '127.0.0.1';
  const aceAuthPort = parseInt(argv[2] || String(envTarget?.port ?? 9000), 10);
  const aceWorldPort = parseInt(argv[3] || String(aceAuthPort + 1), 10);

  const trustRaw = (env.BRIDGE_TRUST_PROXY ?? '').trim().toLowerCase();
  const trustProxyHops = trustRaw === 'true' || trustRaw === 'yes' ? 1 : positiveInt(trustRaw || undefined, 0);

  const production = env.NODE_ENV === 'production';
  const captureRequested = env.BRIDGE_CAPTURE || '';
  const captureRefused = production && captureRequested !== '';

  const urlRaw = env.BRIDGE_SERVERS_URL;
  const cacheRaw = env.BRIDGE_SERVERS_CACHE;
  const d = DEFAULT_LIMITS;
  return {
    wsPort: positiveInt(argv[0] || env.BRIDGE_PORT || env.PORT, DEFAULT_WS_PORT),
    era: /^[a-z0-9][a-z0-9-]{0,63}$/.test(env.BRIDGE_ERA ?? '') ? env.BRIDGE_ERA! : null,
    wsHost: env.BRIDGE_HOST || '127.0.0.1',
    aceHost,
    aceAuthPort,
    aceWorldPort,
    debug: env.BRIDGE_DEBUG === '1' || env.BRIDGE_DEBUG === 'true',
    allowedOrigins: parseAllowedOrigins(env.BRIDGE_ALLOWED_ORIGINS),
    requireOrigin: parseRequireOrigin(env.BRIDGE_REQUIRE_ORIGIN),
    allowLoopbackOrigins: env.BRIDGE_ALLOW_LOOPBACK_ORIGINS === '1' || env.BRIDGE_ALLOW_LOOPBACK_ORIGINS === 'true',
    toolKey: parseToolKey(env.BRIDGE_TOOL_KEY),
    maxPayload: positiveInt(env.BRIDGE_MAX_PAYLOAD, DEFAULT_WS_MAX_PAYLOAD),
    maxConnections: positiveInt(env.BRIDGE_MAX_CONNECTIONS, DEFAULT_MAX_CONNECTIONS),
    allowAnyUdpSource: env.BRIDGE_ALLOW_ANY_UDP_SOURCE === '1' || env.BRIDGE_ALLOW_ANY_UDP_SOURCE === 'true',
    impairment: resolveImpairment(env),
    mode,
    trustProxyHops,
    clientIpHeader: env.BRIDGE_CLIENT_IP_HEADER?.trim().toLowerCase() || undefined,
    spp: {
      pinned: truthy(env.BRIDGE_SPP),
      servers: new Set((env.BRIDGE_SPP_SERVERS ?? '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean)),
    },
    limits: {
      maxSessionsPerIp: positiveInt(env.BRIDGE_MAX_SESSIONS_PER_IP, d.maxSessionsPerIp),
      connectRatePerIp: positiveInt(env.BRIDGE_CONNECT_RATE_PER_IP, d.connectRatePerIp),
      connectRateWindowMs: positiveInt(env.BRIDGE_CONNECT_RATE_WINDOW_MS, d.connectRateWindowMs),
      maxSessionsPerServer: positiveInt(env.BRIDGE_MAX_SESSIONS_PER_SERVER, d.maxSessionsPerServer),
      msgRatePerSec: positiveInt(env.BRIDGE_MSG_RATE, d.msgRatePerSec),
      msgBurst: positiveInt(env.BRIDGE_MSG_BURST, d.msgBurst),
      byteRatePerSec: positiveInt(env.BRIDGE_BYTE_RATE, d.byteRatePerSec),
      byteBurst: positiveInt(env.BRIDGE_BYTE_BURST, d.byteBurst),
      abuseMaxDrops: positiveInt(env.BRIDGE_ABUSE_MAX_DROPS, d.abuseMaxDrops),
      abuseWindowMs: positiveInt(env.BRIDGE_ABUSE_WINDOW_MS, d.abuseWindowMs),
    },
    allowPrivateTargets: truthy(env.BRIDGE_ALLOW_PRIVATE_TARGETS),
    serverList: {
      url: urlRaw === undefined ? DEFAULT_SERVERS_URL : (urlRaw === '' || urlRaw === 'none' ? null : urlRaw),
      refreshMs: positiveInt(env.BRIDGE_SERVERS_REFRESH_MS, DEFAULT_SERVERS_REFRESH_MS),
      cachePath: cacheRaw === undefined ? join(tmpdir(), 'acjs-bridge-servers.xml') : (cacheRaw === '' || cacheRaw === 'none' ? null : cacheRaw),
      overlayPath: env.BRIDGE_SERVERS_OVERLAY || null,
      overlayJson: env.BRIDGE_SERVERS_OVERLAY_JSON || null,
    },
    production,
    capturePath: captureRefused || !captureRequested ? null : captureRequested,
    captureRefused,
    metricsToken: env.BRIDGE_METRICS_TOKEN || null,
    routinesDir: resolveRoutinesDir(env, production),
    automationAccounts: (env.BRIDGE_AUTOMATION_ACCOUNTS ?? '').split(',').map((x) => x.trim()).filter(Boolean),
    noAutomationServers: parseNoAutomationServers(env.BRIDGE_NO_AUTOMATION_SERVERS),
    mcpTokens: env.BRIDGE_MCP_DEV_TOKENS ?? '',
    mcpOAuth: (env.BRIDGE_MCP ?? '').toLowerCase() === 'on',
    mcpPublicUrl: (env.BRIDGE_PUBLIC_URL ?? '').replace(/\/+$/, ''),
    mcpAccounts: (env.BRIDGE_MCP_ACCOUNTS ?? '').split(',').map((x) => x.trim()).filter(Boolean),
    previewAccounts: (env.BRIDGE_PREVIEW_ACCOUNTS ?? env.BRIDGE_MCP_ACCOUNTS ?? '').split(',').map((x) => x.trim()).filter(Boolean),
    mcpSecret: env.BRIDGE_MCP_SECRET || null,
    mcpBlockedApps: (env.BRIDGE_MCP_BLOCKED_APPS ?? '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean),
    handoverSecret: [env.BRIDGE_HANDOVER_SECRET, env.BRIDGE_MCP_SECRET].find((s) => !!s && s.length >= 32) ?? null,
    mcpConnectPage: /^https?:\/\//.test(env.BRIDGE_CONNECT_PAGE ?? '') ? env.BRIDGE_CONNECT_PAGE! : null,
    egress: resolveEgressConfig(env),
  };
}

function resolveRoutinesDir(env: NodeJS.ProcessEnv, production: boolean): string | null {
  const set = env.BRIDGE_ROUTINES_DIR?.trim();
  if (set === 'none') return null;
  if (set) return set;
  if (production) return null;
  return env.ACJS_ROUTINES_DIR?.trim() || join(homedir(), '.acjs-agent', 'routines');
}

function positiveInt(value: string | undefined, fallback: number): number {
  const n = value === undefined ? NaN : parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parseAllowedOrigins(value: string | undefined): string[] | '*' {
  if (!value) return [];
  if (value.trim() === '*') return '*';
  return value.split(',').map(o => o.trim().replace(/\/+$/, '').toLowerCase()).filter(o => o.length > 0);
}

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

export type RequireOrigin = 'off' | 'observe' | 'enforce';

/** BRIDGE_REQUIRE_ORIGIN: `enforce` / `off`; anything else (unset, a typo) is `observe`, which refuses nobody. */
function parseRequireOrigin(value: string | undefined): RequireOrigin {
  const v = (value ?? '').trim().toLowerCase();
  return v === 'enforce' || v === 'off' ? v : 'observe';
}

/** The shortest BRIDGE_TOOL_KEY the bridge takes: a shorter one is ignored (no key admits), so a guessable key never opens the wall. */
export const TOOL_KEY_MIN_LENGTH = 24;
/** The request header our own tools send the key in. */
export const TOOL_KEY_HEADER = 'x-webac-tool-key';

function parseToolKey(value: string | undefined): string | null {
  const v = (value ?? '').trim();
  return v.length >= TOOL_KEY_MIN_LENGTH ? v : null;
}

/**
 * Whether a request's `x-webac-tool-key` is the bridge's BRIDGE_TOOL_KEY: 'ok', 'wrong' (a key was
 * sent and it is not ours), or 'none' (no header, or the bridge has no key: then no key admits and a
 * sent one is ignored, so a tool that got its key before the bridge did behaves as it always has).
 * Compared in constant time over SHA-256 digests, so neither the key's length nor its content leaks.
 */
export function toolKeyVerdict(header: string | string[] | undefined, key: string | null): 'ok' | 'wrong' | 'none' {
  const sent = ((Array.isArray(header) ? header[0] : header) ?? '').trim();
  if (key === null || sent === '') return 'none';
  const a = createHash('sha256').update(sent).digest();
  const b = createHash('sha256').update(key).digest();
  return timingSafeEqual(a, b) ? 'ok' : 'wrong';
}

/** The origin rule's inputs: BridgeConfig's three fields. */
export interface OriginPolicy {
  allowedOrigins: string[] | '*';
  requireOrigin: RequireOrigin;
  allowLoopbackOrigins: boolean;
}

/**
 * 'allowed'       admitted;
 * 'none_observed' admitted, no Origin header, on a bridge that will refuse it once BRIDGE_REQUIRE_ORIGIN=enforce (logged);
 * 'none'          refused: no Origin header;
 * 'loopback'      refused: a page served from the visitor's own machine;
 * 'foreign'       refused: any other origin (another site, `null`, an extension, a non-http scheme).
 */
export type OriginVerdict = 'allowed' | 'none_observed' | 'none' | 'loopback' | 'foreign';

/**
 * The one origin rule: every WebSocket upgrade (game and probe-only sockets) and every HTTP route a
 * page calls goes through it (SEC.bridge-origin-all-routes, 2026-12-17: a re-hosted copy of the
 * client was refused its game socket, but its telemetry posts and world-list fetches were still
 * answered). The only routes outside it are originCheckExempt's. It stops a page that is not ours
 * from driving the bridge (and the game account behind it) from a visitor's browser.
 *
 * No list (BRIDGE_ALLOWED_ORIGINS unset: local dev, the gate, every local probe): a request without
 * an Origin and any http(s) loopback origin pass; every other origin is refused. `*` refuses nobody.
 *
 * A list that names a site (production) is strict (SEC.bridge-own-sites-only, 2026-12-17): only the
 * listed origins are our site. A browser sends Origin on every WebSocket handshake and every
 * cross-site fetch, and our page is always cross-site to the bridge, so there
 *   - a loopback origin is a copy served from someone's own machine: refused unless allowLoopbackOrigins;
 *   - a missing Origin is not a browser on our site: per requireOrigin it is admitted and logged
 *     ('observe'), refused ('enforce') or admitted ('off'). `noOrigin` names the two requests that
 *     pass without one even under 'enforce' (noOriginRoute): 'health' (or true) always and unlogged,
 *     'telemetry' admitted and still logged ('none_observed').
 * Our own non-browser tools pass with the tool key instead (toolKeyVerdict), which the caller checks.
 * Best effort: a non-browser client can send any Origin it likes.
 */
export function originVerdict(origin: string | undefined, policy: OriginPolicy, noOrigin: boolean | NoOriginRoute = false): OriginVerdict {
  const allowed = policy.allowedOrigins;
  if (allowed === '*') return 'allowed';
  const strict = allowed.length > 0;
  if (origin === undefined || origin.trim() === '') {
    const healthCheck = noOrigin === true || noOrigin === 'health';
    if (!strict || healthCheck || policy.requireOrigin === 'off') return 'allowed';
    return policy.requireOrigin === 'enforce' && noOrigin !== 'telemetry' ? 'none' : 'none_observed';
  }
  const normalized = origin.trim().replace(/\/+$/, '').toLowerCase();
  if (allowed.includes(normalized)) return 'allowed';
  let url: URL;
  try { url = new URL(normalized); } catch { return 'foreign'; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'foreign';
  if (!LOOPBACK_HOSTNAMES.has(url.hostname)) return 'foreign';
  return !strict || policy.allowLoopbackOrigins ? 'allowed' : 'loopback';
}

/** Whether originVerdict admits the request. `policy` may be the bare allowlist: then the defaults apply (observe; no loopback beside a named list). */
export function isOriginAllowed(origin: string | undefined, policy: OriginPolicy | string[] | '*', noOrigin: boolean | NoOriginRoute = false): boolean {
  const p: OriginPolicy = policy === '*' || Array.isArray(policy) ? { allowedOrigins: policy, requireOrigin: 'observe', allowLoopbackOrigins: false } : policy;
  const v = originVerdict(origin, p, noOrigin);
  return v === 'allowed' || v === 'none_observed';
}

/**
 * The two kinds of request a strict bridge answers without an Origin header even under
 * BRIDGE_REQUIRE_ORIGIN=enforce (SEC.bridge-own-sites-enforce-ready), or null for every other:
 *   'health'    a plain request for /healthz (the container's HEALTHCHECK, the deploy agent, uptime
 *               checks): answered in every mode, never logged;
 *   'telemetry' a POST to /client-errors or /client-preworld. Our page sends these as `no-cors`
 *               keepalive fetches and beacons (TelemetryOutbox.defaultTelemetrySend), and some
 *               players' browsers send such a POST with no Origin while their world-list fetch and
 *               sockets carry ours (production 2026-12-17/18: 7 of 2028 pre-world reports, four page
 *               loads, three builds). Refusing them would drop real players' reports, so they stay
 *               admitted and logged (`origin_missing mode="enforce"`). The routes only write a
 *               validated, size-capped, rate-limited log line and return nothing. A preflight
 *               (OPTIONS) is a CORS request and always has an Origin: it is not included.
 * A WebSocket upgrade on either path is a socket, not one of these.
 */
export type NoOriginRoute = 'health' | 'telemetry';
export const TELEMETRY_POST_ROUTES: ReadonlySet<string> = new Set(['/client-errors', '/client-preworld']);
export function noOriginRoute(method: string | undefined, path: string, upgrade: boolean): NoOriginRoute | null {
  if (upgrade) return null;
  if (path === '/healthz') return 'health';
  if (method === 'POST' && TELEMETRY_POST_ROUTES.has(path)) return 'telemetry';
  return null;
}

/**
 * Which browser a `ua="browser"` origin_missing line came from: engine + major version
 * (`firefox/68`, `safari/15`, `chrome/131`, `edge/131`), or 'other'. It names the browsers that
 * send our telemetry POST without an Origin; never the header itself.
 */
export function browserFamily(ua: string | string[] | undefined): string {
  const s = ((Array.isArray(ua) ? ua[0] : ua) ?? '').slice(0, 512).toLowerCase();
  const m = /\b(edg|edga|edgios)\/(\d{1,4})/.exec(s) ?? /\b(firefox|fxios)\/(\d{1,4})/.exec(s) ?? /\b(chrome|crios)\/(\d{1,4})/.exec(s);
  if (m) return `${m[1].startsWith('edg') ? 'edge' : m[1] === 'fxios' ? 'firefox' : m[1] === 'crios' ? 'chrome' : m[1]}/${m[2]}`;
  const safari = /\bversion\/(\d{1,4})[\d.]* (?:mobile\/\S+ )?safari\//.exec(s);
  return safari ? `safari/${safari[1]}` : 'other';
}

/**
 * The caller kind an `origin_missing` line names, from the User-Agent: enough to tell our curl
 * checks, Node tools and Python scripts from a browser that sent no Origin. Never the header itself.
 */
export function userAgentFamily(ua: string | string[] | undefined): string {
  const s = ((Array.isArray(ua) ? ua[0] : ua) ?? '').slice(0, 512).toLowerCase();
  if (s === '') return 'none';
  if (s.startsWith('curl/')) return 'curl';
  if (s.startsWith('wget/')) return 'wget';
  if (s.includes('python')) return 'python';
  if (s.startsWith('node') || s.includes('undici')) return 'node';
  if (s.startsWith('go-http-client')) return 'go';
  if (/bot|crawl|spider|monitor|uptime|pingdom|statuscake/.test(s)) return 'bot';
  if (s.startsWith('mozilla/')) return 'browser';
  return 'other';
}

/**
 * HTTP routes the origin rule does not cover, because their callers are not our page: MCP clients
 * (some run in a browser on their own origin) find and use the hosted connector through `/mcp`,
 * `/.well-known/oauth-*`, `/oauth/register`, `/oauth/token` and `/oauth/revoke`, each gated by its
 * own token or code, and `/oauth/authorize` is a browser navigation. The pairing calls
 * (`/oauth/authorize/status`, `/oauth/authorize/decision`) come from the game's connect screen, so
 * they are covered, except on a bridge that serves its own pairing page (`ownPairingPage`: no
 * BRIDGE_CONNECT_PAGE), whose same-origin POST carries the bridge's own public origin.
 * `/favicon.ico` is fetched by AI apps and icon services with no Origin; it only redirects to the
 * site's icon (BUG.bridge-favicon-403: enforce refused it on prod).
 * Everything else (telemetry posts, /servers, /healthz, /routines, /metrics, unknown paths) is covered;
 * /healthz answers a request with no Origin in every mode, and so do the two telemetry POSTs
 * (noOriginRoute).
 */
export function originCheckExempt(path: string, ownPairingPage: boolean): boolean {
  if (path === '/mcp' || path === '/favicon.ico' || path.startsWith('/.well-known/oauth')) return true;
  if (path === '/oauth/authorize/status' || path === '/oauth/authorize/decision') return ownPairingPage;
  return path.startsWith('/oauth/');
}

/** The longest `origin` a log line carries (the header is the client's to choose). */
export const LOG_ORIGIN_MAX = 120;

/**
 * OBS.bridge-origin-logging — the `origin` log field for a request whose page is not our own site
 * (2026-12-14: 245 addresses opened only probe sockets and 91 posted telemetry from `local-<ms>`
 * builds, and no line named the page). Returns `{}` (no field) for an origin listed in
 * BRIDGE_ALLOWED_ORIGINS, and always when no list names our site (unset or `*`: a dev bridge).
 * Otherwise `{ origin }`: scheme + host only (never a path or query), printable ASCII without
 * quotes or backslashes (anything else becomes `?`), at most LOG_ORIGIN_MAX chars. A loopback
 * origin is not our site, so it is named (admitted only with BRIDGE_ALLOW_LOOPBACK_ORIGINS). A request without an
 * Origin header gives `origin: "none"` only when `noneWhenMissing` (probe-only sockets and
 * telemetry posts; game sessions from non-browser clients have always come without one).
 * Observability only: admission is isOriginAllowed's alone.
 */
export function foreignOriginField(origin: string | string[] | undefined, allowed: string[] | '*', noneWhenMissing: boolean): { origin?: string } {
  if (allowed === '*' || allowed.length === 0) return {};
  const raw = (Array.isArray(origin) ? origin[0] : origin) ?? '';
  if (raw.trim() === '') return noneWhenMissing ? { origin: 'none' } : {};
  // Bounded before any parsing: the header can be as long as Node's header limit allows.
  const head = raw.slice(0, 2048).trim();
  if (allowed.includes(head.replace(/\/+$/, '').toLowerCase())) return {};
  return { origin: logOriginText(head) };
}

/** An Origin header as a log line carries it: scheme + host only, printable ASCII without quotes or backslashes, at most LOG_ORIGIN_MAX chars. */
export function logOriginText(origin: string | string[] | undefined): string {
  const head = ((Array.isArray(origin) ? origin[0] : origin) ?? '').slice(0, 2048).trim();
  let text = head;
  try {
    const url = new URL(head);
    if (url.host) text = `${url.protocol}//${url.host}`;
  } catch { /* not a URL: the sanitised text itself */ }
  return text.replace(/[^\x21-\x7e]|["\\]/g, '?').slice(0, LOG_ORIGIN_MAX);
}

/** Strip the IPv4-mapped-IPv6 prefix Node reports on dual-stack sockets. */
export function normalizeAddress(address: string): string {
  const a = address.toLowerCase();
  return a.startsWith('::ffff:') ? a.slice(7) : a;
}

/** Addresses the ACE host name can arrive from, before DNS resolution. */
export function initialAceAddresses(aceHost: string): Set<string> {
  const set = new Set<string>([normalizeAddress(aceHost)]);
  if (aceHost.toLowerCase() === 'localhost') { set.add('127.0.0.1'); set.add('::1'); }
  return set;
}

/**
 * NET.receive-validation-and-bridge-hardening — only datagrams from the
 * configured ACE server reach the browser. ACE answers from its C2S or S2C
 * listener (NetworkSession SendPacketRaw: connectionC2S until the S2C
 * endpoint is set, then connectionS2C — the auth and world ports), so any
 * other source is a spoofer poking the per-session UDP port.
 */
export function isFromAce(
  rinfo: { address: string; port: number },
  aceAddresses: Set<string>,
  acePorts: number[],
): boolean {
  return acePorts.includes(rinfo.port) && aceAddresses.has(normalizeAddress(rinfo.address));
}

/** True if a UDP→WS datagram should be dropped due to WS backpressure. */
export function shouldDropForBackpressure(
  bufferedAmount: number,
  limit: number = WS_BACKPRESSURE_LIMIT,
): boolean {
  return bufferedAmount > limit;
}

/** Rate-limited warn — logs at most once per intervalMs, counting suppressed calls. */
export function makeRateLimitedWarn(intervalMs: number = 1000): (msg: string) => void {
  let lastWarnAt = 0;
  let suppressed = 0;
  return (msg: string) => {
    const now = Date.now();
    if (now - lastWarnAt >= intervalMs) {
      console.warn(suppressed > 0 ? `${msg} (+${suppressed} suppressed)` : msg);
      lastWarnAt = now;
      suppressed = 0;
    } else {
      suppressed++;
    }
  };
}

export function readPacketFlags(buf: Buffer): number {
  if (buf.length < 8) return 0;
  return buf.readUInt32LE(4);
}

/**
 * NET.bridge-disconnect-wrong-session-id — the client's ACE session id, from
 * a server ConnectRequest (flags & ConnectRequest): the payload's
 * CConnectHeader.NetID at offset 16 (ACE PacketOutboundConnectRequest writes
 * serverTime f64, cookie u64, clientId u32, seeds). It is the index ACE routes
 * the client's packets by (NetworkManager sessionMap[packet.Header.Id]) and
 * may be 0. Every OTHER server packet carries ServerId (0xB — FlushPackets
 * sets packet.Header.Id = ServerId), which is why reading the first server
 * header's Id aimed the bridge's Disconnect at the wrong session. Returns null
 * for anything that isn't a ConnectRequest.
 */
export function readConnectRequestClientId(buf: Buffer): number | null {
  if (buf.length < 20 + 20) return null;
  if ((readPacketFlags(buf) & FLAG_CONNECT_REQUEST) === 0) return null;
  return buf.readUInt32LE(20 + 16) & 0xFFFF;
}

/** Read the session Id (uint16) at header offset 12. */
export function readPacketId(buf: Buffer): number {
  if (buf.length < 14) return 0;
  return buf.readUInt16LE(12);
}

/** AC's Hash32 checksum (ported from ACE.Common.Cryptography.Hash32). */
export function hash32(data: Buffer, offset: number, length: number): number {
  let checksum = (length << 16) >>> 0;
  const fullWords = Math.floor(length / 4);
  for (let i = 0; i < fullWords; i++) {
    checksum = (checksum + data.readUInt32LE(offset + i * 4)) >>> 0;
  }
  let shift = 3;
  let j = fullWords * 4;
  while (j < length) {
    checksum = (checksum + ((data[offset + j] << (8 * shift)) >>> 0)) >>> 0;
    j++;
    shift--;
  }
  return checksum >>> 0;
}

/** Build a properly checksummed Disconnect packet with the given session ID. */
export function buildDisconnectPacket(sessionId: number): Buffer {
  const pkt = Buffer.alloc(20);
  pkt.writeUInt32LE(0, 0);              // sequence = 0
  pkt.writeUInt32LE(FLAG_DISCONNECT, 4); // flags = Disconnect
  pkt.writeUInt32LE(CHECKSUM_SENTINEL, 8); // placeholder for checksum calculation
  pkt.writeUInt16LE(sessionId, 12);      // session Id
  pkt.writeUInt16LE(0, 14);             // time = 0
  pkt.writeUInt16LE(0, 16);             // size = 0
  pkt.writeUInt16LE(0, 18);             // iteration = 0
  // Calculate header checksum (hash of header with sentinel in checksum field)
  const headerHash = hash32(pkt, 0, 20);
  // Final checksum = headerHash + payloadHash (no payload, so payloadHash = 0)
  pkt.writeUInt32LE(headerHash, 8);
  return pkt;
}

/**
 * BUG.linkdead-busy-main-thread — session_close's account of the server's datagrams that the
 * browser socket never carried (bytesFromServer − bytesToBrowser): `wsBuffered` the bytes still
 * queued on the socket at the close (written by us, not yet taken by nginx), `wsBufferedMax` the
 * most it ever had queued, and the drops (only when any): `backpressureDrops` (queued past
 * WS_BACKPRESSURE_LIMIT), `closedDrops` / `closedDropBytes` (arrived once the socket was no longer
 * open). A page whose link check saw 40 s of silence while the server kept sending reads as a
 * downstream that stopped taking data when wsBuffered / wsBufferedMax are large, and as data that
 * left the bridge (nginx, the network, the browser) when they are not.
 */
export function toBrowserCloseFields(
  t: { backpressureDrops: number; closedDrops: number; closedDropBytes: number; bufferedMax: number },
  bufferedNow: number,
): Record<string, number> {
  return {
    wsBuffered: bufferedNow,
    wsBufferedMax: Math.max(t.bufferedMax, bufferedNow),
    ...(t.backpressureDrops > 0 ? { backpressureDrops: t.backpressureDrops } : {}),
    ...(t.closedDrops > 0 ? { closedDrops: t.closedDrops, closedDropBytes: t.closedDropBytes } : {}),
  };
}

/** How often the bridge pings each browser socket; a socket silent for a whole interval is ended. */
export const WS_PING_INTERVAL_MS = 20_000;

/**
 * Whether a browser socket is still there, checked every WS_PING_INTERVAL_MS.
 * A pong proves it, and so does ANY message from the browser (BUG.slow-link-
 * session-drop, 2026-10-20, live at 25 KB/s): a download-saturated link queued
 * the bridge's ping behind seconds of game data, the pong came late, and the
 * bridge could cut a session whose browser was sending its 3 s keepalives the
 * whole time. Only a socket that sent nothing for a whole interval and did not
 * answer the ping is ended.
 */
export class WsLiveness {
  private alive = true;
  /** A pong or any message arrived from the browser. */
  heard(): void { this.alive = true; }
  /** The interval elapsed: 'dead' to end the socket, else 'ping' (send one and wait for the next tick). */
  tick(): 'ping' | 'dead' {
    if (!this.alive) return 'dead';
    this.alive = false;
    return 'ping';
  }
}
