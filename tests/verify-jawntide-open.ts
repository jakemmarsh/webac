/**
 * COMPAT.jawntide-open (2026-12-18) — JawnTide is playable again, as a world
 * with a per-address rule (two accounts logged in per person), meant for
 * per-session egress at two sessions per address.
 *
 * From the old Railway address every webAC login there was booted, so it was
 * refused as a VPN block (COMPAT.jawntide-vpn-block). From the AWS address,
 * tools/probe-world-access.ts --only JawnTide --recheck-blocked made a fresh
 * account and character and stayed in the world unbooted. The probe still
 * printed BLOCKED, because its one pattern matched the words of the world's
 * welcome notice ("No VPNs or proxies"): a rules notice is not a refusal
 * (tools/lib/world-access-classify.ts).
 *
 * World data only: the entry rides the same shared paths in every era
 * (serverDirectory.buildDirectory, egress.ts, the client's World), and the
 * other worlds' entries are pinned unchanged here.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect, afterAll } from 'vitest';
import {
  compatFor, SERVER_COMPAT, JAWNTIDE_COMPAT, DREAMWEAVE_COMPAT, AC1999_PUBLIC_COMPAT,
} from '../services/ws-tcp-bridge/src/serverCompat';
import { buildDirectory } from '../services/ws-tcp-bridge/src/serverDirectory';
import type { ServerEntry } from '../services/ws-tcp-bridge/src/serverList';
import { parseEgressServers, resolveBridgeConfig, type EgressConfig } from '../services/ws-tcp-bridge/src/bridgeUtil';
import { EgressManager, StaticEgressProvider } from '../services/ws-tcp-bridge/src/egress';
import { serverIpCapCloseReason, CLOSE_IP_CAP, CLOSE_WORLD_FULL, CLOSE_WORLD_FULL_REASON } from '../services/ws-tcp-bridge/src/server';
import { bridgeRefusalFromClose, bridgeRefusalPerAddress } from '../packages/network/src/BridgeRefusal';
import { bridgeRefusalNotice, netErrorNotice } from '../packages/renderer/src/ui/ConnectionNotices';
import {
  worldFromEntry, perIpCharacterLimit, loginFailureText, perIpServerFullText, LOGON_FAILED_HINT, type World,
} from '../packages/renderer/src/launcher/worldDirectory';
import { REFUSAL_PATTERN, classifyServerText, classifyWorldAccess } from '../tools/lib/world-access-classify';

const JT_ID = '19c05a84-551c-428e-859e-9ea2fd06592e';
const DW_ID = '1f069f0d-1b2a-421b-a723-297486a82cd7';
const CONQUEST_ID = '2d7bfb40-7726-4951-b65f-b4948807e602';
const ACHARD_ID = '9d17ce44-7db5-40c1-b7bb-a01c9de21d00';
const entry = (id: string, name: string): ServerEntry => ({ id, name, emu: 'ACE', host: `${name.toLowerCase()}.example`, port: 9000, source: 'list' });
const JT_ENTRY = entry(JT_ID, 'JawnTide');
const COLDEVE_ENTRY = entry('a94b42cb-898c-4209-9246-82d21211aac1', 'Coldeve');

/** The launcher's World for a bridge row, through the JSON GET /servers sends. */
function worldOf(e: ServerEntry, egressWorlds?: Set<string>): World {
  const row = buildDirectory([e], new Map(), new Map(), { now: 0, egressWorlds })[0];
  const w = worldFromEntry(JSON.parse(JSON.stringify(row)));
  expect(w).not.toBeNull();
  return w!;
}

describe('COMPAT.jawntide-open — the compat entry', () => {
  it('JawnTide is enterable with a two-sessions-per-address rule and no account cap', () => {
    expect(compatFor(JT_ID, 'ACE')).toBe(JAWNTIDE_COMPAT);
    expect(compatFor(JT_ID.toUpperCase(), 'ACE')).toBe(JAWNTIDE_COMPAT);
    expect(JAWNTIDE_COMPAT).toEqual({
      compat: 'ok', warning: 'Only two webAC players can be on this world at a time.',
      perIpLimits: { accounts: 0, sessions: 2 },
    });
    expect(JAWNTIDE_COMPAT.compat).not.toBe('incompatible');
    expect(JAWNTIDE_COMPAT.reason).toBeUndefined();
    // End of retail: no era or registration on the entry.
    expect(JAWNTIDE_COMPAT.era).toBeUndefined();
    expect(JAWNTIDE_COMPAT.registration).toBeUndefined();
  });

  it('Conquest and AChard reopened the same day with no rule (COMPAT.conquest-achard-open); DreamWeave and AC1999 keep their rules', () => {
    expect(compatFor(CONQUEST_ID, 'ACE')).toEqual({ compat: 'ok' });
    expect(compatFor(ACHARD_ID.toUpperCase(), 'ACE')).toEqual({ compat: 'ok' });
    expect(Object.values(SERVER_COMPAT.byId).filter((c) => c.compat === 'incompatible')).toHaveLength(0);
    expect(DREAMWEAVE_COMPAT.perIpLimits).toEqual({ accounts: 0, sessions: 0, characters: 1 });
    expect(AC1999_PUBLIC_COMPAT.perIpLimits).toEqual({ accounts: 2, sessions: 2 });
  });
});

describe('COMPAT.jawntide-open — its /servers row and what the launcher reads', () => {
  it('on the shared address: enterable, with the rule and the warning', () => {
    const rows = buildDirectory([JT_ENTRY, entry(CONQUEST_ID, 'Conquest'), entry(ACHARD_ID, 'AChard'), COLDEVE_ENTRY], new Map(), new Map(), { now: 0 });
    const byName = Object.fromEntries(rows.map((r) => [r.name, r]));
    expect(byName.JawnTide).toMatchObject({
      compat: 'ok', compatReason: null, compatWarning: 'Only two webAC players can be on this world at a time.',
      perIpLimits: { accounts: 0, sessions: 2 }, era: null,
    });
    for (const n of ['Conquest', 'AChard']) expect(byName[n]).toMatchObject({ compat: 'ok', compatNote: null, compatReason: null, compatWarning: null, perIpLimits: null });
    expect(byName.Coldeve).toMatchObject({ compat: 'ok', compatWarning: null, perIpLimits: null });

    const jt = worldOf(JT_ENTRY);
    expect(jt.compat).toBe('ok');
    expect(jt.perIpLimits).toEqual({ accounts: 0, sessions: 2 });
    expect(perIpCharacterLimit(jt)).toBe(0);
    // A ServerFull there reads as the shared session rule; a refused logon keeps its usual reading (no account cap).
    const full = netErrorNotice('ID_ConnectionError_ServerFull');
    expect(loginFailureText(full, jt, false)).toBe(`${full.text}\n\n${perIpServerFullText({ accounts: 0, sessions: 2 })}`);
    const logonFailed = netErrorNotice('ID_ConnectionError_ClientLogOnFailed');
    expect(loginFailureText(logonFailed, jt, false)).toBe(loginFailureText(logonFailed, worldOf(COLDEVE_ENTRY), false));
    expect(loginFailureText(logonFailed, jt, false)).toContain(LOGON_FAILED_HINT);
  });

  it('on per-session egress: the shared warning and limits go, as for DreamWeave', () => {
    const jt = worldOf(JT_ENTRY, new Set([JT_ID]));
    expect(jt.compat).toBe('ok');
    expect(jt.perIpLimits).toBeNull();
    expect(jt.compatWarning ?? null).toBeNull();
    const full = netErrorNotice('ID_ConnectionError_ServerFull');
    expect(loginFailureText(full, jt, false)).toBe(loginFailureText(full, worldOf(COLDEVE_ENTRY), false));
    // Another world's egress listing doesn't touch JawnTide's row.
    expect(worldOf(JT_ENTRY, new Set([DW_ID])).perIpLimits).toEqual({ accounts: 0, sessions: 2 });
  });
});

describe('COMPAT.jawntide-open — the BRIDGE_EGRESS_SERVERS entry `<server id>:2`', () => {
  const tmpDirs: string[] = [];
  afterAll(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

  it('parses beside the worlds already there: two sessions per address, no account rule', () => {
    const raw = `ac1999:2:2:2,${DW_ID}:1,${JT_ID}:2`;
    const worlds = parseEgressServers(raw);
    expect(worlds.get(JT_ID)).toEqual({ key: JT_ID, sessionsPerAddress: 2, newAccountsPerRealIp: null, accountsPerAddress: null });
    expect(worlds.get(DW_ID)?.sessionsPerAddress).toBe(1);
    expect(worlds.get('ac1999')).toEqual({ key: 'ac1999', sessionsPerAddress: 2, newAccountsPerRealIp: 2, accountsPerAddress: 2 });
    // The router keys a listed world by its server id, lower-cased.
    expect(parseEgressServers(`${JT_ID.toUpperCase()}:2`).has(JT_ID)).toBe(true);
    expect(resolveBridgeConfig([], { BRIDGE_SERVERS_URL: 'none', BRIDGE_EGRESS_SERVERS: raw }).egress?.worlds.has(JT_ID)).toBe(true);
  });

  it('two sessions per real address, a third refused as the server\'s rule; 3 slots carry 6, the 7th finds the world full', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acjs-jawntide-'));
    tmpDirs.push(dir);
    const slots = ['10.0.0.1', '10.0.0.2', '10.0.0.3'];
    const config: EgressConfig = { worlds: parseEgressServers(`${DW_ID}:1,${JT_ID}:2`), provider: 'static', dir, slots, graceMs: 120_000 };
    const m = new EgressManager({ config, provider: new StaticEgressProvider(slots), now: () => Date.now(), timers: false, log: () => {} });
    await m.start();
    // One person: two game windows, each on its own address; the third is their own cap.
    const a = await m.acquire(JT_ID, '203.0.113.9');
    const b = await m.acquire(JT_ID, '203.0.113.9');
    expect(a.ok && b.ok).toBe(true);
    const third = await m.acquire(JT_ID, '203.0.113.9');
    expect(third).toMatchObject({ ok: false, refusal: 'ip_cap', perAddress: 2 });
    // The close the page gets, and the text it shows: this server's rule, with its number.
    const reason = serverIpCapCloseReason(2);
    expect(bridgeRefusalFromClose(CLOSE_IP_CAP, reason)).toBe('server_ip_cap');
    expect(bridgeRefusalNotice('server_ip_cap', bridgeRefusalPerAddress(CLOSE_IP_CAP, reason)).text)
      .toBe('This server lets two game windows in per network, and yours already has two on it. Close one of your other webAC tabs on this server, then try again.');
    // Strangers: four more fill the three addresses at two each; the next finds no slot.
    for (const ip of ['198.51.100.1', '198.51.100.2', '198.51.100.3', '198.51.100.4']) expect((await m.acquire(JT_ID, ip)).ok).toBe(true);
    expect(await m.acquire(JT_ID, '198.51.100.5')).toMatchObject({ ok: false, refusal: 'full' });
    expect(bridgeRefusalFromClose(CLOSE_WORLD_FULL, CLOSE_WORLD_FULL_REASON)).toBe('world_full');
    expect(bridgeRefusalNotice('world_full').text).toBe('This server is full for webAC players right now. Try again in a few minutes.');
    // Slots count each world on its own: DreamWeave still gets its one per address.
    expect((await m.acquire(DW_ID, '198.51.100.5')).ok).toBe(true);
    await m.stop();
  });
});

describe('COMPAT.jawntide-open — the probe tells a rules notice from a refusal', () => {
  // JawnTide's login popup and chat line (2026-12-18), with the probe's character in the world unbooted.
  const JAWNTIDE_POPUP = 'Welcome to JawnTide! Max 2 accounts per person logged in at a time. No VPNs or proxies. Join our Discord';
  const JAWNTIDE_CHAT = 'Max 3 accounts per person logged in at a time. No VPNs or proxies.';
  // serverCompat.ts: Conquest's chat line in the world, AChard's boot at login.
  const CONQUEST_CHAT = 'VPN/Proxy connections are not permitted on this server. Please disconnect from your VPN and try again.';
  const ACHARD_BOOT = "You have been booted from Asheron's Call Connections from VPN / proxy disallowed by server policy.";

  it('JawnTide\'s notice is a rule, not a block', () => {
    expect(classifyServerText(JAWNTIDE_POPUP)).toBe('rules-notice');
    expect(classifyServerText(JAWNTIDE_CHAT)).toBe('rules-notice');
    expect(REFUSAL_PATTERN.test(JAWNTIDE_POPUP)).toBe(false);
    const verdict = classifyWorldAccess(['Welcome to Asheron\'s Call!', JAWNTIDE_POPUP, JAWNTIDE_CHAT]);
    expect(verdict.blocked).toBe(false);
    expect(verdict.rules).toEqual([JAWNTIDE_POPUP, JAWNTIDE_CHAT]);
    expect(verdict.refusals).toEqual([]);
  });

  it('Conquest\'s chat refusal and AChard\'s boot are blocks', () => {
    expect(classifyServerText(CONQUEST_CHAT)).toBe('refusal');
    expect(classifyServerText(ACHARD_BOOT)).toBe('refusal');
    expect(classifyWorldAccess(['You have entered the world.', CONQUEST_CHAT])).toMatchObject({ blocked: true, refusals: [CONQUEST_CHAT] });
    // AChard's boot reaches the probe as the client's failure text, too.
    expect(classifyWorldAccess([], ACHARD_BOOT).blocked).toBe(true);
    expect(classifyWorldAccess([ACHARD_BOOT]).blocked).toBe(true);
    // A refusal beside a rules notice is still a block.
    expect(classifyWorldAccess([JAWNTIDE_POPUP, ACHARD_BOOT]).blocked).toBe(true);
  });

  it('ordinary server text and failures are neither', () => {
    for (const s of ['Welcome to Asheron\'s Call!', 'You have entered the Holtburg channel.', 'The server is going down for maintenance in 10 minutes.']) {
      expect(classifyServerText(s)).toBe('other');
    }
    expect(classifyWorldAccess([], 'no world entry within 90 s').blocked).toBe(false);
    expect(classifyWorldAccess([], 'Client timed out the connection').blocked).toBe(false);
    expect(classifyWorldAccess([]).blocked).toBe(false);
    // Per-address caps as servers word a refusal.
    expect(classifyServerText('Too many connections from your address.')).toBe('refusal');
  });
});
