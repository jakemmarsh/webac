/**
 * FEATURE.retail-character-prefill — "Recreate Retail Character" in character creation:
 * a TreeStats record becomes ordinary creation choices.
 *
 * Every character here is invented; the records have the live API's shape
 * (read 2026-12-29). The uploader's account name must never leave the parser.
 * The CharGen cases run on each era's real DATs when they are here.
 */
import { existsSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cleanName, lookupRetailCharacter, parseRecordTime, parseTreeStatsRecord, RETAIL_SERVERS, searchMatches,
} from '../packages/renderer/src/retailCharacter/TreeStatsLookup.js';
import type { RetailCharacter } from '../packages/renderer/src/retailCharacter/RetailCharacter.js';
import { fitStartingAttributes, heritageForRace } from '../packages/renderer/src/ui/ChargenPrefill.js';
import { raceLabel, retailPageRuns } from '../packages/renderer/src/ui/ChargenRetailPage.js';
import { ac1999PortalOverlay } from '../packages/dat-parser/src/era1999/Ac1999Overlay.js';
import { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { FileDatBytes } from '../packages/dat-parser/src/node/FileDatBytes.js';
import { stub } from './_harness/chargenRoundtrip.js';
import { mountGameUI, openChargen, type GameUIFixture } from './_harness/gameui.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';

/* eslint-disable @typescript-eslint/no-explicit-any */

const SECRET = 'uploaderaccount77';
const FREE = { jump: ['Trained', 300], run: ['Trained', 310], loyalty: ['Trained', 100], magic_defense: ['Trained', 250], salvaging: ['Trained', 90], arcane_lore: ['Trained', 280] } as const;
const MAGE = { war_magic: ['Specialized', 380], life_magic: ['Specialized', 350], melee_defense: ['Trained', 360], creature_enchantment: ['Trained', 340], item_enchantment: ['Trained', 330], mana_conversion: ['Trained', 320], healing: ['Unusable', 0], shield: ['Untrained', 200] } as const;
const SWORDSMAN = { heavy_weapons: ['Specialized', 400], melee_defense: ['Specialized', 410], life_magic: ['Trained', 300], healing: ['Trained', 290], dual_wield: ['Trained', 280] } as const;

function record(over: Record<string, unknown> = {}, skills: Record<string, readonly [string, number]> = MAGE, creation = [10, 10, 10, 100, 100, 100]): any {
  const keys = ['strength', 'endurance', 'quickness', 'coordination', 'focus', 'self'];
  return {
    name: 'Testra of Nowhere', server: 'Frostfell', race: 'Sho', gender: 'Female', level: 180,
    birth: '2003-05-06T07:08:09+00:00', created_at: '2015-03-04 19:10:12 +0000', updated_at: '2017-01-31 16:20:00 +0000',
    account_name: SECRET, archived: false, total_xp: 1, skill_credits: 0, titles: [1], version: 1,
    attribs: Object.fromEntries(keys.map((k, i) => [k, { name: k, base: 200, creation: creation[i] }])),
    vitals: {}, properties: { 192: 1 },
    skills: Object.fromEntries(Object.entries({ ...FREE, ...skills }).map(([k, [training, base]]) => [k, { name: k, base, training }])),
    ...over,
  };
}
const parsed = (raw: unknown): RetailCharacter => {
  const r = parseTreeStatsRecord(raw);
  if (r?.status !== 'found') throw new Error(`not found: ${JSON.stringify(r)}`);
  return r.character;
};
const reply = (status: number, body: unknown = null): any => ({ status, ok: status >= 200 && status < 300, json: async () => body });

describe('the record', () => {
  it('keeps only what creation uses: the account name is gone', () => {
    const r = parseTreeStatsRecord(record());
    expect(JSON.stringify(r)).not.toContain(SECRET);
    expect(JSON.stringify(r)).not.toContain('account');
    expect(parsed(record())).toMatchObject({ name: 'Testra of Nowhere', race: 'Sho', level: 180, changedAfterShutdown: false });
    expect(parsed(record()).skills.map((s) => s.key)).not.toContain('healing'); // Unusable
    expect(parsed(record()).skills.map((s) => s.key)).not.toContain('shield'); // Untrained
  });

  it('uploads from after the servers closed: first made then = not retail, changed then = flagged', () => {
    expect(parseTreeStatsRecord(record({ created_at: '2019-06-01 00:00:00 +0000' }))).toEqual({ status: 'not_retail' });
    expect(parseTreeStatsRecord(record({ birth: '2020-01-01T00:00:00+00:00' }))).toEqual({ status: 'not_retail' });
    expect(parsed(record({ updated_at: '2021-01-01 00:00:00 +0000' })).changedAfterShutdown).toBe(true);
    expect(parsed(record({ updated_at: '2017-02-01 03:00:00 +0000' })).changedAfterShutdown).toBe(false);
  });

  it('reads both time formats and refuses what is no record', () => {
    expect(parseRecordTime('2015-03-04 19:10:12 +0100')).toBe(Date.UTC(2015, 2, 4, 18, 10, 12));
    expect(parseRecordTime('2001-01-28T03:53:22+00:00')).toBe(Date.UTC(2001, 0, 28, 3, 53, 22));
    expect(parseRecordTime('yesterday')).toBeNull();
    for (const bad of [null, [], 'x', {}, { name: 'A' }]) expect(parseTreeStatsRecord(bad)).toBeNull();
    expect(parsed(record({ attribs: {} })).startingAttributes).toBeNull();
  });
});

describe('the lookup', () => {
  /** Records by server for the exact name; the search page lists `listed`. */
  const site = (records: Record<string, any>, listed: string[] = []) => vi.fn(async (u: string) => {
    if (u.includes('/search?')) return { status: 200, ok: true, text: async () => listed.map((l) => `<li><a href="/${l}">x</a></li>`).join('') } as any;
    const hit = records[decodeURIComponent(u.replace('https://treestats.net/', '').replace(/\.json$/, ''))];
    return hit ? reply(200, hit) : reply(404);
  });

  it('asks all nine servers for the name, without credentials', async () => {
    const f = site({ 'Frostfell/Testra of Nowhere': record() });
    const r = await lookupRetailCharacter("  Testra  of Nowhere ", { fetch: f as any });
    expect(r.status === 'found' && r.characters.map((c) => c.server)).toEqual(['Frostfell']);
    expect(JSON.stringify(r)).not.toContain(SECRET);
    expect(f.mock.calls.map((c) => c[0])).toEqual(RETAIL_SERVERS.map((s) => `https://treestats.net/${s.id}/Testra%20of%20Nowhere.json`));
    expect((f.mock.calls[0] as any)[1]).toMatchObject({ credentials: 'omit', referrerPolicy: 'no-referrer' });
  });

  it('a name on two servers gives both, one server failing or not', async () => {
    const f = site({ 'Darktide/Testra': record({ server: 'Darktide' }), 'Solclaim/Testra': record({ server: 'Solclaim' }) });
    const flaky = vi.fn(async (u: string) => (u.includes('Leafcull') ? reply(503) : f(u)));
    const r = await lookupRetailCharacter('Testra', { fetch: flaky as any, retryDelayMs: 0 });
    expect(r.status === 'found' && r.characters.map((c) => c.server)).toEqual(['Darktide', 'Solclaim']);
  });

  it('another spelling of the capitals is found through one search', async () => {
    expect(cleanName(" o\u2019testra  x ")).toBe("o'testra x");
    const f = site({ 'Frostfell/Testra of Nowhere': record() }, ['Coldeve/Testra%20of%20Nowhere', 'Frostfell/Testra%20of%20Nowhere', 'Frostfell/Testra%20of%20Nowhere%20Two']);
    expect((await lookupRetailCharacter('testra OF nowhere', { fetch: f as any })).status).toBe('found');
    expect(f).toHaveBeenCalledTimes(9 + 1 + 1);
  });

  it('reads only exact retail matches from a search page', () => {
    const html = `<a href="/WintersEbb/O'Testra">a</a><a href='/Darktide/O%27TESTRA'>b</a><a href="/Coldeve/O'Testra">c</a><a href="/Frostfell/O'Testra+Two">d</a><a href="/rankings">e</a>`;
    expect(searchMatches(html, "o'testra")).toEqual([{ server: 'WintersEbb', name: "O'Testra" }, { server: 'Darktide', name: "O'TESTRA" }]);
  });

  it('not found, not retail, one quiet retry, down, too slow, abandoned', async () => {
    const run = (f: any, o = {}) => lookupRetailCharacter('Testra', { fetch: f, retryDelayMs: 0, ...o });
    expect((await run(site({}))).status).toBe('not_found');
    expect((await run(site({ 'Frostfell/Testra': record({ created_at: '2019-06-01 00:00:00 +0000' }) }))).status).toBe('not_retail');
    const seen = new Set<string>();
    const ok = site({ 'Frostfell/Testra': record() });
    expect((await run(async (u: string) => { if (!seen.has(u)) { seen.add(u); throw new TypeError('network'); } return ok(u); })).status).toBe('found');
    const down = vi.fn(async () => reply(503));
    expect((await run(down)).status).toBe('unavailable');
    expect(down).toHaveBeenCalledTimes(18);
    expect((await run(() => new Promise(() => {}), { timeoutMs: 20 })).status).toBe('unavailable');
    const ctl = new AbortController();
    const p = run(() => new Promise(() => {}), { signal: ctl.signal });
    ctl.abort();
    expect((await p).status).toBe('unavailable');
    expect((await run(async () => reply(200, '<html>'))).status).toBe('unavailable');
  });
});

describe('attributes and heritage', () => {
  const set = (a: number[]) => ({ strength: a[0], endurance: a[1], coordination: a[2], quickness: a[3], focus: a[4], self: a[5] });
  it('innate augmentations (+5 each) come off the attribute they raised', () => {
    expect(fitStartingAttributes(set([10, 90, 70, 10, 100, 100]), { endurance: 10 }, 330)).toEqual({ attributes: set([10, 40, 70, 10, 100, 100]), trimmed: false });
    expect(fitStartingAttributes(set([10, 100, 30, 10, 100, 100]), { endurance: 4 }, 330)).toEqual({ attributes: set([10, 80, 30, 10, 100, 100]), trimmed: false });
  });
  it('points moved between attributes later come off the lowest', () => {
    expect(fitStartingAttributes(set([10, 60, 100, 100, 100, 10]), { self: 10 }, 330)).toEqual({ attributes: set([10, 10, 100, 100, 100, 10]), trimmed: true });
  });
  it('a character within its credits is left alone', () => {
    expect(fitStartingAttributes(set([10, 10, 10, 100, 100, 90]), { self: 2 }, 330)).toEqual({ attributes: set([10, 10, 10, 100, 100, 90]), trimmed: false });
  });
  it('every race name TreeStats writes reads as the Heritage page has it', () => {
    const written = ['Aluvian', "Gharu'ndim", 'Sho', 'Viamontian', 'Shadowbound', 'Gearknight', 'Tumerok', 'Lugian', 'Empyrean', 'Penumbraen', 'Undead', 'Olthoi', 'OlthoiAcid'];
    expect(written.map(heritageForRace)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
    expect(written.map(raceLabel)).toEqual(['Aluvian', "Gharu'ndim", 'Sho', 'Viamontian', 'Umbraen', 'Gear Knight', 'Aun Tumerok', 'Lugian', 'Empyrean', 'Penumbraen', 'Undead', 'Olthoi Soldier', 'Olthoi Spitter']);
    expect(raceLabel('Something')).toBe('Something');
  });

  it('race names in any spelling', () => {
    expect(["Gharu'ndim", 'Shadowbound', 'Umbraen', 'Gear Knight', 'Aun Tumerok', 'Olthoi Spitter', 'Golem'].map(heritageForRace)).toEqual([2, 5, 5, 6, 7, 13, null]);
  });
});

const DM_PORTAL = 'dat/sets/classic-dereth/client_portal.dat';
const P1999 = 'dat/sets/ac1999-retail/portal.dat';
const hasEoL = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.local);

describe.skipIf(!hasEoL)('the page, on each era\'s real CharGen', () => {
  let H: GameUIFixture;
  let dat: any;
  let CharacterGenerator: any;
  let answer: (url: string) => Promise<any>;
  const savedFetch = globalThis.fetch;
  beforeAll(async () => {
    H = await mountGameUI();
    dat = await import('@ac/dat-parser');
    ({ CharacterGenerator } = await import('../packages/dat-parser/src/file-types/CharacterGenerator.js'));
    const local = openDat(DAT_PATHS.local);
    dat.registerStringTable(dat.parseStringTable(local.getReader(0x23000001)));
    dat.registerStringTable(dat.parseStringTable(local.getReader(0x23000002)));
    globalThis.fetch = ((u: string) => answer(u)) as any;
  });
  afterAll(() => { globalThis.fetch = savedFetch; H?.teardown(); });
  beforeEach(() => { H.ui.chargenOlthoiDisallowed = false; answer = async () => { throw new Error('no lookup expected'); }; });

  const useEra = (portal: DatDatabase, heritages: number[] | null) => {
    const ui = H.ui; stub(ui);
    ui.charGen = new CharacterGenerator(portal.getReader(0x0e000002));
    ui.skillTable = new dat.SkillTable(portal.getReader(0x0e000004));
    ui.eraHeritages = heritages ? new Set(heritages) : null;
    openChargen(ui, { custom: false });
    return ui;
  };
  const eor = () => useEra(openDat(DAT_PATHS.portal), null);
  const lookUp = async (ui: any, raw: any) => {
    answer = async (u) => (u.includes('/Frostfell/') ? reply(200, raw) : reply(404));
    ui.chargenRetail.open = true;
    ui.chargenRetail.name = raw.name;
    await ui.lookUpRetailCharacter();
    return ui.chargenRetail.result;
  };
  const levels = (ui: any) => Object.fromEntries([...ui.wizard.skills].map(([id, l]: any) => [ui.skillTable.skills.get(id).name, l]));
  const text = (ui: any): string => retailPageRuns(ui.chargenRetail).map((r) => r.text).join('');
  const sane = (ui: any) => {
    expect(ui.chargenDraftRefusal(ui.captureChargenDraft().wizard)).toBeNull();
    expect(ui.wizard.skillCreditsRemaining).toBeGreaterThanOrEqual(0);
  };

  it('end of retail: a mage keeps War Magic specialized and trains the rest while credits last', async () => {
    const ui = eor();
    const face = { ...ui.wizard.appearance };
    expect((await lookUp(ui, record())).kind).toBe('found');
    expect(text(ui)).toContain('new level 1 character');
    expect(text(ui)).toContain('Level 180 when last recorded, January 31, 2017.');
    expect(text(ui)).toContain('Not enough starting credits for: Creature Enchantment, Item Enchantment, Mana Conversion.');
    expect(text(ui)).not.toContain(SECRET);
    ui.useRetailCharacter();
    expect(ui.chargenRetail.open).toBe(false);
    expect(ui.wizard).toMatchObject({ heritage: 3, gender: 2, name: 'Testra of Nowhere', currentStep: 0 });
    expect(ui.wizard.attributes).toEqual({ strength: 10, endurance: 10, coordination: 100, quickness: 10, focus: 100, self: 100 });
    const l = levels(ui);
    expect(l['War Magic']).toBe(3);
    expect(l['Melee Defense']).toBe(2);
    // 28 + 12 + 10 of 52 credits: Life Magic (once specialized) is trained, the next one no longer fits.
    expect(l['Life Magic']).toBe(2);
    expect(l['Creature Enchantment'] ?? 0).toBeLessThan(2);
    expect(ui.wizard.skillCreditsRemaining).toBe(2);
    expect(l.Run).toBe(2);
    sane(ui);
    // The face is the page's own roll, held to the new heritage and gender.
    expect(ui.wizard.appearance.skinHue).toBe(face.skinHue);
    // Another heritage picked straight after keeps what was filled in.
    ui.wizard.setHeritageGroup(1, ui.chargenRollDeps(), ui.chargenRandomSource);
    expect(ui.wizard.attributes.focus).toBe(100);
    expect(levels(ui)['War Magic']).toBe(3);
  });

  it('end of retail: a swordsman', async () => {
    const ui = eor();
    await lookUp(ui, record({ race: 'Viamontian', gender: 'Male' }, SWORDSMAN));
    ui.useRetailCharacter();
    const l = levels(ui);
    expect(ui.wizard.heritage).toBe(4);
    expect([l['Heavy Weapons'], l['Melee Defense'], l['Life Magic'], l.Healing, l['Dual Wield']]).toEqual([3, 3, 2, 2, 2]);
    expect(ui.wizard.skillCreditsRemaining).toBe(0); // 12 + 20 + 12 + 6 + 2
    sane(ui);
  });

  it('a bare record: name, race and gender filled in, the profession on the page kept', async () => {
    const bare = record({ race: 'Shadowbound', gender: 'Male', level: null, birth: null, attribs: null, skills: null, properties: null, vitals: null, titles: null });
    const ui = eor();
    ui.wizard.setTemplate(3);
    ui.wizard.setHeritageGroup(1, ui.chargenRollDeps(), ui.chargenRandomSource);
    const { templateIndex, attributes } = ui.wizard;
    expect(attributes).not.toEqual({ strength: 10, endurance: 10, coordination: 10, quickness: 10, focus: 10, self: 10 });
    expect((await lookUp(ui, bare)).kind).toBe('found');
    expect(text(ui)).not.toMatch(/Level (0|null)/);
    expect(text(ui)).toContain('Umbraen, male.');
    expect(text(ui)).toContain('Only the name, race and gender were found');
    expect(text(ui)).toContain('Choose the attributes and skills yourself');
    ui.useRetailCharacter();
    expect(ui.wizard).toMatchObject({ heritage: 5, gender: 1, name: 'Testra of Nowhere', templateIndex, attributes });
    sane(ui);
    // After a full record, a bare one keeps nothing of it.
    await lookUp(ui, record());
    ui.useRetailCharacter();
    expect(levels(ui)['War Magic']).toBe(3);
    await lookUp(ui, bare);
    ui.useRetailCharacter();
    expect(levels(ui)['War Magic'] ?? 0).toBeLessThan(2);
    expect(ui.wizard.attributes.focus).toBe(10);
    // An Olthoi has none to choose.
    await lookUp(ui, { ...bare, race: 'Olthoi' });
    expect(text(ui)).not.toContain('Choose the attributes');
  });

  it('the Summary page never opens with an imported name selected', async () => {
    const ui = eor();
    await lookUp(ui, record());
    ui.useRetailCharacter();
    const proto = Object.getPrototypeOf(H.container.ownerDocument.createElement('input'));
    const focus = proto.focus;
    proto.focus = function (this: any) { focus.call(this); this.select(); }; // WebKit
    try { ui.wizard.setProgressState(5); ui.renderCharacterCreate(); } finally { proto.focus = focus; }
    const input = [...H.container.ownerDocument.querySelectorAll('input')].find((i: any) => i.value === 'Testra of Nowhere') as any;
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 0]);
  });

  it('Olthoi: filled in where offered, refused where the server forbids them', async () => {
    const ui = eor();
    expect((await lookUp(ui, record({ race: 'Olthoi' }))).kind).toBe('found');
    ui.useRetailCharacter();
    expect(ui.wizard.heritage).toBe(12);
    expect(ui.wizard.attributes.focus).toBe(10);
    sane(ui);
    ui.chargenOlthoiDisallowed = true;
    openChargen(ui, { custom: false });
    expect((await lookUp(ui, record({ race: 'Olthoi' }))).kind).toBe('olthoi_not_offered');
    expect(text(ui)).toContain('no Olthoi characters');
  });

  it('a name with an apostrophe or hyphen is filled in; one refused is left to the player', async () => {
    const ui = eor();
    for (const name of ["Testra'a Quill", 'Zhan-Ri']) {
      await lookUp(ui, record({ name }));
      expect(text(ui)).toContain(`Name: ${name}`);
      ui.useRetailCharacter();
      expect(ui.wizard).toMatchObject({ name, nameValid: true });
    }
    // Refused: the character before's name does not stay behind.
    await lookUp(ui, record({ name: 'Testra 9' }));
    expect(text(ui)).toContain('The name is not allowed');
    ui.useRetailCharacter();
    expect(ui.wizard.name).toBe('');
    expect(ui.chargenNameEntered).toBe(false);
    // One the player typed does.
    ui.wizard.setName('Borrim Vale');
    ui.chargenNameEntered = true;
    await lookUp(ui, record({ name: 'Testra 9' }));
    ui.useRetailCharacter();
    expect(ui.wizard.name).toBe('Borrim Vale');
    expect(ui.chargenNameEntered).toBe(true);
  });

  it('untouched: the page opens as before, the button aside, and asks TreeStats nothing', () => {
    const ui = eor();
    const before = JSON.stringify(ui.captureChargenDraft());
    expect(H.container.ownerDocument.querySelector('.retail-character-page')).toBeNull();
    expect(H.container.ownerDocument.querySelectorAll('.heritage-btn').length).toBeGreaterThanOrEqual(13);
    (H.container.ownerDocument.querySelector('#btn-retail-character') as any).click();
    expect(H.container.ownerDocument.querySelector('.retail-name-input')).not.toBeNull();
    expect(H.container.ownerDocument.querySelector('.retail-server-btn')).toBeNull();
    (H.container.ownerDocument.querySelector('#btn-back') as any).click();
    expect(H.container.ownerDocument.querySelector('.heritage-btn')).not.toBeNull();
    expect(JSON.stringify(ui.captureChargenDraft())).toBe(before);
    (H.container.ownerDocument.querySelector('#btn-next') as any).click();
    expect(H.container.ownerDocument.querySelector('#btn-retail-character')).toBeNull();
  });

  it('Next with a character on screen takes it along; Back does not', async () => {
    const ui = eor();
    const doc = H.container.ownerDocument;
    const before = JSON.stringify(ui.captureChargenDraft());
    await lookUp(ui, record());
    (doc.querySelector('#btn-back') as any).click();
    expect(JSON.stringify(ui.captureChargenDraft())).toBe(before);
    await lookUp(ui, record());
    (doc.querySelector('#btn-next') as any).click();
    expect(ui.wizard).toMatchObject({ currentStep: 1, heritage: 3, name: 'Testra of Nowhere' });
    expect(ui.wizard.attributes.focus).toBe(100);
    expect(ui.chargenRetail.open).toBe(false);
  });

  it('a name on two servers: the player picks one from the list', async () => {
    const ui = eor();
    const doc = H.container.ownerDocument;
    answer = async (u) => (u.includes('/Darktide/') ? reply(200, record({ server: 'Darktide', race: 'Aluvian' }))
      : u.includes('/WintersEbb/') ? reply(200, record({ server: 'WintersEbb', level: null, attribs: null, skills: null })) : reply(404));
    Object.assign(ui.chargenRetail, { open: true, name: 'Testra' });
    await ui.lookUpRetailCharacter();
    expect(text(ui)).toContain('There was a Testra on 2 servers');
    expect(text(ui)).toContain('Darktide\nAluvian, female. Level 180.');
    expect(text(ui)).toContain("Winter's Ebb\nSho, female. Only the name, race and gender were recorded.");
    expect(doc.querySelectorAll('.retail-server-btn')).toHaveLength(2);
    expect(doc.querySelector('.retail-use')!.children).toHaveLength(0);
    (doc.querySelectorAll('.retail-server-btn')[1] as any).click();
    expect(text(ui)).toContain("Winter's Ebb. Sho");
    (doc.querySelectorAll('.retail-server-btn')[0] as any).click();
    ui.useRetailCharacter();
    expect(ui.wizard.heritage).toBe(1);
  });

  it('leaving the view drops a late answer', async () => {
    const ui = eor();
    let send: (v: any) => void = () => {};
    const held = new Promise((r) => { send = r; });
    answer = () => held;
    ui.chargenRetail.open = true;
    ui.chargenRetail.name = 'Testra';
    const pending = ui.lookUpRetailCharacter();
    ui.closeChargenRetail();
    ui.renderCharacterCreate();
    send(reply(200, record()));
    await pending;
    expect(ui.chargenRetail).toMatchObject({ open: false, result: { kind: 'idle' } });
  });

  it.skipIf(!existsSync(DM_PORTAL))('Dark Majesty: no 2012 weapon skills, credits kept for one; a later heritage is left to the player', async () => {
    const ui = useEra(openDat(DM_PORTAL), [1, 2, 3]);
    await lookUp(ui, record({ race: 'Viamontian' }, SWORDSMAN));
    expect(text(ui)).toContain('This world has no Viamontian characters');
    expect(text(ui)).toContain('Not a skill in this world: Heavy Weapons, Dual Wield.');
    expect(text(ui)).toContain('8 skill credits are kept');
    ui.useRetailCharacter();
    expect([1, 2, 3]).toContain(ui.wizard.heritage);
    expect(ui.wizard.skillCreditsRemaining).toBeGreaterThanOrEqual(8);
    expect(levels(ui)['Melee Defense']).toBe(3);
    sane(ui);
  });

  it.skipIf(!existsSync(P1999))('AC1999: the same, against the 1999 SkillTable', async () => {
    const portal = new DatDatabase(new FileDatBytes(P1999));
    portal.setOverlay(ac1999PortalOverlay());
    const ui = useEra(portal, null);
    await lookUp(ui, record());
    ui.useRetailCharacter();
    expect(ui.wizard).toMatchObject({ heritage: 3, gender: 2 });
    expect(levels(ui)['War Magic']).toBe(3);
    expect(levels(ui).Salvaging).toBeUndefined();
    sane(ui);
  });

  it('no CharGen: no button', () => {
    const ui = eor();
    ui.charGen = null;
    expect(ui.chargenRetailAvailable()).toBe(false);
  });
});
