/**
 * WebSocket↔UDP bridge — CLI entry. The browser can't send UDP, so:
 *   Browser → WebSocket → this bridge → UDP → ACE / GDLE server, and back.
 * The bridge itself lives in server.ts (createBridgeServer); this file reads
 * the config, starts it, and handles SIGTERM/SIGINT. Every env var is
 * documented in services/ws-tcp-bridge/README.md.
 *
 * Local dev (unchanged): npx tsx services/ws-tcp-bridge/src/bridge.ts
 *   → ws://127.0.0.1:9090 bridging to udp://127.0.0.1:9000 (+9001 world).
 * Positional args: [wsPort] [serverHost] [basePort] [worldPort=basePort+1]
 *   (or BRIDGE_TARGET=host:port). Either pins ONE target and ignores ?server.
 * Public multi-server bridge: BRIDGE_MODE=multi — clients connect with
 *   wss://<bridge>/connect?server=<id>, resolved against Servers.xml + overlay.
 *
 * Network impairment (HARNESS.bridge-network-impairment; off by default):
 * BRIDGE_LATENCY_MS, BRIDGE_JITTER_MS, BRIDGE_LOSS_PCT, BRIDGE_IMPAIR_SEED. Run
 * an impaired bridge on a second port so the normal one stays clean:
 * BRIDGE_LATENCY_MS=75 BRIDGE_JITTER_MS=15 BRIDGE_LOSS_PCT=2 npx tsx services/ws-tcp-bridge/src/bridge.ts 9091
 */
import * as fs from 'fs';
import { resolveBridgeConfig, TOOL_KEY_MIN_LENGTH } from './bridgeUtil.js';
import { makeLogger } from './log.js';
import { ServerRegistry, ac1999Overlay, mergeOverlays, parseOverlay, type ServerOverlay } from './serverList.js';
import { createBridgeServer } from './server.js';
import { ServerDirectory } from './serverDirectory.js';
import { EraDetector } from './eraDetect.js';
import { udpProbeLogin } from './loginProbe.js';
import { resolveTarget } from './targets.js';
import { defaultFetchText } from './serverList.js';
import { isAc1999Era } from './protocol.js';
import { startEgress } from './egress.js';
import { WorldAnswers, WorldReachability, trackerLoginProbe } from './worldProbe.js';

async function main(): Promise<void> {
  const config = resolveBridgeConfig(process.argv.slice(2), process.env);
  const log = makeLogger(config.debug);

  let registry: ServerRegistry | undefined;
  let directory: ServerDirectory | undefined;
  // The bridge's open sessions per server; set once the bridge exists.
  if (config.mode === 'multi') {
    const overlays: ServerOverlay[] = [];
    if (config.serverList.overlayPath) overlays.push(parseOverlay(fs.readFileSync(config.serverList.overlayPath, 'utf8')));
    if (config.serverList.overlayJson) overlays.push(parseOverlay(config.serverList.overlayJson));
    // The AC1999 worlds (not in Servers.xml), after the operator's so its entries win.
    overlays.push(ac1999Overlay(process.env));
    registry = new ServerRegistry({
      url: config.serverList.url,
      refreshMs: config.serverList.refreshMs,
      cachePath: config.serverList.cachePath,
      overlay: mergeOverlays(...overlays),
      log,
    });
    // Load the cache + first fetch before accepting connections; never throws.
    await registry.start();
    // The launcher's world list (GET /servers): TreeStats status + player
    // counts merged over the allowlist, refreshed in the background.
    const reg = registry;
    // A world whose sessions each get their own address no longer shares its per-address caps.
    const egressWorlds = config.egress ? new Set(config.egress.worlds.keys()) : undefined;
    // Which worlds answer logins, from the sessions and probes below (BUG.launcher-online-world-answers-no-login).
    const answers = new WorldAnswers({ log, egressWorlds });
    // Each ACE server's era from the login version it accepts (eraDetect.ts).
    // BRIDGE_ERA_PROBE=off disables it (no probe logins leave the bridge).
    const detector = process.env.BRIDGE_ERA_PROBE === 'off' ? undefined : new EraDetector({
      probe: udpProbeLogin(),
      // A server that trusts the bridge (BRIDGE_SPP_SERVERS) drops datagrams without
      // the SPP header, so a probe would time out and mislabel it; its era comes from the overlay.
      busy: (s) => config.spp.servers.has(s.id.toLowerCase()),
      resolve: async (host) => {
        const r = await resolveTarget(host, { allowPrivate: config.allowPrivateTargets });
        return r.ok ? r.address : null;
      },
      log,
      answers,
    });
    directory = new ServerDirectory({
      servers: () => reg.all(),
      statusUrl: process.env.BRIDGE_STATUS_URL === 'none' ? null : process.env.BRIDGE_STATUS_URL || undefined,
      countsUrl: process.env.BRIDGE_COUNTS_URL === 'none' ? null : process.env.BRIDGE_COUNTS_URL || undefined,
      fetchText: defaultFetchText,
      log,
      detector,
      egressWorlds,
      answers,
      // POLICY.no-automation-worlds: these rows carry the launcher's "No automation" chip.
      noAutomation: config.noAutomationServers,
      // AC1999 worlds: no feed reports them, so `online` comes from a tracker-login probe (webac#22).
      // BRIDGE_ERA_PROBE=off turns this off too (no probe datagrams leave the bridge).
      reachability: process.env.BRIDGE_ERA_PROBE === 'off' ? undefined : new WorldReachability({
        probe: trackerLoginProbe(),
        skip: (s) => config.spp.servers.has(s.id.toLowerCase()),
        resolve: async (host) => {
          const r = await resolveTarget(host, { allowPrivate: config.allowPrivateTargets });
          return r.ok ? r.address : null;
        },
        log,
        answers,
      }),
    });
    directory.start();
    if (config.allowPrivateTargets) {
      log(config.production ? 'error' : 'warn', 'private_targets_allowed', {
        note: 'BRIDGE_ALLOW_PRIVATE_TARGETS is on: servers resolving to private/loopback addresses are reachable. Local development only.',
      });
    }
  }

  // Per-session egress addresses (egress.ts): before listening, so the first session already has its slots.
  const egress = await startEgress(config.egress, log);
  const bridge = createBridgeServer(config, { registry, directory, log, egress });
  const port = await bridge.listen();
  log('info', 'bridge_listening', {
    url: `ws://${config.wsHost}:${port}`,
    mode: config.mode,
    target: config.mode !== 'pinned' ? 'allowlist (?server=<id>)'
      : isAc1999Era(config.era) ? `udp://${config.aceHost}:${config.aceAuthPort} (AC1999: one port)`
      : `udp://${config.aceHost}:${config.aceAuthPort} (world ${config.aceWorldPort})`,
    servers: registry?.status().servers,
    maxConnections: config.maxConnections,
    limits: config.limits,
    trustProxyHops: config.trustProxyHops,
    impairment: config.impairment,
    perPacketLogging: config.debug,
    // The origin rule in force (bridgeUtil originVerdict). The tool key is only ever named as set or not.
    origins: config.allowedOrigins === '*' ? 'any' : config.allowedOrigins.length === 0 ? 'dev (no list)' : config.allowedOrigins.length,
    requireOrigin: config.requireOrigin,
    loopbackOrigins: config.allowedOrigins === '*' || config.allowedOrigins.length === 0 || config.allowLoopbackOrigins,
    toolKey: config.toolKey ? 'set' : 'unset',
  });
  if ((process.env.BRIDGE_TOOL_KEY ?? '').trim() !== '' && !config.toolKey) {
    log('warn', 'tool_key_ignored', { why: `BRIDGE_TOOL_KEY is shorter than ${TOOL_KEY_MIN_LENGTH} characters: no key admits` });
  }

  // BRIDGE_DRAIN_SECONDS (default 0 = shut down at once, as before): on
  // SIGTERM (a deploy), refuse new connections and let open sessions play on
  // until they end or this long passes; the platform's own grace period
  // (on the AWS host, nginx's worker_shutdown_timeout) must be at least as long.
  // SIGINT, or a second SIGTERM during the drain, shuts down at once.
  const drainMs = Math.max(0, Number(process.env.BRIDGE_DRAIN_SECONDS ?? 0) || 0) * 1000;
  let stopping = false;
  let draining = false;
  /** When the drain began: both of its ends (drained / cut by a second SIGTERM) log how long it ran. */
  let drainStartedAt = 0;
  const drainFields = () => (draining ? { drainedMs: Date.now() - drainStartedAt } : {});
  const stop = (signal: string) => {
    if (stopping) return;
    if (signal === 'SIGTERM' && drainMs > 0 && !draining) {
      draining = true;
      drainStartedAt = Date.now();
      void bridge.drain(drainMs).then((how) => {
        log('info', 'bridge_drained', { how, sessions: bridge.snapshot().sessions, ...drainFields() });
        stop('drained');
      });
      return;
    }
    stopping = true;
    log('info', 'bridge_shutdown', { signal, sessions: bridge.snapshot().sessions, ...drainFields() });
    bridge.shutdown().then(() => process.exit(0), () => process.exit(1));
  };
  process.on('SIGTERM', () => stop(draining ? 'SIGTERM-again' : 'SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}

main().catch((err) => {
  console.error(JSON.stringify({ t: new Date().toISOString(), level: 'error', event: 'bridge_start_failed', error: (err as Error).message }));
  process.exit(1);
});
