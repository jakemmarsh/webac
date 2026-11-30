/**
 * DreamWeave front door, step 4: the character select screen.
 *
 * Covers: the view-model (the CharacterList slots joined to the summaries by guid, level-descending order, the
 * names-only fallback, pending-deletion slots, the formatted card lines, the remembered / default selection, the
 * slot limit); the view (cards from the ACE golden fixture, selection and its memory, the live look preview's
 * arguments, the stage, Play, Create, status chip, dispose); and the door around it (Play before and after the game
 * files are ready through the `onPlay` seam, the sign-in asking for summaries, the re-list after the creator).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import type { HeadlessListOptions, ListOutcome } from '../packages/renderer/src/dreamweave/onboarding/headlessSession.js';
import { AccountFlow } from '../packages/renderer/src/dreamweave/frontdoor/accountFlow.js';
import { createStore } from '../packages/renderer/src/dreamweave/frontdoor/state.js';
import { ACCOUNT_RECORD_KEPT } from '../packages/renderer/src/dreamweave/onboarding/accountStore.js';
import { createFrontDoor, instantClock, type FrontDoor } from '../packages/renderer/src/dreamweave/frontdoor/frontDoor.js';
import { initialState, type FrontDoorState, type PlayState, type Session } from '../packages/renderer/src/dreamweave/frontdoor/state.js';
import { SELECT_COPY as C, TODO_COPY, fill } from '../packages/renderer/src/dreamweave/frontdoor/copy.js';
import { FRONT_DOOR_ROOT_ID } from '../packages/renderer/src/dreamweave/frontdoor/kit.js';
import { buildCards, pickSelection, slotsFull, stripLevel } from '../packages/renderer/src/dreamweave/frontdoor/select/model.js';
import { localSelectionMemory, type SelectionMemory } from '../packages/renderer/src/dreamweave/frontdoor/select/remember.js';
import { createSelectView, type LookPreviewLike } from '../packages/renderer/src/dreamweave/frontdoor/select/selectView.js';
import { parseSummariesJson, type CharacterLook, type CharacterSummaries } from '../packages/renderer/src/dreamweave/select/summaries.js';
import type { LookOptions, LookOwner, PreviewStatus } from '../packages/renderer/src/dreamweave/frontdoor/preview/index.js';
import type { FilesClientLike } from '../packages/renderer/src/dreamweave/frontdoor/filesFlow.js';
import { resetEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { resetReturnWiring } from '../packages/renderer/src/dreamweave/return/wiring.js';

afterEach(() => { resetReturnWiring(); resetEdition(); vi.restoreAllMocks(); });

const GOLDEN_TEXT = readFileSync(resolve(__dirname, 'fixtures/dreamweave-character-summaries-v1-golden.json'), 'utf8');
const golden = (): CharacterSummaries => { const r = parseSummariesJson(GOLDEN_TEXT); if (!r.ok) throw new Error(r.error.detail); return r.summaries; };
const AERIN = 1342177281; // Aerin Vale, level 126, Aluvian male Swordsman, Holtburg, look present
const TALMOR = 1342177282; // Tal'mor, level 12, Gharu'ndim female, no template, indoors, never played, bonus banked 0
const BARE = 1342177290; // in the CharacterList only
const GONE = 1342177291; // pending deletion
const slot = (guid: number, name: string, deleted = false) => ({ guid, name, deleted });
const SLOTS = [slot(AERIN, 'Aerin Vale'), slot(TALMOR, "Tal'mor"), slot(BARE, 'Bryn Nameonly'), slot(GONE, 'Old Hero', true)];

const tick = () => new Promise<void>((r) => setTimeout(r, 0));
const ticks = async (n = 8) => { for (let i = 0; i < n; i++) await tick(); };
const NOW = (() => { const t = new Date(1794996400 * 1000); return new Date(t.getFullYear(), t.getMonth(), t.getDate() + 3, 12); })(); // Aerin: "3 days ago"

// -------------------------------------------------------------------------
describe('the view-model', () => {
  it('joins the golden summaries to the slots by guid, level highest first, then names-only, then the pending deletion', () => {
    const cards = buildCards(SLOTS, golden(), NOW);
    expect(cards.map((c) => c.name)).toEqual(['Aerin Vale', "Tal'mor", 'Bryn Nameonly', 'Old Hero']);
    expect(cards.map((c) => c.level)).toEqual([126, 12, null, null]);
    expect(cards.map((c) => c.deleted)).toEqual([false, false, false, true]);
    const [a, t, b, g] = cards;
    expect(a.headline).toBe('Level 126 · Aluvian Swordsman · Holtburg');
    expect(a.detail).toBe('Aluvian Swordsman · Holtburg');
    expect(a.lastPlayed).toBe('3 days ago');
    expect(a.bonus).toBe('+100% XP and Luminance for 1h 16m');
    expect(t.detail).toBe("Gharu'ndim · Indoors"); // no template, no town: the heritage and "Indoors"
    expect(t.lastPlayed).toBe('New');
    expect([a.neverPlayed, t.neverPlayed, b.neverPlayed]).toEqual([false, true, false]);
    expect(t.bonus).toBe('None banked');
    for (const c of [b, g]) expect([c.level, c.detail, c.headline, c.lastPlayed, c.bonus, c.summary]).toEqual([null, '', '', null, null, null]);
  });

  it('level decides the order, not the CharacterList order or the name', () => {
    const base = golden().characters[0];
    const mk = (guid: number, name: string, level: number, last: number | null) => ({ ...base, guid, name, level, last_played_unix: last });
    const sums: CharacterSummaries = { enabled: true, characters: [mk(1, 'Zed', 5, 100), mk(2, 'Amy', 5, 200), mk(3, 'Mid', 50, null), mk(4, 'Top', 90, 1)] };
    const cards = buildCards([slot(1, 'Zed'), slot(2, 'Amy'), slot(3, 'Mid'), slot(4, 'Top')], sums, NOW);
    expect(cards.map((c) => c.name)).toEqual(['Top', 'Mid', 'Amy', 'Zed']); // 5 vs 5: Amy was played more recently
  });

  it('the offline bonus is null when the server has it off', () => {
    const s = golden();
    s.characters[0].offline_bonus.enabled = false;
    expect(buildCards(SLOTS, s, NOW)[0].bonus).toBeNull();
  });

  it('with no summaries every card is names-only, ordered by name (case-insensitive), pending deletion last', () => {
    const slots = [slot(5, 'zed'), slot(1, 'Mia', true), slot(2, 'Bob'), slot(3, 'amy')];
    for (const none of [null, undefined]) expect(buildCards(slots, none, NOW).map((c) => c.name)).toEqual(['amy', 'Bob', 'zed', 'Mia']);
  });

  it('a summary for a guid the CharacterList does not have is ignored, and a summary never revives a pending-deletion slot', () => {
    const slots = [slot(TALMOR, "Tal'mor"), slot(AERIN, 'Aerin Vale', true)];
    const cards = buildCards(slots, golden(), NOW);
    expect(cards.map((c) => [c.name, c.level, c.deleted])).toEqual([["Tal'mor", 12, false], ['Aerin Vale', null, true]]);
  });

  it('stripLevel keeps only what follows "Level N"', () => {
    expect(stripLevel('Level 7 · Sho Archer · Yaraq')).toBe('Sho Archer · Yaraq');
    expect(stripLevel('Level 7')).toBe('');
  });

  it('pickSelection: the remembered character when it is playable, else the first playable one', () => {
    const cards = buildCards(SLOTS, golden(), NOW);
    expect(pickSelection(cards, TALMOR)).toBe(TALMOR);
    expect(pickSelection(cards, null)).toBe(AERIN);
    expect(pickSelection(cards, 999)).toBe(AERIN); // not on the account any more
    expect(pickSelection(cards, GONE)).toBe(AERIN); // pending deletion cannot be played
    expect(pickSelection(buildCards([slot(1, 'x', true)], null, NOW), null)).toBeNull();
    expect(pickSelection([], 5)).toBeNull();
  });

  it('slotsFull counts every slot (pending deletions too) and treats 0 as unlimited', () => {
    expect(slotsFull(11, 11)).toBe(true);
    expect(slotsFull(11, 10)).toBe(false);
    expect(slotsFull(0, 50)).toBe(false);
  });
});

// -------------------------------------------------------------------------
describe('remembering the last character', () => {
  it('round-trips per account name and ignores junk', async () => {
    const win = await loadDomWindow();
    const m = localSelectionMemory(win);
    expect(m.get('amy')).toBeNull();
    m.set('amy', TALMOR);
    m.set('bob', AERIN);
    expect([m.get('amy'), m.get('bob')]).toEqual([TALMOR, AERIN]);
    win.localStorage.setItem('dreamweave.frontdoor.lastcharacter.v1:amy', 'not a number');
    expect(m.get('amy')).toBeNull();
    win.localStorage.setItem('dreamweave.frontdoor.lastcharacter.v1:amy', '-4');
    expect(m.get('amy')).toBeNull();
  });

  it('survives storage that throws, and a window that is not there', () => {
    const boom = { get localStorage(): Storage { throw new Error('blocked'); } } as unknown as Window;
    const m = localSelectionMemory(boom);
    expect(() => m.set('amy', 1)).not.toThrow();
    expect(m.get('amy')).toBeNull();
    expect(localSelectionMemory(null).get('amy')).toBeNull();
  });
});

// -------------------------------------------------------------------------
// The view on its own, with fakes.

class FakeLookPreview implements LookPreviewLike {
  looks: Array<{ look: CharacterLook | null; owner: LookOwner }> = [];
  /** Each setLook's third argument, in call order (parallel to `looks`). */
  lookOpts: Array<LookOptions | undefined> = [];
  rotations: number[] = [];
  listeners: Array<(s: PreviewStatus) => void> = [];
  offs = 0;
  disposed = 0;
  setLook = async (look: CharacterLook | null, owner: LookOwner, opts?: LookOptions): Promise<void> => { this.looks.push({ look, owner }); this.lookOpts.push(opts); };
  rotate = (r: number): void => { this.rotations.push(r); };
  onStatus = (cb: (s: PreviewStatus) => void): (() => void) => { this.listeners.push(cb); return () => { this.offs++; }; };
  dispose = (): void => { this.disposed++; };
  emit(s: PreviewStatus): void { for (const l of this.listeners) l(s); }
}
const memoryOf = (start: Record<string, number> = {}): SelectionMemory & { sets: Array<[string, number]> } => {
  const sets: Array<[string, number]> = [];
  return { sets, get: (u) => start[u] ?? null, set: (u, g) => { start[u] = g; sets.push([u, g]); } };
};
const sessionOf = (over: Partial<Session> = {}): Session => ({
  username: 'lanternrunner', password: 'hunter2hunter2', accountName: 'lanternrunner', characters: SLOTS, slotCount: 11,
  summaries: golden(), likelyCreated: false, notice: null, ...over,
});
const stateOf = (session: Session | null, play: PlayState | null = null): FrontDoorState => ({ ...initialState(), view: 'character', session, play });

async function viewRig(o: { session?: Session | null; play?: PlayState | null; memory?: ReturnType<typeof memoryOf>; create?: boolean; preview?: boolean } = {}) {
  const win = await loadDomWindow({ innerWidth: 1920, innerHeight: 940 });
  const doc = win.document as Document;
  const previews: FakePreview[] = [];
  const plays: number[] = [];
  let cancels = 0;
  let creates = 0;
  const memory = o.memory ?? memoryOf();
  const view = createSelectView({
    doc, win,
    createPreview: o.preview === false ? undefined : () => { const p = new FakeLookPreview(); previews.push(p); return p; },
    onCreate: o.create === false ? undefined : () => { creates++; },
    play: (g) => { plays.push(g); }, cancelPlay: () => { cancels++; }, memory, now: () => NOW,
  });
  doc.body.append(view.el);
  const session = o.session === undefined ? sessionOf() : o.session;
  view.update(stateOf(session, o.play ?? null));
  const q = <E extends Element = HTMLElement>(sel: string): E => { const e = view.el.querySelector<E>(sel); if (!e) throw new Error(`no ${sel}`); return e; };
  const qa = <E extends Element = HTMLElement>(sel: string): E[] => [...view.el.querySelectorAll<E>(sel)];
  const card = (name: string): HTMLButtonElement => { const e = qa<HTMLButtonElement>('.dwfs-card').find((b) => b.querySelector('.dwfs-card-name')!.textContent === name); if (!e) throw new Error(`no card ${name}`); return e; };
  return { win, doc, view, previews, plays, memory, q, qa, card, cancels: () => cancels, creates: () => creates, push: (s: FrontDoorState) => view.update(s) };
}
type FakePreview = FakeLookPreview;

describe('the view: cards', () => {
  it('draws one card per slot with name, level, detail, last played and the offline bonus, in order', async () => {
    const r = await viewRig();
    expect(r.qa('.dwfs-card .dwfs-card-name').map((e) => e.textContent)).toEqual(['Aerin Vale', "Tal'mor", 'Bryn Nameonly', 'Old Hero']);
    const a = r.card('Aerin Vale');
    expect(a.querySelector('.dwfs-card-level')!.textContent).toBe('Level 126');
    expect(a.querySelector('.dwfs-card-detail')!.textContent).toBe('Aluvian Swordsman · Holtburg');
    expect(a.querySelector('.dwfs-card-meta')!.textContent).toBe('Last played 3 days ago+100% XP and Luminance for 1h 16m');
    const t = r.card("Tal'mor");
    expect(t.querySelector('.dwfs-card-level')!.textContent).toBe('Level 12');
    expect(t.textContent).toContain(C.newCharacter);
    expect(t.textContent).not.toContain('Last played');
    expect(t.textContent).toContain('None banked');
  });

  it('shows no bonus line on a card, and no bonus box on the stage, when the server has the bonus off', async () => {
    const s = golden();
    for (const c of s.characters) c.offline_bonus.enabled = false;
    const r = await viewRig({ session: sessionOf({ summaries: s }) });
    expect(r.qa('.dwfs-card-bonus')).toHaveLength(0);
    expect(r.q('.dwfs-bonus').hidden).toBe(true);
  });

  it('a pending-deletion character is greyed with "Being deleted", cannot be clicked, and is never preselected', async () => {
    const r = await viewRig({ memory: memoryOf({ lanternrunner: GONE }) });
    const g = r.card('Old Hero');
    expect(g.getAttribute('aria-disabled')).toBe('true'); // announced, not removed from the page
    expect(g.disabled).toBe(false);
    expect(g.textContent).toContain(C.beingDeleted);
    expect(g.querySelector('.dwfs-card-level')).toBeNull();
    g.click();
    expect(r.q('.dwfs-title-name').textContent).toBe('Aerin Vale'); // the remembered one was pending deletion: the first playable
    expect(r.card('Aerin Vale').getAttribute('aria-checked')).toBe('true');
    expect(g.getAttribute('aria-checked')).toBe('false');
  });

  it('without summaries every card is names-only (by name), the screen still works, and Play is offered', async () => {
    const r = await viewRig({ session: sessionOf({ summaries: null }) });
    expect(r.qa('.dwfs-card .dwfs-card-name').map((e) => e.textContent)).toEqual(['Aerin Vale', 'Bryn Nameonly', "Tal'mor", 'Old Hero']);
    expect(r.qa('.dwfs-card-level, .dwfs-card-detail, .dwfs-card-meta')).toHaveLength(0);
    expect(r.q('.dwfs-title-name').textContent).toBe('Aerin Vale');
    expect(r.q('.dwfs-title-sub').textContent).toBe('');
    expect(r.q('.dwfs-last').textContent).toBe('');
    expect(r.q('.dwfs-bonus').hidden).toBe(true);
    expect(r.q<HTMLButtonElement>('.dwfs-play').textContent).toBe(fill(C.play, { name: 'Aerin Vale' }));
    expect(r.q<HTMLButtonElement>('.dwfs-play').disabled).toBe(false);
  });

  it('an account with nothing playable says so and offers no Play', async () => {
    const r = await viewRig({ session: sessionOf({ characters: [slot(1, 'Gone', true)], summaries: null }) });
    expect(r.q('.dwfs-empty').hidden).toBe(false);
    expect(r.q('.dwfs-empty').textContent).toBe(C.nothingToPlay);
    expect(r.q<HTMLButtonElement>('.dwfs-play').hidden).toBe(true);
  });

  it('a new list (the creator added a character) redraws the cards and keeps the selection', async () => {
    const r = await viewRig();
    r.card("Tal'mor").click();
    r.push(stateOf(sessionOf({ characters: [...SLOTS, slot(77, 'Aelith Vane')] })));
    expect(r.qa('.dwfs-card-name').map((e) => e.textContent)).toContain('Aelith Vane');
    expect(r.card("Tal'mor").getAttribute('aria-checked')).toBe('true');
    expect(r.q('.dwfs-title-name').textContent).toBe("Tal'mor");
  });
});

describe('the view: selection', () => {
  it('preselects the highest level, then follows clicks (aria-checked, the stage, last played, the bonus box)', async () => {
    const r = await viewRig();
    expect(r.card('Aerin Vale').getAttribute('aria-checked')).toBe('true');
    expect(r.q('.dwfs-title-name').textContent).toBe('Aerin Vale');
    expect(r.q('.dwfs-title-sub').textContent).toBe('Level 126 · Aluvian Swordsman · Holtburg');
    expect(r.q('.dwfs-last').textContent).toBe('Last played 3 days ago');
    expect(r.q('.dwfs-bonus').hidden).toBe(false);
    expect(r.q('.dwfs-bonus-value').textContent).toBe('+100% XP and Luminance for 1h 16m');
    expect(r.q('.dwfs-play').textContent).toBe('Play Aerin Vale');
    r.card("Tal'mor").click();
    expect(r.card("Tal'mor").getAttribute('aria-checked')).toBe('true');
    expect(r.card('Aerin Vale').getAttribute('aria-checked')).toBe('false');
    expect(r.q('.dwfs-title-name').textContent).toBe("Tal'mor");
    expect(r.q('.dwfs-last').textContent).toBe(C.newCharacter);
    expect(r.q('.dwfs-bonus-value').textContent).toBe('None banked');
    expect(r.q('.dwfs-play').textContent).toBe("Play Tal'mor");
  });

  it('preselects the remembered character, and a click is remembered for the account', async () => {
    const mem = memoryOf({ lanternrunner: TALMOR });
    const r = await viewRig({ memory: mem });
    expect(r.q('.dwfs-title-name').textContent).toBe("Tal'mor");
    expect(mem.sets).toEqual([]); // preselecting is not a choice
    r.card('Aerin Vale').click();
    expect(mem.sets).toEqual([['lanternrunner', AERIN]]);
  });

  it('a remembered character that is gone falls back to the first (highest level)', async () => {
    const r = await viewRig({ memory: memoryOf({ lanternrunner: 424242 }) });
    expect(r.q('.dwfs-title-name').textContent).toBe('Aerin Vale');
  });

  it('a different account on the same view reselects from ITS memory', async () => {
    const mem = memoryOf({ amy: BARE, lanternrunner: TALMOR });
    const r = await viewRig({ memory: mem });
    expect(r.q('.dwfs-title-name').textContent).toBe("Tal'mor");
    r.push(stateOf(sessionOf({ username: 'amy' })));
    expect(r.q('.dwfs-title-name').textContent).toBe('Bryn Nameonly');
  });
});

describe('the view: the live look preview', () => {
  it('shows the selected summary\'s look with its heritage and sex, and the default body for a null look', async () => {
    const r = await viewRig();
    const g = golden();
    const p = r.previews[0];
    expect(p.looks).toHaveLength(1);
    expect(p.looks[0].look).toEqual(g.characters[0].look); // Aerin's look, as received
    expect(p.looks[0].owner).toEqual({ heritage: 1, gender: 1 });
    r.card("Tal'mor").click();
    expect(p.looks).toHaveLength(2);
    expect(p.looks[1]).toEqual({ look: null, owner: { heritage: 2, gender: 2 } }); // no snapshot yet: the kit draws that heritage and sex's default
  });

  it('the player\'s own files: useLocal only once the files are ready; choose -> downloading -> ready redraws exactly once', async () => {
    const r = await viewRig();
    const p = r.previews[0];
    const g = golden();
    const withFiles = (files: FrontDoorState['files']): FrontDoorState => ({ ...stateOf(sessionOf()), files });
    expect(p.lookOpts).toEqual([{ useLocal: false }]); // the initial state: files 'choose'
    r.push(withFiles({ kind: 'choose', consent: true, error: null }));
    r.push(withFiles({ kind: 'downloading', source: 'mega', pct: 10, bytesDone: 1, bytesTotal: 10, etaSeconds: null, rows: [] }));
    r.push(withFiles({ kind: 'downloading', source: 'mega', pct: 90, bytesDone: 9, bytesTotal: 10, etaSeconds: 1, rows: [] }));
    expect(p.looks).toHaveLength(1); // no redraw while the files are not ready
    r.push(withFiles({ kind: 'ready', persistWarning: false }));
    expect(p.looks).toHaveLength(2);
    expect(p.looks[1]).toEqual({ look: g.characters[0].look, owner: { heritage: 1, gender: 1 } });
    expect(p.lookOpts[1]).toEqual({ useLocal: true });
    r.push(withFiles({ kind: 'ready', persistWarning: true }));
    expect(p.looks).toHaveLength(2); // still ready: no second redraw
    // A null look draws the default figure, which the set always carries: never local, and no redraw for it.
    r.card("Tal'mor").click();
    expect(p.lookOpts.at(-1)).toEqual({ useLocal: false });
    const n = p.looks.length;
    r.push(withFiles({ kind: 'choose', consent: false, error: null }));
    r.push(withFiles({ kind: 'ready', persistWarning: false }));
    expect(p.looks).toHaveLength(n);
    // Back on Aerin with the files ready: local from the start.
    r.card('Aerin Vale').click();
    expect(p.lookOpts.at(-1)).toEqual({ useLocal: true });
  });

  describe('the gear line (worn gear waits for the game files)', () => {
    const withFiles = (files: FrontDoorState['files']): FrontDoorState => ({ ...stateOf(sessionOf()), files });
    const CHOOSE: FrontDoorState['files'] = { kind: 'choose', consent: false, error: null };
    const DOWNLOADING: FrontDoorState['files'] = { kind: 'downloading', source: 'mega', pct: 40, bytesDone: 4, bytesTotal: 10, etaSeconds: 5, rows: [] };
    const READY: FrontDoorState['files'] = { kind: 'ready', persistWarning: false };
    const note = (r: Awaited<ReturnType<typeof viewRig>>) => r.q<HTMLElement>('.dwfs-gearnote');
    const shown = (r: Awaited<ReturnType<typeof viewRig>>) => !note(r).hidden && r.win.getComputedStyle(note(r)).display !== 'none';

    it('shown, with the owner\'s copy, for a partial figure while the files are not ready (choose, downloading)', async () => {
      const r = await viewRig();
      expect(note(r).textContent).toBe(C.gearNeedsFiles);
      expect(C.gearNeedsFiles).toBe('Your gear appears here once your game files are ready.');
      expect(shown(r)).toBe(false); // nothing reported yet
      r.previews[0].emit({ state: 'partial', dropped: 2 });
      expect(shown(r)).toBe(true);
      expect(r.q('.dwfs-chip').hidden).toBe(true); // the line, not the warning chip
      r.push(withFiles(DOWNLOADING));
      expect(shown(r)).toBe(true);
      r.push(withFiles(CHOOSE));
      expect(shown(r)).toBe(true);
    });

    it('hidden for a partial figure once the files are ready (the local read was tried)', async () => {
      const r = await viewRig();
      r.push(withFiles(READY));
      r.previews[0].emit({ state: 'partial', dropped: 2 });
      expect(shown(r)).toBe(false);
      r.push(withFiles(CHOOSE)); // files no longer ready: the line comes back with the same partial figure
      r.previews[0].emit({ state: 'partial', dropped: 2 });
      expect(shown(r)).toBe(true);
      r.push(withFiles(READY));
      expect(shown(r)).toBe(false);
    });

    it('hidden for ready, loading and unavailable (their own chips stay), and for the silhouette or no selection', async () => {
      const r = await viewRig();
      const p = r.previews[0];
      p.emit({ state: 'ready' });
      expect(shown(r)).toBe(false);
      p.emit({ state: 'partial', dropped: 1 });
      expect(shown(r)).toBe(true);
      p.emit({ state: 'loading' });
      expect(shown(r)).toBe(false);
      expect(r.q('.dwfs-chip').textContent).toBe(C.previewLoading);
      p.emit({ state: 'unavailable', reason: 'x' });
      expect(shown(r)).toBe(false);
      expect(r.q('.dwfs-chip').textContent).toBe(C.previewUnavailable);
      p.emit({ state: 'partial', dropped: 1 });
      r.card('Bryn Nameonly').click(); // no summary: the silhouette
      expect(shown(r)).toBe(false);
      r.push(stateOf(sessionOf({ characters: [slot(1, 'Gone', true)], summaries: null }))); // nobody to select
      expect(shown(r)).toBe(false);
    });

    it('an unrelated store update does not touch the line', async () => {
      const r = await viewRig();
      r.previews[0].emit({ state: 'partial', dropped: 1 });
      let flips = 0;
      const obs = new r.win.MutationObserver((m: unknown[]) => { flips += m.length; });
      obs.observe(note(r), { attributes: true, childList: true, characterData: true, subtree: true });
      for (let i = 0; i < 3; i++) r.push(withFiles({ kind: 'downloading', source: 'mega', pct: 10 + i, bytesDone: i, bytesTotal: 10, etaSeconds: null, rows: [] }));
      await tick();
      expect(flips).toBe(0);
      expect(shown(r)).toBe(true);
      obs.disconnect();
    });
  });

  it('a character with no summary gets the silhouette, not a body of a guessed heritage; the kit is never asked', async () => {
    const r = await viewRig({ session: sessionOf({ summaries: null }) });
    const p = r.previews[0];
    expect(p.looks).toEqual([]);
    expect(r.q<HTMLElement>('.dwfs-sil').style.display).toBe('');
    expect(r.q<HTMLElement>('.dwfs-canvas').style.visibility).toBe('hidden');
    r.push(stateOf(sessionOf({ summaries: null })));
    expect(p.looks).toEqual([]);
  });

  it('a character WITH a summary but a null look keeps the default body for its heritage and sex; the silhouette is off', async () => {
    const r = await viewRig();
    r.card("Tal'mor").click();
    expect(r.previews[0].looks.at(-1)).toEqual({ look: null, owner: { heritage: 2, gender: 2 } });
    expect(r.q<HTMLElement>('.dwfs-sil').style.display).toBe('none');
    expect(r.q<HTMLElement>('.dwfs-canvas').style.visibility).toBe('');
    r.card('Bryn Nameonly').click();
    expect(r.q<HTMLElement>('.dwfs-sil').style.display).toBe('');
    r.card('Aerin Vale').click();
    expect(r.q<HTMLElement>('.dwfs-sil').style.display).toBe('none');
  });

  it('the chip has no box at all (display none) until a load is under way, so no empty oval sits on the doll', async () => {
    const r = await viewRig();
    r.previews[0].emit({ state: 'ready' } as PreviewStatus);
    expect(r.win.getComputedStyle(r.q('.dwfs-chip')).display).toBe('none');
    r.card("Tal'mor").click();
    expect(r.win.getComputedStyle(r.q('.dwfs-chip')).display).not.toBe('none');
    r.previews[0].emit({ state: 'ready' } as PreviewStatus);
    expect(r.win.getComputedStyle(r.q('.dwfs-chip')).display).toBe('none');
  });

  it('the loading chip shows at once on a new selection, before the kit reports anything', async () => {
    const r = await viewRig();
    r.previews[0].emit({ state: 'ready' } as PreviewStatus);
    expect(r.q('.dwfs-chip').hidden).toBe(true);
    r.card("Tal'mor").click();
    expect(r.q('.dwfs-chip').hidden).toBe(false);
    expect(r.q('.dwfs-chip').textContent).toBe(C.previewLoading);
    r.previews[0].emit({ state: 'ready' } as PreviewStatus);
    expect(r.q('.dwfs-chip').hidden).toBe(true);
  });

  it('with no playable character left the doll is cleared: no stale canvas under "No character to play yet."', async () => {
    const r = await viewRig();
    expect(r.q<HTMLElement>('.dwfs-canvas').style.visibility).toBe('');
    r.push(stateOf(sessionOf({ characters: [slot(1, 'Gone', true)], summaries: null })));
    expect(r.q<HTMLElement>('.dwfs-canvas').style.visibility).toBe('hidden');
    expect(r.q<HTMLElement>('.dwfs-sil').style.display).toBe('none');
    expect(r.q('.dwfs-empty').hidden).toBe(false);
  });

  it('the turn buttons rotate a step each way; the status chip follows loading and unavailable', async () => {
    const r = await viewRig();
    const p = r.previews[0];
    const [left, right] = r.qa<HTMLButtonElement>('.dwfs-step');
    left.click(); right.click(); right.click();
    // left = what dragging left does (positive in the kit), right = what dragging right does (negative)
    expect(p.rotations).toEqual([Math.PI / 8, -Math.PI / 8, -Math.PI / 8]);
    p.emit({ state: 'ready' } as PreviewStatus);
    expect(r.q('.dwfs-chip').hidden).toBe(true);
    p.emit({ state: 'loading' } as PreviewStatus);
    expect(r.q('.dwfs-chip').hidden).toBe(false);
    expect(r.q('.dwfs-chip').textContent).toBe(C.previewLoading);
    p.emit({ state: 'unavailable', reason: 'no webgl' } as PreviewStatus);
    expect(r.q('.dwfs-chip').textContent).toBe(C.previewUnavailable);
    p.emit({ state: 'ready' } as PreviewStatus);
    expect(r.q('.dwfs-chip').hidden).toBe(true);
  });

  it('runs fine with no preview at all', async () => {
    const r = await viewRig({ preview: false });
    expect(r.q('.dwfs-title-name').textContent).toBe('Aerin Vale');
    r.qa<HTMLButtonElement>('.dwfs-step')[0].click(); // nothing to turn: must not throw
  });

  it('a kit that throws on creation leaves a working screen', async () => {
    const win = await loadDomWindow();
    const doc = win.document as Document;
    const view = createSelectView({ doc, win, createPreview: () => { throw new Error('no webgl'); }, play: () => undefined, cancelPlay: () => undefined, memory: memoryOf(), now: () => NOW });
    doc.body.append(view.el);
    view.update(stateOf(sessionOf()));
    expect(view.el.querySelector('.dwfs-title-name')!.textContent).toBe('Aerin Vale');
  });
});

describe('the view: Play and Create', () => {
  it('Play asks for the selected character and remembers it', async () => {
    const r = await viewRig();
    r.card("Tal'mor").click();
    r.q<HTMLButtonElement>('.dwfs-play').click();
    expect(r.plays).toEqual([TALMOR]);
    expect(r.memory.sets.at(-1)).toEqual(['lanternrunner', TALMOR]);
  });

  it('while Play waits for the game files: the owner\'s message, Play off, Cancel works', async () => {
    const r = await viewRig({ play: { guid: AERIN, phase: 'waiting' } });
    expect(r.q('.dwfs-live').textContent).toBe(C.waitingForFiles);
    expect(r.q<HTMLButtonElement>('.dwfs-wait button').hidden).toBe(false);
    expect(C.waitingForFiles).toBe("Waiting for game files... you'll enter as soon as they finish");
    expect(r.q<HTMLButtonElement>('.dwfs-play').disabled).toBe(true);
    r.q<HTMLButtonElement>('.dwfs-wait button').click();
    expect(r.cancels()).toBe(1);
    r.push(stateOf(sessionOf(), null));
    expect(r.q('.dwfs-live').textContent).toBe('');
    expect(r.q<HTMLButtonElement>('.dwfs-wait button').hidden).toBe(true);
    expect(r.q<HTMLButtonElement>('.dwfs-play').disabled).toBe(false);
  });

  it('picking another character while Play waits cancels that Play', async () => {
    const r = await viewRig({ play: { guid: AERIN, phase: 'waiting' } });
    r.card("Tal'mor").click();
    expect(r.cancels()).toBe(1);
  });

  it('after the hand-off the screen is locked: Entering..., no Play, no other pick, no Create', async () => {
    const r = await viewRig({ play: { guid: AERIN, phase: 'handed' } });
    expect(r.q('.dwfs-play').textContent).toBe(C.entering);
    expect(r.q<HTMLButtonElement>('.dwfs-play').disabled).toBe(true);
    expect(r.card("Tal'mor").getAttribute('aria-disabled')).toBe('true');
    expect(r.q<HTMLButtonElement>('.dwfs-create').disabled).toBe(true);
    r.q<HTMLButtonElement>('.dwfs-play').click();
    expect(r.plays).toEqual([]);
  });

  it('"Create a new character" opens the creator; with every slot taken it is off and says why; with no creator it is absent', async () => {
    const r = await viewRig();
    const b = r.q<HTMLButtonElement>('.dwfs-create');
    expect(b.textContent).toBe(TODO_COPY.createNew);
    b.click();
    expect(r.creates()).toBe(1);
    expect(r.q('.dwfs-note').hidden).toBe(true);

    const full = await viewRig({ session: sessionOf({ slotCount: 4 }) });
    expect(full.q<HTMLButtonElement>('.dwfs-create').disabled).toBe(true);
    full.q<HTMLButtonElement>('.dwfs-create').click();
    expect(full.creates()).toBe(0);
    expect(full.q('.dwfs-note').hidden).toBe(false);
    expect(full.q('.dwfs-note').textContent).toBe(fill(C.slotsFull, { n: 4 }));

    const none = await viewRig({ create: false });
    expect(none.view.el.querySelector('.dwfs-create')).toBeNull();
  });
});

describe('the view: dispose', () => {
  it('frees the preview and its status listener, the window listener and the fit flags', async () => {
    const win = await loadDomWindow({ innerWidth: 1920, innerHeight: 940 });
    const doc = win.document as Document;
    const root = doc.createElement('div');
    root.id = FRONT_DOOR_ROOT_ID;
    doc.body.append(root);
    const added: string[] = [];
    const removed: string[] = [];
    const add = win.addEventListener.bind(win), rem = win.removeEventListener.bind(win);
    win.addEventListener = (t: string, ...a: unknown[]) => { added.push(t); return add(t, ...a); };
    win.removeEventListener = (t: string, ...a: unknown[]) => { removed.push(t); return rem(t, ...a); };
    const p = new FakeLookPreview();
    const view = createSelectView({ doc, win, createPreview: () => p, play: () => undefined, cancelPlay: () => undefined, memory: memoryOf(), now: () => NOW });
    root.append(view.el);
    view.update(stateOf(sessionOf()));
    expect(root.dataset.fit).toBe('fit');
    expect(added.filter((t) => t === 'resize')).toHaveLength(1);
    view.dispose?.();
    view.dispose?.(); // idempotent
    expect(p.disposed).toBe(1);
    expect(p.offs).toBe(1);
    expect(removed.filter((t) => t === 'resize')).toHaveLength(1);
    expect(root.dataset.fit).toBeUndefined();
    p.emit({ state: 'loading' } as PreviewStatus); // a late event after dispose changes nothing
    view.update(stateOf(sessionOf({ username: 'late' })));
    expect(view.el.querySelector('.dwfs-title-name')!.textContent).toBe('Aerin Vale');
  });
});

// -------------------------------------------------------------------------
// The door around it.

interface DoorRig {
  door: FrontDoor; doc: Document; win: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  lists: HeadlessListOptions[]; plays: Array<{ guid: number; name: string; username: string; password: string }>;
  previews: FakeLookPreview[]; setOutcome(o: ListOutcome): void;
}
const listed = (characters = SLOTS, summaries: CharacterSummaries | null = golden(), slotCount = 11): ListOutcome => ({ kind: 'listed', accountName: 'lanternrunner', slotCount, characters, summaries });

async function doorRig(o: { outcome?: ListOutcome; saveFails?: string | true; creator?: boolean; size?: { w: number; h: number }; onPlayThrows?: boolean } = {}): Promise<DoorRig> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const win: any = await loadDomWindow({ innerWidth: o.size?.w ?? 1920, innerHeight: o.size?.h ?? 940 });
  const doc = win.document as Document;
  let outcome = o.outcome ?? listed();
  const lists: HeadlessListOptions[] = [];
  const plays: DoorRig['plays'] = [];
  const previews: FakeLookPreview[] = [];
  const door = createFrontDoor({
    doc,
    // The ACE release gate's timing is covered in verify-dreamweave-frontdoor-handoff.ts: here it never waits.
    clock: instantClock(),
    account: { server: 'dreamweave', bridgeUrl: 'wss://relay.test/relay', welcomeDelayMs: 0, list: async (opts) => { lists.push(opts); return outcome; }, save: async () => { if (o.saveFails) throw new Error(o.saveFails === true ? 'blocked' : o.saveFails); }, getStored: async () => null },
    files: { client: () => ({ start: () => new Promise(() => undefined), cancel: async () => ({ ok: true }), readState: async () => null, onProgress: () => () => undefined }) as unknown as FilesClientLike, pick: async () => [] },
    creator: o.creator === false ? undefined : {
      loadCatalog: () => new Promise(() => undefined),
      create: async () => ({ kind: 'error' as const, message: 'unused' }),
    },
    selectPreview: () => { const p = new FakeLookPreview(); previews.push(p); return p; },
    onPlay: (slot, session) => { plays.push({ guid: slot.guid, name: slot.name, username: session.username, password: session.password }); if (o.onPlayThrows) throw new Error('boom'); },
  });
  await ticks(2);
  return { door, doc, win, lists, plays, previews, setOutcome: (x) => { outcome = x; } };
}
async function signIn(r: DoorRig): Promise<void> {
  const set = (id: string, v: string): void => { const i = r.doc.getElementById(id) as HTMLInputElement; i.value = v; i.dispatchEvent(new r.win.Event('input', { bubbles: true })); };
  set('dwfd-acct', 'lanternrunner'); set('dwfd-pw', 'hunter2hunter2');
  r.doc.querySelector('form')!.dispatchEvent(new r.win.Event('submit', { cancelable: true, bubbles: true }));
  await ticks(12);
}
const dq = <E extends Element = HTMLElement>(r: DoorRig, sel: string): E => { const e = r.doc.querySelector<E>(sel); if (!e) throw new Error(`no ${sel}`); return e; };
const dcard = (r: DoorRig, name: string): HTMLButtonElement => { const e = [...r.doc.querySelectorAll<HTMLButtonElement>('.dwfs-card')].find((b) => b.querySelector('.dwfs-card-name')!.textContent === name); if (!e) throw new Error(`no card ${name}`); return e; };

describe('the door: sign-in and the select screen', () => {
  it('Continue asks for the summaries, joins them into the session, and lands on the select screen', async () => {
    const r = await doorRig();
    await signIn(r);
    expect(r.lists).toHaveLength(1);
    expect(r.lists[0]).toMatchObject({ username: 'lanternrunner', withSummaries: true });
    expect(r.door.state().view).toBe('character');
    expect(r.door.state().session!.summaries!.characters.map((c) => c.name)).toEqual(['Aerin Vale', "Tal'mor"]);
    expect(dq(r, '.dwfs-title-name').textContent).toBe('Aerin Vale');
    expect(dq(r, '.dwfs-h1').textContent).toBe(C.heading);
    expect(r.previews).toHaveLength(1);
    expect(r.previews[0].looks[0].owner).toEqual({ heritage: 1, gender: 1 });
  });

  it('an older server (no summaries) gives names-only cards and the silhouette', async () => {
    const r = await doorRig({ outcome: listed(SLOTS, null) });
    await signIn(r);
    expect(r.door.state().session!.summaries).toBeNull();
    expect([...r.doc.querySelectorAll('.dwfs-card-name')].map((e) => e.textContent)).toEqual(['Aerin Vale', 'Bryn Nameonly', "Tal'mor", 'Old Hero']);
    expect(r.previews[0].looks).toEqual([]); // no summary, no heritage or sex: the silhouette
    expect(dq(r, '.dwfs-sil').style.display).toBe('');
  });

  it('a list that says nothing about summaries at all (the old shape) is the same as null', async () => {
    const o = listed(SLOTS, null);
    delete (o as { summaries?: unknown }).summaries;
    const r = await doorRig({ outcome: o });
    await signIn(r);
    expect(r.door.state().session!.summaries).toBeNull();
  });

  it('the select screen fits the window like the creator: data-fit at 1920x940 and 1100x640, stacked below, gone on leaving', async () => {
    for (const [w, h, fit, compact] of [[1920, 940, 'fit', '0'], [1100, 640, 'fit', '1'], [900, 1000, 'stack', '0']] as const) {
      const r = await doorRig({ size: { w, h } });
      await signIn(r);
      const root = r.door.root;
      expect([root.dataset.fit, root.dataset.compact], `${w}x${h}`).toEqual([fit, compact]);
      r.door.signOut();
      expect(root.dataset.fit).toBeUndefined();
    }
  });

  it('"Create a new character" opens the creator; coming back re-lists the account (with summaries) and keeps a character recorded meanwhile', async () => {
    const r = await doorRig();
    await signIn(r);
    dq<HTMLButtonElement>(r, '.dwfs-create').click();
    await ticks(2);
    expect(r.door.state().view).toBe('creator');
    expect(r.lists).toHaveLength(1);
    const newGuid = 1342177299;
    r.setOutcome(listed([...SLOTS, slot(newGuid, 'Aelith Vane')], { enabled: true, characters: [...golden().characters, { ...golden().characters[1], guid: newGuid, name: 'Aelith Vane', level: 1, last_played_unix: null }] }));
    r.door.show('character');
    await ticks(6);
    expect(r.lists).toHaveLength(2);
    expect(r.lists[1]).toMatchObject({ username: 'lanternrunner', password: 'hunter2hunter2', withSummaries: true });
    const aelith = dcard(r, 'Aelith Vane');
    expect(aelith.querySelector('.dwfs-card-level')!.textContent).toBe('Level 1');
  });

  it('a failed re-list keeps what the screen had; a first arrival after sign-in does not re-list', async () => {
    const r = await doorRig();
    await signIn(r);
    expect(r.lists).toHaveLength(1);
    dq<HTMLButtonElement>(r, '.dwfs-create').click();
    await ticks(2);
    r.setOutcome({ kind: 'unreachable' });
    r.door.show('character');
    await ticks(6);
    expect(r.lists).toHaveLength(2);
    expect([...r.doc.querySelectorAll('.dwfs-card-name')].map((e) => e.textContent)).toEqual(['Aerin Vale', "Tal'mor", 'Bryn Nameonly', 'Old Hero']);
  });

  it('with no creator wired the screen has no Create button', async () => {
    const r = await doorRig({ creator: false });
    await signIn(r);
    expect(r.doc.querySelector('.dwfs-create')).toBeNull();
  });
});

describe('the door: Play and the hand-off seam', () => {
  it('files ready: Play calls onPlay once with the slot and the signed-in session, and the screen locks', async () => {
    const r = await doorRig();
    r.door.markFilesReady();
    await signIn(r);
    dcard(r, "Tal'mor").click();
    dq<HTMLButtonElement>(r, '.dwfs-play').click();
    expect(r.plays).toEqual([{ guid: TALMOR, name: "Tal'mor", username: 'lanternrunner', password: 'hunter2hunter2' }]);
    expect(r.door.state().play).toEqual({ guid: TALMOR, phase: 'handed' });
    expect(dq(r, '.dwfs-play').textContent).toBe(C.entering);
    dq<HTMLButtonElement>(r, '.dwfs-play').click();
    r.door.markFilesReady();
    await ticks(2);
    expect(r.plays).toHaveLength(1);
  });

  it('files not ready: Play waits (nothing fires), says so, and fires once as soon as the files finish', async () => {
    const r = await doorRig();
    await signIn(r);
    dq<HTMLButtonElement>(r, '.dwfs-play').click();
    await ticks(2);
    expect(r.plays).toEqual([]);
    expect(r.door.state().play).toEqual({ guid: AERIN, phase: 'waiting' });
    expect(dq(r, '.dwfs-live').textContent).toBe(C.waitingForFiles);
    expect(dq<HTMLButtonElement>(r, '.dwfs-play').disabled).toBe(true);
    r.door.markFilesReady();
    await ticks(2);
    expect(r.plays).toEqual([{ guid: AERIN, name: 'Aerin Vale', username: 'lanternrunner', password: 'hunter2hunter2' }]);
    expect(r.door.state().play).toEqual({ guid: AERIN, phase: 'handed' });
    r.door.markFilesReady();
    await ticks(2);
    expect(r.plays).toHaveLength(1);
  });

  it('Cancel while waiting: the files finishing later hands nothing off', async () => {
    const r = await doorRig();
    await signIn(r);
    dq<HTMLButtonElement>(r, '.dwfs-play').click();
    dq<HTMLButtonElement>(r, '.dwfs-wait button').click();
    expect(r.door.state().play).toBeNull();
    expect(dq(r, '.dwfs-live').textContent).toBe('');
    r.door.markFilesReady();
    await ticks(2);
    expect(r.plays).toEqual([]);
  });

  it('a waiting Play is dropped when another character is picked, when the creator opens, and on sign out', async () => {
    const r = await doorRig();
    await signIn(r);
    dq<HTMLButtonElement>(r, '.dwfs-play').click();
    dcard(r, "Tal'mor").click();
    expect(r.door.state().play).toBeNull();
    dq<HTMLButtonElement>(r, '.dwfs-play').click();
    expect(r.door.state().play).toEqual({ guid: TALMOR, phase: 'waiting' });
    dq<HTMLButtonElement>(r, '.dwfs-create').click();
    expect(r.door.state().play).toBeNull();
    r.door.show('character');
    await ticks(4);
    dq<HTMLButtonElement>(r, '.dwfs-play').click();
    expect(r.door.state().play).not.toBeNull();
    r.door.signOut();
    expect(r.door.state().play).toBeNull();
    r.door.markFilesReady();
    await ticks(2);
    expect(r.plays).toEqual([]);
  });

  it('a pending-deletion character cannot be played: its card does nothing and Play still means the selected one', async () => {
    const r = await doorRig({ outcome: listed([slot(AERIN, 'Aerin Vale'), slot(GONE, 'Old Hero', true)], null) });
    r.door.markFilesReady();
    await signIn(r);
    dcard(r, 'Old Hero').click();
    expect(dq(r, '.dwfs-title-name').textContent).toBe('Aerin Vale');
    dq<HTMLButtonElement>(r, '.dwfs-play').click();
    expect(r.plays.map((p) => p.guid)).toEqual([AERIN]);
  });

  it('an account whose only characters are pending deletion opens the creator, not a select screen with nothing to play', async () => {
    const r = await doorRig({ outcome: listed([slot(GONE, 'Old Hero', true)], null) });
    await signIn(r);
    expect(r.door.state().view).toBe('creator');
  });

  it('an onPlay that throws does not wedge the screen: Play is available again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const r = await doorRig({ onPlayThrows: true });
    r.door.markFilesReady();
    await signIn(r);
    dq<HTMLButtonElement>(r, '.dwfs-play').click();
    expect(r.plays).toHaveLength(1);
    expect(r.door.state().play).toBeNull();
    expect(dq<HTMLButtonElement>(r, '.dwfs-play').disabled).toBe(false);
  });

  it('the last character is remembered across a sign-out and sign-in on the same browser', async () => {
    const r = await doorRig();
    await signIn(r);
    dcard(r, "Tal'mor").click();
    r.door.signOut();
    await signIn(r);
    expect(dq(r, '.dwfs-title-name').textContent).toBe("Tal'mor");
  });
});

describe('the door: dispose', () => {
  it('disposing the door frees the select view\'s preview and window listener', async () => {
    const r = await doorRig();
    await signIn(r);
    expect(r.previews[0].disposed).toBe(0);
    r.door.dispose();
    expect(r.previews[0].disposed).toBe(1);
    expect(r.previews[0].offs).toBe(1);
  });

  it('leaving the select screen disposes its preview; coming back builds a fresh one', async () => {
    const r = await doorRig();
    await signIn(r);
    r.door.signOut();
    expect(r.previews[0].disposed).toBe(1);
    await signIn(r);
    expect(r.previews).toHaveLength(2);
    expect(r.previews[1].disposed).toBe(0);
  });
});

// -------------------------------------------------------------------------
describe('the session notice', () => {
  it('the select screen shows it as a persistent status line, and hides it when there is none', async () => {
    const r = await viewRig({ session: sessionOf({ notice: TODO_COPY.rememberFailed }) });
    const n = r.q('.dwfs-notice');
    expect(n.hidden).toBe(false);
    expect(n.textContent).toBe(TODO_COPY.rememberFailed);
    expect(n.getAttribute('role')).toBe('status');
    r.push(stateOf(sessionOf({ notice: null })));
    expect(n.hidden).toBe(true);
    expect(n.textContent).toBe('');
  });

  it('the creator shows it too (an account with no characters opens there first)', async () => {
    const r = await doorRig({ outcome: listed([], null), saveFails: ACCOUNT_RECORD_KEPT });
    await signIn(r);
    expect(r.door.state().view).toBe('creator');
    const n = dq(r, '.dwfc-wrap [role="status"]');
    expect(n.hidden).toBe(false);
    expect(n.textContent).toBe(TODO_COPY.recordKept);
    const ok = await doorRig({ outcome: listed([], null) });
    await signIn(ok);
    expect(dq(ok, '.dwfc-wrap [role="status"]').hidden).toBe(true);
  });
});

describe('the card list as a radio group (keyboard and screen reader)', () => {
  const key = (r: Awaited<ReturnType<typeof viewRig>>, el: Element, k: string) => el.dispatchEvent(new r.win.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));

  it('is a labelled radiogroup of radios with aria-checked and one roving tab stop (the selected card)', async () => {
    const r = await viewRig();
    const g = r.q('.dwfs-cards');
    expect(g.getAttribute('role')).toBe('radiogroup');
    expect(r.doc.getElementById(g.getAttribute('aria-labelledby')!)!.textContent).toBe(C.listHeading);
    expect(r.qa('.dwfs-card').every((c) => c.getAttribute('role') === 'radio')).toBe(true);
    expect(r.qa<HTMLButtonElement>('.dwfs-card').map((c) => c.tabIndex)).toEqual([0, -1, -1, -1]);
    r.card("Tal'mor").click();
    expect(r.qa<HTMLButtonElement>('.dwfs-card').map((c) => c.tabIndex)).toEqual([-1, 0, -1, -1]);
    expect(r.qa('.dwfs-card').map((c) => c.getAttribute('aria-checked'))).toEqual(['false', 'true', 'false', 'false']);
  });

  it('arrows, Home and End move the selection and the focus, wrap, and skip the pending deletion', async () => {
    const r = await viewRig();
    const a = r.card('Aerin Vale');
    key(r, a, 'ArrowDown');
    expect(r.q('.dwfs-title-name').textContent).toBe("Tal'mor");
    expect(r.doc.activeElement).toBe(r.card("Tal'mor"));
    key(r, r.card("Tal'mor"), 'ArrowRight');
    expect(r.q('.dwfs-title-name').textContent).toBe('Bryn Nameonly');
    key(r, r.card('Bryn Nameonly'), 'ArrowDown'); // Old Hero is skipped: wraps to the first
    expect(r.q('.dwfs-title-name').textContent).toBe('Aerin Vale');
    key(r, r.card('Aerin Vale'), 'ArrowUp'); // wraps back to the last playable
    expect(r.q('.dwfs-title-name').textContent).toBe('Bryn Nameonly');
    key(r, r.card('Bryn Nameonly'), 'Home');
    expect(r.q('.dwfs-title-name').textContent).toBe('Aerin Vale');
    key(r, r.card('Aerin Vale'), 'End');
    expect(r.q('.dwfs-title-name').textContent).toBe('Bryn Nameonly');
    expect(r.doc.activeElement).toBe(r.card('Bryn Nameonly'));
    expect(r.memory.sets.at(-1)).toEqual(['lanternrunner', BARE]);
    const before = r.q('.dwfs-title-name').textContent;
    key(r, r.card('Bryn Nameonly'), 'a'); // other keys do nothing
    expect(r.q('.dwfs-title-name').textContent).toBe(before);
  });

  it('a pending-deletion card is announced as disabled, is not a tab stop, and cannot be chosen', async () => {
    const r = await viewRig();
    const g = r.card('Old Hero');
    expect(g.getAttribute('aria-disabled')).toBe('true');
    expect(g.tabIndex).toBe(-1);
    g.click();
    expect(r.q('.dwfs-title-name').textContent).toBe('Aerin Vale');
  });

  it('the first state puts focus on the selected card, once; a redraw keeps the focus on the same character', async () => {
    const r = await viewRig({ memory: memoryOf({ lanternrunner: TALMOR }) });
    expect(r.doc.activeElement).toBe(r.card("Tal'mor"));
    r.card('Aerin Vale').focus();
    r.push(stateOf(sessionOf())); // no change: no refocus
    expect(r.doc.activeElement).toBe(r.card('Aerin Vale'));
    r.push(stateOf(sessionOf({ characters: [...SLOTS, slot(77, 'Zoe New')] }))); // rebuilds every card
    expect(r.doc.activeElement).toBe(r.card('Aerin Vale'));
    expect(r.doc.activeElement!.isConnected).toBe(true);
  });

  it('the live region is always in the page; its text changes for the waiting state and clears again', async () => {
    const r = await viewRig();
    const live = r.q('.dwfs-live');
    expect(live.getAttribute('role')).toBe('status');
    expect(live.textContent).toBe('');
    r.push(stateOf(sessionOf(), { guid: AERIN, phase: 'waiting' }));
    expect(r.q('.dwfs-live')).toBe(live); // the same node: nothing was inserted
    expect(live.textContent).toBe(C.waitingForFiles);
    r.push(stateOf(sessionOf(), null));
    expect(r.q('.dwfs-live')).toBe(live);
    expect(live.textContent).toBe('');
  });

  it('the last-played line says "New character" for a never-played one, and a date phrase otherwise', async () => {
    const r = await viewRig();
    expect(r.card("Tal'mor").textContent).toContain(C.newCharacter);
    expect(r.card('Aerin Vale').textContent).toContain('Last played 3 days ago');
    expect(r.card('Aerin Vale').textContent).not.toContain(C.newCharacter);
  });
});

describe('a waiting Play for a character that is no longer selected', () => {
  it('is cancelled when the state says so (the selection changed by another route, or the list moved on)', async () => {
    const r = await viewRig({ memory: memoryOf({ lanternrunner: TALMOR }) }); // selected: Tal'mor
    r.push(stateOf(sessionOf(), { guid: AERIN, phase: 'waiting' }));
    expect(r.cancels()).toBe(1);
    r.push(stateOf(sessionOf(), { guid: TALMOR, phase: 'waiting' })); // the selected one: kept
    expect(r.cancels()).toBe(1);
    r.push(stateOf(sessionOf(), { guid: AERIN, phase: 'handed' })); // handed is not waiting
    expect(r.cancels()).toBe(1);
  });
});

describe('names are text, never markup', () => {
  it('a character named with an <img onerror> renders as text on the card, the stage and the Play button', async () => {
    const evil = '<img src=x onerror=alert(1)>';
    const r = await viewRig({ session: sessionOf({ characters: [slot(5, evil)], summaries: null }) });
    expect(r.view.el.querySelector('img')).toBeNull();
    expect(r.card(evil).querySelector('.dwfs-card-name')!.textContent).toBe(evil);
    expect(r.q('.dwfs-title-name').textContent).toBe(evil);
    expect(r.q('.dwfs-play').textContent).toBe(`Play ${evil}`);
    expect(r.view.el.innerHTML).not.toContain('<img');
  });
});

describe('refresh keeps the screen when the answer is thin, and the newest call wins', () => {
  function flowRig(first: Session) {
    const store = createStore({ ...initialState(), view: 'character', session: first });
    const pending: Array<(o: ListOutcome) => void> = [];
    const lists: HeadlessListOptions[] = [];
    const flow = new AccountFlow(store, {
      server: 'dreamweave', bridgeUrl: 'wss://x', save: async () => undefined, getStored: async () => null, show: () => undefined,
      list: (opts) => { lists.push(opts); return new Promise<ListOutcome>((res) => pending.push(res)); },
    });
    return { store, flow, pending, lists };
  }

  it('a re-list with no summaries keeps the ones already there (levels stay)', async () => {
    const r = await doorRig();
    await signIn(r);
    dq<HTMLButtonElement>(r, '.dwfs-create').click();
    await ticks(2);
    r.setOutcome(listed(SLOTS, null));
    r.door.show('character');
    await ticks(6);
    expect(r.lists).toHaveLength(2);
    expect(r.door.state().session!.summaries!.characters.map((c) => c.level)).toEqual([126, 12]);
    expect(dcard(r, 'Aerin Vale').querySelector('.dwfs-card-level')!.textContent).toBe('Level 126');
  });

  it('two refreshes issue two lists and only the newest answer is applied, whatever order they return in', async () => {
    const r = flowRig(sessionOf({ summaries: null }));
    const a = r.flow.refresh();
    const b = r.flow.refresh();
    expect(r.lists).toHaveLength(2);
    const sumsB: CharacterSummaries = { enabled: true, characters: [{ ...golden().characters[0], level: 77 }] };
    const sumsA: CharacterSummaries = { enabled: true, characters: [{ ...golden().characters[0], level: 11 }] };
    r.pending[1](listed(SLOTS, sumsB));
    await b;
    r.pending[0](listed(SLOTS, sumsA)); // the older one returns last
    await a;
    expect(r.store.get().session!.summaries!.characters[0].level).toBe(77);
  });

  it('a refresh still running at sign out is dropped', async () => {
    const r = flowRig(sessionOf({ summaries: null }));
    const a = r.flow.refresh();
    r.flow.signOut();
    r.pending[0](listed(SLOTS, golden()));
    await a;
    expect(r.store.get().session).toBeNull();
  });
});

// -------------------------------------------------------------------------
describe('review round 3', () => {
  it('N1: a kit that says "unavailable" once (no WebGL) keeps the chip on that, whatever the selection does', async () => {
    const win = await loadDomWindow({ innerWidth: 1920, innerHeight: 940 });
    const doc = win.document as Document;
    const kit = new FakeLookPreview();
    kit.onStatus = (cb) => { cb({ state: 'unavailable', reason: 'no webgl' }); return () => undefined; }; // once, on subscribe; setLook says nothing
    const view = createSelectView({ doc, win, createPreview: () => kit, play: () => undefined, cancelPlay: () => undefined, memory: memoryOf(), now: () => NOW });
    doc.body.append(view.el);
    view.update(stateOf(sessionOf()));
    const chip = view.el.querySelector<HTMLElement>('.dwfs-chip')!;
    expect(chip.hidden).toBe(false);
    expect(chip.textContent).toBe(C.previewUnavailable);
    (view.el.querySelectorAll<HTMLElement>('.dwfs-card')[1]).click(); // a new selection
    expect(chip.textContent).toBe(C.previewUnavailable);
  });

  it('N1: a normal kit still shows loading on a new selection and clears on ready', async () => {
    const r = await viewRig();
    r.previews[0].emit({ state: 'ready' } as PreviewStatus);
    r.card("Tal'mor").click();
    expect(r.q('.dwfs-chip').textContent).toBe(C.previewLoading);
    r.previews[0].emit({ state: 'ready' } as PreviewStatus);
    expect(r.q('.dwfs-chip').hidden).toBe(true);
  });

  it('N2: a key with Alt, Ctrl, Meta or Shift is left to the browser (Alt+Left is Back)', async () => {
    const r = await viewRig();
    for (const mod of ['altKey', 'ctrlKey', 'metaKey', 'shiftKey'] as const) {
      const ev = new r.win.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true, [mod]: true });
      r.card('Aerin Vale').dispatchEvent(ev);
      expect(ev.defaultPrevented, mod).toBe(false);
      expect(r.q('.dwfs-title-name').textContent, mod).toBe('Aerin Vale');
    }
    const plain = new r.win.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true });
    r.card('Aerin Vale').dispatchEvent(plain);
    expect(plain.defaultPrevented).toBe(true);
  });

  it('N4: arriving does not steal focus from something already focused', async () => {
    const win = await loadDomWindow({ innerWidth: 1920, innerHeight: 940 });
    const doc = win.document as Document;
    const other = doc.createElement('input');
    doc.body.append(other);
    other.focus();
    const view = createSelectView({ doc, win, play: () => undefined, cancelPlay: () => undefined, memory: memoryOf(), now: () => NOW });
    doc.body.append(view.el);
    view.update(stateOf(sessionOf()));
    expect(doc.activeElement).toBe(other);
  });

  it('N3: a newer FAILED refresh does not discard an older success, and a newer success still beats an older one', async () => {
    const store = createStore({ ...initialState(), view: 'character', session: sessionOf({ summaries: null }) });
    const pending: Array<(o: ListOutcome) => void> = [];
    const flow = new AccountFlow(store, {
      server: 'dreamweave', bridgeUrl: 'wss://x', save: async () => undefined, getStored: async () => null, show: () => undefined,
      list: () => new Promise<ListOutcome>((res) => pending.push(res)),
    });
    const a = flow.refresh();
    const b = flow.refresh();
    pending[1]({ kind: 'unreachable' }); // the newer call fails first
    await b;
    pending[0](listed(SLOTS, golden())); // the older one succeeds afterwards
    await a;
    expect(store.get().session!.summaries!.characters.map((c) => c.level)).toEqual([126, 12]);
  });
});
