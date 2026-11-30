/**
 * DreamWeave onboarding (plan r2 step 8): create a character with no game files and no renderer.
 *
 * One session over the relay WebSocket, through webAC's own ClientConnection (createConnection, the one
 * construction site): login with the stored credentials -> CharacterList -> CharacterCreate -> its response ->
 * a clean Disconnect. Every attempt is its own session; a name the server refuses ends the session and the
 * creator asks for another name, which opens a new one.
 *
 * What ACE does on this path (origin/master, read for this step):
 *  - an unknown account name with a non-empty password is CREATED at login with that password, when Config.js
 *    Server.Accounts.AllowAutoAccountCreation and the account_creation_enabled setting are both on
 *    (AuthenticationHandler.DoLoginCore); otherwise the login is refused with AccountDoesntExist;
 *  - CharacterCreate is handled in AuthConnected (CharacterHandler.CharacterCreate), so no world entry is needed;
 *    its account string must equal the session's account name exactly, or ACE drops it without an answer, so the
 *    name the CharacterList carries is the one sent;
 *  - after the CharacterList ACE asks for the client's dat iterations (DDD_Interrogation). With DAT patching off,
 *    any mismatch TERMINATES the session (DDDHandler, DATsPatchingDisabled / DATsNewerThanServer). ClientConnection
 *    answers it from `datIterations`, so this session reports the pinned end-of-retail files' iterations
 *    (pins.ts DAT_ITERATIONS: the files the player is downloading) and waits for DDD_EndDDD before it creates,
 *    so a mismatch fails the attempt cleanly instead of racing the create.
 */
import {
  BinaryReader, createConnection, parseCharacterList, GameMessageGroup, GameMessageOpcode, EOR_LOGIN_PROFILE,
  type ConnectionEvent, type ConnectionListener, type CharacterCreateResponseData,
} from '@ac/network';
import { CharacterError, characterErrorMessage } from '@ac/shared';
import { DAT_ITERATIONS } from '../files/pins.js';
import { PASSWORD_MISMATCH_BOOT_REASON } from '../../session/AccountBoot.js';
import {
  buildSummariesRequest, parseSummariesResponse, OPCODE_SUMMARIES_RESPONSE, type CharacterSummaries,
} from '../select/summaries.js';

/** What the headless session needs from a connection (ClientConnection satisfies it; tests pass a fake). */
export interface HeadlessConnection {
  datIterations: { portal: number; cell: number; language: number };
  on(listener: ConnectionListener): void;
  off(listener: ConnectionListener): void;
  connect(account: string, password: string): void;
  disconnect(): void;
  sendMessage(bytes: Uint8Array, queue?: GameMessageGroup): void;
}

export type FailureReason =
  | 'server_full' | 'no_new_accounts' | 'account_in_use' | 'banned' | 'refused' | 'credentials_refused' | 'no_slot' | 'too_many_sessions'
  | 'timeout' | 'connection_lost' | 'files_mismatch' | 'heritage_unavailable' | 'rejected' | 'database' | 'server_error';

export type CreateOutcome =
  | { kind: 'created'; name: string; guid: number; recovered: boolean }
  | { kind: 'name_in_use' }
  | { kind: 'name_banned' }
  | { kind: 'unreachable' }
  | { kind: 'failed'; reason: FailureReason; detail?: string };

export interface HeadlessTimeouts {
  /** From connect() to the CharacterList (covers ClientConnection's own login resends and a "two accounts" retry). */
  loginMs: number;
  /** From the CharacterList to DDD_EndDDD; past it the create is sent anyway (the server did not end the session). */
  dddMs: number;
  /** From the CharacterCreate to its response. */
  createMs: number;
  /**
   * After a "two accounts logged on" refusal with ClientConnection's own retry scheduled: how long the login
   * may keep retrying (its budget is 40 x 3 s, about 2 min) before the attempt ends as account_in_use.
   */
  loginRetryMs: number;
}
export const DEFAULT_TIMEOUTS: Readonly<HeadlessTimeouts> = Object.freeze({ loginMs: 30_000, dddMs: 8_000, createMs: 20_000, loginRetryMs: 130_000 });

export interface HeadlessCreateOptions {
  url: string;
  username: string;
  password: string;
  /** The character's name, as sent (used to recognise one an earlier, lost attempt already made). */
  characterName: string;
  /** The CharacterCreate bytes for the account name the CharacterList carries. */
  buildMessage(accountName: string): Uint8Array;
  makeConnection?: (url: string) => HeadlessConnection;
  timeouts?: Partial<HeadlessTimeouts>;
  /** Phase changes, for a progress line. */
  onPhase?(phase: 'connecting' | 'creating'): void;
}

/** CharacterGenerationVerificationResponse (ACE Network/Enum). */
/**
 * Whether an AccountBoot body (ACE GameMessageBootAccount: an optional String16L reason, absent when the reason is
 * null) carries ACE's wrong-password reason: AuthenticationHandler.cs on ACE origin/master,
 * `new GameMessageBootAccount(" because the password entered for this account was not correct")`, the same text
 * as webAC's PASSWORD_MISMATCH_BOOT_REASON. Compared exactly, ignoring surrounding whitespace.
 */
export function isPasswordMismatchBoot(payload: Uint8Array | undefined): boolean {
  if (!payload || payload.length < 2) return false;
  try {
    return new BinaryReader(payload).readString16().trim() === PASSWORD_MISMATCH_BOOT_REASON.trim();
  } catch {
    return false;
  }
}

export const CREATE_RESPONSE = { Ok: 1, Pending: 2, NameInUse: 3, NameBanned: 4, Corrupt: 5, DatabaseDown: 6, AdminPrivilegeDenied: 7 } as const;

function defaultConnection(url: string): HeadlessConnection {
  return createConnection(url, { loginProfile: EOR_LOGIN_PROFILE }) as unknown as HeadlessConnection;
}

/** What a login-phase 'error' event means: the session is over (`end`), or ClientConnection retries the login itself. */
export type LoginErrorVerdict =
  | { end: { kind: 'unreachable' } | { kind: 'failed'; reason: FailureReason; detail?: string } }
  | { retry: true };

/**
 * The one mapping from a ConnectionEvent of type 'error' to a verdict, shared by the create and the list-only
 * sessions: bridge refusals, ACE's CharacterError codes, and open failures. null = an error event this does not name.
 * "Cannot have two accounts logged on" is `retry` while ClientConnection has its own retry scheduled (ACE frees the
 * account ~2 s later) and account_in_use once it has not.
 */
export function loginErrorVerdict(e: ConnectionEvent): LoginErrorVerdict | null {
  const failed = (reason: FailureReason, detail?: string): LoginErrorVerdict => ({ end: { kind: 'failed', reason, ...(detail ? { detail } : {}) } });
  if (e.bridgeRefusal) {
    const r = e.bridgeRefusal;
    return failed(r === 'world_full' ? 'server_full' : r === 'new_account_cap' || r === 'new_account_unavailable' ? 'no_new_accounts' : 'too_many_sessions');
  }
  if (e.characterError !== undefined) {
    const code = e.characterError ?? 0;
    if (code === CharacterError.Logon && e.loginRetryScheduled) return { retry: true };
    if (code === CharacterError.Logon) return failed('account_in_use');
    if (code === CharacterError.LogonServerFull) return failed('server_full');
    if (code === CharacterError.AccountDoesntExist) return failed('no_new_accounts');
    return failed('refused', characterErrorMessage(code));
  }
  if (e.openFailed || e.openTimedOut || e.netErrorId === 'ID_NetError_CantSocket') return { end: { kind: 'unreachable' } };
  if (e.netErrorId === 'ID_ConnectionError_ClientTimedOutServer') return { end: { kind: 'unreachable' } };
  if (e.serverNetError) return failed('refused');
  return null;
}

/** The login-phase reason a 'message' event ends the session with (ban, or an AccountBoot at login), or null. */
export function loginMessageFailure(m: { opcode?: number; payload?: Uint8Array } | undefined): FailureReason | null {
  const op = m?.opcode;
  if (op === GameMessageOpcode.AccountBanned) return 'banned';
  if (op === GameMessageOpcode.AccountBoot) return isPasswordMismatchBoot(m?.payload) ? 'credentials_refused' : 'refused';
  return null;
}

/** Run one create attempt. Never rejects; always ends the session it opened. */
export function createCharacterHeadless(opts: HeadlessCreateOptions): Promise<CreateOutcome> {
  const t: HeadlessTimeouts = { ...DEFAULT_TIMEOUTS, ...opts.timeouts };
  let conn: HeadlessConnection;
  try {
    conn = (opts.makeConnection ?? defaultConnection)(opts.url);
  } catch {
    return Promise.resolve({ kind: 'unreachable' });
  }
  conn.datIterations = { portal: DAT_ITERATIONS.portal, cell: DAT_ITERATIONS.cell, language: DAT_ITERATIONS.local };

  return new Promise<CreateOutcome>((resolve) => {
    let phase: 'login' | 'ddd' | 'creating' | 'done' = 'login';
    let opened = false;
    let accountName = '';
    let timer: ReturnType<typeof setTimeout> | null = null;
    const arm = (ms: number, onFire: () => void): void => { if (timer) clearTimeout(timer); timer = setTimeout(onFire, ms); };

    const finish = (o: CreateOutcome): void => {
      if (phase === 'done') return;
      phase = 'done';
      if (timer) clearTimeout(timer);
      conn.off(listener);
      // The session ends here whatever happened: CharacterLogOff + Disconnect (ClientConnection.disconnect), then the socket closes.
      try { conn.disconnect(); } catch { /* already gone */ }
      resolve(o);
    };
    const fail = (reason: FailureReason, detail?: string): void => finish({ kind: 'failed', reason, ...(detail ? { detail } : {}) });

    const sendCreate = (): void => {
      if (phase !== 'ddd') return;
      phase = 'creating';
      opts.onPhase?.('creating');
      let bytes: Uint8Array;
      try { bytes = opts.buildMessage(accountName); } catch (e) { fail('rejected', e instanceof Error ? e.message : undefined); return; }
      conn.sendMessage(bytes, GameMessageGroup.UIQueue);
      arm(t.createMs, () => fail('timeout'));
    };

    const onCharacterList = (payload: Uint8Array): void => {
      if (phase !== 'login') return;
      let list;
      try { list = parseCharacterList(payload); } catch { fail('server_error', 'unreadable character list'); return; }
      accountName = list.accountName && list.accountName.length > 0 ? list.accountName : opts.username.toLowerCase();
      // An earlier attempt whose answer was lost (closed tab, dropped link) may already have made this character.
      const mine = list.characters.find((c) => c.name.toLowerCase() === opts.characterName.toLowerCase() && c.deleteTime === 0);
      if (mine) { finish({ kind: 'created', name: mine.name, guid: mine.id, recovered: true }); return; }
      if (list.slotCount > 0 && list.characters.length >= list.slotCount) { fail('no_slot'); return; }
      phase = 'ddd';
      arm(t.dddMs, sendCreate);
    };

    const onCreateResponse = (r: CharacterCreateResponseData): void => {
      if (phase !== 'creating') return;
      switch (r.responseCode) {
        case CREATE_RESPONSE.Ok: finish({ kind: 'created', name: r.characterName || opts.characterName, guid: r.characterGuid ?? 0, recovered: false }); return;
        case CREATE_RESPONSE.NameInUse: finish({ kind: 'name_in_use' }); return;
        case CREATE_RESPONSE.NameBanned: finish({ kind: 'name_banned' }); return;
        case CREATE_RESPONSE.Pending: fail('heritage_unavailable'); return;
        case CREATE_RESPONSE.DatabaseDown: fail('database'); return;
        default: fail('rejected');
      }
    };

    const listener: ConnectionListener = (e) => {
      if (phase === 'done') return;
      switch (e.type) {
        case 'connected': opened = true; break;
        case 'error': {
          const v = loginErrorVerdict(e);
          if (!v) break;
          if ('retry' in v) arm(t.loginRetryMs, () => fail('account_in_use'));
          else finish(v.end);
          break;
        }
        case 'disconnected':
          // A dat mismatch is an AccountBoot (handled below, before the close), so a bare close is just a lost link.
          if (!opened || e.everOpened === false) finish({ kind: 'unreachable' });
          else fail('connection_lost');
          break;
        case 'serverTimeout': fail('timeout'); break;
        case 'characterList': onCharacterList(e.data as Uint8Array); break;
        case 'characterCreateResponse': onCreateResponse(e.data as CharacterCreateResponseData); break;
        case 'message': {
          const m = e.data as { opcode?: number; payload?: Uint8Array } | undefined;
          const op = m?.opcode;
          // At login: a ban, or an AccountBoot (credentials_refused only for ACE's wrong-password reason; any other
          // login boot, such as a wrong client version, stays `refused`): the shared loginMessageFailure.
          if (phase === 'login' && loginMessageFailure(m)) fail(loginMessageFailure(m)!);
          else if (op === GameMessageOpcode.AccountBanned) fail('banned');
          // While waiting on DDD: the dat iterations differ (DDDHandler).
          else if (op === GameMessageOpcode.AccountBoot) fail(phase === 'ddd' ? 'files_mismatch' : 'refused');
          else if (op === GameMessageOpcode.DDD_EndDDD && phase === 'ddd') sendCreate();
          break;
        }
        default: break;
      }
    };

    conn.on(listener);
    opts.onPhase?.('connecting');
    arm(t.loginMs, () => fail('timeout'));
    try {
      conn.connect(opts.username, opts.password);
    } catch {
      finish({ kind: 'unreachable' });
    }
  });
}

// -- list-only session (front door, step 1) ------------------------------

/** One character slot as the CharacterList carries it; `deleted` = marked for deletion (still counted, still on the list). */
export interface CharacterSlot { guid: number; name: string; deleted: boolean }

export type ListOutcome =
  | { kind: 'listed'; accountName: string; characters: CharacterSlot[]; slotCount: number; summaries?: CharacterSummaries | null }
  | { kind: 'unreachable' }
  | { kind: 'failed'; reason: FailureReason; detail?: string };

export interface HeadlessListOptions {
  url: string;
  username: string;
  password: string;
  makeConnection?: (url: string) => HeadlessConnection;
  timeouts?: Partial<Pick<HeadlessTimeouts, 'loginMs' | 'loginRetryMs'>> & { summariesMs?: number };
  /**
   * Also ask for the character summaries (character-summaries-v1) once the CharacterList is in, and wait up to
   * `summariesMs` (default SUMMARIES_WAIT_MS) for the answer. The outcome then carries `summaries`: the parsed answer, or
   * null when there was no reply (older server, rate limit), the server has the feature off, or the reply was malformed.
   * Without this flag the outcome has no `summaries` key. Nothing in the summaries step can fail the sign-in.
   */
  withSummaries?: boolean;
  onPhase?(phase: 'connecting'): void;
}

/** How long the list-only session waits for the summaries response after the CharacterList. */
export const SUMMARIES_WAIT_MS = 3000;

/**
 * Login -> CharacterList -> clean disconnect. Nothing is created and the session never waits for DDD: ACE asks for
 * the dat iterations only after the CharacterList, and this session is gone by then (the iterations are still set,
 * so an interrogation that races the disconnect is answered with the pinned files' numbers). With `withSummaries` the
 * session stays up to SUMMARIES_WAIT_MS longer for the summaries answer, so a DDD interrogation can land in that window;
 * ClientConnection answers it from the same pinned iterations. Characters marked for
 * deletion stay on the list, flagged `deleted`. Never rejects; always ends the session it opened. An unknown account with a non-empty
 * password is created by ACE at this login (see the header comment), which is why a first login can list nothing.
 */
export function listCharactersHeadless(opts: HeadlessListOptions): Promise<ListOutcome> {
  const t = { loginMs: DEFAULT_TIMEOUTS.loginMs, loginRetryMs: DEFAULT_TIMEOUTS.loginRetryMs, summariesMs: SUMMARIES_WAIT_MS, ...opts.timeouts };
  let conn: HeadlessConnection;
  try {
    conn = (opts.makeConnection ?? defaultConnection)(opts.url);
  } catch {
    return Promise.resolve({ kind: 'unreachable' });
  }
  conn.datIterations = { portal: DAT_ITERATIONS.portal, cell: DAT_ITERATIONS.cell, language: DAT_ITERATIONS.local };

  return new Promise<ListOutcome>((resolve) => {
    let done = false;
    let opened = false;
    /** The listed outcome while the session waits for the summaries answer; null before the CharacterList. */
    let waiting: Extract<ListOutcome, { kind: 'listed' }> | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const arm = (ms: number, onFire: () => void): void => { if (timer) clearTimeout(timer); timer = setTimeout(onFire, ms); };
    const finish = (o: ListOutcome): void => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      conn.off(listener);
      try { conn.disconnect(); } catch { /* already gone */ }
      resolve(o);
    };
    const fail = (reason: FailureReason, detail?: string): void => finish({ kind: 'failed', reason, ...(detail ? { detail } : {}) });

    /** End the wait with the answer or the names-only fallback: the slots are already in hand, so nothing here fails. */
    const finishListed = (summaries: CharacterSummaries | null): void => {
      if (!waiting) return;
      finish({ ...waiting, summaries });
    };

    const listener: ConnectionListener = (e) => {
      if (done) return;
      if (waiting) {
        // The sign-in already succeeded: whatever ends the session now just means "no summaries".
        switch (e.type) {
          case 'message': {
            const m = e.data as { opcode?: number; payload?: Uint8Array } | undefined;
            if (m?.opcode === OPCODE_SUMMARIES_RESPONSE) {
              const r = parseSummariesResponse(m.payload);
              finishListed(r.ok && r.summaries.enabled ? r.summaries : null);
            } else if (loginMessageFailure(m)) finishListed(null);
            break;
          }
          case 'disconnected': case 'serverTimeout': case 'error': finishListed(null); break;
          default: break;
        }
        return;
      }
      switch (e.type) {
        case 'connected': opened = true; break;
        case 'error': {
          const v = loginErrorVerdict(e);
          if (!v) break;
          if ('retry' in v) arm(t.loginRetryMs, () => fail('account_in_use'));
          else finish(v.end);
          break;
        }
        case 'disconnected':
          if (!opened || e.everOpened === false) finish({ kind: 'unreachable' });
          else fail('connection_lost');
          break;
        case 'serverTimeout': fail('timeout'); break;
        case 'characterList': {
          let list;
          try { list = parseCharacterList(e.data as Uint8Array); } catch { fail('server_error', 'unreadable character list'); break; }
          const listed: Extract<ListOutcome, { kind: 'listed' }> = {
            kind: 'listed',
            accountName: list.accountName && list.accountName.length > 0 ? list.accountName : opts.username.toLowerCase(),
            characters: list.characters.map((c) => ({ guid: c.id, name: c.name, deleted: c.deleteTime !== 0 })),
            slotCount: list.slotCount,
          };
          if (!opts.withSummaries) { finish(listed); break; }
          waiting = listed;
          arm(t.summariesMs, () => finishListed(null));
          try { conn.sendMessage(buildSummariesRequest(), GameMessageGroup.UIQueue); } catch { finishListed(null); }
          break;
        }
        case 'message': {
          const reason = loginMessageFailure(e.data as { opcode?: number; payload?: Uint8Array } | undefined);
          if (reason) fail(reason);
          break;
        }
        default: break;
      }
    };

    conn.on(listener);
    opts.onPhase?.('connecting');
    arm(t.loginMs, () => fail('timeout'));
    try {
      conn.connect(opts.username, opts.password);
    } catch {
      finish({ kind: 'unreachable' });
    }
  });
}
