/**
 * BUG.agent-use-before-npc-teleport: an NPC whose script ends in a teleport (the Timaru Gate Keeper, wcid 11406: a line,
 * a Tell 1 s later, Safe Harbor cast on you 1 s after that). The use answered on its first line, and the use sent next set
 * off walking before the teleport landed. Driven through the real AgentApi on the fake host.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const KEEPER = 0x71db6001, CHEST = 0x71db6002;

async function settle<T>(api: AgentApi, host: FakeHost, p: Promise<T>, ms = 40_000): Promise<{ r: T; ms: number }> {
  let out: { r: T } | null = null;
  void p.then((r) => { out = { r }; });
  let t = 0;
  for (; t < ms && !out; t += 100) { run(api, host, 100); await Promise.resolve(); await Promise.resolve(); }
  expect(out, 'the call ended').not.toBeNull();
  return { r: out!.r, ms: t };
}

describe('a use of an NPC waits out what its script does', () => {
  let host: FakeHost;
  let api: AgentApi;
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    host.wall = () => false;
    host.add({ guid: KEEPER, name: 'Gate Keeper', itemType: 0x10, x: host.me.x + 2, y: host.me.y });
    host.add({ guid: CHEST, name: 'Lever', itemType: 0x80, x: host.me.x, y: host.me.y + 2 });
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  const script = (teleports: boolean) => (g: number): boolean => {
    host.sent.push(`use ${g.toString(16)}`);
    if (g !== KEEPER) { api.pushChat('The lever clicks.', 0x00); return true; }
    setTimeout(() => api.pushChat('Gate Keeper says, "Stand still."', 0x02), 200);
    setTimeout(() => api.pushChat('Gate Keeper tells you, "Go safely."', 0x03), 1200);
    if (teleports) {
      setTimeout(() => { host.screenName = 'portal-space'; }, 2300);
      setTimeout(() => { host.screenName = 'world'; host.me.x += 60; }, 6000);
    }
    return true;
  };

  it('answers once you are on your way, and the next use goes only after you land', async () => {
    host.use = script(true);
    const { r } = await settle(api, host, api.use(KEEPER));
    expect(host.screenName).toBe('portal-space');
    expect(r.ok).toBe(true);
    expect(r.message).toMatch(/Go safely/);
    expect(r.message).toMatch(/you are in portal space/);
    const x0 = host.me.x;
    host.add({ guid: CHEST, name: 'Lever', itemType: 0x80, x: host.me.x + 60, y: host.me.y + 2 });
    const next = await settle(api, host, api.use(CHEST));
    expect(host.me.x - x0).toBeCloseTo(60, 0);
    expect(next.r.ok).toBe(true);
    expect(host.sent.filter((s) => s.startsWith('use '))).toEqual([`use ${KEEPER.toString(16)}`, `use ${CHEST.toString(16)}`]);
  });

  it('one that only talks answers with all it said, soon after its last word', async () => {
    host.use = script(false);
    const { r, ms } = await settle(api, host, api.use(KEEPER));
    expect(r.message).toMatch(/Stand still[\s\S]*Go safely/);
    expect(r.message).not.toMatch(/portal space/);
    expect(ms).toBeLessThan(1200 + AgentApi.NPC_SCRIPT_GAP_MS + 800);
  });

  it('nothing else waits: a lever answers as quickly as before', async () => {
    host.use = script(false);
    const { ms } = await settle(api, host, api.use(CHEST));
    expect(ms).toBeLessThan(AgentApi.NPC_SCRIPT_GAP_MS + 200);
  });
});
