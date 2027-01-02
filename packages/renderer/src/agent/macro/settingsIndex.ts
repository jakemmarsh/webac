/**
 * A plan's settings looked up by name (PERF.routine-steady-cost-crowd, 2027-01-02). The planners found each setting by
 * walking the whole list (~100 entries, each lower-cased and looked up among VTank's options), and combat asked for
 * several of them for every spell family of every monster: the largest cost of a routine tick in a 180-creature camp.
 *
 * Made afresh by each plan from the settings as they stand, and dropped with it: a setting changed by a rule or the
 * window is read by the next plan.
 */
import { vtOption } from '@ac/shared';

export type SettingValue = string | number | boolean;
export type SettingsIndex = ReadonlyMap<string, SettingValue>;

/** By lower-case name: each setting as it is spelled and as VTank names it. Of two spellings of one, the first listed. */
export function indexSettings(settings: Record<string, SettingValue>): SettingsIndex {
  const out = new Map<string, SettingValue>();
  for (const [k, v] of Object.entries(settings)) {
    const spelled = k.toLowerCase(), named = vtOption(k)?.name.toLowerCase();
    if (!out.has(spelled)) out.set(spelled, v);
    if (named !== undefined && !out.has(named)) out.set(named, v);
  }
  return out;
}
