/**
 * BUG.fellow-update-rebuilds-social-panel (production: a fellowship member fell 135 s, then 45 s, behind the server;
 * the slowest handlers were FellowshipUpdateFellow at 224-561 ms each). Every vitals change of every fellow closed
 * and rebuilt the whole social panel while the Fellowship tab was open. Retail puts the values on the row it has:
 * gmFellowshipUI::FellowUpdated @ 0048fcd0 -> UpdateFellowVitals @ 0048ed60 / UpdateFellowStats @ 0048eb20, and only
 * a changed roster runs Update @ 0048f440.
 *
 * Drives the real GameUI over a stand-in LayoutRenderer that counts panel builds, in all three eras: end of retail
 * and Dark Majesty (vitals in the roster, LEVEL/XP%) and AC1999 (neither: an appraisal gives the selected fellow's).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';
import { eraClientRules } from '../packages/renderer/src/era/EraFeatures.js';
import { eraProfile } from '../packages/renderer/src/era/EraProfiles.js';
import { crowdLog } from '../packages/renderer/src/network/crowdLog.js';
import { applySetStackSize } from '../packages/renderer/src/network/applySetStackSize.js';

const SELF = 100;
const ANN = 2;
const BOB = 3;
const LEADER_BTN = 0x1000027b;
const QUIT_BTN = 0x1000027c;
const DISMISS_BTN = 0x1000027f;
const IN_FRAME = 0x10000275;
const LIST = 0x10000279;
const PANES = [0x1000028b, 0x1000028c, 0x1000028e, 0x10000512, 0x1000053b, 0x10000290, 0x10000513, 0x10000291, 0x10000292, 0x1000054a];

interface Fellow {
  guid: number; name: string; level: number; shareLoot: boolean;
  healthCurrent?: number; healthMax?: number; staminaCurrent?: number; staminaMax?: number; manaCurrent?: number; manaMax?: number;
}
const full = (guid: number, name: string, over: Partial<Fellow> = {}): Fellow =>
  ({ guid, name, level: 50, healthCurrent: 80, healthMax: 100, staminaCurrent: 90, staminaMax: 120, manaCurrent: 40, manaMax: 60, shareLoot: true, ...over });
const bare = (guid: number, name: string, level = 12): Fellow => ({ guid, name, level, shareLoot: false });

let H: GameUIFixture;
/** Times the social panel was laid out. */
let builds = 0;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function stubLayout(ui: any, doc: Document): void {
  const mk = (parent: HTMLElement, id: number): HTMLElement => {
    const el = doc.createElement('div');
    el.dataset.elementId = `0x${id.toString(16)}`;
    parent.appendChild(el);
    return el;
  };
  const renderPanel = (_layoutId: number, parent: HTMLElement) => {
    const root = doc.createElement('div');
    parent.appendChild(root);
    const elements = new Map<number, HTMLElement>();
    for (const id of PANES) elements.set(id, mk(root, id));
    const inFrame = mk(elements.get(0x10000292)!, IN_FRAME);
    for (const id of [0x10000276, 0x10000277, 0x10000278, LIST, 0x1000027a]) mk(inFrame, id);
    for (const id of [LEADER_BTN, QUIT_BTN, 0x1000027d, 0x1000027e, DISMISS_BTN, 0x10000280]) {
      const btn = mk(inFrame, id);
      for (const slice of [0x100002ce, 0x100002cf, 0x100002d0]) mk(btn, slice);
    }
    return {
      root, elements, setState: () => {}, setText: () => {}, setInteractive: () => {},
      setVisible: (id: number, on: boolean) => { const el = elements.get(id); if (el) el.style.display = on ? '' : 'none'; },
      setTexture: () => {}, onClick: () => {}, close: () => { root.remove(); }, destroy: () => { root.remove(); },
    };
  };
  ui.layoutRenderer = { renderPanel, render: renderPanel };
  const build = ui.buildSocialPanel.bind(ui);
  ui.buildSocialPanel = () => { builds++; build(); };
}

const band = (fellows: Fellow[], over: Record<string, unknown> = {}) => ({
  fellowshipName: 'Band', leaderGuid: SELF, shareXP: true, evenShare: false, open: false, isLocked: false, selfGuid: SELF,
  // The server's own objects are replaced, never shared with the test's.
  fellows: fellows.map((f) => ({ ...f })), ...over,
});
const roster = (): Fellow[] => [full(SELF, 'Me'), full(ANN, 'Ann'), full(BOB, 'Bob')];
const panel = (): HTMLElement => H.ui.socialPanel as HTMLElement;
const rows = (): HTMLElement[] => [...panel().querySelectorAll('.fellow-row')] as HTMLElement[];
const rowOf = (guid: number): HTMLElement => rows().find((r) => r.dataset.fellowGuid === String(guid))!;
const at = (id: number): HTMLElement => panel().querySelector(`[data-element-id="0x${id.toString(16)}"]`) as HTMLElement;
const enabled = (id: number): boolean => at(id).style.cursor === 'pointer';
const nameOf = (row: HTMLElement): string => row.children[0].children[0].textContent ?? '';
const statsOf = (row: HTMLElement): string => row.children[0].children[1].textContent ?? '';
const barsOf = (row: HTMLElement): string[] => [...row.children[1].children].map((b) => b.textContent ?? '');
const fillOf = (row: HTMLElement, i: number): string => (row.children[1].children[i].firstElementChild as HTMLElement).style.width;
/** Every node of a row, to see which survive. */
const nodes = (row: HTMLElement): Element[] => [row, ...row.querySelectorAll('*')];
/** DOM changes `run` makes under the panel. */
async function changes(run: () => void): Promise<number> {
  await new Promise((r) => setTimeout(r, 50)); // the open's own first frame (the list's scrollbar) is done
  let n = 0;
  const obs = new H.win.MutationObserver((list: unknown[]) => { n += list.length; });
  obs.observe(panel(), { childList: true, subtree: true, attributes: true, characterData: true });
  run();
  await new Promise((r) => setTimeout(r, 0));
  n += obs.takeRecords().length;
  obs.disconnect();
  return n;
}

beforeEach(async () => {
  H = await mountGameUI();
  stubLayout(H.ui, H.win.document);
  builds = 0;
});
afterEach(() => H.teardown());

function open(data: ReturnType<typeof band>): void {
  H.ui.setFellowshipData(data);
  H.ui.socialTab = 'fellowship';
  H.ui.toggleSocialPanel();
  builds = 0;
}

describe.each([['end of retail', 'eor'], ['Dark Majesty', 'classic-dereth']] as const)('a fellow update goes on the row it has: %s', (_name, era) => {
  beforeEach(() => {
    H.ui.setClientRules(eraClientRules(eraProfile(era)));
    open(band(roster()));
  });

  it('the row node survives and shows the new vitals; the other rows are not touched', () => {
    const before = rows();
    const others = [nodes(rowOf(SELF)), nodes(rowOf(BOB))];
    H.ui.updateFellowshipMember(full(ANN, 'Ann', { healthCurrent: 25, staminaCurrent: 60 }));
    expect(builds).toBe(0);
    expect(rows()).toEqual(before);
    rows().forEach((r, i) => expect(r).toBe(before[i]));
    expect(barsOf(rowOf(ANN))).toEqual(['25/100', '60/120', '40/60']);
    expect([0, 1, 2].map((i) => parseFloat(fillOf(rowOf(ANN), i)).toFixed(1))).toEqual(['25.0', '50.0', '66.7']);
    [nodes(rowOf(SELF)), nodes(rowOf(BOB))].forEach((list, i) => list.forEach((n, k) => expect(n).toBe(others[i][k])));
  });

  it('an update that changes nothing shown changes no node', async () => {
    expect(await changes(() => H.ui.updateFellowshipMember(full(ANN, 'Ann')))).toBe(0);
    expect(await changes(() => H.ui.updateFellowshipMember(full(ANN, 'Ann', { healthCurrent: 79 })))).toBeGreaterThan(0);
  });

  it('200 updates build nothing and leave the same number of nodes', () => {
    const count = panel().querySelectorAll('*').length;
    for (let i = 0; i < 200; i++) H.ui.updateFellowshipMember(full([SELF, ANN, BOB][i % 3], ['Me', 'Ann', 'Bob'][i % 3], { healthCurrent: i % 100 }));
    expect(builds).toBe(0);
    expect(panel().querySelectorAll('*').length).toBe(count);
    expect(barsOf(rowOf(BOB))[0]).toBe('97/100'); // i = 197
  });

  it('a FullUpdate with the same roster (what ACE sends on a pane request) goes in place too', () => {
    const row = rowOf(ANN);
    H.ui.applyFellowshipFullUpdate(band([full(SELF, 'Me'), full(ANN, 'Ann', { manaCurrent: 1 }), full(BOB, 'Bob')]));
    expect(builds).toBe(0);
    expect(rowOf(ANN)).toBe(row);
    expect(barsOf(row)[2]).toBe('1/60');
  });

  it('a level-up changes that row and every fellow\'s XP share', () => {
    // A proportional split reads the level XP table (the first player-state sync brings it).
    H.ui.levelXpTable = Array.from({ length: 276 }, (_, i) => BigInt(i * i * 1000));
    H.ui.renderSocialPanel();
    builds = 0;
    const shares = rows().map(statsOf);
    expect(shares[0]).toMatch(/^50\/\d+%$/);
    H.ui.updateFellowshipMember(full(ANN, 'Ann', { level: 120 }));
    expect(builds).toBe(0);
    const after = rows().map(statsOf);
    expect(after[1]).toMatch(/^120\/\d+%$/);
    expect(after[0]).not.toBe(shares[0]);
    // The same as a pane built from nothing would show.
    H.ui.renderSocialPanel();
    expect(rows().map(statsOf)).toEqual(after);
  });

  it('XP sharing going off shows in every row', () => {
    H.ui.setFellowshipData(band(roster(), { shareXP: false }));
    expect(rows().map(statsOf)).toEqual(['50/0%', '50/0%', '50/0%']);
  });

  it('a rename shows on the row', () => {
    const row = rowOf(ANN);
    H.ui.updateFellowshipMember(full(ANN, 'Annabel'));
    expect(rowOf(ANN)).toBe(row);
    expect([nameOf(row), row.dataset.fellowName]).toEqual(['Annabel', 'Annabel']);
  });

  it('a fellow dying and coming back: the bar empties and fills', () => {
    H.ui.updateFellowshipMember(full(BOB, 'Bob', { healthCurrent: 0 }));
    expect([barsOf(rowOf(BOB))[0], fillOf(rowOf(BOB), 0)]).toEqual(['0/100', '0%']);
    H.ui.updateFellowshipMember(full(BOB, 'Bob', { healthCurrent: 100 }));
    expect([barsOf(rowOf(BOB))[0], fillOf(rowOf(BOB), 0)]).toEqual(['100/100', '100%']);
    // A vitae or buff change moves the maximum alone.
    H.ui.updateFellowshipMember(full(BOB, 'Bob', { healthCurrent: 100, healthMax: 200 }));
    expect([barsOf(rowOf(BOB))[0], fillOf(rowOf(BOB), 0)]).toEqual(['100/200', '50%']);
  });

  it('selection, scroll and buttons stay; the row still clicks after its fellow object was replaced', () => {
    const picked: number[] = [];
    H.ui.onSelectObject = (g: number) => picked.push(g);
    expect([enabled(LEADER_BTN), enabled(DISMISS_BTN), enabled(QUIT_BTN)]).toEqual([false, false, true]);
    rowOf(ANN).click();
    expect(builds).toBe(0);
    expect([enabled(LEADER_BTN), enabled(DISMISS_BTN)]).toEqual([true, true]);
    at(LIST).scrollTop = 17;
    for (let i = 0; i < 5; i++) H.ui.updateFellowshipMember(full(ANN, 'Ann', { healthCurrent: i }));
    expect(at(LIST).scrollTop).toBe(17);
    expect(rowOf(ANN).className).toBe('fellow-row selected');
    expect([enabled(LEADER_BTN), enabled(DISMISS_BTN)]).toEqual([true, true]);
    rowOf(BOB).click();
    expect(rows().map((r) => r.classList.contains('selected'))).toEqual([false, false, true]);
    // Yourself: nobody to make leader or dismiss.
    rowOf(SELF).click();
    expect([enabled(LEADER_BTN), enabled(DISMISS_BTN)]).toEqual([false, false]);
    expect(picked).toEqual([ANN, BOB, SELF]);
  });

  it('a press held across updates still lands: the pressed node stays, and no text run takes the pointer', () => {
    const row = rowOf(ANN);
    const steps: unknown[] = [];
    H.ui.callbacks.onFellowshipSteps = (s: unknown[]) => steps.push(...s);
    const quit = at(QUIT_BTN);
    const ev = (type: string) => new H.win.MouseEvent(type, { bubbles: true });
    quit.dispatchEvent(ev('pointerdown'));
    H.ui.updateFellowshipMember(full(ANN, 'Ann', { healthCurrent: 3 }));
    expect(barsOf(rowOf(ANN))[0]).toBe('3/100'); // not held back by the press
    quit.dispatchEvent(ev('pointerup'));
    quit.click();
    expect(at(QUIT_BTN)).toBe(quit);
    expect(steps.length).toBeGreaterThan(0);
    for (const run of row.querySelectorAll('*')) {
      if (run.children.length === 0 && run.textContent) expect((run as HTMLElement).style.pointerEvents).toBe('none');
    }
  });

  it('joining, leaving, a new leader, opening: the pane is built again and right', () => {
    H.ui.updateFellowshipMember(full(4, 'Cid'));
    expect([builds, rows().map(nameOf)]).toEqual([1, ['Me', 'Ann', 'Bob', 'Cid']]);
    H.ui.removeFellowshipMember(ANN);
    expect([builds, rows().map(nameOf)]).toEqual([2, ['Me', 'Bob', 'Cid']]);
    // The rows after the one who left still get their own values.
    H.ui.updateFellowshipMember(full(4, 'Cid', { healthCurrent: 11 }));
    expect([builds, barsOf(rowOf(4))[0], barsOf(rowOf(BOB))[0]]).toEqual([2, '11/100', '80/100']);
    rowOf(BOB).click();
    expect(enabled(DISMISS_BTN)).toBe(true);
    H.ui.setFellowshipData(band([full(SELF, 'Me'), full(BOB, 'Bob'), full(4, 'Cid')], { leaderGuid: BOB }));
    expect([builds, enabled(DISMISS_BTN), enabled(0x1000027e)]).toEqual([3, false, false]);
    H.ui.setFellowshipData(band([full(SELF, 'Me'), full(BOB, 'Bob'), full(4, 'Cid')], { leaderGuid: BOB, open: true }));
    expect([builds, enabled(0x1000027e)]).toEqual([4, true]);
  });

  it('the selected fellow leaving: the selection and its buttons go', () => {
    rowOf(ANN).click();
    H.ui.removeFellowshipMember(ANN);
    expect([enabled(LEADER_BTN), enabled(DISMISS_BTN), panel().querySelector('.fellow-row.selected')]).toEqual([false, false, null]);
  });

  it('changes while another tab or nothing shows: no work then, and right when the pane is back', () => {
    H.ui.socialTab = 'friends';
    H.ui.renderSocialPanel();
    builds = 0;
    H.ui.updateFellowshipMember(full(ANN, 'Ann', { healthCurrent: 7 }));
    expect(builds).toBe(0);
    H.ui.socialTab = 'fellowship';
    H.ui.renderSocialPanel();
    expect(barsOf(rowOf(ANN))[0]).toBe('7/100');
    H.ui.toggleSocialPanel(); // closed
    builds = 0;
    H.ui.updateFellowshipMember(full(ANN, 'Ann', { healthCurrent: 8 }));
    expect([builds, H.ui.fellowshipPane]).toEqual([0, null]);
    H.ui.toggleSocialPanel();
    expect(barsOf(rowOf(ANN))[0]).toBe('8/100');
    builds = 0;
    H.ui.updateFellowshipMember(full(ANN, 'Ann', { healthCurrent: 9 }));
    expect([builds, barsOf(rowOf(ANN))[0]]).toEqual([0, '9/100']);
  });

  it('disbanded or logged out, then a new fellowship of the same people: nothing of the old one', () => {
    rowOf(ANN).click();
    H.ui.setFellowshipData(null);
    expect(at(IN_FRAME).style.display).toBe('none');
    H.ui.updateFellowshipMember(full(ANN, 'Ann', { healthCurrent: 1 })); // late, for the one that ended
    expect(H.ui.fellowshipData).toBeNull();
    H.ui.setFellowshipData(band([full(SELF, 'Me'), full(ANN, 'Ann', { healthCurrent: 55 })], { fellowshipName: 'Second' }));
    expect(at(0x10000276).textContent).toContain('Second');
    expect(barsOf(rowOf(ANN))[0]).toBe('55/100');
  });

  it('streamed files that were missing when the pane was built: it is built again when they land', () => {
    H.ui.noteIconMiss();
    H.ui.onStreamedFilesArrived();
    expect(builds).toBe(1);
  });
});

describe('a fellow update goes on the row it has: AC1999', () => {
  beforeEach(() => {
    H.ui.setClientRules(eraClientRules(eraProfile('ac1999-retail')));
    // The 1999 Fellowship carries no share flags and its Fellow no vitals.
    open(band([bare(SELF, 'Me'), bare(ANN, 'Ann', 7)], { shareXP: undefined, evenShare: undefined }));
  });
  const appraisal = (health: number) => ({ health, healthMax: 45, attributes: { stamina: 20, staminaMax: 50, mana: 10, manaMax: 40 } });

  it('the level alone and no bars, updated in place', () => {
    const row = rowOf(ANN);
    H.ui.updateFellowshipMember(bare(ANN, 'Ann', 8));
    expect([builds, rowOf(ANN) === row, statsOf(row), barsOf(row)]).toEqual([0, true, '8', []]);
  });

  it('the selected fellow\'s appraisals fill and refill its bars in place, and go with the selection', () => {
    const asked: number[] = [];
    H.ui.callbacks.onAppraiseFellow = (g: number) => asked.push(g);
    const row = rowOf(ANN);
    row.click();
    expect(asked).toEqual([ANN]);
    H.ui.noteFellowAppraisal(ANN, appraisal(30));
    expect([barsOf(row), row.querySelector<HTMLElement>('[data-fellow-vitals]')!.dataset.fellowVitals]).toEqual([['30/45', '20/50', '10/40'], '3']);
    H.ui.noteFellowAppraisal(ANN, appraisal(12));
    expect(barsOf(row)[0]).toBe('12/45');
    // A roster update carries no vitals: the appraised ones stay.
    H.ui.updateFellowshipMember(bare(ANN, 'Ann', 7));
    expect(barsOf(row)[0]).toBe('12/45');
    rowOf(SELF).click();
    expect([barsOf(row), builds, rowOf(ANN) === row]).toEqual([[], 0, true]);
  });

  it('a fellow who left and came back shows no old vitals', () => {
    rowOf(ANN).click();
    H.ui.noteFellowAppraisal(ANN, appraisal(30));
    H.ui.removeFellowshipMember(ANN);
    expect(H.ui.noteFellowAppraisal(ANN, appraisal(31))).toBe(false);
    H.ui.updateFellowshipMember(bare(ANN, 'Ann', 7));
    rowOf(ANN).click();
    expect(barsOf(rowOf(ANN))).toEqual([]);
  });
});

describe('the sweep\'s other fixes', () => {
  it('a crowd\'s per-message log line is not even built when it is off (a production build)', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const line = vi.fn(() => 'text');
    try {
      crowdLog(line, false);
      expect([line.mock.calls.length, log.mock.calls.length]).toEqual([0, 0]);
      crowdLog(line, true);
      expect(log).toHaveBeenCalledWith('text');
    } finally { log.mockRestore(); }
  });

  it('a stack change has its new count in the pack when the inventory redraw runs later in the frame', () => {
    const item = { stackSize: 20 };
    let dirty = false;
    applySetStackSize({
      equipmentUpdateStackSize: () => {}, getInventoryItem: () => item, openContainerUpdateStackSize: () => false,
      getWorldObject: () => undefined, getToolbarTarget: () => null, getOpenContainerGuid: () => null,
      syncInventoryUI: () => { dirty = true; }, syncOpenContainerUI: () => {}, updateHUD: () => {},
    }, { guid: 1, stackSize: 19 });
    expect([dirty, item.stackSize]).toEqual([true, 19]);
  });
});
