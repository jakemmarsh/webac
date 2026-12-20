/**
 * probe-bow-jump-cancel — a jump that ends a bow Repeat Attacks chain just as
 * the server starts the next shot (prod attack_repeat_stuck reason=jump,
 * 2026-12-20: CancelAttack at 0, the server's CommenceAttack at +60 ms, Aim,
 * Reload, then no Ready for 0.9 s and the body held in Reload until a
 * movement key).
 *
 * ACE Player_Missile.cs LaunchMissile: a repeat shot waits AccuracyLevel
 * seconds after AttackDone(0), then Commence, Aim, launch, Reload, Ready.
 * This measures that gap on an undisturbed cycle, then presses Space at
 * gap + each offset and records, for 4 s: every MovementEvent for our guid,
 * AttackDone / CommenceAttack, and the MotionManager's substate every 30 ms.
 *
 * Flaky as of 2026-12-20: the repeat sometimes ends by itself after one or
 * two shots (AttackDone 0x36) or the End press does not start one, and the
 * run stops with the events it saw; rerun. A run that stops early leaves its
 * Sparring Golems behind (they go at the next server restart).
 *
 * Usage (own admin account, as probe-missile-stance):
 *   AC_BASE=http://localhost:5391/ AC_ACCOUNT=bowprobe1 AC_PASSWORD=bowprobe1 \
 *     npx tsx tools/probe-bow-jump-cancel.ts [offsetMs ...]   (default -150 -60 0 60 150)
 */
import { enterWorld, adminCommand } from './lib/game-session.js';

const HOOK = `(() => {
  const ac = window.__ac, som = ac.serverObjectManager, me = ac.charGuid;
  const mm = som.animatedObjects.get(me).motionManager;
  const rec = window.__probe = { ev: [], tl: [], t0: performance.now() };
  const t = () => Math.round(performance.now() - rec.t0);
  const origLog = console.log;
  console.log = (...a) => { const x = a.map(String).join(' ');
    if (/\\[AttackDone\\]|\\[CommenceAttack\\]|CancelAttack|Sent Targeted|Jump/i.test(x)) rec.ev.push({ t: t(), log: x.slice(0, 90) });
    return origLog(...a); };
  const origApply = som.applyParsedMotion.bind(som);
  som.applyParsedMotion = (guid, animated, parsed, live) => {
    if (guid === me) rec.ev.push({ t: t(), mt: parsed.movementType, style: parsed.styleIndex.toString(16), fwd: parsed.forwardCommand.toString(16), auto: !!parsed.autonomous });
    return origApply(guid, animated, parsed, live);
  };
  addEventListener('keydown', (e) => { if (e.code === 'Space') rec.ev.push({ t: t(), key: 'Space down' }); }, true);
  window.__probeReset = () => { rec.t0 = performance.now(); rec.ev.length = 0; rec.tl.length = 0; };
  setInterval(() => rec.tl.push({ t: t(), sub: (mm.stance & 0xffff).toString(16), act: !!mm.isPlayingAction }), 30);
  return true;
})()`;

type Ev = { t: number; log?: string; mt?: number; style?: string; fwd?: string; key?: string };
type Rec = { ev: Ev[]; tl: Array<{ t: number; sub: string; act: boolean }> };

async function main(): Promise<void> {
  const offsets = process.argv.slice(2).length ? process.argv.slice(2).map(Number) : [-150, -60, 0, 60, 150];
  const s = await enterWorld({ cb: 'bow-jump', createCharacter: 'Bowprobe' } as never);
  const { page } = s;
  await page.waitForTimeout(5000);
  // No @god: a god's arrow kills the target in one shot and the repeat ends (creature.IsAlive).
  await adminCommand(page, '@ungod');
  await page.waitForTimeout(1500);
  for (const slot of ['MissileWeapon', 'MeleeWeapon', 'Held', 'TwoHanded', 'Shield', 'MissileAmmo']) {
    await page.evaluate(`window.acDebug.unwield(${JSON.stringify(slot)})`);
    await page.waitForTimeout(500);
  }
  await adminCommand(page, '@ci 306');
  await adminCommand(page, '@ci 300 250');
  await page.waitForTimeout(3000);
  await page.evaluate(`window.acDebug.equip('Longbow')`);
  await page.waitForTimeout(2500);
  await page.evaluate(`window.acDebug.equip('Arrow')`);
  await page.waitForTimeout(2500);
  console.log('equipped', JSON.stringify(await page.evaluate('window.acDebug.equipped()')), 'repeat', await page.evaluate('window.__ac.gameUI.optionsSettings.repeatAttacks'));
  await page.evaluate(`window.acDebug.combatMode('missile')`);
  await page.waitForTimeout(3000);
  console.log('hook', await page.evaluate(HOOK));

  const count = (re: string): Promise<number> => page.evaluate(`window.__probe.ev.filter((e) => e.log && /${re}/.test(e.log)).length`) as Promise<number>;
  const startRepeat = async (): Promise<void> => {
    // A Sparring Golem a few metres off: it never dies and never moves.
    await adminCommand(page, `@create ${process.env.TARGET_WCID ?? '12699'}`);
    await page.waitForTimeout(3000);
    // The newest one (highest guid): older ones are wounded and die mid-repeat, which ends it with 0x36.
    await page.evaluate(`(() => { const o = [...window.__ac.serverObjectManager.objects.values()].filter((o) => /Sparring Golem|Drudge/i.test(o.name || '')).sort((a, b) => (a.guid >>> 0) - (b.guid >>> 0)).pop(); window.__probeTarget = o ? o.guid : 0; if (o) window.acDebug.select(o.guid); })()`);
    await page.waitForTimeout(800);
    await page.evaluate('window.__probeReset()');
    // The real key: hold End (medium attack) until the bar is full, release.
    await page.mouse.click(700, 300);
    await page.evaluate('window.acDebug.select(window.__probeTarget)');
    await page.keyboard.down('End');
    await page.waitForTimeout(1200);
    await page.keyboard.up('End');
  };
  const waitDone = async (n: number): Promise<number> => {
    try {
      await page.waitForFunction(`window.__probe.ev.filter((e) => e.log && /AttackDone\\] errorType=0x0/.test(e.log)).length >= ${n}`, undefined, { timeout: 30000 });
    } catch (e) {
      console.log('no AttackDone; target', await page.evaluate('window.__probeTarget'), 'events', JSON.stringify(await page.evaluate('window.__probe.ev')), 'chat', JSON.stringify(await page.evaluate(`[...document.querySelectorAll('.chat-line, .ac-chat-line')].slice(-6).map((e) => e.textContent)`)));
      throw e;
    }
    return Date.now();
  };
  const dump = async (label: string): Promise<Rec> => {
    const rec = await page.evaluate('JSON.parse(JSON.stringify(window.__probe))') as Rec;
    console.log(`--- ${label}`);
    for (const e of rec.ev) console.log('   ', JSON.stringify(e));
    return rec;
  };

  // 1. The undisturbed gap: AttackDone(0) → the next CommenceAttack.
  await startRepeat();
  await waitDone(1);
  await page.waitForTimeout(2500);
  const base = await dump('undisturbed repeat');
  const dones = base.ev.filter((e) => e.log && /AttackDone\] errorType=0x0/.test(e.log));
  const gaps = dones.map((d) => base.ev.find((e) => e.t > d.t && e.log && /CommenceAttack/.test(e.log))).map((c, i) => (c ? c.t - dones[i].t : NaN)).filter((g) => !Number.isNaN(g));
  const gap = gaps.length ? Math.round(gaps.reduce((a, b) => a + b, 0) / gaps.length) : 950;
  console.log(`gap AttackDone -> CommenceAttack: ${JSON.stringify(gaps)} => ${gap} ms; commences=${await count('CommenceAttack')}`);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(4000);

  // 2. Jump at gap + offset after an AttackDone(0).
  for (const off of offsets) {
    await startRepeat();
    const at = await waitDone(1);
    const wait = Math.max(0, gap + off - (Date.now() - at));
    await page.waitForTimeout(wait);
    await page.keyboard.down('Space');
    await page.waitForTimeout(Number(process.env.JUMP_HOLD_MS ?? 120));
    await page.keyboard.up('Space');
    await page.waitForTimeout(5000);
    const rec = await dump(`jump at gap${off >= 0 ? '+' : ''}${off} ms`);
    const jumpT = rec.ev.find((e) => e.key)?.t ?? 0;
    const after = rec.ev.filter((e) => e.t >= jumpT);
    const reload = after.filter((e) => /(^|0)16$/.test(e.fwd ?? '')).pop();
    const ready = reload ? after.find((e) => e.t >= reload.t && /^(4100000)?3$/.test(e.fwd ?? '')) : undefined;
    const held = rec.tl.filter((r) => r.t >= jumpT && r.sub === '16');
    const heldMs = held.length ? held[held.length - 1].t - held[0].t : 0;
    console.log(`RESULT off=${off} jumpT=${jumpT} commenceAfter=${after.some((e) => e.log && /CommenceAttack/.test(e.log))} reloadAt=${reload?.t ?? '-'} readyAfterReload=${ready ? ready.t - reload!.t : 'NONE'} bodyInReloadMs=${heldMs} endSub=${rec.tl[rec.tl.length - 1]?.sub}`);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(3000);
  }
  await page.evaluate(`window.acDebug.combatMode('peace')`);
  await page.waitForTimeout(1500);
  // Leave no spawns behind (probe world hygiene).
  const spawned = await page.evaluate(`[...window.__ac.serverObjectManager.objects.values()].filter((o) => /Sparring Golem|Drudge/i.test(o.name || '')).map((o) => o.guid)`) as number[];
  for (const g of spawned) { await page.evaluate(`window.acDebug.select(${g})`); await page.waitForTimeout(300); await adminCommand(page, '@delete'); await page.waitForTimeout(500); }
  console.log(`deleted ${spawned.length} spawned targets`);
  await s.browser.close();
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
