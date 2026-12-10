/**
 * Is the AC1999 server seed in the live 1999 world set's pointer behind what the AC1999 server
 * project ships? (BUG.ac1999-seed-stale, 2026-12-08: the seed sat at 10007 while upstream shipped
 * 10008-10012, so every fresh browser waited for the server's push again.)
 *
 * The AC1999 server builds its patched DATs from numbered migrations
 * (DatInspector/patching/migrations/release/NNNN-name.py, dat_patch.py): the built iteration is
 * PATCH_ITERATION_BASE (10000) + the newest migration's number, for portal.dat and, once any
 * migration touched cell.dat (0004 on), cell.dat too. So the upstream repo's migration list says
 * the iteration it ships, read through GitLab's public API (no game login, no clone).
 */

export const AC1999_UPSTREAM_PROJECT = 'adamplumb/ac1999';
export const AC1999_MIGRATIONS_PATH = 'DatInspector/patching/migrations/release';
/** dat_patch.py PATCH_ITERATION_BASE. */
export const PATCH_ITERATION_BASE = 10000;
export const AC1999_SEED_SERVER_ID = 'ac1999';
export const AC1999_POINTER_URL = 'https://dats.playwebac.com/v1/sets/ac1999-retail-world-p102-c67.json';
export const AC1999_REFRESH_COMMAND = 'bash tools/ac1999-seed-refresh.sh --capture <ac1999-push-capture.json> --upload';
/** The daily job on Jake's Mac that refreshes a seed that is behind (tools/ac1999-seed-autosync.ts, docs/ac1999-support.md). */
export const AC1999_AUTOSYNC_COMMAND = 'npx tsx tools/ac1999-seed-autosync.ts';
export const AC1999_AUTOSYNC_LOG = '~/Library/Logs/webac/ac1999-seed-autosync.log';
/** What a finding says to do: nothing for a day (the autosync refreshes it), then where to look. */
export const AC1999_AUTOSYNC_HINT = `The daily autosync on Jake's Mac refreshes it (no action for a day; it also waits while the public server has not deployed the migration). Still behind after a day: read ${AC1999_AUTOSYNC_LOG} on the Mac (its last line names the fix), or run it by hand there: ${AC1999_AUTOSYNC_COMMAND}`;

/** The newest migration among file names like "0012-bandit-castle.py", or null when there is none. */
export function upstreamLevelFromMigrations(names) {
  let best = null;
  for (const name of names) {
    const m = /^(\d{4})-[^/]+\.py$/.exec(name);
    if (!m) continue;
    const n = Number(m[1]);
    if (!best || n > best.migration) best = { migration: n, name, iteration: PATCH_ITERATION_BASE + n };
  }
  return best;
}

/** One line for the monitor: a "FINDING" line when the live seed is behind upstream (or absent). */
export function seedFreshness(pointer, upstream, serverId = AC1999_SEED_SERVER_ID) {
  const e = pointer.serverSeeds?.[serverId];
  const p = e?.iterations?.portal, c = e?.iterations?.cell;
  if (!e || typeof p !== 'number' || typeof c !== 'number') {
    return { state: 'missing', line: `FINDING ac1999 seed missing: the live pointer lists no "${serverId}" seed; upstream ships ${upstream.iteration} (${upstream.name}). ${AC1999_AUTOSYNC_HINT}`, live: null };
  }
  const live = Math.max(p, c);
  if (live < upstream.iteration) {
    const behind = upstream.migration - (live - PATCH_ITERATION_BASE);
    return { state: 'stale', line: `FINDING ac1999 seed stale: live seed ${p} / ${c}, upstream ships ${upstream.iteration} (${upstream.name}; ${behind} migration(s) behind): fresh browsers wait for the server's push again. ${AC1999_AUTOSYNC_HINT}`, live: { portal: p, cell: c } };
  }
  if (live > upstream.iteration) {
    return { state: 'ahead', line: `ac1999 seed: live ${p} / ${c} is past upstream's newest migration (${upstream.name}): a migration was withdrawn? (not a finding)`, live: { portal: p, cell: c } };
  }
  return { state: 'current', line: `ac1999 seed: live ${p} / ${c} matches upstream ${upstream.name}`, live: { portal: p, cell: c } };
}

/** Upstream's migration file names (GitLab API, public project). */
export async function fetchUpstreamMigrations(fetchFn = fetch) {
  const url = `https://gitlab.com/api/v4/projects/${encodeURIComponent(AC1999_UPSTREAM_PROJECT)}/repository/tree?path=${encodeURIComponent(AC1999_MIGRATIONS_PATH)}&ref=main&per_page=100`;
  const r = await fetchFn(url);
  if (!r.ok) throw new Error(`GitLab ${AC1999_UPSTREAM_PROJECT} tree: HTTP ${r.status}`);
  const entries = JSON.parse(await r.text());
  if (!Array.isArray(entries)) throw new Error('GitLab tree: not a list');
  return entries.filter((e) => e.type !== 'tree' && typeof e.name === 'string').map((e) => e.name);
}

export async function fetchLivePointer(url = AC1999_POINTER_URL, fetchFn = fetch) {
  const r = await fetchFn(`${url}${url.includes('?') ? '&' : '?'}cb=${Date.now()}`);
  if (!r.ok) throw new Error(`GET ${url}: HTTP ${r.status}`);
  return JSON.parse(await r.text());
}

/**
 * The monitor's check: one line, exit code 0 (a line printed, finding or not) or 2 (could not read).
 *   node tools/lib/ac1999-seed-freshness.mjs
 */
export async function main(log = console.log, fetchFn = fetch) {
  try {
    const [names, pointer] = await Promise.all([fetchUpstreamMigrations(fetchFn), fetchLivePointer(AC1999_POINTER_URL, fetchFn)]);
    const upstream = upstreamLevelFromMigrations(names);
    if (!upstream) { log(`ac1999 seed: READ FAILED: no migrations listed under ${AC1999_MIGRATIONS_PATH}`); return 2; }
    log(seedFreshness(pointer, upstream).line);
    return 0;
  } catch (err) {
    log(`ac1999 seed: READ FAILED: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) process.exitCode = await main();
