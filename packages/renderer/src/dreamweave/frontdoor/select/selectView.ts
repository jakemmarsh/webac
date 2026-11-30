/**
 * DreamWeave front door: the character select screen (the `character` view), from CharacterSelect.dc.html.
 *
 * Left: the account's characters as cards (name, level, detail, last played, offline bonus), highest level first, and
 * "Create a new character". Right: the selected character in a live paper doll (the preview kit's `createLookPreview`
 * fed the summary's `look`), its bonus, last played and Play. Play does not enter the world: it asks the door's
 * hand-off seam (`deps.play`), which fires `onPlay` now or when the game files are ready.
 *
 * The data is the session's CharacterList slots joined to the summaries (model.ts). No summaries = names-only cards
 * and the default body; the screen is fully usable that way.
 */
import { SELECT_COPY as C, TODO_COPY, fill } from '../copy.js';
import { h, ICONS, message } from '../kit.js';
import { fitCompact, fitMode } from '../creator/fit.js';
import type { FrontDoorState } from '../state.js';
import type { ViewHandle } from '../frontDoor.js';
import type { CharacterLook } from '../../select/summaries.js';
import type { LookOptions, LookOwner, PreviewStatus } from '../preview/index.js';
import { buildCards, pickSelection, slotsFull, type CardVm } from './model.js';
import { installSelectStyle } from './css.js';
import type { SelectionMemory } from './remember.js';

/** The slice of the preview kit's LookPreview the view drives (a test passes a fake). */
export interface LookPreviewLike {
  /** `opts.useLocal`: the game files are ready, so pieces the hosted set lacks may come from the player's own portal.dat. */
  setLook(look: CharacterLook | null, owner: LookOwner, opts?: LookOptions): Promise<void>;
  rotate(deltaRad: number): void;
  onStatus(cb: (s: PreviewStatus) => void): () => void;
  dispose(): void;
}

export interface SelectViewDeps {
  doc: Document;
  /** The paper doll on `canvas`; null (or absent) = no preview. */
  createPreview?: (canvas: HTMLCanvasElement) => LookPreviewLike | null;
  /** Open the creator. Absent = the screen offers no "Create a new character". */
  onCreate?: () => void;
  /** Play pressed for this guid (the door's hand-off seam: now, or when the game files are ready). */
  play(guid: number): void;
  /** Cancel a Play that is waiting for the game files. */
  cancelPlay(): void;
  /** Open the Game files screen (the waiting line's link). Absent = no link. */
  openFiles?: () => void;
  memory: SelectionMemory;
  now?: () => Date;
  /** The window whose size drives the fit rule (default: the document's). */
  win?: Window | null;
}

const ROTATE_STEP = Math.PI / 8;
const SVG_NS = 'http://www.w3.org/2000/svg';
const TURN = {
  left: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"></path><path d="M3 3v5h5"></path>',
  right: '<path d="M21 12a9 9 0 1 1-3-6.7L21 8"></path><path d="M21 3v5h-5"></path>',
  moon: '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"></path>',
} as const;
/** The design's placeholder figure (CharacterSelect.dc.html): shown for a character with no summary. */
const SILHOUETTE = '<ellipse cx="100" cy="384" rx="62" ry="10" fill="#000" opacity="0.35"></ellipse><g fill="#2b4170" stroke="#4d6aa3" stroke-width="1.5"><circle cx="100" cy="52" r="26"></circle><path d="M70 92 Q100 80 130 92 L142 200 Q100 212 58 200 Z"></path><path d="M70 96 L46 196 L58 200 L80 120 Z"></path><path d="M130 96 L154 196 L142 200 L120 120 Z"></path><path d="M62 198 L76 380 L96 380 L100 230 L104 380 L124 380 L138 198 Z"></path></g>';
function svgIcon(doc: Document, name: keyof typeof TURN, size: number): SVGElement {
  const s = doc.createElementNS(SVG_NS, 'svg');
  s.setAttribute('aria-hidden', 'true'); s.setAttribute('width', String(size)); s.setAttribute('height', String(size));
  s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('fill', 'none'); s.setAttribute('stroke', 'currentColor'); s.setAttribute('stroke-width', '2');
  s.innerHTML = TURN[name];
  return s;
}

let seq = 0;

export function createSelectView(deps: SelectViewDeps): ViewHandle {
  installSelectStyle(deps.doc);
  const view = new SelectView(deps, ++seq);
  return { el: view.el, update: (s) => view.onState(s), dispose: () => view.dispose() };
}

class SelectView {
  readonly el: HTMLElement;
  private disposed = false;
  private cards: CardVm[] = [];
  private selected: number | null = null;
  private user: string | null = null;
  private slotsRef: unknown = null;
  private summariesRef: unknown = null;
  private state: Readonly<FrontDoorState> | null = null;
  private preview: LookPreviewLike | null = null;
  private previewOff: (() => void) | null = null;
  private previewKey = '';
  private status: PreviewStatus | null = null;
  private winCleanup: (() => void) | null = null;

  private noticeEl!: HTMLElement;
  private canvas!: HTMLCanvasElement; private silhouette!: SVGElement;
  private focusedOnce = false;
  private cardsBox!: HTMLElement;
  private createBtn: HTMLButtonElement | null = null;
  private createNote!: HTMLElement;
  private titleName!: HTMLElement; private titleSub!: HTMLElement;
  private bonusBox!: HTMLElement; private bonusValue!: HTMLElement;
  private chipEl!: HTMLElement; private emptyEl!: HTMLElement; private gearNoteEl!: HTMLElement;
  private lastEl!: HTMLElement; private playBtn!: HTMLButtonElement;
  private filesLink!: HTMLButtonElement; private waitBox!: HTMLElement; private liveEl!: HTMLElement; private cancelBtn!: HTMLButtonElement;
  private cardEls = new Map<number, HTMLButtonElement>();

  constructor(private readonly deps: SelectViewDeps, n: number) {
    const d = deps.doc;
    const uid = `dwfs${n}`;
    this.el = h(d, 'div', 'dwfs');
    const h1 = h(d, 'h1', 'dwfs-h1', C.heading);
    // The session's note (Remember me could not save, or kept another account's record): one persistent status line.
    this.noticeEl = message(d, 'info');
    this.noticeEl.classList.add('dwfs-notice');
    this.noticeEl.hidden = true;

    // left: the list
    const listH = h(d, 'h2', 'dwfs-h2', C.listHeading);
    listH.id = `${uid}-chars`;
    this.cardsBox = h(d, 'div', 'dwfs-cards');
    this.cardsBox.setAttribute('role', 'radiogroup');
    this.cardsBox.setAttribute('aria-labelledby', listH.id);
    this.cardsBox.addEventListener('keydown', (e) => this.onKey(e));
    this.createNote = h(d, 'p', 'dwfs-note');
    this.createNote.hidden = true;
    const list = h(d, 'section', 'dwfs-list', listH, this.cardsBox);
    list.setAttribute('aria-labelledby', listH.id);
    if (deps.onCreate) {
      const b = h(d, 'button', 'dwfs-create', ICONS.plus(d), TODO_COPY.createNew);
      b.type = 'button';
      b.addEventListener('click', () => { if (!b.disabled) deps.onCreate!(); });
      this.createBtn = b;
      list.append(b, this.createNote);
    }

    // right: the stage
    const canvas = h(d, 'canvas', 'dwfs-canvas');
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', C.previewLabel);
    this.canvas = canvas;
    const sil = d.createElementNS(SVG_NS, 'svg');
    sil.setAttribute('class', 'dwfs-sil'); sil.setAttribute('viewBox', '0 0 200 400'); sil.setAttribute('role', 'img'); sil.setAttribute('aria-label', C.silhouetteLabel);
    sil.innerHTML = SILHOUETTE;
    sil.style.display = 'none';
    this.silhouette = sil;
    this.titleName = h(d, 'div', 'dwfs-title-name');
    this.titleSub = h(d, 'div', 'dwfs-title-sub');
    const title = h(d, 'div', 'dwfs-title', this.titleName, this.titleSub);
    this.bonusValue = h(d, 'div', 'dwfs-bonus-value');
    this.bonusBox = h(d, 'div', 'dwfs-bonus', h(d, 'div', 'dwfs-bonus-head', svgIcon(d, 'moon', 16), C.bonusHeading), this.bonusValue, h(d, 'div', 'dwfs-bonus-sub', C.bonusSub));
    this.bonusBox.hidden = true;
    this.chipEl = h(d, 'div', 'dwfs-chip');
    this.chipEl.setAttribute('role', 'status');
    this.chipEl.hidden = true;
    this.gearNoteEl = h(d, 'div', 'dwfs-gearnote', C.gearNeedsFiles);
    this.gearNoteEl.hidden = true;
    this.emptyEl = h(d, 'div', 'dwfs-empty', C.nothingToPlay);
    this.emptyEl.hidden = true;
    const turn = (name: 'left' | 'right', label: string, dir: number): HTMLButtonElement => {
      const b = h(d, 'button', 'dwfs-step');
      b.type = 'button';
      b.setAttribute('aria-label', label);
      b.append(svgIcon(d, name, 18));
      b.addEventListener('click', () => this.preview?.rotate(dir * ROTATE_STEP));
      return b;
    };
    const tools = h(d, 'div', 'dwfs-tools', turn('left', C.turnLeft, 1), turn('right', C.turnRight, -1));
    const doll = h(d, 'div', 'dwfs-doll', canvas, sil, title, this.bonusBox, this.chipEl, this.gearNoteEl, this.emptyEl, tools);

    this.lastEl = h(d, 'span', 'dwfs-last');
    this.playBtn = h(d, 'button', 'dwfs-play');
    this.playBtn.type = 'button';
    this.playBtn.addEventListener('click', () => this.onPlay());
    // One live region that is always in the page: its text changes when Play is waiting for the files, so a screen reader
    // announces it (a region inserted together with its text is often missed).
    this.liveEl = h(d, 'span', 'dwfs-live');
    this.liveEl.setAttribute('role', 'status');
    this.cancelBtn = h(d, 'button', 'dwfd-linkbtn', C.cancelWait);
    this.cancelBtn.type = 'button';
    this.cancelBtn.hidden = true;
    this.cancelBtn.addEventListener('click', () => deps.cancelPlay());
    // Waiting with the files neither downloading nor ready (nothing is on its way): a way to the Game files screen.
    this.filesLink = h(d, 'button', 'dwfs-openfiles', C.openFiles);
    this.filesLink.type = 'button';
    this.filesLink.hidden = true;
    this.filesLink.addEventListener('click', () => deps.openFiles?.());
    this.waitBox = h(d, 'div', 'dwfs-wait', this.liveEl, this.cancelBtn, this.filesLink);
    // The Play button and its wait line sit at the top of the character list (upper left), not under the doll.
    const playBox = h(d, 'div', 'dwfs-playbox', this.playBtn, this.waitBox);
    list.prepend(playBox);
    const foot = h(d, 'div', 'dwfs-foot', this.lastEl);
    const stage = h(d, 'section', 'dwfs-stage', doll, foot);
    stage.setAttribute('aria-label', C.stageLabel);

    this.el.append(h1, this.noticeEl, h(d, 'div', 'dwfs-cols', list, stage));
    this.attachPreview(canvas);
    const w = this.win();
    if (w) { const on = (): void => this.applyFit(); w.addEventListener('resize', on); this.winCleanup = () => w.removeEventListener('resize', on); }
  }

  // -- lifecycle ----------------------------------------------------------

  dispose(): void {
    this.disposed = true;
    this.winCleanup?.();
    this.winCleanup = null;
    this.previewOff?.();
    this.previewOff = null;
    try { this.preview?.dispose(); } catch { /* already gone */ }
    this.preview = null;
    const root = this.rootEl();
    if (root) { root.removeAttribute('data-fit'); root.removeAttribute('data-compact'); }
  }

  private rootEl(): HTMLElement | null { return this.el.closest<HTMLElement>('#dreamweave-front-door'); }
  private win(): Window | null { return this.deps.win === undefined ? this.deps.doc.defaultView : this.deps.win; }
  private applyFit(): void {
    const w = this.win();
    const root = this.rootEl();
    if (!w || !root) return;
    root.dataset.fit = fitMode(w.innerWidth, w.innerHeight);
    root.dataset.compact = fitCompact(w.innerWidth, w.innerHeight) ? '1' : '0';
  }

  // -- state --------------------------------------------------------------

  onState(s: Readonly<FrontDoorState>): void {
    if (this.disposed) return;
    this.state = s;
    this.applyFit();
    const session = s.session;
    this.noticeEl.hidden = !session?.notice;
    this.noticeEl.textContent = session?.notice ?? '';
    const kind = session?.noticeKind === 'error' ? 'error' : 'info';
    if (this.noticeEl.dataset.kind !== kind) { this.noticeEl.dataset.kind = kind; this.noticeEl.setAttribute('role', kind === 'error' ? 'alert' : 'status'); }
    const user = session?.username ?? null;
    if (user !== this.user || session?.characters !== this.slotsRef || session?.summaries !== this.summariesRef) {
      const userChanged = user !== this.user;
      this.user = user;
      this.slotsRef = session?.characters ?? null;
      this.summariesRef = session?.summaries ?? null;
      this.cards = session ? buildCards(session.characters, session.summaries, (this.deps.now ?? (() => new Date()))()) : [];
      const keep = !userChanged && this.selected !== null && this.cards.some((c) => c.guid === this.selected && !c.deleted);
      if (!keep) this.selected = pickSelection(this.cards, user ? this.deps.memory.get(user) : null);
      this.renderCards();
    }
    // A Play that is waiting for the files belongs to a character that is no longer the selected one.
    if (s.play?.phase === 'waiting' && s.play.guid !== this.selected) this.deps.cancelPlay();
    this.renderCreate();
    this.renderStage();
    this.renderPlay();
    this.focusFirst();
  }

  private focusFirst(): void {
    if (this.focusedOnce || this.selected === null) return;
    this.focusedOnce = true;
    // Only from nowhere: something the player (or another screen) already focused keeps it.
    const at = this.deps.doc.activeElement;
    if (at && at !== this.deps.doc.body) return;
    try { this.cardEls.get(this.selected)?.focus(); } catch { /* detached */ }
  }

  private current(): CardVm | null { return this.cards.find((c) => c.guid === this.selected) ?? null; }

  private locked(): boolean { return this.state?.play?.phase === 'handed'; }

  private renderCards(): void {
    const d = this.deps.doc;
    const active = d.activeElement as HTMLElement | null;
    const hadFocus = active && this.cardsBox.contains(active) ? Number(active.dataset.guid) : null;
    this.cardEls.clear();
    const els: HTMLElement[] = [];
    for (const c of this.cards) {
      const top = h(d, 'span', 'dwfs-card-top', h(d, 'span', 'dwfs-card-name', c.name), c.level !== null && h(d, 'span', 'dwfs-card-level', fill(C.level, { n: c.level })));
      const b = h(d, 'button', 'dwfs-card', top);
      b.type = 'button';
      b.setAttribute('role', 'radio');
      b.dataset.guid = String(c.guid);
      if (c.deleted) {
        // Announced as unavailable but still reachable by pointer; it cannot be chosen.
        b.setAttribute('aria-disabled', 'true');
        b.append(h(d, 'span', 'dwfs-card-gone', C.beingDeleted));
      } else {
        if (c.detail) b.append(h(d, 'span', 'dwfs-card-detail', c.detail));
        const last = this.lastText(c);
        if (last !== null || c.bonus !== null) {
          b.append(h(d, 'span', 'dwfs-card-meta', last !== null && h(d, 'span', '', last), c.bonus !== null && h(d, 'span', 'dwfs-card-bonus', c.bonus)));
        }
      }
      b.addEventListener('click', () => this.pick(c.guid));
      this.cardEls.set(c.guid, b);
      els.push(b);
    }
    this.cardsBox.replaceChildren(...els);
    this.syncPressed();
    if (hadFocus !== null) { try { this.cardEls.get(hadFocus)?.focus(); } catch { /* detached */ } }
  }

  /** "Last played 3 days ago", "New character" for one never played, null without a summary. */
  private lastText(c: CardVm): string | null {
    if (c.lastPlayed === null) return null;
    return c.neverPlayed ? C.newCharacter : fill(C.lastPlayed, { when: c.lastPlayed });
  }

  /** Radio state and the roving tabindex: the selected card is the one tab stop (the first playable one when none is). */
  private syncPressed(): void {
    const lock = this.locked();
    const stop = this.selected ?? this.cards.find((c) => !c.deleted)?.guid ?? null;
    for (const [guid, b] of this.cardEls) {
      const gone = this.cards.find((c) => c.guid === guid)?.deleted ?? false;
      b.setAttribute('aria-checked', String(guid === this.selected));
      b.tabIndex = guid === stop ? 0 : -1;
      if (gone || lock) b.setAttribute('aria-disabled', 'true'); else b.removeAttribute('aria-disabled');
    }
  }

  /** Arrow keys, Home and End move the selection (and the focus) over the playable cards; pending deletions are skipped. */
  private onKey(e: KeyboardEvent): void {
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return; // Alt+Left is the browser's Back, and so on
    const playable = this.cards.filter((c) => !c.deleted);
    if (playable.length === 0 || this.locked()) return;
    const at = playable.findIndex((c) => c.guid === this.selected);
    let to = -1;
    if (e.key === 'ArrowDown' || e.key === 'ArrowRight') to = at < 0 ? 0 : (at + 1) % playable.length;
    else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') to = at < 0 ? playable.length - 1 : (at - 1 + playable.length) % playable.length;
    else if (e.key === 'Home') to = 0;
    else if (e.key === 'End') to = playable.length - 1;
    if (to < 0) return;
    e.preventDefault();
    const guid = playable[to].guid;
    this.pick(guid);
    try { this.cardEls.get(guid)?.focus(); } catch { /* detached */ }
  }

  private pick(guid: number): void {
    if (this.locked() || guid === this.selected) return;
    const card = this.cards.find((c) => c.guid === guid);
    if (!card || card.deleted) return;
    // A Play that is still waiting for the files was for the previous character.
    if (this.state?.play?.phase === 'waiting') this.deps.cancelPlay();
    this.selected = guid;
    if (this.user) this.deps.memory.set(this.user, guid);
    this.syncPressed();
    this.renderStage();
    this.renderPlay();
  }

  private renderCreate(): void {
    const b = this.createBtn;
    if (!b) return;
    const session = this.state?.session;
    const full = !!session && slotsFull(session.slotCount, session.characters.length);
    b.disabled = full || this.locked();
    this.createNote.hidden = !full;
    this.createNote.textContent = full ? fill(C.slotsFull, { n: session!.slotCount }) : '';
  }

  private renderStage(): void {
    const c = this.current();
    this.emptyEl.hidden = c !== null;
    this.titleName.textContent = c?.name ?? '';
    this.titleSub.textContent = c?.headline ?? '';
    this.bonusBox.hidden = !c || c.bonus === null;
    this.bonusValue.textContent = c?.bonus ?? '';
    this.lastEl.textContent = c ? this.lastText(c) ?? '' : '';
    this.pushPreview(c);
    this.renderChip();
  }

  private renderPlay(): void {
    const c = this.current();
    const play = this.state?.play ?? null;
    const mine = !!c && play?.guid === c.guid;
    const waiting = mine && play!.phase === 'waiting';
    this.playBtn.hidden = !c;
    this.playBtn.disabled = !c || mine;
    this.playBtn.textContent = mine && play!.phase === 'handed' ? C.entering : fill(C.play, { name: c?.name ?? '' });
    this.liveEl.textContent = waiting ? C.waitingForFiles : '';
    this.cancelBtn.hidden = !waiting;
    this.filesLink.hidden = !(waiting && !!this.deps.openFiles && this.state?.files.kind === 'choose');
    this.waitBox.dataset.active = waiting ? '1' : '0';
  }

  private onPlay(): void {
    const c = this.current();
    if (!c || c.deleted || this.locked()) return;
    if (this.user) this.deps.memory.set(this.user, c.guid);
    this.deps.play(c.guid);
  }

  // -- the preview --------------------------------------------------------

  private attachPreview(canvas: HTMLCanvasElement): void {
    if (!this.deps.createPreview) return;
    try { this.preview = this.deps.createPreview(canvas); } catch { this.preview = null; }
    this.previewOff = this.preview?.onStatus((s) => { this.status = s; this.renderChip(); }) ?? null;
  }

  /**
   * Show the selected character's look. A summary with a null look draws that heritage and sex's default figure; a
   * character with no summary at all has no heritage or sex to draw, so the design's silhouette stands in; with nobody
   * selected the doll is cleared.
   */
  private pushPreview(c: CardVm | null): void {
    const sum = c?.summary ?? null;
    const draw = !!sum;
    this.canvas.style.visibility = draw ? '' : 'hidden';
    this.silhouette.style.display = c && !sum ? '' : 'none';
    if (!this.preview || !c || !sum) return;
    const owner = { heritage: sum.heritage, gender: sum.gender };
    // Files becoming ready redraws a look once, now with the player's own portal.dat for the pieces the set lacks (a
    // null look draws the default figure, which the set always carries).
    const useLocal = this.state?.files.kind === 'ready' && sum.look !== null;
    const key = JSON.stringify([c.guid, owner, sum.look, useLocal]);
    if (key === this.previewKey) return;
    this.previewKey = key;
    // At once: the kit's own 'loading' only follows after 150 ms. A kit that said it cannot run (no WebGL) says so once and
    // never again, so that stays.
    if (this.status?.state !== 'unavailable') this.status = { state: 'loading' };
    void this.preview.setLook(sum.look, owner, { useLocal }).catch(() => undefined);
  }

  private renderChip(): void {
    const s = this.status;
    if (s?.state === 'loading') { this.chipEl.textContent = C.previewLoading; this.chipEl.hidden = false; }
    else if (s?.state === 'unavailable') { this.chipEl.textContent = C.previewUnavailable; this.chipEl.hidden = false; }
    else { this.chipEl.textContent = ''; this.chipEl.hidden = true; }
    this.renderGearNote();
  }

  /**
   * The quiet gear line: the shown look fell back to the base figure ('partial') and the game files are not ready,
   * so the player's own portal.dat has not been read for it yet. Once the files are ready the doll redraws with them,
   * so a 'partial' then is final and the line stays hidden. Only the hidden flag changes (no churn on other updates).
   */
  private renderGearNote(): void {
    const c = this.current();
    const show = this.status?.state === 'partial' && this.state?.files.kind !== 'ready' && !!c?.summary;
    if (this.gearNoteEl.hidden === show) this.gearNoteEl.hidden = !show;
  }
}

