/** DreamWeave front door: the character preview kit and its on-demand fetcher (API: ./README.md). */
export { createCharacterPreview, createLookPreview, ZOOM_NOTCH, DRAG_RADIANS_PER_PX, MAX_BUFFER_SIDE, ANIMATION_RETRY_MS, ANIMATION_RETRIES } from './kit.js';
export type { CharacterPreview, LookPreview, PreviewOptions, PreviewRenderer, PreviewAnimator, FrameScheduler } from './kit.js';
export { PreviewController, SPINNER_DELAY_MS } from './controller.js';
export type { PreviewStatus, StatusListener, AppearanceDelta, ShownFigure, ControllerEnv } from './controller.js';
export { ChargenSetFetcher, ChargenHttpError, ResidentStore, DEFAULT_CHARGEN_BASE_URL, verifyHashAsync, maxStoredFor } from './fetcher.js';
export type { ChargenFetcherOptions, FetchFn, FetchStats, EnsureResult, ResidentMiss } from './fetcher.js';
export { PreviewFigures, defaultAppearanceFor, filterLook, lookRoots, lookAppearanceData, SUBPALETTE_WIRE_SCALE } from './figure.js';
export type { CharacterLook, LookOwner, BuiltFigure, PreparedLook } from './figure.js';
export { IntentRest, intentPrefetchAllowed, INTENT_REST_MS } from './intent.js';
export { resolveSwatches, figureSwatchData, skinShadeOf } from './swatches.js';
export type { SwatchRef, SwatchData, SwatchGarment } from './swatches.js';
