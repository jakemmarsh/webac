/**
 * Dev page for the one-screen creator: the front door over fake services (no relay, no game files), signed in
 * as an account with no characters, so it opens on the creator. Catalog = the repo's test fixture; the doll is the
 * real preview kit over `/chargen/v1/` (vite config tools/frontdoor-preview-dev.vite.config.ts maps it from
 * $DW_CHARGEN_SET_DIR). Query: ?preview=0 (no doll), ?account=returning (two characters: the select placeholder),
 * ?fail=name|banned|banner (what Create answers). Not part of the shipped build (nothing imports it).
 */
import { createFrontDoor, instantClock } from '../frontDoor.js';
import type { FilesClientLike } from '../filesFlow.js';
import { parseCatalog } from '../../onboarding/catalog.js';
import type { ListOutcome } from '../../onboarding/headlessSession.js';
import { createCharacterPreview } from '../preview/index.js';
import fixtureText from '../../../../../../tests/fixtures/dreamweave-chargen/catalog-v1.json?raw';

const params = new URLSearchParams(location.search);
// ?still=1: no transitions, so a headless screenshot never catches a tooltip mid-fade.
if (params.get('still') === '1') document.head.append(Object.assign(document.createElement('style'), { textContent: '*{transition:none!important;animation:none!important}' }));
// The repo's test fixture, read by vite as text (dev only; it sits outside the project's TypeScript file list).
const fixture = JSON.parse(fixtureText as string);
// ?presets=6 / ?presets=7: six / seven starting styles (the real set is expected to have seven: with Custom, two full rows of 4), for the fit check.
if (params.get('presets') === '6' || params.get('presets') === '7') {
  const names = ['Sword and Shield', 'Two-Hander', 'Archer'];
  names.forEach((n, i) => fixture.presets.push({ ...fixture.presets[i], id: `extra-${i}`, name: n, description: `Dev style ${n}.`, order: 40 + i }));
  // The seventh owner preset (ACE adds it server-side): Dual Wield.
  if (params.get('presets') === '7') {
    fixture.presets.push({
      ...fixture.presets[0], id: 'dual-wield', name: 'Dual Wield', description: 'Two weapons, fast hands. Dev stand-in for the server preset.', order: 70,
      attributes: { strength: 10, endurance: 100, coordination: 100, quickness: 100, focus: 10, self: 10 },
      skills: { specialized: [6, 49, 46], trained: [21, 32] }, template_option: 6,
    });
  }
}
const parsed = parseCatalog(fixture);
if (!parsed.ok) throw new Error(parsed.error);
const client = { start: () => new Promise(() => undefined), cancel: async () => ({ ok: true }), readState: async () => null, onProgress: () => () => undefined };
const outcome: ListOutcome = params.get('account') === 'returning'
  ? { kind: 'listed', accountName: 'lanternrunner', slotCount: 11, characters: [{ guid: 1, name: 'Aerin', deleted: false }] }
  : { kind: 'listed', accountName: 'lanternrunner', slotCount: 11, characters: [] };
const fail = params.get('fail');

const door = createFrontDoor({
  clock: instantClock(), // fake services: the ACE release gate never waits here
  account: { server: 'dreamweave', bridgeUrl: 'ws://fake', list: async () => outcome, save: async () => undefined, getStored: async () => null, welcomeDelayMs: 0 },
  files: { client: () => client as unknown as FilesClientLike, pick: async () => [] },
  creator: {
    loadCatalog: async () => ({ ok: true as const, catalog: parsed.catalog }),
    create: async (c) => {
      await new Promise((r) => setTimeout(r, 600));
      if (fail === 'name') return { kind: 'name' as const, message: 'That name is taken. Try another.', reason: 'in_use' as const };
      if (fail === 'banned') return { kind: 'name' as const, message: 'That name is not allowed. Try another.', reason: 'refused' as const };
      if (fail === 'banner') return { kind: 'error' as const, message: 'Can\'t reach the DreamWeave server right now. Try again in a moment.' };
      return { kind: 'created' as const, name: c.choices.name, guid: 4242 };
    },
    createPreview: params.get('preview') === '0' ? undefined : (canvas) => createCharacterPreview(canvas, { baseUrl: '/' }),
  },
});
door.markFilesReady();
const set = (id: string, v: string): void => { const i = document.getElementById(id) as HTMLInputElement; i.value = v; i.dispatchEvent(new Event('input', { bubbles: true })); };
set('dwfd-acct', 'lanternrunner');
set('dwfd-pw', 'hunter2hunter2');
document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
(window as unknown as { __dwDoor: unknown }).__dwDoor = door;

// ?probe=1: write the layout numbers a fit check needs into #probe (read with `msedge --dump-dom`).
if (params.get('probe') === '1') {
  setTimeout(() => {
    const rootEl = document.getElementById('dreamweave-front-door')!;
    const q = (s: string): HTMLElement | null => document.querySelector<HTMLElement>(s);
    const rect = (s: string): number[] | null => { const e = q(s); if (!e) return null; const r = e.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)]; };
    const list = q('.dwfc-list');
    const look = q('.dwfc-look');
    const probe = {
      inner: [innerWidth, innerHeight], fit: rootEl.dataset.fit,
      rootScroll: [rootEl.scrollHeight, rootEl.clientHeight], docScroll: [document.documentElement.scrollHeight, document.documentElement.clientHeight],
      pageScroll: Math.max(rootEl.scrollHeight - rootEl.clientHeight, document.documentElement.scrollHeight - document.documentElement.clientHeight),
      list: list ? [list.scrollHeight, list.clientHeight] : null, look: look ? [look.scrollHeight, look.clientHeight] : null,
      doll: rect('.dwfc-doll'), play: rect('.dwfc-play'), lookRect: rect('.dwfc-look'), mid: rect('.dwfc-mid'),
      popRect: rect('.dwfc-pop'), listTop: list ? list.scrollTop : null, listRect: rect('.dwfc-list'),
      popIn: (() => { const p = q('.dwfc-pop'); const w = q('.dwfc-play'); if (!p || p.hidden || !w) return null; const a = p.getBoundingClientRect(), b = w.getBoundingClientRect(); return a.left >= b.left && a.right <= b.right && a.top >= b.top && a.bottom <= b.bottom; })(),
      blurbsIn: (() => { const w = q('.dwfc-play'); const bs = [...document.querySelectorAll<HTMLElement>('.dwfc-blurb-box')].filter((e) => e.style.visibility === 'visible'); if (!w) return null; const b = w.getBoundingClientRect(); return bs.map((e) => { const a = e.getBoundingClientRect(); return a.left >= b.left && a.right <= b.right && a.top >= b.top && a.bottom <= b.bottom; }); })(),
      playOverflow: (() => { const p = q('.dwfc-play'); return p ? [p.scrollHeight, p.clientHeight] : null; })(),
    };
    const out = document.createElement('pre');
    out.id = 'probe';
    out.textContent = JSON.stringify(probe);
    document.body.append(out);
  }, Math.max(4000, Number(params.get('delay') ?? 0) + 2500));
}

// ?act=tab:clothes,preset:Free Mage,heritage:6,up:Life Magic,help:War Magic: scripted states for screenshots.
const acts = (params.get('act') ?? '').split(',').filter(Boolean);
if (acts.length) {
  // ?delay=<ms> holds the acts back until the page's layout has settled (fonts, the doll), for screenshots.
  const startAt = Date.now() + Number(params.get('delay') ?? 0);
  const timer = setInterval(() => {
    if (Date.now() < startAt) return;
    if (!document.querySelector('.dwfc')) return;
    clearInterval(timer);
    const all = (sel: string): HTMLElement[] => [...document.querySelectorAll<HTMLElement>(sel)];
    for (const a of acts) {
      const [kind, ...rest] = a.split(':');
      const arg = rest.join(':');
      if (kind === 'tab') all('[role="tab"]').find((t) => t.textContent?.toLowerCase() === arg)?.click();
      if (kind === 'preset') all('.dwfc-play .dwfc-chip').find((t) => t.textContent === arg)?.click();
      // heritage:<name> picks a heritage; herhover:<name> forces its hover line visible (headless has no pointer).
      // heritage:<id> (a number: the chip's data-fk "her:<id>", stable across display-name changes) or heritage:<name>.
      if (kind === 'heritage') (/^\d+$/.test(arg) ? all('.dwfc-look .dwfc-chip').find((t) => t.dataset.fk === `her:${arg}`) : all('.dwfc-look .dwfc-chip').find((t) => t.textContent === arg || (arg === 'Gear' && t.textContent === 'Gear Knight')))?.click();
      // style:<tab>:<row>:<n> steps that row's stepper until it shows value n (1-based), e.g. style:colors:primary:4.
      if (kind === 'style') {
        const [tab, row, n] = arg.split(':');
        const value = () => all('.dwfc-row').find((r) => r.querySelector(`[data-fk="look:${tab}:${row}:1"]`))?.querySelector('.dwfc-row-value')?.textContent ?? '';
        for (let i = 0; i < 64 && !value().startsWith(`${n} of`); i++) document.querySelector<HTMLElement>(`[data-fk="look:${tab}:${row}:1"]`)?.click();
      }
      if (kind === 'herhover') { const b = all('.dwfc-look .dwfc-chip').find((t) => t.textContent === arg); const box = b?.parentElement?.querySelector<HTMLElement>('.dwfc-blurb-box'); if (box) { box.style.visibility = 'visible'; box.style.opacity = '1'; } }
      if (kind === 'attr') { const i = document.querySelector<HTMLInputElement>(`.dwfc-attr input[id$="-attr-${arg}"]`); if (i) { i.value = String(Number(i.value) - 5); i.dispatchEvent(new Event('input', { bubbles: true })); } }
      // tip:<aria-label of the (i)> opens that one tooltip (headless has no pointer).
      if (kind === 'tip') all('.dwfd-tip').find((t) => t.querySelector('button')?.getAttribute('aria-label') === arg)?.setAttribute('data-open', '');
      // Re-applied for a few seconds: a headless run may deliver a stray mouseleave that would hide it again.
      if (kind === 'hover') { let n = 0; const iv = setInterval(() => { all('.dwfc-skill').find((r) => r.querySelector('.dwfc-skill-name')?.textContent === arg)?.dispatchEvent(new Event('mouseenter')); if (++n > 40) clearInterval(iv); }, 250); }
      if (kind === 'up' || kind === 'help') {
        const row = all('.dwfc-skill').find((r) => r.querySelector('.dwfc-skill-name')?.textContent === arg);
        if (kind === 'up') row?.querySelector<HTMLElement>('[aria-label^="Raise"]')?.click();
        else row?.querySelector<HTMLElement>('.dwfc-ib')?.focus();
      }
      if (kind === 'search') { const i = document.querySelector<HTMLInputElement>('.dwfc-search input')!; i.value = arg; i.dispatchEvent(new Event('input', { bubbles: true })); }
      if (kind === 'name') { const i = document.querySelector<HTMLInputElement>('.dwfc-name-input')!; i.value = arg; i.dispatchEvent(new Event('input', { bubbles: true })); }
      if (kind === 'blurbs') { const b = all('.dwfc-blurb-box'); for (const e of [b[0], b[b.length - 1]]) { e.style.visibility = 'visible'; e.style.opacity = '1'; } }
      if (kind === 'create') document.querySelector<HTMLElement>('.dwfc-create')?.click();
    }
  }, 100);
}
