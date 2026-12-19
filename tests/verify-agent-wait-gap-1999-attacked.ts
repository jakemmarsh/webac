/**
 * BUG.agent-1999-attacked-channel + BUG.agent-wait-gap (2026-12-19). An AC1999 archer's ac_wait
 * types=task-done,aggro,attacked,cast-at-you heard nothing while a monster attacked, and nothing told it its walk had
 * ended.
 *
 * - The 1999 client posts every combat notification on one channel, Combat (0x06); the end-of-retail client posts the
 *   incoming ones as CombatEnemy (0x15). The agent read "attacked" from 0x15 alone, so on AC1999 there was no attacked
 *   event, no attacker, and no walk ever stopped for a hit. Now told by the line's words on channel 6.
 * - A wait counts from the newest event the last wait handed back. An event before it that the earlier wait had not
 *   asked for (a task's end under a chat wait) was never handed to any wait: kept now for the next wait that asks.
 * - An observe is a look too (the next wait starts after it) and printed no task's end: it now says the tasks that
 *   ended since the last look.
 *
 * The lines are built by the shipped formatters (ServerMessageText), driven through the real AgentApi on the fake host.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { formatObservation } from '../packages/renderer/src/agent/format.ts';
import { attackerNotificationLine, defenderNotificationLine, evasionAttackerLine, evasionDefenderLine } from '../packages/renderer/src/ui/ServerMessageText.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

const hit = { name: 'Drudge Skulker', damageType: 1, severity: 0.2, damage: 14, critical: false, bodyPart: 3 };

async function settle<T>(api: AgentApi, host: FakeHost, p: Promise<T>, ms: number, each?: () => void): Promise<T | null> {
  let out: T | null = null;
  let done = false;
  void p.then((x) => { out = x; done = true; });
  for (let t = 0; t < ms && !done; t += 100) { each?.(); run(api, host, 100); await Promise.resolve(); await Promise.resolve(); }
  return out;
}

describe('an attack at you is told in both clients\' chat channels', () => {
  it('end of retail: CombatEnemy (0x15) lines; your own blows (CombatSelf) are not', () => {
    const d = defenderNotificationLine('eor', hit);
    expect(d.type).toBe(0x15);
    expect(AgentApi.incomingAttackLine(d.text, d.type)).toBe(true);
    const e = evasionDefenderLine('Drudge Skulker', 'eor');
    expect(AgentApi.incomingAttackLine(e.text, e.type)).toBe(true);
    const a = attackerNotificationLine('eor', hit);
    expect(AgentApi.incomingAttackLine(a.text, a.type)).toBe(false);
    const ea = evasionAttackerLine('Drudge Skulker', 'eor');
    expect(AgentApi.incomingAttackLine(ea.text, ea.type)).toBe(false);
  });
  it('AC1999: all four come on Combat (0x06); the two at you are told by their words', () => {
    const d = defenderNotificationLine('ac1999', hit);
    expect(d.type).toBe(0x06);
    expect(AgentApi.incomingAttackLine(d.text, d.type)).toBe(true);
    const e = evasionDefenderLine('Drudge Skulker', 'ac1999');
    expect(e.type).toBe(0x06);
    expect(AgentApi.incomingAttackLine(e.text, e.type)).toBe(true);
    const a = attackerNotificationLine('ac1999', hit);
    expect(a.type).toBe(0x06);
    expect(AgentApi.incomingAttackLine(a.text, a.type)).toBe(false);
    const ea = evasionAttackerLine('Drudge Skulker', 'ac1999');
    expect(AgentApi.incomingAttackLine(ea.text, ea.type)).toBe(false);
  });
  it('other lines on those channels and elsewhere are not', () => {
    expect(AgentApi.incomingAttackLine('You have entered the Fellowship channel.', 0x06)).toBe(false);
    expect(AgentApi.incomingAttackLine('Drudge Skulker hits you for 14 points of slashing damage!', 0x00)).toBe(false);
    expect(AgentApi.incomingAttackLine('Someone says, "it hit you for 14 points"', 0x02)).toBe(false);
  });
});

describe('a hit during a walk, and what the next wait and observe hear of it', () => {
  let host: FakeHost;
  let api: AgentApi;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    host = new FakeHost();
    api = new AgentApi(host);
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  for (const era of ['eor', 'ac1999'] as const) {
    it(`${era}: the hit ends the walk with a task-done, and a wait that slept through the walk's start hears both`, async () => {
      const walk = api.walkTo('300m north', { timeoutMs: 600_000 });
      // A wait during the walk: nothing yet.
      expect(await settle(api, host, api.wait({ types: ['task-done', 'aggro', 'attacked', 'cast-at-you'] }, 20_000), 21_000)).toEqual([]);
      const line = defenderNotificationLine(era, { ...hit, damage: Math.ceil(host.me.health.max * 0.3) });
      api.pushChat(line.text, line.type);
      const r = (await settle(api, host, walk, 5000))!;
      expect(r.message).toMatch(/stopped [\d.]+ m short: you're under attack/);
      // Other calls meanwhile (none of them a look), then the wait.
      api.inventory();
      run(api, host, 3000);
      const evs = (await settle(api, host, api.wait({ types: ['task-done', 'aggro', 'attacked', 'cast-at-you'] }, 20_000), 1000))!;
      expect(evs.map((e) => e.type)).toEqual(expect.arrayContaining(['attacked', 'task-done']));
      expect(evs.find((e) => e.type === 'task-done')!.text).toMatch(/under attack/);
    });
  }

  it('a wait for other things steps over the walk\'s end; the next wait that asks for it still gets it, once', async () => {
    const walk = api.walkTo('300m north', { timeoutMs: 600_000 });
    run(api, host, 20_000);
    const line = defenderNotificationLine('ac1999', { ...hit, damage: Math.ceil(host.me.health.max * 0.3) });
    api.pushChat(line.text, line.type);
    await settle(api, host, walk, 5000);
    api.pushChat('Someone says, "hello"', 0x02);
    const chat = (await settle(api, host, api.wait({ types: ['chat'] }, 5000), 1000))!;
    expect(chat.some((e) => /hello/.test(e.text))).toBe(true);
    expect(chat.some((e) => e.type === 'task-done')).toBe(false);
    const next = (await settle(api, host, api.wait({ types: ['task-done', 'attacked'] }, 5000), 1000))!;
    expect(next.map((e) => e.type)).toEqual(expect.arrayContaining(['attacked', 'task-done']));
    // Handed over once: the wait after it sleeps.
    expect(await settle(api, host, api.wait({ types: ['task-done', 'attacked'] }, 3000), 4000)).toEqual([]);
  });

  it('a task-done a newer order made history is not carried over', async () => {
    const walk = api.walkTo('300m north', { timeoutMs: 600_000 });
    run(api, host, 20_000);
    api.stopMoving();
    await settle(api, host, walk, 1000);
    api.pushChat('Someone says, "hello"', 0x02);
    await settle(api, host, api.wait({ types: ['chat'] }, 5000), 1000);
    // A new order since: the old walk's end is history (answeredTaskDone), carried or not.
    const second = api.walkTo('300m south', { timeoutMs: 600_000 });
    expect(await settle(api, host, api.wait({ types: ['task-done'] }, 3000), 4000)).toEqual([]);
    api.stopMoving();
    await settle(api, host, second, 1000);
  });

  it('an observe between says the task that ended since the last look, and what it showed is not said again', async () => {
    api.playerObserve();
    const walk = api.walkTo('300m north', { timeoutMs: 600_000 });
    run(api, host, 20_000);
    const line = defenderNotificationLine('ac1999', { ...hit, damage: Math.ceil(host.me.health.max * 0.3) });
    api.pushChat(line.text, line.type);
    await settle(api, host, walk, 5000);
    run(api, host, 4000);
    const obs = api.playerObserve();
    expect(obs.tasksEnded).toHaveLength(1);
    expect(obs.tasksEnded![0]).toMatch(/^walking .*stopped [\d.]+ m short: you're under attack.* \(\d+ s ago\)$/);
    expect(formatObservation(obs)).toMatch(/ENDED since your last look: walking .*under attack/);
    expect(api.playerObserve().tasksEnded).toBeUndefined();
    // A routine's look (snapshot) takes nothing from the player's next observe.
    const w2 = api.walkTo('300m north', { timeoutMs: 600_000 });
    run(api, host, 20_000);
    api.stopMoving();
    await settle(api, host, w2, 1000);
    api.snapshot();
    expect(api.playerObserve().tasksEnded).toHaveLength(1);
  });
});
