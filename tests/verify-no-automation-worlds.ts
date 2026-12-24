/**
 * POLICY.no-automation-worlds (2026-12-21) — some community servers forbid botting / macroing (Levistras lists
 * itself as "A 100% Botting-Free PvE Server!"). On those, what ACTS for the player is off for every account
 * and what only SHOWS INFORMATION stays (Jake, 2026-12-21):
 *
 * - the list and its env override (serverCompat.ts NO_AUTOMATION_WORLDS, BRIDGE_NO_AUTOMATION_SERVERS);
 * - the bridge's `routines` answer (no token, the policy and its line, what the lists would have offered),
 *   the /routines store's refusal, the Claude connector's pairing, attach and tool-call refusals, ac_status;
 * - the launcher row's chip and note;
 * - the page: the answer's events, the holder, the act / inform classification of every plugin command,
 *   setting, option, hotkey and agent-API method, and the real GameUI across world changes: every
 *   information window still opens and draws, every acting path is closed, a running macro stops;
 * - UtilityBelt's and Mag-Tools' runtimes and VCS's actions: nothing acts, everything else runs;
 * - telemetry: `automation_offered.policy`, whitelisted on the bridge.
 *
 * An unlisted world's answers, rows, events, telemetry and plugin behaviour are pinned as they were. Every era
 * shares this code; the plugin layer's own era default (off for AC1999) is untouched, pinned below.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as dgram from 'dgram';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { WebSocket } from 'ws';
import { resolveBridgeConfig, type BridgeConfig } from '../services/ws-tcp-bridge/src/bridgeUtil';
import { createBridgeServer, type BridgeServer } from '../services/ws-tcp-bridge/src/server';
import {
  LEVISTRAS_COMPAT, NO_AUTOMATION_CONNECTOR_LINE, NO_AUTOMATION_LAUNCHER_LINE, NO_AUTOMATION_NOTE, NO_AUTOMATION_PAGE_LINE,
  NO_AUTOMATION_POLICY, NO_AUTOMATION_REASON, NO_AUTOMATION_WORLDS, compatFor, parseNoAutomationServers, serverOfAccountKey,
} from '../services/ws-tcp-bridge/src/serverCompat';
import { buildDirectory } from '../services/ws-tcp-bridge/src/serverDirectory';
import type { ServerEntry } from '../services/ws-tcp-bridge/src/serverList';
import { sanitizeClientAutomation } from '../services/ws-tcp-bridge/src/clientAutomation';
import { parseRoutinesGrant, routinesAnswerEvents } from '../packages/network/src/ClientConnection';
import {
  MT_INFORM_VERBS, NO_AUTOMATION_LINE, ServerAutomationPolicy, UB_INFORM_VERBS, gateAgentSurface, isPluginChatCommand, mtCommandActs,
  mtOptionActs, pluginCommandActs, policyLine, ubCommandActs, ubSettingActs,
} from '../packages/renderer/src/agent/ServerAutomationPolicy';
import { UbRuntime, type UbHost } from '../packages/renderer/src/agent/ub/ubCommands';
import { UbStore, UB_SETTING_DEFAULTS } from '../packages/renderer/src/agent/ub/ubSettings';
import { QuestTracker } from '../packages/renderer/src/agent/questTracker';
import { MagToolsRuntime, type MagToolsExtras } from '../packages/renderer/src/agent/magtools/magToolsRuntime';
import { mtOptionWired } from '../packages/renderer/src/agent/magtools/mtWired';
import { VcsActions } from '../packages/renderer/src/ui/automation/VcsWindow';
import { UB_MAIN_BUTTONS } from '../packages/renderer/src/ui/automation/UbMainWindow';
import { UB_TOGGLE_HOTKEYS } from '../packages/renderer/src/ui/automation/VhsWindow';
import { ChatMessageType, MT_OPTIONS } from '../packages/shared/src/index';
import { attachLine } from '../packages/renderer/src/agent/claudePairing';
import { AutomationReporter, type AutomationEvent } from '../packages/renderer/src/telemetry/AutomationReporter';
import { worldFromEntry } from '../packages/renderer/src/launcher/worldDirectory';
import { formatStatus } from '../tools/ac-agent/tools';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';
import { eraProfile } from '../packages/renderer/src/era/EraProfiles.js';
import { eraClientRules } from '../packages/renderer/src/era/EraFeatures.js';
import { DECAL_PLUGINS_OPTION_KEY, decalPluginsStoreKey } from '../packages/renderer/src/ui/automation/DecalPlugins.js';
import { emptyRoutineDoc } from '../packages/shared/src/routines/index.js';
import type { VTankSource } from '../packages/renderer/src/ui/automation/VTankWindow.js';

const LEVISTRAS_ID = '689438de-0109-4a01-9d2b-d47c0b2bc0e9';
const COLDEVE_ID = 'a94b42cb-898c-4209-9246-82d21211aac1';
const entry = (id: string, name: string): ServerEntry => ({ id, name, emu: 'ACE', host: `${name.toLowerCase()}.example`, port: 9000, source: 'list' });

describe('the list (serverCompat.NO_AUTOMATION_WORLDS) and BRIDGE_NO_AUTOMATION_SERVERS', () => {
  it('Levistras is listed, with its operators\' own words and the date they were read', () => {
    expect(Object.keys(NO_AUTOMATION_WORLDS)).toEqual([LEVISTRAS_ID]);
    const w = NO_AUTOMATION_WORLDS[LEVISTRAS_ID];
    expect(w.name).toBe('Levistras');
    expect(w.evidence).toMatch(/100% Botting-Free/);
    expect(w.date).toBe('2026-12-21');
    for (const e of Object.values(NO_AUTOMATION_WORLDS)) { expect(e.evidence.length).toBeGreaterThan(20); expect(e.date).toMatch(/^\d{4}-\d{2}-\d{2}$/); }
    // Its per-address entry is its own, untouched.
    expect(compatFor(LEVISTRAS_ID, 'ACE')).toBe(LEVISTRAS_COMPAT);
    expect(LEVISTRAS_COMPAT).toEqual({ compat: 'ok', warning: 'Only three webAC players can be on this world at a time.', perIpLimits: { accounts: 0, sessions: 3 } });
  });

  it('unset: the committed list; an id adds a world, -id takes a committed one off; case and spaces don\'t matter', () => {
    expect([...parseNoAutomationServers(undefined)]).toEqual([LEVISTRAS_ID]);
    expect([...parseNoAutomationServers('')]).toEqual([LEVISTRAS_ID]);
    expect([...parseNoAutomationServers(` ${COLDEVE_ID.toUpperCase()} , local-eor`)].sort()).toEqual([LEVISTRAS_ID, COLDEVE_ID, 'local-eor'].sort());
    expect([...parseNoAutomationServers(`-${LEVISTRAS_ID.toUpperCase()}`)]).toEqual([]);
    expect([...parseNoAutomationServers(`-${LEVISTRAS_ID},local-eor`)]).toEqual(['local-eor']);
    // The bridge's config reads it.
    const cfg = (env: Record<string, string>) => resolveBridgeConfig(['0', '127.0.0.1', '9000', '9001'], { BRIDGE_SERVERS_URL: 'none', BRIDGE_SERVERS_CACHE: 'none', ...env });
    expect([...cfg({}).noAutomationServers!]).toEqual([LEVISTRAS_ID]);
    expect(cfg({ BRIDGE_NO_AUTOMATION_SERVERS: `-${LEVISTRAS_ID}` }).noAutomationServers!.size).toBe(0);
    expect(cfg({ BRIDGE_NO_AUTOMATION_SERVERS: 'ac1999' }).noAutomationServers!.has('ac1999')).toBe(true);
    expect(serverOfAccountKey(`${LEVISTRAS_ID}:someone`)).toBe(LEVISTRAS_ID);
    expect(serverOfAccountKey('Local-EoR:a:b')).toBe('local-eor:a');
  });

  it('the dev worlds and every other id are not on it', () => {
    const set = parseNoAutomationServers(undefined);
    for (const id of ['local-eor', 'local-ac1999', 'ac1999-local', 'pinned', 'ac1999', COLDEVE_ID]) expect(set.has(id), id).toBe(false);
  });
});

describe('the launcher row (GET /servers)', () => {
  const rows = (noAutomation?: ReadonlySet<string>, egressWorlds?: Set<string>) =>
    Object.fromEntries(buildDirectory([entry(LEVISTRAS_ID, 'Levistras'), entry(COLDEVE_ID, 'Coldeve')], new Map(), new Map(), { now: 0, noAutomation, egressWorlds }).map((r) => [r.name, r]));

  it('a listed world carries the chip; its per-address warning keeps the note\'s two lines', () => {
    const r = rows(parseNoAutomationServers(undefined));
    expect(r.Levistras.automation).toEqual({ policy: 'no-automation', note: 'No automation' });
    expect(r.Levistras.compatWarning).toBe('Only three webAC players can be on this world at a time.');
    expect(r.Levistras.compat).toBe('ok');
    const w = worldFromEntry(JSON.parse(JSON.stringify(r.Levistras)))!;
    expect(w.noAutomationNote).toBe(NO_AUTOMATION_NOTE);
  });

  it('with no other warning (an egress world, or a world with none) the note is the full line', () => {
    const egress = rows(parseNoAutomationServers(undefined), new Set([LEVISTRAS_ID]));
    expect(egress.Levistras.compatWarning).toBe(NO_AUTOMATION_LAUNCHER_LINE);
    expect(egress.Levistras.automation).toEqual({ policy: 'no-automation', note: 'No automation' });
    const added = rows(parseNoAutomationServers(COLDEVE_ID));
    expect(added.Coldeve.compatWarning).toBe('No macros or AI tools here; information tools still work.');
    // No longer than the notes the details box already fits in two lines.
    expect(NO_AUTOMATION_LAUNCHER_LINE.length).toBeLessThanOrEqual('Register on the Reefcull website first (lower-case names only).'.length);
  });

  it('an unlisted world\'s row is exactly as it was: no field, no note', () => {
    const before = rows();
    const after = rows(parseNoAutomationServers(undefined));
    expect(JSON.stringify(after.Coldeve)).toBe(JSON.stringify(before.Coldeve));
    expect('automation' in after.Coldeve).toBe(false);
    expect('automation' in before.Levistras).toBe(false);
    const w = worldFromEntry(JSON.parse(JSON.stringify(after.Coldeve)))!;
    expect('noAutomationNote' in w).toBe(false);
    // The policy removed by the operator's env: Levistras's row is as before too.
    expect(JSON.stringify(rows(parseNoAutomationServers(`-${LEVISTRAS_ID}`)).Levistras)).toBe(JSON.stringify(before.Levistras));
    // A junk note from a bridge never reaches the launcher.
    expect(worldFromEntry({ id: 'x', automation: { note: '<b>x</b>'.repeat(9) } })!.noAutomationNote).toBeUndefined();
  });
});

// ─── The bridge, end to end against a fake UDP game server (a pinned bridge: its world is `local-eor`) ───

function str16(s: string): Buffer {
  const b = Buffer.from(s, 'latin1');
  const out = Buffer.alloc(2 + b.length + ((4 - ((2 + b.length) % 4)) % 4));
  out.writeUInt16LE(b.length, 0);
  b.copy(out, 2);
  return out;
}
const u32 = (v: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0, 0); return b; };
function characterListPacket(account: string, names: string[]): Buffer {
  const body = Buffer.concat([
    u32(0xf658), u32(0), u32(names.length),
    ...names.flatMap((n, i) => [u32(0x50000001 + i), str16(n), u32(0)]),
    u32(0), u32(11), str16(account), u32(1), u32(1),
  ]);
  const frag = Buffer.concat([u32(7), u32(0x80000001), Buffer.from([1, 0]), Buffer.alloc(2), Buffer.alloc(4), body]);
  frag.writeUInt16LE(frag.length, 10);
  const head = Buffer.alloc(20);
  head.writeUInt32LE(3, 0);
  head.writeUInt32LE(0x4 | 0x4000, 4);
  return Buffer.concat([head, u32(2), frag]);
}
const silent = () => {};
function config(env: Record<string, string>, port: number): BridgeConfig {
  const c = resolveBridgeConfig(['0', '127.0.0.1', String(port), String(port + 1)], { BRIDGE_SERVERS_URL: 'none', BRIDGE_SERVERS_CACHE: 'none', ...env });
  c.wsPort = 0;
  return c;
}
function open(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => { const ws = new WebSocket(url); ws.once('open', () => resolve(ws)); ws.once('error', reject); });
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function textReply(ws: WebSocket, text: string): Promise<any> {
  return new Promise((resolve) => {
    const on = (d: Buffer, binary: boolean) => { if (!binary) { ws.off('message', on); resolve(JSON.parse(d.toString())); } };
    ws.on('message', on);
    ws.send(text);
  });
}
async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const start = Date.now();
  while (!cond()) { if (Date.now() - start > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 10)); }
}

describe('the bridge on a listed and an unlisted world', () => {
  let bridge: BridgeServer | null = null;
  let udp: dgram.Socket | null = null;
  afterEach(async () => { await bridge?.shutdown(); bridge = null; udp?.close(); udp = null; });

  /** A bridge and one session the game server has logged in as `account`. */
  async function loggedIn(env: Record<string, string>, account = 'AgentClaude'): Promise<{ port: number; ws: WebSocket }> {
    udp = dgram.createSocket('udp4');
    const got: dgram.RemoteInfo[] = [];
    udp.on('message', (_m, r) => got.push(r));
    await new Promise<void>((r) => udp!.bind(0, '127.0.0.1', () => r()));
    bridge = createBridgeServer(config(env, udp.address().port), { log: silent });
    const port = await bridge.listen();
    const ws = await open(`ws://127.0.0.1:${port}/`);
    const pkt = Buffer.alloc(24); pkt.writeUInt32LE(0x10000, 4);
    ws.send(pkt);
    await until(() => got.length > 0);
    udp.send(characterListPacket(account, ['Claude']), got[0].port, got[0].address);
    await new Promise((r) => setTimeout(r, 120));
    return { port, ws };
  }
  const ALLOW = { BRIDGE_AUTOMATION_ACCOUNTS: '*', BRIDGE_PREVIEW_ACCOUNTS: '*' };
  const LISTED = { BRIDGE_NO_AUTOMATION_SERVERS: 'local-eor' };

  it('the routines answer on a listed world: no token, the policy and its line, and what the lists would have offered (for the information tools)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bridge-noauto-'));
    const { port, ws } = await loggedIn({ ...ALLOW, ...LISTED, BRIDGE_ROUTINES_DIR: dir });
    const answer = await textReply(ws, 'routines');
    expect(answer).toEqual({
      routines: null, reason: 'this server does not allow automation', automation: false, preview: false,
      policy: 'no-automation', policyMessage: "This server doesn't allow automation, so webAC's macros and AI tools are off here.",
      offered: { automation: true, preview: true },
    });
    expect(answer.reason).toBe(NO_AUTOMATION_REASON);
    expect(answer.policyMessage).toBe(NO_AUTOMATION_PAGE_LINE);
    // A page older than the rule reads only automation / preview: nothing is offered to it there.
    expect([answer.automation, answer.preview]).toEqual([false, false]);
    // This page reads it as no grant at all (not even the browser-kept one), the policy, and the plugin layer offered.
    expect(parseRoutinesGrant(JSON.stringify(answer))).toEqual({ grant: null, reason: NO_AUTOMATION_REASON, automation: true, preview: true, policy: { policy: 'no-automation', message: NO_AUTOMATION_PAGE_LINE } });
    // A bridge that keeps no routines says the same (no local-store grant either).
    ws.close();
    await bridge!.shutdown(); udp!.close();
    const b = await loggedIn({ ...ALLOW, ...LISTED, BRIDGE_ROUTINES_DIR: 'none' });
    expect(await textReply(b.ws, 'routines')).toEqual(answer);
    b.ws.close();
    await bridge!.shutdown(); udp!.close();
    // An account the lists don't name is offered nothing there either (as on any world).
    const c = await loggedIn({ ...LISTED, BRIDGE_ROUTINES_DIR: 'none' });
    expect((await textReply(c.ws, 'routines')).offered).toEqual({ automation: false, preview: false });
    c.ws.close();
    void port;
  }, 20_000);

  it('the /routines store refuses a listed world, even with a token made before the rule (another deployment\'s)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bridge-noauto-store-'));
    const secret = { BRIDGE_HANDOVER_SECRET: 'handover '.repeat(5) };
    // The old deployment has no rule and gives a sealed token; the new one has the rule.
    const { port, ws } = await loggedIn({ ...ALLOW, ...secret, BRIDGE_ROUTINES_DIR: dir });
    const r = await textReply(ws, 'routines');
    expect(r.routines).toMatchObject({ server: 'local-eor', account: 'AgentClaude' });
    const auth = { authorization: `Bearer ${r.routines.token}` };
    expect((await fetch(`http://127.0.0.1:${port}/routines`, { headers: auth })).status).toBe(200);
    const newer = createBridgeServer(config({ ...ALLOW, ...secret, ...LISTED, BRIDGE_ROUTINES_DIR: dir }, 9), { log: silent });
    try {
      const base = `http://127.0.0.1:${await newer.listen()}/routines`;
      const get = await fetch(base, { headers: auth });
      expect(get.status).toBe(403);
      expect(await get.json()).toEqual({ error: 'this server does not allow automation', policy: 'no-automation' });
      const put = await fetch(base, { method: 'PUT', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(emptyRoutineDoc('local-eor', 'AgentClaude')) });
      expect(put.status).toBe(403);
      // Without a token it is still the login refusal.
      expect((await fetch(base)).status).toBe(401);
    } finally { await newer.shutdown(); ws.close(); }
  }, 15_000);

  it('an unlisted world\'s routines answers are exactly as before (the committed list names no local world)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bridge-noauto-plain-'));
    const { ws } = await loggedIn({ ...ALLOW, BRIDGE_ROUTINES_DIR: dir });
    const kept = await textReply(ws, 'routines');
    expect(Object.keys(kept)).toEqual(['routines', 'automation', 'preview']);
    expect(Object.keys(kept.routines)).toEqual(['token', 'server', 'account']);
    expect(kept).toMatchObject({ routines: { server: 'local-eor', account: 'AgentClaude' }, automation: true, preview: true });
    ws.close();
    await bridge!.shutdown(); udp!.close();
    const b = await loggedIn({ ...ALLOW, BRIDGE_ROUTINES_DIR: 'none' });
    expect(JSON.stringify(await textReply(b.ws, 'routines'))).toBe('{"routines":null,"reason":"routines are not kept on this bridge","automation":true,"preview":true,"server":"local-eor","account":"AgentClaude"}');
    b.ws.close();
    await bridge!.shutdown(); udp!.close();
    // And with the committed rule taken off by env, likewise (a bridge with nothing that needs the account never reads it, as before).
    const c = await loggedIn({ BRIDGE_ROUTINES_DIR: 'none', BRIDGE_NO_AUTOMATION_SERVERS: `-${LEVISTRAS_ID}` });
    expect(JSON.stringify(await textReply(c.ws, 'routines'))).toBe('{"routines":null,"reason":"routines are not kept on this bridge","automation":false,"preview":false}');
    c.ws.close();
  }, 20_000);

  it('the Claude connector on a listed world: no pairing, no attach, every tool call refused with the line, and ac_status says it', async () => {
    const token = 'devtoken0123456789abcdef';
    const { port, ws } = await loggedIn({ ...LISTED, BRIDGE_MCP: 'on', BRIDGE_MCP_DEV_TOKENS: `${token}=local-eor:agentclaude` });
    // A pairing code typed in the tab, and `/automation claude on`.
    expect(await textReply(ws, JSON.stringify({ pair: 'ABC-234', confirm: 1 }))).toEqual({ paired: { ok: false, message: NO_AUTOMATION_CONNECTOR_LINE } });
    expect(await textReply(ws, JSON.stringify({ claudeAttach: { owner: ['o1.x.y'], held: [], say: true } }))).toEqual({ claudeAttached: { ok: false, reason: 'no-automation', say: true } });
    expect(attachLine({ ok: false, reason: 'no-automation' })).toBe(NO_AUTOMATION_LINE);
    // An unpair still goes through (it only revokes).
    expect((await textReply(ws, JSON.stringify({ unpair: true }))).unpaired.ok).toBe(true);
    // The tab would answer relay calls; none may reach it.
    const calls: string[] = [];
    ws.on('message', (d: Buffer, binary: boolean) => {
      if (binary) return;
      const f = JSON.parse(d.toString());
      if (!f.agent) return;
      calls.push(f.agent.method);
      ws.send(JSON.stringify({ agentResult: { id: f.agent.id, ok: true, result: { me: null, nearby: [], chat: [], seq: 1 } } }));
    });
    ws.send(JSON.stringify({ agentState: { relay: 'on', character: 'Claude', screen: 'world' } }));
    await new Promise((r) => setTimeout(r, 60));
    const mcp = async (name: string, args: Record<string, unknown> = {}) =>
      (await (await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })).json()).result;
    for (const [name, args] of [['ac_observe', {}], ['ac_walk_to', { target: '1.0N 2.0E' }], ['ac_say', { text: 'hi' }], ['ac_routine', { action: 'start', name: 'Hunt' }], ['ac_enter_world', { character: 'Claude' }]] as const) {
      const out = await mcp(name, args);
      expect(out.isError, name).toBe(true);
      expect(out.content[0].text, name).toContain("This server does not allow automation; webAC's AI tools are off here.");
    }
    const status = await mcp('ac_status');
    expect(status.isError).toBeUndefined();
    expect(status.content[0].text).toContain(`game: ${NO_AUTOMATION_CONNECTOR_LINE}`);
    expect(status.content[0].text).not.toMatch(/not open|switched off/);
    expect(calls).toEqual([]);
    ws.close();
  }, 15_000);

  it('the connector on an unlisted world is as before: the code is looked up, calls reach the tab, ac_status has no policy line', async () => {
    const token = 'devtoken0123456789abcdef';
    const { port, ws } = await loggedIn({ BRIDGE_MCP: 'on', BRIDGE_MCP_DEV_TOKENS: `${token}=local-eor:agentclaude` });
    expect(await textReply(ws, JSON.stringify({ pair: 'ABC-234', confirm: 1 }))).toEqual({ paired: { ok: false, message: 'that pairing code is not waiting (codes last 10 minutes)' } });
    const calls: string[] = [];
    ws.on('message', (d: Buffer, binary: boolean) => {
      if (binary) return;
      const f = JSON.parse(d.toString());
      if (!f.agent) return;
      calls.push(f.agent.method);
      ws.send(JSON.stringify({ agentResult: { id: f.agent.id, ok: true, result: f.agent.method === 'status' ? { screen: 'world', character: 'Claude', characters: [], goal: null } : { me: null, nearby: [], chat: [], seq: 1 } } }));
    });
    ws.send(JSON.stringify({ agentState: { relay: 'on', character: 'Claude', screen: 'world' } }));
    await new Promise((r) => setTimeout(r, 60));
    const mcp = async (name: string) =>
      (await (await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } }) })).json()).result;
    expect((await mcp('ac_observe')).isError).toBeUndefined();
    const status = (await mcp('ac_status')).content[0].text as string;
    expect(status).toContain('screen: world; in the world: Claude');
    expect(status).not.toMatch(/does not allow automation/);
    expect(calls).toEqual(['observe', 'status']);
    ws.close();
  }, 15_000);
});

describe('ac_status text (tools.ts formatStatus)', () => {
  const conn = { account: 'someone', characters: 'any' as const, tab: 'on' as const, character: 'Claude', screen: 'world' };
  it('hosted: the policy line replaces the tab lines; a linked tab\'s row says it', () => {
    const text = formatStatus({ ...conn, policy: NO_AUTOMATION_CONNECTOR_LINE }, null, 'ignored');
    expect(text).toContain(`game: ${NO_AUTOMATION_CONNECTOR_LINE} Tell the player`);
    expect(text).not.toContain('ignored');
    const multi = formatStatus({ ...conn, linked: [{ account: 'a', tab: 'on', character: 'A', screen: 'world' }, { account: 'b', tab: 'on', character: 'B', screen: 'world', policy: NO_AUTOMATION_CONNECTOR_LINE }] }, null, null);
    expect(multi).toContain('  a: in the world as A');
    expect(multi).toContain(`  b: no tools here. ${NO_AUTOMATION_CONNECTOR_LINE}`);
  });
  it('local agent tools: the tab\'s own status carries it', () => {
    const text = formatStatus(null, { screen: 'world', character: 'Claude', characters: [], goal: null, policy: NO_AUTOMATION_LINE }, null);
    expect(text.split('\n')[0]).toBe(`game: ${NO_AUTOMATION_LINE} Tools that only read (observe, inventory, map) still answer; every tool that acts is refused on this server. Tell the player.`);
  });
  it('without a policy the text is as it was', () => {
    expect(formatStatus(conn, { screen: 'world', character: 'Claude', characters: [], goal: null }, null)).toBe('account someone; this connection plays any of its characters\nscreen: world; in the world: Claude');
  });
});

// ─── The page ───

describe('the routines answer as the page reads it (parseRoutinesGrant / routinesAnswerEvents)', () => {
  it('a policy answer: the rule first, then no grant, then the plugin layer offered as the lists have it', () => {
    const a = parseRoutinesGrant(JSON.stringify({ routines: null, reason: 'this server does not allow automation', automation: false, preview: false, policy: 'no-automation', policyMessage: NO_AUTOMATION_PAGE_LINE, offered: { automation: true, preview: false } }))!;
    expect(routinesAnswerEvents(a)).toEqual([
      { type: 'automationPolicy', data: { policy: 'no-automation', message: NO_AUTOMATION_LINE } },
      { type: 'routinesGrant', data: null, error: 'this server does not allow automation' },
      { type: 'automationAccess', data: true },
      { type: 'previewAccess', data: false },
    ]);
    expect(NO_AUTOMATION_PAGE_LINE).toBe(NO_AUTOMATION_LINE);
    // Without `offered` (or with junk there) nothing is offered.
    for (const offered of [undefined, 7, { automation: 'yes' }]) expect(parseRoutinesGrant(JSON.stringify({ routines: null, policy: 'no-automation', automation: true, preview: true, offered }))).toMatchObject({ grant: null, automation: false, preview: false });
  });
  it('a policy wins over a grant the answer claims, and a junk message is dropped', () => {
    const a = parseRoutinesGrant(JSON.stringify({ routines: { token: 'ab', server: 's', account: 'a' }, automation: true, preview: true, policy: 'no-automation', policyMessage: 'x'.repeat(500) }))!;
    expect(a).toEqual({ grant: null, reason: 'this server does not allow automation', automation: false, preview: false, policy: { policy: 'no-automation', message: null } });
    expect(policyLine(a.policy!)).toBe(NO_AUTOMATION_LINE);
    expect(policyLine({ policy: 'no-automation', message: 'Their own words.' })).toBe('Their own words.');
    // Not a policy token: read as before.
    expect(parseRoutinesGrant('{"routines":null,"reason":"x","automation":true,"policy":7}')).toEqual({ grant: null, reason: 'x', automation: true, preview: false });
  });
  it('an answer with no policy parses exactly as before, and its events end the rule (null) before the same three', () => {
    const grant = parseRoutinesGrant('{"routines":{"token":"ab","server":"local-eor","account":"agentclaude"},"automation":true,"preview":true}')!;
    expect(grant).toEqual({ grant: { token: 'ab', server: 'local-eor', account: 'agentclaude' }, reason: null, automation: true, preview: true });
    expect(parseRoutinesGrant('{"routines":null,"reason":"not logged in yet"}')).toEqual({ grant: null, reason: 'not logged in yet', automation: false, preview: false });
    expect(routinesAnswerEvents(grant)).toEqual([
      { type: 'automationPolicy', data: null },
      { type: 'routinesGrant', data: { token: 'ab', server: 'local-eor', account: 'agentclaude' }, error: undefined },
      { type: 'automationAccess', data: true },
      { type: 'previewAccess', data: true },
    ]);
  });
});

describe('the page\'s holder (ServerAutomationPolicy), the chat commands and the agent API\'s gate', () => {
  it('follows the bridge\'s answers; listeners hear only a change', () => {
    const p = new ServerAutomationPolicy();
    const heard: Array<string | null> = [];
    p.onChange((l) => heard.push(l));
    expect([p.forbidden, p.line]).toEqual([false, null]);
    p.set(null);
    p.set({ policy: 'no-automation', message: null });
    p.set({ policy: 'no-automation', message: null });
    expect([p.forbidden, p.line]).toEqual([true, NO_AUTOMATION_LINE]);
    p.set(null);
    p.set({ policy: 'no-automation', message: 'Ask the admins.' });
    expect(heard).toEqual([NO_AUTOMATION_LINE, null, 'Ask the admins.']);
  });

  it('the plugin and Claude commands are recognised; game commands and chat are not', () => {
    for (const l of ['/automation', '/automation claude on', '/automation pair ABC-123', '/AUTOMATION bar', ' /vt start', '/vtank nav load x', '/ub autovendor', '/mt combat', '/goarrow to 1n 2e']) expect(isPluginChatCommand(l), l).toBe(true);
    for (const l of ['/say hi', '/tell Bob, /vt start', 'vt start', '/vtx', '/mtx', '/automationx', '/lifestone', '']) expect(isPluginChatCommand(l), l).toBe(false);
  });

  it('pluginCommandActs: everything of VirindiTank\'s and /automation acts; of /ub and /mt the verbs that only read do not; GoArrow never', () => {
    const acts = ['/vt start', '/vt', '/vtank nav load x', '/vt hotkeys', '/vt mexec chatbox[hi]', '/automation', '/automation panel', '/automation claude on', '/automation pair ABC-123', '/automation unpair',
      '/ub use Healing Kit', '/ub usep Kit on Me', '/ub give 5 Pyreal to Bob', '/ub ig Loot to Bob', '/ub follow Bob', '/ub portal Town', '/ub closestportal', '/ub face 90', '/ub jump 90 500', '/ub simplejump',
      '/ub combatstate melee', '/ub peace', '/ub delay 500 /say hi', '/ub mexec 1+1', '/ub close corpse', '/ub quit', '/ub logout', '/ub autovendor', '/ub vendor buyall', '/ub equip load x', '/ub xp',
      '/ub alias list', '/ub events list', '/ub prepclick yes 5', '/ub playeroption list', '/ub fellow create x', '/ub login next', '/ub swearallegiance Bob', '/ub breakallegiance Bob', '/ub autotinker start',
      '/ub autostack', '/ub autocram', '/ub clearbugged', '/ub bc /say hi', '/ub bct a /say hi', '/ub select Bob', '/ub nosuchverb',
      '/mt autopack', '/mt use Kit', '/mt give Pyreal to Bob', '/mt cast Heal Self I', '/mt logout', '/mt face 90', '/mt loot Corpse', '/mt drop Rock', '/mt equip Sword', '/mt trade accept', '/mt vendor buy', '/mt fellow create x', '/mt click yes', '/mt combatstate melee', '/mt select Bob'];
    for (const l of acts) expect(pluginCommandActs(l), l).toBe(true);
    const informs = ['/automation bar', '/ub', '/ub help', '/ub help use', '/ub pos', '/ub id', '/ub vitae', '/ub propertydump', '/ub date', '/ub dateutc', '/ub calcdamage', '/ub tinkcalc', '/ub getjob', '/ub myquests',
      '/ub quests check Foo', '/ub dungeonmaps', '/ub landscapemaps', '/ub opt list', '/ub opt toggle Nametags.Enabled', '/ub listvars', '/ub listpvars', '/ub listgvars', '/ub count Pyreal', '/ub netclients',
      '/mt', '/mt opt list', '/mt opt set Filters.AttackEvades true', '/mt test', '/goarrow', '/goarrow to Holtburg', '/goarrow hud arrow show', '/say hi', '/lifestone', 'hello'];
    for (const l of informs) expect(pluginCommandActs(l), l).toBe(false);
    expect(ubCommandActs('/mt use x')).toBe(false);
    expect(mtCommandActs('/ub use x')).toBe(false);
    // The lists are the whole of what stays: a verb added to either plugin acts until it is listed.
    expect([...UB_INFORM_VERBS].sort()).toEqual(['', 'calcdamage', 'count', 'date', 'dateutc', 'dungeonmaps', 'getjob', 'help', 'id', 'landscapemaps', 'listgvars', 'listpvars', 'listvars', 'myquests', 'netclients', 'opt', 'pos', 'propertydump', 'quests', 'tinkcalc', 'vitae']);
    expect([...MT_INFORM_VERBS].sort()).toEqual(['', 'opt', 'test']);
  });

  it('UtilityBelt\'s settings and Mag-Tools\' options: which switch on something that acts', () => {
    const ubActs = Object.keys(UB_SETTING_DEFAULTS).filter(ubSettingActs).map((k) => k.split('.')[0]);
    expect([...new Set(ubActs)].sort()).toEqual(['Aliases', 'AutoTinker', 'AutoVendor', 'AutoXp', 'EquipmentManager', 'GameEvents', 'InventoryManager', 'Jumper', 'Plugin']);
    expect(Object.keys(UB_SETTING_DEFAULTS).filter((k) => k.startsWith('Plugin.') && ubSettingActs(k)).every((k) => k.startsWith('Plugin.Portal'))).toBe(true);
    for (const k of ['Nametags.Enabled', 'Nametags.MaxRange', 'DungeonMaps.Enabled', 'LandscapeMaps.Enabled', 'VisualNav.Enabled', 'VTank.VitalSharing', 'Plugin.Debug', 'Arrow.Enabled', 'ChatFilter.Enabled', 'DerethTime.Enabled']) expect(ubSettingActs(k), k).toBe(false);
    // UB's window: the buttons that go are the AutoVendor / AutoTrade four; its hotkeys likewise.
    expect(UB_MAIN_BUTTONS.filter((b) => ubSettingActs(b.setting)).map((b) => b.name)).toEqual(['AutoVendorEnable', 'AutoVendorTestMode', 'AutoTradeEnable', 'AutoTradeTestMode']);
    expect(UB_TOGGLE_HOTKEYS.filter((h) => ubSettingActs(h.setting)).map((h) => h.title)).toEqual(['AutoTrade', 'AutoVendor', 'AutoVendorTestMode']);
    // Mag-Tools: of the options this client runs, exactly these four act.
    expect(MT_OPTIONS.filter((d) => mtOptionWired(d) && mtOptionActs(d.path)).map((d) => d.path).sort()).toEqual(['AutoTradeAccept.Enabled', 'AutoTradeAdd.Enabled', 'Misc.LogOutOnDeath', 'Misc.OpenMainPackOnLogin']);
    for (const p of ['ItemInfoOnIdent.Enabled', 'Filters.AttackEvades', 'CorpseTracker.Enabled', 'PlayerTracker.Enabled', 'ChatLogger.Persistent']) expect(mtOptionActs(p), p).toBe(false);
  });

  it('gateAgentSurface: with a rule the methods that act refuse with the line, the reading ones answer, status carries it; with none everything passes through', async () => {
    let line: string | null = null;
    const ran: string[] = [];
    const surface = {
      version: 7,
      status: () => ({ screen: 'world', character: 'Claude', characters: [], goal: null }),
      observe: (o?: unknown) => { ran.push('observe'); return { o }; },
      inventory: () => { ran.push('inventory'); return [{ name: 'Pyreal' }]; },
      walkTo: async (x: number) => { ran.push('walkTo'); return { ok: true, x }; },
      routineStart: () => { ran.push('routineStart'); return { ok: true }; },
      enterWorld: () => { ran.push('enterWorld'); return { ok: true }; },
      somethingNew: () => { ran.push('somethingNew'); return 1; },
    };
    const g = gateAgentSurface(surface, () => line) as typeof surface;
    expect(Object.keys(g)).toEqual(Object.keys(surface));
    expect(g.version).toBe(7);
    expect(g.observe({ radius: 3 })).toEqual({ o: { radius: 3 } });
    expect(await g.walkTo(4)).toEqual({ ok: true, x: 4 });
    expect(g.status()).toEqual({ screen: 'world', character: 'Claude', characters: [], goal: null });
    ran.length = 0;
    line = NO_AUTOMATION_LINE;
    // A method not on the read list is refused, a new one included.
    for (const m of ['walkTo', 'routineStart', 'enterWorld', 'somethingNew'] as const) expect(() => (g[m] as (...a: unknown[]) => unknown)(1), m).toThrow(NO_AUTOMATION_LINE);
    expect(ran).toEqual([]);
    expect(g.observe({ radius: 3 })).toEqual({ o: { radius: 3 } });
    expect(g.inventory()).toEqual([{ name: 'Pyreal' }]);
    expect(g.status()).toEqual({ screen: 'world', character: 'Claude', characters: [], goal: null, policy: NO_AUTOMATION_LINE });
    line = null;
    expect(g.routineStart()).toEqual({ ok: true });
  });
});

describe('telemetry: automation_offered names the policy', () => {
  function rig() {
    const events: AutomationEvent[] = [];
    const r = new AutomationReporter({ endpoint: 'http://x/client-preworld', build: 'abc1234', trace: 'feedc0de12345678', era: () => 'eor', server: () => 'levistras', now: () => 1000, send: (_u, b) => { events.push(JSON.parse(b) as AutomationEvent); } });
    return { r, events };
  }
  it('a listed world: what was offered (the information tools), with policy no-automation; moving to an allowed world reports the new answer', () => {
    const g = rig();
    g.r.automationPolicy('no-automation'); g.r.automationAccess(true); g.r.previewAccess(false);
    expect(g.events).toEqual([{ outcome: 'automation_offered', era: 'eor', server: 'levistras', trace: 'feedc0de12345678', build: 'abc1234', automation: true, preview: false, policy: 'no-automation', eid: expect.any(String) }]);
    g.r.automationPolicy('no-automation'); g.r.automationAccess(true); g.r.previewAccess(false); // the same answer again: once
    expect(g.events).toHaveLength(1);
    g.r.automationPolicy(null); g.r.automationAccess(true); g.r.previewAccess(true);
    expect(g.events).toHaveLength(2);
    expect('policy' in g.events[1]).toBe(false);
  });
  it('an unlisted world\'s event is exactly as before (no policy field), also for a plain refusal', () => {
    const g = rig();
    g.r.automationPolicy(null); g.r.automationAccess(false); g.r.previewAccess(false);
    expect(g.events).toEqual([{ outcome: 'automation_offered', era: 'eor', server: 'levistras', trace: 'feedc0de12345678', build: 'abc1234', automation: false, preview: false, eid: expect.any(String) }]);
    const old = rig();
    old.r.automationAccess(true); old.r.previewAccess(true);
    expect(Object.keys(old.events[0])).toEqual(['outcome', 'era', 'server', 'trace', 'build', 'automation', 'preview', 'eid']);
  });
  it('the bridge keeps the closed token and drops anything else', () => {
    const base = { outcome: 'automation_offered', era: 'eor', server: 'levistras', trace: 'feedc0de12345678', build: 'abc1234', automation: false, preview: false };
    expect(sanitizeClientAutomation({ ...base, policy: 'no-automation' })).toMatchObject({ outcome: 'automation_offered', automation: false, preview: false, policy: 'no-automation' });
    for (const bad of ['a player name', 7, null, { x: 1 }]) expect('policy' in sanitizeClientAutomation({ ...base, policy: bad })!, String(bad)).toBe(false);
    expect('policy' in sanitizeClientAutomation(base)!).toBe(false);
    // Only on the offer.
    expect('policy' in sanitizeClientAutomation({ ...base, outcome: 'routine_started', policy: 'no-automation' })!).toBe(false);
  });
});

// ─── The plugins' own runtimes: nothing acts, everything else runs ───

class Mem { m = new Map<string, string>(); getItem(k: string) { return this.m.get(k) ?? null; } setItem(k: string, v: string) { this.m.set(k, v); } removeItem(k: string) { this.m.delete(k); } }

describe('UtilityBelt on a world that forbids automation (UbRuntime.actingBlock)', () => {
  function rig() {
    const log: string[] = [];
    const chats: string[] = [];
    let t = 1000;
    let vendor: { guid: number; name: string } | null = null;
    const base: Record<string, unknown> = {
      now: () => t, nowSec: () => 1_700_000_000, print: (l: string) => log.push(`print ${l}`), chat: (l: string) => chats.push(l),
      selected: () => 0x50000002, position: () => ({ cell: '0xA9B40019', x: 1, y: 2, z: 3, coords: '42.1N, 33.6E' }),
      turn: (d: number) => { log.push(`turn ${d}`); return { ok: true, message: '' }; },
      logout: () => { log.push('logout'); }, exitGame: () => { log.push('exit'); },
      holdNav: () => {}, dialogs: () => [], vendor: () => vendor, screen: () => 'world', me: () => ({ guid: 1, name: 'Tester', vitae: 95 }),
      currentSeq: () => 0, eventsSince: () => [], toggleMap: (w: string) => `${w} toggled`,
    };
    const host = new Proxy(base, { get: (o, k) => (k in o ? o[k as string] : () => null) }) as unknown as UbHost;
    const store = new UbStore(() => ({ server: 'Test', character: 'Tester' }), () => new Mem());
    const ub = new UbRuntime(host, store, new QuestTracker({ send: () => true, now: () => t }));
    let line: string | null = null;
    ub.actingBlock = () => line;
    return { ub, store, log, chats, forbid: (on: boolean) => { line = on ? NO_AUTOMATION_LINE : null; }, advance: (ms: number) => { t += ms; }, setVendor: (v: typeof vendor) => { vendor = v; } };
  }

  it('the verbs that read still answer; the ones that act answer with the line and do nothing', async () => {
    const r = rig();
    r.forbid(true);
    expect(await r.ub.command('/ub pos')).toEqual(['Id: 1342177282 ( 0x50000002 )', 'Coords: 42.1N, 33.6E', 'Phys lb: 0xA9B40019', 'Phys pos: x:1.00 y:2.00 z:3.00']);
    expect(await r.ub.command('/ub id')).toEqual(['Id: 1342177282 ( 0x50000002 )']);
    expect(await r.ub.command('/ub dungeonmaps')).toEqual(['dungeon toggled']);
    expect(await r.ub.command('/ub opt set Nametags.Enabled true')).toEqual(['Nametags.Enabled = true']);
    expect((await r.ub.command('/ub help'))![0]).toMatch(/^All available UB commands/);
    for (const l of ['/ub face 90', '/ub logout', '/ub quit', '/ub delay 100 /say hi', '/ub autovendor', '/ub use Kit', '/ub mexec 1+1', '/ub alias add ChatCommand ^hi$ => /say hi']) expect(await r.ub.command(l), l).toEqual([NO_AUTOMATION_LINE]);
    expect(r.log).toEqual([]);
    // Without the rule the same lines act, as before.
    r.forbid(false);
    expect(await r.ub.command('/ub face 90')).toEqual([]);
    expect(await r.ub.command('/ub logout')).toEqual(['Logging Out']);
    expect(r.log).toEqual(['turn 90', 'logout']);
  });

  it('aliases, delayed commands and AutoVendor on a vendor\'s opening do nothing there, and run again when the rule goes', async () => {
    const r = rig();
    await r.ub.command('/ub alias add ChatCommand ^hi$ => /say hello');
    expect(r.ub.onChatSend('hi')).toBe(true);
    expect(r.chats).toEqual(['/say hello']);
    await r.ub.command('/ub delay 100 /say later');
    r.forbid(true);
    expect(r.ub.onChatSend('hi')).toBe(false);
    r.advance(500);
    r.setVendor({ guid: 7, name: 'Shopkeeper' });
    r.store.setValue('AutoVendor.Enabled', true);
    r.ub.tick();
    // The queued line was dropped by the rule, not held for later.
    r.forbid(false);
    r.ub.tick();
    expect(r.chats).toEqual(['/say hello']);
    expect(r.log.filter((l) => /vendor/i.test(l))).toEqual([]);
    expect(r.ub.onChatSend('hi')).toBe(true);
    expect(r.chats).toEqual(['/say hello', '/say hello']);
  });
});

describe('Mag-Tools on a world that forbids automation (MagToolsExtras.actingBlock)', () => {
  function rig() {
    const calls: string[] = [];
    const printed: string[] = [];
    const sent: string[] = [];
    const opts = new Map<string, string>();
    let line: string | null = null;
    const me = { guid: 0x5001, name: 'Tester', health: { cur: 50, max: 100 }, combatMode: 'peace' };
    const api = {
      self: () => me, inventory: () => [{ guid: 0x6001, name: 'Meat Pie', where: 'pack', type: 'Food' }], itemData: () => null, skillList: () => [],
      itemSlots: () => [{ guid: 0x6001, name: 'Meat Pie', packSlot: 0, stack: 1, maxStack: 1, wcid: 1, isPack: false, equipped: false }], packs: () => [], useInFlight: () => false,
      use: (g: number) => { calls.push(`use ${g.toString(16)}`); return Promise.resolve({ ok: true, message: '' }); },
      useOn: (a: number, b: number) => { calls.push(`useOn ${a.toString(16)} ${b.toString(16)}`); return { ok: true, message: '' }; },
      logout: () => { calls.push('logout'); return { ok: true, message: '' }; },
      trade: (a: string) => { calls.push(`trade ${a}`); return { ok: true, message: '' }; },
    };
    const x: MagToolsExtras = {
      print: (t) => printed.push(t), openContainer: () => null, spell: () => null,
      classOf: () => ({ itemType: 0x20, flags: 0 }), // food (Decal's ObjectClass 6)
      lootRules: () => null, selectedGuid: () => null, enabled: () => true, actingBlock: () => line,
      me: () => 'Tester', who: () => 'w.Tester', manaReads: { worn: () => [], playerEnchantments: () => [], now: () => 0 },
      account: () => 'acct', server: () => 'Srv', character: () => 'Tester', sendChat: (l) => sent.push(l), combatStore: () => new Mem(),
    } as MagToolsExtras;
    const rt = new MagToolsRuntime(api as never, x, { get: (k) => opts.get(k), set: (k, v) => { opts.set(k, v); } }, () => 1000);
    return { rt, calls, printed, sent, forbid: (on: boolean) => { line = on ? NO_AUTOMATION_LINE : null; } };
  }

  it('One Touch Heal, Log Out on Death, Open Main Pack On Login and the acting /mt verbs do nothing there; they do without the rule', () => {
    const r = rig();
    r.rt.options.set('Misc.LogOutOnDeath', true);
    r.rt.options.set('Misc.OpenMainPackOnLogin', true);
    r.forbid(true);
    expect(r.rt.oneTouchHeal()).toEqual([]);
    r.rt.died();
    r.rt.loggedIn(); r.rt.loginComplete();
    expect(r.rt.startAutopack()).toBe(false);
    r.rt.tick();
    expect(r.calls).toEqual([]);
    // Typed: the acting verbs answer with the line (taken, so not retail's unknown command); opt goes on.
    expect(r.rt.chat('/mt autopack')).toBe(true);
    expect(r.rt.chat('/mt logout')).toBe(true);
    expect(r.printed).toEqual([NO_AUTOMATION_LINE, NO_AUTOMATION_LINE]);
    expect(r.calls).toEqual([]);
    expect(r.rt.chat('/mt opt set Filters.AttackEvades true')).toBe(true);
    expect(r.rt.options.bool('Filters.AttackEvades')).toBe(true);
    // Its hotkeys are marked as acting (the hotkey list leaves them out there).
    expect(r.rt.hotkeys().map((h) => [h.name, h.acts])).toEqual([['Pack Inventory', true], ['One Touch Heal', true]]);

    r.forbid(false);
    r.rt.oneTouchHeal();
    r.rt.died();
    r.rt.loggedIn(); r.rt.loginComplete();
    expect(r.calls).toEqual(['use 6001', 'logout', 'use 5001']);
  });

  it('what only informs runs there as ever: the chat filters and /mt opt', () => {
    const r = rig();
    r.forbid(true);
    r.rt.options.set('Filters.DefenseEvades', true);
    const line = { text: 'You evaded the Drudge Skulker!', type: ChatMessageType.CombatEnemy };
    expect(r.rt.filterChat(line)).toBe(true);
    expect(r.rt.filterChat({ text: 'Bob says, "hello"', type: ChatMessageType.Speech })).toBe(false);
  });
});

describe('VCS actions on a world that forbids automation', () => {
  it('the sound plays; ChatBox Do and tell forwarding do not type for the player', () => {
    for (const acting of [true, false, undefined]) {
      const waves: number[] = [];
      const typed: string[] = [];
      const a = new VcsActions({ playWave: (w) => waves.push(w), chat: (l) => typed.push(l), now: () => 5000, ...(acting === undefined ? {} : { acting: () => acting }) });
      expect(a.fire({ id: 1, sound: 0x0a000001, soundName: 'Ding', chatboxDo: '/say hi', tellTarget: 'Bob' }, 'Rare found!', 0, null)).toBe(true);
      expect(waves).toEqual([0x0a000001]);
      expect(typed, String(acting)).toEqual(acting === false ? [] : ['/say hi', '/t Bob, Rare found!']);
    }
  });
});

// ─── GameUI: what acts goes, what informs stays, across world changes ───

/** A routine source enough for the VirindiTank window to load. */
function source(onStop?: () => void): VTankSource {
  const status = { running: false, paused: false, profile: null as string | null, state: null, acting: null, last: [] };
  const ran: string[] = [];
  const base: Record<string, unknown> = {
    load: async () => ({ ok: true, doc: emptyRoutineDoc('local-eor', 'tester') }),
    save: async (d: unknown) => ({ ok: true, doc: d }),
    status: () => status, stats: () => ({ startedAt: 0, xpGained: 0, kills: 0, deaths: 0, kept: 0, left: 0, sold: 0, rebuffs: 0, stateTime: {} }),
    current: () => null, character: () => 'Tester', coords: () => null, now: () => 0, items: () => [], spells: () => [], buffs: () => [], history: () => [],
    setting: () => undefined, report: () => {}, spellTable: () => null, selection: () => null,
    // Mag-Tools' two (acting) and UtilityBelt's toggles (tools.ub is what offers them).
    pluginHotkeys: () => [{ acts: true, id: 'Mag-Tools/One Touch Heal', plugin: 'Mag-Tools', name: 'One Touch Heal', description: '', defaultCode: 'F9', run: () => { ran.push('heal'); return []; } }],
    tools: { ub: async (line: string) => { ran.push(line); return [`${line.split(' ').pop()} = true`]; } },
    stop: () => { status.running = false; onStop?.(); return { ok: true, message: '' }; },
    __status: status, __ran: ran,
  };
  return new Proxy(base, { get: (t, k) => (k in t ? t[k as string] : () => ({ ok: true, message: '' })) }) as unknown as VTankSource;
}

describe('GameUI: a world that forbids automation', () => {
  let H: GameUIFixture;
  beforeAll(async () => { H = await mountGameUI(); });
  afterAll(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ui = H.ui as any;
    ui.setServerAutomationPolicy(null);
    ui.setMagTools(null); ui.setReporterReads(null); ui.setUbSettings(null); ui.setUbMaps(null);
    ui.setAutomationSource(null);
    ui.setClientRules(eraClientRules(null));
    H.teardown();
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ui = () => H.ui as any;
  const q = (sel: string) => ui().hudContainer.querySelector(sel) as HTMLElement | null;
  const bar = () => q('[data-vvs-bar]');
  const barIds = () => [...ui().hudContainer.querySelectorAll('[data-vvs-bar-entry]')].map((e) => (e as HTMLElement).dataset.vvsBarEntry);
  const vtWin = () => q('[data-vtank-window]');
  const aux = (k: string) => q(`[data-vtank-aux="${k}"]`);
  const store = () => H.win.localStorage as Storage;
  const settings: Record<string, boolean> = {};
  const mapsOpen = new Set<string>();
  let mtCalls: string[] = [];

  /** Every plugin this client has, handed to the UI as main.ts hands them. */
  function enter(eraId: string, src: VTankSource = source()): void {
    ui().setServerAutomationPolicy(null);
    ui().setClientRules(eraClientRules(eraProfile(eraId)));
    ui().setDecalPluginsEra(eraId);
    for (const k of Object.keys(settings)) delete settings[k];
    Object.assign(settings, { 'AutoVendor.Enabled': false, 'AutoVendor.TestMode': false, 'AutoTrade.Enabled': false, 'AutoTrade.TestMode': false, 'DungeonMaps.Enabled': true, 'LandscapeMaps.Enabled': true, 'Nametags.Enabled': false, 'VisualNav.Enabled': false, 'Plugin.Debug': false });
    ui().setUbSettings({
      name: (n: string) => Object.keys(settings).find((k) => k.toLowerCase() === n.toLowerCase()) ?? null,
      get: (n: string) => settings[n], bool: (n: string) => settings[n] === true,
      setValue: (k: string, v: boolean) => { settings[k] = v; }, display: (k: string) => `${k} = ${settings[k]}`,
    });
    mapsOpen.clear();
    ui().setUbMaps({ toggle: (w: string) => { if (mapsOpen.has(w)) mapsOpen.delete(w); else mapsOpen.add(w); return ''; }, closeAll: () => mapsOpen.clear(), close: (w: string) => mapsOpen.delete(w), isOpen: (w: string) => mapsOpen.has(w) });
    ui().setReporterReads({ xp: () => 1000, lum: () => 0, level: () => 5, levelXp: () => 2000, now: () => Date.now() });
    mtCalls = [];
    const opts = new Map<string, string>();
    const api = { self: () => ({ guid: 1, name: 'Tester', health: { cur: 1, max: 2 }, combatMode: 'peace' }), inventory: () => [], itemData: () => null, skillList: () => [], itemSlots: () => [], packs: () => [], useInFlight: () => false, logout: () => { mtCalls.push('logout'); } };
    const x = {
      print: () => {}, openContainer: () => null, spell: () => null, classOf: () => null, lootRules: () => null, selectedGuid: () => null,
      enabled: () => ui().automationAvailable, actingBlock: () => ui().serverAutomationBlock,
      me: () => 'Tester', who: () => 'w.Tester', manaReads: { worn: () => [], playerEnchantments: () => [], now: () => 0 },
      account: () => 'acct', server: () => 'Srv', character: () => 'Tester', sendChat: () => {}, combatStore: () => new Mem(),
    } as unknown as MagToolsExtras;
    ui().setAutomationSource(src);
    ui().setMagTools(new MagToolsRuntime(api as never, x, { get: (k) => opts.get(k), set: (k, v) => { opts.set(k, v); } }, () => 1000));
  }
  /** Chat lines the UI printed. */
  function chat(): string[] {
    const lines: string[] = [];
    ui().addSystemMessage = (text: string) => { lines.push(text); };
    return lines;
  }
  const closeAllAux = () => { for (const k of [...ui().vtankWindows.keys()]) ui().closeVTankAux(k); };
  const INFO_ENTRIES = ['vhs', 'ub', 'ub-dungeon', 'ub-landscape', 'vcs', 'magtools', 'reporter', 'vhuds'];

  it('allowed world: the bar has VirindiTank\'s entry and every other plugin\'s (the baseline the rule is measured against)', () => {
    store().clear();
    enter('eor');
    expect(ui().actingAutomationAvailable).toBe(true);
    expect(barIds()).toEqual(['vtank', ...INFO_ENTRIES]);
  });

  it('allowed → forbidden: what is the macro\'s goes and a running macro stops; the bar and every information window stay open', () => {
    const stops: number[] = [];
    const src = source(() => stops.push(1));
    enter('eor', src);
    ui().toggleAutomationWindow();
    expect(vtWin()).not.toBeNull();
    ui().vtankModel.openHistory();
    expect(aux('history')).not.toBeNull();
    ui().openMetaView('v', { title: 'View', width: 50, height: 20, buttons: [] }, () => {});
    expect(q('[data-meta-view]')).not.toBeNull();
    // The information windows, open before the rule arrives.
    ui().toggleUbMainWindow(); ui().toggleVcsWindow(); ui().toggleMagToolsWindow(); ui().toggleReporterWindow(); ui().toggleStatusHud(); ui().toggleVirindiUis(); ui().vtankModel.openHotkeys();
    const INFO_WINDOWS = ['ub-main', 'vcs', 'magtools', 'reporter', 'status-hud', 'virindi-uis', 'hotkeys'];
    for (const k of INFO_WINDOWS) expect(aux(k), k).not.toBeNull();
    const net = ui().ubNet;
    (src as unknown as { __status: { running: boolean } }).__status.running = true;

    ui().setServerAutomationPolicy(NO_AUTOMATION_LINE);
    expect(ui().decalPluginsOn).toBe(true);
    expect(ui().automationAvailable).toBe(true);
    expect(ui().actingAutomationAvailable).toBe(false);
    // Gone: the macro's window, its Action History, the meta view, the strip; the macro stopped.
    expect(vtWin()).toBeNull();
    expect(aux('history')).toBeNull();
    expect(q('[data-meta-view]')).toBeNull();
    expect(q('[data-automation-strip]')).toBeNull();
    expect(stops).toEqual([1]);
    // Still there: the bar (without VirindiTank's entry) and every information window, drawn.
    expect(barIds()).toEqual(INFO_ENTRIES);
    for (const k of INFO_WINDOWS) { expect(aux(k), k).not.toBeNull(); expect(aux(k)!.isConnected, k).toBe(true); }
    expect(q('[data-ub-button="DungeonMapsEnabled"]')).not.toBeNull();
    expect(q('[data-ub-button="NameTagsEnabled"]')).not.toBeNull();
    expect(q('[data-reporter]')).not.toBeNull();
    expect(q('[data-mt-tab]')).not.toBeNull();
    expect(q('[data-vhs="list"]')).not.toBeNull();
    // UtilityBelt's tab networking keeps its client list and vital sharing (the same object), but runs no broadcast.
    expect(ui().ubNet).toBe(net);
    // The player's choice is untouched and nothing was written for it.
    expect(store().getItem(decalPluginsStoreKey('eor'))).toBeNull();
  });

  it('there nothing that acts opens or runs: the window, panel, remote, history, meta views, the stand-by profile', () => {
    ui().toggleAutomationWindow();
    expect(vtWin()).toBeNull();
    ui().toggleAutomationPanel();
    expect(ui().automationPanelVisible).toBe(false);
    ui().vtankModel.openRemote();
    ui().vtankModel.openHistory();
    expect(aux('remote')).toBeNull();
    expect(aux('history')).toBeNull();
    ui().openMetaView('v', { title: 'View', width: 50, height: 20, buttons: [] }, () => {});
    expect(q('[data-meta-view]')).toBeNull();
    expect(ui().automationStandbyProfile()).toBeNull();
    // The Virindi UIs menu offers the Status HUD, not the macro's remote.
    expect([...ui().hudContainer.querySelectorAll('[data-virindi-ui]')].map((e) => (e as HTMLElement).dataset.virindiUi)).toEqual(['Status HUD']);
  });

  it('there each plugin that does both keeps its information and loses its acting controls', async () => {
    // UtilityBelt's window: no AutoVendor / AutoTrade buttons; the maps, nametags and the rest are there and still switch.
    const ubButtons = () => [...ui().hudContainer.querySelectorAll('[data-ub-button]')].map((e) => (e as HTMLElement).dataset.ubButton);
    expect(ubButtons()).toEqual(['DungeonMapsEnabled', 'LandscapeMapsEnabled', 'VisualNavEnabled', 'NameTagsEnabled', 'VitalSharingEnabled', 'Debug']);
    q('[data-ub-button="NameTagsEnabled"]')!.dispatchEvent(new H.win.MouseEvent('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 0));
    expect(settings['Nametags.Enabled']).toBe(true);
    // Its maps open from the bar.
    q('[data-vvs-bar-entry="ub-dungeon"]')!.dispatchEvent(new H.win.MouseEvent('click', { bubbles: true }));
    expect(mapsOpen.has('dungeon')).toBe(true);
    // The hotkey list: UtilityBelt's display toggles; none of VTank's, AutoVendor / AutoTrade or Mag-Tools'.
    const hotkeys = () => [...ui().hudContainer.querySelectorAll('[data-vhs-hotkey]')].map((e) => (e as HTMLElement).dataset.vhsHotkey);
    expect(hotkeys()).toEqual(['UtilityBelt/NameTags', 'UtilityBelt/DungeonMaps', 'UtilityBelt/VitalSharing']);
    // The only window a hotkey can toggle is the hotkey list itself.
    expect(ui().vtankModel.vvsWindows().map((w: { title: string }) => w.title)).toEqual(['Hotkeys']);
    // Mag-Tools: Misc → Options without the four acting options; no Character / Server command tabs.
    const mtTabs = () => [...ui().hudContainer.querySelectorAll('[data-mt-tab]')].map((e) => (e as HTMLElement).dataset.mtTab!.trim());
    expect(mtTabs()).toEqual(expect.arrayContaining(['Trackers', 'Loggers', 'Tools', 'Misc', 'Mana', 'Combat']));
    const click = (label: string) => [...ui().hudContainer.querySelectorAll('[data-mt-tab]')].find((e) => (e as HTMLElement).dataset.mtTab!.trim() === label)!.dispatchEvent(new H.win.MouseEvent('click', { bubbles: true }));
    click('Tools');
    expect(mtTabs()).toContain('Inventory');
    expect(mtTabs()).not.toContain('Character');
    expect(mtTabs()).not.toContain('Server');
    click('Misc');
    const mtOptions = () => [...ui().hudContainer.querySelectorAll('[data-mt-option]')].map((e) => (e as HTMLElement).dataset.mtOption!);
    expect(mtOptions().length).toBeGreaterThan(0);
    expect(mtOptions().filter(mtOptionActs)).toEqual([]);
    // VCS: the Actions page keeps the sound picker; the two boxes that type for the player are not drawn.
    ui().vcsUi.tab = 'Actions';
    ui().vtankWindows.get('vcs').redraw();
    expect(q('[data-vcs="action-sound"]')).not.toBeNull();
    expect(q('[data-vcs="action-do"]')).toBeNull();
    expect(q('[data-vcs="action-tell"]')).toBeNull();
  });

  it('there a key bound to an acting hotkey fires nothing and says the one line (once, not on repeat or within 3 s); a display hotkey still works', async () => {
    const lines = chat();
    const ran = (ui().vtankModel.source as unknown as { __ran: string[] }).__ran;
    expect(ui().serverAutomationBlock).toBe(NO_AUTOMATION_LINE);
    // Pause is VTank's Start/Stop, F9 Mag-Tools' One Touch Heal (their default keys).
    expect(ui().automationHotkey('Pause')).toBe(false);
    expect(ui().automationHotkey('Pause', true)).toBe(false);
    expect(ui().automationHotkey('F9')).toBe(false);
    expect(ui().automationHotkey('KeyQ')).toBe(false);
    expect(lines).toEqual([NO_AUTOMATION_LINE]);
    expect(ran).toEqual([]);
    // A command typed there (main.ts asks for the same line): throttled with it.
    ui().sayServerAutomationBlock();
    expect(lines).toHaveLength(1);
    ui().serverAutomationSaidAt = -Infinity;
    ui().sayServerAutomationBlock();
    expect(lines).toEqual([NO_AUTOMATION_LINE, NO_AUTOMATION_LINE]);
    // UtilityBelt's NameTags toggle, bound to F10: the key fires it.
    const m = ui().vtankModel;
    const tags = m.offeredHotkeys().find((h: { id: string }) => h.id === 'UtilityBelt/NameTags');
    expect(m.hotkeys.assign(tags, 'F10')).toBe(true);
    expect(ui().automationHotkey('F10')).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(ran).toEqual(['/ub opt toggle Nametags.Enabled']);
    delete ui().addSystemMessage;
  });

  it('there /vt and the acting /ub verbs answer with the line through the window\'s command path; the reading /ub verbs run', async () => {
    const m = ui().vtankModel;
    const ran = (m.source as unknown as { __ran: string[] }).__ran;
    ran.length = 0;
    for (const l of ['/vt start', '/vt hotkeys', '/vtank stop', '/ub autovendor', '/ub use Kit', '/ub autostack', '/ub bc /say hi']) expect(await m.command(l), l).toEqual([NO_AUTOMATION_LINE]);
    expect(ran).toEqual([]);
    expect(await m.command('/ub opt toggle DungeonMaps.Enabled')).toEqual(['DungeonMaps.Enabled = true']);
    expect(ran).toEqual(['/ub opt toggle DungeonMaps.Enabled']);
  });

  it('there the Config page keeps its Enable Decal Plugins row, and it still switches the plugins off and on', () => {
    const PAGE_IDS = [0x10000208, 0x10000210, 0x10000211, 0x10000212, 0x10000213, 0x1000050c, 0x1000020d, 0x1000020e, 0x1000050b, 0x1000020f];
    const doc = H.win.document;
    ui().layoutRenderer = {
      renderPanel: (_id: number, parent: HTMLElement) => {
        const root = doc.createElement('div');
        parent.appendChild(root);
        const elements = new Map<number, HTMLElement>();
        for (const id of PAGE_IDS) {
          const el = doc.createElement('div');
          root.appendChild(el);
          elements.set(id, el);
          if (id === 0x10000211) for (const bid of [0x100001fc, 0x100001fd, 0x100001fe]) { const btn = doc.createElement('div'); btn.dataset.elementId = `0x${bid.toString(16)}`; el.appendChild(btn); }
        }
        return { root, elements, setState: () => {}, setText: () => {}, setInteractive: () => {}, setVisible: () => {}, setTexture: () => {}, onClick: () => {}, resizeSubtree: () => {}, close: () => { root.remove(); } };
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      render: (id: number, parent: HTMLElement) => (ui().layoutRenderer as any).renderPanel(id, parent),
    };
    const row = () => ui().optionsPanel?.querySelector(`[data-option-key="${DECAL_PLUGINS_OPTION_KEY}"]`) as HTMLElement | null;
    if (ui().optionsPanelVisible) ui().toggleOptionsPanel();
    ui().optionsTab = 'config';
    ui().optionsSettings.optionsTab = 'config';
    ui().toggleOptionsPanel();
    expect(row()).not.toBeNull();
    expect(row()!.dataset.optionOn).toBe('1');
    ui().toggleOptionsPanel();
    // Their own switch: off takes the information tools away too, on brings them back, still without what acts.
    ui().setDecalPlugins(false);
    expect(bar()).toBeNull();
    expect(aux('ub-main')).toBeNull();
    expect(ui().serverAutomationBlock).toBeNull();
    expect(store().getItem(decalPluginsStoreKey('eor'))).toBe('off');
    ui().setDecalPlugins(true);
    expect(barIds()).toEqual(INFO_ENTRIES);
    expect(ui().actingAutomationAvailable).toBe(false);
    store().removeItem(decalPluginsStoreKey('eor'));
  });

  it('forbidden → allowed (another world on the same page): VirindiTank\'s entry, the acting controls and hotkeys are back without a reload', () => {
    ui().toggleUbMainWindow(); ui().toggleMagToolsWindow(); ui().vtankModel.openHotkeys(); ui().toggleVirindiUis(); ui().toggleVcsWindow();
    ui().setServerAutomationPolicy(null);
    expect(ui().actingAutomationAvailable).toBe(true);
    expect(ui().serverAutomationBlock).toBeNull();
    expect(barIds()).toEqual(['vtank', ...INFO_ENTRIES]);
    // The open windows redrew with their acting controls.
    expect([...ui().hudContainer.querySelectorAll('[data-ub-button]')].map((e) => (e as HTMLElement).dataset.ubButton)).toEqual(expect.arrayContaining(['AutoVendorEnable', 'AutoTradeEnable', 'DungeonMapsEnabled']));
    const hotkeys = [...ui().hudContainer.querySelectorAll('[data-vhs-hotkey]')].map((e) => (e as HTMLElement).dataset.vhsHotkey);
    expect(hotkeys).toEqual(expect.arrayContaining(['VTank/Start/Stop', 'VTank/Target lock', 'UtilityBelt/AutoVendor', 'UtilityBelt/AutoVendorTestMode', 'Mag-Tools/One Touch Heal', 'UtilityBelt/NameTags']));
    expect([...ui().hudContainer.querySelectorAll('[data-virindi-ui]')].map((e) => (e as HTMLElement).dataset.virindiUi)).toEqual(['VT MiniRemote', 'Status HUD']);
    expect(ui().vtankModel.vvsWindows().map((w: { title: string }) => w.title)).toEqual(['Automation', 'Action History', 'Remote', 'Hotkeys']);
    ui().vcsUi.tab = 'Actions';
    ui().vtankWindows.get('vcs').redraw();
    expect(q('[data-vcs="action-do"]')).not.toBeNull();
    expect(q('[data-vcs="action-tell"]')).not.toBeNull();
    // The macro's window opens, and its key fires.
    ui().toggleAutomationWindow();
    expect(vtWin()).not.toBeNull();
    ui().toggleAutomationWindow();
    expect(ui().automationHotkey('Pause')).toBe(true);
    expect(ui().automationHotkey('F9')).toBe(true);
    closeAllAux();
  });

  it('a page that starts on a forbidden world has the information tools at once, and the rest on the next world', () => {
    ui().setAutomationSource(null);
    ui().setServerAutomationPolicy(NO_AUTOMATION_LINE);
    expect(bar()).toBeNull(); // nothing offered yet (the account lists)
    ui().setAutomationSource(source());
    expect(barIds()).toEqual(INFO_ENTRIES);
    ui().toggleStatusHud();
    expect(aux('status-hud')).not.toBeNull();
    ui().toggleAutomationWindow();
    expect(vtWin()).toBeNull();
    ui().setServerAutomationPolicy(null);
    expect(barIds()).toEqual(['vtank', ...INFO_ENTRIES]);
    expect(aux('status-hud')).not.toBeNull();
    ui().setServerAutomationPolicy(NO_AUTOMATION_LINE);
    expect(barIds()).toEqual(INFO_ENTRIES);
    expect(aux('status-hud')).not.toBeNull();
    closeAllAux();
  });

  it('every era: the rule takes only what acts in each, and each era\'s own plugin default is untouched', () => {
    for (const [era, dflt] of [['eor', true], ['classic-dereth', true], ['classicace-customdm', true], ['ac1999-retail', false]] as const) {
      store().clear();
      enter(era);
      expect(ui().decalPluginsOn, era).toBe(dflt);
      expect(barIds().includes('vtank'), era).toBe(dflt);
      ui().setServerAutomationPolicy(NO_AUTOMATION_LINE);
      expect(ui().decalPluginsOn, era).toBe(dflt);
      expect(ui().actingAutomationAvailable, era).toBe(false);
      expect(barIds(), era).toEqual(dflt ? INFO_ENTRIES : []);
      // AC1999's plugins are off by default: no line there (a plugin command stays retail's unknown command).
      expect(ui().serverAutomationBlock, era).toBe(dflt ? NO_AUTOMATION_LINE : null);
      ui().setServerAutomationPolicy(null);
      expect(barIds().includes('vtank'), era).toBe(dflt);
      expect(store().getItem(decalPluginsStoreKey(era)), era).toBeNull();
    }
  });
});
