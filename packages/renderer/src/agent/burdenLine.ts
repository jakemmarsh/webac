/**
 * The agent's burden figures, as the client draws them (BUG.negative-burden-display).
 *
 * Retail never shows a load below zero: EncumbranceSystem::Load @ 0x004fcc40 answers 0 for a negative
 * EncumbranceVal (and 3 with no capacity), and every reader goes through it (CACQualities::InqLoad @ 0x0058f130):
 * the inventory strip (gmBackpackUI::SetLoadLevel @ 0x004a6ea0, which also clamps load / 3 to 0..1 for its meter and
 * "N%" text), the burden indicator (0x004e6ce0), the run rate and jump height (EncumbranceSystem::LoadMod @
 * 0x004fcc70). ACE's EncumbranceSystem.GetBurden is the same sum. A server can still hold a negative total (a fork
 * that turns burden off below a level, then subtracts each sold item's burden from 0), so the line says the total is
 * the server's and below zero, without printing a negative burden.
 */
import { getBurden } from '@ac/shared';

/** Burden as a percent of capacity, never below 0; 0 with no capacity known (as the strip's own read). */
export function agentBurdenPercent(current: number, max: number): number {
  return max > 0 ? getBurden(max, current) * 100 : 0;
}

/** "42% (2205/5250)" for the observe line; undefined with no capacity known. */
export function agentBurdenText(current: number, max: number): string | undefined {
  if (!(max > 0)) return undefined;
  const pct = Math.round(agentBurdenPercent(current, max));
  if (current < 0) {
    return `${pct}% (0/${max}; the server's burden total is ${Math.abs(current).toLocaleString('en-US')} below zero: its own figure, drawn as 0 as retail does, and it stays 0% until what you pick up brings that total back above zero)`;
  }
  return `${pct}% (${current}/${max})`;
}
