/**
 * One current-vital update into the player's vitals: Health / Stamina / Mana (keys 2 / 4 / 6).
 *
 * BUG.gdl-health-loss-not-combat — the same change arrives as two messages. ACE ticks a vital with
 * the short 0x02E9; the GDL family always sends the whole record, 0x02E7, with the current key
 * (WeenieObject.cpp NotifyAttribute2ndStatUpdated). Retail reads both into the same quality, so
 * both handlers come through here, and what follows from losing health follows from either.
 */
import { VitalId, VitalKey } from '@ac/shared';
import type { PlayerState } from './PlayerState.js';

const CURRENT_VITALS: Readonly<Record<number, VitalId>> = {
  [VitalKey.Health]: VitalId.Health,
  [VitalKey.Stamina]: VitalId.Stamina,
  [VitalKey.Mana]: VitalId.Mana,
};

export interface CurrentVitalChange {
  vital: VitalId;
  /** Health went down: a blow, a spell, a fall, a trap. */
  healthLost: boolean;
  /** What VitalSystem.setCurrent reports: how far the server's value is above our own max. */
  aboveMax: number;
}

/** Apply `key` = `value`; null when the key is not a current vital. */
export function applyCurrentVital(player: Pick<PlayerState, 'vitals' | 'attributes'>, key: number, value: number): CurrentVitalChange | null {
  const vital = CURRENT_VITALS[key];
  if (vital === undefined) return null;
  const healthLost = vital === VitalId.Health && value < player.vitals.getCurrent(VitalId.Health);
  return { vital, healthLost, aboveMax: player.vitals.setCurrent(vital, value, player.attributes) };
}
