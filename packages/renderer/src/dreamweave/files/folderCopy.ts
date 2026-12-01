/** DreamWeave folder route copy (files/folderRoute.ts): kept apart so the screens' copy modules need no game-file code. */
/** Player-facing words of the folder route. Owner-owned, verbatim; FIRST_RUN_COPY and the front door's copy both carry these. */
export const FOLDER_COPY = {
  ownText: 'Choose your Asheron\'s Call folder. DreamWeave reads the game files where they are, so other browsers on this PC can use the same folder.',
  ownTextNoMemory: 'Choose your Asheron\'s Call folder. This browser can\'t remember folders, so you will choose it again each visit. To keep a copy in this browser instead, choose Copy files.',
  chooseFolderButton: 'Choose folder',
  copyFilesButton: 'Copy files',
  reconnectTitle: 'Reconnect your game folder',
  reconnectText: 'DreamWeave reads the game files from "{name}". Your browser needs your permission to read that folder again.',
  allowButton: 'Allow access',
  otherFolderButton: 'Choose a different folder',
  folderProblemText: 'The game files in "{name}" could not be used: {reason}. Choose the folder again, or get the game files another way.',
  reasonAccess: 'your browser did not allow access',
  reasonMissing: '{file} is missing',
  reasonLocked: '{file} is in use by another program',
  reasonUnreadable: '{file} could not be read',
  reasonInvalid: '{file} is not a valid game file',
} as const;
