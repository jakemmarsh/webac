/**
 * probe-portal-walk-through — walk straight through a walk-in portal, many
 * times, and count the passes the server did not teleport (prod
 * portal_use_failed trigger=walk_in with sentReached=true, 2026-12-20: Town
 * Network's Lin Portal, wcid 42844 at 0x00070176 [120 -53.43], body 0.03 m
 * from the centre, out the far side, no teleport and no refusal).
 *
 * Each pass: @teleloc to START, hold W (run, or walk with Shift) for HOLD_MS,
 * then read the landblock. Still in the start landblock = a miss.
 *
 * Usage (own admin account):
 *   AC_BASE=http://localhost:5391/ AC_ACCOUNT=bowprobe1 AC_PASSWORD=bowprobe1 \
 *     npx tsx tools/probe-portal-walk-through.ts [passes]   (default 10)
 * TUNNEL_FAIL=1 forces the portal-space renderer to fail (dev-only acDebug.failPortalTunnel), WAIT_MS (7000) is
 * the wait between the @teleloc and W down.
 * Env: CELL (default 0x00070176), START ("120 -57.5 0.005"), QUAT ("1 0 0 0",
 * facing north), HOLD_MS (2500), WALK=1 (hold Shift), STALL_MS (block the
 * page's main thread this long 300 ms into the pass, as a slow machine would).
 */
import { enterWorld, adminCommand } from './lib/game-session.js';

async function main(): Promise<void> {
  const passes = Number(process.argv[2] ?? 10);
  const cell = process.env.CELL ?? '0x00070176';
  const start = process.env.START ?? '120 -57.5 0.005';
  const quat = process.env.QUAT ?? '1 0 0 0';
  const holdMs = Number(process.env.HOLD_MS ?? 2500);
  const walk = process.env.WALK === '1';
  const stallMs = Number(process.env.STALL_MS ?? 0);
  console.log('CONFIG', JSON.stringify({ passes, cell, start, quat, holdMs, walk, stallMs }));
  const s = await enterWorld({ cb: 'portal-walk', createCharacter: 'Bowprobe' } as never);
  const { page } = s;
  const t0 = Date.now();
  page.on('console', (m) => { const x = m.text(); if (/LoginComplete|Hidden|[Tt]eleport|portal space|PlayerTeleport|ForcePos|f751|blip/i.test(x)) console.log(`  [${((Date.now() - t0) / 1000).toFixed(1)}s] ${x.slice(0, 160)}`); });
  await page.waitForTimeout(5000);
  const where = (): Promise<unknown> => page.evaluate(`(() => { const d = window.acDebug; return { cell: (d.currentCell?.() ?? d.playerCell?.()), cs: d.collisionState?.() }; })()`);
  const cellOf = (w: unknown): string => { const c = (w as { cs?: { cellId?: number } }).cs?.cellId; return typeof c === "number" ? c.toString(16).padStart(8, "0") : String(c); };
  if (process.env.TUNNEL_FAIL === '1') console.log('tunnelFail', await page.evaluate('window.acDebug.failPortalTunnel(true)'));
  let missed = 0;
  for (let i = 0; i < passes; i++) {
    await adminCommand(page, `@teleloc ${cell} [${start}] ${quat}`);
    await page.waitForTimeout(Number(process.env.WAIT_MS ?? 7000));
    const before = await where();
    if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/pass${i + 1}-before.png` });
    if (walk) await page.keyboard.down('ShiftLeft');
    console.log(`  [${((Date.now() - t0) / 1000).toFixed(1)}s] W down`);
    await page.keyboard.down('KeyW');
    if (stallMs > 0) {
      await page.waitForTimeout(300);
      await page.evaluate(`(() => { const t = performance.now(); while (performance.now() - t < ${stallMs}) { /* block */ } })()`);
      await page.waitForTimeout(Math.max(0, holdMs - 300 - stallMs));
    } else {
      for (let w = 0; w < holdMs; w += 500) {
        await page.waitForTimeout(500);
        const st = await page.evaluate('(() => { const c = window.acDebug.collisionState(); return [c.cellId.toString(16), Math.round(c.serverFrame.y * 100) / 100, c.bodyHeld]; })()').catch(() => null);
        console.log(`  [${((Date.now() - t0) / 1000).toFixed(1)}s] pos ${JSON.stringify(st)}`);
      }
    }
    await page.keyboard.up('KeyW');
    if (walk) await page.keyboard.up('ShiftLeft');
    await page.waitForTimeout(6000);
    const after = await where();
    if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/pass${i + 1}-after.png` });
    const yOf = (w: unknown): number => Math.round(((w as { cs?: { serverFrame?: { y?: number } } }).cs?.serverFrame?.y ?? NaN) * 100) / 100;
    const same = cellOf(before).slice(0, -4) === cellOf(after).slice(0, -4);
    if (same) missed++;
    console.log(`pass ${i + 1}: ${same ? 'MISS (no teleport)' : 'teleported'} before=${cellOf(before)} after=${cellOf(after)}`, same ? `y ${yOf(before)} -> ${yOf(after)}` : '');
  }
  console.log(`RESULT missed ${missed} of ${passes}`);
  await s.browser.close();
}

main().catch((e) => { console.error(e); process.exit(1); });
