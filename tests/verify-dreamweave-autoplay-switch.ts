/**
 * DreamWeave fork, auto-play MVP task 2: the auto-play switch and the headless agent runtime.
 *
 * - `autoPlayAllowed()` is on exactly in the DreamWeave edition, whatever `features.automation` says.
 * - `guardStartAutoPlay` starts the agent runtime without the page API (exposeApi false), DreamWeave only.
 * - `pluginSurfacesAllowed()` keeps UB / VTank / Mag-Tools / GoArrow / Splitpea / maps off in DreamWeave
 *   even with auto-play on: it follows `automationAllowed()`, not the auto-play switch.
 * - `automationChatHandled` (main.ts's /ub, /vt, /mt, /goarrow, /automation routing) asks no handler while
 *   the plugin commands are unavailable.
 * - GameUI with no automation source has no plugin windows, and `?agent` stays off.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { autoPlayAllowed, resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { agentChatConsoleLine, automationChatHandled, guardStartAutoPlay, pluginSurfacesAllowed } from '../packages/renderer/src/dreamweave/automationEntry.js';
import { agentApiEnabled } from '../packages/renderer/src/agent/AgentApi.js';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';

const DW = { edition: 'dreamweave' as const, features: { automation: false } };
const WEBAC = { edition: 'webac' as const, features: { automation: true } };

afterEach(() => { resetEdition(); });

describe('auto-play switch', () => {
  it('autoPlayAllowed: on in DreamWeave, off upstream, unaffected by features.automation', () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } }); expect(autoPlayAllowed()).toBe(true);
    setEdition({ edition: 'webac', features: { automation: true } }); expect(autoPlayAllowed()).toBe(false);
    setEdition({ edition: 'webac', features: { automation: false } }); expect(autoPlayAllowed()).toBe(false);
  });

  it('guardStartAutoPlay starts the runtime without the API in DreamWeave only', () => {
    const calls: unknown[] = [];
    setEdition(DW); guardStartAutoPlay((x) => calls.push(x))(); expect(calls).toEqual([false]);
    setEdition(WEBAC); guardStartAutoPlay((x) => calls.push(x))(); expect(calls).toEqual([false]);
  });

  it('pluginSurfacesAllowed is false in DreamWeave even with auto-play on', () => {
    setEdition(DW); expect(autoPlayAllowed()).toBe(true); expect(pluginSurfacesAllowed()).toBe(false);
  });

  it('automationChatHandled: /vt /ub /mt /goarrow /automation reach no handler when unavailable', () => {
    const asked: string[] = []; const h = (n: string) => (_m: string) => (asked.push(n), true);
    for (const line of ['/vt start', '/ub help', '/mt help', '/goarrow on', '/automation pair X'])
      expect(automationChatHandled(line, { available: false, ub: h('ub'), vt: h('vt'), mag: h('mag'), goArrow: h('go'), automation: h('auto') })).toBe(false);
    expect(asked).toEqual([]);
    expect(automationChatHandled('/vt start', { available: true, vt: h('vt') })).toBe(true);
  });

  it('automationChatHandled: when available, handlers are asked in order ub, vt, mag, goArrow, automation and the first true wins', () => {
    const asked: string[] = [];
    const h = (n: string, answer: boolean) => (_m: string) => (asked.push(n), answer);
    expect(automationChatHandled('/x', { available: true, ub: h('ub', false), vt: h('vt', false), mag: h('mag', false), goArrow: h('go', true), automation: h('auto', true) })).toBe(true);
    expect(asked).toEqual(['ub', 'vt', 'mag', 'go']);
    asked.length = 0;
    expect(automationChatHandled('/x', { available: true, ub: h('ub', false), automation: h('auto', false) })).toBe(false);
    expect(asked).toEqual(['ub', 'auto']);
  });

  it('agentChatConsoleLine: upstream logs [AC:Chat] whenever an agent runs (API exposed or not); DreamWeave only with the API exposed', () => {
    setEdition(WEBAC);
    expect(agentChatConsoleLine(false, true)).toBe(true); // the relay's and automation access's agents (startAgent(false))
    expect(agentChatConsoleLine(true, true)).toBe(true);
    expect(agentChatConsoleLine(true, false)).toBe(false);
    expect(agentChatConsoleLine(false, false)).toBe(false);
    setEdition(DW);
    expect(agentChatConsoleLine(false, true)).toBe(false); // auto-play's headless routine
    expect(agentChatConsoleLine(true, true)).toBe(true);
    expect(agentChatConsoleLine(true, false)).toBe(false);
  });

  it('agentApiEnabled("?agent") stays false in DreamWeave with auto-play on (no window.__acAgent path)', () => {
    setEdition(DW); expect(agentApiEnabled('?agent')).toBe(false);
  });

  describe('GameUI under DreamWeave', () => {
    let H: GameUIFixture;
    beforeAll(async () => { H = await mountGameUI(); });
    afterAll(() => H.teardown());

    it('GameUI under DreamWeave: no automation source means automationAvailable false and no plugin window opens', () => {
      setEdition(DW); // never call setAutomationSource
      expect(autoPlayAllowed()).toBe(true);
      expect(H.ui.automationAvailable).toBe(false);
      H.ui.toggleAutomationWindow(); expect(H.container.querySelector('[data-vtank-window]')).toBeNull();
    });
  });
});
