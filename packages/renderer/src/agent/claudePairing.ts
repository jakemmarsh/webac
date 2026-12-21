/**
 * AGENT.hosted-mcp-connector, step 3 — pairing Claude with this game, typed
 * in chat (docs/hosted-agent-connector.md §5). Claude's connect page shows a
 * one-time code; the player types it here while logged in, so the game
 * server's own login proves the account and no password is asked for or kept.
 *
 *   /automation pair ABC-123   bind the waiting Claude to this account; the tab answers Claude from now on
 *   /automation unpair         revoke every Claude grant for this account and stop answering
 *   /automation claude         say whether Claude can play this tab, who has control, the last calls
 *   /automation claude on|off  let an already-paired Claude play this tab, or stop. On: the tab joins the Claude
 *                              connection this browser paired before, whatever server or account it is on
 *                              (ClaudeAttach below); the line printed is the bridge's answer
 *   /automation pause | resume Claude's calls are refused until resume (agent/claudeControl.ts)
 *
 * The tab's opt-in persists per bridge + account (browser storage), so a
 * reload or reconnect keeps answering the Claude the player approved.
 */
export type PairingCommand = { kind: 'pair'; code: string } | { kind: 'unpair' } | { kind: 'status' } | { kind: 'switch'; on: boolean } | { kind: 'pause' } | { kind: 'resume' };

export function parsePairingCommand(line: string): PairingCommand | null {
  const m = /^[/@]automation\s+(pair|unpair|claude|pause|resume)\b\s*(.*)$/i.exec(line.trim());
  if (!m) return null;
  const verb = m[1].toLowerCase();
  if (verb === 'unpair') return { kind: 'unpair' };
  if (verb === 'claude') {
    const arg = m[2].trim().toLowerCase();
    if (arg === 'on' || arg === 'off') return { kind: 'switch', on: arg === 'on' };
    return arg ? null : { kind: 'status' };
  }
  if (verb === 'pause' || verb === 'resume') return m[2].trim() ? null : { kind: verb };
  return { kind: 'pair', code: m[2].trim() };
}

/** The pairing frames the tab sends the bridge. */
export const pairFrame = (code: string): string => JSON.stringify({ pair: code });
export const UNPAIR_FRAME = JSON.stringify({ unpair: true });

/** Where this tab's opt-in is kept: one per bridge and account. */
export const relayOptInKey = (bridgeUrl: string, account: string): string => `acjs.claude-relay:${bridgeUrl}:${account.toLowerCase()}`;

/** When this tab last unpaired, on the bridge's clock (the bridge refuses grants made before it). */
export const relayRevokedKey = (optInKey: string): string => `${optInKey}:revoked-before`;
export function readRevokedBefore(storage: Pick<Storage, 'getItem'> | null, optInKey: string): number {
  try { const n = Number(storage?.getItem(relayRevokedKey(optInKey))); return Number.isFinite(n) && n > 0 ? n : 0; } catch { return 0; }
}
export function writeRevokedBefore(storage: Pick<Storage, 'setItem'> | null, optInKey: string, at: number): void {
  try { storage?.setItem(relayRevokedKey(optInKey), String(Math.round(at))); } catch { /* storage blocked: this session's bridge still revoked it */ }
}

export function readRelayOptIn(storage: Pick<Storage, 'getItem'> | null, key: string): boolean {
  try { return storage?.getItem(key) === 'on'; } catch { return false; }
}
export function writeRelayOptIn(storage: Pick<Storage, 'setItem' | 'removeItem'> | null, key: string, on: boolean): void {
  try { if (on) storage?.setItem(key, 'on'); else storage?.removeItem(key); } catch { /* storage blocked: on for this session only */ }
}

/** The chat line for a command or the bridge's answer. */
export function pairingLine(e: { kind: 'paired' | 'unpaired'; ok: boolean; message: string } | { kind: 'status'; on: boolean } | { kind: 'switch'; on: boolean } | { kind: 'usage' }): string {
  if (e.kind === 'switch') return e.on ? 'Claude can play this character in this browser (a Claude you paired before keeps working). /automation claude off stops it.' : 'Claude is switched off in this browser. /automation claude on lets it play again; /automation unpair disconnects it everywhere.';
  if (e.kind === 'usage') return 'Type the code from Claude\'s connect page: /automation pair ABC-123';
  if (e.kind === 'status') return e.on ? 'Claude can play this character. /automation unpair stops it.' : 'Claude is not connected to this tab. Already paired Claude elsewhere? /automation claude on. New? Add the connector in Claude, then type the code it shows: /automation pair ABC-123';
  if (e.kind === 'unpaired') return e.ok ? `Claude is disconnected: ${e.message}.` : `Couldn't disconnect Claude: ${e.message}.`;
  return e.ok ? `Claude ${e.message}. /automation unpair stops it.` : `Couldn't pair Claude: ${e.message}.`;
}

// ─── UX.connector-pairing-follows-player: a paired Claude follows the player to another tab ───
// docs/hosted-agent-connector.md §2.4. The bridge hands a paired tab a sealed owner token for its Claude
// connection; the browser keeps it per bridge (not per account or server), so `/automation claude on` in another
// tab of this browser can present it and join that connection. The bridge answers with a sealed attachment, kept
// per tab key and presented again on every connect. Both are opaque here and never shown or logged.

/** How many Claude connections one browser remembers per bridge, and attachments per tab. */
export const MAX_OWNER_RECORDS = 4;
/** `homes`: the opt-in keys of the tabs the bridge handed the token to (the connection's own accounts in this browser). */
export interface OwnerRecord { id: string; token: string; homes: string[] }

/** Where the browser keeps its owner tokens: one list per bridge, whatever the server or account. */
export function ownerStoreKey(bridgeUrl: string): string {
  try { const u = new URL(bridgeUrl); return `acjs.claude-owner:${u.origin}${u.pathname}`; } catch { return `acjs.claude-owner:${bridgeUrl}`; }
}
export const heldStoreKey = (optInKey: string): string => `${optInKey}:claude-held`;

export function readOwners(storage: Pick<Storage, 'getItem'> | null, key: string): OwnerRecord[] {
  try {
    const j = JSON.parse(storage?.getItem(key) ?? '[]') as unknown;
    if (!Array.isArray(j)) return [];
    return j.filter((r): r is OwnerRecord => !!r && typeof r.id === 'string' && typeof r.token === 'string' && Array.isArray(r.homes) && r.homes.every((h: unknown) => typeof h === 'string')).slice(0, MAX_OWNER_RECORDS);
  } catch { return []; }
}
export function writeOwners(storage: Pick<Storage, 'setItem' | 'removeItem'> | null, key: string, list: OwnerRecord[]): void {
  try { if (list.length) storage?.setItem(key, JSON.stringify(list.slice(0, MAX_OWNER_RECORDS))); else storage?.removeItem(key); } catch { /* storage blocked: another tab can't join without a code */ }
}
/** The bridge handed this tab (`home`) an owner token: newest first, one record per connection. */
export function rememberOwner(list: OwnerRecord[], rec: { id: string; token: string }, home: string): OwnerRecord[] {
  const had = list.find((r) => r.id === rec.id);
  const homes = [...new Set([...(had?.homes ?? []), home])];
  return [{ id: rec.id, token: rec.token, homes }, ...list.filter((r) => r.id !== rec.id)].slice(0, MAX_OWNER_RECORDS);
}
/** This tab unpaired: a connection none of whose own tabs is left in this browser is forgotten. */
export function forgetOwnerHome(list: OwnerRecord[], home: string): OwnerRecord[] {
  return list.map((r) => ({ ...r, homes: r.homes.filter((h) => h !== home) })).filter((r) => r.homes.length);
}

export function readHeld(storage: Pick<Storage, 'getItem'> | null, optInKey: string): string[] {
  try { const j = JSON.parse(storage?.getItem(heldStoreKey(optInKey)) ?? '[]') as unknown; return Array.isArray(j) ? j.filter((x): x is string => typeof x === 'string').slice(0, MAX_OWNER_RECORDS) : []; } catch { return []; }
}
export function writeHeld(storage: Pick<Storage, 'setItem' | 'removeItem'> | null, optInKey: string, held: string[]): void {
  try { if (held.length) storage?.setItem(heldStoreKey(optInKey), JSON.stringify(held.slice(0, MAX_OWNER_RECORDS))); else storage?.removeItem(heldStoreKey(optInKey)); } catch { /* storage blocked: attached until this session ends */ }
}

/** The tab asks to join (owner tokens: the player typed `/automation claude on`) or puts its attachments back (a connect). */
export const attachFrame = (f: { owner: string[]; held: string[]; say: boolean }): string => JSON.stringify({ claudeAttach: f });

const NEW_CODE = 'reconnect the WebAC connector in Claude, then type the code it shows here: /automation pair ABC-123';
/** The chat line for `/automation claude on`, from the bridge's answer (or the lack of anything to send, or of an answer). */
export function attachLine(e: { ok: true; state: 'own' | 'attached' } | { ok: false; reason: string } | { none: true } | { timeout: true }): string {
  if ('none' in e) return `Claude is switched on in this tab, and plays it if Claude was paired with this account on this server. This browser has no Claude connection on record to add the tab to. If Claude still says the game is not open: have Claude do anything in the tab you paired, then type /automation claude on here again; or ${NEW_CODE}`;
  if ('timeout' in e) return 'The bridge did not answer, so this tab is not confirmed on your Claude connection. Claude is switched on here; type /automation claude on again in a moment.';
  if (e.ok) return e.state === 'own' ? pairingLine({ kind: 'switch', on: true }) : 'Claude can play this tab now: it joined the Claude connection paired from this browser (ac_status lists it; Claude picks it with account=). /automation claude off stops it here; /automation unpair takes this account off.';
  const head = 'Claude is switched on here, but this tab could not join your Claude connection: ';
  switch (e.reason) {
    case 'allowlist': return `${head}Claude is not open to this account yet.`;
    case 'unpaired': return `${head}this account was disconnected with /automation unpair. To connect it again, ${NEW_CODE}`;
    case 'no-character': return `${head}that connection plays only the characters it was approved for. Enter the world with the character Claude should play, then type /automation claude on again.`;
    case 'full': return `${head}one connection plays at most 8 accounts.`;
    case 'no-connector': return `${head}this server has no Claude connector.`;
    case 'login': return `${head}log in first.`;
    // POLICY.no-automation-worlds: the world's operators forbid automation (the bridge's list).
    case 'no-automation': return "This server doesn't allow automation, so webAC's macros and Claude tools are off here.";
    default: return `${head}the connection paired from this browser has ended. To connect, ${NEW_CODE}`;
  }
}

/**
 * `/automation claude` with the switch on. The opt-in alone says nothing about whether a Claude connection covers
 * this server + account (the tab can't see grants), so the line follows what the bridge confirmed on this
 * connection: `own` (it handed this tab the connection's owner token, or confirmed the account as the
 * connection's own), `attached` (the tab joined one), or nothing yet.
 */
export function claudeStatusLine(confirmed: 'own' | 'attached' | null): string {
  if (confirmed === 'own') return pairingLine({ kind: 'status', on: true });
  if (confirmed === 'attached') return 'Claude can play this tab: it is on the Claude connection paired from this browser. /automation claude off stops it here; /automation unpair takes this account off.';
  return 'Claude is switched on in this tab, but the bridge has not confirmed a Claude connection for this account on this server. It confirms the next time Claude calls; /automation claude on checks now and adds this tab to a connection paired from this browser. Never paired? Add the connector in Claude, then type the code it shows: /automation pair ABC-123';
}

/** How long `/automation claude on` waits for the bridge before saying it got no answer. */
export const ATTACH_ANSWER_MS = 8000;

type AttachStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
export interface ClaudeAttachOptions {
  storage: AttachStorage | null;
  bridgeUrl(): string;
  /** This tab's opt-in key (relayOptInKey: bridge + server + account). */
  optInKey(): string;
  /** A pairing frame to wherever Claude's /mcp is served (the relay link during a drain). */
  send(text: string): void;
  say(text: string): void;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(t: unknown): void;
}
/** The bridge frames ClaudeAttach reads (@ac/network PairingReply). */
export type AttachReply =
  | { kind: 'paired' | 'unpaired'; ok: boolean }
  | { kind: 'owner'; id: string; token: string }
  | { kind: 'attached'; ok: boolean; state: 'own' | 'attached' | null; reason: string | null; say: boolean; held: string[] | null; dead: number[] };

/** The tab's side of joining a Claude connection: what it keeps, what it sends, what it tells the player. */
export class ClaudeAttach {
  private waiting: unknown = null;
  /** The owner records the last `ask` sent, in order (the bridge names dead ones by position). */
  private sent: OwnerRecord[] = [];
  /** What the bridge confirmed for this tab on this connection (claudeStatusLine); a new login starts unconfirmed. */
  confirmed: 'own' | 'attached' | null = null;

  constructor(private readonly o: ClaudeAttachOptions) {}

  /** `/automation claude on`: join every Claude connection this browser holds; the chat line waits for the bridge. */
  ask(): void {
    const owners = readOwners(this.o.storage, ownerStoreKey(this.o.bridgeUrl()));
    const held = readHeld(this.o.storage, this.o.optInKey());
    if (!owners.length && !held.length) { this.o.say(attachLine({ none: true })); return; }
    this.sent = owners;
    this.stopWaiting();
    this.waiting = (this.o.setTimer ?? ((fn, ms) => setTimeout(fn, ms)))(() => { this.waiting = null; this.o.say(attachLine({ timeout: true })); }, ATTACH_ANSWER_MS);
    this.o.send(attachFrame({ owner: owners.map((r) => r.token), held, say: true }));
  }

  /** A new login (the account's CharacterList): nothing is confirmed for it yet. */
  newSession(): void { this.confirmed = null; }

  /** A connect (login, relay link, handover): put this tab's attachments back, saying nothing. */
  present(): void {
    const held = readHeld(this.o.storage, this.o.optInKey());
    if (held.length) this.o.send(attachFrame({ owner: [], held, say: false }));
  }

  /** The bridge's frames; true when this one was the attach flow's own (no pairing line follows). */
  onReply(r: AttachReply): boolean {
    const ownersKey = ownerStoreKey(this.o.bridgeUrl());
    if (r.kind === 'owner') {
      writeOwners(this.o.storage, ownersKey, rememberOwner(readOwners(this.o.storage, ownersKey), r, this.o.optInKey()));
      // Only a grant's own tab is handed one.
      this.confirmed = 'own';
      return true;
    }
    if (r.kind === 'unpaired') {
      // Unpaired: this tab's attachments go, and so does a connection that was only this tab's.
      if (r.ok) { this.confirmed = null; writeHeld(this.o.storage, this.o.optInKey(), []); writeOwners(this.o.storage, ownersKey, forgetOwnerHome(readOwners(this.o.storage, ownersKey), this.o.optInKey())); }
      return false;
    }
    if (r.kind !== 'attached') return false;
    if (r.held) writeHeld(this.o.storage, this.o.optInKey(), r.held);
    // A refusal the bridge decided (it sent `held`) unconfirms an added tab; a tab confirmed as a connection's own stays so.
    if (r.ok && r.state) this.confirmed = r.state === 'own' || this.confirmed === 'own' ? 'own' : 'attached';
    else if (r.held && this.confirmed === 'attached') this.confirmed = null;
    if (r.say && r.dead.length) {
      const gone = new Set(r.dead.map((i) => this.sent[i]?.id).filter(Boolean));
      writeOwners(this.o.storage, ownersKey, readOwners(this.o.storage, ownersKey).filter((x) => !gone.has(x.id)));
    }
    if (r.say) {
      this.stopWaiting();
      this.o.say(attachLine(r.ok && r.state ? { ok: true, state: r.state } : { ok: false, reason: r.reason ?? 'invalid' }));
    }
    return true;
  }

  private stopWaiting(): void {
    if (this.waiting !== null) (this.o.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>)))(this.waiting);
    this.waiting = null;
  }
}
