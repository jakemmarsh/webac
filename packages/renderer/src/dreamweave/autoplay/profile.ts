/**
 * DreamWeave fork, auto-play: the routine profile Auto Fight (and Patrol) runs, built in memory each time it is
 * turned on and never stored. VirindiTank's generated [Default] macro profile (ui/automation/VTankWindow.ts: the
 * template plus generateLoadout's Items and Consumables), with buffing and looting off (design non-goals) and Monster
 * Range the largest engage range the loadout can produce; the engage filter (engage.ts) narrows it per target to the
 * style in use. Navigation only with a patrol route.
 */
import { emptyVtankData, type Route, type RoutineProfile } from '@ac/shared';
import type { Loadout } from '../../agent/macro/defaultLoadout.js';
import { MELEE_ENGAGE_M } from './engage.js';

export const AUTO_PROFILE_NAME = 'DreamWeave Auto';

export function buildAutoProfile(loadout: Loadout, patrol?: Route, opts: { maxEngageM?: number } = {}): RoutineProfile {
  const attackDistance = Math.max(MELEE_ENGAGE_M, opts.maxEngageM ?? MELEE_ENGAGE_M);
  return {
    name: AUTO_PROFILE_NAME,
    modules: { buffs: false, vitals: true, combat: true, looting: false, navigation: !!patrol, inventory: false, service: false },
    initialState: 'Default',
    states: [{ name: 'Default', rules: [] }],
    loot: [],
    buffSets: [],
    routes: patrol ? [patrol] : [],
    ...(patrol ? { navRoute: patrol.name } : {}),
    macro: true,
    ruleFiring: 'once',
    settings: { EnableBuffing: false, EnableLooting: false, AttackDistance: attackDistance, EnableNav: !!patrol },
    vtank: { ...emptyVtankData(), items: [...loadout.items], consumables: [...loadout.consumables] },
  };
}
