/**
 * BUG.ac1999-seed-stale (2026-12-08): the live AC1999 server seed sat at 10007 while the AC1999
 * project shipped migrations 0008-0012. Covers the pieces that keep it fresh:
 *  - tools/lib/upload-key.ts: UPLOAD_KEY from the env, else the macOS keychain, never logged;
 *  - tools/upload-stream-set-r2.ts driven against a local fake Worker: the key goes in the header
 *    and never into the tool's output;
 *  - tools/lib/ac1999-seed-freshness.mjs: the monitor's staleness line;
 *  - tools/lib/r2-direct-upload.mjs: the refresh's default upload (wrangler@4, no Worker, no key) with an
 *    injected exec / fetch: whoami → object 404 → put → verify → pointer put → verify.
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveUploadKey, uploadKeyAvailable, UPLOAD_KEY_SETUP, type ExecFile } from '../tools/lib/upload-key.js';
import { AC1999_REFRESH_COMMAND, main as freshnessMain, seedFreshness, upstreamLevelFromMigrations } from '../tools/lib/ac1999-seed-freshness.mjs';
import { directUpload, main as directMain, putArgs, stagedKeys, type Stage } from '../tools/lib/r2-direct-upload.mjs';

const REPO = resolve(__dirname, '..');
const TSX_CLI = createRequire(join(REPO, 'package.json')).resolve('tsx/cli');
const FAKE_UPLOAD_KEY = 'k3y-0f-th3-upl0ad3r-' + 'x'.repeat(24);

describe('resolveUploadKey', () => {
  const calls: Array<{ file: string; args: readonly string[] }> = [];
  const keychain = (value: string | Error): ExecFile => (file, args) => {
    calls.push({ file, args });
    if (value instanceof Error) throw value;
    return value;
  };

  it('takes UPLOAD_KEY from the environment without touching the keychain', () => {
    calls.length = 0;
    const r = resolveUploadKey({ env: { UPLOAD_KEY: FAKE_UPLOAD_KEY }, platform: 'darwin', exec: keychain('other') });
    expect(r).toEqual({ ok: true, key: FAKE_UPLOAD_KEY, from: 'env' });
    expect(calls).toHaveLength(0);
  });

  it('falls back to the keychain item webac-upload-key / webac, trailing newline dropped', () => {
    calls.length = 0;
    const r = resolveUploadKey({ env: {}, platform: 'darwin', exec: keychain(`${FAKE_UPLOAD_KEY}\n`) });
    expect(r).toEqual({ ok: true, key: FAKE_UPLOAD_KEY, from: 'keychain' });
    expect(calls).toEqual([{ file: 'security', args: ['find-generic-password', '-s', 'webac-upload-key', '-a', 'webac', '-w'] }]);
  });

  it('without an item: a reason naming the one-time setup, holding no key', () => {
    const r = resolveUploadKey({ env: {}, platform: 'darwin', exec: keychain(new Error(`security: ${FAKE_UPLOAD_KEY} could not be found`)) });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toContain(UPLOAD_KEY_SETUP);
    expect(UPLOAD_KEY_SETUP).toBe('security add-generic-password -s webac-upload-key -a webac -w');
    expect(r.reason).not.toContain(FAKE_UPLOAD_KEY);
  });

  it('an empty item is no key; off macOS only the env counts', () => {
    expect(resolveUploadKey({ env: {}, platform: 'darwin', exec: keychain('\n') }).ok).toBe(false);
    calls.length = 0;
    const linux = resolveUploadKey({ env: {}, platform: 'linux', exec: keychain(FAKE_UPLOAD_KEY) });
    expect(linux.ok).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('uploadKeyAvailable asks the keychain for the item, never its value (no -w)', () => {
    calls.length = 0;
    expect(uploadKeyAvailable({ env: {}, platform: 'darwin', exec: keychain('attributes only') })).toBe(true);
    expect(calls[0].args).not.toContain('-w');
    expect(uploadKeyAvailable({ env: {}, platform: 'darwin', exec: keychain(new Error('none')) })).toBe(false);
    expect(uploadKeyAvailable({ env: { UPLOAD_KEY: FAKE_UPLOAD_KEY }, platform: 'linux' })).toBe(true);
  });
});

describe('upload-stream-set-r2.ts against a fake Worker', () => {
  let dir: string;
  let url: string;
  const seenKeys: string[] = [];
  const paths: string[] = [];
  const server = createServer((req: IncomingMessage, res) => {
    seenKeys.push(String(req.headers['x-upload-key']));
    paths.push(req.url ?? '');
    req.resume();
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url?.startsWith('/batch')) res.end(JSON.stringify({ written: 1, skipped: 0 }));
      else if (req.url?.startsWith('/exists')) res.end(JSON.stringify({ missing: [] }));
      else res.end('{}');
    });
  });

  beforeAll(async () => {
    dir = join(mkdtempSync(join(tmpdir(), 'acjs-upload-test-')), 'ac1999-test-set');
    mkdirSync(join(dir, 'v1/o'), { recursive: true });
    mkdirSync(join(dir, 'v1/sets'), { recursive: true });
    writeFileSync(join(dir, 'v1/o/0123456789abcdef'), new Uint8Array([1, 2, 3]));
    writeFileSync(join(dir, 'v1/sets/ac1999-test-set.json'), '{"set":"ac1999-test-set"}\n');
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });
  afterAll(() => {
    server.close();
    rmSync(resolve(dir, '..'), { recursive: true, force: true });
  });

  const run = (args: string[], env: Record<string, string | undefined>) => new Promise<{ code: number; out: string }>((done) => {
    const c = spawn(process.execPath, [TSX_CLI, join(REPO, 'tools/upload-stream-set-r2.ts'), ...args],
      { cwd: REPO, env: { ...process.env, ...env } });
    let out = '';
    c.stdout.on('data', (b) => { out += b; });
    c.stderr.on('data', (b) => { out += b; });
    c.on('close', (code) => done({ code: code ?? -1, out }));
  });

  it('sends the key as x-upload-key and never prints it', async () => {
    const r = await run([url, dir], { UPLOAD_KEY: FAKE_UPLOAD_KEY });
    expect(r.code).toBe(0);
    expect(r.out).toContain('pointer v1/sets/ac1999-test-set.json written');
    expect(r.out).toContain('key from UPLOAD_KEY');
    expect(r.out).not.toContain(FAKE_UPLOAD_KEY);
    expect(paths.some((p) => p.startsWith('/pointer'))).toBe(true);
    expect(new Set(seenKeys)).toEqual(new Set([FAKE_UPLOAD_KEY]));
  }, 60_000);

  it('--check-key reports availability without the value', async () => {
    const r = await run(['--check-key'], { UPLOAD_KEY: FAKE_UPLOAD_KEY });
    expect(r.code).toBe(0);
    expect(r.out).toContain('upload key: available');
    expect(r.out).not.toContain(FAKE_UPLOAD_KEY);
  }, 60_000);
});

describe('ac1999 seed freshness (monitor)', () => {
  const MIGS = ['0001-enchantment-durations.py', '0007-halloween-assets.py', '0012-bandit-castle.py', '0011-frore.py', 'README.md', '__init__.py'];
  const pointer = (portal: number, cell: number) => ({ serverSeeds: { ac1999: { key: 'v1/o/2f3718d9ea414b1f', iterations: { portal, cell } } } });

  it('reads upstream\'s level as 10000 + the newest migration number', () => {
    expect(upstreamLevelFromMigrations(MIGS)).toEqual({ migration: 12, name: '0012-bandit-castle.py', iteration: 10012 });
    expect(upstreamLevelFromMigrations(['README.md'])).toBeNull();
  });

  it('a live seed behind upstream is a FINDING naming the autosync that refreshes it', () => {
    const up = upstreamLevelFromMigrations(MIGS)!;
    const f = seedFreshness(pointer(10007, 10007), up);
    expect(f.state).toBe('stale');
    expect(f.line).toMatch(/^FINDING ac1999 seed stale: live seed 10007 \/ 10007, upstream ships 10012/);
    expect(f.line).toContain('5 migration(s) behind');
    expect(f.line).toContain('tools/ac1999-seed-autosync.ts');
  });

  it('current, ahead and missing', () => {
    const up = upstreamLevelFromMigrations(MIGS)!;
    expect(seedFreshness(pointer(10012, 10012), up).state).toBe('current');
    expect(seedFreshness(pointer(10012, 10012), up).line).not.toMatch(/^FINDING/);
    expect(seedFreshness(pointer(10013, 10013), up).line).not.toMatch(/^FINDING/);
    const missing = seedFreshness({ serverSeeds: {} }, up);
    expect(missing.state).toBe('missing');
    expect(missing.line).toMatch(/^FINDING ac1999 seed missing/);
  });

  it('main(): one line from GitLab + the live pointer; a read failure says so and exits 2', async () => {
    const lines: string[] = [];
    const ok = (body: unknown) => Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify(body)) });
    const fakeFetch = (u: string) => (u.includes('gitlab.com/api/v4/projects/adamplumb%2Fac1999/repository/tree')
      ? ok(MIGS.map((name) => ({ name, type: 'blob' })))
      : u.startsWith('https://dats.playwebac.com/v1/sets/ac1999-retail-world-p102-c67.json?cb=') ? ok(pointer(10007, 10007))
        : Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve('') }));
    expect(await freshnessMain((l) => lines.push(l), fakeFetch)).toBe(0);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^FINDING ac1999 seed stale/);

    lines.length = 0;
    expect(await freshnessMain((l) => lines.push(l), () => Promise.resolve({ ok: false, status: 503, text: () => Promise.resolve('') }))).toBe(2);
    expect(lines[0]).toMatch(/^ac1999 seed: READ FAILED/);
    expect(lines[0]).not.toMatch(/^FINDING/);
  });
});

describe('direct R2 upload (r2-direct-upload.mjs)', () => {
  const OBJ = 'v1/o/0123456789abcdef';
  const PTR = 'v1/sets/ac1999-test-set.json';
  const stage: Stage = { objects: [{ key: OBJ, file: '/stage/' + OBJ }], pointer: { key: PTR, file: '/stage/' + PTR } };
  const files: Record<string, Uint8Array> = { ['/stage/' + OBJ]: new Uint8Array([1, 2, 3]), ['/stage/' + PTR]: new TextEncoder().encode('{"set":"ac1999-test-set"}\n') };

  /** A fake bucket behind the CDN: wrangler puts land in it, curl reads come from it. */
  function harness(opts: { loggedIn?: boolean; existing?: Record<string, Uint8Array>; corruptOnPut?: string } = {}) {
    const bucket = new Map<string, Uint8Array>(Object.entries(opts.existing ?? {}));
    const events: string[] = [];
    const lines: string[] = [];
    const exec = (file: string, args: string[]) => {
      expect(file).toBe('npx');
      expect(args.slice(0, 2)).toEqual(['-y', 'wrangler@4']);
      if (args[2] === 'whoami') {
        events.push('whoami');
        return opts.loggedIn === false
          ? { code: 0, out: 'You are not authenticated. Please run `wrangler login`.' }
          : { code: 0, out: 'You are logged in with an OAuth Token' };
      }
      const key = args[5].slice('webac-dats/'.length);
      events.push(`put ${key}`);
      const bytes = files[args[args.indexOf('--file') + 1]];
      bucket.set(key, key === opts.corruptOnPut ? new Uint8Array([9]) : bytes);
      return { code: 0, out: '' };
    };
    const fetch = (url: string) => {
      const m = /^https:\/\/dats\.playwebac\.com\/(.+)\?cb=[0-9a-z]+$/.exec(url);
      expect(m).not.toBeNull();
      const key = m![1];
      const have = bucket.get(key);
      events.push(`get ${key} ${have ? 200 : 404}`);
      return have ? { status: 200, bytes: have } : { status: 404, bytes: new Uint8Array(0) };
    };
    return { bucket, events, lines, deps: { exec, fetch, read: (f: string) => files[f], log: (l: string) => lines.push(l) } };
  }

  it('runs whoami → object 404 → put → verify → pointer put → verify', async () => {
    const h = harness();
    const r = await directUpload(stage, h.deps);
    expect(r.ok).toBe(true);
    expect(r.written).toEqual([OBJ, PTR]);
    expect(h.events).toEqual(['whoami', `get ${OBJ} 404`, `put ${OBJ}`, `get ${OBJ} 200`, `put ${PTR}`, `get ${PTR} 200`]);
  });

  it('puts with the bucket, immutable object / 60 s pointer cache-control, --remote', () => {
    expect(putArgs(OBJ, '/s/o', 'object')).toEqual(['-y', 'wrangler@4', 'r2', 'object', 'put', `webac-dats/${OBJ}`, '--file', '/s/o',
      '--content-type', 'application/octet-stream', '--cache-control', 'public, max-age=31536000, immutable', '--remote']);
    expect(putArgs(PTR, '/s/p', 'pointer')).toEqual(['-y', 'wrangler@4', 'r2', 'object', 'put', `webac-dats/${PTR}`, '--file', '/s/p',
      '--content-type', 'application/json', '--cache-control', 'public, max-age=60', '--remote']);
  });

  it('stops before anything else when wrangler is not logged in, naming the login', async () => {
    const h = harness({ loggedIn: false });
    const r = await directUpload(stage, h.deps);
    expect(r).toMatchObject({ ok: false, step: 'whoami' });
    expect(h.events).toEqual(['whoami']);
    expect(h.lines.join('\n')).toContain('npx wrangler@4 login');
    const lines: string[] = [];
    expect(await directMain(['--whoami'], { exec: h.deps.exec, log: (l) => lines.push(l) })).toBe(1);
    expect(lines[0]).toContain('npx wrangler@4 login');
  });

  it('refuses when the object already exists with other bytes: nothing is put', async () => {
    const h = harness({ existing: { [OBJ]: new Uint8Array([7, 7]) } });
    const r = await directUpload(stage, h.deps);
    expect(r).toMatchObject({ ok: false, step: 'exists', written: [] });
    expect(h.events.filter((e) => e.startsWith('put'))).toEqual([]);
    expect(h.bucket.get(OBJ)).toEqual(new Uint8Array([7, 7]));
  });

  it('an object already there byte-identical (a run stopped before the pointer) is not written again', async () => {
    const h = harness({ existing: { [OBJ]: files['/stage/' + OBJ] } });
    const r = await directUpload(stage, h.deps);
    expect(r).toMatchObject({ ok: true, skipped: [OBJ], written: [PTR] });
    expect(h.events).toEqual(['whoami', `get ${OBJ} 200`, `put ${PTR}`, `get ${PTR} 200`]);
  });

  it('never puts the pointer when the object does not read back byte-identical', async () => {
    const h = harness({ corruptOnPut: OBJ });
    const r = await directUpload(stage, h.deps);
    expect(r).toMatchObject({ ok: false, step: 'verify', written: [OBJ] });
    expect(h.events).not.toContain(`put ${PTR}`);
    expect(h.bucket.has(PTR)).toBe(false);
    expect(h.lines.join('\n')).toContain('the pointer was NOT written');
  });

  it('a pointer that does not read back is a failure', async () => {
    const h = harness({ corruptOnPut: PTR });
    expect(await directUpload(stage, h.deps)).toMatchObject({ ok: false, step: 'pointer-verify' });
  });

  it('stagedKeys reads a publish-dats-r2 --seed-only stage (objects + exactly one pointer)', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'acjs-direct-')), 'ac1999-test-set');
    try {
      mkdirSync(join(dir, 'v1/o'), { recursive: true });
      mkdirSync(join(dir, 'v1/sets'), { recursive: true });
      writeFileSync(join(dir, OBJ), new Uint8Array([1]));
      writeFileSync(join(dir, PTR), '{}');
      expect(stagedKeys(dir)).toEqual({ objects: [{ key: OBJ, file: join(dir, OBJ) }], pointer: { key: PTR, file: join(dir, PTR) } });
      writeFileSync(join(dir, 'v1/sets/other.json'), '{}');
      expect(() => stagedKeys(dir)).toThrow(/expected one pointer/);
    } finally { rmSync(resolve(dir, '..'), { recursive: true, force: true }); }
  });

  it('the manual refresh command is the direct upload', () => {
    expect(AC1999_REFRESH_COMMAND).toBe('bash tools/ac1999-seed-refresh.sh --capture <ac1999-push-capture.json> --upload');
  });
});
