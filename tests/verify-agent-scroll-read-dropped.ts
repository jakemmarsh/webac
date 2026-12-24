/**
 * BUG.agent-scroll-read-dropped (JawnTide, 2026-12-24 20:41Z): every scroll a mage's routine read stood 10 s on
 * "no reply within 10 s", then read at the second try. ACE drops a scroll's use while the player is busy
 * (Scroll.ActOnUse: IsBusy; Player.StartPickup / EnqueuePickupDone hold it through a pickup's motion) and
 * Player.TryUseItem then sends UseDone at once. That UseDone ends the wait now. A read that works sends its lines first
 * and UseDone after (LastUseTime). Driven through the real AgentApi on the fake host.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import type { AgentItem } from '../packages/renderer/src/agent/types.ts';
import { FakeHost } from './_harness/agentFake.ts';

const SCROLL = 0x80006021;
const item = (name: string): AgentItem => ({ guid: SCROLL, name, itemType: 0x2000, where: 'main pack' }) as AgentItem;

async function timed<T>(api: AgentApi, host: FakeHost, p: Promise<T>, at: Array<[number, () => void]>): Promise<{ r: T | null; ms: number }> {
  let r: T | null = null, done = false, t = 0;
  void p.then((x) => { r = x; done = true; });
  for (; t < 30_000 && !done; t += 100) { for (const [ms, f] of at) if (ms === t) f(); host.t += 100; await vi.advanceTimersByTimeAsync(100); api.tick(); }
  return { r, ms: t };
}

describe('reading a scroll the server drops', () => {
  let host: FakeHost, api: AgentApi;
  beforeEach(() => { vi.useFakeTimers(); host = new FakeHost(); api = new AgentApi(host); host.inv = [item('Scroll of Flame Bolt II')]; });
  afterEach(() => { vi.useRealTimers(); });

  it('UseDone with nothing done ends the wait in ~1.5 s and says it was not read', async () => {
    const { r, ms } = await timed(api, host, api.use(SCROLL), [[200, () => api.pushUseDone(0, 'None', null)]]);
    expect(r!.ok).toBe(false);
    expect(r!.message).toMatch(/the server ended the use and nothing came of it, so it is not read/);
    expect(ms).toBeLessThan(2500);
  });

  it('a read that works is answered by its lines, as before', async () => {
    const { r } = await timed(api, host, api.use(SCROLL), [[1800, () => { host.inv = []; api.pushChat('You learn the Flame Bolt II spell.'); }], [3000, () => api.pushUseDone(0, 'None', null)]]);
    expect(r!.ok).toBe(true);
    expect(r!.message).toMatch(/You learn the Flame Bolt II spell/);
  });

  it('other carried items keep waiting past UseDone (a gem\'s effect can come after it)', async () => {
    host.inv = [item('Lugian Citadel Portal Gem')];
    const { r, ms } = await timed(api, host, api.use(SCROLL), [[200, () => api.pushUseDone(0, 'None', null)]]);
    expect(r!.message).toMatch(/no reply within 10 s/);
    expect(ms).toBeGreaterThan(9000);
  });
});
