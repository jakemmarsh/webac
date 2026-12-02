/** DreamWeave auto-play HUD: the upper-left Automations icon, its toggle tray and the circling light (happy-dom). */
import { describe, expect, it, vi } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { AUTO_HUD_ROOT_ID, createAutoPlayHud } from '../packages/renderer/src/dreamweave/autoplay/AutoPlayHud.js';

async function setup(opts: { setPatrol?: boolean; reduced?: boolean } = {}) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const win: any = await loadDomWindow({ innerWidth: 1000, innerHeight: 700 });
  if (opts.reduced) win.matchMedia = (q: string) => ({ matches: q.includes('reduce'), media: q, addEventListener() {}, removeEventListener() {} });
  const doc = win.document as Document;
  const setFight = vi.fn();
  const setPatrol = vi.fn();
  const hud = createAutoPlayHud(doc, doc.body, { setFight, ...(opts.setPatrol ? { setPatrol } : {}) });
  hud.setVisible(true);
  const root = doc.getElementById(AUTO_HUD_ROOT_ID) as HTMLElement;
  const icon = root.querySelector('.dwap-auto') as HTMLElement;
  const tray = root.querySelector('.dwap-tray') as HTMLElement;
  const fight = root.querySelector('.dwap-fight') as HTMLElement;
  return { win, doc, hud, root, icon, tray, fight, setFight, setPatrol };
}

describe('auto-play HUD', () => {
  it('sits in the upper left', async () => {
    const { win, root } = await setup();
    const cs = win.getComputedStyle(root);
    expect(cs.position).toBe('fixed');
    expect(parseInt(cs.left, 10)).toBeLessThan(40);
    expect(parseInt(cs.top, 10)).toBeLessThan(80);
    expect(cs.right === '' || cs.right === 'auto').toBe(true);
    expect(cs.bottom === '' || cs.bottom === 'auto').toBe(true);
  });

  it('hides the tray until hover, and opens it on click too', async () => {
    const { win, icon, tray, root } = await setup();
    expect(tray.hidden).toBe(true);
    root.querySelector('.dwap-slot')!.dispatchEvent(new win.MouseEvent('mouseenter'));
    expect(tray.hidden).toBe(false);
    root.querySelector('.dwap-slot')!.dispatchEvent(new win.MouseEvent('mouseleave'));
    expect(tray.hidden).toBe(true);
    icon.click();
    expect(tray.hidden).toBe(false);
    expect(icon.getAttribute('aria-expanded')).toBe('true');
  });

  it('a tap (mouseenter then click) leaves the tray open; it stays pinned after the pointer leaves; an outside pointerdown closes it', async () => {
    const { win, doc, icon, tray, root } = await setup();
    const slot = root.querySelector('.dwap-slot')!;
    slot.dispatchEvent(new win.MouseEvent('mouseenter'));
    icon.click();
    expect(tray.hidden).toBe(false);
    slot.dispatchEvent(new win.MouseEvent('mouseleave'));
    expect(tray.hidden).toBe(false);
    icon.dispatchEvent(new win.Event('pointerdown', { bubbles: true }));
    expect(tray.hidden).toBe(false);
    doc.body.dispatchEvent(new win.Event('pointerdown', { bubbles: true }));
    expect(tray.hidden).toBe(true);
  });

  it('a second tap on the icon closes the tray', async () => {
    const { win, icon, tray, root } = await setup();
    root.querySelector('.dwap-slot')!.dispatchEvent(new win.MouseEvent('mouseenter'));
    icon.click();
    expect(tray.hidden).toBe(false);
    icon.click();
    expect(tray.hidden).toBe(true);
  });

  it('Fight calls setFight and render drives aria-pressed and the active light', async () => {
    const { hud, root, fight, setFight } = await setup();
    fight.click();
    expect(setFight).toHaveBeenCalledWith(true);
    hud.render({ fight: true, patrol: false });
    expect(fight.getAttribute('aria-pressed')).toBe('true');
    expect(root.classList.contains('dw-autoplay-active')).toBe(true);
    fight.click();
    expect(setFight).toHaveBeenLastCalledWith(false);
    hud.render({ fight: false, patrol: false });
    expect(fight.getAttribute('aria-pressed')).toBe('false');
    expect(root.classList.contains('dw-autoplay-active')).toBe(false);
  });

  it('the light is static under prefers-reduced-motion, animated otherwise', async () => {
    const still = await setup({ reduced: true });
    still.hud.render({ fight: true, patrol: false });
    expect((still.root.querySelector('.dwap-light') as HTMLElement).style.animationName).toBe('none');
    const moving = await setup();
    moving.hud.render({ fight: true, patrol: false });
    expect((moving.root.querySelector('.dwap-light') as HTMLElement).style.animationName).toBe('');
  });

  it('a click leaves no focus inside the HUD, so the movement keys keep working', async () => {
    const { doc, root, icon, fight } = await setup();
    icon.focus();
    icon.click();
    expect(root.contains(doc.activeElement)).toBe(false);
    fight.focus();
    fight.click();
    expect(root.contains(doc.activeElement)).toBe(false);
  });

  it('Patrol renders only when setPatrol is given', async () => {
    expect((await setup()).root.querySelector('.dwap-patrol')).toBeNull();
    const w = await setup({ setPatrol: true });
    const p = w.root.querySelector('.dwap-patrol') as HTMLElement;
    p.click();
    expect(w.setPatrol).toHaveBeenCalledWith(true);
    w.hud.render({ fight: false, patrol: true });
    expect(p.getAttribute('aria-pressed')).toBe('true');
    expect(w.root.classList.contains('dw-autoplay-active')).toBe(true);
  });

  it('setVisible hides it (portal space) and closes the tray; dispose removes the root', async () => {
    const { doc, hud, root, icon, tray } = await setup();
    icon.click();
    hud.setVisible(false);
    expect(root.hidden).toBe(true);
    expect(tray.hidden).toBe(true);
    hud.dispose();
    expect(doc.getElementById(AUTO_HUD_ROOT_ID)).toBeNull();
  });

  it('puts extra icons after Automations', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const win: any = await loadDomWindow();
    const doc = win.document as Document;
    const extra = doc.createElement('button');
    extra.id = 'extra';
    createAutoPlayHud(doc, doc.body, { setFight() {}, extraIcons: [extra] });
    const slots = doc.getElementById(AUTO_HUD_ROOT_ID)!.children;
    expect(slots.length).toBe(2);
    expect(slots[1]!.contains(extra)).toBe(true);
  });
});
