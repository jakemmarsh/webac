/**
 * The creator's fit-to-viewport rule, as a pure function so the thresholds are testable without a layout engine.
 * From 1100 x 640 CSS px up the creator fills exactly the window height (no page scroll; only the skill list and,
 * as a fallback, the look column scroll). Below either side the columns stack and the page scrolls normally.
 */
export const FIT_MIN_WIDTH = 1100;
export const FIT_MIN_HEIGHT = 640;

export type FitMode = 'fit' | 'stack';

export function fitMode(width: number, height: number): FitMode {
  return width >= FIT_MIN_WIDTH && height >= FIT_MIN_HEIGHT ? 'fit' : 'stack';
}

/** Below this window height the fit layout tightens its rows and gaps so the columns still fit without scrolling. */
export const COMPACT_BELOW_HEIGHT = 760;

export function fitCompact(width: number, height: number): boolean {
  return fitMode(width, height) === 'fit' && height < COMPACT_BELOW_HEIGHT;
}
