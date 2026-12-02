/**
 * DreamWeave perf (release-frame split): the shared parser for the split's
 * per-candidate URL switches (`?drainslice=`, and the later
 * `?collisionfirst=` / `?terrainslice=` / `?firstpumpskip=` /
 * `?audioearly=`). The same shape as ArrivalRing's arrivalSliceOn:
 *
 *   - `0` / `false` / `off` / `no` turns the switch off on every build;
 *   - `1` / `true` / `on` / `yes` turns it on only where URL overrides are
 *     honoured (a dev server or a VITE_ACJS_URL_OVERRIDES=1 build), in
 *     either edition;
 *   - otherwise the DreamWeave edition's default (`<NAME>_DREAMWEAVE_DEFAULT`,
 *     set per switch after measurement), and off in the upstream edition.
 *
 * A page reads each switch once and caches it. The switches that predate this
 * file (arrivalslice, hudfirst) keep their own parsers.
 */
import { isDreamWeave } from '../edition.js';
import { urlOverridesEnabled } from '../../config/urlOverrides.js';

/** The values that turn a switch off / on (compared lower-cased). */
const SWITCH_OFF = new Set(['0', 'false', 'off', 'no']);
const SWITCH_ON = new Set(['1', 'true', 'on', 'yes']);

export interface PerfSwitchInputs {
  /** The page URL's query string. */
  search: string;
  /** isDreamWeave(). */
  dreamWeave: boolean;
  /** urlOverridesEnabled(). */
  urlOverrides: boolean;
  /** The DreamWeave edition's default for this switch. */
  dreamWeaveDefault: boolean;
}

/** One switch's value for these inputs (pure: the tests call it). */
export function perfSwitchOn(name: string, i: PerfSwitchInputs): boolean {
  const raw = new URLSearchParams(i.search).get(name);
  const v = raw === null ? null : raw.toLowerCase();
  if (v !== null && SWITCH_OFF.has(v)) return false;
  if (v !== null && SWITCH_ON.has(v) && i.urlOverrides) return true;
  return i.dreamWeave ? i.dreamWeaveDefault : false;
}

/** A page's switch: read from the URL and edition on the first call, then cached. */
export function pagePerfSwitch(name: string, dreamWeaveDefault: boolean): () => boolean {
  let on: boolean | null = null;
  return () => {
    on ??= perfSwitchOn(name, {
      search: typeof location !== 'undefined' ? location.search : '',
      dreamWeave: isDreamWeave(),
      urlOverrides: urlOverridesEnabled(),
      dreamWeaveDefault,
    });
    return on;
  };
}

/** Candidate 1 (budgeted backlog drain after a gate release): the DreamWeave default, off until measured. */
export const DRAIN_SLICE_DREAMWEAVE_DEFAULT = false;

/** `?drainslice=`: the session gate's backlog drains in budgeted frame slices (dreamweave/perf/DrainSlice.ts). */
export const drainSliceOn: () => boolean = pagePerfSwitch('drainslice', DRAIN_SLICE_DREAMWEAVE_DEFAULT);
