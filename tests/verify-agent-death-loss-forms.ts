/**
 * BUG.agent-death-loss-1999-form (2026-12-19). An AC1999 archer died and chat had the server's own "You've lost 56
 * Pyreals and your <boots>!", while observe's deaths line said "0 pyreals lost in all … nothing dropped (or its line
 * not in yet)". Two causes:
 *
 * - The AC1999 server joins the last item with " and " and no comma (reference/ac1999/Server/Source/Player.cpp
 *   sendLostItemMessage); the parser split only on ", " (ACE Player_Death.DropMessage's form), so coins and item came
 *   out as one item and 0 pyreals.
 * - That server sends the line inside OnDeath itself, so it can reach the client before the tick that sees the death.
 *   A line with no death to attach to was thrown away.
 *
 * Both servers' forms are built here the way each server builds them, and the tally is driven through the real AgentApi.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { formatObservation } from '../packages/renderer/src/agent/format.ts';
import { lossText, parseDeathLoss } from '../packages/renderer/src/agent/deathLines.ts';
import { FakeHost, run } from './_harness/agentFake.ts';

/** ACE Player_Death.DropMessage: ", " between entries, ", and " before the last; coins as "N Pyreals"; "your " on the rest. */
function aceLine(coins: number, items: string[]): string {
  const entries = [...(coins ? [`${coins.toLocaleString('en-US')} Pyreal${coins === 1 ? '' : 's'}`] : []), ...items.map((i) => `your ${i}`)];
  return `You've lost ${entries.map((e, i) => (i === 0 ? e : `, ${i === entries.length - 1 ? 'and ' : ''}${e}`)).join('')}!`;
}

/** AC1999 sendLostItemMessage: coins first, ", " between items, " and your " before the last item with no comma. */
function line1999(coins: number, items: string[]): string {
  let out = "You've lost ";
  let comma = false;
  let first = true;
  if (coins > 0) { out += `${coins.toLocaleString('en-US')} Pyreal${coins > 1 ? 's' : ''}`; comma = true; first = false; }
  items.forEach((name, i) => {
    const last = i === items.length - 1;
    if (comma && !last) out += ', '; else comma = true;
    if (!last || first) { out += 'your '; first = false; } else out += ' and your ';
    out += name;
  });
  return `${out}!`;
}

describe('parseDeathLoss: every form either server sends', () => {
  const cases: Array<[number, string[]]> = [
    [56, []], [1, []], [0, ['Studded Leather Boots']], [56, ['Studded Leather Boots']],
    [0, ['Bracelet', 'Necklace']], [1556, ['Bracelet', 'Necklace']], [4948, ['Necklace', 'Bracelet', 'Malachite']],
    [0, ['Bracelet', 'Necklace', 'Wand']],
  ];
  for (const [coins, items] of cases) {
    it(`${coins} pyreals + ${items.length} item(s): the AC1999 line and the ACE line read the same`, () => {
      expect(parseDeathLoss(line1999(coins, items))).toEqual({ pyreals: coins, items });
      expect(parseDeathLoss(aceLine(coins, items))).toEqual({ pyreals: coins, items });
    });
  }

  it('the reported AC1999 line', () => {
    expect(line1999(56, ['Studded Leather Boots'])).toBe("You've lost 56 Pyreals and your Studded Leather Boots!");
    const loss = parseDeathLoss("You've lost 56 Pyreals and your Studded Leather Boots!");
    expect(loss).toEqual({ pyreals: 56, items: ['Studded Leather Boots'] });
    expect(lossText(loss)).toBe('56 pyreals and Studded Leather Boots');
  });

  it('an " and " inside an item name is not a separator (the opposite failure)', () => {
    expect(parseDeathLoss("You've lost your Mortar and Pestle!")).toEqual({ pyreals: 0, items: ['Mortar and Pestle'] });
    expect(parseDeathLoss("You've lost 12 Pyreals and your Mortar and Pestle!")).toEqual({ pyreals: 12, items: ['Mortar and Pestle'] });
    expect(parseDeathLoss("You've lost 12 Pyreals, your Mortar and Pestle, and your Wand!")).toEqual({ pyreals: 12, items: ['Mortar and Pestle', 'Wand'] });
    expect(parseDeathLoss("You've lost your Mortar and Pestle and your Wand!")).toEqual({ pyreals: 0, items: ['Mortar and Pestle', 'Wand'] });
  });

  it('ACE stacks keep their count, coins listed last still count, other lines are not losses', () => {
    expect(parseDeathLoss("You've lost 22 Pyreals, your 5 Mana Stones, and your Wand!")).toEqual({ pyreals: 22, items: ['5 Mana Stones', 'Wand'] });
    expect(parseDeathLoss("You've lost your Wand, and 22 Pyreals!")).toEqual({ pyreals: 22, items: ['Wand'] });
    expect(parseDeathLoss("You've lost your Wand and 22 Pyreals!")).toEqual({ pyreals: 22, items: ['Wand'] });
    expect(parseDeathLoss('You lost the fight.')).toBeNull();
  });
});

describe('the deaths line takes the loss line whichever side of the death it lands on', () => {
  let host: FakeHost;
  let api: AgentApi;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    host = new FakeHost();
    host.me.level = 12;
    host.me.health = { current: 60, max: 60 };
    const wall = Date.UTC(2026, 11, 19, 10, 0);
    host.wallClock = () => wall + host.t;
    api = new AgentApi(host);
    run(api, host, 200, { physics: false });
  });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  const fall = (): void => { host.me.dead = true; host.me.health = { current: 0, max: 60 }; };
  const rise = (): void => { host.me.dead = false; host.me.health = { current: 60, max: 60 }; run(api, host, 200, { physics: false }); };

  it('AC1999 order: the loss line arrives before the client sees the death', () => {
    api.pushChat("You've lost 56 Pyreals and your Studded Leather Boots!", 0);
    fall();
    run(api, host, 400, { physics: false });
    const death = api.eventsSince().filter((e) => e.type === 'death');
    expect(death).toHaveLength(1);
    expect(death[0].text).toMatch(/this one cost 56 pyreals and Studded Leather Boots/);
    const obs = formatObservation(api.observe());
    expect(obs).toMatch(/deaths this session: you 1 \(1 in this landblock; 56 pyreals lost in all\)/);
    expect(obs).toMatch(/lost 56 pyreals and Studded Leather Boots/);
    expect(obs).not.toMatch(/not in yet/);
  });

  it('ACE order: the loss line arrives after the death, in the AC1999 wording too', () => {
    fall();
    run(api, host, 400, { physics: false });
    api.pushChat("You've lost 56 Pyreals and your Studded Leather Boots!", 0);
    run(api, host, 400, { physics: false });
    expect(formatObservation(api.observe())).toMatch(/56 pyreals lost in all\).*lost 56 pyreals and Studded Leather Boots/);
  });

  it('an early line is one death\'s only: a later death without a line does not inherit it, nor does one long after', () => {
    api.pushChat("You've lost 56 Pyreals and your Studded Leather Boots!", 0);
    fall();
    run(api, host, 400, { physics: false });
    rise();
    fall();
    run(api, host, 400, { physics: false });
    rise();
    expect(formatObservation(api.observe())).toMatch(/you 2 \(2 in this landblock; 56 pyreals lost in all\).*lost 56 pyreals and Studded Leather Boots.*nothing dropped \(or its line not in yet\)/);

    // A loss line with no death inside the window is not attached to a death a minute later.
    run(api, host, AgentApi.DEATH_LINE_MS + 1000, { physics: false });
    api.pushChat("You've lost 9 Pyreals!", 0);
    run(api, host, AgentApi.DEATH_LINE_MS + 50_000, { physics: false });
    fall();
    run(api, host, 400, { physics: false });
    expect(formatObservation(api.observe())).toMatch(/you 3 \(3 in this landblock; 56 pyreals lost in all\)/);
  });

  it('a line someone speaks is not a loss', () => {
    api.pushChat('Someone says, "You\'ve lost 500 Pyreals!"', 0x02);
    fall();
    run(api, host, 400, { physics: false });
    expect(formatObservation(api.observe())).toMatch(/0 pyreals lost in all/);
  });
});
