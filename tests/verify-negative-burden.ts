/**
 * BUG.negative-burden-display (2026-12-20) — a server can hold a negative EncumbranceVal (a fork with burden off
 * below level 10 sent 0, then subtracted each sold item's burden: -5106, then -5471 of 5250). The agent's line read
 * "burden -97% (-5106/5250)".
 *
 * Retail never shows a load below zero:
 *  - EncumbranceSystem::Load @ 0x004fcc40: 3 with no capacity, 0 for a negative encumbrance, else the ratio; every
 *    reader takes it through CACQualities::InqLoad @ 0x0058f130.
 *  - gmBackpackUI::SetLoadLevel @ 0x004a6ea0: load / 3 clamped to 0..1 for the meter, text floor(that x 300) + '%'.
 *  - gmUIElement_BurdenIndicator::Update @ 0x004e6ce0: load < 1 is the plain state.
 *  - CPlayerSystem::OnLoadChanged @ 0x0055f510 compares InqLoad's value with the last, so nothing below 0 reaches it.
 *  - EncumbranceSystem::LoadMod @ 0x004fcc70 is 1 under a load of 1 (run rate 0x006b0950, jump height 0x006b09b0).
 * ACE's EncumbranceSystem.GetBurden / GetBurdenMod are the same sums.
 *
 * Every case drives the shipped modules; the paths are shared by all three eras (the 1999 notice rules are run too).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { getBurden, getBurdenMod, getRunRate, getJumpHeight, getJumpVelocity } from '@ac/shared';
import { agentBurdenPercent, agentBurdenText } from '../packages/renderer/src/agent/burdenLine.ts';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { formatObservation } from '../packages/renderer/src/agent/format.ts';
import { burdenText1999 } from '../packages/renderer/src/ui/CharacterInfoReport.ts';
import { AC1999_ENCUMBRANCE_NOTICE, EOR_ENCUMBRANCE_NOTICE } from '../packages/renderer/src/ui/EncumbranceNotice.ts';
import { FakeHost } from './_harness/agentFake.ts';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';

const CAPACITY = 5250;
const BURDEN_STRIP = 0x100001ce;

describe('the load sums (EncumbranceSystem::Load / LoadMod)', () => {
  it('a negative encumbrance is a load of 0; zero and ordinary values are the ratio; no capacity is 3', () => {
    expect(getBurden(CAPACITY, -5471)).toBe(0);
    expect(getBurden(CAPACITY, -1)).toBe(0);
    expect(getBurden(CAPACITY, 0)).toBe(0);
    expect(getBurden(CAPACITY, 2625)).toBe(0.5);
    expect(getBurden(CAPACITY, 7875)).toBe(1.5);
    expect(getBurden(0, -5471)).toBe(3);
  });

  it('run rate and jump with a negative burden are the unburdened ones, never faster', () => {
    const neg = getBurden(CAPACITY, -5471);
    expect(getBurdenMod(neg)).toBe(1);
    expect(getRunRate(neg, 200)).toBe(getRunRate(0, 200));
    expect(getJumpHeight(neg, 200, 1)).toBe(getJumpHeight(0, 200, 1));
    expect(getJumpVelocity(neg, 200, 1)).toBe(getJumpVelocity(0, 200, 1));
    // The other direction: over capacity still slows.
    expect(getRunRate(getBurden(CAPACITY, 7875), 200)).toBeLessThan(getRunRate(0, 200));
  });

  it('the 1999 burden panel text is the not-overburdened line for a negative burden', () => {
    expect(burdenText1999(-5471, 35)).toBe(burdenText1999(0, 35));
    expect(burdenText1999(-5471, 35)).not.toMatch(/-\d/);
  });
});

describe('the agent\'s burden figures', () => {
  it('percent: never below 0; zero, ordinary and over-capacity values unchanged; 0 with no capacity', () => {
    expect(agentBurdenPercent(-5106, CAPACITY)).toBe(0);
    expect(agentBurdenPercent(-5471, CAPACITY)).toBe(0);
    expect(agentBurdenPercent(0, CAPACITY)).toBe(0);
    expect(agentBurdenPercent(2625, CAPACITY)).toBe(50);
    expect(agentBurdenPercent(13000, 10000)).toBe(130);
    expect(agentBurdenPercent(40000, 10000)).toBe(400);
    expect(agentBurdenPercent(100, 0)).toBe(0);
    expect(agentBurdenPercent(-100, 0)).toBe(0);
  });

  it('text: ordinary values read as before; a negative total says it is the server\'s and prints no negative', () => {
    expect(agentBurdenText(8000, 10000)).toBe('80% (8000/10000)');
    expect(agentBurdenText(0, CAPACITY)).toBe('0% (0/5250)');
    expect(agentBurdenText(13000, 10000)).toBe('130% (13000/10000)');
    expect(agentBurdenText(100, 0)).toBeUndefined();
    for (const total of [-5106, -5471, -1]) {
      const t = agentBurdenText(total, CAPACITY)!;
      expect(t.startsWith('0% (0/5250; the server\'s burden total is ')).toBe(true);
      expect(t).toContain(`${Math.abs(total).toLocaleString('en-US')} below zero`);
      expect(t).not.toMatch(/-\s*\d/);
    }
  });

  describe('through observe and the burden-effect lines', () => {
    let host: FakeHost;
    let api: AgentApi;
    beforeEach(() => {
      host = new FakeHost();
      api = new AgentApi(host);
    });

    it('observe prints 0% and the server note, with no negative figure and no heaviest list', () => {
      host.me.burden = agentBurdenText(-5106, CAPACITY);
      host.burdenPercent = () => agentBurdenPercent(-5106, CAPACITY);
      const line = formatObservation(api.observe()).split('\n').find((l) => l.includes('burden '))!;
      expect(line).toMatch(/burden 0% \(0\/5250; the server's burden total is 5,106 below zero/);
      expect(line).not.toMatch(/burden -|-\d+%|-5106|-5,106/);
      expect(line).not.toMatch(/heaviest/);
    });

    it('a negative total is no burden cost; over 100% still is', () => {
      expect(AgentApi.burdenCostText(agentBurdenPercent(-5471, CAPACITY))).toBeNull();
      expect(AgentApi.burdenCostText(agentBurdenPercent(0, CAPACITY))).toBeNull();
      expect(AgentApi.burdenCostText(agentBurdenPercent(13000, 10000))).toMatch(/×0\.70 now/);
    });
  });
});

describe('the inventory strip, the indicator and the notice (GameUI.setBurden)', () => {
  let H: GameUIFixture;
  const spew: string[] = [];
  beforeAll(async () => {
    H = await mountGameUI({ size: { innerWidth: 1600, innerHeight: 900 } });
    H.ui.layoutRenderer = {
      renderPanel: (_layoutId: number, parent: HTMLElement) => {
        const root = H.win.document.createElement('div');
        parent.appendChild(root);
        const elements = new Map<number, HTMLElement>();
        for (const id of [0x100001cd, BURDEN_STRIP, 0x100001cf, 0x100001d0]) {
          const el = H.win.document.createElement('div');
          root.appendChild(el);
          elements.set(id, el);
        }
        return { root, elements, setText: () => {}, close: () => { root.remove(); } };
      },
    };
    H.ui.displayErrorText = (t: string) => { spew.push(t); };
    H.ui.setSidePackGuids([0x50000001]);
    if (!H.ui.inventoryVisible) H.ui.toggleInventory();
  });
  afterAll(() => H.teardown());
  beforeEach(() => { H.ui.setBurden(0, CAPACITY); H.ui.setEncumbranceNotice(EOR_ENCUMBRANCE_NOTICE); spew.length = 0; });

  const strip = (): { text: string; cover: string } => {
    const r = H.ui.inventoryBurdenReadout;
    return { text: r.text.textContent, cover: r.cover.style.height };
  };

  it('a negative EncumbranceVal draws 0% and an empty meter, as zero does', () => {
    H.ui.setBurden(0, CAPACITY);
    const zero = strip();
    expect(zero).toEqual({ text: '0%', cover: '58px' });
    for (const total of [-5106, -5471, -1, -50000]) {
      H.ui.setBurden(total, CAPACITY);
      expect(strip()).toEqual(zero);
    }
    // A full rebuild (setInventoryData) reads the same.
    H.ui.setInventoryData([], [], -5471, CAPACITY);
    expect(strip()).toEqual(zero);
  });

  it('ordinary and over-capacity values are unchanged', () => {
    for (const [cur, text] of [[2625, '50%'], [5250, '100%'], [7875, '150%'], [15750, '300%'], [40000, '300%']] as const) {
      H.ui.setBurden(cur, CAPACITY);
      expect(strip().text).toBe(text);
    }
    H.ui.setBurden(15750, CAPACITY);
    expect(strip().cover).toBe('0px');
  });

  it('the indicator stays in its plain state below zero and still steps at 100% and 200%', () => {
    const state = (cur: number): number => { H.ui.setBurden(cur, CAPACITY); return H.ui.burdenIndicatorState; };
    expect(state(-5471)).toBe(0xe);
    expect(state(0)).toBe(0xe);
    expect(state(5249)).toBe(0xe);
    expect(state(5250)).toBe(0xf);
    expect(state(10500)).toBe(0x10);
    expect(state(-1)).toBe(0xe);
  });

  it('end of retail: no notice while the total moves below zero or back to it; the crossings still say theirs once', () => {
    H.ui.setBurden(-5106, CAPACITY);
    H.ui.setBurden(-5471, CAPACITY);
    H.ui.setBurden(0, CAPACITY);
    H.ui.setBurden(-97, CAPACITY);
    expect(spew).toEqual([]);
    H.ui.setBurden(5300, CAPACITY);
    expect(spew).toEqual(['You are encumbered!']);
    H.ui.setBurden(-5471, CAPACITY);
    H.ui.setBurden(11000, CAPACITY);
    expect(spew).toEqual(['You are encumbered!', 'You are severely encumbered!']);
  });

  it('AC1999 rules: nothing printed for a negative total either', () => {
    H.ui.setEncumbranceNotice(AC1999_ENCUMBRANCE_NOTICE);
    spew.length = 0;
    H.ui.setBurden(-5106, CAPACITY);
    H.ui.setBurden(-5471, CAPACITY);
    H.ui.setBurden(0, CAPACITY);
    expect(spew).toEqual([]);
    H.ui.setBurden(5300, CAPACITY);
    expect(spew).toEqual(['You are encumbered']);
  });
});
