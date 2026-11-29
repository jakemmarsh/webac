/**
 * DreamWeave onboarding (plan r2 step 8): the character creator screen.
 *
 * Preset cards -> optional edits (only what the preset's `editable` allows) -> appearance (heritage and gender,
 * then numbered selectors, shade sliders and Randomize, bounded by the catalog) -> name -> create. Dat-free: no
 * 3D preview and no dat read; every list and bound is the catalog's. On the boot-notice plate, the first-run
 * screen's style. Keyboard: every control is a native button, select, input or range, in reading order; focus
 * stays on the control that was used when a step re-renders.
 *
 * Every change goes through creatorState.ts, which refuses what the preset or the rules do not allow; the
 * screen only offers controls those functions accept.
 */
import { SkillAdvancementClass } from '@ac/shared';
import { showBootNotice, type BootNoticeHandle } from '../../boot/BootNotice.js';
import { fetchCatalog, offeredPresets, presetArtUrl, ATTRIBUTE_KEYS, type ChargenCatalog, type ChargenAttributes } from './catalog.js';
import { CREATOR_COPY, CREATOR_PLACEHOLDER_COPY as P, fill } from './copy.js';
import {
  allowedGenders, allowedHeritages, attributeCreditsLeft, canEditAppearance, canEditAttributes, canSetSkill, choosesStartArea,
  fieldCount, heritageRow, levelCost, NO_HEADGEAR, offersProfession, offersShade, randomize, setAppearanceIndex, setAttribute,
  setGender, setHeritage, setName, setShade, setSkill, setStartArea, skillCreditsLeft, skillEditMode, skillLevel, startAreasFor,
  startCreator, type AppearanceIndexField, type AppearanceShadeField, type Creator,
} from './creatorState.js';
import { startOverAndSubmit, submitCharacter, type SubmitDeps, type SubmitResult } from './submit.js';
import { el, para, plateButton, setDisabled, styleField, HALF_LINE } from './plate.js';
import type { ChargenRandomSource } from '../../ui/ChargenRandomize.js';

export type CreatorScreenResult = 'created' | 'closed';

export interface CreatorScreenOptions {
  doc?: Document;
  catalogUrl: string | null;
  submit: SubmitDeps;
  /** Shown on its own (files ready, no account here): an intro line and Skip instead of Back on the first step. */
  standalone?: boolean;
  fetchFn?: typeof fetch;
  random?: ChargenRandomSource;
  /** Test seam: the submit runner. */
  submitFn?: typeof submitCharacter;
  /** Test seam: the start-over runner (replace a character-less account the server refused, then create). */
  startOverFn?: typeof startOverAndSubmit;
}

type Step = 'loading' | 'unavailable' | 'preset' | 'edit' | 'appearance' | 'name' | 'done';

const ATTR_LABEL: Record<keyof ChargenAttributes, string> = {
  strength: 'Strength', endurance: 'Endurance', coordination: 'Coordination', quickness: 'Quickness', focus: 'Focus', self: 'Self',
};

const SELECTORS: Array<{ field: AppearanceIndexField; label: string; clothing?: boolean }> = [
  { field: 'hairStyle', label: P.hairStyle }, { field: 'hairColor', label: P.hairColor },
  { field: 'eyesStrip', label: P.eyes }, { field: 'eyeColor', label: P.eyeColor },
  { field: 'noseStyle', label: P.nose }, { field: 'mouthStyle', label: P.mouth },
  { field: 'headgearStyle', label: P.headgear, clothing: true }, { field: 'headgearColor', label: P.headgearColor, clothing: true },
  { field: 'shirtStyle', label: P.shirt, clothing: true }, { field: 'shirtColor', label: P.shirtColor, clothing: true },
  { field: 'pantsStyle', label: P.pants, clothing: true }, { field: 'pantsColor', label: P.pantsColor, clothing: true },
  { field: 'footwearStyle', label: P.footwear, clothing: true }, { field: 'footwearColor', label: P.footwearColor, clothing: true },
];
const SHADES: Array<{ field: AppearanceShadeField; label: string }> = [
  { field: 'skinHue', label: P.skinShade }, { field: 'hairHue', label: P.hairShade }, { field: 'headgearHue', label: P.headgearShade },
  { field: 'shirtHue', label: P.shirtShade }, { field: 'pantsHue', label: P.pantsShade }, { field: 'footwearHue', label: P.footwearShade },
];

/** Whether the edit step has anything to offer for the creator's preset and heritage. */
export function hasEditStep(c: Creator): boolean {
  return offersProfession(c) && (canEditAttributes(c) || skillEditMode(c) !== 'none');
}

/** Show the creator. Resolves 'created' after the success screen's Continue, 'closed' on Back/Skip from the first step. */
export function showCreatorScreen(opts: CreatorScreenOptions): Promise<CreatorScreenResult> {
  const doc = opts.doc ?? document;
  return new Promise((resolve) => {
    const notice: BootNoticeHandle = showBootNotice(doc, { id: 'dreamweave-creator', title: CREATOR_COPY.title, paragraphs: [], buttons: [] });
    const plate = notice.plate;
    Object.assign(plate.style, { width: '600px', maxWidth: 'calc(100vw - 32px)', maxHeight: '92vh', overflowY: 'auto', textAlign: 'left' });
    const body = el(doc, 'div', 'creator-body');
    Object.assign(body.style, { width: '100%', maxWidth: '570px' });
    plate.appendChild(body);
    // The live regions live OUTSIDE body, so render() (which rebuilds body) never replaces them: a screen
    // reader announces a change to a region it already tracks, not a region that is new each time.
    const visuallyHidden = { position: 'absolute', width: '1px', height: '1px', overflow: 'hidden', clip: 'rect(0 0 0 0)', whiteSpace: 'nowrap' };
    const liveStatus = el(doc, 'div', 'creator-live-status');
    liveStatus.setAttribute('role', 'status');
    liveStatus.setAttribute('aria-live', 'polite');
    const liveAlert = el(doc, 'div', 'creator-live-alert');
    liveAlert.setAttribute('role', 'alert');
    liveAlert.setAttribute('aria-live', 'assertive');
    Object.assign(liveStatus.style, visuallyHidden); Object.assign(liveAlert.style, visuallyHidden);
    plate.append(liveStatus, liveAlert);
    const announce = (text: string): void => { liveStatus.textContent = text; };
    // Cleared first so the same message twice (a second failed try) is announced again.
    const alert = (text: string): void => { liveAlert.textContent = ''; liveAlert.textContent = text; };

    // A real modal: everything else on the page (the first-run screen under it) is inert while the creator is
    // open, so Tab and a screen reader's virtual cursor stay on the creator. Restored on close.
    const inerted: HTMLElement[] = [];
    for (const other of Array.from(doc.querySelectorAll<HTMLElement>('.boot-notice'))) {
      if (other === notice.root || other.hasAttribute('inert')) continue;
      other.setAttribute('inert', '');
      inerted.push(other);
    }

    let step: Step = 'loading';
    let catalog: ChargenCatalog | null = null;
    let selectedPreset: string | null = null;
    let creator: Creator | null = null;
    let busy = false;
    let nameMessage: string | null = null;
    let status: string | null = null;
    let created: SubmitResult & { kind: 'created' } | null = null;
    /** The server refused the stored, character-less account: the name step offers Start over / Cancel. */
    let offerStartOver = false;
    let loading: AbortController | null = null;

    const close = (r: CreatorScreenResult): void => {
      loading?.abort(); loading = null;
      for (const other of inerted) other.removeAttribute('inert');
      notice.close(); resolve(r);
    };

    const load = async (): Promise<void> => {
      step = 'loading'; render();
      const ctl = typeof AbortController === 'function' ? new AbortController() : null;
      loading = ctl;
      const r = opts.catalogUrl ? await fetchCatalog(opts.catalogUrl, opts.fetchFn, undefined, ctl?.signal) : null;
      // Closed (Back/Skip) while it loaded: the screen is gone, nothing to show.
      if (ctl?.signal.aborted || loading !== ctl) return;
      loading = null;
      if (r?.ok) { catalog = r.catalog; step = 'preset'; } else step = 'unavailable';
      render(true);
      if (step === 'unavailable') alert(P.catalogUnavailable);
    };

    const steps = (): Step[] => ['preset', ...(creator && hasEditStep(creator) ? ['edit' as Step] : []), 'appearance', 'name'];
    const go = (delta: number): void => {
      if (busy) return;
      if (delta < 0 && steps().indexOf(step) <= 0) { close('closed'); return; }
      if (step === 'preset' && delta > 0) {
        if (!selectedPreset || !catalog) return;
        if (!creator || creator.preset.id !== selectedPreset) creator = startCreator(catalog, selectedPreset, opts.random);
        if (!creator) return;
      }
      // The step list depends on the preset and heritage (the edit step), so it is read after the creator exists.
      const list = steps();
      const next = list[list.indexOf(step) + delta];
      if (!next) return;
      step = next; nameMessage = null; status = null;
      render(true);
    };

    const navRow = (nextEnabled: boolean, showNext = true): HTMLElement => {
      const row = el(doc, 'div', 'creator-nav');
      row.style.marginTop = HALF_LINE;
      const first = steps().indexOf(step) <= 0;
      row.appendChild(plateButton(doc, first && opts.standalone ? P.skip : CREATOR_COPY.back, 'creator-back', 'back', () => go(-1)));
      if (showNext) {
        const n = plateButton(doc, CREATOR_COPY.next, 'creator-next', 'next', () => go(1));
        setDisabled(n, !nextEnabled);
        row.appendChild(n);
      }
      return row;
    };

    const labelled = (text: string, control: HTMLElement, cls: string): HTMLElement => {
      const l = el(doc, 'label', cls);
      Object.assign(l.style, { display: 'flex', gap: '8px', alignItems: 'center', marginTop: '6px' });
      l.append(el(doc, 'span', '', text), control);
      return l;
    };
    const select = (key: string, options: Array<{ value: number; label: string }>, value: number, onChange: (v: number) => void): HTMLSelectElement => {
      const s = el(doc, 'select', `creator-select creator-${key}`);
      s.dataset.key = key;
      styleField(s);
      for (const o of options) { const op = el(doc, 'option', '', o.label); op.value = String(o.value); s.appendChild(op); }
      s.value = String(value);
      s.addEventListener('change', () => { onChange(Number(s.value)); render(); });
      return s;
    };

    // -- steps --
    const renderPreset = (): void => {
      body.appendChild(para(doc, CREATOR_COPY.presetHeading, 'creator-heading', 'heading'));
      if (opts.standalone) body.appendChild(para(doc, P.standaloneIntro, 'creator-intro'));
      const presets = catalog ? offeredPresets(catalog) : [];
      if (presets.length === 0) body.appendChild(para(doc, P.noPresets, 'creator-no-presets', 'note'));
      const list = el(doc, 'div', 'creator-cards');
      list.setAttribute('role', 'radiogroup');
      list.setAttribute('aria-label', CREATOR_COPY.presetHeading);
      Object.assign(list.style, { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(170px, 1fr))', gap: '10px', marginTop: HALF_LINE });
      for (const p of presets) {
        const card = el(doc, 'button', 'creator-card');
        card.type = 'button';
        card.dataset.key = `preset:${p.id}`;
        card.dataset.preset = p.id;
        card.setAttribute('role', 'radio');
        card.setAttribute('aria-checked', selectedPreset === p.id ? 'true' : 'false');
        // Roving tabindex: the group is ONE tab stop (the checked card, else the first); arrows move within it.
        card.tabIndex = p.id === (selectedPreset && presets.some((x) => x.id === selectedPreset) ? selectedPreset : presets[0]?.id) ? 0 : -1;
        Object.assign(card.style, {
          display: 'flex', flexDirection: 'column', textAlign: 'left', padding: '6px', cursor: 'pointer', font: 'inherit', color: 'inherit',
          background: selectedPreset === p.id ? 'rgba(232, 214, 160, 0.22)' : 'rgba(0, 0, 0, 0.25)',
          border: selectedPreset === p.id ? '2px solid #e8d6a0' : '2px solid rgba(232, 214, 160, 0.25)',
        });
        const art = el(doc, 'div', 'creator-card-art');
        Object.assign(art.style, { width: '100%', aspectRatio: '4 / 3', background: 'linear-gradient(135deg, #2b2418, #4a3d26)' });
        const url = presetArtUrl(p.art_key);
        if (url) {
          const img = el(doc, 'img', 'creator-card-img');
          img.alt = '';
          img.src = url;
          Object.assign(img.style, { width: '100%', height: '100%', objectFit: 'cover', display: 'block' });
          // Owner art is supplied separately: a missing file leaves the neutral placeholder behind it.
          img.addEventListener('error', () => img.remove());
          art.appendChild(img);
        }
        const name = el(doc, 'span', 'creator-card-name', p.name);
        name.style.fontWeight = 'bold';
        name.style.marginTop = '4px';
        const desc = el(doc, 'span', 'creator-card-desc', p.description);
        desc.style.fontSize = '14px';
        card.append(art, name, desc);
        card.addEventListener('click', () => { selectedPreset = p.id; render(); });
        card.addEventListener('keydown', (e) => {
          const i = presets.indexOf(p);
          const n = presets.length;
          const to = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? presets[(i + 1) % n]
            : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? presets[(i - 1 + n) % n]
              : e.key === 'Home' ? presets[0] : e.key === 'End' ? presets[n - 1] : undefined;
          if (to) { e.preventDefault(); selectedPreset = to.id; render(); (body.querySelector(`[data-key="preset:${to.id}"]`) as HTMLElement | null)?.focus(); }
        });
        list.appendChild(card);
      }
      body.appendChild(list);
      body.appendChild(navRow(selectedPreset !== null));
    };

    const renderEdit = (c: Creator): void => {
      body.appendChild(para(doc, CREATOR_COPY.editHeading, 'creator-heading', 'heading'));
      if (canEditAttributes(c)) {
        body.appendChild(para(doc, P.attributes, 'creator-subheading', 'heading'));
        body.appendChild(para(doc, fill(P.attributeCreditsLeft, { n: attributeCreditsLeft(c) }), 'creator-attr-left', 'note'));
        const r = c.catalog.rules;
        for (const k of ATTRIBUTE_KEYS) {
          const input = el(doc, 'input', `creator-attr creator-attr-${k}`);
          input.type = 'number'; input.min = String(r.attribute_min); input.max = String(r.attribute_max); input.step = '1';
          input.value = String(c.choices.attributes[k]);
          input.dataset.key = `attr:${k}`;
          styleField(input);
          input.addEventListener('change', () => { setAttribute(c, k, Number(input.value)); render(); });
          body.appendChild(labelled(ATTR_LABEL[k], input, 'creator-attr-row'));
        }
      }
      const mode = skillEditMode(c);
      if (mode !== 'none') {
        body.appendChild(para(doc, P.skills, 'creator-subheading', 'heading'));
        body.appendChild(para(doc, fill(P.skillCreditsLeft, { n: skillCreditsLeft(c) }), 'creator-skill-left', 'note'));
        const h = heritageRow(c);
        for (const s of c.catalog.rules.skills.filter((k) => k.trainable && h.skill_costs.some((x) => x.skill === k.id))) {
          const level = skillLevel(c, s.id);
          const cost = fill(P.skillCost, { n: levelCost(h, s.id, SkillAdvancementClass.Trained) });
          if (mode === 'add_trained') {
            const box = el(doc, 'input', `creator-skill creator-skill-${s.id}`);
            box.type = 'checkbox';
            box.dataset.key = `skill:${s.id}`;
            box.checked = level === SkillAdvancementClass.Trained || level === SkillAdvancementClass.Specialized;
            const target = box.checked ? SkillAdvancementClass.Untrained : SkillAdvancementClass.Trained;
            box.disabled = !canSetSkill(c, s.id, target);
            box.addEventListener('change', () => { setSkill(c, s.id, target); render(); });
            body.appendChild(labelled(`${s.name} (${cost})`, box, 'creator-skill-row'));
          } else {
            const opts2 = [SkillAdvancementClass.Untrained, SkillAdvancementClass.Trained, SkillAdvancementClass.Specialized]
              .filter((l) => l === level || canSetSkill(c, s.id, l))
              .map((l) => ({ value: l, label: l === SkillAdvancementClass.Specialized ? P.specialized : l === SkillAdvancementClass.Trained ? P.trained : P.untrained }));
            body.appendChild(labelled(`${s.name} (${cost})`, select(`skill:${s.id}`, opts2, level, (v) => setSkill(c, s.id, v)), 'creator-skill-row'));
          }
        }
      }
      body.appendChild(navRow(true));
    };

    const stepper = (c: Creator, field: AppearanceIndexField, label: string): HTMLElement | null => {
      const n = fieldCount(c, field);
      const isHat = field === 'headgearStyle';
      if (n === 0 && !isHat) return null;
      if (isHat && n === 0) return null;
      const values = isHat ? [NO_HEADGEAR, ...Array.from({ length: n }, (_, i) => i)] : Array.from({ length: n }, (_, i) => i);
      const cur = c.choices.appearance[field] as number;
      const at = Math.max(0, values.indexOf(cur));
      const row = el(doc, 'div', `creator-selector creator-sel-${field}`);
      row.setAttribute('role', 'group');
      row.setAttribute('aria-label', label);
      Object.assign(row.style, { display: 'flex', alignItems: 'center', gap: '4px' });
      const shown = cur === NO_HEADGEAR ? `${label}: ${P.none}` : fill(P.selectorValue, { label, n: (isHat ? at : at + 1), total: n });
      const out = el(doc, 'output', 'creator-sel-value', shown);
      out.style.minWidth = '180px';
      const move = (d: number): void => {
        setAppearanceIndex(c, field, values[(at + d + values.length) % values.length]);
        render();
        announce(body.querySelector(`.creator-sel-${field} .creator-sel-value`)?.textContent ?? '');
      };
      const prev = plateButton(doc, '<', 'creator-sel-prev', `sel-prev:${field}`, () => move(-1), { small: true, ariaLabel: fill(P.previous, { label }) });
      const next = plateButton(doc, '>', 'creator-sel-next', `sel-next:${field}`, () => move(1), { small: true, ariaLabel: fill(P.following, { label }) });
      const lock = !canEditAppearance(c) || values.length < 2;
      setDisabled(prev, lock); setDisabled(next, lock);
      row.append(prev, out, next);
      return row;
    };

    const renderAppearance = (c: Creator): void => {
      body.appendChild(para(doc, CREATOR_COPY.appearanceHeading, 'creator-heading', 'heading'));
      const hs = allowedHeritages(c);
      body.appendChild(labelled(P.heritage, select('heritage', hs.map((h) => ({ value: h.id, label: h.name })), c.choices.heritage, (v) => setHeritage(c, v)), 'creator-heritage-row'));
      const gs = allowedGenders(c);
      body.appendChild(labelled(P.gender, select('gender', gs.map((g) => ({ value: g.id, label: g.name })), c.choices.gender, (v) => setGender(c, v)), 'creator-gender-row'));
      if (!canEditAppearance(c)) {
        body.appendChild(para(doc, P.appearanceLocked, 'creator-appearance-locked', 'note'));
      } else {
        body.appendChild(plateButton(doc, CREATOR_COPY.randomize, 'creator-randomize', 'randomize', () => { randomize(c, opts.random); render(); }));
        for (const s of SELECTORS) { const r = stepper(c, s.field, s.label); if (r) body.appendChild(r); }
        for (const s of SHADES) {
          if (!offersShade(c, s.field)) continue;
          const range = el(doc, 'input', `creator-shade creator-shade-${s.field}`);
          range.type = 'range'; range.min = '0'; range.max = '1'; range.step = '0.01';
          range.value = String(c.choices.appearance[s.field]);
          range.dataset.key = `shade:${s.field}`;
          range.addEventListener('input', () => { setShade(c, s.field, Number(range.value)); });
          body.appendChild(labelled(s.label, range, 'creator-shade-row'));
        }
      }
      body.appendChild(navRow(true));
    };

    const renderName = (c: Creator): void => {
      body.appendChild(para(doc, CREATOR_COPY.nameHeading, 'creator-heading', 'heading'));
      const input = el(doc, 'input', 'creator-name');
      input.type = 'text'; input.maxLength = 32; input.autocomplete = 'off'; input.spellcheck = false;
      input.value = c.choices.name;
      input.dataset.key = 'name';
      styleField(input);
      input.addEventListener('input', () => { setName(c, input.value); });
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); setName(c, input.value); void create(c); } });
      body.appendChild(labelled(CREATOR_COPY.nameLabel, input, 'creator-name-row'));
      if (choosesStartArea(c)) {
        const areas = startAreasFor(heritageRow(c)).map((i) => ({ value: i, label: c.catalog.rules.start_areas.find((a) => a.index === i)?.name ?? String(i) }));
        body.appendChild(labelled(P.startArea, select('start-area', areas, c.choices.startArea, (v) => setStartArea(c, v)), 'creator-start-row'));
      }
      if (nameMessage) body.appendChild(para(doc, nameMessage, 'creator-name-error'));
      if (status) body.appendChild(para(doc, status, 'creator-status'));
      if (offerStartOver && !busy) {
        const so = el(doc, 'div', 'creator-start-over');
        so.append(
          plateButton(doc, CREATOR_COPY.startOver, 'creator-start-over-yes', 'start-over', () => { void create(c, true); }),
          plateButton(doc, CREATOR_COPY.cancel, 'creator-start-over-no', 'start-over-cancel', () => { offerStartOver = false; nameMessage = null; render(false, 'create'); }),
        );
        body.appendChild(so);
      }
      const row = navRow(false, false);
      const go2 = plateButton(doc, CREATOR_COPY.create, 'creator-create', 'create', () => { setName(c, input.value); void create(c); });
      setDisabled(go2, busy);
      row.appendChild(go2);
      body.appendChild(row);
      setDisabled(row.querySelector('.creator-back') as HTMLButtonElement, busy);
      input.disabled = busy;
    };

    const renderDone = (): void => {
      body.appendChild(para(doc, created!.message, 'creator-success'));
      body.appendChild(para(doc, created!.accountNotice, 'creator-account-notice', 'note'));
      body.appendChild(plateButton(doc, P.continue, 'creator-continue', 'continue', () => close('created')));
    };

    async function create(c: Creator, startOver = false): Promise<void> {
      if (busy) return;
      busy = true; nameMessage = null; status = P.creating; offerStartOver = false;
      render();
      announce(P.creating);
      let r: SubmitResult;
      try {
        r = startOver ? await (opts.startOverFn ?? startOverAndSubmit)(c, opts.submit) : await (opts.submitFn ?? submitCharacter)(c, opts.submit);
      } catch {
        // A runner that throws (it should not) still leaves the player a message and a working Create button.
        r = { kind: 'error', message: fill(CREATOR_COPY.failed, { reason: P.unexpected }) };
      } finally { busy = false; }
      status = null;
      if (r.kind === 'created') { created = r; step = 'done'; render(true); announce(r.message); return; }
      nameMessage = r.message;
      offerStartOver = r.kind === 'start_over';
      render(true, r.kind === 'name' ? 'name' : offerStartOver ? 'start-over' : 'create');
      alert(r.message);
    }

    function render(newStep = false, focusKey?: string): void {
      const active = doc.activeElement as HTMLElement | null;
      const keep = focusKey ?? (!newStep && active && body.contains(active) ? active.dataset.key : undefined);
      body.replaceChildren();
      if (step === 'loading') {
        body.appendChild(para(doc, P.loadingCatalog, 'creator-loading'));
        const row = el(doc, 'div', 'creator-nav');
        row.appendChild(plateButton(doc, opts.standalone ? P.skip : CREATOR_COPY.back, 'creator-back', 'back', () => close('closed')));
        body.appendChild(row);
      }
      else if (step === 'unavailable') {
        body.appendChild(para(doc, P.catalogUnavailable, 'creator-unavailable'));
        const row = el(doc, 'div', 'creator-nav');
        row.append(
          plateButton(doc, opts.standalone ? P.skip : CREATOR_COPY.back, 'creator-back', 'back', () => close('closed')),
          plateButton(doc, P.retry, 'creator-retry', 'retry', () => { void load(); }),
        );
        body.appendChild(row);
      } else if (step === 'preset') renderPreset();
      else if (step === 'edit') renderEdit(creator!);
      else if (step === 'appearance') renderAppearance(creator!);
      else if (step === 'name') renderName(creator!);
      else if (step === 'done') renderDone();
      const target = (keep ? body.querySelector<HTMLElement>(`[data-key="${keep}"]`) : null)
        ?? (newStep ? body.querySelector<HTMLElement>('h2') : null);
      if (target) {
        if (target.tagName === 'H2') target.tabIndex = -1;
        try { target.focus(); } catch { /* detached document */ }
      }
    }

    void load();
    announce(P.loadingCatalog);
  });
}
