/**
 * UX.connector-pairing-follows-player — a Claude the player already paired
 * follows them to another tab (another server and/or account) with
 * `/automation claude on`: no new code, no reconnecting the connector
 * (docs/hosted-agent-connector.md §2.4).
 *
 * - oauth.ts: the owner token a grant's own tabs are handed, attach / reattach,
 *   and everything that must stay refused (forged, expired, another secret,
 *   revoked, unpaired, off the allowlist, a scoped grant with nobody in the world).
 * - Through the real bridge: paired on an end-of-retail world, then a tab on an
 *   AC1999 world (account from the 1999 CharacterList's char[20]) joins; ac_status
 *   lists both, account= picks one; a restarted bridge takes the tab's attachment back.
 * - The tab's side (agent/claudePairing.ts ClaudeAttach, @ac/network's parser):
 *   what it keeps, what it sends, and that no success line prints without the bridge's answer.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import * as dgram from 'dgram';
import { WebSocket } from 'ws';
import { MAX_LINKED_ACCOUNTS, OAuthServer, type OwnerOffer } from '../services/ws-tcp-bridge/src/oauth';
import { resolveBridgeConfig, type BridgeConfig } from '../services/ws-tcp-bridge/src/bridgeUtil';
import { ServerRegistry, type ServerEntry } from '../services/ws-tcp-bridge/src/serverList';
import { createBridgeServer, type BridgeServer } from '../services/ws-tcp-bridge/src/server';
import { AgentRelay, NOT_OPEN, OTHER_TAB_HINT } from '../services/ws-tcp-bridge/src/relay';
import { accountLabel, pickTab } from '../services/ws-tcp-bridge/src/mcpHttp';
import { buildPacket1999, fragmentMessage1999, F1999 } from '../packages/network/src/era1999/Packet1999';
import { parsePairingReply } from '../packages/network/src/index';
import {
  ATTACH_ANSWER_MS, ClaudeAttach, attachLine, claudeStatusLine, heldStoreKey, ownerStoreKey, pairingLine, parsePairingCommand, readHeld, readOwners, relayOptInKey,
} from '../packages/renderer/src/agent/claudePairing';
import { formatStatus } from '../tools/ac-agent/tools';

const b64url = (b: Buffer) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function pkce() { const verifier = b64url(randomBytes(32)); return { verifier, challenge: b64url(createHash('sha256').update(verifier).digest()) }; }
const CB = 'http://127.0.0.1:33418/callback';
// Test-only secrets, built so the public export's secret scan doesn't take them for pasted credentials.
const SECRET = 'follow-test-secret-'.padEnd(40, 'a');
const OTHER_SECRET = 'follow-test-secret-'.padEnd(40, 'b');
const EOR = 'coldworld:playerone';
const OLD = 'ac1999-world:playerone';

function flow(allow: string[] = [], secret: string | null = SECRET, t0 = 1_000_000) {
  let t = t0;
  const offers: OwnerOffer[] = [];
  const o = new OAuthServer({ issuer: 'https://bridge.test', allow, now: () => t, secret, onGrant: (x) => offers.push(x) });
  const clientId = (o.register({ redirect_uris: [CB], client_name: 'Claude' }).body as { client_id: string }).client_id;
  return { o, clientId, offers, advance: (ms: number) => { t += ms; } };
}
/** Authorize → the code typed in each tab → approve → token. */
async function grant(o: OAuthServer, clientId: string, tabs: Array<[string, string | null]> = [[EOR, 'Mainchar']], only = false) {
  const { verifier, challenge } = pkce();
  const a = await o.authorize(new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: CB, code_challenge: challenge, code_challenge_method: 'S256', state: 's', resource: 'https://bridge.test/mcp' }));
  if (!a.ok) throw new Error(a.error);
  for (const [key, character] of tabs) o.pair(a.pending.code, key, character);
  const code = new URL(o.decide(a.pending.reqId, true, only).redirect!).searchParams.get('code')!;
  return (await o.tokenRequest({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: CB })).body as { access_token: string; refresh_token: string };
}

describe('oauth.ts: a grant takes another of the player\'s tabs', () => {
  it('the grant\'s own tabs are offered an owner token; another account joins with it and Claude\'s same token plays both', async () => {
    const { o, clientId, offers } = flow();
    const t = await grant(o, clientId);
    // Offered when the grant is made, and again from any of its access tokens (a grant made before this existed).
    expect(offers).toHaveLength(1);
    expect(offers[0].keys).toEqual([EOR]);
    const again = o.ownerOffer(t.access_token)!;
    expect(again.id).toBe(offers[0].id);
    expect(again.id).toMatch(/^[0-9a-f]{16}$/);
    const owner = offers[0].mint();
    expect(owner).toMatch(/^o1\./);
    expect(owner).not.toContain('playerone'); // sealed: the browser can't read it

    expect(o.resolve(t.access_token)).toEqual({ keys: [EOR], scope: 'any', createdAt: 1_000_000, app: 'Claude' });
    const r = o.attach(owner, OLD, null);
    expect(r).toMatchObject({ ok: true, state: 'attached' });
    expect(r.held).toMatch(/^t1\./);
    expect(o.resolve(t.access_token)).toEqual({ keys: [EOR, OLD], scope: 'any', createdAt: 1_000_000, app: 'Claude', scopes: { [OLD]: 'any' } });
    // The paired tab's own `/automation claude on` is confirmed, and changes nothing.
    expect(o.attach(owner, EOR, 'Mainchar')).toEqual({ ok: true, state: 'own' });
    expect(o.resolve(t.access_token)!.keys).toEqual([EOR, OLD]);
    // Typed twice: still one entry.
    expect(o.attach(owner, OLD, null).ok).toBe(true);
    expect(o.resolve(t.access_token)!.keys).toEqual([EOR, OLD]);
  });

  it('an owner token never makes a grant: it is not an access or refresh token, and a pairing code is still needed', async () => {
    const { o, clientId, offers } = flow();
    await grant(o, clientId);
    const owner = offers[0].mint();
    expect(o.resolve(owner)).toBeNull();
    expect(o.ownerOffer(owner)).toBeNull();
    expect((await o.tokenRequest({ grant_type: 'refresh_token', refresh_token: owner, client_id: clientId })).status).toBe(400);
    // Nor is an attachment an owner token, or the other way round.
    const held = o.attach(owner, OLD, null).held!;
    expect(o.attach(held, 'coldworld:third', null)).toEqual({ ok: false, reason: 'invalid' });
    expect(o.reattach(owner, OLD)).toEqual({ ok: false, reason: 'invalid' });
    expect(o.resolve(held)).toBeNull();
  });

  it('refused: forged, altered, expired, sealed by another secret', async () => {
    const { o, clientId, offers, advance } = flow();
    const t = await grant(o, clientId);
    const owner = offers[0].mint();
    expect(o.attach('o1.AAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAAAAAAAA', OLD, null)).toEqual({ ok: false, reason: 'invalid' });
    expect(o.attach(`${owner.slice(0, -3)}AAA`, OLD, null)).toEqual({ ok: false, reason: 'invalid' });
    expect(o.attach(t.access_token, OLD, null)).toEqual({ ok: false, reason: 'invalid' }); // Claude's own token is not an owner token
    expect(o.attach('', OLD, null)).toEqual({ ok: false, reason: 'invalid' });
    const other = flow([], OTHER_SECRET);
    expect(other.o.attach(owner, OLD, null)).toEqual({ ok: false, reason: 'invalid' });
    expect(o.resolve(t.access_token)!.keys).toEqual([EOR]);
    // An attachment: altered, or one that was never sealed here.
    const held = o.attach(owner, 'coldworld:alt', null).held!;
    expect(o.reattach(`${held.slice(0, -3)}AAA`, 'coldworld:alt')).toEqual({ ok: false, reason: 'invalid' });
    expect(o.reattach('t1.AAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAAAAAAAA', 'coldworld:alt')).toEqual({ ok: false, reason: 'invalid' });
    // Both last as long as a refresh token; the bridge hands fresh ones on every connect.
    advance(30 * 24 * 3_600_000 - 1000);
    const renewed = o.reattach(held, 'coldworld:alt').held!;
    advance(2000);
    expect(o.attach(owner, OLD, null)).toEqual({ ok: false, reason: 'invalid' });
    expect(o.reattach(held, 'coldworld:alt')).toEqual({ ok: false, reason: 'invalid' });
    expect(o.reattach(renewed, 'coldworld:alt').ok).toBe(true);
  });

  it('refused: the account allowlist applies exactly as it does to a pairing code', async () => {
    const { o, clientId, offers } = flow(['coldworld:playerone', 'ac1999-world:playerone']);
    const t = await grant(o, clientId);
    const owner = offers[0].mint();
    expect(o.attach(owner, 'coldworld:stranger', null)).toEqual({ ok: false, reason: 'allowlist' });
    expect(o.attach(owner, 'thirdworld:playerone', null)).toEqual({ ok: false, reason: 'allowlist' }); // allowed on two servers, not this one
    expect(o.attach(owner, OLD, null).ok).toBe(true);
    expect(o.resolve(t.access_token)!.keys).toEqual([EOR, OLD]);
    // An account that leaves the allowlist leaves the connection, attachment or not.
    const narrowed = new OAuthServer({ issuer: 'https://bridge.test', allow: ['coldworld:playerone'], now: () => 1_000_500, secret: SECRET });
    const held = o.attach(owner, OLD, null).held!;
    expect(narrowed.reattach(held, OLD)).toEqual({ ok: false, reason: 'allowlist' });
    expect(narrowed.resolve(t.access_token)!.keys).toEqual([EOR]);
  });

  it('unpair: an added account that unpairs leaves and can\'t rejoin; unpairing the paired account ends the grant and its owner token', async () => {
    const { o, clientId, offers, advance } = flow();
    const t = await grant(o, clientId);
    const owner = offers[0].mint();
    const held = o.attach(owner, OLD, null).held!;
    advance(1000);
    o.revokeAccount(OLD);
    expect(o.resolve(t.access_token)).toEqual({ keys: [EOR], scope: 'any', createdAt: 1_000_000, app: 'Claude' });
    expect(o.attach(owner, OLD, null)).toEqual({ ok: false, reason: 'unpaired' });
    expect(o.reattach(held, OLD)).toEqual({ ok: false, reason: 'unpaired' });
    // A restarted bridge forgot the unpair; the tab still reports it (its revokedBefore), and that is enough.
    const restarted = new OAuthServer({ issuer: 'https://bridge.test', allow: [], now: () => 1_002_000, secret: SECRET });
    expect(restarted.reattach(held, OLD, 1_001_000)).toEqual({ ok: false, reason: 'unpaired' });
    expect(restarted.attach(owner, OLD, null, 1_001_000)).toEqual({ ok: false, reason: 'unpaired' });
    expect(restarted.attach(owner, EOR, null, 1_001_000)).toEqual({ ok: false, reason: 'unpaired' }); // the paired tab itself, after its own unpair
    // The paired account unpairs: the grant is over, and its owner token adds nothing.
    const third = 'coldworld:third';
    expect(o.attach(owner, third, null).ok).toBe(true);
    advance(1000);
    o.revokeAccount(EOR);
    expect(o.resolve(t.access_token)).toBeNull();
    expect(o.attach(owner, third, null)).toEqual({ ok: false, reason: 'ended' });
    expect(o.attach(owner, 'coldworld:fourth', null)).toEqual({ ok: false, reason: 'ended' });
    // A new pairing afterwards is a new grant with its own owner token; the old one stays dead.
    advance(1000);
    const t2 = await grant(o, clientId);
    expect(o.attach(owner, third, null)).toEqual({ ok: false, reason: 'ended' });
    expect(o.attach(offers[1].mint(), third, null).ok).toBe(true);
    expect(o.resolve(t2.access_token)!.keys).toEqual([EOR, third]);
    expect(o.resolve(t.access_token)).toBeNull();
  });

  it('revoked from Claude\'s side (/oauth/revoke, a reused refresh token): the owner token and attachments die with the grant', async () => {
    const { o, clientId, offers } = flow();
    const t = await grant(o, clientId);
    const owner = offers[0].mint();
    const held = o.attach(owner, OLD, null).held!;
    o.revoke(t.refresh_token);
    expect(o.resolve(t.access_token)).toBeNull();
    expect(o.attach(owner, OLD, null)).toEqual({ ok: false, reason: 'ended' });
    expect(o.attach(owner, EOR, 'Mainchar')).toEqual({ ok: false, reason: 'ended' });
    expect(o.reattach(held, OLD)).toEqual({ ok: false, reason: 'ended' });
  });

  it('a grant approved for "only these characters" takes the character in the world in the added tab, and only that one there', async () => {
    const { o, clientId, offers } = flow();
    const t = await grant(o, clientId, [[EOR, 'Mainchar']], true);
    expect(o.resolve(t.access_token)!.scope).toEqual(['Mainchar']);
    const owner = offers[0].mint();
    // At character select there is nobody to name: refused, with its own reason.
    expect(o.attach(owner, OLD, null)).toEqual({ ok: false, reason: 'no-character' });
    expect(o.resolve(t.access_token)!.keys).toEqual([EOR]);
    const r = o.attach(owner, OLD, 'Oldchar');
    expect(r.ok).toBe(true);
    expect(o.resolve(t.access_token)).toEqual({ keys: [EOR, OLD], scope: ['Mainchar'], createdAt: 1_000_000, app: 'Claude', scopes: { [OLD]: ['Oldchar'] } });
    // The attachment keeps that scope across a reconnect (the tab is at character select then) and a restart.
    const restarted = new OAuthServer({ issuer: 'https://bridge.test', allow: [], now: () => 1_000_900, secret: SECRET });
    expect(restarted.resolve(t.access_token)!.keys).toEqual([EOR]);
    const back = restarted.reattach(r.held!, OLD);
    expect(back).toMatchObject({ ok: true, state: 'attached' });
    expect(restarted.resolve(t.access_token)!.scopes).toEqual({ [OLD]: ['Oldchar'] });
    // An attachment is for the account it was given to, nobody else's.
    expect(restarted.reattach(r.held!, 'ac1999-world:someoneelse')).toEqual({ ok: false, reason: 'invalid' });
    expect(restarted.reattach(r.held!, EOR)).toEqual({ ok: false, reason: 'invalid' });
    // Another secret (a bridge that is not ours) opens nothing.
    expect(flow([], OTHER_SECRET).o.reattach(r.held!, OLD)).toEqual({ ok: false, reason: 'invalid' });
  });

  it('a connection still plays at most eight accounts; one frame joins every connection the browser holds, but never widens a tab that has its own', async () => {
    const { o, clientId, offers } = flow();
    const t = await grant(o, clientId);
    const owner = offers[0].mint();
    for (let i = 1; i < MAX_LINKED_ACCOUNTS; i++) expect(o.attach(owner, `coldworld:alt${i}`, null).ok).toBe(true);
    expect(o.attach(owner, 'coldworld:onemore', null)).toEqual({ ok: false, reason: 'full' });
    expect(o.attach(owner, 'coldworld:alt1', null).ok).toBe(true); // already there: not a ninth
    expect(o.resolve(t.access_token)!.keys).toHaveLength(MAX_LINKED_ACCOUNTS);

    // Two Claude clients paired from this browser (two grants): a new tab joins both.
    const b = flow();
    const g1 = await grant(b.o, b.clientId, [[EOR, null]]);
    const g2 = await grant(b.o, b.clientId, [['coldworld:second', null]]);
    const both = b.o.attachAll([b.offers[0].mint(), b.offers[1].mint(), 'o1.bad.bad'], [], OLD, null);
    expect(both).toMatchObject({ ok: true, state: 'attached', dead: [2] });
    expect(both.held).toHaveLength(2);
    expect(b.o.resolve(g1.access_token)!.keys).toEqual([EOR, OLD]);
    expect(b.o.resolve(g2.access_token)!.keys).toEqual(['coldworld:second', OLD]);
    // The first grant's own tab types `/automation claude on`: confirmed as its own, and NOT added to the second grant.
    expect(b.o.attachAll([b.offers[0].mint(), b.offers[1].mint()], [], EOR, null)).toEqual({ ok: true, state: 'own', held: [], dead: [] });
    expect(b.o.resolve(g2.access_token)!.keys).toEqual(['coldworld:second', OLD]);
    // Nothing usable: the most useful reason comes back, and held is empty so the tab forgets what it had.
    expect(b.o.attachAll(['o1.bad.bad'], ['t1.bad.bad'], OLD, null)).toEqual({ ok: false, reason: 'invalid', held: [], dead: [0] });
    expect(b.o.attachAll([], [], OLD, null)).toEqual({ ok: false, reason: 'invalid', held: [], dead: [] });
  });

  it('what worked before still does: multi-tab pairing with one code, refresh, and unpairing one of two paired accounts', async () => {
    const { o, clientId, offers, advance } = flow();
    const t = await grant(o, clientId, [[EOR, 'Mainchar'], ['coldworld:alt', 'Alty']], true);
    expect(offers[0].keys).toEqual([EOR, 'coldworld:alt']); // every tab that typed the code is offered the token
    expect(o.resolve(t.access_token)).toEqual({ keys: [EOR, 'coldworld:alt'], scope: ['Mainchar', 'Alty'], createdAt: 1_000_000, app: 'Claude' });
    const held = o.attach(offers[0].mint(), OLD, 'Oldchar').held!;
    advance(1000);
    o.revokeAccount('coldworld:alt');
    expect(o.resolve(t.access_token)!.keys).toEqual([EOR, OLD]);
    expect(o.ownerOffer(t.access_token)!.keys).toEqual([EOR]); // an unpaired account's tab is offered nothing
    // The refreshed tokens carry the grant's own accounts; the added one rides on its attachment as before.
    const r = await o.tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: clientId });
    expect(r.status).toBe(200);
    const fresh = (r.body as { access_token: string }).access_token;
    expect(o.resolve(fresh)).toEqual({ keys: [EOR, OLD], scope: ['Mainchar', 'Alty'], createdAt: 1_000_000, app: 'Claude', scopes: { [OLD]: ['Oldchar'] } });
    expect(o.reattach(held, OLD).ok).toBe(true);
  });
});

describe('the bridge\'s answers name the way out', () => {
  it('"not open" says what to type in the tab that is open; ac_status says the same', async () => {
    expect(NOT_OPEN).toBe(`your game is not open: log in on playwebac.com in a browser tab, then try again. ${OTHER_TAB_HINT}`);
    expect(OTHER_TAB_HINT).toMatch(/another server or account, the player types \/automation ai on in that tab/);
    await expect(new AgentRelay().call('coldworld:nobody', 'observe')).rejects.toThrow(NOT_OPEN);
    expect(formatStatus({ account: 'playerone', characters: 'any', tab: 'none', character: null, screen: null }, null, null))
      .toBe('account playerone; this connection plays any of its characters\ngame: not open. The player logs in at playwebac.com in a browser tab; you cannot log in for them. If the game is open on another server or account, the player types /automation ai on in that tab.');
  });

  it('two servers, one account name: ac_status and account= tell them apart by server', () => {
    const keys = [EOR, OLD, 'coldworld:alt'];
    expect(accountLabel(EOR, keys)).toBe(EOR);
    expect(accountLabel(OLD, keys)).toBe(OLD);
    expect(accountLabel('coldworld:alt', keys)).toBe('alt');
    expect(accountLabel(EOR, [EOR])).toBe('playerone'); // one account: as before
    const relay = new AgentRelay();
    relay.register({ send: () => {} }, OLD).character = 'Oldchar';
    expect(pickTab(keys, relay, 'AC1999-World:PlayerOne')).toEqual({ key: OLD });
    expect(pickTab(keys, relay, 'oldchar')).toEqual({ key: OLD });
    expect(pickTab(keys, relay, 'playerone')).toEqual({ key: EOR }); // the bare name: the first, as before
    expect(pickTab(keys, relay, 'alt')).toEqual({ key: 'coldworld:alt' });
    expect((pickTab(keys, relay, 'nobody') as { error: string }).error).toContain(`${EOR}, ${OLD} (Oldchar), alt`);
  });
});

// ─── through the bridge: paired on an end-of-retail world, joined from an AC1999 world ───

const u32 = (v: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0, 0); return b; };
function str16(s: string): Buffer { const b = Buffer.from(s, 'latin1'); const out = Buffer.alloc(2 + b.length + ((4 - ((2 + b.length) % 4)) % 4)); out.writeUInt16LE(b.length, 0); b.copy(out, 2); return out; }
/** End of retail: the account is the String16L after the characters. */
function characterListEor(account: string, names: string[]): Buffer {
  const body = Buffer.concat([u32(0xf658), u32(0), u32(names.length), ...names.flatMap((n, i) => [u32(0x50000001 + i), str16(n), u32(0)]), u32(0), u32(11), str16(account), u32(1), u32(1)]);
  const frag = Buffer.concat([u32(7), u32(0x80000001), Buffer.from([1, 0]), Buffer.alloc(2), Buffer.alloc(4), body]);
  frag.writeUInt16LE(frag.length, 10);
  const head = Buffer.alloc(20); head.writeUInt32LE(3, 0); head.writeUInt32LE(0x4 | 0x4000, 4);
  return Buffer.concat([head, u32(2), frag]);
}
/** AC1999: count, the characters (slot, guid, AcString name, delete time), then the account as char[20]. */
function characterList1999(account: string, names: string[]): Buffer {
  const parts: Buffer[] = [u32(0xf658), u32(names.length), u32(0)];
  for (const [i, n] of names.entries()) parts.push(u32(i), u32(0x50000001 + i), str16(n), u32(0));
  const acct = Buffer.alloc(20); acct.write(account, 'latin1');
  parts.push(u32(0), acct);
  const frags = fragmentMessage1999(new Uint8Array(Buffer.concat(parts)), 1, 9);
  return Buffer.from(buildPacket1999({ sequence: 2, flags: F1999.Referral | F1999.Checksum, recipient: 0x15, time: 1, body: new Uint8Array(Buffer.concat(frags.map((f) => Buffer.from(f)))) }));
}
const login1999 = (): Buffer => Buffer.from(buildPacket1999({ sequence: 1, flags: F1999.Checksum, recipient: 0, time: 0, body: new Uint8Array(40) }));
const loginEor = (): Buffer => { const b = Buffer.alloc(24); b.writeUInt32LE(0x10000, 4); return b; };

interface Fake { port: number; auth: dgram.Socket; world: dgram.Socket; from: dgram.RemoteInfo[]; close(): void }
const bindUdp = (port: number): Promise<dgram.Socket> => new Promise((resolve, reject) => { const s = dgram.createSocket('udp4'); s.once('error', reject); s.bind(port, '127.0.0.1', () => { s.off('error', reject); resolve(s); }); });
async function fakeServer(): Promise<Fake> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const auth = await bindUdp(0);
    const port = auth.address().port;
    let world: dgram.Socket;
    try { if (port >= 65535) throw new Error('top'); world = await bindUdp(port + 1); } catch { auth.close(); continue; }
    const f: Fake = { port, auth, world, from: [], close: () => { try { auth.close(); } catch { /* closed */ } try { world.close(); } catch { /* closed */ } } };
    auth.on('message', (_m, r) => f.from.push(r));
    return f;
  }
  throw new Error('could not bind a port pair');
}
async function until(cond: () => boolean, ms = 3000): Promise<void> { const s = Date.now(); while (!cond()) { if (Date.now() - s > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 10)); } }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A game tab: its text frames by kind, and an answer to every relay call. */
class Tab {
  readonly frames: Array<Record<string, any>> = [];
  constructor(readonly ws: WebSocket, readonly says: string) {
    ws.on('message', (d: Buffer, binary: boolean) => {
      if (binary) return;
      let f: Record<string, any>;
      try { f = JSON.parse(d.toString()); } catch { return; }
      this.frames.push(f);
      if (f.agent) ws.send(JSON.stringify({ agentResult: f.agent.method === 'status' ? { id: f.agent.id, ok: false, error: 'no status in this test' } : { id: f.agent.id, ok: true, result: says } }));
    });
  }
  static open(url: string, says: string): Promise<Tab> { return new Promise((res, rej) => { const ws = new WebSocket(url); ws.once('open', () => res(new Tab(ws, says))); ws.once('error', rej); }); }
  state(character: string | null, extra: Record<string, unknown> = {}): void { this.ws.send(JSON.stringify({ agentState: { relay: 'on', character, screen: character ? 'world' : 'character-select', ...extra } })); }
  /** Send a frame and wait for the next answer of this kind. */
  async ask(text: string, kind: string): Promise<any> {
    const n = this.frames.filter((f) => f[kind]).length;
    this.ws.send(text);
    await until(() => this.frames.filter((f) => f[kind]).length > n);
    return this.frames.filter((f) => f[kind]).pop()![kind];
  }
  owner(): { id: string; token: string } | undefined { return this.frames.filter((f) => f.claudeOwner).pop()?.claudeOwner; }
}

describe('through the bridge: paired on end of retail, then `/automation claude on` in an AC1999 tab', () => {
  let bridges: BridgeServer[] = [];
  let fakes: Fake[] = [];
  let tabs: Tab[] = [];
  afterEach(async () => {
    for (const t of tabs) t.ws.terminate();
    for (const b of bridges) await b.shutdown();
    for (const f of fakes) f.close();
    bridges = []; fakes = []; tabs = [];
  });

  async function start(eor: Fake, old: Fake, env: Record<string, string> = {}): Promise<{ port: number; logged: Array<[string, unknown]> }> {
    const servers: ServerEntry[] = [
      { id: 'coldworld', name: 'Cold World', emu: 'ACE', host: '127.0.0.1', port: eor.port, source: 'overlay' },
      { id: 'ac1999-world', name: 'AC1999 World', emu: 'AC1999', host: '127.0.0.1', port: old.port, source: 'overlay' },
    ];
    const registry = new ServerRegistry({ url: null, refreshMs: 0, cachePath: null, overlay: { servers, deny: [] } });
    await registry.start();
    const c: BridgeConfig = resolveBridgeConfig([], { BRIDGE_SERVERS_URL: 'none', BRIDGE_SERVERS_CACHE: 'none', BRIDGE_ROUTINES_DIR: 'none', BRIDGE_MODE: 'multi', BRIDGE_ALLOW_PRIVATE_TARGETS: '1', BRIDGE_MCP: 'on', BRIDGE_PUBLIC_URL: 'https://bridge.test', BRIDGE_MCP_SECRET: SECRET, BRIDGE_MCP_ACCOUNTS: 'playerone', ...env });
    c.wsPort = 0;
    const logged: Array<[string, unknown]> = [];
    const b = createBridgeServer(c, { registry, relayHoldMs: 100, log: (_l: string, event: string, data?: unknown) => logged.push([event, data]) } as never);
    bridges.push(b);
    return { port: await b.listen(), logged };
  }
  /** A tab logs in: the fake server names its account with that era's CharacterList. */
  async function login(port: number, server: 'coldworld' | 'ac1999-world', fake: Fake, account: string | null, names: string[], says: string): Promise<Tab> {
    const tab = await Tab.open(`ws://127.0.0.1:${port}/connect?server=${server}`, says);
    tabs.push(tab);
    const seen = fake.from.length;
    tab.ws.send(server === 'coldworld' ? loginEor() : login1999());
    await until(() => fake.from.length > seen);
    const to = fake.from[fake.from.length - 1];
    if (account) { fake.auth.send(server === 'coldworld' ? characterListEor(account, names) : characterList1999(account, names), to.port, to.address); await sleep(120); }
    return tab;
  }
  const mcp = async (port: number, token: string, name: string, args: Record<string, unknown> = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    return r.status === 200 ? ((await r.json()) as any).result.content[0].text as string : `HTTP ${r.status}`;
  };
  /** Claude connects: register, authorize, the code typed in `tab`, approve (only this character), token. */
  async function pairClaude(port: number, tab: Tab): Promise<{ access_token: string; refresh_token: string }> {
    const base = `http://127.0.0.1:${port}`;
    const reg = await (await fetch(`${base}/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [CB], client_name: 'Claude' }) })).json() as any;
    const { verifier, challenge } = pkce();
    const page = await (await fetch(`${base}/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: CB, code_challenge: challenge, code_challenge_method: 'S256', state: 'x', resource: 'https://bridge.test/mcp' })}`)).text();
    const shown = /\/automation pair <b>([A-Z0-9]{3}-[A-Z0-9]{3})<\/b>/.exec(page)![1];
    const reqId = /const req="([^"]+)"/.exec(page)![1];
    expect(await tab.ask(JSON.stringify({ pair: shown, confirm: 1 }), 'pairAsk')).toMatchObject({ client: 'Claude', verified: false });
    expect((await tab.ask(JSON.stringify({ pair: shown, confirmed: true }), 'paired')).ok).toBe(true);
    const dec = await (await fetch(`${base}/oauth/authorize/decision`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ req: reqId, approve: true, only: true }) })).json() as any;
    const code = new URL(dec.redirect).searchParams.get('code')!;
    return await (await fetch(`${base}/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: reg.client_id, redirect_uri: CB }).toString() })).json() as any;
  }
  const attach = (f: { owner?: string[]; held?: string[]; say?: boolean }) => JSON.stringify({ claudeAttach: { owner: [], held: [], say: true, ...f } });

  it('the AC1999 tab joins the connection; ac_status lists both; account= picks; refusals say why; a restarted bridge takes the attachment back', async () => {
    const eor = await fakeServer(); const old = await fakeServer(); fakes.push(eor, old);
    const { port, logged } = await start(eor, old);

    // Paired on the end-of-retail world, "only this character".
    const tabA = await login(port, 'coldworld', eor, 'PlayerOne', ['Mainchar'], 'from the end-of-retail tab');
    tabA.state('Mainchar');
    const tok = await pairClaude(port, tabA);
    // The paired tab is handed the owner token as the grant is made.
    await until(() => !!tabA.owner());
    const owner = tabA.owner()!;
    expect(owner.token).toMatch(/^o1\./);
    expect(await mcp(port, tok.access_token, 'ac_character')).toBe('from the end-of-retail tab');
    expect(tabA.frames.filter((f) => f.claudeOwner)).toHaveLength(1); // once per connection, not on every call

    // Before the server has named the session's account, an owner token does nothing.
    const early = await login(port, 'ac1999-world', old, null, [], 'never');
    expect(await early.ask(attach({ owner: [owner.token] }), 'claudeAttached')).toEqual({ ok: false, reason: 'login', say: true });
    early.ws.close();

    // The AC1999 tab: the server names the account (char[20]); the player types /automation claude on.
    const tabB = await login(port, 'ac1999-world', old, 'playerone', ['Oldchar'], 'from the AC1999 tab');
    tabB.state(null);
    await sleep(40);
    // Until then Claude sees one account, and its not-open answer says what to type.
    expect(await mcp(port, tok.access_token, 'ac_status')).not.toContain('ac1999-world');
    // The grant plays only the character it was approved for: at character select there is nobody to add.
    expect(await tabB.ask(attach({ owner: [owner.token] }), 'claudeAttached')).toEqual({ ok: false, reason: 'no-character', held: [], dead: [], say: true });
    tabB.state('Oldchar');
    await sleep(40);
    const joined = await tabB.ask(attach({ owner: [owner.token] }), 'claudeAttached');
    expect(joined).toMatchObject({ ok: true, state: 'attached', dead: [], say: true });
    expect(joined.held).toHaveLength(1);
    expect(joined.held[0]).toMatch(/^t1\./);

    // The same Claude token, never reconnected: both tabs, told apart by server (one account name on two servers).
    const status = await mcp(port, tok.access_token, 'ac_status');
    expect(status).toContain('this connection plays 2 accounts');
    expect(status).toContain('  coldworld:playerone: in the world as Mainchar');
    expect(status).toContain('  ac1999-world:playerone: in the world as Oldchar');
    expect(await mcp(port, tok.access_token, 'ac_character', { account: 'Oldchar' })).toBe('from the AC1999 tab');
    expect(await mcp(port, tok.access_token, 'ac_character', { account: 'ac1999-world:playerone' })).toBe('from the AC1999 tab');
    expect(await mcp(port, tok.access_token, 'ac_character', { account: 'Mainchar' })).toBe('from the end-of-retail tab');
    expect(await mcp(port, tok.access_token, 'ac_character')).toMatch(/plays several tabs: .*Pass account=/);
    // The added tab plays only the character it had in the world when it joined.
    tabB.state('Someoneelse');
    await sleep(40);
    expect(await mcp(port, tok.access_token, 'ac_character', { account: 'ac1999-world:playerone' })).toMatch(/plays only Oldchar; Someoneelse is in the world/);
    expect(await mcp(port, tok.access_token, 'ac_character', { account: 'Mainchar' })).toBe('from the end-of-retail tab');
    tabB.state('Oldchar');
    // The added tab is not one of the grant's own: it is handed no owner token.
    expect(tabB.owner()).toBeUndefined();

    // An account off the allowlist, logged in from the same browser: refused, with the reason.
    const stranger = await login(port, 'coldworld', eor, 'Stranger', ['Odd'], 'never');
    stranger.state('Odd');
    await sleep(40);
    expect(await stranger.ask(attach({ owner: [owner.token] }), 'claudeAttached')).toEqual({ ok: false, reason: 'allowlist', held: [], dead: [], say: true });
    // A forged token: refused, and named dead so the browser drops it.
    expect(await stranger.ask(attach({ owner: ['o1.AAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAAAAAAAA'] }), 'claudeAttached')).toEqual({ ok: false, reason: 'invalid', held: [], dead: [0], say: true });
    // The AC1999 tab's attachment belongs to its account: another session can't present it.
    expect(await stranger.ask(attach({ held: joined.held, say: false }), 'claudeAttached')).toEqual({ ok: false, reason: 'invalid', held: [], dead: [], say: false });
    expect(await mcp(port, tok.access_token, 'ac_status')).not.toContain('stranger');

    // The log line carries the session and the outcome, never a token or an account.
    const lines = logged.filter(([e]) => e === 'mcp_attach');
    expect(lines.length).toBeGreaterThanOrEqual(5);
    expect(JSON.stringify(lines)).not.toMatch(/o1\.|t1\.|playerone|stranger/i);
    expect(lines.map(([, d]) => (d as { reason?: string }).reason)).toEqual(expect.arrayContaining(['no-character', 'allowlist', 'invalid']));
    expect(JSON.stringify(logged)).not.toContain(owner.token);

    // A restart (or the new deployment during a drain): a second bridge with the same secret has never seen
    // either tab. The AC1999 tab reconnects and presents its attachment, at character select, saying nothing.
    const second = await start(eor, old);
    const tabB2 = await login(second.port, 'ac1999-world', old, 'playerone', ['Oldchar'], 'from the AC1999 tab, reconnected');
    tabB2.state(null);
    await sleep(40);
    expect(await mcp(second.port, tok.access_token, 'ac_status')).toContain('game: reconnecting after a short interruption.');
    const back = await tabB2.ask(attach({ held: joined.held, say: false }), 'claudeAttached');
    expect(back).toMatchObject({ ok: true, state: 'attached', say: false });
    expect(back.held).toHaveLength(1);
    const status2 = await mcp(second.port, tok.access_token, 'ac_status');
    expect(status2).toContain('  coldworld:playerone: reconnecting');
    expect(status2).toContain('  ac1999-world:playerone: at character select');
    tabB2.state('Oldchar');
    await sleep(40);
    // With only that tab open Claude needs no account=.
    expect(await mcp(second.port, tok.access_token, 'ac_character')).toBe('from the AC1999 tab, reconnected');
    // A bridge with another secret opens neither the attachment nor Claude's token.
    const foreign = await start(eor, old, { BRIDGE_MCP_SECRET: OTHER_SECRET });
    const tabB3 = await login(foreign.port, 'ac1999-world', old, 'playerone', ['Oldchar'], 'never');
    tabB3.state('Oldchar');
    await sleep(40);
    expect(await tabB3.ask(attach({ owner: [owner.token], held: joined.held }), 'claudeAttached')).toEqual({ ok: false, reason: 'invalid', held: [], dead: [0], say: true });

    // /automation unpair in the AC1999 tab: that account leaves; the paired one keeps playing; it can't rejoin.
    const un = await tabB.ask('{"unpair":true}', 'unpaired');
    expect(un.ok).toBe(true);
    expect(await mcp(port, tok.access_token, 'ac_status')).not.toContain('ac1999-world');
    expect(await mcp(port, tok.access_token, 'ac_character')).toBe('from the end-of-retail tab');
    tabB.state('Oldchar', { revokedBefore: un.at });
    await sleep(40);
    expect(await tabB.ask(attach({ owner: [owner.token], held: joined.held }), 'claudeAttached')).toEqual({ ok: false, reason: 'unpaired', held: [], dead: [], say: true });
    // The paired tab's own switch is confirmed as its own.
    expect(await tabA.ask(attach({ owner: [owner.token] }), 'claudeAttached')).toEqual({ ok: true, state: 'own', held: [], dead: [], say: true });
    // /automation unpair in the paired tab ends the connection, and the owner token with it.
    expect((await tabA.ask('{"unpair":true}', 'unpaired')).ok).toBe(true);
    expect(await mcp(port, tok.access_token, 'ac_status')).toBe('HTTP 401');
    const third = await login(port, 'ac1999-world', old, 'playerone', ['Oldchar'], 'never');
    third.state('Oldchar');
    await sleep(40);
    expect(await third.ask(attach({ owner: [owner.token] }), 'claudeAttached')).toEqual({ ok: false, reason: 'ended', held: [], dead: [0], say: true });
  }, 30_000);

  it('a grant made before this existed: the paired tab is handed the owner token the next time Claude calls, on whichever bridge serves it', async () => {
    const eor = await fakeServer(); const old = await fakeServer(); fakes.push(eor, old);
    const first = await start(eor, old);
    const tabA = await login(first.port, 'coldworld', eor, 'PlayerOne', ['Mainchar'], 'A');
    tabA.state('Mainchar');
    const tok = await pairClaude(first.port, tabA);
    // A second bridge with the same secret stands in for "after the deploy": it never saw the grant being made.
    const second = await start(eor, old);
    const tabA2 = await login(second.port, 'coldworld', eor, 'PlayerOne', ['Mainchar'], 'A again');
    // Claude switched off in the tab: nothing is handed over.
    tabA2.ws.send(JSON.stringify({ agentState: { relay: 'off', character: 'Mainchar' } }));
    await sleep(40);
    await mcp(second.port, tok.access_token, 'ac_status');
    await sleep(40);
    expect(tabA2.owner()).toBeUndefined();
    // A tab that unpaired after the grant was made is handed nothing either.
    tabA2.state('Mainchar', { revokedBefore: Date.now() + 60_000 });
    await sleep(40);
    await mcp(second.port, tok.access_token, 'ac_status');
    await sleep(40);
    expect(tabA2.owner()).toBeUndefined();
    // Opted in: the first call hands it over, once.
    tabA2.state('Mainchar');
    await sleep(40);
    expect(await mcp(second.port, tok.access_token, 'ac_character')).toBe('A again');
    await until(() => !!tabA2.owner());
    await mcp(second.port, tok.access_token, 'ac_character');
    await sleep(40);
    expect(tabA2.frames.filter((f) => f.claudeOwner)).toHaveLength(1);
    // And it works: a tab on the other world joins with it.
    const tabB = await login(second.port, 'ac1999-world', old, 'playerone', ['Oldchar'], 'B');
    tabB.state('Oldchar');
    await sleep(40);
    expect(await tabB.ask(attach({ owner: [tabA2.owner()!.token] }), 'claudeAttached')).toMatchObject({ ok: true, state: 'attached' });
    expect(await mcp(second.port, tok.access_token, 'ac_character', { account: 'Oldchar' })).toBe('B');
  }, 30_000);

  it('a bridge without the connector says so', async () => {
    const eor = await fakeServer(); const old = await fakeServer(); fakes.push(eor, old);
    const { port } = await start(eor, old, { BRIDGE_MCP: 'off' });
    const tab = await login(port, 'coldworld', eor, null, [], 'never');
    expect(await tab.ask(attach({ owner: ['o1.x.y'] }), 'claudeAttached')).toEqual({ ok: false, reason: 'no-connector', say: true });
  });
});

// ─── the tab's side ───

class MemoryStorage {
  readonly map = new Map<string, string>();
  getItem(k: string): string | null { return this.map.get(k) ?? null; }
  setItem(k: string, v: string): void { this.map.set(k, v); }
  removeItem(k: string): void { this.map.delete(k); }
}
const BRIDGE = 'wss://bridge.example/connect';
function tabSide(storage: MemoryStorage, server: string, account: string) {
  const sent: string[] = [];
  const said: string[] = [];
  const timers: Array<{ fn: () => void; ms: number; live: boolean }> = [];
  const url = `${BRIDGE}?server=${server}`;
  const optIn = relayOptInKey(url, account);
  const a = new ClaudeAttach({
    storage, bridgeUrl: () => url, optInKey: () => optIn, send: (t) => sent.push(t), say: (t) => said.push(t),
    setTimer: (fn, ms) => { const t = { fn, ms, live: true }; timers.push(t); return t; }, clearTimer: (t) => { (t as { live: boolean }).live = false; },
  });
  /** The bridge's frame, parsed as the connection does. */
  const reply = (frame: unknown) => a.onReply(parsePairingReply(JSON.stringify(frame))!);
  return { a, sent, said, timers, optIn, reply, fire: () => { for (const t of timers.splice(0)) if (t.live) t.fn(); } };
}

describe('the tab: what it keeps, sends and says', () => {
  it('the bridge\'s frames parse; anything malformed is not an answer', () => {
    expect(parsePairingReply('{"claudeOwner":{"id":"abc","token":"o1.x.y"}}')).toEqual({ kind: 'owner', id: 'abc', token: 'o1.x.y' });
    expect(parsePairingReply('{"claudeOwner":{"id":"abc"}}')).toBeNull();
    expect(parsePairingReply('{"claudeOwner":')).toBeNull();
    expect(parsePairingReply('{"claudeAttached":{"ok":true,"state":"attached","held":["t1.a.b"],"dead":[1],"say":true}}')).toEqual({ kind: 'attached', ok: true, state: 'attached', reason: null, say: true, held: ['t1.a.b'], dead: [1] });
    expect(parsePairingReply('{"claudeAttached":{"ok":false,"reason":"allowlist","held":[],"dead":[],"say":true}}')).toEqual({ kind: 'attached', ok: false, state: null, reason: 'allowlist', say: true, held: [], dead: [] });
    // "ok" without a state the tab knows is not a success.
    expect(parsePairingReply('{"claudeAttached":{"ok":true}}')).toMatchObject({ ok: false, state: null, reason: 'invalid', held: null });
    expect(parsePairingReply('{"claudeAttached":{"ok":false,"reason":"login","say":true}}')).toMatchObject({ ok: false, reason: 'login', held: null });
    // The pairing answers are unchanged.
    expect(parsePairingReply('{"paired":{"ok":true,"message":"m"}}')).toEqual({ kind: 'paired', ok: true, message: 'm' });
    expect(parsePairingReply('{"unpaired":{"ok":true,"message":"m","at":5}}')).toEqual({ kind: 'unpaired', ok: true, message: 'm', at: 5 });
  });

  it('owner tokens are kept per bridge, whatever the server or account; attachments per tab key', () => {
    expect(ownerStoreKey('wss://bridge.example/connect?server=coldworld')).toBe(ownerStoreKey('wss://bridge.example/connect?server=ac1999-world&trace=1'));
    expect(ownerStoreKey('wss://bridge.example/connect')).not.toBe(ownerStoreKey('wss://other.example/connect'));
    expect(heldStoreKey(relayOptInKey(`${BRIDGE}?server=a`, 'PlayerOne'))).not.toBe(heldStoreKey(relayOptInKey(`${BRIDGE}?server=b`, 'PlayerOne')));
    expect(readOwners({ getItem: () => 'not json' }, 'k')).toEqual([]);
    expect(readOwners({ getItem: () => '[{"id":1}]' }, 'k')).toEqual([]);
    expect(readHeld({ getItem: () => '{"a":1}' }, 'k')).toEqual([]);
    expect(readHeld({ getItem: () => { throw new Error('blocked'); } }, 'k')).toEqual([]);
  });

  it('paired in one tab, `/automation claude on` in another: the frame carries the owner token, and the line waits for the bridge', () => {
    const storage = new MemoryStorage();
    const home = tabSide(storage, 'coldworld', 'PlayerOne');
    const other = tabSide(storage, 'ac1999-world', 'playerone');
    // The paired tab is handed the token: stored, nothing said.
    expect(home.reply({ claudeOwner: { id: 'g1', token: 'o1.one.x' } })).toBe(true);
    expect(home.said).toEqual([]);
    expect(readOwners(storage, ownerStoreKey(BRIDGE))).toEqual([{ id: 'g1', token: 'o1.one.x', homes: [home.optIn] }]);
    // A fresh one for the same connection replaces it.
    home.reply({ claudeOwner: { id: 'g1', token: 'o1.two.x' } });
    expect(readOwners(storage, ownerStoreKey(BRIDGE))).toHaveLength(1);

    other.a.ask();
    expect(other.sent).toEqual([JSON.stringify({ claudeAttach: { owner: ['o1.two.x'], held: [], say: true } })]);
    expect(other.said).toEqual([]); // no success line until the bridge confirms
    expect(other.timers[0].ms).toBe(ATTACH_ANSWER_MS);
    expect(other.reply({ claudeAttached: { ok: true, state: 'attached', held: ['t1.held.x'], dead: [], say: true } })).toBe(true);
    expect(other.said).toEqual([attachLine({ ok: true, state: 'attached' })]);
    expect(other.said[0]).toMatch(/^Your AI can play this tab now: it joined the connection paired from this browser/);
    expect(readHeld(storage, other.optIn)).toEqual(['t1.held.x']);
    other.fire();
    expect(other.said).toHaveLength(1); // answered: no "no answer" line afterwards

    // A reconnect presents the attachment and says nothing, whatever comes back.
    other.a.present();
    expect(other.sent[1]).toBe(JSON.stringify({ claudeAttach: { owner: [], held: ['t1.held.x'], say: false } }));
    other.reply({ claudeAttached: { ok: true, state: 'attached', held: ['t1.fresh.x'], dead: [], say: false } });
    expect(readHeld(storage, other.optIn)).toEqual(['t1.fresh.x']);
    other.reply({ claudeAttached: { ok: false, reason: 'ended', held: [], dead: [], say: false } });
    expect(readHeld(storage, other.optIn)).toEqual([]);
    expect(other.said).toHaveLength(1);
    // The paired tab has no attachments: its connects send nothing.
    home.a.present();
    expect(home.sent).toEqual([]);
    // The paired tab's own switch: confirmed with the line it always had.
    home.a.ask();
    home.reply({ claudeAttached: { ok: true, state: 'own', held: [], dead: [], say: true } });
    expect(home.said).toEqual([pairingLine({ kind: 'switch', on: true })]);
  });

  it('nothing to present, a refusal, or silence: each says plainly what happened and the one thing to type', () => {
    const storage = new MemoryStorage();
    const tab = tabSide(storage, 'ac1999-world', 'playerone');
    // Paired in another browser, or before this existed: nothing is sent, and the line doesn't claim Claude is connected.
    tab.a.ask();
    expect(tab.sent).toEqual([]);
    expect(tab.said[0]).toMatch(/This browser has no AI connection on record to add the tab to\./);
    expect(tab.said[0]).toMatch(/reconnect the webAC connector in your AI app, then type the code it shows here: \/automation pair ABC-123$/);
    expect(tab.said[0]).not.toMatch(/can play this/);

    tabSide(storage, 'coldworld', 'PlayerOne').reply({ claudeOwner: { id: 'g1', token: 'o1.one.x' } });
    const refusals: Array<[string, RegExp]> = [
      ['allowlist', /could not join your AI connection: AI play is not open to this account yet\.$/],
      ['unpaired', /this account was disconnected with \/automation unpair\. To connect it again, reconnect the webAC connector/],
      ['no-character', /Enter the world with the character it should play, then type \/automation ai on again\.$/],
      ['full', /at most 8 accounts/],
      ['no-connector', /this server has no AI connector/],
      ['login', /log in first/],
    ];
    for (const [reason, line] of refusals) {
      tab.said.length = 0;
      tab.a.ask();
      tab.reply({ claudeAttached: { ok: false, reason, held: [], dead: [], say: true } });
      expect(tab.said).toHaveLength(1);
      expect(tab.said[0]).toMatch(line);
      expect(tab.said[0]).toMatch(/^AI play is switched on here, but this tab could not join/);
      expect(readOwners(storage, ownerStoreKey(BRIDGE))).toHaveLength(1); // a refusal that may pass later keeps the token
    }
    // The bridge never answers (an old bridge mid-drain): said so, not a success.
    tab.said.length = 0;
    tab.a.ask();
    tab.fire();
    expect(tab.said).toEqual([attachLine({ timeout: true })]);
    expect(tab.said[0]).toMatch(/not confirmed on your AI connection/);
    // A dead token (the connection ended): the line says to pair again, and the browser forgets it.
    tab.said.length = 0;
    tab.a.ask();
    tab.reply({ claudeAttached: { ok: false, reason: 'ended', held: [], dead: [0], say: true } });
    expect(tab.said[0]).toMatch(/the connection paired from this browser has ended\. To connect, reconnect the webAC connector/);
    expect(readOwners(storage, ownerStoreKey(BRIDGE))).toEqual([]);
  });

  it('/automation unpair: the added tab forgets its attachment and keeps the connection; the paired tab\'s unpair forgets the connection', () => {
    const storage = new MemoryStorage();
    const home = tabSide(storage, 'coldworld', 'PlayerOne');
    const other = tabSide(storage, 'ac1999-world', 'playerone');
    home.reply({ claudeOwner: { id: 'g1', token: 'o1.one.x' } });
    other.a.ask();
    other.reply({ claudeAttached: { ok: true, state: 'attached', held: ['t1.held.x'], dead: [], say: true } });
    // The unpair answer still gets its own line (false: not the attach flow's).
    expect(other.reply({ unpaired: { ok: true, message: 'every Claude connection for this account is revoked', at: 9 } })).toBe(false);
    expect(readHeld(storage, other.optIn)).toEqual([]);
    expect(readOwners(storage, ownerStoreKey(BRIDGE))).toHaveLength(1);
    expect(home.reply({ unpaired: { ok: false, message: 'log in first' } })).toBe(false);
    expect(readOwners(storage, ownerStoreKey(BRIDGE))).toHaveLength(1); // a failed unpair forgets nothing
    home.reply({ unpaired: { ok: true, message: 'm', at: 10 } });
    expect(readOwners(storage, ownerStoreKey(BRIDGE))).toEqual([]);
    expect(home.reply({ paired: { ok: true, message: 'is paired (Claude)' } })).toBe(false);
  });

  it('`/automation claude` says Claude can play only once the bridge confirmed it for this tab, not on the opt-in alone', () => {
    const storage = new MemoryStorage();
    const home = tabSide(storage, 'coldworld', 'PlayerOne');
    const other = tabSide(storage, 'ac1999-world', 'playerone');
    // Switched on, nothing confirmed (the owner's case: a tab on a server the connection doesn't cover).
    expect(other.a.confirmed).toBeNull();
    expect(claudeStatusLine(other.a.confirmed)).toMatch(/^AI play is switched on in this tab, but the bridge has not confirmed an AI connection for this account on this server\./);
    expect(claudeStatusLine(null)).toMatch(/\/automation ai on checks now/);
    expect(claudeStatusLine(null)).not.toMatch(/can play/);
    // A pairing code accepted is not yet a connection (the page's approval and Claude's exchange come after).
    home.reply({ paired: { ok: true, message: 'is paired (Claude)' } });
    expect(home.a.confirmed).toBeNull();
    // The bridge hands the owner token only to a connection's own tab: confirmed.
    home.reply({ claudeOwner: { id: 'g1', token: 'o1.one.x' } });
    expect(home.a.confirmed).toBe('own');
    expect(claudeStatusLine(home.a.confirmed)).toBe(pairingLine({ kind: 'status', on: true }));
    // The other tab joins: confirmed as attached, with its own line.
    other.a.ask();
    other.reply({ claudeAttached: { ok: true, state: 'attached', held: ['t1.h.x'], dead: [], say: true } });
    expect(other.a.confirmed).toBe('attached');
    expect(claudeStatusLine(other.a.confirmed)).toMatch(/^Your AI can play this tab: it is on the connection paired from this browser\./);
    // A reconnect starts unconfirmed until the bridge takes the attachment back; a refusal there leaves it unconfirmed.
    other.a.newSession();
    expect(other.a.confirmed).toBeNull();
    other.a.present();
    other.reply({ claudeAttached: { ok: true, state: 'attached', held: ['t1.h2.x'], dead: [], say: false } });
    expect(other.a.confirmed).toBe('attached');
    other.reply({ claudeAttached: { ok: false, reason: 'ended', held: [], dead: [], say: false } });
    expect(other.a.confirmed).toBeNull();
    // A bridge that couldn't judge (no connector, not logged in: no `held`) changes nothing; nor does a refusal for a connection's own tab.
    other.reply({ claudeAttached: { ok: true, state: 'attached', held: ['t1.h3.x'], dead: [], say: false } });
    other.reply({ claudeAttached: { ok: false, reason: 'login', say: false } });
    expect(other.a.confirmed).toBe('attached');
    home.reply({ claudeAttached: { ok: false, reason: 'full', held: [], dead: [], say: true } });
    expect(home.a.confirmed).toBe('own');
    home.reply({ claudeAttached: { ok: true, state: 'own', held: [], dead: [], say: true } });
    expect(home.a.confirmed).toBe('own');
    // Unpaired: nothing is confirmed any more.
    home.reply({ unpaired: { ok: true, message: 'm', at: 3 } });
    other.reply({ unpaired: { ok: true, message: 'm', at: 4 } });
    expect([home.a.confirmed, other.a.confirmed]).toEqual([null, null]);
    // Switched off keeps the line it had.
    expect(pairingLine({ kind: 'status', on: false })).toMatch(/^No AI is connected to this tab\./);
  });

  it('one code typed in two tabs: the connection is forgotten only when both have unpaired; the commands are unchanged', () => {
    const storage = new MemoryStorage();
    const a = tabSide(storage, 'coldworld', 'PlayerOne');
    const b = tabSide(storage, 'coldworld', 'Alt');
    a.reply({ claudeOwner: { id: 'g1', token: 'o1.a.x' } });
    b.reply({ claudeOwner: { id: 'g1', token: 'o1.b.x' } });
    expect(readOwners(storage, ownerStoreKey(BRIDGE))).toEqual([{ id: 'g1', token: 'o1.b.x', homes: [a.optIn, b.optIn] }]);
    a.reply({ unpaired: { ok: true, message: 'm', at: 1 } });
    expect(readOwners(storage, ownerStoreKey(BRIDGE))).toEqual([{ id: 'g1', token: 'o1.b.x', homes: [b.optIn] }]);
    b.reply({ unpaired: { ok: true, message: 'm', at: 2 } });
    expect(readOwners(storage, ownerStoreKey(BRIDGE))).toEqual([]);
    // A browser remembers a few connections, newest first.
    for (let i = 0; i < 6; i++) a.reply({ claudeOwner: { id: `g${i}`, token: `o1.${i}.x` } });
    expect(readOwners(storage, ownerStoreKey(BRIDGE)).map((r) => r.id)).toEqual(['g5', 'g4', 'g3', 'g2']);
    expect(parsePairingCommand('/automation claude on')).toEqual({ kind: 'switch', on: true });
    expect(parsePairingCommand('/automation claude off')).toEqual({ kind: 'switch', on: false });
    expect(pairingLine({ kind: 'switch', on: false })).toMatch(/^AI play is switched off in this browser/);
  });
});
