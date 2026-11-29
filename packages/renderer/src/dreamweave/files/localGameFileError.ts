/**
 * The player's game files cannot be read at boot. Kept in its own tiny module so upstream's PatchScreen can
 * word it without importing the state and pin modules.
 */
export class LocalGameFileError extends Error {
  /** 'damaged': missing, incomplete or wrong-sized files. 'busy': another tab holds them and the wait ran out. */
  constructor(message: string, readonly kind: 'damaged' | 'busy' = 'damaged') {
    super(message);
    this.name = 'LocalGameFileError';
  }
}

/** Orchestrator copy: another tab holds the files and the wait ran out. */
export const LOCAL_FILES_BUSY_TEXT = 'Your game files are being updated in another tab. Close the other DreamWeave tab or wait, then reload.';
