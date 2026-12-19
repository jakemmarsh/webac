/**
 * A target the server no longer has (Bulwark, 2026-10-11): the client kept
 * a dead Drudge Skulker, every TargetedMeleeAttack came back AttackDone
 * ActionCancelled with no swing (ACE Player_Melee: target == null →
 * OnAttackDone, silently), and the attack task kept cycling attack heights.
 * Now a few empty attack ends stop it with the reason, and a kill line naming
 * the target is its death even while the client still shows it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

describe('attacking a target the server has finished with', () => {
  let host: FakeHost;
  let api: AgentApi;
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    host.me.combatMode = 'melee';
    host.add({ guid: 0x8000c72a, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 21.5 });
  });
  afterEach(() => vi.useRealTimers());

  it('stops after three attack ends with no swing, and says why', async () => {
    // Each attack request: the server ends it at once (AttackDone), no combat line.
    host.attack = (g: number) => { host.sent.push(`attack ${g.toString(16)}`); setTimeout(() => api.pushAttackDone(), 100); };
    host.attackPending = () => false;
    const since = api.observe().seq;
    expect(api.attack('Drudge Skulker').ok).toBe(true);
    run(api, host, 8000, { physics: false });
    const done = api.eventsSince(since).filter((e) => e.type === 'task-done' || e.type === 'target-lost').map((e) => e.text);
    expect(done.some((t) => /server won't attack it/.test(t))).toBe(true);
    expect(done.some((t) => /ended 3 attacks on Drudge Skulker at once, with no swing/.test(t))).toBe(true);
    expect(host.sent).toContain('cancel');
  });

  it('swings in between keep it going', () => {
    let n = 0;
    host.attack = (g: number) => {
      host.sent.push(`attack ${g.toString(16)}`);
      setTimeout(() => { api.pushChat(`You hit Drudge Skulker for ${++n} points of bludgeoning damage!`, 0x16); api.pushAttackDone(); }, 100);
    };
    host.attackPending = () => false;
    const since = api.observe().seq;
    api.attack('Drudge Skulker');
    run(api, host, 8000, { physics: false });
    expect(api.eventsSince(since).some((e) => e.type === 'target-lost')).toBe(false);
  });

  it('a kill line naming it is no kill while the client still shows it alive (it names no id); its Dead motion is', () => {
    // A namesake's line came first and "killed" #8000c3b3 at 80% (stream 2026-10-17 15:56:39Z): only the guid's own
    // evidence counts. A target the server already removed ends on the empty-ends rule (the tests above).
    host.attack = (g: number) => { host.sent.push(`attack ${g.toString(16)}`); };
    const since = api.observe().seq;
    api.attack('Drudge Skulker');
    run(api, host, 500, { physics: false });
    api.pushChat('You killed the Drudge Skulker!', 0x16);
    run(api, host, 500, { physics: false });
    expect(api.eventsSince(since).filter((e) => e.type === 'target-died')).toEqual([]);
    host.dying.add(0x8000c72a);
    run(api, host, 200, { physics: false });
    expect(api.eventsSince(since).filter((e) => e.type === 'target-died').map((e) => e.text)).toEqual(['Drudge Skulker #8000c72a died']);
  });

  it('the kill line of the previous Skulker does not end the attack on the next one', () => {
    host.add({ guid: 0x8000c72b, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 81, y: 21.5 });
    host.attack = (g: number) => { host.sent.push(`attack ${g.toString(16)}`); };
    api.pushChat('You killed the Drudge Skulker!', 0x16);
    host.objs.delete(0x8000c72a);
    const since = api.observe().seq;
    api.attack(0x8000c72b);
    run(api, host, 2000, { physics: false });
    expect(api.eventsSince(since).some((e) => e.type === 'target-died')).toBe(false);
    expect(host.sent).toContain('attack 8000c72b');
  });
});

// BUG.commence-twice-busy-pin — the attack loop held every send while the client's busy count was up, with no limit:
// a count nothing released (the AC1999 server's second CommenceAttack) left "attacking" with nothing sent, for ever.
describe('an attack held by the busy count', () => {
  let host: FakeHost;
  let api: AgentApi;
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    host.me.combatMode = 'missile';
    host.add({ guid: 0x8000c72a, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 21.5 });
    host.attack = (g: number) => { host.sent.push(`attack ${g.toString(16)}`); };
  });
  afterEach(() => vi.useRealTimers());

  it('waits for a use that ends, then sends (unchanged)', () => {
    let busy = true;
    host.busy = () => busy;
    const since = api.observe().seq;
    api.attack('Drudge Skulker');
    run(api, host, 3000, { physics: false });
    expect(host.sent.filter((x) => x.startsWith('attack '))).toEqual([]);
    busy = false;
    run(api, host, 500, { physics: false });
    expect(host.sent.filter((x) => x.startsWith('attack '))).toEqual(['attack 8000c72a']);
    expect(api.eventsSince(since).some((e) => /never finished/.test(e.text))).toBe(false);
  });

  it('a busy count that never comes down holds it BUSY_WAIT_MS, then it goes out and says so once', () => {
    host.busy = () => true;
    const since = api.observe().seq;
    api.attack('Drudge Skulker');
    run(api, host, AgentApi.BUSY_WAIT_MS - 500, { physics: false });
    expect(host.sent.filter((x) => x.startsWith('attack '))).toEqual([]);
    run(api, host, 1000, { physics: false });
    expect(host.sent.filter((x) => x.startsWith('attack '))).toEqual(['attack 8000c72a']);
    // Still busy: later sends of the same attack are not held again, and the line is not repeated.
    run(api, host, 6000, { physics: false });
    expect(host.sent.filter((x) => x.startsWith('attack ')).length).toBeGreaterThan(1);
    const said = api.eventsSince(since).filter((e) => /waited 10\.\d s for a cast or use that never finished/.test(e.text));
    expect(said.length).toBe(1);
  });
});

// The local AC1999 server, 2026-12-18: the last arrow went, the server put the character in peace, and the order
// stayed "attacking" with nothing sent.
describe('out of ammunition ends the attack order', () => {
  let host: FakeHost;
  let api: AgentApi;
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    host.me.combatMode = 'missile';
    host.add({ guid: 0x8000c72a, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 21.5 });
    host.attack = (g: number) => { host.sent.push(`attack ${g.toString(16)}`); };
  });
  afterEach(() => vi.useRealTimers());

  it('the server\'s line stops it with the reason, and an attack ordered after it goes out', () => {
    const since = api.observe().seq;
    api.attack('Drudge Skulker');
    run(api, host, 1000, { physics: false });
    expect(host.sent.filter((x) => x.startsWith('attack '))).toEqual(['attack 8000c72a']);
    api.pushChat('You are out of ammunition!', 0x1a);
    host.me.combatMode = 'peace';
    run(api, host, 300, { physics: false });
    const ev = api.eventsSince(since);
    expect(ev.filter((e) => e.type === 'target-lost').map((e) => e.text)).toEqual(['Drudge Skulker #8000c72a: you are out of ammunition']);
    expect(ev.some((e) => e.type === 'task-done' && /out of ammunition/.test(e.text))).toBe(true);
    expect(api.hasTask).toBe(false);
    expect(host.sent).toContain('cancel');
    // Arrows wielded again: a new order sends at once; the old line is not read again.
    host.me.combatMode = 'missile';
    host.sent.length = 0;
    const again = api.observe().seq;
    expect(api.attack('Drudge Skulker').ok).toBe(true);
    run(api, host, 1000, { physics: false });
    expect(host.sent.filter((x) => x.startsWith('attack '))).toEqual(['attack 8000c72a']);
    expect(api.eventsSince(again).some((e) => e.type === 'target-lost')).toBe(false);
  });

  it('a line about someone else\'s arrows or an ordinary miss does not', () => {
    const since = api.observe().seq;
    api.attack('Drudge Skulker');
    run(api, host, 500, { physics: false });
    api.pushChat('Rytheran says, "You are out of ammunition!"', 0x02);
    api.pushChat('Drudge Skulker evaded your attack.', 0x16);
    run(api, host, 500, { physics: false });
    expect(api.eventsSince(since).some((e) => e.type === 'target-lost')).toBe(false);
  });
});

describe('a fellow out of sight in a dungeon (Bulwark, 2026-10-11)', () => {
  const DUNGEON = 0x01d90000;
  let host: FakeHost;
  let api: AgentApi;
  beforeEach(() => {
    vi.useFakeTimers();
    host = new FakeHost();
    api = new AgentApi(host);
    host.me.cell = (DUNGEON | 0x0110) >>> 0;
    // Cell 0x0110 sees 0x0111, not 0x0130 (ACE sends only what's in the PVS).
    (host as unknown as { cellSees: (a: number, b: number) => boolean | null }).cellSees = (a, b) => (a & 0xffff) === (b & 0xffff) || (b & 0xffff) === 0x0111;
    (host as unknown as { fellows: () => unknown[] }).fellows = () => [{ guid: 0x50000002, name: 'Claude Arcanist', health: { cur: 50, max: 50 }, stamina: { cur: 1, max: 1 }, mana: { cur: 1, max: 1 } }];
  });
  afterEach(() => vi.useRealTimers());

  it('a fellow in a cell out of sight is out of sight, not at its last position', () => {
    host.add({ guid: 0x50000002, name: 'Claude Arcanist', itemType: 0x10, cell: (DUNGEON | 0x0130) >>> 0, x: 80, y: 40 });
    const obs = api.observe();
    // No distance as if in view; where the client last placed her, said as that (2026-10-16 09:29Z: walk_to goes there).
    expect(obs.fellows).toEqual([{ name: 'Claude Arcanist', healthPct: 100, lastSeen: '20 m N of you' }]);
    expect(obs.nearby.some((o) => o.name === 'Claude Arcanist')).toBe(false);
    host.objs.get(0x50000002)!.cell = (DUNGEON | 0x0111) >>> 0;
    expect(api.observe().fellows?.[0].dist).toBeCloseTo(20, 0);
  });

  it('walk_to a fellow who is not in view says so', async () => {
    const r = await api.walkTo('Claude Arcanist');
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/Claude Arcanist is in your fellowship but not in view.*ask in \/f where they are/);
  });
});
