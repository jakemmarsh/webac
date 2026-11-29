/** Messages between GameFilesClient (page) and gameFiles.worker.ts. */
import type { DatStateV1 } from './state.js';
import type { AcquisitionProgress, AcquisitionResult, CommandResult, LocalImportResult, MegaStartOptions, ThrottleOptions } from './types.js';

export type ToWorker =
  | { type: 'start-mega'; id: number; options: MegaStartOptions; storagePersisted: boolean | null }
  | { type: 'import-local'; id: number; files: File[]; storagePersisted: boolean | null }
  | { type: 'pause' }
  | { type: 'resume' }
  | { type: 'cancel'; id: number; discard: boolean }
  | { type: 'sweep'; id: number }
  | { type: 'throttle'; throttle: ThrottleOptions }
  | { type: 'read-state'; id: number };

export type FromWorker =
  | { type: 'progress'; progress: AcquisitionProgress }
  | { type: 'result'; id: number; result: AcquisitionResult | LocalImportResult }
  | { type: 'command'; id: number; result: CommandResult }
  | { type: 'state'; id: number; state: DatStateV1 | null };
