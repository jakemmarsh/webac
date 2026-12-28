/**
 * BUG.agent-summon-no-reply (JawnTide, 2026-12-28): using a summoning essence brought the pet out and the use answered
 * "no reply within 10 s". ACE's PetDevice.ActOnUse says nothing on success, only the charge it took; the pet's own
 * CreateObject names its owner (_pet_owner). Driven through the real AgentApi on the fake host.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi, type AgentHostObject } from '../packages/renderer/src/agent/AgentApi.ts';
import type { AgentItem } from '../packages/renderer/src/agent/types.ts';
import { FakeHost, HOLTBURG } from './_harness/agentFake.ts';

const ESSENCE = 0x80006021;
const pet = (guid: number, petOwner: number | undefined, name = "Claude Test's Spectre"): AgentHostObject =>
  ({ guid, name, itemType: 0x10, objectDescFlags: 0, cell: HOLTBURG, x: 82, y: 20, z: 94, petOwner });

async function timed<T>(api: AgentApi, host: FakeHost, p: Promise<T>, at: Array<[number, () => void]>): Promise<{ r: T | null; ms: number }> {
  let r: T | null = null, done = false, t = 0;
  void p.then((x) => { r = x; done = true; });
  for (; t < 30_000 && !done; t += 100) { for (const [ms, f] of at) if (ms === t) f(); host.t += 100; await vi.advanceTimersByTimeAsync(100); api.tick(); }
  return { r, ms: t };
}

describe('using a summoning essence', () => {
  let host: FakeHost, api: AgentApi;
  beforeEach(() => {
    vi.useFakeTimers(); host = new FakeHost(); api = new AgentApi(host);
    host.inv = [{ guid: ESSENCE, name: 'Acid Spectre Essence (50)', itemType: 0x80, where: 'main pack' } as AgentItem];
  });
  afterEach(() => { vi.useRealTimers(); });

  it('answers with the pet as soon as it appears', async () => {
    const { r, ms } = await timed(api, host, api.use(ESSENCE), [[400, () => host.objs.set(0x80000abc, pet(0x80000abc, host.me.guid))]]);
    expect(r!.ok).toBe(true);
    expect(r!.message).toContain("it summoned Claude Test's Spectre #80000abc");
    expect(r!.message).not.toMatch(/no reply/);
    expect(ms).toBeLessThan(4000);
  });

  it("another player's pet, or yours already out, is no answer", async () => {
    host.objs.set(0x80000abc, pet(0x80000abc, host.me.guid));
    const { r } = await timed(api, host, api.use(ESSENCE), [[400, () => host.objs.set(0x80000abd, pet(0x80000abd, 0x50000099, "Other's Spectre"))]]);
    expect(r!.message).toMatch(/no reply within 10 s/);
    expect(r!.message).not.toMatch(/summoned/);
  });

  it('a refusal is still said, with no summons', async () => {
    const { r } = await timed(api, host, api.use(ESSENCE), [[400, () => api.pushChat('You must be a Necromancer to use the Acid Spectre Essence (50)')]]);
    expect(r!.message).toMatch(/You must be a Necromancer/);
    expect(r!.message).not.toMatch(/summoned/);
  });
});
