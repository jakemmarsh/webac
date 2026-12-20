/**
 * probe-forced-position — does a server's forced position (ObjectForcePosition
 * stamp advanced, no PlayerTeleport) show the portal-space tunnel?
 * Retail: no (BlipPlayer @ 0x00453940); a real teleport does (the @teleloc
 * that sets each spot up). BUG.forced-position-tunnel-in-buildings.
 *
 * For each spot: @teleloc there (a real teleport: tunnel expected), then
 * acDebug.forceOwnPosition a short hop away and watch 5 s for the tunnel.
 *
 *   AC_BASE=http://localhost:5391/ AC_ACCOUNT=<admin> AC_PASSWORD=<…> \
 *     npx tsx tools/probe-forced-position.ts
 * Env: SPOTS = "name|cell|x y z|qw qx qy qz|hopCell|hx hy hz;…" (defaults:
 * a Holtburg building room, a hop inside it; outdoors in Holtburg; outdoors
 * into the building; a dungeon cell). SHOT_DIR saves a frame 1 s after each hop.
 */
import { enterWorld, adminCommand } from './lib/game-session.js';

const DEFAULT_SPOTS = [
  'building room, hop inside|0xA9B40100|84.1 131.5 66.005|1 0 0 0|0xA9B40100|85.6 131.5 66.005',
  'building room, hop to another room|0xA9B40100|84.1 131.5 66.005|1 0 0 0|0xA9B40105|78.1 136.9 69.505',
  'outdoors, hop outdoors|0xA9B40019|84 7 94.005|1 0 0 0|0xA9B40019|86 7 94.005',
  'outdoors, hop into the building|0xA9B40019|84 7 94.005|1 0 0 0|0xA9B40100|84.1 131.5 66.005',
  'dungeon, hop inside|0x00070176|120 -57.5 0.005|1 0 0 0|0x00070176|120 -56 0.005',
].join(';');

async function main(): Promise<void> {
  const spots = (process.env.SPOTS ?? DEFAULT_SPOTS).split(';').map((s) => s.split('|'));
  console.log('CONFIG', JSON.stringify({ spots: spots.map((s) => s[0]) }));
  const s = await enterWorld({ cb: 'forced-pos', createCharacter: 'Bowprobe' } as never);
  const { page } = s;
  const t0 = Date.now();
  const lines: string[] = [];
  page.on('console', (m) => { const x = m.text(); if (/LoginComplete|Portal Space|PlayerTeleport|correction|blip|snap|context change|Forced position/i.test(x)) { lines.push(x); console.log(`  [${((Date.now() - t0) / 1000).toFixed(1)}s] ${x.slice(0, 170)}`); } });
  await page.waitForTimeout(5000);
  const state = (): Promise<string> => page.evaluate(`(() => { const d = window.acDebug; const c = d.collisionState?.(); const t = d.teleportState?.(); return JSON.stringify({ cell: c?.cellId?.toString(16), x: Math.round((c?.serverFrame?.x ?? 0) * 10) / 10, y: Math.round((c?.serverFrame?.y ?? 0) * 10) / 10, z: Math.round((c?.serverFrame?.z ?? 0) * 10) / 10, held: c?.bodyHeld, tp: t }); })()`) as Promise<string>;
  for (const [name, cell, pos, quat, hopCell, hop] of spots) {
    console.log(`SPOT ${name}`);
    await adminCommand(page, `@teleloc ${cell} [${pos}] ${quat}`);
    await page.waitForTimeout(9000);
    console.log('  at', await state());
    const mark = lines.length;
    const [x, y, z] = hop.split(' ').map(Number);
    const r = await page.evaluate(`window.acDebug.forceOwnPosition({ cell: ${hopCell}, x: ${x}, y: ${y}, z: ${z} })`);
    console.log('  forced', JSON.stringify(r));
    let tunnel = false;
    for (let i = 0; i < 10; i++) {
      await page.waitForTimeout(500);
      const vis = await page.evaluate(`(() => { const t = window.acDebug.teleportState?.(); return JSON.stringify(t); })()`);
      if (i === 1 && process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/${name.replace(/[^a-z]+/gi, '-')}.png` });
      if (i === 0 || i === 3) console.log('  tp', String(vis).slice(0, 260));
    }
    tunnel = lines.slice(mark).some((l) => /Portal Space|LoginComplete/i.test(l));
    console.log(`  after`, await state());
    // MOVE_AFTER=1: can the body leave the spot? (BUG.forced-position-embedded-body: a body sunk in a stair tread could not.)
    if (process.env.MOVE_AFTER === '1') for (const k of ['KeyW', 'KeyS', 'KeyQ', 'KeyE']) { await page.keyboard.down(k); await page.waitForTimeout(1500); await page.keyboard.up(k); await page.waitForTimeout(400); console.log(`  ${k} 1.5 s →`, (await state()).slice(0, 60)); }
    console.log(`RESULT ${name}: ${tunnel ? 'TUNNEL / LoginComplete seen' : 'no tunnel'}`);
  }
  await s.browser.close();
}

main().catch((e) => { console.error(e); process.exit(1); });
