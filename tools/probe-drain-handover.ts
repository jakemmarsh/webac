/**
 * probe-drain-handover — the planned bridge handover (OPS.bridge-planned-handover), live,
 * the way a deploy runs it on the AWS host: two bridges on one machine behind a
 * switchable front door (nginx's role), the old one SIGTERMed while a character
 * stands in the world.
 *
 * Steps: bridge A + the front door → URL login, in world → bridge B starts with the
 * same secret, the front door sends new connections to B → SIGTERM A (it drains)
 * → expect the page's handover line, B's handover_adopted, A empty, and the
 * character still in the world (no ServerDied, no resume, no "Session ended").
 *
 *   AC_URL='http://localhost:<vite>/?ace&agent&bridge=x&account=…&password=…' \
 *   PROBE_TARGET='127.0.0.1 9000 9001' [BRIDGE_ERA=…] npx tsx tools/probe-drain-handover.ts [--gpu]
 *
 * PROBE_MACRO=1 starts a plain macro (fight what's in 20 m, peace when idle) before the drain, through the agent
 * API's routineStart: the macro's yield (RoutineEngine.serverSwitchStep) is what lets a fighting character find the
 * safe moment. Stand near monsters (e.g. @create a few drudges) to see it wait for the lull; the page's handover line
 * then says "the macro held N s for it", and the RESULT line adds macro_yielded=… from the macro's recent History.
 *
 * PROBE_DRAIN_SECONDS=200 PROBE_STANCE=1 checks the last chance (BUG.handover-hard-cut-in-combat): the character holds
 * a melee stance, so no safe moment comes, and the page moves 60-150 s before A's cut (reason last_chance).
 * PROBE_STANCE names another stance (magic, missile) for a character that holds a wand or a bow.
 *
 * PROBE_FIGHT='<admin command>;…' keeps a real fight going instead (with PROBE_MACRO=1, an admin account, away from
 * towns): the first command every 12 s (a spawn, e.g. '@create 23565'), the others once at the start (a teleport,
 * '@neversaydie on'). It prints the fight's events around the swap, and '@smite all' ends it.
 *
 * bridge=x in AC_URL is rewritten to the front door. Logs: $OUT (default /tmp).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, connect, type Socket } from 'node:net';
import { createWriteStream } from 'node:fs';
import { adminCommand, openSession, gameUrl, inWorld, waitForWorld, sessionArgs } from './lib/game-session.js';

const FRONT = Number(process.env.FRONT_PORT ?? 9592);
const A_PORT = Number(process.env.A_PORT ?? 9590);
const B_PORT = Number(process.env.B_PORT ?? 9591);
const TARGET = (process.env.PROBE_TARGET ?? '127.0.0.1 9000 9001').split(' ');
const SECRET = process.env.BRIDGE_HANDOVER_SECRET ?? 'probe-drain-handover-secret-0123456789abcdef';
const OUT = process.env.OUT ?? '/tmp';
/** BUG.handover-window-send-dropped: hold B's frames this long and say chat lines through the window. */
const WINDOW_MS = Number(process.env.PROBE_WINDOW_MS ?? 0);
/** A's drain. The adoption is waited for this long when the stance holds it back. */
const DRAIN_SECONDS = Number(process.env.PROBE_DRAIN_SECONDS ?? 600);
const STANCE_MODE = process.env.PROBE_STANCE === '1' ? 'melee' : process.env.PROBE_STANCE ?? '';
const FIGHT = (process.env.PROBE_FIGHT ?? '').split(';').map((c) => c.trim()).filter(Boolean);
const STANCE = STANCE_MODE !== '' || FIGHT.length > 0;
/** ms between the chat lines (the AC1999 server mutes a fast talker: use 1500 there). */
const SAY_MS = Number(process.env.PROBE_SAY_MS ?? 300);

let frontTarget = A_PORT;
/** nginx's role: each new TCP connection goes to the current target; open ones stay where they are. */
const front = createServer((c: Socket) => {
  const u = connect(frontTarget, '127.0.0.1');
  // PROBE_WINDOW_MS widens the handover's no-socket window: B's frames (its `adopted` among them) reach the page late.
  const late = frontTarget === B_PORT ? WINDOW_MS : 0;
  c.pipe(u);
  if (late > 0) u.on('data', (d) => { setTimeout(() => { if (!c.destroyed) c.write(d); }, late); }); else u.pipe(c);
  const end = () => { c.destroy(); u.destroy(); };
  c.on('error', end); u.on('error', end); c.on('close', end); u.on('close', end);
});

function bridge(port: number, name: string): { proc: ChildProcess; lines: string[] } {
  const lines: string[] = [];
  const log = createWriteStream(`${OUT}/drain-handover-${name}.log`);
  // node itself (not npx), so SIGTERM reaches the bridge and starts its drain.
  const proc = spawn(process.execPath, ['--import', 'tsx', 'services/ws-tcp-bridge/src/bridge.ts', String(port), ...TARGET], {
    env: { ...process.env, BRIDGE_HANDOVER_SECRET: SECRET, BRIDGE_DRAIN_SECONDS: String(DRAIN_SECONDS) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const take = (b: Buffer) => { for (const l of b.toString().split('\n')) if (l.trim()) { lines.push(l); log.write(`${l}\n`); } };
  proc.stdout!.on('data', take); proc.stderr!.on('data', take);
  return { proc, lines };
}
const until = async (pred: () => boolean, ms: number): Promise<boolean> => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (pred()) return true; await new Promise((r) => setTimeout(r, 250)); }
  return pred();
};

async function main(): Promise<void> {
  await new Promise<void>((r) => front.listen(FRONT, '127.0.0.1', () => r()));
  const a = bridge(A_PORT, 'A');
  if (!(await until(() => a.lines.some((l) => l.includes('bridge_listening')), 20_000))) throw new Error('bridge A did not start');
  if (process.env.AC_URL) process.env.AC_URL = process.env.AC_URL.replace(/bridge=[^&]*/, `bridge=ws://localhost:${FRONT}`);
  const { browser, page } = await openSession({ ...sessionArgs() });
  const console_: string[] = [];
  page.on('console', (m) => { const t = m.text(); if (/handover|ServerDied|Session ended|reconnecting|Disconnected|draining|\[AC:NET\]/i.test(t)) { console_.push(t); console.log(`  [page] ${t.slice(0, 200)}`); } });
  let b: ReturnType<typeof bridge> | null = null;
  let spawner: ReturnType<typeof setInterval> | null = null;
  try {
    await page.goto(gameUrl({ cb: 'drain-handover' }), { waitUntil: 'load' });
    if (!(await waitForWorld(page, { timeoutMs: 240_000 }))) throw new Error('never entered the world');
    console.log('in world through bridge A; starting bridge B');
    await page.waitForTimeout(5000);
    if (FIGHT.length) {
      for (const c of FIGHT.slice(1)) { await adminCommand(page, c); await page.waitForTimeout(c.startsWith('@tele') ? 12_000 : 1500); }
      const spawn = () => { void adminCommand(page, FIGHT[0]!).catch(() => {}); };
      spawn();
      spawner = setInterval(spawn, 12_000);
      await page.waitForTimeout(3000);
    }
    if (process.env.PROBE_MACRO === '1') {
      const started = await page.evaluate(() => {
        const ag = (window as unknown as { __acAgent?: { routineStart?: (p: unknown) => { message: string } } }).__acAgent;
        return ag?.routineStart?.({
          name: 'Probe macro', modules: { vitals: true, combat: true, looting: false, navigation: false, buffs: false, inventory: false },
          initialState: 'Default', states: [{ name: 'Default', rules: [] }], loot: [], buffSets: [], routes: [],
          macro: true, settings: { AttackDistance: 20, EnableLooting: false, EnableBuffing: false, IdlePeaceMode: true },
        })?.message ?? 'no agent API (add &agent to AC_URL)';
      });
      console.log(`macro: ${started}`);
      await page.waitForTimeout(5000);
    }
    if (STANCE_MODE) {
      const said = await page.evaluate((mode) => {
        const ag = (window as unknown as { __acAgent?: { combatMode?: (m: string) => { message: string } } }).__acAgent;
        return ag?.combatMode?.(mode)?.message ?? 'no agent API (add &agent to AC_URL)';
      }, STANCE_MODE);
      console.log(`stance: ${said}`);
      await page.waitForTimeout(3000);
    }
    b = bridge(B_PORT, 'B');
    if (!(await until(() => b!.lines.some((l) => l.includes('bridge_listening')), 20_000))) throw new Error('bridge B did not start');
    frontTarget = B_PORT;
    const t0 = Date.now();
    console.log('front door → B; SIGTERM bridge A');
    if (WINDOW_MS > 0) {
      await page.evaluate((sayMs) => {
        const w = window as unknown as { __hw: { sent: string[]; held: string[] }; __aceConnection?: { handoverRun?: { holding?: boolean } }; acDebug: { sendChat(t: string): void } };
        w.__hw = { sent: [], held: [] };
        let n = 0;
        const id = setInterval(() => {
          const holding = !!w.__aceConnection?.handoverRun?.holding;
          const tag = `hw${++n}x${holding ? 'H' : 'o'}`;
          w.acDebug.sendChat(tag); w.__hw.sent.push(tag); if (holding) w.__hw.held.push(tag);
          if (n >= Math.ceil(13_200 / sayMs)) clearInterval(id);
        }, sayMs);
      }, SAY_MS);
    }
    a.proc.kill('SIGTERM');
    const adopted = await until(() => b!.lines.some((l) => l.includes('handover_adopted')), STANCE ? (DRAIN_SECONDS + 15) * 1000 : 60_000);
    const ms = Date.now() - t0;
    const swapAt = Date.now();
    await page.waitForTimeout(FIGHT.length ? 15_000 : 5000);
    if (FIGHT.length) {
      const ev = await page.evaluate(() => {
        const ag = (window as unknown as { __acAgent?: { events?: (n: number) => Array<{ type: string; text: string; at?: number; t?: number }> } }).__acAgent;
        return (ag?.events?.(0) ?? []).slice(-60);
      });
      console.log(`fight events up to 15 s after the swap (swap seen ${new Date(swapAt).toISOString()}):`);
      for (const e of ev) console.log(`  ${JSON.stringify(e).slice(0, 200)}`);
    }
    const broke = console_.some((l) => /ServerDied|Session ended|reconnecting in/i.test(l));
    const still = await inWorld(page).catch(() => false);
    const adoptedLine = b.lines.find((l) => l.includes('handover_adopted')) ?? '';
    console.log(`adopted line: ${adoptedLine.slice(0, 220)}`);
    const yielded = process.env.PROBE_MACRO === '1'
      ? await page.evaluate(() => {
        const ag = (window as unknown as { __acAgent?: { routineStatus?: () => { last: string[] } } }).__acAgent;
        return (ag?.routineStatus?.().last ?? []).filter((l) => /server switch/.test(l)).join(' | ') || 'none';
      }).catch(() => 'unknown')
      : null;
    if (WINDOW_MS > 0) {
      await page.waitForTimeout(22_000);
      const w = await page.evaluate(`(() => {
        const g = window; const ev = g.__acAgent.events(0); const text = ev.filter((e) => e.type === 'chat').map((e) => e.text).join(' | ');
        const count = (t) => (text.match(new RegExp(t + '(?![0-9A-Za-z])', 'g')) || []).length;
        const d = g.__aceConnection && g.__aceConnection.getDiagnostics ? g.__aceConnection.getDiagnostics() : {};
        return { sent: g.__hw.sent.length, held: g.__hw.sent.filter((t, i) => count(t) === 0), shown: g.__hw.sent.map(count), txUnacked: d.txUnacked ?? null, sample: text.slice(-160) };
      })()`) as { sent: number; held: string[]; shown: number[]; txUnacked: number | null; sample: string };
      const missing = w.shown.filter((n) => n === 0).length; const twice = w.shown.filter((n) => n > 1).length;
      console.log(`WINDOW sent=${w.sent} missing=${missing} [${w.held.join(' ')}] more_than_once=${twice} txUnacked=${w.txUnacked} tail=${JSON.stringify(w.sample)}`);
    }
    console.log(`RESULT handover_adopted=${adopted} after_sigterm_ms=${ms} session_broke=${broke} still_in_world=${still}${yielded !== null ? ` macro_yielded="${yielded}"` : ''}`);
    process.exitCode = adopted && !broke && still ? 0 : 1;
  } finally {
    if (spawner) clearInterval(spawner);
    if (FIGHT.length) { await adminCommand(page, '@smite all').catch(() => {}); await page.waitForTimeout(2000).catch(() => {}); }
    await browser.close();
    a.proc.kill('SIGKILL');
    b?.proc.kill('SIGTERM');
    front.close();
  }
}

await main();
