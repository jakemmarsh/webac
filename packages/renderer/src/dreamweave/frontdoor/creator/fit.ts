/**
 * The creator's fit-to-viewport rule, as a pure function so the thresholds are testable without a layout engine.
 * The select screen fits from 1100 x 640 CSS px up and stacks below either side. The creator (creatorFitMode) fits
 * at any height from 1100 px wide: its columns fill the window, but never shrink below FIT_FLOOR / FIT_FLOOR_COMPACT,
 * and a shorter window scrolls the whole page, so a Look tab is never cut off and switching tabs never resizes it.
 */
export const FIT_MIN_WIDTH = 1100;
export const FIT_MIN_HEIGHT = 640;

export type FitMode = 'fit' | 'stack';

export function fitMode(width: number, height: number): FitMode {
  return width >= FIT_MIN_WIDTH && height >= FIT_MIN_HEIGHT ? 'fit' : 'stack';
}

/** The creator's own rule: width alone decides; height is handled by the floor below, not by stacking. */
export function creatorFitMode(width: number): FitMode {
  return width >= FIT_MIN_WIDTH ? 'fit' : 'stack';
}

/**
 * The creator grid's minimum height in CSS px: the Look column's full height on its tallest tab (Clothes), measured in
 * a browser on 2026-11-30 at 1577 px wide (835 normal, 725 compact) plus a little room. It keeps the grid's height
 * steady across heritages in wide windows. Tab switches never change the height regardless: the Look column lays every
 * tab out in one cell (creatorView renderLookSizers). Where the Look content is taller than the floor (narrow fit
 * widths, about 1100-1130 px, where swatches and heritage chips wrap), the Look column sizes the row and the grid grows.
 */
export const FIT_FLOOR = 840;
export const FIT_FLOOR_COMPACT = 730;

/** The select screen's compact threshold (the creator uses CREATOR_COMPACT_BELOW_HEIGHT). */
export const COMPACT_BELOW_HEIGHT = 760;

export function fitCompact(width: number, height: number): boolean {
  return fitMode(width, height) === 'fit' && height < COMPACT_BELOW_HEIGHT;
}

/**
 * The creator's compact rule: compact whenever the full-size grid (FIT_FLOOR) plus the page chrome around it (header 59,
 * main padding 16 + 20) would not fit the window, so windows from 825 px up never scroll. Below that the compact grid
 * (FIT_FLOOR_COMPACT) still keeps every Look section whole and the page scrolls.
 */
export const CREATOR_COMPACT_BELOW_HEIGHT = FIT_FLOOR + 95;

export function creatorFitCompact(width: number, height: number): boolean {
  return creatorFitMode(width) === 'fit' && height < CREATOR_COMPACT_BELOW_HEIGHT;
}
