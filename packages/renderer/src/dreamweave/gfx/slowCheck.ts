/**
 * DreamWeave graphics tiers: the slow-machine check. A pure state machine over the first minutes of
 * drawn-world time: it fires once when the machine is clearly too slow, meaning the resolution
 * controller has nothing left to give (ratio at its floor on the Low or Classic preset) and the
 * window median stays over the controller's own "too slow" line for a sustained stretch. The host
 * shows a prompt when it fires.
 */
import { DOWN_MS } from '../../scene/DynamicResolution.js';
import type { GfxPreset } from './contract.js';

export const SLOW_CHECK = {
  /** Drawn-world time before samples count (the load and first-frames spikes are not the machine's pace). */
  settleMs: 60_000,
  /** Slow time that must accumulate, unbroken, before the check fires. */
  sustainMs: 30_000,
  /** Past this much drawn-world time the check is done and never fires. */
  giveUpMs: 300_000,
  slowMedianMs: DOWN_MS,
} as const;

export interface SlowCheckSample {
  /** Cumulative drawn-world time (ms). */
  worldMs: number;
  /** DynamicResolution's most recent evaluated window median, or null before the first. */
  windowMedianMs: number | null;
  ratioAtFloor: boolean;
  activePreset: GfxPreset;
}

export class SlowCheck {
  private readonly armed: boolean;
  private slowSince: number | null = null;
  private _done = false;

  constructor(armed: boolean) {
    this.armed = armed;
    this._done = !armed;
  }

  get done(): boolean { return this._done; }

  sample(s: SlowCheckSample): 'idle' | 'fire' {
    if (this._done) return 'idle';
    if (s.worldMs > SLOW_CHECK.giveUpMs) { this._done = true; return 'idle'; }
    if (s.worldMs < SLOW_CHECK.settleMs) return 'idle';
    const exhausted = s.ratioAtFloor && (s.activePreset === 'low' || s.activePreset === 'classic');
    const slow = exhausted && s.windowMedianMs !== null && s.windowMedianMs > SLOW_CHECK.slowMedianMs;
    if (!slow) { this.slowSince = null; return 'idle'; }
    if (this.slowSince === null) this.slowSince = s.worldMs;
    if (s.worldMs - this.slowSince >= SLOW_CHECK.sustainMs) {
      this._done = true;
      return 'fire';
    }
    return 'idle';
  }
}
