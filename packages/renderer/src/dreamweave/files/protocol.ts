/** Messages between GameFilesClient (page) and gameFiles.worker.ts. */
import type { DatStateV1 } from './state.js';
import type { AcquisitionProgress, AcquisitionResult, CommandResult, LocalImportResult, MegaStartOptions, MoveResult, RemoveCopyResult, ThrottleOptions } from './types.js';
import type { FolderTargetHandle } from './outputTarget.js';

export type ToWorker =
  | { type: 'start-mega'; id: number; options: MegaStartOptions; storagePersisted: boolean | null }
  | { type: 'import-local'; id: number; files: File[]; storagePersisted: boolean | null }
  | { type: 'pause' }
  | { type: 'resume' }
  | { type: 'cancel'; id: number; discard: boolean }
  | { type: 'sweep'; id: number }
  | { type: 'throttle'; throttle: ThrottleOptions }
  | { type: 'read-state'; id: number }
  /** Copy this browser's finished game files into a folder (folderMove.ts). The handle needs 'readwrite' already. */
  | { type: 'move-to-folder'; id: number; handle: FolderTargetHandle }
  /** Delete this browser's game files, only when a vouched folder stands in for them (folderMove.ts). */
  | { type: 'remove-browser-copy'; id: number };

export type FromWorker =
  | { type: 'progress'; progress: AcquisitionProgress }
  | { type: 'result'; id: number; result: AcquisitionResult | LocalImportResult | MoveResult }
  | { type: 'command'; id: number; result: CommandResult | RemoveCopyResult }
  | { type: 'state'; id: number; state: DatStateV1 | null };
