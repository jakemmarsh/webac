import { enterWorld, adminCommand } from './lib/game-session.ts';
const { browser, page } = await enterWorld({ gpu: true, createCharacter: process.env.CH ?? 'Finishprobe' });
const ev = <T>(js: string) => page.evaluate(js) as Promise<T>; const W = (ms: number) => page.waitForTimeout(ms);
page.on('pageerror', (e) => console.log('ERR', String(e).slice(0, 200)));
const st = () => ev<string>(`(() => { const ac = window.__ac, m = ac.serverObjectManager.animatedObjects.get(ac.charGuid).motionManager; return 'style ' + (m.currentStyleId & 0xffff).toString(16) + ' sub ' + (m.currentStance & 0xffff).toString(16) + ' chainPlaying ' + m.playingAction + ' queued ' + m.actionQueue.length + ' missed ' + m._animationMissed; })()`);
try {
 await W(3000);
 if (process.env.CAST) { await adminCommand(page, '@addspell 1160'); await W(800); await ev(`window.acDebug.equip('Practice Wand','Held')`); await W(2000); }
 await ev(`window.acDebug.combatMode('peace')`).catch(() => {}); await W(2500);
 // What the store's LRU does to files nobody read for a while, for this body's style links.
 console.log('evicted', await ev<string>(`(() => { const ac = window.__ac, m = ac.serverObjectManager.animatedObjects.get(ac.charGuid).motionManager; const T = m.activeMotionTable, sty = m.currentStyleId & 0xffff; const s = (window.__datStreamWorld || window.__datStream).store; let n = 0, miss = 0; const idle = new Set([...T.cycles.values()].flatMap((c) => c.anims.map((a) => a.animId))); for (const [k, inner] of T.links) for (const [to, d] of inner) if (T.styleDefaults.has(to >>> 0) || (to >>> 24) === 0x80) for (const a of d.anims) { m.animationCache.delete(a.animId); if (s.resident.portal.delete(a.animId)) n++; if (!m.loadAnimation(a.animId)) miss++; } return 'style ' + sty.toString(16) + ' links to styles ' + [...T.links.values()].reduce((c, i) => c + [...i.keys()].filter((t) => (t >>> 24) === 0x80).length, 0) + ': ' + n + ' files, now missing ' + miss; })()`));
 await ev(`window.acDebug.combatMode('${process.env.MODE ?? 'magic'}')`); await W(2500);
 console.log('after stance change:', await st());
 if (process.env.CAST) {
  await ev(`(() => { const ac = window.__ac; const m = ac.serverObjectManager.animatedObjects.get(ac.charGuid).motionManager; window.__seen = []; const t0 = performance.now(); const tick = () => { const a = m.animationPlayer.currentAnimation; const id = a ? a.id.toString(16) : '-'; if (window.__seen.at(-1) !== id) window.__seen.push(id); if (performance.now() - t0 < 3500) requestAnimationFrame(tick); }; tick(); ac.castSpell(1160, ac.charGuid); })()`);
  await W(800); await page.screenshot({ path: `${process.env.OUT}.png` }); await W(3000);
  const seen = await ev<string[]>('window.__seen'); console.log(seen.includes('30005a0') ? 'WINDUP PLAYED' : 'NO WINDUP', seen.join(' '), '|', await st());
 }
 await page.keyboard.down('w'); await W(1200); console.log('running:', await st()); await page.keyboard.up('w'); await W(1200); console.log('stopped:', await st());
} catch (e) { console.log('FAIL', String(e).slice(0, 300)); } finally { await ev(`window.acDebug.combatMode('peace')`).catch(() => {}); await W(800); await browser.close(); } process.exit(0);
