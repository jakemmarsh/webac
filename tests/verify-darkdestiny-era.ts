/**
 * ERA.darkdestiny — the Dark Destiny era: ClassicACE Infiltration's login on
 * the world's own DAT release, hosted as a streamed set alone
 * (docs/dark-majesty-support.md, "Custom-DAT worlds: Dark Destiny").
 *
 * The profile and the boot plan run with no DATs. The second half reads the
 * real Release 1.6 files (dat-sets/darkdestiny-1.6, not in CI) through the
 * code chargen and the skills panel use, and pins stock Infiltration and end
 * of retail beside it where the code is shared.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ERA_PROFILES, EOR_ERA_ID, eraProfile, string16WireFor, ownRoles, datMismatch, DAT_FILE_NAMES, type DatRole } from '../packages/renderer/src/era/EraProfiles';
import { planEraDats, eraStreamPlan, eraDatsKey, eraPortalOverlay, resolveBootEra } from '../packages/renderer/src/era/EraBoot';
import { eraClientRules, unsupportedFeatures } from '../packages/renderer/src/era/EraFeatures';
import { landscapeDetailTexturesOption } from '../packages/renderer/src/era/EraWorldRules';
import { resolveRuntimeConfig } from '../packages/renderer/src/config/RuntimeConfig';
import { eraIdFrom } from '../packages/renderer/src/launcher/worldDirectory';
import { launcherEraTarget } from '../packages/renderer/src/launcher/launcherLogin';
import { visibleHeritageRows, heritageListed } from '../packages/renderer/src/ui/HeritageRows';
import { resolveHeritageDisplayName } from '../packages/renderer/src/utils/heritageDisplayName';
import { chargenTotalNumSkills, defaultChargenSkillClasses } from '../packages/renderer/src/ui/chargenSkillDefaults';
import { chargenSkillRecord, chargenSkillFormulaText, chargenSkillInfoText } from '../packages/renderer/src/ui/ChargenSkillRows';
import { skillPanelCensusIds } from '../packages/renderer/src/ui/SkillDisplay';
import { regionDetailSurfaces, landscapeDetailSeeThrough } from '../packages/renderer/src/models/DetailTexturing.js';
import { TextureManager } from '../packages/renderer/src/models/TextureManager.js';
import { CharacterGenerator, SkillTable, SpellTable, DatReader } from '../packages/dat-parser/src/index.js';
import { EnvCell, LandblockInfo } from '../packages/dat-parser/src/index.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { parseStringTable } from '../packages/dat-parser/src/file-types/LayoutDesc';
import { SkillAdvancementClass } from '@ac/shared';
import { openDat, DAT_PATHS, DAT_SETS_DIR } from './_harness/dat.js';
// @ts-expect-error -- a plain .mjs tool without type declarations
import { buildConfig } from '../tools/lib/web-release.mjs';

const ROOT = resolve(__dirname, '..');
const DD = ERA_PROFILES.darkdestiny;
const INF = ERA_PROFILES['classicace-infiltration'];
const POINTER = 'https://dats.playwebac.com/v1/sets/darkdestiny-1.6.json';

describe('the Dark Destiny era profile', () => {
  it('is Infiltration\'s login and wire on its own three DATs; highres stays end of retail\'s', () => {
    expect(DD.id).toBe('darkdestiny');
    expect(DD.login).toEqual({ clientVersion: 'i104', authStyle: 'account-password' });
    expect(DD.login).toEqual(INF.login);
    expect(string16WireFor(DD, 'ACE')).toBe('ace');
    expect(string16WireFor(DD, 'GDL')).toBe('ace');
    expect(ownRoles(DD)).toEqual(['portal', 'cell', 'local']);
    expect([DD.own.portal!.iterations, DD.own.cell!.iterations, DD.own.local!.iterations]).toEqual([10132, 10011, 10002]);
    // Its own files and its own DAT cache entries: never another era's.
    expect(eraDatsKey(DD)).toBe('darkdestiny');
    expect(DD.datsOf).toBeUndefined();
    expect(eraPortalOverlay(DD)).toBeNull();
  });

  it('runs the end-of-retail exe as every classic era does: Infiltration\'s client and world rules, nothing unsupported', () => {
    expect(eraClientRules(DD)).toBe(eraClientRules(INF));
    expect(eraClientRules(DD)).not.toBe(eraClientRules(eraProfile(EOR_ERA_ID)));
    expect(unsupportedFeatures(DD).size).toBe(0);
    expect(landscapeDetailTexturesOption(eraClientRules(DD).world)).toBe(landscapeDetailTexturesOption(eraClientRules(INF).world));
    expect(DD.heritages).toEqual(INF.heritages);
    expect(DD.reloginKillsSilently).toBeUndefined();
  });

  it('survives the launcher directory, the ENTER era choice and ?era=', () => {
    expect(eraIdFrom('darkdestiny')).toBe('darkdestiny');
    expect(launcherEraTarget({ era: 'darkdestiny', kind: 'listed', eraUnknown: false }, eraProfile(EOR_ERA_ID)!).id).toBe('darkdestiny');
    expect(resolveBootEra({ search: '?era=darkdestiny', pending: null }).id).toBe('darkdestiny');
    // A world of stock Infiltration still loads stock Infiltration.
    expect(launcherEraTarget({ era: 'classicace-infiltration', kind: 'listed', eraUnknown: false }, DD).id).toBe('classicace-infiltration');
  });
});

describe('the Dark Destiny set is hosted as a streamed set alone', () => {
  const prod = JSON.parse(readFileSync(resolve(ROOT, 'deploy/web/env/production.json'), 'utf8'));
  const prodCfg = () => resolveRuntimeConfig(buildConfig(prod), '', false);
  const counting = (answer: boolean) => {
    const seen: string[] = [];
    return { seen, probes: { headOk: async (u: string) => { seen.push(u); return answer; } } };
  };

  it('production streams it from its own pointer and configures no whole-DAT base', () => {
    const cfg = prodCfg();
    expect(cfg.eraDatSets.darkdestiny).toBe(POINTER);
    expect(cfg.eraAssetBases.darkdestiny).toBeUndefined();
    expect(eraStreamPlan(DD, cfg)).toEqual({ interface: { manifestUrl: POINTER }, world: { manifestUrl: POINTER }, separateWorld: false });
    // Stock Infiltration keeps its own set.
    expect(eraStreamPlan(INF, cfg).world).toEqual({ manifestUrl: 'https://dats.playwebac.com/v1/sets/classicace-infiltration-1.9.json' });
  });

  it('under the production config ENTER and boot plan the era without one whole-DAT request, though no whole file is hosted', async () => {
    const { seen, probes } = counting(false);
    const plan = await planEraDats(DD, prodCfg(), probes);
    expect(seen).toEqual([]);
    expect('missing' in plan).toBe(false);
    expect('sources' in plan && Object.keys(plan.sources).sort()).toEqual(['cell', 'highres', 'local', 'portal']);
    // highres is end of retail's file; the era's roles carry its cache namespace.
    expect('sources' in plan && plan.sources.highres).toEqual({ kind: 'url', url: `${prod.assetBase}/client_highres.dat` });
    expect('sources' in plan && plan.sources.portal.cacheNamespace).toBe('darkdestiny');
  });

  it('the same holds for every classic era with a streamed set; AC1999 still skips only its world', async () => {
    for (const id of ['classicace-infiltration', 'classicace-customdm', 'classic-dereth', 'classic-dereth-1-0']) {
      const { seen, probes } = counting(false);
      const plan = await planEraDats(ERA_PROFILES[id], prodCfg(), probes);
      expect(seen, id).toEqual([]);
      expect('missing' in plan, id).toBe(false);
    }
    const { seen, probes } = counting(false);
    expect('missing' in await planEraDats(ERA_PROFILES['ac1999-retail'], prodCfg(), probes)).toBe(false);
    expect(seen).toEqual([]);
  });

  it('with no streamed set (local dev, ?rawDats) every own role is probed, and unhosted files are named as missing', async () => {
    for (const cfg of [resolveRuntimeConfig(null, ''), resolveRuntimeConfig(buildConfig(prod), '?rawDats', false)]) {
      const miss = counting(false);
      expect(await planEraDats(DD, cfg, miss.probes)).toMatchObject({ missing: ['portal', 'cell', 'local'] });
      expect(miss.seen.length).toBeGreaterThanOrEqual(3);
      const ok = counting(true);
      const plan = await planEraDats(DD, cfg, ok.probes);
      expect('sources' in plan && plan.sources.portal.url.endsWith('/sets/darkdestiny/client_portal.dat')).toBe(true);
      expect(ok.seen).toHaveLength(3);
    }
    // Stock Infiltration under ?rawDats probes its configured whole-DAT base first, as before.
    const inf = counting(true);
    const plan = await planEraDats(INF, resolveRuntimeConfig(buildConfig(prod), '?rawDats', false), inf.probes);
    expect('sources' in plan && plan.sources.portal.url).toBe('https://dats.playwebac.com/v1/raw/classicace-infiltration-1.9/client_portal.dat');
  });
});

// ── The real files ───────────────────────────────────────────────────────────

const DD_DIR = resolve(DAT_SETS_DIR, 'darkdestiny-1.6');
const INF_DIR = resolve(DAT_SETS_DIR, 'classicace-infiltration-1.9');
const files = (dir: string) => ['client_portal.dat', 'client_cell_1.dat', 'client_local_English.dat'].map((f) => `${dir}/${f}`);
const hasDd = files(DD_DIR).every((f) => existsSync(f));
const hasInf = files(INF_DIR).every((f) => existsSync(f));
const hasEor = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.local);

type Db = ReturnType<typeof openDat>;
const stringsOf = (db: Db): ((id: number) => string | null) => {
  const map = new Map<number, string>();
  for (const fid of db.listFileIds(0x23)) {
    for (const e of parseStringTable(db.getReader(fid)).entries) map.set(e.id, e.strings.join(''));
  }
  return (id) => map.get(id) ?? null;
};

describe.skipIf(!hasDd || !hasInf)('Release 1.6 against the profile, and against stock Infiltration', () => {
  let dd: Record<'portal' | 'cell' | 'local', Db>;
  let inf: Record<'portal' | 'cell' | 'local', Db>;
  beforeAll(() => {
    const open = (dir: string) => ({ portal: openDat(`${dir}/client_portal.dat`), cell: openDat(`${dir}/client_cell_1.dat`), local: openDat(`${dir}/client_local_English.dat`) });
    dd = open(DD_DIR);
    inf = open(INF_DIR);
  });

  it('the profile accepts exactly these files; the portal and cell of the two sets are never taken for each other', () => {
    for (const role of ['portal', 'cell', 'local'] as DatRole[]) {
      expect(datMismatch(DD, role, dd[role as 'portal']), role).toBeNull();
      expect(datMismatch(INF, role, inf[role as 'portal']), role).toBeNull();
    }
    expect(datMismatch(DD, 'portal', inf.portal)).toMatch(/version 10006; Dark Destiny needs version 10132/);
    expect(datMismatch(DD, 'cell', inf.cell)).toMatch(/version 10001; Dark Destiny needs version 10011/);
    expect(datMismatch(INF, 'portal', dd.portal)).toMatch(/version 10132; ClassicACE Infiltration needs version 10006/);
    expect(datMismatch(INF, 'cell', dd.cell)).toMatch(/version 10011; ClassicACE Infiltration needs version 10001/);
    expect(DAT_FILE_NAMES.portal).toBe('client_portal.dat');
  });

  it('the language DAT holds Infiltration 1.9\'s files, one for one (the same iteration 10002)', () => {
    const a = dd.local.listFileIds().sort((x, y) => x - y), b = inf.local.listFileIds().sort((x, y) => x - y);
    expect(a).toEqual(b);
    for (const id of a) {
      expect(Buffer.from(dd.local.getUntranslatedFileData(id)!).equals(Buffer.from(inf.local.getUntranslatedFileData(id)!)), id.toString(16)).toBe(true);
    }
  });

  describe('heritages', () => {
    let cg: CharacterGenerator;
    let infCg: CharacterGenerator;
    let strings: (id: number) => string | null;
    beforeAll(() => {
      cg = new CharacterGenerator(dd.portal.getReader(0x0e000002));
      infCg = new CharacterGenerator(inf.portal.getReader(0x0e000002));
      strings = stringsOf(dd.local);
    });

    it('the heritage page lists Aluvian, Gharu\'ndim and Sho, as on Infiltration', () => {
      const allowed = new Set(DD.heritages);
      const defined = (h: number) => cg.heritageGroups.has(h) && allowed.has(h);
      expect(visibleHeritageRows(strings, defined).map((r) => r.label)).toEqual(['Aluvian', "Gharu'ndim", 'Sho']);
      // The language DAT alone already hides the other ten.
      expect(visibleHeritageRows(strings).map((r) => r.key)).toEqual([1, 2, 3]);
    });

    it('Golem (14) is in CharGen but cannot be created: no sex, no template, no start area, no page row', () => {
      expect([...cg.heritageGroups.keys()]).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
      expect([...infCg.heritageGroups.keys()]).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
      const golem = cg.heritageGroups.get(14)!;
      expect(golem.name).toBe('Golem');
      expect([golem.genders.size, golem.templates.length, golem.primaryStartAreas.length, golem.secondaryStartAreas.length]).toEqual([0, 0, 0, 0]);
      const allowed = new Set(DD.heritages);
      expect(heritageListed(14, strings, (h) => cg.heritageGroups.has(h) && allowed.has(h))).toBe(false);
      // Wherever a heritage id is shown, an id past retail's thirteen reads its CharGen name.
      expect(resolveHeritageDisplayName(14, golem.name)).toBe('Golem');
      expect(resolveHeritageDisplayName(1, cg.heritageGroups.get(1)!.name)).toBe('Aluvian');
      // Its icon is in the set.
      expect(dd.portal.hasFile(golem.iconImage)).toBe(true);
    });

    it('the three playable heritages keep both sexes and their templates', () => {
      for (const h of [1, 2, 3]) {
        const g = cg.heritageGroups.get(h)!;
        expect([...g.genders.keys()], String(h)).toEqual([1, 2]);
        expect(g.templates.length, String(h)).toBe(infCg.heritageGroups.get(h)!.templates.length);
      }
    });
  });

  describe('skills', () => {
    let st: SkillTable;
    let infSt: SkillTable;
    let cg: CharacterGenerator;
    beforeAll(() => {
      st = new SkillTable(dd.portal.getReader(0x0e000004));
      infSt = new SkillTable(inf.portal.getReader(0x0e000004));
      cg = new CharacterGenerator(dd.portal.getReader(0x0e000002));
    });

    it('the table is Infiltration\'s 36 plus 48–52, each with a name, a description and an icon in the set', () => {
      const added = [...st.skills.keys()].filter((id) => !infSt.skills.has(id)).sort((a, b) => a - b);
      expect(added).toEqual([48, 49, 50, 51, 52]);
      expect([...infSt.skills.keys()].every((id) => st.skills.has(id))).toBe(true);
      expect(added.map((id) => st.skills.get(id)!.name)).toEqual(['Shield', 'Dual Wield', 'Recklessness', 'Sneak Attack', 'Dirty Fighting']);
      for (const [id, s] of st.skills) {
        expect(s.name.length, String(id)).toBeGreaterThan(0);
        expect(s.description.length, String(id)).toBeGreaterThan(0);
        expect(dd.portal.hasFile(s.iconId), `${id} icon 0x${s.iconId.toString(16)}`).toBe(true);
      }
    });

    it('the character panel lists exactly the table (41 rows), whatever records the server sends', () => {
      const ids = skillPanelCensusIds(st.skills, [1, 2, 3, 53, 54]);
      expect(ids).toHaveLength(41);
      expect(ids).toEqual(expect.arrayContaining([48, 49, 50, 51, 52]));
      expect(ids).not.toContain(54);
      expect(skillPanelCensusIds(infSt.skills, [])).toHaveLength(36);
    });

    it('chargen sends 53 skill slots (Infiltration: 41), the new five untrained and buyable at the table\'s costs', () => {
      expect(chargenTotalNumSkills(st.skills)).toBe(53);
      expect(chargenTotalNumSkills(infSt.skills)).toBe(41);
      for (const h of [1, 2, 3]) {
        const classes = defaultChargenSkillClasses(st.skills, cg.heritageGroups.get(h)!.skills);
        expect(classes).toHaveLength(53);
        for (const id of [48, 49, 50, 51, 52]) expect(classes[id], `${h}/${id}`).toBe(SkillAdvancementClass.Untrained);
        // Ids the table lacks stay Inactive (41–47 are end-of-retail skills this set does not have).
        for (const id of [0, 8, 17, 25, 26, 41, 44, 47]) expect(classes[id], `${h}/${id}`).toBe(SkillAdvancementClass.Inactive);
      }
      expect(chargenSkillRecord(st.skills.get(48)!)).toEqual({ trainCost: 2, specCost: 4, untrainable: true, unspecializable: true });
      expect(chargenSkillRecord(st.skills.get(50)!)).toEqual({ trainCost: 4, specCost: 6, untrainable: true, unspecializable: true });
    });

    it('repriced and re-based skills read from the table: Crossbow 8/16, Dagger 6/12, Spear and Staff on Coordination + Focus', () => {
      expect([st.skills.get(3)!.trainedCost, st.skills.get(3)!.specializedCost]).toEqual([8, 16]);
      expect([infSt.skills.get(3)!.trainedCost, infSt.skills.get(3)!.specializedCost]).toEqual([6, 12]);
      expect([st.skills.get(4)!.trainedCost, st.skills.get(4)!.specializedCost]).toEqual([6, 12]);
      expect(chargenSkillFormulaText(st.skills.get(9)!.formula)).toBe('Formula : (Coordination + Focus) / 3');
      expect(chargenSkillFormulaText(infSt.skills.get(9)!.formula)).toBe('Formula : (Strength + Coordination) / 3');
      expect(chargenSkillFormulaText(st.skills.get(5)!.formula)).toBe('Formula : (Strength + Self) / 3');
      expect(chargenSkillFormulaText(st.skills.get(49)!.formula)).toBe('Formula : (Coordination + Coordination) / 3');
      const info = chargenSkillInfoText(st.skills.get(52)!, 10, SkillAdvancementClass.Trained);
      expect(info.title).toBe('Dirty Fighting (10)\n');
      expect(info.text).toContain('Training Bonus  +5\n');
    });

    it('each playable heritage\'s CharGen skill overrides name skills the table has', () => {
      for (const h of [1, 2, 3]) {
        for (const k of cg.heritageGroups.get(h)!.skills) expect(st.skills.has(k.skillNum), `${h}/${k.skillNum}`).toBe(true);
      }
    });
  });

  it('the twenty new spells parse with a name, a school the spellbook has, and an icon in the set', () => {
    const sp = new SpellTable(dd.portal.getReader(0x0e00000e));
    const base = new SpellTable(inf.portal.getReader(0x0e00000e));
    const added = [...sp.spells.keys()].filter((id) => !base.spells.has(id));
    expect(added).toHaveLength(20);
    expect([...base.spells.keys()].every((id) => sp.spells.has(id))).toBe(true);
    for (const id of added) {
      const s = sp.spells.get(id)!;
      expect(s.name.length, String(id)).toBeGreaterThan(0);
      expect([1, 2, 3, 4], `${id} school`).toContain(s.school);
      expect(dd.portal.hasFile(s.icon), `${id} icon 0x${s.icon.toString(16)}`).toBe(true);
    }
  });

  it('the landscape detail texture is the classic sets\' see-through one, so the Dark Majesty option row is offered', () => {
    const rd = new RegionDesc(new DatReader(dd.portal.getFileData(0x13000000)!));
    const s = regionDetailSurfaces(rd.terrainInfo.landSurfaces.texMerge!);
    expect(s.landscape).toEqual({ texGID: 0x5001786, tiling: 4 });
    expect(landscapeDetailSeeThrough(new TextureManager(dd.portal).getRGBA(0x5001786)!)).toBe(true);
  });
});

// Release 1.3 (the set hosted until 2026-12-18) beside the hosted one: the server boots a client on it, so the profile must too.
const DD_PREV_DIR = resolve(DAT_SETS_DIR, 'darkdestiny-1.3');
const hasPrev = files(DD_PREV_DIR).every((f) => existsSync(f));

describe.skipIf(!hasDd || !hasPrev)('Release 1.6 against Release 1.3', () => {
  let now: Record<'portal' | 'cell' | 'local', Db>;
  let prev: Record<'portal' | 'cell' | 'local', Db>;
  beforeAll(() => {
    const open = (dir: string) => ({ portal: openDat(`${dir}/client_portal.dat`), cell: openDat(`${dir}/client_cell_1.dat`), local: openDat(`${dir}/client_local_English.dat`) });
    now = open(DD_DIR);
    prev = open(DD_PREV_DIR);
  });

  it('the profile refuses the 1.3 portal and cell (10086 / 10009), which the server now boots', () => {
    expect(datMismatch(DD, 'portal', prev.portal)).toMatch(/version 10086; Dark Destiny needs version 10132/);
    expect(datMismatch(DD, 'cell', prev.cell)).toMatch(/version 10009; Dark Destiny needs version 10011/);
    expect(datMismatch(DD, 'local', prev.local)).toBeNull();
  });

  it('CharGen, the skill, spell and XP tables and every interface file are 1.3\'s byte for byte: the release adds no rules or UI', () => {
    for (const id of [0x0e000002, 0x0e000003, 0x0e000004, 0x0e00000e, 0x0e00000f, 0x0e000018]) {
      expect(Buffer.from(now.portal.getUntranslatedFileData(id)!).equals(Buffer.from(prev.portal.getUntranslatedFileData(id)!)), id.toString(16)).toBe(true);
    }
    // No layout, enum / DID mapper, string, key map, action map or font was added, removed or changed.
    for (const type of [0x14, 0x21, 0x22, 0x23, 0x25, 0x26, 0x27, 0x31, 0x40]) {
      const a = now.portal.listFileIds(type).sort((x, y) => x - y), b = prev.portal.listFileIds(type).sort((x, y) => x - y);
      expect(a, type.toString(16)).toEqual(b);
      for (const id of a) expect(Buffer.from(now.portal.getUntranslatedFileData(id)!).equals(Buffer.from(prev.portal.getUntranslatedFileData(id)!)), id.toString(16)).toBe(true);
    }
    const a = now.local.listFileIds().sort((x, y) => x - y);
    expect(a).toEqual(prev.local.listFileIds().sort((x, y) => x - y));
    for (const id of a) expect(Buffer.from(now.local.getUntranslatedFileData(id)!).equals(Buffer.from(prev.local.getUntranslatedFileData(id)!)), id.toString(16)).toBe(true);
  });

  it('the five moved mansions: 122 interior cells left each old landblock and stand in each new one, as its LandblockInfo counts', () => {
    const interior = (db: Db, lb: number) => db.listFileIds().filter((i) => (i >>> 16) === lb && (i & 0xffff) >= 0x100 && (i & 0xffff) < 0xfffe).length;
    const numCells = (db: Db, lb: number) => new LandblockInfo(db.getReader(((lb << 16) | 0xfffe) >>> 0)).numCells;
    for (const lb of [0x42a6, 0x845b, 0xa777, 0xb1a3, 0xd467]) {
      expect([interior(prev.cell, lb), interior(now.cell, lb)], lb.toString(16)).toEqual([122, 0]);
      expect(numCells(now.cell, lb), lb.toString(16)).toBe(0);
    }
    for (const lb of [0x1035, 0x9721, 0xc6aa, 0xdb3c]) {
      expect([interior(prev.cell, lb), interior(now.cell, lb)], lb.toString(16)).toEqual([0, 122]);
      expect(numCells(now.cell, lb), lb.toString(16)).toBe(122);
    }
    // Holtburg's neighbour already had 22 cells.
    expect([interior(prev.cell, 0xa9b3), interior(now.cell, 0xa9b3), numCells(now.cell, 0xa9b3)]).toEqual([22, 144, 144]);
  });
});

// Release 1.4 (hosted 2026-12-18 to 2026-12-25): 1.5 only added portal files (glow models, textures, dye palettes).
const DD_14_DIR = resolve(DAT_SETS_DIR, 'darkdestiny-1.4');
describe.skipIf(!hasDd || !files(DD_14_DIR).every((f) => existsSync(f)))('Release 1.6 against Release 1.4', () => {
  it('the profile refuses the 1.4 portal and cell and takes its language file', () => {
    expect(datMismatch(DD, 'portal', openDat(`${DD_14_DIR}/client_portal.dat`))).toMatch(/version 10121; Dark Destiny needs version 10132/);
    expect(datMismatch(DD, 'cell', openDat(`${DD_14_DIR}/client_cell_1.dat`))).toMatch(/version 10010; Dark Destiny needs version 10011/);
    expect(datMismatch(DD, 'local', openDat(`${DD_14_DIR}/client_local_English.dat`))).toBeNull();
  });

  it('adds 265 art files and removes none', () => {
    const now = openDat(`${DD_DIR}/client_portal.dat`).listFileIds(), prev = openDat(`${DD_14_DIR}/client_portal.dat`).listFileIds();
    const before = new Set(prev), after = new Set(now);
    expect(prev.filter((id) => !after.has(id))).toEqual([]);
    const added: Record<string, number> = {};
    for (const id of now) if (!before.has(id)) added[(id >>> 24).toString(16)] = (added[(id >>> 24).toString(16)] ?? 0) + 1;
    expect(added).toEqual({ '1': 12, '4': 24, '5': 93, '6': 103, '8': 9, f: 24 });
  });
});

// Release 1.5 (hosted 2026-12-25 to 2026-12-29): 1.6 adds one dungeon to the cell DAT and nothing else.
const DD_15_DIR = resolve(DAT_SETS_DIR, 'darkdestiny-1.5');
describe.skipIf(!hasDd || !files(DD_15_DIR).every((f) => existsSync(f)))('Release 1.6 against Release 1.5', () => {
  it('the profile refuses the 1.5 cell (10010), which the server now boots, and takes its portal and language files', () => {
    expect(datMismatch(DD, 'cell', openDat(`${DD_15_DIR}/client_cell_1.dat`))).toMatch(/version 10010; Dark Destiny needs version 10011/);
    expect(datMismatch(DD, 'portal', openDat(`${DD_15_DIR}/client_portal.dat`))).toBeNull();
    expect(datMismatch(DD, 'local', openDat(`${DD_15_DIR}/client_local_English.dat`))).toBeNull();
  });

  it('adds the 617-room dungeon 0x0373 and nothing else: every room parses whole; two ids it names are missing from the release', () => {
    const cell = openDat(`${DD_DIR}/client_cell_1.dat`), portal = openDat(`${DD_DIR}/client_portal.dat`);
    const before = new Set(openDat(`${DD_15_DIR}/client_cell_1.dat`).listFileIds());
    const now = cell.listFileIds();
    const added = now.filter((id) => !before.has(id)), after = new Set(now);
    expect([...before].filter((id) => !after.has(id))).toEqual([]);
    expect(new Set(added.map((id) => id >>> 16))).toEqual(new Set([0x0373]));
    const rooms = added.filter((id) => (id & 0xffff) >= 0x100 && (id & 0xffff) < 0xfffe);
    expect(new LandblockInfo(cell.getReader(0x0373fffe)).numCells).toBe(rooms.length);
    const inPortal = new Set(portal.listFileIds());
    const missing: string[] = [];
    expect(rooms.length).toBe(617);
    for (const id of rooms) {
      const r = cell.getReader(id);
      const c = new EnvCell(r);
      expect(r.remaining, id.toString(16)).toBe(0);
      for (const want of [c.environmentId, ...c.surfaces, ...c.staticObjects.map((o) => o.id)]) if (!inPortal.has(want >>> 0)) missing.push(`${id.toString(16)}: ${want.toString(16)}`);
      for (const p of c.cellPortals) if (p.otherCellId !== 0xffff && !after.has(((0x0373 << 16) | p.otherCellId) >>> 0)) missing.push(`${id.toString(16)}: portal ${p.otherCellId.toString(16)}`);
    }
    // The release itself lacks two: Surface 0x0800fec1 (332 rooms name it) and one room's static GfxObj 0x0100281e.
    const names = (m: string) => m.split(': ')[1];
    expect([...new Set(missing.map(names))].sort()).toEqual(['100281e', '800fec1']);
  });
});

describe.skipIf(!hasEor)('end of retail is unchanged beside it', () => {
  it('thirteen heritages, 55 skill slots, and no Dark Destiny file is taken for an end-of-retail one', () => {
    const portal = openDat(DAT_PATHS.portal);
    const cg = new CharacterGenerator(portal.getReader(0x0e000002));
    expect(cg.heritageGroups.has(14)).toBe(false);
    expect(visibleHeritageRows(stringsOf(openDat(DAT_PATHS.local)))).toHaveLength(13);
    expect(chargenTotalNumSkills(new SkillTable(portal.getReader(0x0e000004)).skills)).toBe(55);
    expect(datMismatch(DD, 'portal', portal)).toMatch(/version 2072; Dark Destiny needs version 10132/);
  });
});
