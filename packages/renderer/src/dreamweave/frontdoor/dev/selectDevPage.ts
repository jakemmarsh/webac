/**
 * Dev page for the character select screen: the front door over fake services (no relay, no game files), signed in
 * as an account whose list is the ACE golden summaries fixture plus a few extra characters. The doll is the real
 * look preview over `/chargen/v1/` (tools/frontdoor-preview-dev.vite.config.ts maps it from $DW_CHARGEN_SET_DIR).
 * Query: ?summaries=0 (an older server: names only), ?many=1 (a long list), ?full=1 (every slot taken), ?preview=0
 * (no doll), ?files=ready|choose (default ready), ?pick=<name> (select that card after a delay), ?play=1 (press Play),
 * ?panel=1 (open the Game files screen from the header), ?folder=missing (with it: press Choose folder, answered as a folder lacking client_cell_1.dat), ?probe=1 (write layout numbers into #probe). Not part of the shipped build (nothing imports it).
 */
import { createFrontDoor, instantClock } from '../frontDoor.js';
import type { FilesClientLike } from '../filesFlow.js';
import { START_COPY } from '../copy.js';
import { parseSummariesJson, type CharacterSummary } from '../../select/summaries.js';
import type { CharacterSlot } from '../../onboarding/headlessSession.js';
import { createLookPreview } from '../preview/index.js';
import goldenText from '../../../../../../tests/fixtures/dreamweave-character-summaries-v1-golden.json?raw';

const params = new URLSearchParams(location.search);
const parsed = parseSummariesJson(goldenText as string);
if (!parsed.ok) throw new Error(parsed.error.detail);
const [aerin, talmor] = parsed.summaries.characters;
const now = Math.floor(Date.now() / 1000);
const more: CharacterSummary[] = [
  { ...aerin, guid: 1342177283, name: 'Brann Holloway', level: 88, heritage: 4, gender: 1, template: 'Sword and Shield', town: 'Shoushi', last_played_unix: now - 86400, look: null },
  { ...talmor, guid: 1342177284, name: 'Kesh Ombrae', level: 5, heritage: 5, gender: 2, template: 'Archer', town: 'Yaraq', last_played_unix: now - 9 * 86400, indoors: false, offline_bonus: { enabled: true, multiplier: 1, seconds: 0 }, look: null },
  { ...aerin, guid: 1342177285, name: 'Aelith Vane', level: 34, heritage: 1, gender: 2, template: 'War Mage', town: 'Holtburg', last_played_unix: now - 3600, offline_bonus: { enabled: false, multiplier: 1, seconds: 0 }, look: null },
];
const filler: CharacterSummary[] = Array.from({ length: 8 }, (_, i) => ({ ...aerin, guid: 1342177400 + i, name: `Filler ${i + 1}`, level: 40 - i, look: null, last_played_unix: now - (i + 2) * 86400 }));
const sums = [aerin, talmor, ...more, ...(params.get('many') === '1' ? filler : [])];
const characters: CharacterSlot[] = [...sums.map((s) => ({ guid: s.guid, name: s.name, deleted: false })), { guid: 1342177299, name: 'Old Hero', deleted: true }];
const withSummaries = params.get('summaries') !== '0';

const client = { start: () => new Promise(() => undefined), cancel: async () => ({ ok: true }), readState: async () => null, onProgress: () => () => undefined };
const door = createFrontDoor({
  clock: instantClock(), // fake services: the ACE release gate never waits here
  account: {
    server: 'dreamweave', bridgeUrl: 'ws://fake', welcomeDelayMs: 0, save: async () => undefined, getStored: async () => null,
    list: async () => ({ kind: 'listed' as const, accountName: 'lanternrunner', slotCount: params.get('full') === '1' ? characters.length : 11, characters, summaries: withSummaries ? { enabled: true, characters: sums } : null }),
  },
  files: { client: () => client as unknown as FilesClientLike, pick: async () => [], pickFolder: params.get('folder') === 'missing' ? async () => ({ kind: 'missing' as const, missing: ['client_cell_1.dat'] }) : undefined },
  creator: { loadCatalog: () => new Promise(() => undefined), create: async () => ({ kind: 'error' as const, message: 'dev page' }) },
  selectPreview: params.get('preview') === '0' ? undefined : (canvas) => createLookPreview(canvas, { baseUrl: '/' }),
  onPlay: (slot) => { const n = document.createElement('pre'); n.id = 'played'; n.textContent = `onPlay ${slot.guid} ${slot.name}`; document.body.append(n); },
});
if ((params.get('files') ?? 'ready') === 'ready') door.markFilesReady();
const set = (id: string, v: string): void => { const i = document.getElementById(id) as HTMLInputElement; i.value = v; i.dispatchEvent(new Event('input', { bubbles: true })); };
set('dwfd-acct', 'lanternrunner');
set('dwfd-pw', 'hunter2hunter2');
document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
(window as unknown as { __dwDoor: unknown }).__dwDoor = door;

const delay = Number(params.get('delay') ?? 0);
const pick = params.get('pick');
const timer = setInterval(() => {
  if (!document.querySelector('.dwfs-card')) return;
  clearInterval(timer);
  setTimeout(() => {
    if (pick) [...document.querySelectorAll<HTMLElement>('.dwfs-card')].find((c) => c.querySelector('.dwfs-card-name')?.textContent === pick)?.click();
    if (params.get('panel') === '1') {
      document.querySelector<HTMLElement>('[data-role="files-entry"]')?.click();
      if (params.get('folder') === 'missing') [...document.querySelectorAll<HTMLElement>('.dwfd-files-screen .dwfd-option button')].find((b) => b.textContent === START_COPY.chooseFolderButton)?.click();
    }
    if (params.get('play') === '1') document.querySelector<HTMLElement>('.dwfs-play')?.click();
  }, delay);
}, 100);

if (params.get('probe') === '1') {
  setTimeout(() => {
    const rootEl = document.getElementById('dreamweave-front-door')!;
    const q = (s: string): HTMLElement | null => document.querySelector<HTMLElement>(s);
    const rect = (s: string): number[] | null => { const e = q(s); if (!e) return null; const r = e.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)]; };
    const cards = q('.dwfs-cards');
    const probe = {
      inner: [innerWidth, innerHeight], fit: rootEl.dataset.fit, compact: rootEl.dataset.compact,
      rootScroll: [rootEl.scrollHeight, rootEl.clientHeight], docScroll: [document.documentElement.scrollHeight, document.documentElement.clientHeight],
      pageScroll: Math.max(rootEl.scrollHeight - rootEl.clientHeight, document.documentElement.scrollHeight - document.documentElement.clientHeight),
      cards: cards ? [cards.scrollHeight, cards.clientHeight] : null, doll: rect('.dwfs-doll'), canvas: rect('.dwfs-canvas'), foot: rect('.dwfs-foot'), play: rect('.dwfs-play'),
      list: rect('.dwfs-list'), stage: rect('.dwfs-stage'), bonus: rect('.dwfs-bonus'), title: rect('.dwfs-title'),
    };
    const out = document.createElement('pre');
    out.id = 'probe';
    out.textContent = JSON.stringify(probe);
    document.body.append(out);
  }, Math.max(4000, delay + 3000));
}
