/**
 * BUG.levistras-per-ip-session-cap (2026-12-20) — Levistras (ACE, end of
 * retail) lets three sessions in per source address, which every webAC player
 * shares. Prod: three webAC sessions were in its world, and a fourth player's
 * login was refused nine times in five minutes with CharacterError 0x15
 * (LogonServerFull) under "pick another world", while the world list showed
 * 76 online.
 *
 * ACE's form of the session-cap refusal is the CharacterError
 * (NetworkManager.cs:119-143, MaximumAllowedSessionsPerIPAddress); the AC1999
 * server's is the NetError ServerFull. Both now read as the per-address rule
 * on a world that has one, through the same loginFailureText, and only for a
 * refusal of the login itself: after the character list ACE sends the same
 * code for a closed world or a shutdown (CharacterHandler.cs).
 *
 * World data and shared code: the entry is per world, not per era, and the
 * other worlds' readings are pinned unchanged here.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import {
  ClientConnection, ConnectionEvent,
  PacketHeaderFlags, PacketHeaderData,
  PACKET_HEADER_SIZE, FRAGMENT_HEADER_SIZE,
  writePacketHeader, fragmentMessage, writeFragment,
  GameMessageGroup,
} from '@ac/network';
import { CharacterError } from '@ac/shared';
import {
  compatFor, LEVISTRAS_COMPAT, JAWNTIDE_COMPAT, DREAMWEAVE_COMPAT, AC1999_PUBLIC_COMPAT,
} from '../services/ws-tcp-bridge/src/serverCompat';
import { buildDirectory } from '../services/ws-tcp-bridge/src/serverDirectory';
import type { ServerEntry } from '../services/ws-tcp-bridge/src/serverList';
import { parseEgressServers } from '../services/ws-tcp-bridge/src/bridgeUtil';
import { characterErrorNotice, characterErrorCodesHandled, netErrorNotice, LOGON_SERVER_FULL_HINT } from '../packages/renderer/src/ui/ConnectionNotices';
import { characterErrorRoute, accountRefusalRoute } from '../packages/renderer/src/session/RefusalRoute';
import { firstTimeLoginRetryAllowed, RETRYABLE_LOGIN_REFUSAL_TOKENS } from '../packages/renderer/src/session/ProvenLoginRetry';
import { resumeAttemptRefusalIsFinal, resumeAttemptRefusalIsRetried, resumeAttemptCharacterError } from '../packages/renderer/src/session/UnexpectedDrop';
import { SessionLifecycle } from '../packages/renderer/src/session/SessionLifecycle';
import { RESUME_DELAYS_MS } from '../packages/renderer/src/session/RetryPolicy';
import { PreworldReporter, type PreworldEvent } from '../packages/renderer/src/telemetry/PreworldReporter';
import {
  worldFromEntry, perIpCharacterLimit, loginFailureText, perIpServerFullText, type World,
} from '../packages/renderer/src/launcher/worldDirectory';

const LEVISTRAS_ID = '689438de-0109-4a01-9d2b-d47c0b2bc0e9';
const JT_ID = '19c05a84-551c-428e-859e-9ea2fd06592e';
const DW_ID = '1f069f0d-1b2a-421b-a723-297486a82cd7';
const entry = (id: string, name: string): ServerEntry => ({ id, name, emu: 'ACE', host: `${name.toLowerCase()}.example`, port: 9000, source: 'list' });
const LEVISTRAS_ENTRY = entry(LEVISTRAS_ID, 'Levistras');
const COLDEVE_ENTRY = entry('a94b42cb-898c-4209-9246-82d21211aac1', 'Coldeve');
const AC1999_ENTRY: ServerEntry = { id: 'ac1999', name: 'AC1999', emu: 'AC1999', host: 'ac1999.example', port: 9110, source: 'overlay' };

const WARNING = 'Only three webAC players can be on this world at a time.';
const RETAIL_FULL = "Sorry, but the Asheron's Call server is full currently. Please try again later.";
const PER_ADDRESS_LINE = 'Three webAC players are already on this server; it allows three per network address, and every webAC player shares ours. Try again later.';
const FULL = CharacterError.LogonServerFull;

/** The launcher's World for a bridge row, through the JSON GET /servers sends. */
function worldOf(e: ServerEntry, egressWorlds?: Set<string>): World {
  const row = buildDirectory([e], new Map(), new Map(), { now: 0, egressWorlds })[0];
  const w = worldFromEntry(JSON.parse(JSON.stringify(row)));
  expect(w).not.toBeNull();
  return w!;
}

describe('BUG.levistras-per-ip-session-cap — the compat entry and its /servers row', () => {
  it('Levistras: enterable, three sessions per address, no account or character rule', () => {
    expect(compatFor(LEVISTRAS_ID, 'ACE')).toBe(LEVISTRAS_COMPAT);
    expect(compatFor(LEVISTRAS_ID.toUpperCase(), 'ACE')).toBe(LEVISTRAS_COMPAT);
    expect(LEVISTRAS_COMPAT).toEqual({ compat: 'ok', warning: WARNING, perIpLimits: { accounts: 0, sessions: 3 } });
    // End of retail: no era, registration or refusal on the entry.
    expect(LEVISTRAS_COMPAT.era).toBeUndefined();
    expect(LEVISTRAS_COMPAT.reason).toBeUndefined();
    // The launcher's details note has two lines: no longer than the notes already shown there.
    expect(WARNING.length).toBeLessThanOrEqual(DREAMWEAVE_COMPAT.warning!.length + 3);
  });

  it('the other worlds\' rules are as they were', () => {
    expect(JAWNTIDE_COMPAT.perIpLimits).toEqual({ accounts: 0, sessions: 2 });
    expect(DREAMWEAVE_COMPAT.perIpLimits).toEqual({ accounts: 0, sessions: 0, characters: 1 });
    expect(AC1999_PUBLIC_COMPAT.perIpLimits).toEqual({ accounts: 2, sessions: 2 });
    expect(compatFor(COLDEVE_ENTRY.id, 'ACE')).toEqual({ compat: 'ok' });
  });

  it('the row carries the rule and the warning to the launcher\'s World', () => {
    const rows = buildDirectory([LEVISTRAS_ENTRY, COLDEVE_ENTRY], new Map(), new Map(), { now: 0 });
    const byName = Object.fromEntries(rows.map((r) => [r.name, r]));
    expect(byName.Levistras).toMatchObject({ name: 'Levistras', compat: 'ok', compatReason: null, compatWarning: WARNING, perIpLimits: { accounts: 0, sessions: 3 }, era: null });
    expect(byName.Coldeve).toMatchObject({ name: 'Coldeve', compat: 'ok', compatWarning: null, perIpLimits: null });
    const w = worldOf(LEVISTRAS_ENTRY);
    expect(w.compat).toBe('ok');
    expect(w.compatWarning).toBe(WARNING);
    expect(w.perIpLimits).toEqual({ accounts: 0, sessions: 3 });
    // No character rule: a 0x0D there keeps retail's reading (session/InWorldHolder.ts).
    expect(perIpCharacterLimit(w)).toBe(0);
  });

  it('on per-session egress the row drops both, and the egress value `<id>:3` parses (it is not set in production)', () => {
    const w = worldOf(LEVISTRAS_ENTRY, new Set([LEVISTRAS_ID]));
    expect(w.compat).toBe('ok');
    expect(w.perIpLimits).toBeNull();
    expect(w.compatWarning ?? null).toBeNull();
    // Another world's egress listing doesn't touch Levistras's row.
    expect(worldOf(LEVISTRAS_ENTRY, new Set([DW_ID, JT_ID])).perIpLimits).toEqual({ accounts: 0, sessions: 3 });
    expect(parseEgressServers(`${LEVISTRAS_ID}:3`).get(LEVISTRAS_ID))
      .toEqual({ key: LEVISTRAS_ID, sessionsPerAddress: 3, newAccountsPerRealIp: null, accountsPerAddress: null });
  });
});

describe('BUG.levistras-per-ip-session-cap — the 0x15 refusal of a login', () => {
  const uncappedText = `${RETAIL_FULL}\n\n${LOGON_SERVER_FULL_HINT}`;

  it('on a sessions-capped world: retail\'s text, then the per-address line instead of "pick another world"', () => {
    const lev = worldOf(LEVISTRAS_ENTRY);
    const r = characterErrorRoute(FULL, { inWorld: false, connecting: true, loginRefused: true, world: lev });
    expect(r.route).toBe('account');
    expect(r.notice.token).toBe('ID_CHAR_ERROR_LOGON_SERVER_FULL');
    expect(r.text).toBe(`${RETAIL_FULL}\n\n${PER_ADDRESS_LINE}`);
    expect(r.text).not.toContain(LOGON_SERVER_FULL_HINT);
    expect(PER_ADDRESS_LINE).toBe(perIpServerFullText({ accounts: 0, sessions: 3 }));
    // The same composer as the NetError form (the AC1999 server's), not a second one.
    expect(loginFailureText(characterErrorNotice(FULL), lev, false)).toBe(r.text);
  });

  it('JawnTide (ACE, sessions 2) reads the same way with its own number', () => {
    const jt = worldOf(entry(JT_ID, 'JawnTide'));
    expect(characterErrorRoute(FULL, { inWorld: false, loginRefused: true, world: jt }).text)
      .toBe(`${RETAIL_FULL}\n\n${perIpServerFullText({ accounts: 0, sessions: 2 })}`);
  });

  it('a resume\'s attempt refused that way: the Disconnected screen, with the same text', () => {
    const lev = worldOf(LEVISTRAS_ENTRY);
    // A resume of a drop from the world: gameStarted still holds, the refusal is of the new login.
    const r = characterErrorRoute(FULL, { inWorld: true, connecting: true, loginRefused: true, world: lev });
    expect(r.route).toBe('account');
    expect(r.text).toBe(`${RETAIL_FULL}\n\n${PER_ADDRESS_LINE}`);
    expect(accountRefusalRoute({ inWorld: true, resuming: true, launcherLogin: true })).toBe('disconnected');
  });

  it('after the character list (ACE\'s closed world or shutdown) the capped world keeps retail\'s text and hint', () => {
    const lev = worldOf(LEVISTRAS_ENTRY);
    expect(characterErrorRoute(FULL, { inWorld: false, loginRefused: false, world: lev }).text).toBe(uncappedText);
    expect(characterErrorRoute(FULL, { inWorld: false, world: lev }).text).toBe(uncappedText);
    expect(characterErrorRoute(FULL, { inWorld: true, world: lev }).text).toBe(uncappedText);
  });

  it('unchanged on an uncapped world, an egress world, a characters-only world, and with no launcher world', () => {
    expect(characterErrorNotice(FULL).text).toBe(uncappedText);
    const worlds: Array<World | null | undefined> = [
      worldOf(COLDEVE_ENTRY), worldOf(LEVISTRAS_ENTRY, new Set([LEVISTRAS_ID])), worldOf(entry(DW_ID, 'DreamWeave')), null, undefined,
    ];
    for (const world of worlds) {
      for (const inWorld of [false, true]) {
        expect(characterErrorRoute(FULL, { inWorld, connecting: true, loginRefused: true, world }).text).toBe(uncappedText);
      }
    }
  });

  it('every other CharacterError on the capped world is worded exactly as without a world', () => {
    const lev = worldOf(LEVISTRAS_ENTRY);
    for (const code of [...characterErrorCodesHandled(), 0x7f]) {
      if (code === FULL) continue;
      for (const connecting of [false, true]) {
        for (const inWorld of [false, true]) {
          const plain = characterErrorRoute(code, { inWorld, connecting });
          const capped = characterErrorRoute(code, { inWorld, connecting, loginRefused: true, world: lev });
          expect(capped.route, `0x${code.toString(16)}`).toBe(plain.route);
          expect(capped.text, `0x${code.toString(16)}`).toBe(plain.text);
        }
      }
    }
  });
});

describe('BUG.levistras-per-ip-session-cap — the NetError form and the other readings stay as they were', () => {
  it('ServerFull (the AC1999 server\'s form): the per-address line on a capped world, the plain next step elsewhere', () => {
    const full = netErrorNotice('ID_ConnectionError_ServerFull');
    const ac = worldOf(AC1999_ENTRY);
    expect(loginFailureText(full, ac, false)).toBe(
      `${full.text}\n\nTwo webAC players are already on this server; it allows two per network address, and every webAC player shares ours. Try again later.`);
    expect(loginFailureText(full, worldOf(LEVISTRAS_ENTRY), false)).toBe(`${full.text}\n\n${PER_ADDRESS_LINE}`);
    expect(loginFailureText(full, worldOf(COLDEVE_ENTRY), false)).toBe(`${full.text}\n\nWait a few minutes and try again, or pick another world.`);
    // Once in the world neither form is read as the login rule.
    expect(loginFailureText(full, worldOf(LEVISTRAS_ENTRY), true)).toBe(`${full.text}\n\nWait a few minutes and try again, or pick another world.`);
    expect(loginFailureText(characterErrorNotice(FULL), worldOf(LEVISTRAS_ENTRY), true)).toBe(characterErrorNotice(FULL).text);
  });

  it('accounts 0 is no account rule: a refused logon on Levistras reads as on any ACE world', () => {
    const logonFailed = netErrorNotice('ID_ConnectionError_ClientLogOnFailed');
    expect(loginFailureText(logonFailed, worldOf(LEVISTRAS_ENTRY), false)).toBe(loginFailureText(logonFailed, worldOf(COLDEVE_ENTRY), false));
    // A name the auto-create never takes still gets its own hint path (keyed on accounts > 0, not on the entry existing).
    expect(loginFailureText(logonFailed, worldOf(LEVISTRAS_ENTRY), false, 'first.last'))
      .toBe(loginFailureText(logonFailed, { ...worldOf(LEVISTRAS_ENTRY), perIpLimits: null }, false, 'first.last'));
  });

  it('no quiet retry meets the session cap: neither token is retried, and a resume is not ended early by them', () => {
    expect(RETRYABLE_LOGIN_REFUSAL_TOKENS.has('ID_CHAR_ERROR_LOGON_SERVER_FULL')).toBe(false);
    expect(RETRYABLE_LOGIN_REFUSAL_TOKENS.has('ID_ConnectionError_ServerFull')).toBe(false);
    expect(firstTimeLoginRetryAllowed(worldOf(LEVISTRAS_ENTRY), 'someone')).toBe(false);
    expect(firstTimeLoginRetryAllowed(worldOf(COLDEVE_ENTRY), 'someone')).toBe(false); // ACE: never, as before
    expect(resumeAttemptRefusalIsFinal('ID_ConnectionError_ServerFull')).toBe(false);
  });
});

describe('BUG.levistras-per-ip-session-cap — a resume attempt refused with 0x15 on a capped world is a failed attempt', () => {
  const LOGIN_FULL = { characterError: FULL, beforeCharacterList: true };

  /** A session in the world whose connection dropped: the resume's first attempt is granted. */
  function droppedInWorld(): { lc: SessionLifecycle; delays: number[]; schedule: () => boolean } {
    const lc = new SessionLifecycle();
    lc.noteEnterWorldRequested(0x50000001);
    lc.noteWorldEntered();
    const delays: number[] = [];
    const schedule = (): boolean => {
      const d = lc.nextResumeDelay();
      if (d === null) return false;
      delays.push(d);
      return true;
    };
    expect(schedule()).toBe(true);
    expect(lc.resumingAfterDrop).toBe(true);
    return { lc, delays, schedule };
  }

  it('only the login-time LogonServerFull on a world with a session rule', () => {
    const lev = worldOf(LEVISTRAS_ENTRY);
    expect(resumeAttemptRefusalIsRetried(LOGIN_FULL, lev)).toBe(true);
    expect(resumeAttemptRefusalIsRetried(LOGIN_FULL, worldOf(entry(JT_ID, 'JawnTide')))).toBe(true);
    // After the character list: ACE's closed world or shutdown.
    expect(resumeAttemptRefusalIsRetried({ characterError: FULL, beforeCharacterList: false }, lev)).toBe(false);
    expect(resumeAttemptRefusalIsRetried({ characterError: FULL }, lev)).toBe(false);
    // No session rule: uncapped, egress, DreamWeave (characters only), a URL login.
    for (const world of [worldOf(COLDEVE_ENTRY), worldOf(LEVISTRAS_ENTRY, new Set([LEVISTRAS_ID])), worldOf(entry(DW_ID, 'DreamWeave')), null, undefined]) {
      expect(resumeAttemptRefusalIsRetried(LOGIN_FULL, world)).toBe(false);
    }
    // Every other CharacterError still ends a resume.
    for (const code of characterErrorCodesHandled()) {
      if (code !== FULL) expect(resumeAttemptRefusalIsRetried({ characterError: code, beforeCharacterList: true }, lev), `0x${code.toString(16)}`).toBe(false);
    }
  });

  it('the resume goes on to its next attempts on its own schedule, and a later one that gets in restores it', () => {
    const lev = worldOf(LEVISTRAS_ENTRY);
    const { lc, delays, schedule } = droppedInWorld();
    // Attempts 1 and 2 are refused (this page's dead session still holds its place): the resume stays under way.
    expect(resumeAttemptCharacterError(LOGIN_FULL, lev, lc.resumingAfterDrop, schedule)).toBe('retrying');
    expect(lc.resumingAfterDrop).toBe(true);
    expect(resumeAttemptCharacterError(LOGIN_FULL, lev, lc.resumingAfterDrop, schedule)).toBe('retrying');
    // The existing schedule, no other: 2 / 5 / 10 s.
    expect(delays).toEqual([...RESUME_DELAYS_MS]);
    // Attempt 3 gets in.
    lc.noteWorldEntered();
    expect(lc.resumingAfterDrop).toBe(false);
    expect(lc.inWorld).toBe(true);
  });

  it('every attempt refused: the budget ends it, on the Disconnected screen with the per-address text', () => {
    const lev = worldOf(LEVISTRAS_ENTRY);
    const { lc, delays, schedule } = droppedInWorld();
    expect(resumeAttemptCharacterError(LOGIN_FULL, lev, lc.resumingAfterDrop, schedule)).toBe('retrying');
    expect(resumeAttemptCharacterError(LOGIN_FULL, lev, lc.resumingAfterDrop, schedule)).toBe('retrying');
    expect(resumeAttemptCharacterError(LOGIN_FULL, lev, lc.resumingAfterDrop, schedule)).toBe('spent');
    expect(delays).toHaveLength(RESUME_DELAYS_MS.length);
    // The budget ended the resume; the refusal is still a resume's (main.ts raiseAccountRefusal `resumeSpent`).
    expect(lc.resumingAfterDrop).toBe(false);
    expect(accountRefusalRoute({ inWorld: false, resuming: true, launcherLogin: true })).toBe('disconnected');
    expect(characterErrorRoute(FULL, { inWorld: true, connecting: true, loginRefused: true, world: lev }).text)
      .toBe(`${RETAIL_FULL}\n\n${PER_ADDRESS_LINE}`);
  });

  it('a character-select resume is treated the same way', () => {
    const lev = worldOf(LEVISTRAS_ENTRY);
    const lc = new SessionLifecycle();
    lc.beginCharSelectResume();
    const schedule = (): boolean => lc.nextResumeDelay() !== null;
    expect(schedule()).toBe(true);
    expect(resumeAttemptCharacterError(LOGIN_FULL, lev, lc.resumingAfterDrop, schedule)).toBe('retrying');
    expect(lc.resumingCharSelect).toBe(true);
    expect(resumeAttemptCharacterError(LOGIN_FULL, lev, lc.resumingAfterDrop, schedule)).toBe('retrying');
    expect(resumeAttemptCharacterError(LOGIN_FULL, lev, lc.resumingAfterDrop, schedule)).toBe('spent');
  });

  it('an uncapped world\'s resume still ends at once, and so does a 0x15 after the list on the capped world', () => {
    const { lc, delays, schedule } = droppedInWorld();
    expect(resumeAttemptCharacterError(LOGIN_FULL, worldOf(COLDEVE_ENTRY), lc.resumingAfterDrop, schedule)).toBe('ends');
    expect(resumeAttemptCharacterError({ characterError: FULL, beforeCharacterList: false }, worldOf(LEVISTRAS_ENTRY), lc.resumingAfterDrop, schedule)).toBe('ends');
    expect(resumeAttemptCharacterError({ characterError: CharacterError.Logon, beforeCharacterList: true }, worldOf(LEVISTRAS_ENTRY), lc.resumingAfterDrop, schedule)).toBe('ends');
    // No attempt was taken from the resume for any of them.
    expect(delays).toHaveLength(1);
  });

  it('a page-level login (no resume under way) is never retried: the dialog at once, no attempt scheduled', () => {
    let asked = 0;
    const verdict = resumeAttemptCharacterError(LOGIN_FULL, worldOf(LEVISTRAS_ENTRY), false, () => { asked++; return true; });
    expect(verdict).toBe('ends');
    expect(asked).toBe(0);
  });

  it('telemetry: each refused attempt is the same login_refused, token and code unchanged', () => {
    const events: PreworldEvent[] = [];
    const reporter = new PreworldReporter({
      endpoint: 'http://x/client-preworld', build: 'eb3bcb5e', era: () => 'eor', server: () => 'levistras',
      screen: () => 'connecting', chargenStep: () => null, now: () => 1, trace: 'feedc0de12345678',
      send: (_u, raw) => { events.push(JSON.parse(raw) as PreworldEvent); },
    });
    reporter.connectionError({ characterError: FULL }, characterErrorNotice(FULL).token);
    const refused = events.filter((e) => e.outcome === 'login_refused');
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ code: 0x15, token: 'ID_CHAR_ERROR_LOGON_SERVER_FULL' });
  });
});

// ---------------------------------------------------------------------------
// The connection says whether a CharacterError refused the login itself.
// ---------------------------------------------------------------------------
const CHARACTER_ERROR = 0xF659;
const CHARACTER_LIST = 0xF658;

class RecordingWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: RecordingWebSocket[] = [];
  readyState = 1;
  binaryType = '';
  onopen: (() => void) | null = null;
  onmessage: ((e: unknown) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) { RecordingWebSocket.instances.push(this); }
  send(): void { /* not needed */ }
  close(): void { /* not needed */ }
}

function buildOpcodePacket(seq: number, opcode: number, fragSeq: number, arg?: number): Uint8Array {
  const msg = new Uint8Array(8);
  const v = new DataView(msg.buffer);
  v.setUint32(0, opcode, true);
  if (arg !== undefined) v.setUint32(4, arg, true);
  const [frag] = fragmentMessage(msg, seq, GameMessageGroup.WeenieQueue, fragSeq);
  const payload = new Uint8Array(FRAGMENT_HEADER_SIZE + frag.data.length);
  writeFragment(frag, payload, 0);
  const buf = new Uint8Array(PACKET_HEADER_SIZE + payload.length);
  const header: PacketHeaderData = { sequence: seq, flags: PacketHeaderFlags.BlobFragments, checksum: 0, id: 0x42, time: 0, size: payload.length, iteration: 1 };
  writePacketHeader(header, buf, 0);
  buf.set(payload, PACKET_HEADER_SIZE);
  return buf;
}

describe('BUG.levistras-per-ip-session-cap — ClientConnection marks a CharacterError that came before the character list', () => {
  beforeAll(() => { (globalThis as unknown as { WebSocket: unknown }).WebSocket = RecordingWebSocket; });
  afterEach(() => { RecordingWebSocket.instances = []; });

  function makeConn(): { feed(p: Uint8Array): void; events: ConnectionEvent[] } {
    const conn = new ClientConnection('ws://test-not-connected');
    const events: ConnectionEvent[] = [];
    conn.on((e) => events.push(e));
    return { feed: (p) => (conn as unknown as { handlePacket(p: Uint8Array): void }).handlePacket(p), events };
  }

  it('a LogonServerFull answering the login: beforeCharacterList, and no retry of its own', () => {
    const { feed, events } = makeConn();
    feed(buildOpcodePacket(2, CHARACTER_ERROR, 0, FULL));
    const err = events.find((e) => e.type === 'error');
    expect(err).toMatchObject({ characterError: FULL, beforeCharacterList: true, loginRetryScheduled: false });
    expect(events.find((e) => e.type === 'loginRetry')).toBeUndefined();
  });

  it('the same code after the character list (a closed world, a shutdown): not a login refusal', () => {
    const { feed, events } = makeConn();
    feed(buildOpcodePacket(2, CHARACTER_LIST, 0));
    feed(buildOpcodePacket(3, CHARACTER_ERROR, 1, FULL));
    const err = events.find((e) => e.type === 'error' && e.characterError === FULL);
    expect(err).toMatchObject({ characterError: FULL, beforeCharacterList: false });
  });
});
