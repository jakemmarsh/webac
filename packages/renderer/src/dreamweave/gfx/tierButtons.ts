/**
 * Graphics quality tiers: the four side-by-side Classic / Low / Medium / High buttons at the head of the
 * Options Config page's Graphics Options section. GameUI calls `addTierButtons` from one guarded hook; the
 * buttons read and write only through the GfxController and the host's `applyRows`.
 *
 * The lit button is the derived tier (qualityTiers.deriveTier). When the player has moved any covered row off
 * the chosen tier's values, nothing is lit and a "Custom" caption shows.
 *
 * A change that recompiles programs goes through the switch indicator (gfxSwitchIndicator.ts): the overlay paints,
 * then the preset change and the row writes land together, then the panel repaints once (`host.rerender`).
 */
import { GFX_PRESET_ORDER, type GfxController, type GfxEffects, type GfxPreset } from './contract.js';
import { GFX_SOFTWARE_REASON, presetEffects } from './GfxSettings.js';
import { createGfxSwitchScheduler, type GfxSwitchScheduler } from './gfxSwitchIndicator.js';
import { deriveTier, tierRowValues, type TierRowKey } from './qualityTiers.js';

export const GFX_PRESET_LABELS: Readonly<Record<GfxPreset, string>> = {
  classic: 'Classic', low: 'Low', medium: 'Medium', high: 'High',
};

export const GFX_CUSTOM_LABEL = 'Custom';

/** What GameUI lends the buttons: the live options dict, the era's visible rows, and the two ways to apply. */
export interface TierButtonsHost {
  settings: Record<string, boolean | number | string>;
  visibleRows: ReadonlySet<TierRowKey>;
  /** GameUI's applyOptionsBulk without its own repaint: merges, runs every apply hook, saves. */
  applyRows(patch: Record<string, number | boolean>): void;
  /** The one repaint of the panel, run after the change has landed. */
  rerender(): void;
}

/**
 * Choose a tier with no per-effect overrides (setPreset's clearOverrides). Pinning every effect as an override
 * instead would stop the frame-time shed from lowering anything.
 */
export function chooseTier(controller: GfxController, tier: GfxPreset): void {
  controller.setPreset(tier, { clearOverrides: true });
}

/** One switch scheduler per document, shared by tier clicks, Reset and Defaults so they share one overlay. */
const schedulers = new WeakMap<Document, GfxSwitchScheduler>();
export function gfxSwitchSchedulerFor(doc: Document): GfxSwitchScheduler {
  let sch = schedulers.get(doc);
  if (!sch) { sch = createGfxSwitchScheduler({ doc }); schedulers.set(doc, sch); }
  return sch;
}

/** Whether choosing `tier` would change what compiles: another preset, or leftover per-effect overrides. */
export function tierNeedsCompile(controller: GfxController, tier: GfxPreset): boolean {
  const st = controller.get();
  if (st.chosen !== tier) return true;
  const want = presetEffects(tier);
  return (Object.keys(want) as Array<keyof GfxEffects>).some((k) => st.chosenEffects[k] !== want[k]);
}

/**
 * Run `change` (which ends by choosing `tier`) behind the overlay when it recompiles; otherwise at once.
 * A change already waiting keeps the overlay, so a second action replaces it (last wins).
 */
export function runTierChange(controller: GfxController, tier: GfxPreset, schedule: GfxSwitchScheduler, change: () => void, done: () => void): void {
  if (tierNeedsCompile(controller, tier) || schedule.pending) schedule(change, done);
  else { change(); done(); }
}

function paintTierButton(btn: HTMLElement, lit: boolean, recommended: boolean): void {
  btn.className = 'dw-gfx-tier-btn' + (lit ? ' dw-gfx-tier-lit' : '') + (recommended ? ' dw-gfx-tier-recommended' : '');
  btn.setAttribute('aria-pressed', lit ? 'true' : 'false');
  Object.assign(btn.style, {
    background: lit ? '#7a1a1a' : '#2a0c0c',
    border: recommended ? '1px dashed #e8c766' : lit ? '1px solid #e8c766' : '1px solid #8a6d2b',
  });
}

/** Recompute the lit button and the Custom caption in place (a slider moved a covered row). No repaint. */
export function updateTierButtons(group: HTMLElement, host: TierButtonsHost, controller: GfxController): void {
  const derived = deriveTier(host.settings, controller.get().chosen, host.visibleRows);
  for (const b of group.querySelectorAll('button[data-tier]')) {
    const el = b as HTMLElement;
    paintTierButton(el, derived === el.getAttribute('data-tier'), el.classList.contains('dw-gfx-tier-recommended'));
  }
  const wrap = group.parentElement;
  if (!wrap) return;
  const existing = wrap.querySelector('.dw-gfx-custom-caption');
  const software = !!group.dataset.dwSoftware;
  if (derived === 'custom' && !software) {
    if (existing) return;
    const cap = group.ownerDocument.createElement('div');
    cap.className = 'dw-gfx-custom-caption';
    cap.textContent = GFX_CUSTOM_LABEL;
    Object.assign(cap.style, { fontSize: '11px', opacity: '0.75', paddingTop: '2px', textAlign: 'right' });
    group.after(cap);
  } else existing?.remove();
}

/** Reset (Config page): restore the snapshot tier with no leftover overrides from tier clicks since. */
export function gfxResetStep(controller: GfxController, snapshotChosen: GfxPreset): void {
  chooseTier(controller, snapshotChosen);
}

/** Defaults (Config page): the Low tier. Returns the Low rows for the caller to apply. */
export function gfxDefaultsStep(controller: GfxController, visible: ReadonlySet<TierRowKey>): Record<string, number | boolean> {
  chooseTier(controller, 'low');
  return tierRowValues('low', visible);
}

export function addTierButtons(
  host: TierButtonsHost, container: HTMLElement, controller: GfxController,
  opts: { software: boolean; recommend?: GfxPreset | null; schedule?: GfxSwitchScheduler },
): HTMLElement {
  const doc = container.ownerDocument;
  const derived = deriveTier(host.settings, controller.get().chosen, host.visibleRows);

  const wrap = doc.createElement('div');
  wrap.className = 'dw-gfx-tiers-wrap';
  Object.assign(wrap.style, { width: '100%', flexShrink: '0', boxSizing: 'border-box', padding: '2px 4px' });

  const group = doc.createElement('div');
  group.className = 'dw-gfx-tiers';
  group.setAttribute('data-dw-gfx-tiers', '');
  group.setAttribute('role', 'group');
  Object.assign(group.style, { display: 'flex', gap: '4px', width: '100%' });

  for (const tier of GFX_PRESET_ORDER) {
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.setAttribute('data-tier', tier);
    btn.textContent = GFX_PRESET_LABELS[tier];
    btn.disabled = opts.software;
    Object.assign(btn.style, {
      flex: '1 1 0', minWidth: '0', height: '26px', padding: '0', cursor: opts.software ? 'default' : 'pointer',
      color: '#fff', font: 'inherit', fontSize: '13px', textAlign: 'center', opacity: opts.software ? '0.45' : '1',
    });
    paintTierButton(btn, derived === tier, opts.recommend === tier);
    btn.addEventListener('click', () => {
      if (opts.software) return;
      const schedule = opts.schedule ?? gfxSwitchSchedulerFor(doc);
      // The tier already lit with its rows in place: nothing to do, nothing to show.
      if (!schedule.pending && !tierNeedsCompile(controller, tier) && deriveTier(host.settings, controller.get().chosen, host.visibleRows) === tier) return;
      runTierChange(controller, tier, schedule, () => {
        chooseTier(controller, tier);
        const patch = tierRowValues(tier, host.visibleRows);
        if (Object.keys(patch).length > 0) host.applyRows(patch);
      }, () => host.rerender());
    });
    group.appendChild(btn);
  }
  wrap.appendChild(group);

  if (opts.software) {
    const note = doc.createElement('div');
    note.className = 'dw-gfx-disabled-reason';
    note.textContent = GFX_SOFTWARE_REASON;
    Object.assign(note.style, { fontSize: '11px', opacity: '0.75', paddingTop: '2px' });
    wrap.appendChild(note);
  }
  container.appendChild(wrap);
  group.dataset.dwSoftware = opts.software ? '1' : '';
  updateTierButtons(group, host, controller);
  return group;
}
