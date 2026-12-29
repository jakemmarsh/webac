/**
 * AGENT.partner-missed-tells (2026-12-29). An AI playing its player's second character took orders by tell from the
 * first, and missed three in one hunt: a wait for a task's end moved the last look past a tell it had not asked for, and
 * no later wait returned it; calls that ran for minutes said nothing of the ones that came meanwhile.
 *
 * Each tell reaches the AI once: by an observe, a wait that takes tells, or the head of an action's answer, whichever is
 * first, and also when that answer is the relay's or the daemon's "still in progress".
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { TabRelay } from '../packages/renderer/src/agent/relayTab.ts';
import type { AgentEvent, AgentObservation, AgentResult } from '../packages/renderer/src/agent/types.ts';
import { TOOLS, TOOL_CALLER, waitFilter, type ToolCaller } from '../tools/ac-agent/tools.ts';
import { pageCall, pageCallArgs } from '../tools/ac-agent/callDeadline.ts';
import { FakeHost } from './_harness/agentFake.ts';

type Fn = (...a: unknown[]) => unknown;
let host: FakeHost, api: AgentApi, s: Record<string, Fn>;
const tell = (words: string, from = 'Ann') => api.pushChat(`${from} tells you, "${words}"`, 0x03);
const wait = async (args: Record<string, unknown>, ms = 1000): Promise<string[]> => {
  const p = s.wait(waitFilter(args), ms) as Promise<AgentEvent[]>;
  await vi.advanceTimersByTimeAsync(ms);
  return (await p).filter((e) => e.type !== 'now').map((e) => e.text);
};
const peace = () => (s.combatMode('peace') as AgentResult).message;

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  host = new FakeHost();
  api = new AgentApi(host);
  s = api.surface() as Record<string, Fn>;
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('a wait', () => {
  /** A tell, then a newer event that a wait for something else hands back. */
  const steppedOver = async () => {
    s.observe();
    tell('stop, heal me');
    api.push('task-done', 'arrived at Bob');
    expect(await wait({ types: 'task-done' })).toEqual(['arrived at Bob']);
  };

  it('returns at once a tell an earlier wait stepped over, and only once', async () => {
    await steppedOver();
    expect(await wait({ types: 'tell,death' })).toEqual(['(tell) Ann tells you, "stop, heal me"']);
    expect(await wait({ types: 'tell,death' })).toEqual([]);
    expect(await wait({})).toEqual([]);
    expect((s.observe() as AgentObservation).chat).toEqual([]);
  });

  it('for anything returns it too, and so does one for something else that would end with nothing', async () => {
    await steppedOver();
    expect(await wait({})).toEqual(['(tell) Ann tells you, "stop, heal me"']);
    tell('come here');
    const p = s.wait(waitFilter({ types: 'target-died' }), 1000) as Promise<AgentEvent[]>;
    let ended = false;
    void p.then(() => { ended = true; });
    await vi.advanceTimersByTimeAsync(900);
    expect(ended).toBe(false); // it still waits its time out for what it asked
    await vi.advanceTimersByTimeAsync(200);
    expect((await p).map((e) => e.text)).toEqual(['(tell) Ann tells you, "come here"']);
    expect(await wait({ types: 'target-died' })).toEqual([]);
  });

  it('never brings back the AI\'s own tells, nor what an observe showed', async () => {
    s.observe();
    api.pushChat('You tell Ann, "on my way"', 0x04);
    api.push('task-done', 'arrived at Bob');
    await wait({ types: 'task-done' });
    expect(await wait({ types: 'tell' })).toEqual([]);
    tell('hello');
    s.observe();
    expect(await wait({ types: 'tell' })).toEqual([]);
  });

  it('chat_match finds a partner\'s fellowship line stepped over; an any wait is not flooded with old game lines', async () => {
    s.observe();
    api.pushChat('[Fellowship] Ann says, "pull the left one"', 0x13);
    api.pushChat('You receive 3 Pyreals.', 0x00);
    api.push('task-done', 'arrived at Bob');
    await wait({ types: 'task-done' });
    expect(await wait({})).toEqual([]);
    expect(await wait({ chat_match: '] Ann says' })).toEqual(['(channel) [Fellowship] Ann says, "pull the left one"']);
    expect(await wait({ chat_match: '] Ann says' })).toEqual([]);
  });

  it('since_seq works as before: exactly the events after it, shown or not', async () => {
    await steppedOver();
    const seq = api.currentSeq();
    expect(await wait({ types: 'tell', since_seq: seq })).toEqual([]);
    expect(await wait({ types: 'tell', since_seq: 0 })).toHaveLength(1);
    expect(await wait({ types: 'tell', since_seq: 0 })).toHaveLength(1);
  });

  it('a long fight\'s lines push no unread tell out, of the log or of the look that shows them', async () => {
    api.agentRunning = () => true;
    s.observe();
    tell('come back');
    for (let i = 0; i < 900; i++) api.pushChat(`You hit the Drudge for ${i} points.`, 0x16);
    expect(api.eventsSince(0).length).toBeLessThanOrEqual(420);
    const chat = (s.observe() as AgentObservation).chat;
    expect(chat).toHaveLength(41);
    expect(chat[0].text).toBe('Ann tells you, "come back"');
    // Read now: the next lines let it go.
    api.pushChat('x', 0x00);
    expect(api.eventsSince(0).some((e) => /come back/.test(e.text))).toBe(false);
  });

  it('an ac_note takes no unread tell with it', async () => {
    Object.assign(host, { journalLoad: () => null, journalSave: () => true });
    tell('wait for me');
    const c = { notice: null, connection: () => ({ account: 'a', characters: 'any', tab: 'on', character: host.me.name, screen: 'world' }), call: async (m: string, a: unknown[] = []) => s[m](...a) } as unknown as ToolCaller;
    const out = await TOOL_CALLER.run(c, () => TOOLS.find((t) => t.name === 'ac_note')!.run({ kind: 'event', text: 'met Ann' }));
    expect(out.text).toMatch(/^noted/);
    expect((s.observe() as AgentObservation).chat.map((l) => l.text)).toEqual(['Ann tells you, "wait for me"']);
  });
});

describe('an action\'s answer', () => {
  it('starts with the tells not shown yet, once, and no wait or look repeats them', async () => {
    s.observe();
    tell('stop,\nheal me');
    host.t += 12_000;
    tell('NOW');
    const lines = peace().split('\n');
    expect(lines.slice(0, 3)).toEqual(['UNREAD TELLS (2, oldest first):', '(tell) Ann tells you, "stop, heal me" (12 s ago)', '(tell) Ann tells you, "NOW" (0 s ago)']);
    expect(lines.length).toBeGreaterThan(3);
    expect(peace()).not.toMatch(/tells you/);
    expect(await wait({ types: 'tell' })).toEqual([]);
    expect(await wait({})).toEqual([]);
    expect((s.observe() as AgentObservation).chat).toEqual([]);
    tell('thanks');
    expect(await wait({ types: 'tell' })).toEqual(['(tell) Ann tells you, "thanks"']);
    expect(peace()).not.toMatch(/tells you/);
  });

  it('is bounded: five, and how many more; those stay unread', async () => {
    s.observe();
    for (let i = 1; i <= 7; i++) tell(`order ${i}`);
    const m = peace();
    expect(m).toMatch(/^UNREAD TELLS \(7, oldest first; 2 more not shown here: ac_wait types=tell\):/);
    expect(m.match(/tells you/g)).toHaveLength(5);
    expect(await wait({ types: 'tell' })).toEqual(['(tell) Ann tells you, "order 6"', '(tell) Ann tells you, "order 7"']);
  });

  it('the page\'s own stop, as the player takes over, takes none with it', () => {
    s.observe();
    tell('hi');
    s.stopMoving('player');
    expect(peace()).toMatch(/^UNREAD TELL:\n\(tell\) Ann tells you, "hi"/);
  });

  it('a routine\'s own looks leave them unread', () => {
    s.observe();
    tell('hi');
    api.snapshot(); api.look();
    expect(peace()).toMatch(/^UNREAD TELL:/);
  });
});

describe('a call still running at its deadline', () => {
  /** A follow of a fellow standing beside you: it runs until its duration is over. */
  const beside = () => { host.add({ guid: 0x50000010, name: 'Ann', itemType: 0x10, objectDescFlags: 0x8, x: host.me.x, y: host.me.y + 1, z: host.me.z }); };

  it('through the relay: "still in progress" carries them, and the late end takes none', async () => {
    beside();
    s.observe();
    const sent: Array<{ agentResult: { id: number; result: AgentResult } }> = [];
    const relay = new TabRelay((t) => sent.push(JSON.parse(t)), () => s);
    relay.on = true;
    let end!: (r: AgentResult) => void;
    vi.spyOn(api, 'follow').mockImplementation((() => new Promise((ok) => { end = ok as never; })) as never);
    const done = relay.handle({ id: 1, method: 'follow', args: ['Ann'], deadlineMs: 2000 });
    await vi.advanceTimersByTimeAsync(500);
    tell('stop');
    await vi.advanceTimersByTimeAsync(2000);
    await done;
    expect(sent[0].agentResult.result.message).toMatch(/^UNREAD TELL:\n\(tell\) Ann tells you, "stop" \(\d+ s ago\)\nfollow is still in progress/);
    // Comes after that answer, before the follow's own end, which nobody reads.
    tell('heal me');
    end({ ok: true, message: 'followed' });
    await vi.advanceTimersByTimeAsync(10);
    expect(peace()).toMatch(/^UNREAD TELL:\n\(tell\) Ann tells you, "heal me"/);
  });

  it('through the local daemon\'s page call as well; a wait and a read are left alone', async () => {
    let end!: (r: AgentResult) => void;
    vi.stubGlobal('__acAgent', { ...s, slow: () => new Promise((ok) => { end = ok as never; }), late: 1 });
    try {
      const p = pageCall(pageCallArgs('slow', [], 3000));
      tell('stop');
      await vi.advanceTimersByTimeAsync(3000);
      expect((await p as AgentResult).message).toMatch(/^UNREAD TELL:\n\(tell\) Ann tells you, "stop" .*\nslow is still in progress after 3 s/);
      end({ ok: true, message: 'x' });
      expect(pageCallArgs('wait', [], 60_000)[2]).toBeNull();
      expect(pageCallArgs('observe', [], 60_000)[2]).toBeNull();
      await expect(pageCall(pageCallArgs('nosuch', [], 1000))).rejects.toThrow('unknown agent method: nosuch');
    } finally { vi.unstubAllGlobals(); }
  });
});
