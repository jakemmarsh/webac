/**
 * Which era's DATs this page load uses, and where each DAT comes from
 * (docs/dark-majesty-support.md).
 *
 * The client loads one era per page load: every DAT-derived table (textures,
 * fonts, layouts, CharGen, SkillTable, spells…) is built from the DATs at boot.
 * Entering a world of another era stashes the login (EraSwitch) and reloads;
 * the next boot picks that era first, loads its DATs and resumes the login
 * without showing the launcher again — or the patch splash: that boot is the
 * rest of ENTER, not a new launch (ui/PatchScreen.ts patchBootPlan).
 *
 * Boot era, first match wins:
 *   1. `?era=<id>` (developer / probe override);
 *   2. a pending era switch (this tab, under two minutes old: ENTER on a
 *      classic world);
 *   3. end of retail, streamed.
 * The remembered launcher world only preselects that world; it never picks
 * the DATs, so a page load never blocks on a classic set nobody has entered
 * yet (Jake, 2026-10-06: a returning Doctide visitor sat through a 1.1 GB
 * download before the world list showed).
 *
 * A classic DAT is hosted, like end of retail's: as the era's streamed set
 * (`eraDatSets[era]`, production's path; then no whole file is needed or
 * probed: planEraDats), else whole at the runtime config's
 * `eraAssetBases[era]` (dats.playwebac.com/v1/raw/<set>) or
 * `<assetBase>/sets/<era>/` (local dev serves dat/sets/ → dat-sets/). Files
 * the era does not replace load from the end-of-retail URLs, unchanged.
 * Players never supply files (Jake, 2026-10-06: no data-file prompt).
 */
import { assetUrl, datSetForEra, type RuntimeConfig } from '../config/RuntimeConfig.js';
import type { DatBlobStore } from '../dat/DatCache.js';
import { skillTableWithout, type DatOverlay } from '@ac/dat-parser';
import { EOR_DAT_ROLES, EOR_ERA_ID, ERA_PROFILES, datFileName, eraProfile, ownRoles, type DatRole, type EorDatRole, type EraProfile } from './EraProfiles.js';
import { perIpLimitsFrom, type World } from '../launcher/worldDirectory.js';
import { BOOT_REQUEST_ATTEMPT_TIMEOUT_MS, BOOT_REQUEST_HEDGE_MS, withAttemptTimeout } from '../dat/attemptTimeout.js';

export const ERA_SWITCH_KEY = 'acjs.eraSwitch.v1';
/** A stashed switch older than this is ignored (a stale tab, a crashed reload). */
export const ERA_SWITCH_MAX_AGE_MS = 2 * 60 * 1000;

/** A login carried across the era reload. sessionStorage only: never persisted past the tab. */
export interface EraSwitch {
  era: string;
  worldKey: string;
  worldName: string | null;
  connectUrl: string;
  account: string;
  password: string;
  at: number;
  /**
   * The launcher world itself, so the page after the reload logs in exactly
   * as the launcher's own ENTER would: its emulator picks the string wire
   * (GDL / GDLE read Windows-1252), its registration note explains a refused
   * login, its kind names a custom bridge in the pre-world telemetry. Absent
   * from a switch stashed by an older build: the login still resumes.
   */
  world?: World | null;
}

type SessionLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function defaultSession(): SessionLike | null {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage : null;
  } catch {
    return null;
  }
}

export function stashEraSwitch(sw: EraSwitch, storage: SessionLike | null = defaultSession()): boolean {
  if (!storage) return false;
  try {
    storage.setItem(ERA_SWITCH_KEY, JSON.stringify(sw));
    return true;
  } catch {
    return false;
  }
}

/** Read and remove the pending switch; null when absent, malformed or stale. */
export function takeEraSwitch(storage: SessionLike | null = defaultSession(), now: number = Date.now()): EraSwitch | null {
  if (!storage) return null;
  let raw: string | null = null;
  try {
    raw = storage.getItem(ERA_SWITCH_KEY);
    storage.removeItem(ERA_SWITCH_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<EraSwitch>;
    const ok = typeof v.era === 'string' && typeof v.worldKey === 'string' && typeof v.connectUrl === 'string'
      && typeof v.account === 'string' && typeof v.password === 'string' && typeof v.at === 'number';
    if (!ok || now - v.at! > ERA_SWITCH_MAX_AGE_MS || v.at! > now + 5000) return null;
    return { era: v.era!, worldKey: v.worldKey!, worldName: typeof v.worldName === 'string' ? v.worldName : null,
      connectUrl: v.connectUrl!, account: v.account!, password: v.password!, at: v.at!, world: stashedWorld(v.world) };
  } catch {
    return null;
  }
}

const strOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/** A stashed launcher world, or null when it is missing or not world-shaped. */
function stashedWorld(raw: unknown): World | null {
  const r = raw as Record<string, unknown> | null | undefined;
  if (!r || typeof r !== 'object' || typeof r.name !== 'string') return null;
  if (r.kind !== 'listed' && r.kind !== 'local' && r.kind !== 'custom') return null;
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const compat = r.compat === 'beta' || r.compat === 'incompatible' ? r.compat : 'ok';
  return {
    id: strOrNull(r.id), name: r.name, emu: strOrNull(r.emu), type: strOrNull(r.type),
    description: strOrNull(r.description), website: strOrNull(r.website), discord: strOrNull(r.discord),
    online: typeof r.online === 'boolean' ? r.online : null, population: num(r.population),
    compat, compatNote: strOrNull(r.compatNote), compatReason: strOrNull(r.compatReason),
    registration: strOrNull(r.registration), registrationUrl: strOrNull(r.registrationUrl),
    kind: r.kind, ...(typeof r.bridgeUrl === 'string' ? { bridgeUrl: r.bridgeUrl } : {}),
    era: strOrNull(r.era), ...(r.eraUnknown === true ? { eraUnknown: true } : {}),
    // The per-address caps outlive the era reload, so a refused login in the
    // new era still explains itself (loginFailureText).
    ...('compatWarning' in r ? { compatWarning: strOrNull(r.compatWarning) } : {}),
    ...('perIpLimits' in r ? { perIpLimits: perIpLimitsFrom(r.perIpLimits) } : {}),
    ...(typeof r.noAutomationNote === 'string' ? { noAutomationNote: r.noAutomationNote } : {}),
    ...(r.notAnswering === true ? { notAnswering: true } : {}),
  };
}

/**
 * The address the era-switch reload loads: this page's, without `?era=`.
 * `?era=` outranks a pending switch (resolveBootEra), so a page opened as
 * `/?era=ac1999-retail` reloaded into the 1999 era again on ENTER on an
 * end-of-retail world, dropped the stashed login (it named another era) and
 * showed the launcher again, every time.
 */
export function eraSwitchReloadUrl(href: string): string {
  try {
    const u = new URL(href);
    if (!u.searchParams.has('era')) return href;
    u.searchParams.delete('era');
    return u.toString();
  } catch {
    return href;
  }
}

/** The era to boot (see the module comment); unknown ids fall back to end of retail. */
export function resolveBootEra(opts: { search: string; pending: EraSwitch | null }): EraProfile {
  const param = new URLSearchParams(opts.search).get('era');
  for (const id of [param, opts.pending?.era ?? null]) {
    if (!id) continue;
    const p = eraProfile(id);
    if (p) return p;
  }
  return eraProfile(EOR_ERA_ID)!;
}

/** Where one DAT's bytes come from. */
export interface DatSource { kind: 'url'; url: string; cacheNamespace?: string }

export interface EraDatPlan {
  era: EraProfile;
  /** Every end-of-retail role, plus `worldPortal` only when the era owns one. */
  sources: Record<EorDatRole, DatSource> & { worldPortal?: DatSource };
}

export interface EraDatProbes {
  /** A HEAD of `url` (the era's `role` file) succeeds (the file is hosted there). */
  headOk(url: string, role: DatRole): Promise<boolean>;
}

/** The fetch a probe uses (tests pass a stub). */
export type ProbeFetch = (url: string, init: { method: 'HEAD'; cache: 'no-store'; signal?: AbortSignal }) => Promise<Pick<Response, 'ok' | 'headers'>>;

/**
 * A HEAD of `url` answers with what looks like a DAT (not an HTML fallback page,
 * more than 4 KiB). OBS.boot-stall-open-step: one attempt, limited like the set
 * pointer's (withAttemptTimeout, BOOT_REQUEST_ATTEMPT_TIMEOUT_MS); a request
 * with no answer by then is aborted and counts as a failed probe (false), as
 * a network error always did. BUG.boot-pointer-stall-hedge: hedged like the
 * pointer (a HEAD with no answer after BOOT_REQUEST_HEDGE_MS gets one more
 * beside it, the first answer wins): a probe is one attempt, so a stalled one
 * used to wait the full 8 s and then fail, which boots end of retail instead
 * of the player's era.
 */
export async function headLooksLikeDat(url: string, opts: { fetchFn?: ProbeFetch; timeoutMs?: number; hedgeAfterMs?: number } = {}): Promise<boolean> {
  const fetchFn: ProbeFetch = opts.fetchFn ?? ((u, init) => fetch(u, init));
  try {
    const r = await withAttemptTimeout(
      (signal) => fetchFn(url, { method: 'HEAD', cache: 'no-store', ...(signal ? { signal } : {}) }),
      opts.timeoutMs ?? BOOT_REQUEST_ATTEMPT_TIMEOUT_MS, `HEAD ${url}`,
      { hedgeAfterMs: opts.hedgeAfterMs ?? BOOT_REQUEST_HEDGE_MS });
    const type = r.headers.get('content-type') ?? '';
    const len = Number(r.headers.get('content-length') ?? '0');
    return r.ok && !type.includes('text/html') && len > 4096;
  } catch {
    return false;
  }
}

/**
 * The era probes main() uses: headLooksLikeDat, and `onProbe(role, true)` as
 * each probe starts / `(role, false)` once it settled (the boot telemetry's
 * streamOpen step 'probe': a stalled probe is named by its role, never its URL).
 */
export function eraDatProbesWith(opts: { fetchFn?: ProbeFetch; timeoutMs?: number; onProbe?: (role: DatRole, running: boolean) => void } = {}): EraDatProbes {
  const note = (role: DatRole, running: boolean): void => {
    try { opts.onProbe?.(role, running); } catch { /* a reporting hook never blocks boot */ }
  };
  return {
    headOk: async (url, role) => {
      note(role, true);
      try {
        return await headLooksLikeDat(url, opts);
      } finally {
        note(role, false);
      }
    },
  };
}

/** The key of the hosted set (and DAT cache namespace) `era` loads: another era's when it shares its files (EraProfile.datsOf). */
export function eraDatsKey(era: EraProfile): string {
  return era.datsOf ?? era.id;
}

/**
 * What the era serves over its DATs' own bytes, or null for none: the
 * SkillTable without the entries its server's DATs lack (EraProfile.
 * dropSkills; Classic Dereth 1.0 served from the 1.1 set). Set on the world
 * portal before any table is read.
 */
export function eraPortalOverlay(era: EraProfile): DatOverlay | null {
  if (!era.dropSkills?.length) return null;
  const drop = new Set(era.dropSkills);
  let cached: ArrayBuffer | null = null;
  return {
    get(id, base) {
      if (id !== SKILL_TABLE_ID) return undefined;
      if (cached) return cached;
      const raw = base(id);
      if (!raw) return raw;
      cached = skillTableWithout(raw, drop);
      return cached;
    },
    has: (id, baseHas) => baseHas(id),
    extraIds: () => [],
  };
}

const SKILL_TABLE_ID = 0x0e000004;

/** Candidate hosted URLs for an era's own `role` file, in preference order. */
export function hostedDatUrls(cfg: RuntimeConfig, era: string, role: DatRole): string[] {
  const file = datFileName(eraProfile(era), role);
  const urls: string[] = [];
  const configured = cfg.eraAssetBases[era];
  if (configured) urls.push(`${configured}/${file}`);
  urls.push(assetUrl(cfg, `/sets/${era}/${file}`));
  return urls;
}

/**
 * Resolve every DAT for `era`, or name the roles nothing provides. End of
 * retail (and every role an era does not replace) resolves to the existing
 * end-of-retail URL with no probing, exactly as before.
 */
export async function planEraDats(
  era: EraProfile, cfg: RuntimeConfig, probes: EraDatProbes,
): Promise<EraDatPlan | { era: EraProfile; missing: DatRole[] }> {
  const sources = {} as EraDatPlan['sources'];
  for (const role of EOR_DAT_ROLES) {
    sources[role] = { kind: 'url', url: assetUrl(cfg, `/${datFileName(null, role)}`) };
  }
  const missing: DatRole[] = [];
  // A role the era's own streamed set serves (eraStreamPlan) needs no hosted whole file, so it is
  // not probed: main() reads a streamed role from the set and never opens this URL. An era with its
  // own world portal (AC1999) streams its world portal and cell from its set (its interface is end
  // of retail's); any other era's set serves every role it owns. Dark Destiny is hosted as a
  // streamed set alone (docs/dark-majesty-support.md); with no set configured, or under ?rawDats,
  // every role is probed and loads whole as before.
  const ownSet = !!eraStreamPlan(era, cfg).world;
  const streamedRole = (role: DatRole): boolean => ownSet && (!era.own.worldPortal || role === 'worldPortal' || role === 'cell');
  // BOOT.side-tables-off-critical-path sweep — the roles probe in parallel
  // (each role still tries its own URLs in preference order): these HEADs
  // block the `era` boot stage, and one after another a cold edge paid
  // each round trip in turn.
  const roles = ownRoles(era);
  const found = await Promise.all(roles.map(async (role): Promise<string | null> => {
    if (streamedRole(role)) return hostedDatUrls(cfg, eraDatsKey(era), role)[0];
    for (const url of hostedDatUrls(cfg, eraDatsKey(era), role)) {
      if (await probes.headOk(url, role).catch(() => false)) return url;
    }
    return null;
  }));
  roles.forEach((role, i) => {
    const url = found[i];
    if (url) sources[role] = { kind: 'url', url, cacheNamespace: eraDatsKey(era) };
    else missing.push(role);
  });
  return missing.length ? { era, missing } : { era, sources };
}

/**
 * Which streamed DAT sets this page load opens (docs/dat-streaming.md §6.9):
 * `interface` serves the interface portal, language and highres DATs; `world`
 * serves the world portal and cell. Null = that side loads whole DATs.
 *
 * - End of retail and a classic era: one set (end of retail's `datSet`, or
 *   the era's own `eraDatSets` entry) serves both; `world === interface`.
 * - An era with its own world portal (AC1999): the interface IS end of
 *   retail's (EraProfiles: the era replaces only worldPortal and cell), so it
 *   streams end of retail's set exactly as end of retail does (`scope:
 *   'interface'` — that set's terrain and landblocks are never read); the
 *   world streams the era's own world-only set when one is published
 *   (`eraDatSets[era]`), else loads the era's whole DATs.
 */
export interface EraStreamPlan {
  interface: { manifestUrl: string } | null;
  world: { manifestUrl: string } | null;
  /** The world is not the interface's set (an era with its own world portal). */
  separateWorld: boolean;
}

export function eraStreamPlan(era: EraProfile, cfg: RuntimeConfig): EraStreamPlan {
  if (era.own.worldPortal) {
    return { interface: cfg.datSet, world: datSetForEra(cfg, eraDatsKey(era), EOR_ERA_ID), separateWorld: true };
  }
  const set = datSetForEra(cfg, eraDatsKey(era), EOR_ERA_ID);
  return { interface: set, world: set, separateWorld: false };
}

/** ENTER on a world whose era's hosted DATs don't answer (the launcher shows again). */
export function eraUnavailableText(worldName: string): string {
  return `${worldName}'s game data can't be reached right now. Try again in a few minutes, or pick another world.`;
}

/**
 * Delete classic DATs a player imported before the classic sets were hosted
 * (the retired data-file prompt stored them in the DAT cache's OPFS store as
 * `era-import__<era>__<file>`, up to ~1.2 GB per era). Never throws.
 */
export async function forgetImportedEraFiles(store: DatBlobStore): Promise<number> {
  if (!store.available) return 0;
  let removed = 0;
  for (const era of Object.values(ERA_PROFILES)) {
    for (const role of ownRoles(era)) {
      const key = `era-import__${era.id}__${datFileName(era, role)}`;
      try {
        if (await store.getMeta(key)) { await store.remove(key); removed++; }
      } catch { /* storage unavailable: nothing to free */ }
    }
  }
  return removed;
}
