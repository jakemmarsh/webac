/**
 * BUG.f4-panel-dom-leak — opening and closing the Fellowship page (F4) kept
 * every closed panel alive.
 *
 * tools/perf-soak.ts (150 min, 2026-12-19) saw DOM nodes 1.5k → 102k and
 * listeners 1.9k → 41k; tools/probe-panel-dom-leak.ts pinned it on F4:
 * 228 nodes + 42 listeners per open / close after a forced GC, every other
 * panel key 0. The page's empty state binds the four fellowship option
 * checkboxes, and each registered a repaint closure in a GameUI-lifetime
 * registry (so a Keyboard Config option command repaints the gem). The
 * closure held its checkbox, the checkbox its detached panel, and an entry
 * left only when that option's command was pressed.
 *
 * Behavioural: the real GameUI in happy-dom, the page cycled through
 * toggleSocialPage (what F4 dispatches), then a real GC: no closed panel may
 * still be reachable. The other direction too: after a reopen the checkboxes,
 * the option command's repaint and the Create button all still work.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { loadDomWindow, installDomGlobals, restoreDomGlobals } from './_harness/dom.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const domWindow: any = await loadDomWindow({ innerWidth: 1024, innerHeight: 768 });

const DOM_GLOBALS = ['window', 'document', 'localStorage', 'HTMLElement', 'Node', 'Event', 'MouseEvent', 'requestAnimationFrame', 'cancelAnimationFrame'] as const;

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

/** Let microtasks and due timers run, then collect; twice, as a finalizer can free more. */
async function collect(): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setTimeout(r, 10));
    gc();
  }
}

describe('BUG.f4-panel-dom-leak — a closed Fellowship page is not kept', () => {
  const saved: Partial<Record<(typeof DOM_GLOBALS)[number], unknown>> = {};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let ui: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let GameUI: any;
  let created: string[] = [];
  let optionToggles: Array<[number, boolean]> = [];
  /** Listeners on the document / window: adds minus removes. */
  let globalListeners = 0;

  const BTN_SLICES = [0x100002ce, 0x100002cf, 0x100002d0];
  const mk = (parent: HTMLElement, id: number): HTMLElement => {
    const el = domWindow.document.createElement('div');
    el.dataset.elementId = `0x${id.toString(16)}`;
    parent.appendChild(el);
    return el;
  };

  beforeAll(async () => {
    installDomGlobals(domWindow, DOM_GLOBALS, saved, 'animationFrame');
    const mod = await import('../packages/renderer/src/ui/GameUI.js');
    GameUI = mod.GameUI;
    const container = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(container);
    ui = new GameUI(container);
    // The resolved social container 0x21000031 with the fellowship pane's
    // DAT chrome, as verify-fellowship-create-button.ts stubs it.
    const IDS = [0x1000028b, 0x1000028c, 0x1000028e, 0x10000512, 0x1000053b, 0x10000290, 0x10000513, 0x10000291, 0x10000292, 0x1000054a];
    ui.layoutRenderer = {
      renderPanel: (_layoutId: number, parent: HTMLElement) => {
        const root = domWindow.document.createElement('div');
        parent.appendChild(root);
        const elements = new Map<number, HTMLElement>();
        for (const id of IDS) elements.set(id, mk(root, id));
        const pane = elements.get(0x10000292)!;
        const inFrame = mk(pane, 0x10000275);
        mk(inFrame, 0x10000276); mk(inFrame, 0x10000277); mk(inFrame, 0x10000278);
        mk(inFrame, 0x10000279).style.height = '487px';
        mk(inFrame, 0x1000027a);
        for (const id of [0x1000027b, 0x1000027c, 0x1000027d, 0x1000027e, 0x1000027f, 0x10000280]) {
          const btn = mk(inFrame, id);
          for (const sid of BTN_SLICES) mk(btn, sid);
        }
        const emptyFrame = mk(pane, 0x1000026b);
        mk(emptyFrame, 0x1000026c); mk(emptyFrame, 0x1000026d); mk(emptyFrame, 0x1000026e); mk(emptyFrame, 0x1000026f);
        for (const id of [0x10000270, 0x10000271, 0x10000272, 0x10000273]) mk(mk(emptyFrame, id), 0x10000328);
        const createBtn = mk(emptyFrame, 0x10000274);
        for (const sid of BTN_SLICES) mk(createBtn, sid);
        return {
          root, elements,
          setState: () => {}, setText: () => {}, setInteractive: () => {},
          setVisible: (id: number, on: boolean) => {
            const el = elements.get(id);
            if (el) el.style.display = on ? '' : 'none';
          },
          setTexture: () => {}, onClick: () => {}, close: () => { root.remove(); },
        };
      },
      render: (_layoutId: number, parent: HTMLElement) => (ui.layoutRenderer.renderPanel(_layoutId, parent)),
    };
    ui.callbacks.onCreateFellowship = (name: string) => { created.push(name); };
    ui.callbacks.onCharacterOptionToggle = (code: number, on: boolean) => { optionToggles.push([code, on]); };
    ui.setFellowshipData(null);
    ui.socialTab = 'fellowship';
    if (ui.socialPanelVisible) ui.toggleSocialPanel();

    for (const target of [domWindow.document, domWindow]) {
      const add = target.addEventListener.bind(target);
      const remove = target.removeEventListener.bind(target);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      target.addEventListener = (...a: any[]) => { globalListeners++; return add(...a); };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      target.removeEventListener = (...a: any[]) => { globalListeners--; return remove(...a); };
    }
  });
  afterAll(() => {
    restoreDomGlobals(DOM_GLOBALS, saved);
  });

  /** One F4 press: gmDefaultMap's Show/Hide Fellowship command. */
  const pressF4 = (): void => { ui.toggleSocialPage('fellowship'); };
  const gemOf = (panel: HTMLElement, id: number): HTMLElement =>
    panel.querySelector(`[data-element-id="0x${id.toString(16)}"]`) as HTMLElement;
  const click = (el: HTMLElement): void => { el.dispatchEvent(new domWindow.Event('click', { bubbles: true })); };

  it('20 open / close cycles leave no closed panel reachable and add no document / window listener', async () => {
    // Warm-up, as the probe does: a first open may build long-lived things once.
    pressF4(); pressF4();
    await collect();
    const listenersBefore = globalListeners;
    const closed: Array<WeakRef<HTMLElement>> = [];
    const cycle = (): void => {
      pressF4();
      expect(ui.socialPanelVisible).toBe(true);
      const panel = ui.socialPanel as HTMLElement;
      expect(panel.isConnected).toBe(true);
      expect(gemOf(panel, 0x10000270).dataset.optionKey).toBe('ignoreFellowshipRequests');
      closed.push(new WeakRef(panel));
      pressF4();
      expect(ui.socialPanelVisible).toBe(false);
      expect(panel.isConnected).toBe(false);
    };
    for (let i = 0; i < 20; i++) cycle();
    await collect();
    expect(closed.map((r, i) => (r.deref() !== undefined ? i : -1)).filter((i) => i >= 0)).toEqual([]);
    expect(globalListeners - listenersBefore).toBe(0);
  });

  it('tab switches inside the open panel (each one a rebuild) keep no replaced panel either', async () => {
    pressF4();
    const replaced: Array<WeakRef<HTMLElement>> = [];
    for (let i = 0; i < 10; i++) {
      replaced.push(new WeakRef(ui.socialPanel as HTMLElement));
      ui.toggleSocialPage('allegiance');
      replaced.push(new WeakRef(ui.socialPanel as HTMLElement));
      ui.toggleSocialPage('fellowship');
    }
    pressF4();
    await collect();
    expect(replaced.filter((r) => r.deref() !== undefined).length).toBe(0);
  });

  it('in a fellowship (rebuilt on every fellow update) and on the other social pages, no replaced panel is kept', async () => {
    ui.seedSocialTestData('fellowship');
    const replaced: Array<WeakRef<HTMLElement>> = [];
    const cycle = (i: number): void => {
      pressF4();
      replaced.push(new WeakRef(ui.socialPanel as HTMLElement));
      const fellow = ui.fellowship.fellows[0];
      ui.updateFellowshipMember({ ...fellow, healthCurrent: 10 + i });
      replaced.push(new WeakRef(ui.socialPanel as HTMLElement));
      for (const tab of ['friends', 'squelch', 'allegiance', 'fellowship']) {
        ui.toggleSocialPage(tab);
        replaced.push(new WeakRef(ui.socialPanel as HTMLElement));
      }
      pressF4();
      expect(ui.socialPanelVisible).toBe(false);
    };
    try {
      for (let i = 0; i < 10; i++) cycle(i);
    } finally {
      ui.seedSocialTestData('clear');
      ui.setFellowshipData(null);
      ui.socialTab = 'fellowship';
    }
    await collect();
    expect(replaced.map((r, i) => (r.deref() !== undefined ? i : -1)).filter((i) => i >= 0)).toEqual([]);
  });

  it('after a reopen the option checkboxes still toggle, send and repaint', () => {
    pressF4();
    const panel = ui.socialPanel as HTMLElement;
    const box = gemOf(panel, 0x10000273);
    expect(box.dataset.optionKey).toBe('shareFellowshipLoot');
    const before = box.dataset.optionOn;
    optionToggles = [];
    click(box);
    expect(box.dataset.optionOn).toBe(before === '1' ? '0' : '1');
    expect(optionToggles).toEqual([[GameUI.OPTIONS_TO_CHARACTER_OPTION.shareFellowshipLoot, before !== '1']]);
    click(box);
    expect(box.dataset.optionOn).toBe(before);
    pressF4();
  });

  it("an option's Keyboard Config command repaints the gem showing it, and only a shown one", () => {
    // A checkbox outside the social panel (the combat bar's are bound the same
    // way), so the repaint is the registry's own and not a panel re-render.
    const host = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(host);
    const row = (): HTMLElement => {
      const r = mk(host, 0x10000270);
      mk(r, 0x10000328);
      return r;
    };
    const shown = row();
    ui.bindDatOptionCheckbox(host, 0x10000270, 'Ignore Fellowship Requests', 'ignoreFellowshipRequests');
    const closedHost = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(closedHost);
    const gone = mk(closedHost, 0x10000270);
    mk(gone, 0x10000328);
    ui.bindDatOptionCheckbox(closedHost, 0x10000270, 'Ignore Fellowship Requests', 'ignoreFellowshipRequests');
    closedHost.remove();

    const before = shown.dataset.optionOn;
    expect(gone.dataset.optionOn).toBe(before);
    const code = GameUI.OPTIONS_TO_CHARACTER_OPTION.ignoreFellowshipRequests;
    expect(ui.togglePlayerOption(code)).toBe(true);
    expect(shown.dataset.optionOn).toBe(before === '1' ? '0' : '1');
    expect(gone.dataset.optionOn).toBe(before);
    expect(ui.togglePlayerOption(code)).toBe(true);
    expect(shown.dataset.optionOn).toBe(before);
    host.remove();
  });

  it('after a reopen Create Fellowship still enables on a name and fires', () => {
    pressF4();
    const panel = ui.socialPanel as HTMLElement;
    const input = panel.querySelector('.fellowship-name-input') as HTMLInputElement;
    const create = gemOf(panel, 0x10000274);
    expect(input.value).toBe('');
    expect(create.dataset.acState).toBe('d');
    input.value = 'Olthoi Hunters';
    input.dispatchEvent(new domWindow.Event('input', { bubbles: true }));
    expect(create.dataset.acState).toBe('1');
    created = [];
    click(create);
    expect(created).toEqual(['Olthoi Hunters']);
    pressF4();
  });
  // Sweep, the same shape: every centred dialog added its own window 'resize'
  // listener, which left only at the first resize after the dialog closed and
  // until then kept the closed dialog.
  /** Without a layout renderer the dialogs are the built plate (as verify-dialog-retail-chrome.ts drives them). */
  const withBuiltDialogs = async (run: () => void | Promise<void>): Promise<void> => {
    const lr = ui.layoutRenderer;
    ui.layoutRenderer = null;
    try { await run(); } finally { ui.layoutRenderer = lr; }
  };

  it('20 confirmation dialogs opened and answered add no window listener and keep no closed plate', () => withBuiltDialogs(async () => {
    const closed: Array<WeakRef<HTMLElement>> = [];
    const answers: boolean[] = [];
    const cycle = (): void => {
      ui.showConfirmationDialog('Do you accept?', (yes: boolean) => { answers.push(yes); });
      const plate = domWindow.document.querySelector('.ac-dialog-plate') as HTMLElement;
      expect(plate.style.transform).toBe('none');
      closed.push(new WeakRef(plate));
      const no = ([...domWindow.document.querySelectorAll('.ac-dialog-button')] as HTMLElement[])[1];
      no.dispatchEvent(new domWindow.MouseEvent('click', { bubbles: true }));
      expect(domWindow.document.querySelector('.ac-dialog-plate')).toBeNull();
    };
    cycle();
    await collect();
    const listenersBefore = globalListeners;
    for (let i = 0; i < 20; i++) cycle();
    expect(answers.length).toBe(21);
    expect(globalListeners - listenersBefore).toBe(0);
    await collect();
    expect(closed.map((r, i) => (r.deref() !== undefined ? i : -1)).filter((i) => i >= 0)).toEqual([]);
  }));

  it('a dialog that is up is still re-centred on whole pixels when the window resizes', () => withBuiltDialogs(() => {
    ui.showConfirmationDialog('Do you accept?', () => {});
    const plate = domWindow.document.querySelector('.ac-dialog-plate') as HTMLElement;
    const w = domWindow.innerWidth, h = domWindow.innerHeight;
    expect(plate.style.left).toBe(`${(w >> 1) - 200}px`);
    expect(plate.style.top).toBe(`${(h >> 1) - 47}px`);
    try {
      domWindow.innerWidth = 801; domWindow.innerHeight = 601;
      domWindow.dispatchEvent(new domWindow.Event('resize'));
      expect(plate.style.left).toBe(`${(801 >> 1) - 200}px`);
      expect(plate.style.top).toBe(`${(601 >> 1) - 47}px`);
    } finally {
      domWindow.innerWidth = w; domWindow.innerHeight = h;
      domWindow.dispatchEvent(new domWindow.Event('resize'));
    }
    const no = ([...domWindow.document.querySelectorAll('.ac-dialog-button')] as HTMLElement[])[1];
    no.dispatchEvent(new domWindow.MouseEvent('click', { bubbles: true }));
  }));
});
