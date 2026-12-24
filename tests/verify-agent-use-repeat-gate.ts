/**
 * BUG.agent-use-lost-to-repeat-gate (JawnTide, 2026-12-24): a routine closes a corpse by using it and reads the scroll it
 * took at once; retail's 0.2 s repeat gate (ItemHolder::UseObject @ 00588a80) dropped the second use with no line. A
 * player's repeat press is still dropped; an agent's use waits the gate out.
 */
import { describe, expect, it } from 'vitest';
import { UseRepeatGate } from '../packages/renderer/src/input/UseRepeatGate.ts';

function rig() {
  let t = 100;
  const queue: Array<{ at: number; f: () => void }> = [];
  const gate = new UseRepeatGate(() => t, (f, ms) => queue.push({ at: t + ms / 1000, f }));
  const sent: string[] = [];
  const use = (n: string) => { if (gate.pass()) sent.push(`${n}@${(t - 100).toFixed(2)}`); };
  const run = (to: number) => { queue.sort((a, b) => a.at - b.at); while (queue.length && queue[0].at <= to) { const q = queue.shift()!; t = q.at; q.f(); } t = to; };
  return { gate, sent, use, run };
}

describe('the 0.2 s use repeat gate', () => {
  it("a player's second press within 0.2 s is dropped, one after it is sent", () => {
    const { sent, use, run } = rig();
    use('corpse'); run(100.1); use('corpse'); run(100.25); use('corpse');
    expect(sent).toEqual(['corpse@0.00', 'corpse@0.25']);
  });
  it("an agent's use within it goes out as the gate opens, several in order", () => {
    const { gate, sent, use, run } = rig();
    for (const n of ['corpse', 'scroll', 'door']) gate.whenOpen(() => use(n));
    expect(sent).toEqual(['corpse@0.00']);
    run(101);
    expect(sent.map((s) => s.split('@')[0])).toEqual(['corpse', 'scroll', 'door']);
  });
  it("after a player's own use, an agent's waits too; with the gate open it goes at once", () => {
    const { gate, sent, use, run } = rig();
    use('npc'); run(100.05); gate.whenOpen(() => use('scroll')); run(101); gate.whenOpen(() => use('door'));
    expect(sent.map((s) => s.split('@')[0])).toEqual(['npc', 'scroll', 'door']);
    expect(sent[2]).toBe('door@1.00');
  });
});
