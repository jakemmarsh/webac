/**
 * BUG.agent-buff-components-unlisted — a mage's supplies line stopped naming the Copper Scarabs its buffs take, with the
 * stack still in the pack (2026-12-27): only spells cast in the last 30 minutes counted, and buffs are cast less often.
 */
import { describe, expect, it } from 'vitest';
import { SupplyWatch, type SupplyInput, type SupplySpell } from '../packages/renderer/src/agent/supplies.ts';
import type { AgentItem } from '../packages/renderer/src/agent/types.ts';

const MIN = 60_000;
const BOLT: SupplySpell = { id: 1, name: 'Bolt', components: ['Iron Scarab'] };
const BUFF: SupplySpell = { id: 2, name: 'Buff', components: ['Copper Scarab'] };
const pack = (copper: number): AgentItem[] => [['Iron Scarab', 90], ['Copper Scarab', copper]]
  .filter(([, n]) => n).map(([name, stack], i) => ({ guid: i + 1, name, stack, where: 'pack' })) as unknown as AgentItem[];
const input = (now: number, copper: number, over: Partial<SupplyInput> = {}): SupplyInput => ({
  now, items: pack(copper), trained: (s) => s === 'War Magic', strongest: () => [BOLT], booster: () => undefined,
  componentsRequired: true, buffPass: [BUFF, BUFF], ...over,
});
/** Buffed at 0, only bolts since; the text 40 minutes on. */
function later(copper: number, over: Partial<SupplyInput> = {}): { text: string; crossed: string[] } {
  const w = new SupplyWatch();
  w.noteCast(BUFF, 0, true); w.noteCast(BOLT, 0, true);
  w.look(input(0, 40, over));
  w.noteCast(BOLT, 39 * MIN, true);
  const r = w.look(input(40 * MIN, copper, over));
  return { text: r.lines.map((l) => l.text).join('; '), crossed: r.crossed };
}

describe('what the running routine\'s buffs take', () => {
  it('is still listed when they were last cast over 30 minutes ago', () => {
    expect(later(40).text).toMatch(/Copper Scarab 40/);
  });
  it('is warned of when it runs out in that time', () => {
    const r = later(0);
    expect(r.text).toMatch(/Copper Scarab 0 OUT/);
    expect(r.crossed.join()).toMatch(/OUT OF component Copper Scarab/);
  });
  it('without a routine an old buff\'s components leave the line, as before', () => {
    expect(later(40, { buffPass: [] }).text).not.toMatch(/Copper/);
  });
  it('a server that charges none lists none', () => {
    expect(later(0, { componentsRequired: false }).text).not.toMatch(/components/);
  });
});
