/**
 * Enhanced Graphics: the Options row. GameUI calls `addGfxOptionsRow` from one guarded hook in its Graphics
 * Options section; the row reads and writes only through the GfxController.
 *
 * Phase 0 gate: no effect is drawn yet, so the row is hidden unless the page URL has a `gfx` query parameter
 * (gfxUiEnabled). Per-effect toggles are not in the UI; `setEffects` stays API-only.
 */
import type { GfxController, GfxPreset } from './contract.js';
import { GFX_SOFTWARE_REASON, gfxUiEnabled } from './GfxSettings.js';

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
  /** Apply a choice from `options`; unknown text is ignored. */
  select: (choice: string) => void;
}

/** The row's content for the current controller state, or null when the row is hidden by the URL gate. */
export function gfxRowModel(controller: GfxController, opts: { url: string | URL | null | undefined; software: boolean }): GfxRowModel | null {
  if (!gfxUiEnabled(opts.url)) return null;
  const labels = LABEL_ORDER.map((p) => GFX_PRESET_LABELS[p]);
  return {
    label: GFX_ROW_LABEL,
    current: GFX_PRESET_LABELS[controller.get().chosen],
    options: opts.software ? undefined : labels,
    disabledReason: opts.software ? GFX_SOFTWARE_REASON : null,
    select: (choice) => {
      const p = LABEL_ORDER.find((k) => GFX_PRESET_LABELS[k] === choice);
      if (p) controller.setPreset(p);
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
  opts: { url: string | URL | null | undefined; software: boolean },
): boolean {
  const m = gfxRowModel(controller, opts);
  if (!m) return false;
  host.addDropdownRow(container, m.label, m.current, m.options, m.options ? (v) => { m.select(v); host.rerender(); } : undefined);
  if (m.disabledReason) {
    const note = container.ownerDocument.createElement('div');
    note.className = 'dw-gfx-disabled-reason';
    note.textContent = m.disabledReason;
    Object.assign(note.style, { width: '272px', maxWidth: '100%', padding: '0 0 2px 152px', boxSizing: 'border-box', fontSize: '11px', opacity: '0.75', flexShrink: '0' });
    container.appendChild(note);
  }
  return true;
}
