/**
 * BUG.agent-use-player-refused — ac_use on another player opens a trade, as a double-click does. A player's description
 * says ItemUseable No (1), which the agent took for "a creature with no use" and refused before anything was sent;
 * retail tests that very bit to open the trade (the UseObject arm @ 00588460). Found on local GDL, 2026-12-31.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import type { AgentResult } from '../packages/renderer/src/agent/types.ts';
import { FakeHost, HOLTBURG, run } from './_harness/agentFake.ts';

const PLAYER_FLAG = 0x8;
let host: FakeHost;
let api: AgentApi;
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  host = new FakeHost();
  api = new AgentApi(host);
});
afterEach(() => { api.routine.stop(); vi.useRealTimers(); vi.restoreAllMocks(); });

async function use(name: string): Promise<AgentResult | null> {
  let out: AgentResult | null = null;
  void api.use(name).then((r) => { out = r; });
  for (let t = 0; t < 20_000 && !out; t += 100) { run(api, host, 100); await Promise.resolve(); await Promise.resolve(); }
  return out;
}
const beside = (name: string, objectDescFlags: number): void => {
  host.add({ guid: 0x50000011, name, itemType: 0x10, objectDescFlags, cell: HOLTBURG, x: host.me.x + 1, y: host.me.y, z: host.me.z, useability: 1 });
};

describe('using a creature the server marks ItemUseable No', () => {
  it('another player: the use goes out, which opens the trade', async () => {
    beside('Holdrun Probe', PLAYER_FLAG | 0x10);
    const r = await use('Holdrun Probe');
    expect(r?.message).not.toMatch(/can't be used/);
    expect(host.sent.filter((s) => s.startsWith('use '))).toHaveLength(1);
  });
  it('a monster with no use is still refused, and nothing is sent', async () => {
    beside('Pumpkin Lord', 0x10);
    const r = await use('Pumpkin Lord');
    expect(r?.ok).toBe(false);
    expect(r?.message).toMatch(/can't be used: the server marks it unusable/);
    expect(host.sent.filter((s) => s.startsWith('use '))).toEqual([]);
  });
});
