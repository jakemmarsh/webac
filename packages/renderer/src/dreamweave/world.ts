/**
 * DreamWeave fork: the one world the DreamWeave edition lists.
 *
 * Upstream asks the bridge what it is (`GET <origin>/healthz`, `/servers`) and lists what comes back.
 * The DreamWeave relay (wss://web.acdreamweave.com/relay, wss://web-stage.acdreamweave.com/relay) runs
 * pinned to the DreamWeave server and sits under a PATH, while upstream's probes drop the path
 * (worldDirectory.bridgeHttpOrigin), so they would hit the site, not the relay. The edition therefore
 * lists its single world without asking anyone: connecting is the bridge URL as is
 * (worldDirectory.connectUrlFor, a 'local' world), and the CSP has no HTTP origin to probe anyway.
 */
import { loadWorldDirectory, type World, type WorldDirectory } from '../launcher/worldDirectory.js';
import { isDreamWeave } from './edition.js';

export const DREAMWEAVE_WORLD_NAME = 'DreamWeave';

/** DreamWeave runs ACE: strings on the wire are UTF-8 ('ACE', not 'GDL'/'GDLE'; era/EraProfiles string16WireFor). */
export function dreamweaveWorld(): World {
  return {
    id: null, name: DREAMWEAVE_WORLD_NAME, emu: 'ACE', type: null,
    description: null, website: null, discord: null, online: null, population: null,
    compat: 'ok', compatNote: null, compatReason: null, registration: null, registrationUrl: null,
    // 'local' = connect to the configured bridge URL unchanged (no ?server=<id>); era null = end of retail.
    kind: 'local', era: null,
  };
}

export function dreamweaveDirectory(): WorldDirectory {
  return { mode: 'pinned', worlds: [dreamweaveWorld()] };
}

/** The launcher's directory loader: DreamWeave's one world in the DreamWeave edition, upstream's bridge lookup otherwise. */
export function loadDirectoryFor(bridgeUrl: string, fetchFn?: typeof fetch): Promise<WorldDirectory> {
  return isDreamWeave() ? Promise.resolve(dreamweaveDirectory()) : loadWorldDirectory(bridgeUrl, fetchFn);
}
