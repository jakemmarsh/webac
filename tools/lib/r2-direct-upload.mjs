/**
 * Upload a small staged set (a few v1/o objects + the pointer) to the webac-dats bucket directly
 * with wrangler@4 and Jake's wrangler OAuth login, no uploader Worker and no UPLOAD_KEY
 * (BUG.ac1999-seed-stale, 2026-12-08: the live AC1999 seed was refreshed this way by hand).
 * The Worker path (tools/upload-stream-set-r2.ts) stays for large sets.
 *
 * Order, each step stopping the run on failure:
 *   0. `npx wrangler@4 whoami` must say "logged in", else stop with the login command;
 *   1. every staged v1/o object 404s through the CDN (cache-busting query): an object is never
 *      overwritten. One that is there already and byte-identical (a previous run that stopped before
 *      the pointer) is skipped; one that differs stops the run;
 *   2. `wrangler r2 object put` each new object (immutable cache-control, octet-stream);
 *   3. each object read back through the CDN, byte-identical, BEFORE the pointer is written;
 *   4. the pointer v1/sets/<set>.json put LAST (max-age=60, application/json);
 *   5. the pointer read back through the CDN, byte-identical.
 * Reads go through curl, not node/python HTTP clients (python urllib gets 403 from Cloudflare).
 *
 *   node tools/lib/r2-direct-upload.mjs <stage dir>    (the dir holds v1/o/<hash>… and v1/sets/<set>.json)
 *   node tools/lib/r2-direct-upload.mjs --whoami       exit 0 when wrangler@4 is logged in, else 1 naming the login
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const R2_BUCKET = 'webac-dats';
export const CDN_BASE = 'https://dats.playwebac.com';
export const WRANGLER = ['-y', 'wrangler@4'];
export const LOGIN_COMMAND = 'npx wrangler@4 login';
export const OBJECT_CACHE_CONTROL = 'public, max-age=31536000, immutable';
export const POINTER_CACHE_CONTROL = 'public, max-age=60';

/** The wrangler argv (after `npx`) that puts one key. */
export function putArgs(key, file, kind) {
  const object = kind === 'object';
  return [...WRANGLER, 'r2', 'object', 'put', `${R2_BUCKET}/${key}`, '--file', file,
    '--content-type', object ? 'application/octet-stream' : 'application/json',
    '--cache-control', object ? OBJECT_CACHE_CONTROL : POINTER_CACHE_CONTROL, '--remote'];
}

/** The staged keys: objects (v1/o/<16 hex>) and exactly one pointer (v1/sets/<set>.json). */
export function stagedKeys(stageDir, readdir = readdirSync) {
  const objects = readdir(join(stageDir, 'v1/o')).filter((h) => /^[0-9a-f]{16}$/.test(h)).sort()
    .map((h) => ({ key: `v1/o/${h}`, file: join(stageDir, 'v1/o', h) }));
  const pointers = readdir(join(stageDir, 'v1/sets')).filter((n) => n.endsWith('.json'));
  if (pointers.length !== 1) throw new Error(`${stageDir}/v1/sets: expected one pointer, found ${pointers.length}`);
  return { objects, pointer: { key: `v1/sets/${pointers[0]}`, file: join(stageDir, 'v1/sets', pointers[0]) } };
}

const cbUrl = (key) => `${CDN_BASE}/${key}?cb=${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
const same = (a, b) => a.length === b.length && Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;

/** Default exec: run a command, capture its output. */
export function defaultExec(file, args) {
  const r = spawnSync(file, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  return { code: r.status ?? -1, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

/** Default fetch: curl to a temp file, { status, bytes }. */
export function curlFetch(url) {
  const dir = mkdtempSync(join(tmpdir(), 'acjs-r2-get-'));
  try {
    const out = join(dir, 'body');
    const r = spawnSync('curl', ['-sS', '-o', out, '-w', '%{http_code}', url], { encoding: 'utf8' });
    const status = Number(r.stdout);
    if (r.status !== 0 || !status) throw new Error(`curl ${url}: ${(r.stderr || '').trim() || `exit ${r.status}`}`);
    let bytes = new Uint8Array(0);
    try { bytes = readFileSync(out); } catch { /* no body */ }
    return { status, bytes };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/**
 * Run the upload. deps: exec(file, args) → { code, out }; fetch(url) → { status, bytes };
 * read(file) → bytes; log(line). Returns { ok, step, written, skipped, message }.
 */
export async function directUpload(stage, deps = {}) {
  const exec = deps.exec ?? defaultExec;
  const fetchBytes = deps.fetch ?? curlFetch;
  const read = deps.read ?? ((f) => readFileSync(f));
  const log = deps.log ?? console.log;
  const fail = (step, message) => { log(`STOPPED (${step}): ${message}`); return { ok: false, step, written: [], skipped: [], message }; };

  if (!(await wranglerLoggedIn(exec))) return fail('whoami', `wrangler is not logged in to Cloudflare. Run: ${LOGIN_COMMAND}`);
  log('wrangler: logged in');

  const fresh = [];
  const skipped = [];
  for (const o of stage.objects) {
    const want = await read(o.file);
    const r = await fetchBytes(cbUrl(o.key));
    if (r.status === 404) { fresh.push({ ...o, want }); continue; }
    if (r.status === 200 && same(r.bytes, want)) { log(`${o.key}: already in the bucket, byte-identical (not written again)`); skipped.push(o.key); continue; }
    return fail('exists', `${o.key} answers HTTP ${r.status}${r.status === 200 ? ' with different bytes' : ''}; an object is never overwritten`);
  }

  const written = [];
  for (const o of fresh) {
    const r = await exec('npx', putArgs(o.key, o.file, 'object'));
    if (r.code !== 0) return { ...fail('put', `wrangler put ${o.key} failed (exit ${r.code}): ${r.out.trim().split('\n').slice(-3).join(' | ')}`), written };
    written.push(o.key);
    log(`${o.key}: put (${o.want.length} bytes)`);
  }
  for (const o of fresh) {
    const r = await fetchBytes(cbUrl(o.key));
    if (r.status !== 200 || !same(r.bytes, o.want)) {
      return { ...fail('verify', `${o.key} through the CDN: HTTP ${r.status}, ${r.bytes.length} bytes, not the staged ${o.want.length}; the pointer was NOT written`), written };
    }
    log(`${o.key}: verified through the CDN`);
  }

  const wantPointer = await read(stage.pointer.file);
  const p = await exec('npx', putArgs(stage.pointer.key, stage.pointer.file, 'pointer'));
  if (p.code !== 0) return { ...fail('pointer-put', `wrangler put ${stage.pointer.key} failed (exit ${p.code}): ${p.out.trim().split('\n').slice(-3).join(' | ')}`), written };
  written.push(stage.pointer.key);
  log(`${stage.pointer.key}: put`);
  const pr = await fetchBytes(cbUrl(stage.pointer.key));
  if (pr.status !== 200 || !same(pr.bytes, wantPointer)) {
    return { ...fail('pointer-verify', `${stage.pointer.key} through the CDN: HTTP ${pr.status}, not the staged pointer`), written };
  }
  log(`${stage.pointer.key}: verified through the CDN (live)`);
  return { ok: true, step: 'done', written, skipped, message: 'uploaded' };
}

/** Is wrangler@4 logged in? (the same check directUpload starts with) */
export async function wranglerLoggedIn(exec = defaultExec) {
  const who = await exec('npx', [...WRANGLER, 'whoami']);
  return who.code === 0 && /You are logged in/i.test(who.out);
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const log = deps.log ?? console.log;
  if (argv[0] === '--whoami') {
    const ok = await wranglerLoggedIn(deps.exec);
    log(ok ? 'wrangler: logged in' : `wrangler is not logged in to Cloudflare. Run: ${LOGIN_COMMAND}`);
    return ok ? 0 : 1;
  }
  const [stageDir] = argv;
  if (!stageDir) { log('usage: node tools/lib/r2-direct-upload.mjs [--whoami | <stage dir>]'); return 2; }
  const r = await directUpload(stagedKeys(stageDir, deps.readdir), deps);
  return r.ok ? 0 : 1;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exitCode = await main();
