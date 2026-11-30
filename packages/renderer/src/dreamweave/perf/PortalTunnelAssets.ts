/**
 * DreamWeave perf (worker-drawn portal tunnel): the tunnel's build chain, and
 * the main-thread recording of the DAT files it reads.
 *
 * buildTunnelChain is the chain main.ts builds for the interface portal
 * (SetupModelRenderer -> ModelRenderer -> MaterialFactory -> TextureManager);
 * the worker runs the same constructor sequence over the replayed DATs.
 *
 * recordPortalTunnelAssets performs the reads PortalSpaceRenderer's
 * constructor makes (the DidMapper, the teleport object's Setup and
 * everything under it, the tunnel Animation) through recording wrappers.
 * The worker then constructs a real PortalSpaceRenderer over the replay;
 * a read this function did not make is a replay miss there, and the worker
 * refuses to draw (tests/verify-dreamweave-portal-tunnel-dats.ts proves the
 * real constructor reads nothing outside the recording).
 */
import type { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import { DatReader } from '@ac/dat-parser/DatReader.js';
import { Animation } from '@ac/dat-parser/file-types/Animation.js';
import { readDidMapper, type DidMapper } from '@ac/dat-parser/file-types/DidMapper.js';
import { datMissEpoch, noDatMissSince } from '@ac/dat-parser/streaming/DatMiss.js';
import { SetupModelRenderer } from '../../models/SetupModelRenderer.js';
import { ModelRenderer } from '../../models/ModelRenderer.js';
import { MaterialFactory } from '../../models/MaterialFactory.js';
import { TextureManager } from '../../models/TextureManager.js';
import { PORTAL_DID_MAPPER, resolvePortalSpaceDids } from '../../effects/PortalSpaceRenderer.js';
import { RecordingDatSource, type DatRecording } from './RecordedDatSource.js';

/** The interface portal's model chain, as main.ts builds it (main.ts: `new SetupModelRenderer(uiPortalDb, ...)`). */
export function buildTunnelChain(portalDb: DatDatabase, highResDb: DatDatabase | null): { setupModelRenderer: SetupModelRenderer; textureManager: TextureManager } {
  const textureManager = new TextureManager(portalDb, 2048, 4096, highResDb);
  const setupModelRenderer = new SetupModelRenderer(portalDb, new ModelRenderer(portalDb, new MaterialFactory(portalDb, textureManager)));
  return { setupModelRenderer, textureManager };
}

/** What the worker needs to build the tunnel: the recorded reads of each DAT. */
export interface PortalTunnelAssets {
  portal: DatRecording;
  /** client_highres.dat's reads, or null when it was not mounted. */
  highRes: DatRecording | null;
}

export interface RecordedTunnel {
  assets: PortalTunnelAssets;
  /** The tunnel Animation parsed from the recorded bytes (the main thread's PortalAnimClock runs it). */
  anim: Animation | null;
  /** Built with every file resident and both the object and the animation present. */
  complete: boolean;
  /** Why it is not complete (logs). */
  reason: string | null;
}

/**
 * Build the tunnel once through recording wrappers and return what it read.
 * The throwaway build's textures are released at once (TextureManager.clear
 * also unregisters them from this realm's textureSamplerPrefs).
 */
export function recordPortalTunnelAssets(portalDb: DatDatabase, highResDb: DatDatabase | null): RecordedTunnel {
  const epoch = datMissEpoch();
  const portal = new RecordingDatSource(portalDb);
  const highRes = highResDb ? new RecordingDatSource(highResDb) : null;
  const chain = buildTunnelChain(portal.db, highRes?.db ?? null);
  let built = false;
  let anim: Animation | null = null;
  let reason: string | null = null;
  try {
    // PortalSpaceRenderer's constructor, read for read.
    let mapper: DidMapper | null = null;
    try {
      const data = portal.db.getFileData(PORTAL_DID_MAPPER);
      if (data) mapper = readDidMapper(new DatReader(data));
    } catch { mapper = null; }
    const dids = resolvePortalSpaceDids(mapper);
    // buildObject: the teleport object, then its animation.
    const object = chain.setupModelRenderer.createSetupMesh(dids.setup);
    built = object !== null;
    const animData = portal.db.getFileData(dids.animation);
    if (animData) anim = new Animation(new DatReader(animData));
    if (!built) reason = 'no teleport object';
    else if (!anim) reason = 'no tunnel animation';
  } catch (e) {
    reason = `build threw: ${e instanceof Error ? e.message : String(e)}`;
  } finally {
    chain.textureManager.clear();
  }
  const resident = noDatMissSince(epoch);
  if (!resident && reason === null) reason = 'built across a streamed DAT miss';
  return {
    assets: { portal: portal.recording(), highRes: highRes ? highRes.recording() : null },
    anim,
    complete: resident && reason === null,
    reason,
  };
}
