/**
 * DreamWeave front door: the state every view renders from, and the tiny store that holds it.
 *
 * The shape is the contract later steps (creator, character select, hand-off) plug into: `view`, the signed-in
 * `session` (account name, the character slots the CharacterList returned, and the credential, in memory for this
 * tab), and `files` (the game-file state). Nothing here touches the DOM, the network or storage.
 */
import type { CharacterSlot } from '../onboarding/headlessSession.js';
import type { CharacterSummaries } from '../select/summaries.js';

export type { CharacterSlot };
export type ViewId = 'start' | 'character' | 'creator';

/** The three rows of the files card, in the order the design shows them. */
export type FileRole = 'local' | 'cell' | 'portal';
export type FileRowState = 'done' | 'downloading' | 'waiting' | 'problem';
export interface FileRow { role: FileRole; state: FileRowState }

/**
 * A bound game folder that is not in use, shown above the choices (files/folderRoute.ts decides which): `reconnect` asks
 * for the browser's permission again, `problem` says why the folder's files could not be used (`text` is the full line).
 */
export type FolderNotice = { phase: 'reconnect'; folderName: string; busy?: boolean } | { phase: 'problem'; folderName: string; text: string };

/**
 * A download into a folder that stopped for a folder reason (files/folderRoute.ts folderDownloadNotice); its line is the
 * choose state's `error`. `useFiles`: the folder already has game files, so "Use these files" and "Choose a different
 * folder" are offered.
 */
export type DownloadFolderNotice = { folderName: string; useFiles: boolean };

/**
 * "Move to a folder" on the ready card (files/moveRoute.ts decides when it is offered): `offer` (the button, with the last
 * failure's line), `moving` (the progress line and "Cancel move"), `moved` (done; "Remove browser copy" is offered),
 * `removed` (the browser copy is gone: only copyRemoved shows). Absent: not offered.
 */
export type MoveView =
  | { phase: 'offer'; error?: string }
  | { phase: 'moving'; line: string; cancelling?: boolean }
  | { phase: 'moved'; text: string; folderName: string; error?: string }
  /** "Remove browser copy" is hashing the folder's files first (removeChecking line, "Cancel move" stops it). */
  | { phase: 'verifying'; line: string; text: string; folderName: string; cancelling?: boolean }
  | { phase: 'removed'; text: string };

/**
 * Whether Play may hand off now: the files are ready AND no move or removal check is running (the worker holds the
 * files' lock then, so a boot would wait on it and fail). A Play pressed meanwhile waits (PlayState 'waiting').
 */
export function filesPlayable(f: FilesState): boolean {
  return f.kind === 'ready' && f.move?.phase !== 'moving' && f.move?.phase !== 'verifying';
}

export type FilesState =
  /** Nothing fetched yet. `consent` is the ticked box; the download button needs it. `error` is the last failure to show. */
  | { kind: 'choose'; consent: boolean; error: string | null; scanning?: boolean; folder?: FolderNotice; download?: DownloadFolderNotice }
  | { kind: 'downloading'; source: 'mega' | 'local' | 'move'; pct: number; bytesDone: number; bytesTotal: number; etaSeconds: number | null; rows: FileRow[] }
  | { kind: 'ready'; persistWarning: boolean; move?: MoveView };

/** What the account card shows under the Continue button. */
export type AccountResult =
  | { kind: 'none' }
  | { kind: 'created' }
  | { kind: 'wrongPassword' }
  | { kind: 'error'; message: string };

export interface AccountForm {
  name: string;
  password: string;
  remember: boolean;
  busy: boolean;
  result: AccountResult;
}

/** Set once Continue succeeded. The password stays in memory for this tab (also when Remember me is off). */
export interface Session {
  /** The name as typed, lower-cased: what the login used. */
  username: string;
  password: string;
  /** The name the server's CharacterList carries (what a later CharacterCreate must send). */
  accountName: string;
  characters: CharacterSlot[];
  slotCount: number;
  /**
   * The character summaries (character-summaries-v1) the sign-in asked for, joined to `characters` by guid. Null or
   * absent = none (older server, feature off, timeout): the select screen then shows names only.
   */
  summaries?: CharacterSummaries | null;
  /**
   * True when this login PROBABLY made the account: the CharacterList was empty (pending-deletion characters count)
   * and this browser holds no stored record of that name. ACE answers a created account and an existing empty one
   * identically, so this is a guess, used only to pick the welcome line.
   */
  likelyCreated: boolean;
  /** A note for the next view (for example, Remember me could not save), or null. */
  notice: string | null;
  /** How `notice` reads: 'error' for a failed enter that came back to the door (handoff.ts). Absent = 'info'. */
  noticeKind?: 'info' | 'error';
}

/**
 * Play pressed on the select screen. `waiting`: the game files are not ready yet, the hand-off fires when they are.
 * `handed`: the hand-off ran (the `onPlay` callback was called once for this guid).
 */
export interface PlayState { guid: number; phase: 'waiting' | 'handed' }

export interface FrontDoorState {
  view: ViewId;
  account: AccountForm;
  session: Session | null;
  files: FilesState;
  play: PlayState | null;
  /** The signed-in "Game files" screen is open over the current view (frontDoor.ts). Absent = closed. */
  filesPanel?: boolean;
}

export function initialState(): FrontDoorState {
  return {
    view: 'start',
    account: { name: '', password: '', remember: true, busy: false, result: { kind: 'none' } },
    session: null,
    files: { kind: 'choose', consent: false, error: null },
    play: null,
  };
}

export interface Store {
  get(): Readonly<FrontDoorState>;
  /** Replace the state with `next(current)`; subscribers run after, in subscription order. */
  update(next: (s: FrontDoorState) => FrontDoorState): void;
  subscribe(fn: (s: Readonly<FrontDoorState>) => void): () => void;
}

export function createStore(initial: FrontDoorState = initialState()): Store {
  let state = initial;
  const subs = new Set<(s: Readonly<FrontDoorState>) => void>();
  return {
    get: () => state,
    update(next) {
      state = next(state);
      for (const fn of [...subs]) { try { fn(state); } catch { /* a view bug must not stop the others */ } }
    },
    subscribe(fn) { subs.add(fn); return () => { subs.delete(fn); }; },
  };
}
