/** DreamWeave game-file acquisition (plan r2 step 5). Boot code imports the state reader and pins from here. */
export * from './pins.js';
export { bootReadiness, emptyState, matchesPin, parseDatState, readDatState, serializeDatState } from './state.js';
export type { BootReadiness, DatFileStateV1, DatSourceKind, DatStateV1, MegaResumeV1, ParseResult, PinTable, ReadableDir } from './state.js';
export { GameFilesClient, pickGameFiles, requestPersistentStorage, WORKER_STOPPED_MESSAGE } from './GameFilesClient.js';
export type { StartRequest } from './GameFilesClient.js';
export type * from './types.js';
