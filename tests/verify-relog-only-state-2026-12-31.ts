/**
 * The player's-eye sweep behind webac#47 ("the Aetheria slots appear only after a relog"): what is
 * filled at login or when a panel opens must follow a live server update while the panel is open,
 * nothing of the last character may reach the next login of the page, and a redraw must not take what
 * the player is typing.
 *
 *  1. BUG.character-info-panel-frozen — gmCharacterInfoUI::Update @ 004b86f0 runs on Age (@ 004baa40),
 *     a load change (@ 004baa30) and PlayerDesc (@ 004ba930); ours was written once, on opening.
 *  2. BUG.vendor-purse-stale — gmVendorUI::OnQualityChanged @ 004c4b60 → UpdateTotalValue @ 004c48e0.
 *  3. BUG.char-panel-identity-stale — gmStatManagementUI registers Int 0x19 / 0x18 / 0x1e / 0xbc /
 *     0x71 and String 1 (PostInit @ 004efd90); the name line is AllegianceData::GetFullName @ 005b6950.
 *  4. BUG.session-end-leftovers — CPlayerSystem::End @ 005606c0, ClientFellowshipSystem @ 005690a0,
 *     ClientAllegianceSystem @ 00569fa0.
 *  5. BUG.redraw-wipes-typing — a list update rebuilt the panel with its edit fields.
 *
 * Each block fails on the code before it. main.ts's handlers call the GameUI methods driven here.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { Gender, PropertyInt, PropertyString, SkillAdvancementClass, VitalId } from '@ac/shared';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';
import { PlayerState } from '../packages/renderer/src/player/PlayerState.js';
import { captureTyping, restoreTyping } from '../packages/renderer/src/ui/ScrollKeep.js';

type Tree = Array<number | [number, Tree]>;

let H: GameUIFixture;
/** Every setText of the stub layout, in order. */
let texts: Array<{ id: number; text: string }> = [];
let renders = 0;

/** A layout double: the element tree by layout id, tagged as the real renderer tags it. */
function stubLayouts(trees: Record<number, Tree>): unknown {
  const doc = H.win.document as Document;
  const render = (layoutId: number, parent: HTMLElement): unknown => {
    renders++;
    const wrapper = doc.createElement('div');
    const root = doc.createElement('div');
    wrapper.appendChild(root);
    parent.appendChild(wrapper);
    const elements = new Map<number, HTMLElement>();
    const build = (into: HTMLElement, nodes: Tree): void => {
      for (const n of nodes) {
        const [id, kids] = typeof n === 'number' ? [n, []] : n;
        const el = doc.createElement('div');
        el.dataset.elementId = `0x${id.toString(16)}`;
        into.appendChild(el);
        if (!elements.has(id)) elements.set(id, el);
        build(el, kids);
      }
    };
    build(root, trees[layoutId] ?? []);
    return {
      root, elements, descs: new Map(),
      setText: (id: number, text: string) => { texts.push({ id, text }); },
      setState() {}, setInteractive() {}, setTexture() {}, setFill() {}, setPalette() {}, onClick() {}, resizeSubtree() {},
      setVisible: (id: number, on: boolean) => { const el = elements.get(id); if (el) el.style.display = on ? '' : 'none'; },
      close: () => { wrapper.remove(); },
    };
  };
  return { render, renderPanel: render };
}

const BUTTON: Tree = [0x100002ce, 0x100002cf, 0x100002d0];
const FRIENDS: Tree = [0x1000051d, 0x1000051e, 0x10000517, 0x10000518, 0x10000254, 0x1000025d, [0x1000052c, [0x10000328]],
  [0x10000516, BUTTON], [0x10000515, BUTTON], [0x10000514, BUTTON], 0x1000051c, 0x1000051b];
const STAT_PAGE: Tree = [[0x10000226, [0x10000231, 0x10000232, 0x10000233, 0x100005c5, 0x100005c6, 0x10000234, 0x10000235,
  [0x10000236, [0x2, 0x10000237, 0x10000238]], 0x1000023a, 0x1000023b, 0x1000023d, 0x1000023e, 0x10000247, 0x10000240, 0x10000241]]];
const VENDOR: Tree = [0x100000b7, 0x100000b9, 0x100000ba, 0x100000bb, 0x100000bc, 0x100000c4, 0x100000cd, 0x100000d6, 0x100000bf,
  0x1000034d, 0x100000c0, 0x100000c1, 0x100000bd, 0x100000be, 0x100000c2, 0x100000c3, 0x100000c5, 0x100000c6, 0x100000c7,
  0x100000c8, 0x100000c9, 0x100000ca, 0x100000cb, 0x100000cc, 0x100000ce, 0x100000cf, 0x100000d0, 0x100000d1, 0x100000d2,
  0x100000d3, 0x100000d4, 0x100000d5];

beforeAll(async () => {
  H = await mountGameUI({ size: { innerWidth: 1024, innerHeight: 768 } });
  H.ui.layoutRenderer = stubLayouts({
    0x2100001a: [[0x1000011c, [0x1000011d, 0x1000011e]]],
    0x2100002e: [0x10000227, 0x10000228, 0x10000229, 0x10000538, 0x1000022a, 0x10000539, [0x1000022b, STAT_PAGE], [0x1000022c, STAT_PAGE]],
    0x21000031: [0x1000028b, 0x1000028c, 0x1000028e, 0x10000512, 0x1000053b, 0x10000290, [0x10000513, FRIENDS], 0x10000291, 0x10000292, 0x1000054a],
    0x2100006d: VENDOR,
  });
  if (H.ui.uiManager.currentScreen !== 'game') H.ui.uiManager.setScreen('game');
});
afterAll(() => H.teardown());
beforeEach(() => { texts = []; });

function described(over: Partial<PlayerState> = {}): PlayerState {
  const s = new PlayerState();
  Object.assign(s, { name: 'Tester', heritage: 1, gender: Gender.Male, level: 10 }, over);
  s.vitals.initToMax(s.attributes);
  return s;
}

describe('1. the open Character Information panel follows the character', () => {
  const props = new Map<number, number>();
  const rows = (): HTMLElement[] => [...H.ui.charInfoTextPanel.querySelector('[data-char-info-body]').children[0].children];
  const text = (): string[] => rows().map((r) => r.dataset.reportText ?? '');

  beforeAll(() => {
    H.ui.characterInfoSource = () => ({
      prop: (id: number) => props.get(id), attribute: () => 100, innateAttribute: () => 100, strength: 100,
    });
    // The report's own wording needs the DAT string table (verify-character-info-report.ts covers it).
    H.ui.characterInfoReportLines = () => [
      `Played ${props.get(PropertyInt.Age)}`,
      ...(props.has(PropertyInt.NumDeaths) ? [`Deaths ${props.get(PropertyInt.NumDeaths)}`] : []),
      'Innates:\n\nStrength 100', 'Load',
    ];
  });
  afterAll(() => { delete H.ui.characterInfoReportLines; });
  beforeEach(() => {
    props.clear();
    props.set(PropertyInt.Level, 107);
    props.set(PropertyInt.Age, 3600);
    if (H.ui.charInfoTextPanelVisible) H.ui.toggleCharacterInfoTextPanel();
    H.ui.toggleCharacterInfoTextPanel();
  });

  it('an Age update rewrites the playtime line in place: other rows, the viewport and its scroll stay', () => {
    const before = rows();
    const was = text();
    const viewport = before[0].parentElement!.parentElement as HTMLElement;
    viewport.scrollTop = 40;
    let heard = 0;
    viewport.addEventListener('scroll', () => { heard++; });
    props.set(PropertyInt.Age, 7200);
    H.ui.refreshCharacterInfoTextPanel();
    const now = text();
    expect(now).toEqual(['Played 7200', 'Innates:', ' ', 'Strength 100', 'Load']);
    const changed = now.filter((t, i) => t !== was[i]);
    expect(changed.length).toBe(1);
    expect(rows().filter((r, i) => r === before[i]).length).toBe(before.length - 1);
    expect(viewport.isConnected).toBe(true);
    expect(viewport.scrollTop).toBe(40);
    expect(heard).toBe(1); // the scrollbar measures again
    H.ui.refreshCharacterInfoTextPanel(); // nothing changed: nothing drawn
    expect(heard).toBe(1);
  });

  it('a load change and a new description reach it too, and rows come and go with the report', () => {
    const was = text();
    props.set(PropertyInt.NumDeaths, 3);
    H.ui.setBurden(100, 15000);
    expect(text()).not.toEqual(was);
    props.delete(PropertyInt.NumDeaths);
    H.ui.playerDescriptionReceived(described());
    expect(text()).toEqual(was);
  });

  it('closed, it does nothing', () => {
    H.ui.toggleCharacterInfoTextPanel();
    const n = renders;
    H.ui.refreshCharacterInfoTextPanel();
    expect(renders).toBe(n);
  });
});

describe('2. the open vendor shows the money the player has now', () => {
  const MERCH = [{ guid: 0x81000001, weenieClassId: 100, name: 'Leather Cap', price: 50, burden: 50, itemType: 0x2 }];
  let guid = 0x70140001;
  const last = (id: number): string | undefined => texts.filter((t) => t.id === id).at(-1)?.text;
  const open = (tab: number): void => {
    H.ui.hud.coinValue = 5000;
    H.ui.setVendorCallbacks({});
    H.ui.showVendorWindow('Shop', MERCH, [], '1.25', '0.75', undefined, undefined, guid++);
    H.ui.vendorData.tab = tab;
    H.ui.renderVendorPanel();
    texts = [];
  };

  it.each([[1, 0x100000c8], [2, 0x100000d1]])('tab %i: its purse line, with no rebuild of the bar', (tab, id) => {
    open(tab);
    const n = renders;
    H.ui.setCoinValue(4900);
    expect(texts).toEqual([{ id, text: 'You have 4,900p' }]);
    expect(renders).toBe(n);
    H.ui.setCoinValue(4900); // the frame loop's repeat
    expect(texts.length).toBe(1);
  });

  it('the Items page: the cost line of the selected ware; blank with nothing selected', () => {
    open(0);
    H.ui.clearGlobalSelection();
    H.ui.renderVendorPanel();
    texts = [];
    H.ui.setCoinValue(4900);
    expect(texts).toEqual([]);
    open(0);
    H.ui.seedVendorSelection(MERCH[0], true);
    H.ui.renderVendorPanel();
    expect(last(0x100000c1)).toContain('(you have 5,000p)');
    H.ui.setCoinValue(4900);
    expect(last(0x100000c1)).toContain('(you have 4,900p)');
  });
});

describe('3. the open character page follows level, name, heritage, gender and rank', () => {
  const header = (id: number): string => [...H.ui.charPanel.querySelectorAll(`[data-element-id="0x${id.toString(16)}"]`)]
    .map((e: HTMLElement) => e.textContent ?? '').join('').trim();
  const NAME = 0x10000231, HERITAGE = 0x10000232;
  let state: PlayerState;
  beforeEach(() => {
    if (H.ui.charPanelVisible) H.ui.toggleCharPanel();
    state = described();
    H.ui.playerDescriptionReceived(state);
    H.ui.toggleCharPanel();
  });

  it('a gender and a heritage change (barber, admin) arriving alone', () => {
    expect(header(HERITAGE)).toBe('Male Aluvian');
    state.gender = Gender.Female;
    H.ui.characterQualityChanged('int', PropertyInt.Gender, state);
    expect(header(HERITAGE)).toBe('Female Aluvian');
    state.heritage = 4;
    H.ui.characterQualityChanged('int', PropertyInt.HeritageGroup, state);
    expect(header(HERITAGE)).toBe('Female Viamontian');
  });

  it('a rename', () => {
    state.name = 'Renamed';
    H.ui.characterQualityChanged('string', PropertyString.Name, state);
    expect(header(NAME)).toBe('Renamed');
  });

  it('a level arriving with no XP update redraws; a quality the page does not show does not', () => {
    state.level = 11;
    H.ui.characterQualityChanged('int', PropertyInt.Level, state);
    expect(H.ui.charInfo.level).toBe(11);
    const n = renders;
    H.ui.characterQualityChanged('int', PropertyInt.Age, state);
    H.ui.characterQualityChanged('string', PropertyString.Title, state);
    expect(renders).toBe(n);
  });

  it('the allegiance rank title stands before the name (GetFullName), and goes with the rank', () => {
    state.allegianceRank = 1;
    H.ui.characterQualityChanged('int', PropertyInt.AllegianceRank, state);
    expect(header(NAME)).toBe('Yeoman Tester');
    state.allegianceRank = 0;
    H.ui.characterQualityChanged('int', PropertyInt.AllegianceRank, state);
    expect(header(NAME)).toBe('Tester');
  });

  it('AC1999 keeps the bare name (StatRegion_UpdateFromPlayerDesc @ 0x00543520)', () => {
    const rules = H.ui.clientRules;
    const own = Object.getOwnPropertyDescriptor(H.ui, 'clientRules');
    try {
      Object.defineProperty(H.ui, 'clientRules', { configurable: true, value: { ...rules, heritageLine: 'ac1999' } });
      state.allegianceRank = 1;
      H.ui.syncFromPlayerState(state);
      expect(H.ui.charNameLine()).toBe('Tester');
    } finally {
      delete H.ui.clientRules;
      if (own) Object.defineProperty(H.ui, 'clientRules', own);
    }
  });
});

describe('4. nothing of the last character reaches the next login', () => {
  it('fellowship, allegiance, friends, contracts and house are gone (clearCharacterInfo)', () => {
    const { ui } = H;
    ui.setFellowshipData({ fellowshipName: 'F', leaderGuid: 1, open: true, isLocked: false, selfGuid: 1, fellows: [{ guid: 1, name: 'A', level: 1, shareLoot: false }] });
    ui.setAllegianceData({ allegianceName: 'A', playerRank: 1, totalMembers: 1, totalVassals: 0, isLocked: false, selfGuid: 1, members: [{ guid: 9, parentGuid: 0, name: 'M', level: 1, rank: 1, isOnline: true }] });
    ui.setFriendsData([{ guid: 2, name: 'B', isOnline: true }]);
    ui.selectedFriendGuid = 2;
    ui.setContractData({ contracts: [{ id: 5, name: 'C', description: '' }], journal: [] });
    ui.selectedContractIdx = 0;
    ui.houseData.summary = {}; ui.houseData.access = {}; ui.houseData.profile = {};
    ui.houseData.rentPayments = [{ name: 'Pyreal', pluralName: 'Pyreals', num: 1, paid: 0, weenieId: 273 }];
    ui.mapHousePosition = { objCellId: 1 };

    ui.clearCharacterInfo();

    expect(ui.fellowship).toBeNull();
    expect(ui.getAllegianceMemberName(9)).toBeNull();
    expect(ui.friendsList).toEqual([]);
    expect(ui.selectedFriendGuid).toBeNull();
    expect(ui.contractData.contracts).toEqual([]);
    expect(ui.selectedContractIdx).toBe(-1);
    expect(ui.houseData).toEqual({ summary: null, buyPayments: [], rentPayments: [], access: null, profile: null });
    expect(ui.getMapHousePosition()).toBeNull();
  });

  it('skills a login leaves out and regeneration rates go with the session (PlayerState.endCharacterSession)', () => {
    const p = new PlayerState();
    const freshRate = p.vitals.getRegenRate(VitalId.Health);
    p.skills.setSkill(34, SkillAdvancementClass.Specialized, 50, 10);
    p.vitals.setRegenRate(VitalId.Health, freshRate + 5);
    p.endCharacterSession();
    expect(p.skills.getAllSkillIds()).toEqual([]);
    expect(p.skills.getAdvancementClass(34)).toBe(SkillAdvancementClass.Untrained);
    expect(p.vitals.getRegenRate(VitalId.Health)).toBe(freshRate);
  });
});

describe('5. a redraw leaves what the player is typing alone', () => {
  const input = (): HTMLInputElement => H.ui.socialPanel.querySelector('.friend-name-input');
  beforeEach(() => {
    H.ui.socialTab = 'friends';
    H.ui.setFriendsData([{ guid: 1, name: 'Zeb', isOnline: false }]);
    if (!H.ui.socialPanelVisible) H.ui.toggleSocialPanel(); else H.ui.renderSocialPanel();
    input().value = '';
    input().blur();
    H.ui.renderSocialPanel();
  });

  it('a friend coming online keeps the half-typed name, the caret and the keyboard', () => {
    const before = input();
    before.focus();
    before.value = 'Newfri';
    before.setSelectionRange(3, 3);
    H.ui.applyFriendsDelta(4, { guid: 1, name: 'Zeb', isOnline: true });
    const after = input();
    expect(after).not.toBe(before);
    expect(after.value).toBe('Newfri');
    expect(after.selectionStart).toBe(3);
    expect(H.win.document.activeElement).toBe(after);
  });

  it('the numbered style class of a live field, new on every build, does not lose the text', () => {
    input().classList.add('ac-dat-edit-7'); // seen live; the rebuilt field got ac-dat-edit-8
    input().focus();
    input().value = 'Newfri';
    H.ui.renderSocialPanel();
    expect(input().value).toBe('Newfri');
    expect(H.win.document.activeElement).toBe(input());
  });

  it('text without the keyboard stays too, and no field takes a keyboard it did not have', () => {
    input().value = 'Newfri';
    H.ui.renderSocialPanel();
    expect(input().value).toBe('Newfri');
    expect(H.win.document.activeElement).not.toBe(input());
  });

  it('a name that was sent does not come back; another tab starts empty', () => {
    const added: string[] = [];
    H.ui.callbacks.onAddFriend = (n: string) => { added.push(n); };
    input().value = 'Newfri';
    input().dispatchEvent(new H.win.Event('input'));
    const add = H.ui.socialPanel.querySelector('[data-element-id="0x10000514"]') as HTMLElement;
    add.dispatchEvent(new H.win.Event('click', { bubbles: true }));
    expect(added).toEqual(['Newfri']);
    H.ui.applyFriendsDelta(1, { guid: 2, name: 'Newfri', isOnline: false });
    expect(input().value).toBe('');
    input().value = 'Other';
    H.ui.socialTab = 'squelch'; H.ui.renderSocialPanel();
    H.ui.socialTab = 'friends'; H.ui.renderSocialPanel();
    expect(input().value).toBe('');
  });

  it('a value the rebuilt panel fills in itself wins, unless the player is in that field', () => {
    const doc = H.win.document;
    const make = (value: string): { root: HTMLElement; el: HTMLInputElement } => {
      const root = doc.createElement('div'); const el = doc.createElement('input');
      el.type = 'text'; el.setAttribute('type', 'text'); el.value = value;
      root.appendChild(el); doc.body.appendChild(root);
      return { root, el };
    };
    const a = make('12'); const b = make('40');
    restoreTyping(b.root, captureTyping(a.root));
    expect(b.el.value).toBe('40');
    a.el.focus();
    let heard = 0;
    b.el.addEventListener('input', () => { heard++; });
    restoreTyping(b.root, captureTyping(a.root));
    expect(b.el.value).toBe('12');
    expect(heard).toBe(1);
    a.root.remove(); b.root.remove();
  });

  it('a contract update leaves the journal page being written alone, and still redraws the contract list', () => {
    H.ui.contractVisible = true;
    let drawn = 0;
    const real = H.ui.renderContractPanel;
    H.ui.renderContractPanel = () => { drawn++; };
    try {
      for (const [tab, want] of [['journal', 0], ['page_list', 0], ['contracts', 1]] as const) {
        drawn = 0;
        H.ui.contractTab = tab;
        H.ui.setContractData({ contracts: [{ id: 1, name: tab, description: '' }], journal: [] });
        expect(drawn, tab).toBe(want);
        expect(H.ui.contractData.contracts[0].name).toBe(tab);
      }
    } finally {
      delete H.ui.renderContractPanel;
      expect(H.ui.renderContractPanel).toBe(real);
      H.ui.contractVisible = false;
      H.ui.contractTab = 'contracts';
    }
  });
});
