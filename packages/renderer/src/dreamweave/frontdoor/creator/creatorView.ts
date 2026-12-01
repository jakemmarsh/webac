/**
 * DreamWeave front door: the one-screen character creator (Creator1.dc.html, owner-approved).
 *
 * Three columns: (1) your look, (2) Create + name + the live paper doll, (3) how you play (starting styles,
 * attributes, skills). Every rule (credits, costs, what a preset lets the player edit, appearance bounds) comes from
 * onboarding/creatorState.ts over the catalog; this file only draws state and routes clicks into it.
 *
 * Updating: regions are rebuilt from the creator on every change and keyboard focus is put back on the same control
 * (`data-fk` keys), except the pieces that must survive a change in place: the name field, the search box and the
 * attribute sliders (a rebuilt slider would drop a drag).
 */
import type { AppearanceInfo } from '@ac/shared';
import type { CatalogLoad } from '../../onboarding/catalog.js';
import { ATTRIBUTE_KEYS, offeredPresets } from '../../onboarding/catalog.js';
import { CREATOR_COPY } from '../../onboarding/copy.js';
import type { ChargenRandomSource } from '../../../ui/ChargenRandomize.js';
import {
  allowedGenders, allowedHeritages, attributeCreditsLeft, canEditAppearance, canEditAttributes, heritageRow, isCustom, markCustom, offersProfession,
  nameAcceptable, randomize, setAttributeClamped, setGender, setHeritage, setName, skillCreditsLeft, skillEditMode, startCreator,
  stepSkill, switchPreset, type Creator,
} from '../../onboarding/creatorState.js';
import { creatorCharacterInfo } from '../../onboarding/encode.js';
import type { AppearanceDelta, PreviewStatus, SwatchRef } from '../preview/index.js';
import { CREATOR_FD_COPY as C, fill } from '../copy.js';
import { h, message, setButtonBusy, tip, type TipHandle } from '../kit.js';
import { heritageDisplayName } from '../../select/summaries.js';
import type { FrontDoorState } from '../state.js';
import type { ViewHandle } from '../frontDoor.js';
import { installCreatorStyle } from './css.js';
import { creatorFitCompact, creatorFitMode } from './fit.js';
import {
  applyLook, lookRows, lookTabs, lookTarget, popoverText, skillGroups, skillRow, swatchRef, type LookTab, type SkillRowVm,
} from './model.js';
import { heritageAugmentation } from './heritageAugs.js';
import { cryptoUnit, generateName } from './names.js';
import { startAreaFor } from './startArea.js';
import type { CreateCredentials, CreateResult } from './create.js';

/** The slice of the preview kit the creator drives (a test passes a fake). */
export interface PreviewLike {
  setAppearance(heritage: number, gender: number, appearance: AppearanceInfo): Promise<void>;
  prefetchIntent(delta: AppearanceDelta | null): void;
  rotate(deltaRad: number): void;
  zoom(step: number): void;
  onStatus(cb: (s: PreviewStatus) => void): () => void;
  /** Real colours for swatches (preview kit); absent = the swatches keep their placeholder. */
  swatchColors?(heritage: number, gender: number, refs: readonly SwatchRef[]): Promise<Array<string | null>>;
  dispose(): void;
}

export interface CreatorViewDeps {
  doc: Document;
  state(): Readonly<FrontDoorState>;
  loadCatalog(): Promise<CatalogLoad>;
  /** The paper doll on `canvas`; null (or absent) = no preview. */
  createPreview?: (canvas: HTMLCanvasElement) => PreviewLike | null;
  create(c: Creator, who: CreateCredentials): Promise<CreateResult>;
  /** The character exists on the server: list it in the session. Always runs, even when the view was left mid-create. */
  record(r: { name: string; guid: number; username: string }): void;
  /** Then leave the creator. Runs only while the creator is still on screen. */
  leave(): void;
  /** "Back to your characters" (offered only when the account has some). */
  onBack(): void;
  random?: ChargenRandomSource;
  warn?(message: string): void;
  /** The window whose size drives the fit rule (default: the document's). */
  win?: Window | null;
}

/** Turn right = what dragging right does: counter-clockwise seen from above, which the kit takes as negative. */
const ROTATE_STEP = Math.PI / 8;
const SVG_NS = 'http://www.w3.org/2000/svg';
const ICON = {
  prev: '<path d="M15 18l-6-6 6-6"></path>', next: '<path d="M9 18l6-6-6-6"></path>',
  up: '<path d="M6 15l6-6 6 6"></path>', down: '<path d="M6 9l6 6 6-6"></path>',
  left: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"></path><path d="M3 3v5h5"></path>', right: '<path d="M21 12a9 9 0 1 1-3-6.7L21 8"></path><path d="M21 3v5h-5"></path>',
  plus: '<path d="M12 5v14M5 12h14"></path>', minus: '<path d="M5 12h14"></path>',
  dice: '<rect x="4" y="4" width="16" height="16" rx="3"></rect><circle cx="9" cy="9" r="1" fill="currentColor"></circle><circle cx="15" cy="9" r="1" fill="currentColor"></circle><circle cx="12" cy="12" r="1" fill="currentColor"></circle><circle cx="9" cy="15" r="1" fill="currentColor"></circle><circle cx="15" cy="15" r="1" fill="currentColor"></circle>',
} as const;
function icon(doc: Document, name: keyof typeof ICON, size = 16, width = 2.5): SVGElement {
  const s = doc.createElementNS(SVG_NS, 'svg');
  s.setAttribute('aria-hidden', 'true'); s.setAttribute('width', String(size)); s.setAttribute('height', String(size));
  s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('fill', 'none'); s.setAttribute('stroke', 'currentColor'); s.setAttribute('stroke-width', String(width));
  s.innerHTML = ICON[name];
  return s;
}
function searchIcon(doc: Document): SVGElement {
  const s = doc.createElementNS(SVG_NS, 'svg');
  s.setAttribute('aria-hidden', 'true'); s.setAttribute('width', '14'); s.setAttribute('height', '14'); s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('fill', 'none'); s.setAttribute('stroke', '#8f9bb3'); s.setAttribute('stroke-width', '2.5');
  s.innerHTML = '<circle cx="11" cy="11" r="7"></circle><path d="M20 20l-4-4"></path>';
  return s;
}

let seq = 0;

export function createCreatorView(deps: CreatorViewDeps): ViewHandle {
  const { doc } = deps;
  installCreatorStyle(doc);
  const view = new CreatorView(deps, ++seq);
  // The session's note (Remember me could not save, or kept another account's record) shows above the creator too:
  // a persistent status line, hidden when there is none. The wrapper hands the creator the rest of the height.
  const notice = message(doc, 'info');
  notice.hidden = true;
  notice.style.flex = 'none';
  notice.style.margin = '0 0 12px';
  const wrap = h(doc, 'div', 'dwfc-wrap', notice, view.el);
  wrap.style.cssText = 'display:flex;flex-direction:column;flex:1 0 auto';
  view.el.style.height = 'auto';
  view.el.style.flex = '1 1 auto';
  view.el.style.minHeight = '0';
  const sync = (): void => {
    const note = deps.state().session?.notice ?? null;
    notice.hidden = !note;
    notice.textContent = note ?? '';
  };
  sync();
  return { el: wrap, update: () => { sync(); view.onState(); }, dispose: () => view.dispose() };
}

class CreatorView {
  readonly el: HTMLElement;
  private readonly uid: string;
  private c: Creator | null = null;
  private tab: LookTab = 'face';
  private query = '';
  private helpSkill: number | null = null;
  private busy = false;
  /** `isCustom` as the style chips last drew it: they are rebuilt only when it changes. */
  private styleCustom = false;
  private nameError: string | null = null;
  private banner: string | null = null;
  private town = '';
  private loadToken = 0;
  private disposed = false;
  private focusedOnOpen = false;
  private viaPointer = false;
  private preview: PreviewLike | null = null;
  private previewOff: (() => void) | null = null;
  private previewKey = '';
  private status: PreviewStatus | null = null;
  private readonly tips: TipHandle[] = [];
  private winCleanup: (() => void) | null = null;
  /** The name field holds what the player typed (false: it holds a generated suggestion). */
  private nameEdited = false;
  /** Resolved swatch colours by `heritage:gender:ref` (null = the set has none: the swatch shows its number). */
  private readonly swatchColors = new Map<string, string | null>();
  private readonly swatchAsked = new Set<string>();

  // regions
  private look!: HTMLElement; private styles!: HTMLElement;
  private heritageBox!: HTMLElement; private bodyBox!: HTMLElement; private tabsBox!: HTMLElement; private rowsBox!: HTMLElement; private lookSizers!: HTMLElement; private lookNote!: HTMLElement;
  private surpriseBtn!: HTMLButtonElement; private rerollBtn!: HTMLButtonElement;
  private createBtn!: HTMLButtonElement; private createTitle!: HTMLElement; private createSub!: HTMLElement;
  private nameInput!: HTMLInputElement; private nameErr!: HTMLElement; private startsIn!: HTMLElement; private bannerEl!: HTMLElement;
  private chipEl!: HTMLElement; private backRow!: HTMLElement; private backBtn!: HTMLButtonElement; private startBlocked = false;
  private pointsPill!: HTMLElement; private attrTipBox!: HTMLElement; private attrNote!: HTMLElement; private attrRows: Array<{ key: typeof ATTRIBUTE_KEYS[number]; input: HTMLInputElement; out: HTMLElement }> = [];
  private creditsPill!: HTMLElement; private skillNote!: HTMLElement; private list!: HTMLElement; private pop!: HTMLElement; private skillWrap!: HTMLElement;

  constructor(private readonly deps: CreatorViewDeps, n: number) {
    this.uid = `dwfc${n}`;
    this.el = h(deps.doc, 'div', 'dwfc-root');
    // Whether the last interaction was a pointer press: a re-focus after a rebuild must not look like keyboard focus then.
    this.el.addEventListener('pointerdown', () => { this.viaPointer = true; }, true);
    this.el.addEventListener('keydown', () => { this.viaPointer = false; for (const m of this.el.querySelectorAll('[data-mouse]')) m.removeAttribute('data-mouse'); }, true);
    this.el.style.height = '100%';
    this.showLoading();
    void this.load();
  }

  // -- lifecycle ----------------------------------------------------------

  onState(): void { this.applyFit(); this.renderCreateSub(); }

  /** The Create button's sub-line: whether the game files are still coming or already here. */
  private renderCreateSub(): void {
    if (!this.createSub) return;
    const text = this.deps.state().files?.kind === 'ready' ? C.createSubReady : C.createSub;
    if (this.createSub.textContent !== text) this.createSub.textContent = text;
  }

  dispose(): void {
    this.disposed = true;
    this.loadToken++;
    this.winCleanup?.();
    this.previewOff?.();
    try { this.preview?.dispose(); } catch { /* already gone */ }
    this.preview = null;
    for (const t of this.tips) t.dispose();
    const root = this.rootEl();
    if (root) { root.removeAttribute('data-fit'); root.removeAttribute('data-compact'); }
  }

  private rootEl(): HTMLElement | null { return this.el.closest<HTMLElement>('#dreamweave-front-door'); }
  private win(): Window | null { return this.deps.win === undefined ? this.deps.doc.defaultView : this.deps.win; }

  private applyFit(): void {
    const w = this.win();
    const root = this.rootEl();
    if (!w || !root) return;
    root.dataset.fit = creatorFitMode(w.innerWidth);
    root.dataset.compact = creatorFitCompact(w.innerWidth, w.innerHeight) ? '1' : '0';
  }

  private warn = (m: string): void => (this.deps.warn ?? ((x: string) => console.warn(x)))(m);

  // -- catalog ------------------------------------------------------------

  private showLoading(): void {
    this.el.replaceChildren(h(this.deps.doc, 'p', 'dwfd-lead', C.loadingCatalog));
    (this.el.firstChild as HTMLElement).setAttribute('role', 'status');
  }

  private showUnavailable(message: string): void {
    const d = this.deps.doc;
    const retry = h(d, 'button', 'dwfd-btn dwfd-btn-secondary', C.retry);
    retry.type = 'button';
    retry.addEventListener('click', () => { this.showLoading(); void this.load(); });
    const box = h(d, 'div', 'dwfc-state', h(d, 'p', 'dwfd-msg', message), retry);
    (box.firstChild as HTMLElement).setAttribute('role', 'alert');
    this.el.replaceChildren(box);
  }

  private async load(): Promise<void> {
    const token = ++this.loadToken;
    let res: CatalogLoad;
    try { res = await this.deps.loadCatalog(); } catch { res = { ok: false, error: 'failed', unreachable: true }; }
    if (this.disposed || token !== this.loadToken) return;
    if (!res.ok) { this.showUnavailable(C.catalogUnavailable); return; }
    const first = offeredPresets(res.catalog)[0];
    const c = first ? startCreator(res.catalog, first.id, this.deps.random, { unlocked: true }) : null;
    if (!c) { this.showUnavailable(C.noStyles); return; }
    this.c = c;
    this.syncStartArea(true);
    this.build();
    this.suggestName();
    const w = this.win();
    this.winCleanup?.();
    if (w) { const on = (): void => this.applyFit(); w.addEventListener('resize', on); this.winCleanup = () => w.removeEventListener('resize', on); }
    this.applyFit();
    this.renderAll();
    if (!this.focusedOnOpen) { this.focusedOnOpen = true; try { this.nameInput.focus(); } catch { /* detached */ } }
  }

  // -- the fixed structure --------------------------------------------------

  private build(): void {
    const d = this.deps.doc;
    const wrap = h(d, 'div', 'dwfc');
    wrap.append(this.buildLook(), this.buildMid(), this.buildPlay());
    this.el.replaceChildren(wrap);
    this.attachPreview();
  }

  private addTip(text: string | Node, label: string, side?: 'left' | 'right' | 'center', small = true, below = false): HTMLElement {
    const t = tip(this.deps.doc, text, label, { side, small, below });
    this.tips.push(t);
    return t.root;
  }

  private heading(text: string, tipEl?: HTMLElement): HTMLElement {
    return h(this.deps.doc, 'div', 'dwfc-head', h(this.deps.doc, 'h3', 'dwfc-h3', text), tipEl);
  }

  private buildLook(): HTMLElement {
    const d = this.deps.doc;
    const sec = h(d, 'section', 'dwfc-col dwfc-panel dwfc-look');
    sec.setAttribute('aria-labelledby', `${this.uid}-look`);
    const h2 = h(d, 'h2', 'dwfc-h2', C.lookHeading);
    h2.id = `${this.uid}-look`;
    this.surpriseBtn = h(d, 'button', 'dwfc-quiet', C.surprise);
    this.surpriseBtn.type = 'button';
    this.surpriseBtn.addEventListener('click', () => {
      if (!this.c || !randomize(this.c, this.deps.random)) return;
      if (!this.nameEdited) this.suggestName(); // a name the player never typed is part of the surprise
      this.changed();
    });
    sec.append(h(d, 'div', 'dwfc-top', h2, this.surpriseBtn));

    const heritageTip = h(d, 'span', '', h(d, 'strong', '', C.heritageTipLead), C.heritageTipBody);
    // The heritage (i) opens BELOW its icon: above it the tip runs out of the page's top edge.
    this.heritageBox = h(d, 'div', 'dwfc-chips');
    this.heritageBox.dataset.cols = '3';
    sec.append(h(d, 'div', '', this.heading(C.heritage, this.addTip(heritageTip, C.heritageTipLabel, 'left', true, true)), this.heritageBox));

    this.bodyBox = h(d, 'div', 'dwfc-chips');
    this.bodyBox.dataset.cols = '2';
    this.bodyBox.setAttribute('role', 'group');
    this.bodyBox.setAttribute('aria-label', C.bodyGroup);
    sec.append(h(d, 'div', '', this.heading(C.body, this.addTip(C.bodyTip, C.bodyTipLabel, 'left')), this.bodyBox));

    this.tabsBox = h(d, 'div', 'dwfc-tabs');
    this.tabsBox.setAttribute('role', 'tablist');
    this.tabsBox.setAttribute('aria-label', C.appearanceTabs);
    this.rowsBox = h(d, 'div', 'dwfc-rows');
    // The live tab's rows share one grid cell with invisible copies of the other tabs' rows (renderLookSizers), so the
    // Look column is always as tall as its tallest tab and switching tabs never changes the creator's height.
    this.lookSizers = h(d, 'div', 'dwfc-looksizers');
    this.lookSizers.setAttribute('aria-hidden', 'true');
    this.lookSizers.setAttribute('inert', '');
    this.lookNote = h(d, 'p', 'dwfc-note');
    sec.append(h(d, 'div', '', this.tabsBox, h(d, 'div', 'dwfc-lookstack', this.rowsBox, this.lookSizers), this.lookNote));
    this.look = sec;
    return sec;
  }

  private buildMid(): HTMLElement {
    const d = this.deps.doc;
    const sec = h(d, 'section', 'dwfc-col dwfc-mid');
    sec.setAttribute('aria-label', 'Create, name and preview');
    this.createTitle = h(d, 'span', 'dwfc-create-t');
    this.createSub = h(d, 'span', 'dwfc-create-s', C.createSub);
    this.renderCreateSub();
    this.createBtn = h(d, 'button', 'dwfc-create', this.createTitle, this.createSub);
    this.createBtn.type = 'button';
    this.createBtn.addEventListener('click', () => { void this.submit(); });
    this.bannerEl = h(d, 'p', 'dwfc-err');
    this.bannerEl.setAttribute('role', 'alert');
    this.bannerEl.hidden = true;

    const nameId = `${this.uid}-name`;
    const label = h(d, 'label', '', C.nameLabel);
    label.htmlFor = nameId;
    this.startsIn = h(d, 'span', 'dwfc-starts');
    this.nameInput = h(d, 'input', 'dwfc-name-input');
    this.nameInput.id = nameId;
    this.nameInput.type = 'text';
    this.nameInput.placeholder = C.namePlaceholder;
    this.nameInput.autocomplete = 'off';
    this.nameInput.setAttribute('autocapitalize', 'words');
    this.nameInput.spellcheck = false;
    this.nameInput.maxLength = 32;
    this.nameErr = h(d, 'p', 'dwfc-err');
    this.nameErr.id = `${nameId}-err`;
    this.nameErr.setAttribute('role', 'alert');
    this.nameErr.hidden = true;
    this.nameInput.addEventListener('input', () => {
      this.nameEdited = true;
      if (this.c) setName(this.c, this.nameInput.value);
      if (this.nameError) { this.nameError = null; this.renderName(); }
    });
    this.nameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); void this.submit(); } });
    this.rerollBtn = h(d, 'button', 'dwfc-reroll');
    this.rerollBtn.type = 'button';
    this.rerollBtn.title = C.nameReroll;
    this.rerollBtn.setAttribute('aria-label', C.nameRerollLabel);
    this.rerollBtn.append(icon(d, 'dice', 20, 2));
    this.rerollBtn.addEventListener('click', () => { this.suggestName(); this.renderName(); });
    const nameBox = h(d, 'div', 'dwfc-name', h(d, 'div', 'dwfc-name-head', label, this.addTip(C.nameTip, C.nameTipLabel, 'center'), this.startsIn), h(d, 'div', 'dwfc-name-row', this.nameInput, this.rerollBtn), this.nameErr);

    const canvas = h(d, 'canvas', 'dwfc-canvas');
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', C.previewLabel);
    this.chipEl = h(d, 'div', 'dwfc-chipstatus');
    this.chipEl.setAttribute('role', 'status');
    this.chipEl.hidden = true;
    const tool = (name: keyof typeof ICON, label: string, fn: () => void): HTMLButtonElement => {
      const b = h(d, 'button', 'dwfc-step');
      b.type = 'button';
      b.setAttribute('aria-label', label);
      b.append(icon(d, name, 18, 2));
      b.addEventListener('click', fn);
      return b;
    };
    const tools = h(d, 'div', 'dwfc-tools',
      tool('left', C.turnLeft, () => this.preview?.rotate(ROTATE_STEP)),
      tool('plus', C.zoomIn, () => this.preview?.zoom(1)),
      tool('minus', C.zoomOut, () => this.preview?.zoom(-1)),
      tool('right', C.turnRight, () => this.preview?.rotate(-ROTATE_STEP)));
    const doll = h(d, 'div', 'dwfc-doll', canvas, this.chipEl, tools, h(d, 'span', 'dwfc-drag', C.dragToTurn));

    const back = h(d, 'button', 'dwfd-linkbtn', C.back);
    back.type = 'button';
    back.addEventListener('click', () => this.deps.onBack());
    this.backBtn = back;
    this.backRow = h(d, 'div', '', back);
    this.backRow.hidden = true;

    sec.append(this.createBtn, this.bannerEl, nameBox, doll, this.backRow);
    return sec;
  }

  private buildPlay(): HTMLElement {
    const d = this.deps.doc;
    const sec = h(d, 'section', 'dwfc-col dwfc-panel dwfc-play');
    sec.setAttribute('aria-labelledby', `${this.uid}-play`);
    const h2 = h(d, 'h2', 'dwfc-h2', C.playHeading);
    h2.id = `${this.uid}-play`;
    sec.append(h2);

    this.styles = h(d, 'div', 'dwfc-chips');
    this.styles.dataset.cols = '4';
    this.styles.style.gap = '6px';
    sec.append(h(d, 'div', '', this.heading(C.styleHeading, this.addTip(C.styleTip, C.styleTipLabel, 'left')), this.styles));

    // Attributes: built once and patched, so a slider drag is never interrupted.
    const r = this.c!.catalog.rules;
    this.pointsPill = h(d, 'span', 'dwfc-pill');
    this.pointsPill.setAttribute('role', 'status');
    const attrTipEl = this.addTip('', C.attributesTipLabel, 'left');
    this.attrTipBox = attrTipEl.querySelector<HTMLElement>('.dwfd-tipbox')!;
    const attrHead = h(d, 'div', 'dwfc-head dwfc-head-split', h(d, 'div', 'dwfc-head-l', h(d, 'h3', 'dwfc-h3', C.attributes), attrTipEl), this.pointsPill);
    this.attrNote = h(d, 'p', 'dwfc-note');
    const attrs = h(d, 'div', 'dwfc-attrs');
    this.attrRows = ATTRIBUTE_KEYS.map((key) => {
      const id = `${this.uid}-attr-${key}`;
      const label = h(d, 'label', '', C.attributeLabels[key]);
      label.htmlFor = id;
      const input = h(d, 'input');
      input.id = id; input.type = 'range'; input.min = String(r.attribute_min); input.max = String(r.attribute_max); input.step = '1';
      const out = h(d, 'output');
      out.setAttribute('aria-hidden', 'true');
      input.addEventListener('input', () => this.onAttribute(key, Number(input.value)));
      attrs.append(h(d, 'div', 'dwfc-attr', this.addTip(C.attributeHelp[key], fill(C.aboutAttribute, { name: C.attributeLabels[key] }), 'left'), label, input, out));
      return { key, input, out };
    });
    sec.append(h(d, 'div', '', attrHead, this.attrNote, attrs));

    // Skills
    this.creditsPill = h(d, 'span', 'dwfc-pill');
    this.creditsPill.setAttribute('role', 'status');
    const skillsTip = h(d, 'span', '', h(d, 'strong', '', C.skillsTipSpecialized), C.skillsTipA, h(d, 'strong', '', C.skillsTipTrained), C.skillsTipB);
    const search = h(d, 'input');
    search.type = 'search'; search.placeholder = C.searchPlaceholder; search.setAttribute('aria-label', C.searchLabel); search.autocomplete = 'off';
    search.addEventListener('input', () => { this.query = search.value; this.renderList(); });
    const searchBox = h(d, 'div', 'dwfc-search', searchIcon(d), search);
    const creditsBox = h(d, 'span', 'dwfc-pillbox', this.creditsPill, this.addTip(C.creditsTip, C.creditsTipLabel, 'right'));
    const skillHead = h(d, 'div', 'dwfc-skillhead', h(d, 'h3', 'dwfc-h3', C.skills), this.addTip(skillsTip, C.skillsTipLabel, 'left'), searchBox, creditsBox);
    this.skillNote = h(d, 'p', 'dwfc-note');
    this.list = h(d, 'div', 'dwfc-list');
    this.pop = h(d, 'div', 'dwfc-pop');
    this.pop.id = `${this.uid}-pop`;
    this.pop.setAttribute('role', 'tooltip');
    this.pop.hidden = true;
    this.skillWrap = h(d, 'div', 'dwfc-skillwrap', this.pop, this.list);
    this.skillWrap.addEventListener('mouseleave', () => this.hidePopover());
    // A focus scroll (or a wheel) moves the row under the popover: follow it.
    this.list.addEventListener('scroll', () => { if (this.helpSkill !== null) this.positionPopover(); });
    this.skillWrap.addEventListener('focusout', (e) => {
      const to = (e as FocusEvent).relatedTarget as Node | null;
      if (!to || !this.skillWrap.contains(to)) this.hidePopover();
    });
    this.skillWrap.addEventListener('keydown', (e) => { if (e.key === 'Escape') this.hidePopover(); });
    sec.append(h(d, 'div', 'dwfc-skills', skillHead, this.skillNote, this.skillWrap));
    return sec;
  }

  // -- rendering ------------------------------------------------------------

  /** Run `fn` (which rebuilds DOM) and put keyboard focus back on the control that had it. */
  private keepFocus(fn: () => void): void {
    const d = this.deps.doc;
    const active = d.activeElement as HTMLElement | null;
    const inside = !!active && this.el.contains(active);
    const key = inside ? active!.dataset.fk : undefined;
    const alt = inside ? active!.dataset.fkAlt : undefined;
    fn();
    if (!key) return;
    const all = [...this.el.querySelectorAll<HTMLElement>('[data-fk]')];
    for (const want of [key, alt]) {
      if (!want) continue;
      const el = all.find((x) => x.dataset.fk === want);
      if (el && !(el as HTMLButtonElement).disabled) {
        // After a click the script re-focus may match :focus-visible in some browsers and keep the popover open: mark it
        // as pointer focus (the CSS skips [data-mouse]) and ask for no focus ring where the option exists.
        if (this.viaPointer) { el.dataset.mouse = '1'; el.addEventListener('blur', () => { delete el.dataset.mouse; }, { once: true }); el.focus({ preventScroll: true, focusVisible: false } as FocusOptions); } else el.focus();
        return;
      }
    }
  }

  private renderAll(): void {
    if (!this.c) return;
    this.renderLook();
    this.renderMid();
    this.renderStyles();
    this.renderAttributes();
    this.renderList();
    this.pushPreview();
  }

  /** Something the creator holds changed: redraw every region and the preview. */
  private changed(): void { this.renderAll(); }

  private chip(label: string, pressed: boolean, fk: string, onClick: () => void, intent?: () => AppearanceDelta | null, disabled = false): HTMLButtonElement {
    const b = h(this.deps.doc, 'button', 'dwfc-chip', label);
    b.type = 'button';
    b.setAttribute('aria-pressed', String(pressed));
    b.dataset.fk = fk;
    b.disabled = disabled;
    b.addEventListener('click', onClick);
    if (intent) this.onRest(b, intent);
    return b;
  }

  /** The pointer or keyboard rests on `b`: hint the preview which pieces it may need next. */
  private onRest(b: HTMLElement, delta: () => AppearanceDelta | null): void {
    const on = (): void => { const dlt = delta(); if (dlt) this.preview?.prefetchIntent(dlt); };
    const off = (): void => this.preview?.prefetchIntent(null);
    b.addEventListener('pointerenter', on); b.addEventListener('focus', on);
    b.addEventListener('pointerleave', off); b.addEventListener('blur', off);
  }

  private renderLook(): void {
    const c = this.c!;
    const d = this.deps.doc;
    this.keepFocus(() => {
      const hs = allowedHeritages(c);
      this.heritageBox.replaceChildren(...hs.map((x, i) => {
        const b = this.chip(heritageDisplayName(x.id, x.name), x.id === c.choices.heritage, `her:${x.id}`, () => {
          if (setHeritage(c, x.id)) { this.syncStartArea(true); if (!this.nameEdited) this.suggestName(); this.changed(); }
        }, () => ({ heritage: x.id }), hs.length < 2);
        // Hover or focus shows the augmentation this heritage starts with (a static map: heritageAugs.ts).
        const aug = heritageAugmentation(x.id);
        if (!aug) return b;
        const box = h(d, 'span', 'dwfc-blurb-box', fill(C.heritageStarts, { name: aug.name, effect: aug.effect }));
        box.id = `${this.uid}-her-${x.id}`;
        box.setAttribute('role', 'tooltip');
        b.setAttribute('aria-describedby', box.id);
        const wrap = h(d, 'span', 'dwfc-blurb', b, box);
        wrap.dataset.below = '';
        if (i % 3 === 0) wrap.dataset.pos = 'start'; else if (i % 3 === 2) wrap.dataset.pos = 'end';
        return wrap;
      }));
      const gs = [...allowedGenders(c)].sort((a, b) => b.id - a.id); // Female first, as the design has it
      this.bodyBox.replaceChildren(...gs.map((g) => this.chip(g.name, g.id === c.choices.gender, `sex:${g.id}`, () => {
        if (setGender(c, g.id)) this.changed();
      }, () => ({ gender: g.id }), gs.length < 2)));

      const tabs = lookTabs(c);
      if (!tabs.includes(this.tab)) this.tab = tabs[0] ?? 'face';
      const names: Record<LookTab, string> = { face: C.tabFace, hair: C.tabHair, clothes: C.tabClothes, colors: C.tabColors };
      this.tabsBox.replaceChildren(...tabs.map((t) => {
        const b = h(d, 'button', 'dwfc-tab', names[t]);
        b.type = 'button'; b.setAttribute('role', 'tab');
        b.setAttribute('aria-selected', String(t === this.tab));
        b.tabIndex = t === this.tab ? 0 : -1;
        b.dataset.fk = `tab:${t}`;
        b.addEventListener('click', () => { this.tab = t; this.renderLook(); });
        b.addEventListener('keydown', (e) => {
          const i = tabs.indexOf(t);
          const to = e.key === 'ArrowRight' ? tabs[(i + 1) % tabs.length] : e.key === 'ArrowLeft' ? tabs[(i + tabs.length - 1) % tabs.length] : null;
          if (to) { e.preventDefault(); this.tab = to; this.renderLook(); this.tabsBox.querySelector<HTMLElement>(`[data-fk="tab:${to}"]`)?.focus(); }
        });
        return b;
      }));

      const rows = lookRows(c, this.tab);
      this.rowsBox.replaceChildren(...rows.map((r, i) => {
        const step = (dir: 1 | -1, label: string, ic: 'prev' | 'next'): HTMLButtonElement => {
          const b = h(d, 'button', 'dwfc-step');
          b.type = 'button'; b.disabled = !r.canStep;
          b.setAttribute('aria-label', fill(label, { label: r.label.toLowerCase() }));
          b.dataset.fk = `look:${this.tab}:${r.key}:${dir}`;
          b.append(icon(d, ic));
          b.addEventListener('click', () => { if (applyLook(c, this.tab, r.key, { step: dir })) this.changed(); });
          this.onRest(b, () => { const t = lookTarget(c, this.tab, r.key, { step: dir }); return t ? ({ [t.field]: t.value } as AppearanceDelta) : null; });
          return b;
        };
        // A colour-only row (the Gear Knight's Tertiary color) has no stepper: just its label over the swatches.
        const main = h(d, 'div', 'dwfc-row-main', h(d, 'span', 'dwfc-row-label', r.label),
          ...(r.stepper ? [step(-1, C.previous, 'prev'), h(d, 'span', 'dwfc-row-value', r.valueText), step(1, C.next, 'next')] : []));
        const row = h(d, 'div', 'dwfc-row', main);
        if (i < rows.length - 1) row.dataset.divider = '1';
        if (r.swatchCount > 0) {
          const group = h(d, 'div', 'dwfc-swatches');
          group.setAttribute('role', 'group');
          group.setAttribute('aria-label', r.swatchLabel);
          for (let s = 0; s < r.swatchCount; s++) {
            const b = h(d, 'button', 'dwfc-sw');
            b.type = 'button';
            b.dataset.n = String(s + 1);
            this.paintSwatch(b, swatchRef(c, this.tab, r.key, s));
            b.setAttribute('aria-label', `${r.swatchLabel} ${s + 1}`);
            b.setAttribute('aria-pressed', String(s === r.swatchIndex));
            b.disabled = !canEditAppearance(c);
            b.dataset.fk = `sw:${this.tab}:${r.key}:${s}`;
            b.addEventListener('click', () => { if (applyLook(c, this.tab, r.key, { swatch: s })) this.changed(); });
            this.onRest(b, () => { const t = lookTarget(c, this.tab, r.key, { swatch: s }); return t ? ({ [t.field]: t.value } as AppearanceDelta) : null; });
            group.append(b);
          }
          row.append(group);
        }
        return row;
      }));
      this.renderLookSizers(tabs);
      this.surpriseBtn.disabled = !canEditAppearance(c);
      this.requestSwatches();
      this.lookNote.textContent = canEditAppearance(c) ? '' : C.lookLocked;
      this.lookNote.hidden = canEditAppearance(c);
    });
  }

  /** Invisible, unpainted copies of every other tab's rows: same labels, steppers and swatch counts, so the same wrapping. */
  private renderLookSizers(tabs: readonly LookTab[]): void {
    const c = this.c!;
    const d = this.deps.doc;
    this.lookSizers.replaceChildren(...tabs.filter((t) => t !== this.tab).map((t) => {
      const rows = lookRows(c, t);
      return h(d, 'div', 'dwfc-rows', ...rows.map((r, i) => {
        const stepGhost = (): HTMLElement => h(d, 'span', 'dwfc-step');
        const main = h(d, 'div', 'dwfc-row-main', h(d, 'span', 'dwfc-row-label', r.label),
          ...(r.stepper ? [stepGhost(), h(d, 'span', 'dwfc-row-value', r.valueText), stepGhost()] : []));
        const row = h(d, 'div', 'dwfc-row', main);
        if (i < rows.length - 1) row.dataset.divider = '1';
        if (r.swatchCount > 0) {
          const group = h(d, 'div', 'dwfc-swatches');
          for (let n = 0; n < r.swatchCount; n++) group.append(h(d, 'span', 'dwfc-sw'));
          row.append(group);
        }
        return row;
      }));
    }));
  }

  private renderMid(): void {
    const c = this.c!;
    this.createTitle.textContent = this.busy ? C.creating : C.create;
    this.createSub.hidden = this.busy;
    this.createBtn.disabled = this.busy;
    this.createBtn.setAttribute('aria-busy', String(this.busy));
    setButtonBusy(this.createTitle, this.busy); // the spinner sits in the title line, after the text is set
    // While the create runs nothing the player can change may change (the server gets the snapshot taken at the click).
    for (const part of [this.look, this.styles.closest('.dwfc-play') as HTMLElement | null, this.nameInput]) {
      if (!part) continue;
      if (this.busy) part.setAttribute('inert', ''); else part.removeAttribute('inert');
    }
    this.backBtn.disabled = this.busy;
    this.rerollBtn.disabled = this.busy;
    this.startsIn.textContent = this.startBlocked ? '' : fill(C.startsIn, { town: this.town });
    this.bannerEl.hidden = !this.banner;
    this.bannerEl.textContent = this.banner ?? '';
    this.backRow.hidden = !(this.deps.state().session?.characters.some((x) => !x.deleted));
    this.renderName();
    this.renderChip();
  }

  private renderName(): void {
    this.nameErr.hidden = !this.nameError;
    this.nameErr.textContent = this.nameError ?? '';
    if (this.nameError) { this.nameInput.setAttribute('aria-invalid', 'true'); this.nameInput.setAttribute('aria-describedby', this.nameErr.id); }
    else { this.nameInput.removeAttribute('aria-invalid'); this.nameInput.removeAttribute('aria-describedby'); }
  }

  private renderChip(): void {
    const s = this.status;
    const c = this.c;
    if (s?.state === 'loading' && c) {
      this.chipEl.textContent = fill(C.previewLoading, { heritage: heritageDisplayName(c.choices.heritage, heritageRow(c).name) });
      this.chipEl.hidden = false;
    } else if (s?.state === 'unavailable') {
      this.chipEl.textContent = C.previewUnavailable;
      this.chipEl.hidden = false;
    } else {
      this.chipEl.textContent = '';
      this.chipEl.hidden = true;
    }
  }

  private renderStyles(): void {
    const c = this.c!;
    const d = this.deps.doc;
    this.keepFocus(() => {
      const custom = isCustom(c);
      this.styleCustom = custom;
      const offered = offeredPresets(c.catalog);
      const entry = (label: string, blurb: string, id: string, pressed: boolean, i: number, onClick: () => void): HTMLElement => {
        const b = this.chip(label, pressed, `style:${id}`, onClick);
        const box = h(d, 'span', 'dwfc-blurb-box', blurb);
        box.id = `${this.uid}-blurb-${id}`;
        box.setAttribute('role', 'tooltip');
        b.setAttribute('aria-describedby', box.id);
        const wrap = h(d, 'span', 'dwfc-blurb', b, box);
        // The first and last chip of a row keep their blurb inside the column (left / right aligned, not centred).
        if (i % 4 === 0) wrap.dataset.pos = 'start'; else if (i % 4 === 3) wrap.dataset.pos = 'end';
        return wrap;
      };
      // The Custom chip comes last and is selected on its own the moment attributes or skills leave the chosen style.
      // Pressing it changes no value; pressing a style again re-applies that style.
      this.styles.replaceChildren(...offered.map((p, i) => entry(p.name, p.description, p.id, !custom && p.id === c.choices.presetId, i, () => {
        const next = switchPreset(c, p.id);
        if (next) { this.c = next; this.syncStartArea(true); this.changed(); }
      })), ...(offersProfession(c) ? [entry(C.styleCustom, C.styleCustomBlurb, 'custom', custom, offered.length, () => {
        if (this.c) { markCustom(this.c); this.renderStyles(); this.renderMid(); }
      })] : []));
    });
  }

  private onAttribute(key: typeof ATTRIBUTE_KEYS[number], wanted: number): void {
    const c = this.c;
    if (!c) return;
    // The slider stops where the points run out instead of snapping back (creatorState holds the rule).
    setAttributeClamped(c, key, wanted);
    this.renderAttributes();
    if (isCustom(c) !== this.styleCustom) this.renderStyles();
    this.renderMid();
    this.pushPreview();
  }

  private renderAttributes(): void {
    const c = this.c!;
    const left = attributeCreditsLeft(c);
    const editable = canEditAttributes(c);
    const rules = c.catalog.rules;
    this.attrTipBox.textContent = fill(C.attributesTip, { min: rules.attribute_min, max: rules.attribute_max, total: heritageRow(c).attribute_credits });
    this.pointsPill.textContent = fill(C.pointsLeft, { n: left });
    this.pointsPill.dataset.tone = left < 0 ? 'over' : left === 0 ? 'done' : 'open';
    for (const r of this.attrRows) {
      const v = c.choices.attributes[r.key];
      if (r.input.value !== String(v)) r.input.value = String(v);
      r.input.disabled = !editable;
      r.out.textContent = String(v);
    }
    this.attrNote.textContent = editable ? '' : C.attributesLocked;
    this.attrNote.hidden = editable;
  }

  private renderList(): void {
    const c = this.c;
    if (!c) return;
    const d = this.deps.doc;
    const left = skillCreditsLeft(c);
    this.creditsPill.textContent = fill(C.creditsLeft, { n: left });
    this.creditsPill.dataset.tone = left < 0 ? 'over' : 'done';
    const locked = skillEditMode(c) === 'none';
    this.skillNote.textContent = locked ? C.skillsLocked : '';
    this.skillNote.hidden = !locked;
    const scroll = this.list.scrollTop;
    this.keepFocus(() => {
      const { groups, anyListed } = skillGroups(c, this.query);
      const out: HTMLElement[] = [];
      for (const g of groups) {
        const box = h(d, 'div', '');
        box.setAttribute('role', 'group');
        box.setAttribute('aria-label', g.title);
        const head = h(d, 'div', 'dwfc-ghead', h(d, 'span', '', g.title), h(d, 'span', '', g.note));
        head.dataset.g = g.id;
        box.append(head);
        for (const r of g.rows) box.append(this.skillRowEl(r));
        out.push(box);
      }
      if (!anyListed && this.query.trim() !== '') out.push(h(d, 'p', 'dwfc-nomatch', fill(C.noMatch, { q: this.query })));
      this.list.replaceChildren(...out);
    });
    this.list.scrollTop = scroll;
    if (this.helpSkill !== null) this.positionPopover();
  }

  private skillRowEl(r: SkillRowVm): HTMLElement {
    const d = this.deps.doc;
    const info = h(d, 'button', 'dwfc-ib', 'i');
    info.type = 'button';
    info.setAttribute('aria-label', fill(C.aboutSkill, { name: r.name }));
    info.setAttribute('aria-describedby', this.pop.id);
    info.dataset.fk = `skill:${r.id}:info`;
    info.addEventListener('click', () => this.showPopover(r.id));
    const arrow = (dir: 'up' | 'down'): HTMLButtonElement => {
      const b = h(d, 'button', 'dwfc-step');
      b.type = 'button';
      b.disabled = dir === 'up' ? !r.canUp : !r.canDown;
      b.setAttribute('aria-label', fill(dir === 'up' ? C.raise : C.lower, { name: r.name }));
      b.dataset.fk = `skill:${r.id}:${dir}`;
      // After a press the control may be disabled (Max, or back at the bottom): focus goes to its sibling arrow.
      b.dataset.fkAlt = `skill:${r.id}:${dir === 'up' ? 'down' : 'up'}`;
      b.append(icon(d, dir));
      b.addEventListener('click', () => { if (this.c && stepSkill(this.c, r.id, dir)) { this.renderList(); if (isCustom(this.c) !== this.styleCustom) this.renderStyles(); this.renderMid(); } });
      return b;
    };
    const row = h(d, 'div', 'dwfc-skill', info, h(d, 'span', 'dwfc-skill-name', r.name), h(d, 'span', 'dwfc-skill-next', r.next), arrow('up'), arrow('down'));
    row.dataset.skill = String(r.id);
    if (this.helpSkill === r.id) row.dataset.help = '1';
    row.addEventListener('mouseenter', () => this.showPopover(r.id));
    row.addEventListener('focusin', () => this.showPopover(r.id)); // the (i) or either arrow
    return row;
  }

  // -- the name -----------------------------------------------------------------

  private nameUnit(): number { return this.deps.random ? this.deps.random.roll() : cryptoUnit(); }

  /** Put a generated, heritage-flavoured name in the field. It is not the player's own until they type. */
  private suggestName(avoid?: string): void {
    const c = this.c;
    if (!c) return;
    let name = generateName(c.choices.heritage, () => this.nameUnit());
    for (let i = 0; i < 8 && avoid !== undefined && name === avoid; i++) name = generateName(c.choices.heritage, () => this.nameUnit());
    this.nameEdited = false;
    this.nameError = null;
    this.nameInput.value = name;
    setName(c, name);
    this.renderName();
  }

  // -- swatches -----------------------------------------------------------------

  private swatchKey(ref: SwatchRef): string {
    const c = this.c!;
    return `${c.choices.heritage}:${c.choices.gender}:${JSON.stringify(ref)}`;
  }

  /** A swatch shows its resolved colour, its number when the set has none, else a neutral placeholder until it is known. */
  private paintSwatch(b: HTMLElement, ref: SwatchRef | null): void {
    if (!ref) { this.fillSwatch(b, null); return; }
    const key = this.swatchKey(ref);
    b.dataset.swkey = key;
    if (!this.swatchColors.has(key)) { b.dataset.pending = '1'; return; }
    this.fillSwatch(b, this.swatchColors.get(key) ?? null);
  }

  private fillSwatch(b: HTMLElement, color: string | null): void {
    b.removeAttribute('data-pending');
    if (color) { b.style.backgroundColor = color; b.textContent = ''; return; }
    b.textContent = b.dataset.n ?? ''; // no colour in the set: the number is the swatch
  }

  /** Ask the preview kit for the colours the visible swatches still lack (one call per heritage + sex), then paint them. */
  private requestSwatches(): void {
    const c = this.c;
    const preview = this.preview;
    if (!c || !preview?.swatchColors) return;
    const wanted: Array<{ key: string; ref: SwatchRef }> = [];
    for (const row of lookRows(c, this.tab)) {
      for (let s = 0; s < row.swatchCount; s++) {
        const ref = swatchRef(c, this.tab, row.key, s);
        if (!ref) continue;
        const key = this.swatchKey(ref);
        if (this.swatchColors.has(key) || this.swatchAsked.has(key)) continue;
        this.swatchAsked.add(key);
        wanted.push({ key, ref });
      }
    }
    if (!wanted.length) return;
    const { heritage, gender } = c.choices;
    void preview.swatchColors(heritage, gender, wanted.map((w) => w.ref)).then((colors) => {
      if (this.disposed) return;
      wanted.forEach((w, i) => { this.swatchColors.set(w.key, colors[i] ?? null); this.swatchAsked.delete(w.key); });
      for (const b of this.rowsBox.querySelectorAll<HTMLElement>('[data-swkey]')) {
        const key = b.dataset.swkey!;
        if (wanted.some((w) => w.key === key)) this.fillSwatch(b, this.swatchColors.get(key) ?? null);
      }
    }, () => {
      // A transient failure is not "absent": nothing is cached, and the next render asks for these again.
      for (const w of wanted) this.swatchAsked.delete(w.key);
    });
  }

  // -- the skill popover ------------------------------------------------------

  private showPopover(id: number): void {
    this.helpSkill = id;
    this.positionPopover();
  }

  private hidePopover(): void {
    if (this.helpSkill === null) return;
    this.helpSkill = null;
    this.pop.hidden = true;
    for (const r of this.list.querySelectorAll<HTMLElement>('[data-help]')) r.removeAttribute('data-help');
  }

  private positionPopover(): void {
    const c = this.c;
    const id = this.helpSkill;
    if (!c || id === null) return;
    const s = c.catalog.rules.skills.find((x) => x.id === id);
    const vm = s ? skillRow(c, s) : null;
    const rowEl = [...this.list.querySelectorAll<HTMLElement>('[data-skill]')].find((x) => x.dataset.skill === String(id));
    if (!vm || !rowEl) { this.hidePopover(); return; } // filtered out by the search
    for (const r of this.list.querySelectorAll<HTMLElement>('[data-help]')) r.removeAttribute('data-help');
    rowEl.dataset.help = '1';
    this.pop.replaceChildren(h(this.deps.doc, 'strong', '', vm.name), popoverText(vm));
    // Inside the list area (never outside the panel, which clips): over the half of the list the row is NOT in, so the
    // row stays visible. Anchored with CSS (top or bottom), so it never depends on a measured height.
    this.pop.hidden = false;
    const wrapRect = this.skillWrap.getBoundingClientRect();
    const rowRect = rowEl.getBoundingClientRect();
    const rowMid = rowRect.top + rowRect.height / 2 - wrapRect.top;
    const upper = wrapRect.height > 0 && rowMid < wrapRect.height / 2;
    this.pop.style.top = upper ? 'auto' : '4px';
    this.pop.style.bottom = upper ? '4px' : 'auto';
  }

  // -- the preview ------------------------------------------------------------

  private attachPreview(): void {
    const canvas = this.el.querySelector<HTMLCanvasElement>('canvas.dwfc-canvas');
    if (!canvas || !this.deps.createPreview) return;
    try { this.preview = this.deps.createPreview(canvas); } catch { this.preview = null; }
    this.previewOff = this.preview?.onStatus((s) => { this.status = s; if (this.c) this.renderChip(); }) ?? null;
  }

  /** Show the creator's look: the kit's appearance info exactly as the CharacterCreate encoder builds it. */
  private pushPreview(): void {
    const c = this.c;
    if (!c || !this.preview) return;
    const info = creatorCharacterInfo(c);
    const key = JSON.stringify([c.choices.heritage, c.choices.gender, info.appearance]);
    if (key === this.previewKey) return;
    this.previewKey = key;
    void this.preview.setAppearance(c.choices.heritage, c.choices.gender, info.appearance).catch(() => undefined);
  }

  // -- start area -------------------------------------------------------------

  /**
   * Holtburg by name (the heritage's first primary area when it is excluded or missing); the choice goes into the
   * create. Holtburg-always is an owner ruling: there is no picker, and a preset that names its own fixed
   * `start_area` is overridden on purpose. Null (the catalog lists no usable area) blocks Create.
   */
  private syncStartArea(warn: boolean): void {
    const c = this.c!;
    const s = startAreaFor(c.catalog, c.choices.heritage, warn ? (m) => this.warn(m) : () => undefined);
    this.startBlocked = s === null;
    if (s) { c.choices.startArea = s.index; this.town = s.name; if (this.banner === C.noStartArea) this.banner = null; } else this.town = '';
  }

  private snapshot(c: Creator): Creator {
    const ch = c.choices;
    return { catalog: c.catalog, preset: c.preset, choices: { ...ch, attributes: { ...ch.attributes }, skills: new Map(ch.skills), appearance: { ...ch.appearance }, name: ch.name } };
  }

  // -- create -------------------------------------------------------------------

  private async submit(): Promise<void> {
    const c = this.c;
    const session = this.deps.state().session;
    if (!c || this.busy || !session) return;
    setName(c, this.nameInput.value);
    if (!nameAcceptable(c.choices.name)) {
      this.nameError = CREATOR_COPY.nameNotAllowed;
      this.renderName();
      this.nameInput.focus();
      return;
    }
    this.syncStartArea(false);
    if (this.startBlocked) { this.banner = C.noStartArea; this.renderMid(); this.createBtn.focus(); return; }
    // The server gets a SNAPSHOT: the message is built from it after the login, long after the click.
    let snapshot = this.snapshot(c);
    this.busy = true; this.banner = null; this.nameError = null;
    this.renderMid();
    let result: CreateResult;
    const run = async (): Promise<CreateResult> => {
      try { return await this.deps.create(snapshot, { username: session.username, password: session.password }); } catch { return { kind: 'error', message: CREATOR_COPY.unreachable }; }
    };
    result = await run();
    // A suggested name the player never touched that the server refuses (taken or not allowed) is replaced silently,
    // once. A name the player typed keeps the inline error.
    if (result.kind === 'name' && !this.nameEdited && !this.disposed) {
      this.suggestName(snapshot.choices.name);
      snapshot = this.snapshot(c);
      result = await run();
    }
    // The character exists whatever happened to this view meanwhile: the session of the account that made it lists it.
    // A throwing record must not leave the view stuck busy and inert, so the recovery is in the finally.
    try {
      if (result.kind === 'created') {
        try { this.deps.record({ name: result.name, guid: result.guid, username: session.username }); } catch (e) { console.warn('[DreamWeave] could not list the new character', e); }
      }
    } finally {
      if (!this.disposed) { this.busy = false; this.renderMid(); }
    }
    if (this.disposed) return;
    if (result.kind === 'created') { this.deps.leave(); return; }
    if (result.kind === 'name') { this.nameError = result.message; this.renderMid(); this.nameInput.focus(); return; }
    this.banner = result.message;
    this.renderMid();
    this.createBtn.focus();
  }
}
