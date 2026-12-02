/**
 * Enhanced Graphics: the Options row. GameUI calls `addGfxOptionsRow` from one guarded hook in its Graphics
 * Options section; the row reads and writes only through the GfxController.
 *
 * The row shows on every page now the URL gate is lifted (gfxUiEnabled). Per-effect toggles are not in the UI;
 * `setEffects` stays API-only.
 *
 * A pick goes through the switch indicator (gfxSwitchIndicator.ts): the "Applying graphics settings" overlay
 * paints first, then the preset changes, because the change recompiles every retail program and can block
 * the page for seconds. Picking the preset already chosen changes nothing and shows nothing.
 */
import type { GfxController, GfxPreset } from './contract.js';
import { GFX_SOFTWARE_REASON, gfxUiEnabled } from './GfxSettings.js';
import { createGfxSwitchScheduler, type GfxSwitchScheduler } from './gfxSwitchIndicator.js';

export const GFX_ROW_LABEL = 'Enhanced Graphics';

export const GFX_PRESET_LABELS: Readonly<Record<GfxPreset, string>> = {
  classic: 'Classic', low: 'Low', medium: 'Medium', high: 'High',
};
const LABEL_ORDER: readonly GfxPreset[] = ['classic', 'low', 'medium', 'high'];

export interface GfxRowModel {
  label: string;
  /** The shown value: the player's chosen preset. */
  current: string;
  /** The choices; undefined when the row is disabled (software renderer). */
  options: string[] | undefined;
  /** Why the row is disabled, or null. */
  disabledReason: string | null;
  /** Apply a choice from `options` at once; unknown text and the current choice are ignored. */
  select: (choice: string) => void;
  /** Whether `select(choice)` would change the chosen preset. */
  changes: (choice: string) => boolean;
}

const presetFor = (choice: string): GfxPreset | undefined => LABEL_ORDER.find((k) => GFX_PRESET_LABELS[k] === choice);

/** The row's content for the current controller state, or null when the row is hidden by the URL gate (lifted: never). */
export function gfxRowModel(controller: GfxController, opts: { url: string | URL | null | undefined; software: boolean }): GfxRowModel | null {
  if (!gfxUiEnabled(opts.url)) return null;
  const labels = LABEL_ORDER.map((p) => GFX_PRESET_LABELS[p]);
  return {
    label: GFX_ROW_LABEL,
    current: GFX_PRESET_LABELS[controller.get().chosen],
    options: opts.software ? undefined : labels,
    disabledReason: opts.software ? GFX_SOFTWARE_REASON : null,
    select: (choice) => {
      const p = presetFor(choice);
      if (p && p !== controller.get().chosen) controller.setPreset(p);
    },
    changes: (choice) => {
      const p = presetFor(choice);
      return p !== undefined && p !== controller.get().chosen;
    },
  };
}

/** What GameUI lends the row: its own dropdown-row builder, a repaint, and where the controller says software. */
export interface GfxRowHost {
  addDropdownRow(container: HTMLElement, label: string, current: string, options?: string[], onSelect?: (value: string) => void): void;
  rerender(): void;
}

/** Add the row (and the disabled reason line, if any) to `container`. Returns false when hidden. */
export function addGfxOptionsRow(
  host: GfxRowHost, container: HTMLElement, controller: GfxController,
  opts: { url: string | URL | null | undefined; software: boolean; schedule?: GfxSwitchScheduler },
): boolean {
  const m = gfxRowModel(controller, opts);
  if (!m) return false;
  const pick = (v: string): void => {
    const schedule = opts.schedule ?? defaultScheduler(container.ownerDocument);
    // A pick of the current preset while another pick waits still goes through, so it replaces that one
    // (last pick wins); select() re-checks at apply time and does nothing for the current preset.
    if (!m.changes(v) && !schedule.pending) { host.rerender(); return; }
    schedule(() => m.select(v), () => host.rerender());
  };
  host.addDropdownRow(container, m.label, m.current, m.options, m.options ? pick : undefined);
  if (m.disabledReason) {
    const note = container.ownerDocument.createElement('div');
    note.className = 'dw-gfx-disabled-reason';
    note.textContent = m.disabledReason;
    Object.assign(note.style, { width: '272px', maxWidth: '100%', padding: '0 0 2px 152px', boxSizing: 'border-box', fontSize: '11px', opacity: '0.75', flexShrink: '0' });
    container.appendChild(note);
  }
  return true;
}

/** One scheduler per document, so picks made from repainted rows share one overlay and one pending change. */
const schedulers = new WeakMap<Document, GfxSwitchScheduler>();
function defaultScheduler(doc: Document): GfxSwitchScheduler {
  let s = schedulers.get(doc);
  if (!s) { s = createGfxSwitchScheduler({ doc }); schedulers.set(doc, s); }
  return s;
}
