/** DreamWeave front door: the character preview kit and its on-demand fetcher (API: ./README.md). */
export { createCharacterPreview, createLookPreview, ZOOM_NOTCH, DRAG_RADIANS_PER_PX, MAX_BUFFER_SIDE, ANIMATION_RETRY_MS, ANIMATION_RETRIES } from './kit.js';
export type { CharacterPreview, LookPreview, LookPreviewOptions, PreviewOptions, PreviewRenderer, PreviewAnimator, FrameScheduler } from './kit.js';
export { PreviewController, SPINNER_DELAY_MS } from './controller.js';
export type { PreviewStatus, StatusListener, AppearanceDelta, ShownFigure, ControllerEnv, LookOptions } from './controller.js';
export { ChargenSetFetcher, ChargenHttpError, ResidentStore, DEFAULT_CHARGEN_BASE_URL, verifyHashAsync, maxStoredFor } from './fetcher.js';
export type { ChargenFetcherOptions, FetchFn, FetchStats, EnsureResult, ResidentMiss } from './fetcher.js';
export { PreviewFigures, defaultAppearanceFor, filterLook, lookRoots, lookAppearanceData, layeredSource, SUBPALETTE_WIRE_SCALE, LOCAL_LOOK_WAIT_MS } from './figure.js';
export type { CharacterLook, LookOwner, BuiltFigure, PreparedLook, PreviewFiguresOptions } from './figure.js';
export { createLocalPortal, LOCAL_PORTAL_TIMEOUT_MS, LOCAL_PORTAL_CAP_BYTES } from './localPortal.js';
export type { LocalPortalLike, LocalPortalOptions, LocalPortalDir, LocalPortalFile, LocalPortalLocks } from './localPortal.js';
export { IntentRest, intentPrefetchAllowed, INTENT_REST_MS } from './intent.js';
export { resolveSwatches, figureSwatchData, skinShadeOf } from './swatches.js';
export type { SwatchRef, SwatchData, SwatchGarment } from './swatches.js';
