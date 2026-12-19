/**
 * AGENT.logout — ac_logout: the agent logs the character out of the world to
 * character select through the confirmed logout the Options panel's Exit to
 * Character Selection reaches (GameUI.callbacks.onLogout, LogoutFlow), waits
 * for the server's CharacterLogOff to bring character select up, and says what
 * the server did. (Prod, 2026-12-18: asked to "get somewhere safe and log
 * off", the hosted agent had no way to and left the character standing in
 * town.)
 *
 * The agent API runs on the shared fake host; the tool runs through a caller
 * as the bridge's /mcp builds it. No era branch exists in this path: every
 * era asks the same way and waits for its own server (pinned below).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi';
import { READ_METHODS } from '../packages/renderer/src/agent/claudeControl';
import {
  LOG_OFF_MID_AIR_TEXT, LOGGING_OFF_TEXT, endCharacterSessionOutcome, type ConfirmedLogoutDeps,
} from '../packages/renderer/src/session/LogoutFlow';
import { FakeHost } from './_harness/agentFake';
import { LOCAL_ONLY_TOOLS, TOOLS, TOOL_CALLER, formatStatus, type ToolCaller } from '../tools/ac-agent/tools';
import { HOSTED_CALL_MS, HOSTED_MAX_WAIT_MS, hostedCallDeadlineMs, scopeRefusal } from '../services/ws-tcp-bridge/src/mcpHttp';
import { HOSTED_GUIDE } from '../tools/ac-agent/hostedGuide';

const CHARS = [{ name: 'Jake', pendingDeletion: false }, { name: 'Jakemule', pendingDeletion: false }];
type Outcome = ReturnType<FakeHost['logout']> | 'sent' | 'deferred' | 'mid-air' | 'not-in-world';

/** A character in the world on a host whose server answers a logout after `serverMs` (null: never). */
function worldHost(serverMs: number | null = 4000) {
  const host = new FakeHost();
  host.me = { ...host.me, name: 'Jake' };
  const asked: number[] = [];
  let pendingAt: number | null = null;
  let outcome: Outcome = 'sent';
  Object.assign(host, {
    characterList: () => CHARS,
    enterCharacter: (n: string) => { host.me = { ...host.me, name: n }; host.screenName = 'world'; return null; },
    logout: () => {
      if (outcome === 'mid-air' || outcome === 'not-in-world') return outcome;
      asked.push(host.t);
      pendingAt = host.t;
      return outcome;
    },
  });
  const api = new AgentApi(host);
  /** The game's clock and the page's timers together; the fake server's CharacterLogOff lands when its time comes. */
  const advance = async (ms: number): Promise<void> => {
    for (let t = 0; t < ms; t += 250) {
      host.t += 250;
      if (serverMs !== null && pendingAt !== null && host.t - pendingAt >= serverMs) { host.screenName = 'character-select'; pendingAt = null; }
      await vi.advanceTimersByTimeAsync(250);
    }
  };
  return { host, api, asked, advance, setOutcome: (o: Outcome) => { outcome = o; } };
}

describe('LogoutFlow: what the confirmed logout did', () => {
  function deps(over: Partial<ConfirmedLogoutDeps>) {
    const calls: string[] = [];
    const d: ConfirmedLogoutDeps = {
      onGround: true,
      spew: (t) => calls.push(`spew:${t}`),
      prepare: () => calls.push('prepare'),
      save: () => calls.push('save'),
      chatLine: (t) => calls.push(`chat:${t}`),
      send: () => calls.push('send'),
      requested: () => calls.push('requested'),
      defer: () => calls.push('defer'),
      ...over,
    };
    return { d, calls };
  }

  it('sent: the same RequestLogOff steps in the same order', () => {
    const { d, calls } = deps({});
    expect(endCharacterSessionOutcome(d)).toBe('sent');
    expect(calls).toEqual(['prepare', 'save', `chat:${LOGGING_OFF_TEXT}`, 'send', 'requested']);
  });

  it('mid-air: the retail refusal line, nothing sent or latched', () => {
    const { d, calls } = deps({ onGround: false, requestPending: true });
    expect(endCharacterSessionOutcome(d)).toBe('mid-air');
    expect(calls).toEqual([`spew:${LOG_OFF_MID_AIR_TEXT}`]);
  });

  it('deferred: behind an inventory request the line shows and the send waits', () => {
    const { d, calls } = deps({ requestPending: true });
    expect(endCharacterSessionOutcome(d)).toBe('deferred');
    expect(calls).toEqual(['save', `chat:${LOGGING_OFF_TEXT}`, 'defer']);
  });
});

describe('leaveWorld: the world to character select', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('asks the host\'s logout once, returns when character select shows, and enterWorld works afterwards', async () => {
    const { host, api, asked, advance } = worldHost(4000);
    expect(api.status()).toMatchObject({ screen: 'world', character: 'Jake' });
    const p = api.leaveWorld();
    await advance(6000);
    expect(await p).toEqual({ ok: true, message: 'Jake is logged out: the server sent the session back to character select 4 s after the logout was asked. ac_enter_world character=<name> enters again' });
    expect(asked).toHaveLength(1);
    expect(api.status()).toMatchObject({ screen: 'character-select', character: null, characters: CHARS });
    expect(await api.leaveWorld()).toEqual({ ok: true, message: 'already at character select (nobody is in the world)' });
    expect(asked).toHaveLength(1);
    const back = api.enterWorld('Jakemule');
    await advance(500);
    expect(await back).toEqual({ ok: true, message: 'in the world as Jakemule' });
    expect(host.screenName).toBe('world');
    // And a second logout, of the other character, is a new request.
    const again = api.leaveWorld();
    await advance(6000);
    expect((await again).message).toMatch(/^Jakemule is logged out: .* 4 s after/);
    expect(asked).toHaveLength(2);
  });

  it('the world fade of its own logout is portal space and is waited through', async () => {
    const { host, api, asked, advance } = worldHost(8000);
    const p = api.leaveWorld();
    await advance(3250);
    host.screenName = 'portal-space'; // LOG_OFF_DELAY_ANIM_TIME later the world fades into the tunnel
    await advance(6000);
    expect(await p).toMatchObject({ ok: true, message: expect.stringContaining('character select 8 s after') });
    expect(asked).toHaveLength(1);
  });

  it('refuses where there is no world to leave, and in portal space, without asking', async () => {
    const { host, api, asked } = worldHost();
    host.screenName = 'loading';
    expect(await api.leaveWorld()).toEqual({ ok: false, message: 'not in the world (the screen is loading)' });
    host.screenName = 'character-create';
    expect(await api.leaveWorld(true)).toEqual({ ok: false, message: 'not in the world (the screen is character-create)' });
    host.screenName = 'portal-space';
    expect(await api.leaveWorld(true)).toEqual({ ok: false, message: 'in portal space: wait until you arrive (ac_wait), then log out' });
    expect(asked).toEqual([]);
  });

  it('with monsters attacking it is refused and names them; force=true logs out and says who was on him', async () => {
    const { host, api, asked, advance } = worldHost(4000);
    host.add({ guid: 0x80000080, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 22 });
    api.pushChat('The Drudge Skulker hits your chest for 6 points of bludgeoning damage!', 0x15);
    api.pushChat('You evaded the Drudge Skulker!', 0x15);
    api.pushChat('The Olthoi Noble hits your head for 40 points of slashing damage!', 0x15); // nothing of that name in sight
    const refused = await api.leaveWorld();
    expect(refused.ok).toBe(false);
    expect(refused.message).toMatch(/^2 attacking Jake: Drudge Skulker #80000080 \(2× in 10 s\), .*Olthoi Noble.*\. The character stays in the world, and can be hit, until the server finishes the logout: get clear first \(ac_walk_to flee=true\), or ac_logout force=true to log out anyway$/);
    expect(asked).toEqual([]);
    const p = api.leaveWorld(true);
    await advance(5000);
    const forced = await p;
    expect(forced.ok).toBe(true);
    expect(forced.message).toMatch(/^logged out with 2 attacking \(Drudge Skulker #80000080 \(2× in 10 s\), .*Olthoi Noble.*\); Jake is logged out: /);
    expect(asked).toHaveLength(1);
  });

  it('attack lines older than 10 s are nobody on him: no refusal', async () => {
    const { host, api, asked, advance } = worldHost(4000);
    host.add({ guid: 0x80000080, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 22 });
    api.pushChat('The Drudge Skulker hits your chest for 6 points of bludgeoning damage!', 0x15);
    host.t += 11_000;
    const p = api.leaveWorld();
    await advance(5000);
    expect((await p).message).toMatch(/^Jake is logged out: /);
    expect(asked).toHaveLength(1);
  });

  it('mid-air: the client\'s refusal is reported and nothing is pending, so the next call asks afresh', async () => {
    const { api, asked, advance, setOutcome } = worldHost(4000);
    setOutcome('mid-air');
    expect(await api.leaveWorld()).toEqual({ ok: false, message: 'not logged out: the client refuses a logout off the ground ("Cannot log off while in mid-air."). Land, then ac_logout again' });
    expect(asked).toEqual([]);
    setOutcome('sent');
    const p = api.leaveWorld();
    await advance(5000);
    expect((await p).ok).toBe(true);
    expect(asked).toHaveLength(1);
  });

  it('a host with no world (the session ended between the look and the press) says so', async () => {
    const { api, setOutcome } = worldHost();
    setOutcome('not-in-world');
    expect(await api.leaveWorld()).toEqual({ ok: false, message: 'not in the world' });
  });

  it('a slow server: says what it waits on after 18 s, asks only once, and a repeat call picks the same logout up', async () => {
    const { api, asked, advance } = worldHost(24_000); // e.g. a player killer's 20 s longer logout
    const p = api.leaveWorld();
    await advance(19_000);
    expect(await p).toEqual({ ok: false, message: 'logout asked 18 s ago; the server has not logged Jake out yet (screen: world). It is asked once: ac_logout again keeps waiting for it, ac_status shows the screen. A player killer\'s logout takes about 20 s longer' });
    const again = api.leaveWorld();
    await advance(7000);
    expect(await again).toMatchObject({ ok: true, message: expect.stringContaining('character select 24 s after the logout was asked') });
    expect(asked).toHaveLength(1);
  });

  it('a logout that waits behind an item request says so', async () => {
    const { api, advance, setOutcome } = worldHost(null);
    setOutcome('deferred');
    const p = api.leaveWorld(false, 2000);
    await advance(3000);
    expect((await p).message).toBe('logout asked 2 s ago (it waits behind an item request\'s reply and goes out by itself once that comes); the server has not logged Jake out yet (screen: world). It is asked once: ac_logout again keeps waiting for it, ac_status shows the screen. A player killer\'s logout takes about 20 s longer');
  });

  it('a request 90 s old with the character still in the world went nowhere: the next call asks again', async () => {
    const { host, api, asked, advance } = worldHost(null);
    const p = api.leaveWorld(false, 1000);
    await advance(1500);
    expect((await p).ok).toBe(false);
    host.t += AgentApi.LOGOUT_STALE_MS;
    const again = api.leaveWorld(false, 1000);
    await advance(1500);
    expect((await again).message).toMatch(/^logout asked 1 s ago/);
    expect(asked).toHaveLength(2);
  });

  it('a walk under way is cancelled by the logout', async () => {
    const { host, api, advance } = worldHost(4000);
    host.add({ guid: 0x80000090, name: 'Lifestone', x: 120, y: 60 });
    const acting = (): { task: string | null } => (api.surface() as unknown as { acting(): { task: string | null } }).acting();
    void api.walkTo(0x80000090);
    expect(acting()).toMatchObject({ task: expect.any(String) });
    const p = api.leaveWorld();
    await advance(5000);
    expect((await p).ok).toBe(true);
    expect(acting().task).toBeNull();
  });

  it('every era takes this one path: whatever course its server takes, the answer is its time to character select', async () => {
    // End of retail / Dark Majesty (ACE, GDLE): the LogOut motion, then CharacterLogOff. AC1999: its server plays the
    // Sanctuary gesture (no LogOut motion in the 1999 tables; docs/ac1999-support.md), then the same CharacterLogOff.
    for (const [era, serverMs] of [['end-of-retail', 5000], ['dark-majesty', 6000], ['ac1999', 9000]] as const) {
      const { api, asked, advance } = worldHost(serverMs);
      const p = api.leaveWorld();
      await advance(serverMs + 1000);
      expect(await p, era).toEqual({ ok: true, message: `Jake is logged out: the server sent the session back to character select ${serverMs / 1000} s after the logout was asked. ac_enter_world character=<name> enters again` });
      expect(asked, era).toHaveLength(1);
    }
  });
});

describe('ac_logout, the tool', () => {
  const tool = (n: string) => TOOLS.find((t) => t.name === n)!;
  function caller(api: AgentApi) {
    const calls: Array<{ method: string; args: unknown[]; timeoutMs?: number }> = [];
    const surface = api.surface() as unknown as Record<string, (...a: unknown[]) => unknown>;
    const c: ToolCaller = {
      notice: null, maxWaitMs: HOSTED_MAX_WAIT_MS,
      connection: () => ({ account: 'jake', characters: 'any', tab: 'on', character: null, screen: null }),
      call: async <T>(method: string, args: unknown[] = [], timeoutMs?: number) => { calls.push({ method, args, timeoutMs }); return (await surface[method](...args)) as T; },
    };
    return { c, calls };
  }
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('is served by the hosted connector, takes force, and calls the page\'s leaveWorld', async () => {
    expect(tool('ac_logout')).toBeTruthy();
    expect(LOCAL_ONLY_TOOLS.has('ac_logout')).toBe(false);
    expect(Object.keys(tool('ac_logout').props)).toContain('force');
    const { api, advance, asked } = worldHost(4000);
    const { c, calls } = caller(api);
    const p = TOOL_CALLER.run(c, () => tool('ac_logout').run({}));
    await advance(5000);
    expect((await p).text).toMatch(/^Jake is logged out: /);
    expect(calls).toEqual([{ method: 'leaveWorld', args: [false], timeoutMs: 25_000 }]);
    expect(asked).toHaveLength(1);
    // ac_status then reports character select, and ac_enter_world enters again.
    expect((await TOOL_CALLER.run(c, () => tool('ac_status').run({}))).text).toContain('screen: character-select\ncharacters: Jake, Jakemule. Enter with ac_enter_world.');
    const back = TOOL_CALLER.run(c, () => tool('ac_enter_world').run({ character: 'Jake' }));
    await advance(500);
    expect((await back).text).toBe('in the world as Jake');
  });

  it('force=true reaches the page; a refusal comes back as the tool\'s text', async () => {
    const { host, api, advance } = worldHost(4000);
    host.add({ guid: 0x80000080, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 22 });
    api.pushChat('The Drudge Skulker hits your chest for 6 points of bludgeoning damage!', 0x15);
    const { c, calls } = caller(api);
    expect((await TOOL_CALLER.run(c, () => tool('ac_logout').run({}))).text).toMatch(/1 attacking Jake: Drudge Skulker #80000080 .*ac_logout force=true/);
    const p = TOOL_CALLER.run(c, () => tool('ac_logout').run({ force: true }));
    await advance(5000);
    expect((await p).text).toMatch(/^logged out with 1 attacking /);
    expect(calls.map((x) => x.args)).toEqual([[false], [true]]);
  });

  it('the page\'s wait fits the hosted call deadline, so the answer is the logout\'s own and not "still in progress"', () => {
    expect(hostedCallDeadlineMs('leaveWorld', 25_000)).toBe(HOSTED_CALL_MS);
    expect(AgentApi.LOGOUT_WAIT_MS).toBeLessThan(HOSTED_CALL_MS - 2000);
  });

  it('is Claude\'s acting call (refused while the player has control), and a character-scoped grant keeps its rule', () => {
    expect(READ_METHODS.has('leaveWorld')).toBe(false);
    expect(scopeRefusal(['Jake'], 'Jake', 'leaveWorld', [false])).toBeNull();
    expect(scopeRefusal(['Jake'], 'Mule', 'leaveWorld', [false])).toBe('this connection plays only Jake; Mule is in the world');
  });

  it('the guides name it', () => {
    expect(HOSTED_GUIDE).toContain('ac_logout');
    expect(formatStatus(null, { screen: 'character-select', character: null, characters: CHARS, goal: null }, null)).toContain('Enter with ac_enter_world.');
  });
});
