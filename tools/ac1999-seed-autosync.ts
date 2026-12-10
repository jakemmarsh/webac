/**
 * Keep the AC1999 server seed fresh without anyone at the keyboard (BUG.ac1999-seed-stale; the seed:
 * BUG.ac1999-slow-login-ddd-push; docs/ac1999-support.md, "The seed refreshes itself").
 *
 *   npx tsx tools/ac1999-seed-autosync.ts [--force] [--dry-run] [--no-upload]
 *
 * Steps (the decisions are in tools/lib/ac1999-seed-autosync.ts):
 *   0. freshness, no browser: the live pointer's seed against upstream's newest DAT migration
 *      (tools/lib/ac1999-seed-freshness.mjs). Current = exit 0, nothing else runs. --force goes on anyway.
 *   1. preflight, before any login: the keychain item exists, wrangler is logged in, disk space, the pristine
 *      1999 DATs, Playwright's Chromium. Any miss stops the run with its exact fix.
 *   2. headless Chromium on a fresh profile (deleted at the end: tools/lib/temp-profile.ts): playwebac.com →
 *      the AC1999 world's row → ONE login with the keychain item's account and password → character select.
 *      It waits for "[AC:1999] server DAT patches: N of N" and for the stored manifest at that level,
 *      captures what the browser stored (the same snippet as `ac1999-dat-seed.ts snippet`) and leaves.
 *      No character is entered or created. A refused login ends the run; it is never tried again.
 *   3. bash tools/ac1999-seed-refresh.sh --capture <file> --upload (its own checks: upstream's level, never
 *      older than the live seed, objects never overwritten, the pointer written last). --no-upload stops
 *      it before the upload.
 *   --dry-run: steps 0 and 1 (the preflight runs even when the seed is current), then what a real run would do.
 *      No keychain secret is read, no browser starts, no login.
 *
 * Credentials: the macOS keychain item `webac-ac1999-sync` (account attribute + password), read inside this
 * process at step 2 and typed into the page. They are in no argv, URL, log line, error text, screenshot,
 * trace or capture file: nothing here records the page, and every line written is redacted.
 *   One-time setup (prompts for the password; -w must be LAST):
 *     security add-generic-password -s webac-ac1999-sync -a "<account>" -U -w
 *
 * Log: ~/Library/Logs/webac/ac1999-seed-autosync.log (also printed). Lock: ~/Library/Caches/webac/ac1999-seed-autosync.lock.
 * Exit codes: 0 current (nothing to do) · 10 refreshed · 11 waiting on the server to deploy · 12 another run
 * is going · 20 needs Jake (login refused, wrangler logged out, keychain item missing) · 1 failed.
 * Daily trigger: bash tools/install-ac1999-seed-autosync.sh
 */
import { execFile } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statfsSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { CAPTURE_SNIPPET } from './lib/ac1999-seed.js';
import {
  SITE_URL, EXIT, isKeptConsoleLine, keychainItemPresent, readCredentials, runAutosync, acquireLock,
  type Credentials, type Exec, type FreshnessRead, type PageDriver,
} from './lib/ac1999-seed-autosync.js';
import { fetchLivePointer, fetchUpstreamMigrations, seedFreshness, upstreamLevelFromMigrations } from './lib/ac1999-seed-freshness.mjs';
import { wranglerLoggedIn } from './lib/r2-direct-upload.mjs';
import { createRunProfile, pidAlive, type TempProfile } from './lib/temp-profile.js';
import { SWIFTSHADER_ARGS, typeIntoLauncherField } from './lib/game-session.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
if (argv.includes('-h') || argv.includes('--help')) {
  console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0]);
  process.exit(0);
}
const unknown = argv.filter((a) => !['--force', '--dry-run', '--no-upload'].includes(a));
if (unknown.length) { console.error(`unknown argument: ${unknown[0]} (--force, --dry-run, --no-upload)`); process.exit(2); }

const LOG_FILE = join(homedir(), 'Library/Logs/webac/ac1999-seed-autosync.log');
const LOCK_FILE = join(homedir(), 'Library/Caches/webac/ac1999-seed-autosync.lock');
mkdirSync(dirname(LOG_FILE), { recursive: true });
mkdirSync(dirname(LOCK_FILE), { recursive: true });

/** One line to the terminal and the log file (already redacted by runAutosync). */
function log(line: string): void {
  const text = line.length > 400 ? `${line.slice(0, 400)}…` : line;
  console.log(text);
  try { appendFileSync(LOG_FILE, `${new Date().toISOString()} ${text}\n`); } catch { /* the terminal has it */ }
}

/** A child process with its output captured, never inherited; its argv never holds a credential. */
const exec: Exec = (file, args, opts = {}) => new Promise((done) => {
  execFile(file, [...args], { encoding: 'utf8', maxBuffer: 64 << 20, cwd: opts.cwd, env: opts.env ? { ...process.env, ...opts.env } as NodeJS.ProcessEnv : process.env },
    (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0;
      done({ code, out: `${stdout ?? ''}${stderr ?? ''}` });
    });
});

async function freshness(): Promise<FreshnessRead> {
  const [names, pointer] = await Promise.all([fetchUpstreamMigrations(), fetchLivePointer()]);
  const upstream = upstreamLevelFromMigrations(names);
  if (!upstream) throw new Error('upstream lists no migrations');
  const f = seedFreshness(pointer, upstream);
  return { state: f.state, line: f.line, liveLevel: f.live ? Math.max(f.live.portal, f.live.cell) : 0, upstreamLevel: upstream.iteration };
}

function pristineDatsPresent(): boolean {
  // The refresh script's own search: this checkout, else the main one.
  const dirs = [join(REPO, 'dat-sets/ac1999-retail')];
  try {
    const gitFile = readFileSync(join(REPO, '.git'), 'utf8'); // a worktree: "gitdir: <main>/.git/worktrees/<name>"
    const m = /^gitdir: (.*)\/\.git\/worktrees\//m.exec(gitFile);
    if (m) dirs.push(join(m[1], 'dat-sets/ac1999-retail'));
  } catch { /* the main checkout: .git is a directory */ }
  return dirs.some((d) => existsSync(join(d, 'portal.dat')) && existsSync(join(d, 'cell.dat')));
}

// ─── The real page ──────────────────────────────────────

const rowJs = (id: string): string => `[...document.querySelectorAll('.launcher-world-row')].find(r => (r.dataset.world || '').toLowerCase() === ${JSON.stringify(id.toLowerCase())})`;
/** Polls survive the era reload: an evaluate cut by a navigation reads as "not yet". */
async function evalOr<T>(page: Page, js: string, dflt: T): Promise<T> {
  try { return await page.evaluate(js) as T; } catch { return dflt; }
}
async function centerOf(page: Page, js: string): Promise<{ x: number; y: number } | null> {
  return evalOr(page, `(() => { const e = ${js}; if (!e) return null; e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return r.width && r.height ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null; })()`, null);
}

const STATUS_JS = `(() => {
  const shown = (e) => !!e && e.offsetParent !== null;
  const inner = document.getElementById('charsel-inner');
  const dialog = document.getElementById('ac-message-dialog');
  const gone = document.getElementById('disconnected-text');
  const refusal = shown(dialog) ? dialog : shown(gone) ? gone : null;
  return { atCharSelect: !!inner && inner.dataset.mode === 'select' && !refusal, refusalText: refusal ? (refusal.innerText || refusal.textContent || '(no text)') : null };
})()`;

const STORED_LEVEL_JS = `(async () => {
  const root = await navigator.storage.getDirectory();
  for await (const [name, handle] of root.entries()) {
    if (handle.kind !== 'file' || !name.startsWith('ac1999-patch__') || !name.endsWith('__manifest.datcache')) continue;
    try {
      const m = JSON.parse(await (await handle.getFile()).text());
      if (typeof m.portalIteration === 'number' && typeof m.cellIteration === 'number') return { portal: m.portalIteration, cell: m.cellIteration };
    } catch { /* mid-write: next poll */ }
  }
  return null;
})()`;

let profile: TempProfile | null = null;
let workDir: string | null = null;

async function openPage(): Promise<PageDriver> {
  profile = createRunProfile('acjs-seed-autosync-', { tool: 'ac1999-seed-autosync', quiet: true });
  // No recordVideo / recordHar / tracing and no screenshots anywhere below: nothing records the page.
  const ctx: BrowserContext = await chromium.launchPersistentContext(profile.dir, { headless: true, args: SWIFTSHADER_ARGS, viewport: { width: 1280, height: 720 } });
  profile.setCloser(() => ctx.close());
  const page = ctx.pages()[0] ?? await ctx.newPage();
  page.setDefaultTimeout(60_000);
  page.on('dialog', (d) => void d.dismiss());
  const kept: string[] = [];
  page.on('console', (m) => { const t = m.text(); if (isKeptConsoleLine(t)) kept.push(t.slice(0, 200)); });
  let left = false;
  return {
    async openLauncher() {
      await page.goto(SITE_URL, { waitUntil: 'commit', timeout: 120_000 });
      const deadline = Date.now() + 240_000;
      while (Date.now() < deadline) {
        if (await evalOr(page, `!!document.querySelector('.launcher-world-row') && !!document.querySelector('input.launcher-account')`, false)) return true;
        await page.waitForTimeout(1000);
      }
      return false;
    },
    async selectWorld(id) {
      const state = await evalOr<'ok' | 'not-listed' | 'blocked'>(page, `(() => { const r = ${rowJs(id)}; return !r ? 'not-listed' : r.dataset.blocked === 'true' ? 'blocked' : 'ok'; })()`, 'not-listed');
      if (state !== 'ok') return state;
      const at = await centerOf(page, rowJs(id));
      if (!at) return 'not-selected';
      await page.mouse.click(at.x, at.y);
      await page.waitForTimeout(800);
      // Only this row may be the selected one: the credentials must never go to another world.
      const only = await evalOr(page, `(() => { const sel = [...document.querySelectorAll('.launcher-world-row[aria-selected="true"]')]; return sel.length === 1 && sel[0] === ${rowJs(id)}; })()`, false);
      return only && new URL(page.url()).origin === new URL(SITE_URL).origin ? 'selected' : 'not-selected';
    },
    async submitLogin(creds: Credentials) {
      // Mouse and keyboard, as a player: click each field, empty it, type. Playwright's errors can quote
      // what was typed, so anything thrown here is replaced by a message with no value in it.
      try {
        const acct = await centerOf(page, `document.querySelector('input.launcher-account')`);
        const pass = await centerOf(page, `document.querySelector('input.launcher-password')`);
        const enter = await centerOf(page, `document.querySelector('.launcher-enter')`);
        if (!acct || !pass || !enter) throw new Error('fields');
        await typeIntoLauncherField(page, 'input.launcher-account', acct.x, acct.y, creds.account);
        await typeIntoLauncherField(page, 'input.launcher-password', pass.x, pass.y, creds.password);
        await page.mouse.click(enter.x, enter.y);
      } catch {
        throw new Error('could not fill the launcher\'s login fields and press ENTER');
      }
    },
    status: () => evalOr(page, STATUS_JS, { atCharSelect: false, refusalText: null }),
    consoleLines: () => kept,
    storedLevel: () => evalOr(page, STORED_LEVEL_JS, null),
    capture: () => page.evaluate(CAPTURE_SNIPPET),
    async leave() {
      if (left) return;
      left = true;
      // Leaving the page closes its socket the way closing a tab does (the bridge then ends the server
      // session); then the browser, then the profile.
      await page.goto('about:blank', { timeout: 15_000 }).catch(() => {});
      await page.waitForTimeout(2000).catch(() => {});
      await profile?.dispose();
    },
    sleep: (ms) => page.waitForTimeout(ms).then(() => undefined, () => new Promise((r) => setTimeout(r, ms))),
    now: () => Date.now(),
  };
}

const code = await runAutosync({ force: argv.includes('--force'), dryRun: argv.includes('--dry-run'), upload: !argv.includes('--no-upload') }, {
  log,
  lock: () => acquireLock(LOCK_FILE, process.pid, {
    createExclusive: (p, c) => { try { writeFileSync(p, c, { flag: 'wx' }); return true; } catch { return false; } },
    read: (p) => { try { return readFileSync(p, 'utf8'); } catch { return null; } },
    remove: (p) => { try { unlinkSync(p); } catch { /* gone */ } },
  }, pidAlive),
  freshness,
  preflight: {
    keychainPresent: () => keychainItemPresent(exec),
    wranglerLoggedIn: () => wranglerLoggedIn((file: string, args: string[]) => exec(file, args)),
    freeBytes: () => { try { const s = statfsSync(tmpdir()); return Number(s.bavail) * Number(s.bsize); } catch { return null; } },
    pristineDatsPresent,
    chromiumPresent: () => { try { return existsSync(chromium.executablePath()); } catch { return false; } },
  },
  readCredentials: () => readCredentials(exec),
  openPage,
  writeCapture: (text) => {
    workDir = mkdtempSync(join(tmpdir(), 'acjs-seedcap-'));
    const file = join(workDir, 'ac1999-push-capture.json');
    writeFileSync(file, text);
    return file;
  },
  // AC1999_SEED_KEEP_ACK=1: an unattended run leaves tools/monitor/ac1999-seed-ack (and so the checkout) alone.
  refresh: (args) => exec('bash', [join(REPO, 'tools/ac1999-seed-refresh.sh'), ...args], { cwd: REPO, env: { AC1999_SEED_KEEP_ACK: '1' } }),
  cleanup: () => { if (workDir) rmSync(workDir, { recursive: true, force: true }); },
});
await (profile as TempProfile | null)?.dispose();
log(`exit ${code} (${Object.entries(EXIT).find(([, v]) => v === code)?.[0] ?? '?'})`);
process.exit(code);
