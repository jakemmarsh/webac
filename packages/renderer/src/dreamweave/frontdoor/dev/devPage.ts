/**
 * Dev preview of the front door with fake services (no network, no game files, no engine). Open
 * /src/dreamweave/frontdoor/dev/index.html under `vite`, with query switches:
 *   ?files=choose|downloading|ready   ?account=created|wrong|unreachable|returning   ?tip=account|remember|files
 * Not part of the shipped build (nothing imports it).
 */
import { createFrontDoor, instantClock } from '../frontDoor.js';
import type { FilesClientLike } from '../filesFlow.js';
import { START_COPY } from '../copy.js';
import type { ListOutcome } from '../../onboarding/headlessSession.js';

const params = new URLSearchParams(location.search);
const MB = 1024 * 1024;
const listeners = new Set<(p: never) => void>();
const client = {
  start: () => new Promise(() => undefined),
  cancel: async () => ({ ok: true }),
  readState: async () => null,
  onProgress: (cb: (p: never) => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; },
};
// ?account=busy: Continue never answers (the spinner).
const acct = params.get('account');
const outcome: ListOutcome = acct === 'wrong' ? { kind: 'failed', reason: 'credentials_refused' }
  : acct === 'unreachable' ? { kind: 'unreachable' }
    : acct === 'returning' ? { kind: 'listed', accountName: 'lanternrunner', slotCount: 11, characters: [{ guid: 1, name: 'Aerin', deleted: false }, { guid: 2, name: 'Bram', deleted: false }] }
      : { kind: 'listed', accountName: 'lanternrunner', slotCount: 11, characters: [] };

const door = createFrontDoor({
  clock: instantClock(), // fake services: the ACE release gate never waits here
  account: { server: 'dreamweave', bridgeUrl: 'ws://fake', list: () => (acct === 'busy' ? new Promise<ListOutcome>(() => undefined) : Promise.resolve(outcome)), save: async () => undefined, getStored: async () => null, welcomeDelayMs: 3_600_000 },
  files: { client: () => client as unknown as FilesClientLike, pick: async () => [], pickFolder: params.get('folder') === 'missing' ? async () => ({ kind: 'missing' as const, missing: ['client_cell_1.dat'] }) : undefined },
});

const click = (sel: string): void => (document.querySelector(sel) as HTMLElement | null)?.click();
const f = params.get('files');
if (f === 'ready') door.markFilesReady();
if (f === 'downloading') {
  const consent = document.querySelector<HTMLInputElement>('.dwfd-option[data-primary] input')!;
  consent.checked = true;
  consent.dispatchEvent(new Event('change', { bubbles: true }));
  click('.dwfd-option[data-primary] button');
  const file = (role: string, phase: string) => ({ role, name: role, phase, bytesDone: 0, bytesTotal: 1, written: 0, writtenTotal: 1 });
  setTimeout(() => {
    for (const l of listeners) l({ source: 'mega', status: 'downloading', bytesDone: 190 * MB, bytesTotal: 500 * MB, etaSeconds: 120, rateBps: 1, networkBytes: 0, resumedBytes: 0, perFile: [file('local', 'done'), file('cell', 'downloading'), file('portal', 'pending')] } as never);
  }, 0);
}
if (acct) {
  const set = (id: string, v: string): void => { const i = document.getElementById(id) as HTMLInputElement; i.value = v; i.dispatchEvent(new Event('input', { bubbles: true })); };
  set('dwfd-acct', 'lanternrunner');
  set('dwfd-pw', 'hunter2hunter2');
  document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
}
if (params.get('folder') === 'missing') [...document.querySelectorAll<HTMLElement>('.dwfd-option button')].find((b) => b.textContent === START_COPY.chooseFolderButton)?.click();
const tipName = params.get('tip');
if (tipName) {
  const idx = { account: 0, remember: 1, files: 2 }[tipName] ?? 0;
  (document.querySelectorAll<HTMLButtonElement>('.dwfd-tip-btn')[idx])?.focus();
}
