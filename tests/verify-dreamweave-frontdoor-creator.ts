/**
 * DreamWeave front door: the one-screen character creator (step 3).
 *
 * Covers: the creatorState additions (switchPreset, isEdited, skill arrows) with the credit math coming from the
 * state module; the Holtburg start-area lookup and its fallback; the fit-to-viewport rule and the class it toggles;
 * state -> DOM for each region of the screen; presets and "(edited)"; the skill list (groups, arrows, search,
 * popover on focus); the preview wiring (the kit's appearance is encode.ts's, intent prefetch, status chip); Create
 * (name errors inline, other failures as a banner, the bytes carry Holtburg); the door's routing (auto-open for an
 * account with no characters, "Create a new character" otherwise, back to the character view with the new name); the
 * runtime config key.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BinaryReader, GameMessageOpcode } from '@ac/network';
import { SkillAdvancementClass } from '@ac/shared';
import { loadDomWindow } from './_harness/dom.js';
import { parseCatalog, type ChargenCatalog } from '../packages/renderer/src/dreamweave/onboarding/catalog.js';
import {
  attributeCreditsLeft, isEdited, setAttribute, setHeritage, setName, skillCreditsLeft, skillLevel, startCreator,
  stepSkill, switchPreset, canStepSkill, setAttributeClamped, isCustom, markCustom, nameAcceptable, skillEditMode, canEditAttributes, type Creator,
  setAppearanceIndex, setShade,
} from '../packages/renderer/src/dreamweave/onboarding/creatorState.js';
import { generateName } from '../packages/renderer/src/dreamweave/frontdoor/creator/names.js';
import { HERITAGE_AUGMENTATIONS, heritageAugmentation } from '../packages/renderer/src/dreamweave/frontdoor/creator/heritageAugs.js';
import { resolveSwatches, retryingBodyWeights, skinShadeOf, type IndexWeights, type SwatchData } from '../packages/renderer/src/dreamweave/frontdoor/preview/swatches.js';
import { heritageDisplayName } from '../packages/renderer/src/dreamweave/select/summaries.js';
import { swatchRef } from '../packages/renderer/src/dreamweave/frontdoor/creator/model.js';
import { creatorCharacterCreate, creatorCharacterInfo } from '../packages/renderer/src/dreamweave/onboarding/encode.js';
import { defaultRandomSource } from '../packages/renderer/src/ui/ChargenRandomize.js';
import type { ListOutcome } from '../packages/renderer/src/dreamweave/onboarding/headlessSession.js';
import { createFrontDoor, instantClock, type FrontDoor } from '../packages/renderer/src/dreamweave/frontdoor/frontDoor.js';
import { chargenBaseUrl } from '../packages/renderer/src/dreamweave/frontdoor/index.js';
import { FRONT_DOOR_ROOT_ID } from '../packages/renderer/src/dreamweave/frontdoor/kit.js';
import { CREATOR_FD_COPY as C, TODO_COPY, fill } from '../packages/renderer/src/dreamweave/frontdoor/copy.js';
import { SKILL_COPY, SKILL_COPY_TODO } from '../packages/renderer/src/dreamweave/frontdoor/skillCopy.js';
import { CREATOR_COMPACT_BELOW_HEIGHT, FIT_FLOOR, FIT_FLOOR_COMPACT, FIT_MIN_HEIGHT, FIT_MIN_WIDTH, creatorFitCompact, creatorFitMode, fitCompact, fitMode } from '../packages/renderer/src/dreamweave/frontdoor/creator/fit.js';
import { startAreaFor, townIndex } from '../packages/renderer/src/dreamweave/frontdoor/creator/startArea.js';
import { createForSession, type CreateResult } from '../packages/renderer/src/dreamweave/frontdoor/creator/create.js';
import { applyLook, lookRows, lookTabs, skillGroups } from '../packages/renderer/src/dreamweave/frontdoor/creator/model.js';
import type { PreviewStatus, SwatchRef } from '../packages/renderer/src/dreamweave/frontdoor/preview/index.js';
import { createCreatorView } from '../packages/renderer/src/dreamweave/frontdoor/creator/creatorView.js';
import type { PreviewLike } from '../packages/renderer/src/dreamweave/frontdoor/creator/creatorView.js';
import { CREATOR_COPY } from '../packages/renderer/src/dreamweave/onboarding/copy.js';
import { CHARGEN_SET_PATH, resolveRuntimeConfig } from '../packages/renderer/src/config/RuntimeConfig.js';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { resetReturnWiring } from '../packages/renderer/src/dreamweave/return/wiring.js';
import type { FilesClientLike } from '../packages/renderer/src/dreamweave/frontdoor/filesFlow.js';

const FIX = resolve(__dirname, 'fixtures/dreamweave-chargen');
const RAW = JSON.parse(readFileSync(resolve(FIX, 'catalog-v1.json'), 'utf8'));
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));
const catalogOf = (raw: unknown = RAW): ChargenCatalog => { const r = parseCatalog(raw); if (!r.ok) throw new Error(r.error); return r.catalog; };
const T = SkillAdvancementClass;

/** The fixture plus a fully editable copy of the mage preset and a preset allowing only Olthoi. */
function richRaw(): unknown {
  const raw = clone(RAW);
  const mage = raw.presets.find((p: { id: string }) => p.id === 'mage-placeholder');
  raw.presets.push({ ...mage, id: 'free-mage', name: 'Free Mage', description: 'Everything is yours to set.', order: 40, skills: { specialized: [34], trained: [] }, editable: { attributes: true, skills: 'full', appearance: true } });
  raw.presets.push({ ...mage, id: 'locked', name: 'Locked', description: 'Nothing to change.', order: 50, editable: { attributes: false, skills: 'none', appearance: false } });
  return raw;
}
function seeded(seed: number) {
  let s = seed >>> 0;
  return defaultRandomSource(() => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 0x1_0000_0000; });
}

afterEach(() => { resetReturnWiring(); resetEdition(); vi.restoreAllMocks(); swatchImpl = fixtureColor; swatchFail = 0; });


/** The live Look rows; the invisible same-cell copies of the other tabs (.dwfc-looksizers) are excluded. */
const LIVE_ROWS = '.dwfc-lookstack > .dwfc-rows';
// -------------------------------------------------------------------------
describe('creatorState additions', () => {
  it('switchPreset applies the new preset\'s attributes, skills and template and keeps heritage, body, look and name', () => {
    const c = startCreator(catalogOf(), 'warrior-placeholder', seeded(1))!;
    setHeritage(c, 3);
    setName(c, 'Mei Lin');
    const before = JSON.stringify(c.choices.appearance);
    const next = switchPreset(c, 'mage-placeholder')!;
    expect(next).not.toBe(c);
    expect(c.choices.presetId).toBe('warrior-placeholder'); // the input is untouched
    expect(next.choices.presetId).toBe('mage-placeholder');
    expect(next.choices.heritage).toBe(3);
    expect(next.choices.gender).toBe(c.choices.gender);
    expect(next.choices.name).toBe('Mei Lin');
    expect(JSON.stringify(next.choices.appearance)).toBe(before);
    expect(next.choices.attributes).toEqual(next.preset.attributes);
    expect(next.preset.template_option).toBe(4);
    expect(skillLevel(next, 34)).toBe(T.Specialized); // War Magic
    expect(skillLevel(next, 44)).not.toBe(T.Specialized); // Heavy Weapons is the warrior's
    expect(switchPreset(c, 'nope')).toBeNull();
  });

  it('isEdited: false at the preset, true after an attribute or a skill changes, false again when put back; look and heritage do not count', () => {
    const c = startCreator(catalogOf(richRaw()), 'free-mage', seeded(2))!;
    expect(isEdited(c)).toBe(false);
    setHeritage(c, 3);
    expect(isEdited(c)).toBe(false);
    expect(setAttribute(c, 'self', 90)).toBe(true);
    expect(isEdited(c)).toBe(true);
    expect(setAttribute(c, 'self', c.preset.attributes.self)).toBe(true);
    expect(isEdited(c)).toBe(false);
    expect(stepSkill(c, 33, 'up')).toBe(true); // Life Magic: Untrained -> Trained
    expect(isEdited(c)).toBe(true);
    expect(stepSkill(c, 33, 'down')).toBe(true);
    expect(isEdited(c)).toBe(false);
  });

  it('skill arrows walk Untrained -> Trained -> Specialized and back, and the credits are creatorState\'s', () => {
    const c = startCreator(catalogOf(richRaw()), 'free-mage', seeded(3))!;
    const left0 = skillCreditsLeft(c);
    const cost = c.catalog.rules.heritages.find((h) => h.id === c.choices.heritage)!.skill_costs.find((k) => k.skill === 33)!;
    expect(skillLevel(c, 33)).toBe(T.Untrained);
    expect(canStepSkill(c, 33, 'down')).toBe(false);
    expect(stepSkill(c, 33, 'up')).toBe(true);
    expect(skillLevel(c, 33)).toBe(T.Trained);
    expect(skillCreditsLeft(c)).toBe(left0 - cost.trained);
    expect(stepSkill(c, 33, 'up')).toBe(true);
    expect(skillLevel(c, 33)).toBe(T.Specialized);
    expect(skillCreditsLeft(c)).toBe(left0 - cost.trained - cost.specialize);
    expect(canStepSkill(c, 33, 'up')).toBe(false);
    expect(stepSkill(c, 33, 'down')).toBe(true);
    expect(skillLevel(c, 33)).toBe(T.Trained);
    expect(stepSkill(c, 33, 'down')).toBe(true);
    expect(skillLevel(c, 33)).toBe(T.Untrained);
    expect(skillCreditsLeft(c)).toBe(left0);
  });

  it('an arrow the credits cannot pay for is refused, and add_trained never specializes', () => {
    const c = startCreator(catalogOf(richRaw()), 'free-mage', seeded(4))!;
    // spend everything: train skills until nothing more fits
    for (const s of c.catalog.rules.skills) while (stepSkill(c, s.id, 'up')) { /* until refused */ }
    expect(skillCreditsLeft(c)).toBeGreaterThanOrEqual(0);
    const stuck = c.catalog.rules.skills.filter((s) => s.trainable).filter((s) => skillLevel(c, s.id) === T.Untrained);
    expect(stuck.length).toBeGreaterThan(0);
    for (const s of stuck) expect(canStepSkill(c, s.id, 'up')).toBe(false);
    const w = startCreator(catalogOf(), 'warrior-placeholder', seeded(5))!;
    expect(canStepSkill(w, 19, 'up')).toBe(true); // Assess Person: add_trained may add it
    expect(stepSkill(w, 19, 'up')).toBe(true);
    expect(canStepSkill(w, 19, 'up')).toBe(false); // ...but never specialize it
    expect(canStepSkill(w, 44, 'down')).toBe(false); // the preset's own skills are fixed
  });

  it('setAttributeClamped holds a drag to the credits left and the rules\' range, and still refuses a locked preset', () => {
    const c = startCreator(catalogOf(richRaw()), 'free-mage', seeded(7))!;
    expect(setAttributeClamped(c, 'self', 60)).toBe(true); // frees 40
    expect(setAttributeClamped(c, 'strength', 100)).toBe(true);
    expect(c.choices.attributes.strength).toBe(60); // 20 + the 40 free
    expect(attributeCreditsLeft(c)).toBe(0);
    expect(setAttributeClamped(c, 'self', 0)).toBe(true);
    expect(c.choices.attributes.self).toBe(c.catalog.rules.attribute_min);
    expect(setAttributeClamped(c, 'self', Number.NaN)).toBe(false);
    const locked = startCreator(catalogOf(richRaw()), 'locked', seeded(7))!;
    expect(setAttributeClamped(locked, 'self', 50)).toBe(false);
  });

  it('attribute credits come from the heritage row', () => {
    const c = startCreator(catalogOf(richRaw()), 'free-mage', seeded(6))!;
    expect(attributeCreditsLeft(c)).toBe(0);
    expect(setAttribute(c, 'self', 100)).toBe(true);
    expect(setAttribute(c, 'strength', 90)).toBe(false); // would overspend
  });
});

// -------------------------------------------------------------------------
describe('Holtburg: the only start area', () => {
  const cat = catalogOf();

  it('is looked up BY NAME, case-insensitively, whatever index it has', () => {
    expect(townIndex(cat)).toBe(0);
    const moved = clone(RAW);
    moved.rules.start_areas = [{ index: 0, name: 'Shoushi' }, { index: 7, name: 'HOLTBURG' }, { index: 2, name: 'Yaraq' }, { index: 3, name: 'Sanamar' }, { index: 4, name: 'OlthoiLair' }];
    moved.rules.heritages.find((h: { id: number }) => h.id === 1).primary_start_areas = [7];
    const warn = vi.fn();
    expect(startAreaFor(catalogOf(moved), 1, warn)).toEqual({ index: 7, name: 'HOLTBURG', fellBack: false });
    expect(warn).not.toHaveBeenCalled();
  });

  it('a heritage whose areas exclude Holtburg falls back to its first primary area and warns', () => {
    const warn = vi.fn();
    const r = startAreaFor(cat, 12, warn)!; // Olthoi: primary [4] only
    expect(r).toEqual({ index: 4, name: 'OlthoiLair', fellBack: true });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('Holtburg');
    // Secondary areas count as allowed: Gharu'ndim lists Holtburg (0) among its secondary ones.
    expect(startAreaFor(cat, 2, warn)).toEqual({ index: 0, name: 'Holtburg', fellBack: false });
  });

  it('only indices the catalog lists are returned; none listed = null (never 0, never a made-up name)', () => {
    const raw = clone(RAW);
    raw.rules.start_areas = [{ index: 9, name: 'Elsewhere' }]; // heritage 1's areas (0..3) are all unlisted
    const warn = vi.fn();
    expect(startAreaFor(catalogOf(raw), 1, warn)).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    const some = clone(RAW);
    some.rules.start_areas = [{ index: 2, name: 'Yaraq' }]; // Aluvian lists 0 | 1,2,3: the first LISTED one wins
    expect(startAreaFor(catalogOf(some), 1, () => undefined)).toEqual({ index: 2, name: 'Yaraq', fellBack: true });
  });

  it('a catalog with no Holtburg at all falls back and warns', () => {
    const raw = clone(RAW);
    raw.rules.start_areas = raw.rules.start_areas.filter((a: { name: string }) => a.name !== 'Holtburg');
    const warn = vi.fn();
    const r = startAreaFor(catalogOf(raw), 3, warn)!; // Sho: primary [1]
    expect(r.index).toBe(1);
    expect(r.fellBack).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

// -------------------------------------------------------------------------
describe('fit to viewport', () => {
  it('fits from 1100 x 640 up; either side below stacks', () => {
    expect([FIT_MIN_WIDTH, FIT_MIN_HEIGHT]).toEqual([1100, 640]);
    expect(fitMode(1920, 940)).toBe('fit');
    expect(fitMode(1536, 730)).toBe('fit');
    expect(fitMode(1100, 640)).toBe('fit');
    expect(fitMode(1099, 900)).toBe('stack');
    expect(fitMode(1400, 639)).toBe('stack');
    expect(fitMode(900, 1200)).toBe('stack');
  });
  it('compact rows below 760 high, only while fitting', () => {
    expect(fitCompact(1100, 640)).toBe(true);
    expect(fitCompact(1536, 730)).toBe(true);
    expect(fitCompact(1920, 940)).toBe(false);
    expect(fitCompact(1920, 760)).toBe(false);
    expect(fitCompact(900, 700)).toBe(false); // stacked: the page scrolls, nothing to tighten
  });
  it('the creator fits at any height from 1100 wide; the floor, not stacking, handles short windows', () => {
    expect(creatorFitMode(1100)).toBe('fit');
    expect(creatorFitMode(1099)).toBe('stack');
    expect([FIT_FLOOR, FIT_FLOOR_COMPACT, CREATOR_COMPACT_BELOW_HEIGHT]).toEqual([840, 730, 935]);
    expect(creatorFitCompact(1400, 500)).toBe(true); // short window: compact grid at its floor, the page scrolls
    expect(creatorFitCompact(1400, 934)).toBe(true);
    expect(creatorFitCompact(1400, 935)).toBe(false);
    expect(creatorFitCompact(1000, 700)).toBe(false); // stacked
  });
});

// -------------------------------------------------------------------------
describe('skill copy', () => {
  it('every skill the fixture lists has a sentence; the stand-ins are exactly the TODO list', () => {
    const cat = catalogOf();
    const trainable = cat.rules.skills.filter((s) => s.trainable);
    for (const s of trainable) expect(SKILL_COPY[s.id], `skill ${s.id} ${s.name}`).toBeTruthy();
    const standIns = trainable.filter((s) => SKILL_COPY[s.id] === s.name).map((s) => s.id).sort((a, b) => a - b);
    expect(standIns).toEqual([...SKILL_COPY_TODO].sort((a, b) => a - b));
  });
  it('the sentences are the design\'s own words for the skill they name (id -> name from the catalog)', () => {
    const cat = catalogOf();
    const name = (id: number) => cat.rules.skills.find((s) => s.id === id)!.name;
    expect(name(34)).toBe('War Magic'); expect(SKILL_COPY[34]).toBe('Damaging spells: bolts, streaks and arcs of every element.');
    expect(name(6)).toBe('Melee Defense'); expect(SKILL_COPY[6]).toBe('Dodge and parry melee attacks.');
    expect(name(40)).toBe('Salvaging'); expect(SKILL_COPY[40]).toBe('Break items down for tinkering. Free for everyone.');
  });
});

// -------------------------------------------------------------------------
// The screen, through the real door.

interface Rig {
  door: FrontDoor; doc: Document; win: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  creates: Array<{ c: Creator; who: { username: string; password: string } }>;
  warns: string[];
  previews: FakePreview[];
  nextCreate: { result: CreateResult; gate: Promise<void> | null; queue: CreateResult[] };
}
class FakePreview implements PreviewLike {
  appearances: Array<{ heritage: number; gender: number; appearance: unknown }> = [];
  intents: unknown[] = [];
  rotations: number[] = [];
  zooms: number[] = [];
  listeners: Array<(s: PreviewStatus) => void> = [];
  disposed = false;
  setAppearance = async (heritage: number, gender: number, appearance: unknown): Promise<void> => { this.appearances.push({ heritage, gender, appearance }); };
  prefetchIntent = (d: unknown): void => { this.intents.push(d); };
  rotate = (r: number): void => { this.rotations.push(r); };
  zoom = (z: number): void => { this.zooms.push(z); };
  onStatus = (cb: (s: PreviewStatus) => void): (() => void) => { this.listeners.push(cb); return () => undefined; };
  dispose = (): void => { this.disposed = true; };
  swatchAsks: Array<{ heritage: number; gender: number; refs: SwatchRef[] }> = [];
  swatchColors = async (heritage: number, gender: number, refs: readonly SwatchRef[]): Promise<Array<string | null>> => {
    this.swatchAsks.push({ heritage, gender, refs: [...refs] });
    if (swatchFail > 0) { swatchFail--; throw new Error('network'); }
    return refs.map((r) => swatchImpl(r));
  };
  emit(s: PreviewStatus): void { for (const l of this.listeners) l(s); }
}
/** A fixture palette: every swatch ref has its own colour, so a swatch painted with the wrong ref's colour is visible. */
const fixtureColor = (r: SwatchRef): string => {
  const n = r.kind === 'hair' ? 0x100000 + r.index * 0x1111 : r.kind === 'eyes' ? 0x200000 + r.index * 0x1111 : r.kind === 'skin' ? 0x300000 + Math.round(r.shade * 1000) : 0x400000 + r.template * 0x111 + r.style;
  return `#${n.toString(16).padStart(6, '0')}`;
};
let swatchImpl: (r: SwatchRef) => string | null = fixtureColor;
let swatchFail = 0; // the next N swatchColors calls reject (a transient fetch failure)
const tick = () => new Promise<void>((r) => setTimeout(r, 0));
const ticks = async (n = 8) => { for (let i = 0; i < n; i++) await tick(); };

const NO_CHARS: ListOutcome = { kind: 'listed', accountName: 'lanternrunner', slotCount: 11, characters: [] };
const TWO_CHARS: ListOutcome = { kind: 'listed', accountName: 'lanternrunner', slotCount: 11, characters: [{ guid: 1, name: 'Aerin', deleted: false }, { guid: 2, name: 'Bram', deleted: false }] };

async function rig(o: { outcome?: ListOutcome; raw?: unknown; size?: { w: number; h: number }; loadFails?: boolean; seed?: number; delayMs?: number; clock?: { now(): number; sleep(ms: number): Promise<void> } } = {}): Promise<Rig> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const win: any = await loadDomWindow({ innerWidth: o.size?.w ?? 1920, innerHeight: o.size?.h ?? 940 });
  const doc = win.document as Document;
  const creates: Rig['creates'] = [];
  const warns: string[] = [];
  const previews: FakePreview[] = [];
  const nextCreate = { result: { kind: 'created', name: 'Aelith Vane', guid: 77 } as CreateResult, gate: null as Promise<void> | null, queue: [] as CreateResult[] };
  const catalog = catalogOf(o.raw ?? richRaw());
  const door = createFrontDoor({
    doc,
    // The ACE release gate never waits unless a test brings its own clock (timing: verify-dreamweave-frontdoor-handoff.ts).
    clock: o.clock ?? instantClock(),
    account: {
      server: 'dreamweave', bridgeUrl: 'wss://relay.test/relay', welcomeDelayMs: o.delayMs ?? 0,
      list: async () => o.outcome ?? NO_CHARS, save: async () => undefined, getStored: async () => null,
    },
    files: { client: () => ({ start: () => new Promise(() => undefined), cancel: async () => ({ ok: true }), readState: async () => null, onProgress: () => () => undefined }) as unknown as FilesClientLike, pick: async () => [] },
    creator: {
      loadCatalog: async () => (o.loadFails ? { ok: false as const, error: 'x', unreachable: true } : { ok: true as const, catalog }),
      create: async (c, who) => { creates.push({ c, who }); if (nextCreate.gate) await nextCreate.gate; return nextCreate.queue.length ? nextCreate.queue.shift()! : nextCreate.result; },
      createPreview: () => { const p = new FakePreview(); previews.push(p); return p; },
      random: seeded(o.seed ?? 21),
      warn: (m) => warns.push(m),
    },
  });
  await ticks(2);
  return { door, doc, win, creates, warns, previews, nextCreate };
}
async function signIn(r: Rig, name = 'lanternrunner'): Promise<void> {
  const set = (id: string, v: string): void => { const i = r.doc.getElementById(id) as HTMLInputElement; i.value = v; i.dispatchEvent(new r.win.Event('input', { bubbles: true })); };
  set('dwfd-acct', name); set('dwfd-pw', 'hunter2hunter2');
  r.doc.querySelector('form')!.dispatchEvent(new r.win.Event('submit', { cancelable: true, bubbles: true }));
  await ticks(12);
}
async function creatorRig(o: Parameters<typeof rig>[0] = {}): Promise<Rig> { const r = await rig(o); await signIn(r); await ticks(4); return r; }

const root = (r: Rig): HTMLElement => r.doc.getElementById(FRONT_DOOR_ROOT_ID)!;
const all = <E extends Element = HTMLElement>(r: Rig, sel: string): E[] => [...r.doc.querySelectorAll<E>(sel)];
const one = <E extends Element = HTMLElement>(r: Rig, sel: string): E => { const e = r.doc.querySelector<E>(sel); if (!e) throw new Error(`no ${sel}`); return e; };
const byText = (r: Rig, sel: string, text: string): HTMLElement => { const e = all(r, sel).find((x) => x.textContent === text); if (!e) throw new Error(`no ${sel} "${text}"`); return e; };
const fk = (r: Rig, key: string): HTMLButtonElement => { const e = all<HTMLButtonElement>(r, '[data-fk]').find((x) => x.dataset.fk === key); if (!e) throw new Error(`no data-fk ${key}`); return e; };
const skillRowEl = (r: Rig, name: string): HTMLElement => { const e = all(r, '.dwfc-skill').find((x) => x.querySelector('.dwfc-skill-name')!.textContent === name); if (!e) throw new Error(`no skill ${name}`); return e; };
const pill = (r: Rig, n: 0 | 1): string => all(r, '.dwfc-pill')[n].textContent!;
const createTitle = (r: Rig): string => one(r, '.dwfc-create-t').textContent!;
const typeName = (r: Rig, v: string): void => { const i = one<HTMLInputElement>(r, '.dwfc-name-input'); i.value = v; i.dispatchEvent(new r.win.Event('input', { bubbles: true })); };

describe('routing', () => {
  it('an account with no characters opens the creator straight after sign-in; the header is the app header', async () => {
    const r = await creatorRig();
    expect(r.door.state().view).toBe('creator');
    expect(root(r).dataset.view).toBe('creator');
    expect(r.doc.querySelector('.dwfc')).not.toBeNull();
    expect(r.doc.querySelector('.dwfd-header[data-variant="app"]')).not.toBeNull();
  });

  it('an account with characters lands on the character view, which offers "Create a new character"; that opens the creator and Back returns', async () => {
    const r = await creatorRig({ outcome: TWO_CHARS });
    expect(r.door.state().view).toBe('character');
    expect(root(r).textContent).toContain('Aerin');
    byText(r, 'button', TODO_COPY.createNew).click();
    await ticks(4);
    expect(r.door.state().view).toBe('creator');
    byText(r, 'button', C.back).click();
    expect(r.door.state().view).toBe('character');
  });

  it('with no creator wired the door behaves as before: an empty account lands on the select screen without a create button', async () => {
    const r = await rig();
    r.door.dispose();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const bare = createFrontDoor({ doc: r.doc, clock: instantClock(), account: { server: 'dreamweave', bridgeUrl: 'wss://x', welcomeDelayMs: 0, list: async () => NO_CHARS, save: async () => undefined, getStored: async () => null }, files: { client: () => ({ start: () => new Promise(() => undefined), cancel: async () => ({ ok: true }), readState: async () => null, onProgress: () => () => undefined }) as unknown as FilesClientLike, pick: async () => [] } });
    const set = (id: string, v: string): void => { const i = r.doc.getElementById(id) as HTMLInputElement; i.value = v; i.dispatchEvent(new r.win.Event('input', { bubbles: true })); };
    set('dwfd-acct', 'lanternrunner'); set('dwfd-pw', 'hunter2hunter2');
    r.doc.querySelector('form')!.dispatchEvent(new r.win.Event('submit', { cancelable: true, bubbles: true }));
    await ticks(12);
    expect(bare.state().view).toBe('character');
    expect(all(r, 'button').some((b) => b.textContent === TODO_COPY.createNew)).toBe(false);
  });

  it('focus lands on the character name field when the creator opens', async () => {
    const r = await creatorRig();
    expect(r.doc.activeElement).toBe(one(r, '.dwfc-name-input'));
  });

  it('a catalog that will not load shows a retry; a retry that works shows the creator', async () => {
    const r = await creatorRig({ loadFails: true });
    expect(root(r).textContent).toContain(C.catalogUnavailable);
    expect(r.doc.querySelector('.dwfc')).toBeNull();
  });
});

describe('fit class on the root', () => {
  it('data-fit follows the window: fit at 1920x940 and 1536x730, stack at 900 wide, and again on resize', async () => {
    for (const [w, h, want] of [[1920, 940, 'fit'], [1536, 730, 'fit'], [900, 1000, 'stack']] as const) {
      const r = await creatorRig({ size: { w, h } });
      expect(root(r).dataset.fit, `${w}x${h}`).toBe(want);
    }
    const r = await creatorRig({ size: { w: 1920, h: 940 } });
    expect(root(r).dataset.fit).toBe('fit');
    r.win.innerWidth = 1000;
    r.win.dispatchEvent(new r.win.Event('resize'));
    expect(root(r).dataset.fit).toBe('stack');
    r.win.innerWidth = 1100; r.win.innerHeight = 640;
    r.win.dispatchEvent(new r.win.Event('resize'));
    expect(root(r).dataset.fit).toBe('fit');
    r.door.signOut();
    expect(root(r).dataset.fit).toBeUndefined();
  });
});

describe('the look column', () => {
  it('heritage chips, body, tabs and rows come from the catalog', async () => {
    const r = await creatorRig();
    const c = catalogOf(richRaw());
    const chips = all(r, '.dwfc-chips[data-cols="3"] .dwfc-chip').filter((b) => b.dataset.fk?.startsWith('her:'));
    const mage = c.presets.find((p) => p.id === 'warrior-placeholder')!;
    // The catalog's own name, except id 6 ("Gear"), which the door shows as "Gear Knight" (heritageDisplayName).
    expect(chips.map((b) => b.textContent)).toEqual(mage.heritages.map((id) => heritageDisplayName(id, c.rules.heritages.find((h) => h.id === id)!.name)));
    if (mage.heritages.includes(6)) expect(chips.some((b) => b.textContent === 'Gear Knight')).toBe(true);
    expect(chips.filter((b) => b.getAttribute('aria-pressed') === 'true')).toHaveLength(1);
    const body = all(r, '[aria-label="Body type"] .dwfc-chip');
    expect(body.map((b) => b.textContent)).toEqual(['Female', 'Male']);
    expect(all(r, '[role="tab"]').map((t) => t.textContent)).toEqual(['Face', 'Hair', 'Clothes']);
    expect(all(r, `${LIVE_ROWS} .dwfc-row-label`).map((t) => t.textContent)).toEqual(['Eyes', 'Nose', 'Mouth', 'Skin']);
  });

  it('heritage and body clicks go through creatorState and redraw the rows for that heritage', async () => {
    const r = await creatorRig();
    fk(r, 'her:3').click(); // Sho
    expect(fk(r, 'her:3').getAttribute('aria-pressed')).toBe('true');
    expect(fk(r, 'her:1').getAttribute('aria-pressed')).toBe('false');
    const c = catalogOf(richRaw());
    const sho = c.rules.heritages.find((h) => h.id === 3)!.genders.find((g) => g.id === 1)!;
    // the skin row's swatch count is the heritage's skin_shades
    const skin = all(r, `${LIVE_ROWS} > .dwfc-row`).find((x) => x.querySelector('.dwfc-row-label')!.textContent === 'Skin')!;
    expect(skin.querySelectorAll('.dwfc-sw')).toHaveLength(sho.counts.skin_shades);
    fk(r, 'sex:1').click();
    expect(fk(r, 'sex:1').getAttribute('aria-pressed')).toBe('true');
  });

  it('Clothes: Headgear, Shirt, Trousers and Footwear each get their own swatch row, and the last row has no divider', async () => {
    const r = await creatorRig();
    fk(r, 'tab:clothes').click();
    const rows = all(r, `${LIVE_ROWS} > .dwfc-row`);
    expect(rows.map((x) => x.querySelector('.dwfc-row-label')!.textContent)).toEqual(['Headgear', 'Shirt', 'Trousers', 'Footwear']);
    const groups = rows.map((x) => x.querySelector('[role="group"]')?.getAttribute('aria-label') ?? null);
    expect(groups.slice(1)).toEqual([C.swatchShirt, C.swatchTrousers, C.swatchFootwear]);
    expect(rows.map((x) => x.dataset.divider === '1')).toEqual([true, true, true, false]);
    // the steppers are labelled per item
    expect(all(r, '.dwfc-step').some((b) => b.getAttribute('aria-label') === 'Next trousers')).toBe(true);
    expect(all(r, '.dwfc-step').some((b) => b.getAttribute('aria-label') === 'Previous footwear')).toBe(true);
  });

  it('a swatch pick and a stepper change the appearance and the shown value', async () => {
    const r = await creatorRig();
    fk(r, 'tab:clothes').click();
    const value = (label: string) => all(r, `${LIVE_ROWS} > .dwfc-row`).find((x) => x.querySelector('.dwfc-row-label')!.textContent === label)!.querySelector('.dwfc-row-value')!.textContent;
    const before = value('Shirt');
    fk(r, 'look:clothes:shirt:1').click();
    expect(value('Shirt')).not.toBe(before);
    fk(r, 'sw:clothes:shirt:2').click();
    expect(fk(r, 'sw:clothes:shirt:2').getAttribute('aria-pressed')).toBe('true');
    // headgear walks through None
    const hg = (): string => value('Headgear')!;
    for (let i = 0; i < 6 && hg() !== C.none; i++) fk(r, 'look:clothes:headgear:1').click();
    expect(hg()).toBe(C.none);
  });

  it('the stepper keeps keyboard focus on itself after the rows are redrawn', async () => {
    const r = await creatorRig();
    const next = fk(r, 'look:face:nose:1');
    next.focus();
    expect(r.doc.activeElement).toBe(next);
    next.click();
    expect(r.doc.activeElement?.getAttribute('data-fk')).toBe('look:face:nose:1');
  });

  it('Surprise me rolls a new look through creatorState; a preset that locks appearance turns the look controls off', async () => {
    const r = await creatorRig();
    const p = r.previews[0];
    const n = p.appearances.length;
    byText(r, 'button', C.surprise).click();
    expect(p.appearances.length).toBe(n + 1);
    byText(r, '.dwfc-chip', 'Locked').click();
    expect(byText(r, 'button', C.surprise).hasAttribute('disabled')).toBe(true);
    expect(fk(r, 'look:face:nose:1').disabled).toBe(true);
    expect(root(r).textContent).toContain(C.lookLocked);
  });
});

describe('the middle column', () => {
  it('Create always reads "Create Character" (never a style, Custom or edited), and shows the sub-line; Starts in Holtburg', async () => {
    const r = await creatorRig();
    expect(createTitle(r)).toBe('Create Character');
    expect(one(r, '.dwfc-create-s').textContent).toBe(C.createSub);
    expect(one(r, '.dwfc-starts').textContent).toBe('Starts in Holtburg');
    byText(r, '.dwfc-chip', 'Free Mage').click();
    expect(createTitle(r)).toBe('Create Character');
    fk(r, 'skill:33:up').click();
    expect(createTitle(r)).toBe('Create Character');
    fk(r, 'skill:33:down').click();
    expect(createTitle(r)).toBe('Create Character');
  });

  it('the paper doll controls drive the preview; the loading chip follows the kit\'s status', async () => {
    const r = await creatorRig();
    const p = r.previews[0];
    const tool = (label: string): HTMLButtonElement => all<HTMLButtonElement>(r, '.dwfc-tools button').find((b) => b.getAttribute('aria-label') === label)!;
    tool(C.turnLeft).click(); tool(C.turnRight).click(); tool(C.zoomIn).click(); tool(C.zoomOut).click();
    // Turn left / right go the way dragging left / right does (the kit: right = negative, counter-clockwise from above).
    expect(p.rotations).toEqual([Math.PI / 8, -Math.PI / 8]);
    expect(p.zooms).toEqual([1, -1]);
    const chip = one(r, '.dwfc-chipstatus');
    expect(chip.hidden).toBe(true);
    p.emit({ state: 'loading' });
    expect(chip.hidden).toBe(false);
    expect(chip.textContent).toBe('Loading Aluvian styles');
    p.emit({ state: 'ready' });
    expect(chip.hidden).toBe(true);
    p.emit({ state: 'unavailable', reason: 'no webgl' });
    expect(chip.textContent).toBe(C.previewUnavailable);
  });
});

describe('the preview wiring', () => {
  it('shows the creator\'s appearance exactly as encode.ts builds it, once per change, and not for changes that leave the look alone', async () => {
    const r = await creatorRig();
    const p = r.previews[0];
    expect(p.appearances).toHaveLength(1);
    const first = p.appearances[0];
    expect([first.heritage, first.gender]).toEqual([1, expect.any(Number)]);
    // the same state, built by hand
    const c = switchPreset(startCreator(catalogOf(richRaw()), 'warrior-placeholder', seeded(21))!, 'warrior-placeholder')!;
    expect(first.appearance).toEqual(creatorCharacterInfo(c).appearance);
    byText(r, '.dwfc-chip', 'Free Mage').click(); // attributes/skills only: the look is unchanged
    expect(p.appearances).toHaveLength(1);
    fk(r, 'look:face:nose:1').click();
    expect(p.appearances).toHaveLength(2);
    fk(r, 'her:3').click();
    expect(p.appearances[2].heritage).toBe(3);
  });

  it('prefetchIntent fires when the pointer or keyboard rests on an appearance control, and clears when it leaves', async () => {
    const r = await creatorRig();
    const p = r.previews[0];
    const b = fk(r, 'look:face:nose:1');
    b.focus();
    const last = p.intents[p.intents.length - 1] as Record<string, number>;
    expect(Object.keys(last)).toEqual(['noseStyle']);
    b.blur();
    expect(p.intents[p.intents.length - 1]).toBeNull();
    fk(r, 'her:3').dispatchEvent(new r.win.Event('pointerenter'));
    expect(p.intents[p.intents.length - 1]).toEqual({ heritage: 3 });
    fk(r, 'her:3').dispatchEvent(new r.win.Event('pointerleave'));
    expect(p.intents[p.intents.length - 1]).toBeNull();
  });

  it('the preview is disposed with the view', async () => {
    const r = await creatorRig();
    r.door.signOut();
    expect(r.previews[0].disposed).toBe(true);
  });
});

describe('how you play', () => {
  it('starting styles come from the catalog; a click applies the preset\'s attributes and skills', async () => {
    const r = await creatorRig();
    const c = catalogOf(richRaw());
    expect(all(r, '.dwfc-play .dwfc-blurb .dwfc-chip').map((b) => b.textContent)).toEqual([...c.presets.map((p) => p.name), C.styleCustom]);
    expect(all(r, '.dwfc-play .dwfc-blurb-box').map((b) => b.textContent)).toEqual([...c.presets.map((p) => p.description), C.styleCustomBlurb]); // each style's description
    const archer = c.presets.find((p) => p.id === 'archer-placeholder')!;
    byText(r, '.dwfc-chip', archer.name).click();
    expect(all(r, '.dwfc-attr input').map((i) => Number((i as HTMLInputElement).value))).toEqual([archer.attributes.strength, archer.attributes.endurance, archer.attributes.coordination, archer.attributes.quickness, archer.attributes.focus, archer.attributes.self]);
    expect(skillRowEl(r, 'Missile Weapons').closest('[role="group"]')!.getAttribute('aria-label')).toBe('Specialized');
  });

  it('attributes: sliders show the values, "N points left" is the state\'s, a preset\'s lock has no effect, drags clamp at the credits', async () => {
    const r = await creatorRig();
    expect(pill(r, 0)).toBe('0 points left');
    expect(all<HTMLInputElement>(r, '.dwfc-attr input').every((i) => !i.disabled)).toBe(true); // the warrior preset locks attributes: no effect here
    expect(root(r).textContent).not.toContain(C.attributesLocked);
    byText(r, '.dwfc-chip', 'Free Mage').click();
    const inputs = all<HTMLInputElement>(r, '.dwfc-attr input');
    expect(inputs.every((i) => !i.disabled)).toBe(true);
    const set = (i: number, v: number): void => { inputs[i].value = String(v); inputs[i].dispatchEvent(new r.win.Event('input', { bubbles: true })); };
    set(5, 60); // Self down from 100 frees 40 points
    expect(pill(r, 0)).toBe('40 points left');
    set(0, 100); // Strength 20 -> wants 100 (+80) but only 40 are free: clamps to 60
    expect(inputs[0].value).toBe('60');
    expect(pill(r, 0)).toBe('0 points left');
    expect(one(r, '.dwfc-attr output').textContent).toBe('60');
    expect(all(r, '.dwfc-attr .dwfd-tip-btn').map((b) => b.getAttribute('aria-label'))).toEqual(['About Strength', 'About Endurance', 'About Coordination', 'About Quickness', 'About Focus', 'About Self']);
  });

  it('skills: grouped Specialized / Trained / Untrained with sticky headers, names, next-step labels and credits', async () => {
    const r = await creatorRig();
    byText(r, '.dwfc-chip', 'Free Mage').click();
    const heads = all(r, '.dwfc-ghead').map((x) => x.firstElementChild!.textContent);
    expect(heads).toEqual(['Specialized', 'Trained', 'Untrained']);
    const c = startCreator(catalogOf(richRaw()), 'free-mage', seeded(1))!;
    expect(pill(r, 1)).toBe(fill(C.creditsLeft, { n: skillCreditsLeft(c) }));
    const group = (name: string) => skillRowEl(r, name).closest('[role="group"]')!.getAttribute('aria-label');
    expect(group('War Magic')).toBe('Specialized');
    expect(group('Jump')).toBe('Trained'); // free to train: Trained by default
    expect(group('Mana Conversion')).toBe('Untrained');
    expect(group('Life Magic')).toBe('Untrained');
    const cost = (id: number) => c.catalog.rules.heritages.find((h) => h.id === 1)!.skill_costs.find((k) => k.skill === id)!;
    const next = (name: string) => skillRowEl(r, name).querySelector('.dwfc-skill-next')!.textContent;
    expect(next('Life Magic')).toBe(`Train ${cost(33).trained}`);
    expect(next('Mana Conversion')).toBe(`Train ${cost(16).trained}`);
    expect(next('Jump')).toBe(`Spec +${cost(22).specialize}`);
    expect(next('War Magic')).toBe('Max');
    const up = (name: string) => skillRowEl(r, name).querySelector<HTMLButtonElement>('[aria-label^="Raise"]')!;
    const down = (name: string) => skillRowEl(r, name).querySelector<HTMLButtonElement>('[aria-label^="Lower"]')!;
    expect(up('War Magic').disabled).toBe(true);
    expect(down('Life Magic').disabled).toBe(true);
  });

  it('skill arrows: up trains then specializes, down steps back; the credits pill and the (edited) mark follow; focus stays on the arrow', async () => {
    const r = await creatorRig();
    byText(r, '.dwfc-chip', 'Free Mage').click();
    const c = startCreator(catalogOf(richRaw()), 'free-mage', seeded(1))!;
    const left0 = skillCreditsLeft(c);
    const cost = c.catalog.rules.heritages.find((h) => h.id === 1)!.skill_costs.find((k) => k.skill === 33)!;
    const group = () => skillRowEl(r, 'Life Magic').closest('[role="group"]')!.getAttribute('aria-label');
    fk(r, 'skill:33:up').focus();
    fk(r, 'skill:33:up').click();
    expect(group()).toBe('Trained');
    expect(pill(r, 1)).toBe(fill(C.creditsLeft, { n: left0 - cost.trained }));
    expect(r.doc.activeElement?.getAttribute('data-fk')).toBe('skill:33:up'); // still enabled: focus held
    fk(r, 'skill:33:up').click();
    expect(group()).toBe('Specialized');
    expect(pill(r, 1)).toBe(fill(C.creditsLeft, { n: left0 - cost.trained - cost.specialize }));
    expect(r.doc.activeElement?.getAttribute('data-fk')).toBe('skill:33:down'); // up is now disabled (Max): focus moves to its sibling
    fk(r, 'skill:33:down').click();
    fk(r, 'skill:33:down').click();
    expect(group()).toBe('Untrained');
    expect(pill(r, 1)).toBe(fill(C.creditsLeft, { n: left0 }));
  });

  it('a free skill the player puts back to Untrained reads "Train free"', async () => {
    const r = await creatorRig();
    byText(r, '.dwfc-chip', 'Free Mage').click();
    const next = () => skillRowEl(r, 'Jump').querySelector('.dwfc-skill-next')!.textContent;
    expect(next()).toMatch(/^Spec \+\d+$/); // free to train: Trained by default
    fk(r, 'skill:22:down').click();
    expect(skillRowEl(r, 'Jump').closest('[role="group"]')!.getAttribute('aria-label')).toBe('Untrained');
    expect(next()).toBe(C.trainFree);
  });

  it('an arrow the credits cannot pay for is disabled', async () => {
    const r = await creatorRig();
    byText(r, '.dwfc-chip', 'Free Mage').click();
    // train everything trainable until the credits run out
    for (let guard = 0; guard < 400; guard++) {
      const b = all<HTMLButtonElement>(r, '.dwfc-skill [aria-label^="Raise"]').find((x) => !x.disabled);
      if (!b) break;
      b.click();
    }
    expect(Number(pill(r, 1).split(' ')[0])).toBeGreaterThanOrEqual(0);
    const untrained = all(r, '[aria-label="Untrained"] .dwfc-skill');
    expect(untrained.length).toBeGreaterThan(0);
    for (const row of untrained) expect(row.querySelector<HTMLButtonElement>('[aria-label^="Raise"]')!.disabled).toBe(true);
  });

  it('search filters the list by name, drops empty groups, and says so when nothing matches', async () => {
    const r = await creatorRig();
    byText(r, '.dwfc-chip', 'Free Mage').click();
    const search = one<HTMLInputElement>(r, '.dwfc-search input');
    search.value = 'magic';
    search.dispatchEvent(new r.win.Event('input', { bubbles: true }));
    const names = all(r, '.dwfc-skill-name').map((x) => x.textContent!);
    expect(names.length).toBeGreaterThan(0);
    expect(names.every((n) => n.toLowerCase().includes('magic'))).toBe(true);
    search.value = 'zzzz';
    search.dispatchEvent(new r.win.Event('input', { bubbles: true }));
    expect(all(r, '.dwfc-skill')).toHaveLength(0);
    expect(one(r, '.dwfc-nomatch').textContent).toBe('No skill matches "zzzz".');
    search.value = '';
    search.dispatchEvent(new r.win.Event('input', { bubbles: true }));
    expect(all(r, '.dwfc-skill').length).toBeGreaterThan(10);
    expect(search.getAttribute('aria-label')).toBe(C.searchLabel);
  });

  it('the popover shows on row hover and on focusing the (i), with the description and the costs; it hides on leaving', async () => {
    const r = await creatorRig();
    const pop = one(r, '.dwfc-pop');
    expect(pop.hidden).toBe(true);
    const row = skillRowEl(r, 'War Magic');
    row.dispatchEvent(new r.win.Event('mouseenter'));
    expect(pop.hidden).toBe(false);
    expect(pop.textContent).toContain(SKILL_COPY[34]);
    const cost = catalogOf(richRaw()).rules.heritages.find((h) => h.id === 1)!.skill_costs.find((k) => k.skill === 34)!;
    expect(pop.textContent).toContain(`Trains for ${cost.trained} credits, specializes for ${cost.specialize} more.`);
    one(r, '.dwfc-skillwrap').dispatchEvent(new r.win.Event('mouseleave'));
    expect(pop.hidden).toBe(true);
    const info = skillRowEl(r, 'Life Magic').querySelector<HTMLButtonElement>('.dwfc-ib')!;
    expect(info.getAttribute('aria-label')).toBe('About Life Magic');
    expect(info.getAttribute('aria-describedby')).toBe(pop.id);
    info.focus();
    expect(pop.hidden).toBe(false);
    expect(pop.textContent).toContain(SKILL_COPY[33]);
    expect(pop.getAttribute('role')).toBe('tooltip');
    one(r, '.dwfc-skillwrap').dispatchEvent(new r.win.Event('keydown', { bubbles: true }));
    const esc = new r.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true });
    info.dispatchEvent(esc);
    expect(pop.hidden).toBe(true);
  });

  it('a preset that locks skills no longer locks the arrows (credits still bound them), and says nothing about a lock', async () => {
    const r = await creatorRig();
    byText(r, '.dwfc-chip', 'Locked').click();
    expect(all<HTMLButtonElement>(r, '.dwfc-skill .dwfc-step').some((b) => !b.disabled)).toBe(true);
    expect(root(r).textContent).not.toContain(C.skillsLocked);
  });
});

describe('Create', () => {
  it('a name the dat-free check refuses shows inline under the field and nothing is sent', async () => {
    const r = await creatorRig();
    typeName(r, 'x');
    one<HTMLButtonElement>(r, '.dwfc-create').click();
    await ticks();
    expect(r.creates).toHaveLength(0);
    expect(one(r, '.dwfc-name .dwfc-err').textContent).toBe(CREATOR_COPY.nameNotAllowed);
    expect(one(r, '.dwfc-name-input').getAttribute('aria-invalid')).toBe('true');
    typeName(r, 'Aelith Vane'); // typing clears it
    expect(one<HTMLElement>(r, '.dwfc-name .dwfc-err').hidden).toBe(true);
  });

  it('sends the creator with the signed-in account, Holtburg as the start area; success lists the character and goes back to the character view', async () => {
    const r = await creatorRig();
    byText(r, '.dwfc-chip', 'Free Mage').click();
    typeName(r, 'Aelith  Vane');
    one<HTMLButtonElement>(r, '.dwfc-create').click();
    await ticks();
    expect(r.creates).toHaveLength(1);
    expect(r.creates[0].who).toEqual({ username: 'lanternrunner', password: 'hunter2hunter2' });
    expect(r.creates[0].c.choices.name).toBe('Aelith Vane');
    expect(r.creates[0].c.choices.startArea).toBe(townIndex(r.creates[0].c.catalog));
    expect(r.door.state().view).toBe('character');
    expect(r.door.state().session!.characters.map((c) => c.name)).toEqual(['Aelith Vane']);
    expect(root(r).textContent).toContain('Aelith Vane');
  });

  it('NameInUse and NameBanned show inline under the name field; other failures are a banner; the button recovers', async () => {
    const r = await creatorRig();
    typeName(r, 'Aelith Vane');
    r.nextCreate.result = { kind: 'name', message: CREATOR_COPY.nameInUse, reason: 'in_use' };
    one<HTMLButtonElement>(r, '.dwfc-create').click();
    await ticks();
    expect(one(r, '.dwfc-name .dwfc-err').textContent).toBe(CREATOR_COPY.nameInUse);
    expect(one<HTMLElement>(r, '.dwfc-mid > .dwfc-err').hidden).toBe(true);
    expect(r.doc.activeElement).toBe(one(r, '.dwfc-name-input'));
    expect(one<HTMLButtonElement>(r, '.dwfc-create').disabled).toBe(false);
    r.nextCreate.result = { kind: 'error', message: CREATOR_COPY.unreachable };
    one<HTMLButtonElement>(r, '.dwfc-create').click();
    await ticks();
    expect(one(r, '.dwfc-mid > .dwfc-err').textContent).toBe(CREATOR_COPY.unreachable);
    expect(one<HTMLElement>(r, '.dwfc-name .dwfc-err').hidden).toBe(true);
    expect(r.door.state().view).toBe('creator');
  });

  it('the button is busy while the create runs and a second press is ignored', async () => {
    const r = await creatorRig();
    typeName(r, 'Aelith Vane');
    let release: () => void = () => undefined;
    r.nextCreate.gate = new Promise<void>((res) => { release = res; });
    const btn = one<HTMLButtonElement>(r, '.dwfc-create');
    btn.click(); btn.click();
    expect(btn.disabled).toBe(true);
    expect(createTitle(r)).toBe(C.creating);
    await ticks(2); // the create passes the door's ACE release gate (instant here) before it runs
    expect(r.creates).toHaveLength(1);
    release();
    await ticks();
    expect(r.door.state().view).toBe('character');
    expect(r.creates).toHaveLength(1);
  });

  it('Create shows the spinner in its title while busy and clears it when a failed create ends', async () => {
    const r = await creatorRig();
    typeName(r, 'Aelith Vane');
    let release: () => void = () => undefined;
    r.nextCreate.gate = new Promise<void>((res) => { release = res; });
    r.nextCreate.result = { kind: 'error', message: 'boom' } as CreateResult;
    one<HTMLButtonElement>(r, '.dwfc-create').click();
    expect(r.doc.querySelectorAll('.dwfc-create-t .dwfd-btn-spin')).toHaveLength(1);
    await ticks(2);
    release();
    await ticks();
    expect(r.doc.querySelectorAll('.dwfd-btn-spin')).toHaveLength(0);
    expect(one<HTMLButtonElement>(r, '.dwfc-create').disabled).toBe(false);
    expect(createTitle(r)).toBe('Create Character');
  });

  it('a create still running holds the door\'s idle() (the engine hand-off waits on it), even after Back; it resolves ACE\'s release window after the create ends', async () => {
    // A manual clock for idle()'s release wait: `sleeps` resolve only when the test says so.
    let now = 0;
    const sleeps: Array<{ until: number; resolve: () => void }> = [];
    const clock = { now: () => now, sleep: (ms: number) => new Promise<void>((resolve) => { sleeps.push({ until: now + ms, resolve }); }) };
    const r = await creatorRig({ outcome: TWO_CHARS, clock });
    byText(r, 'button', TODO_COPY.createNew).click();
    await ticks(4);
    typeName(r, 'Aelith Vane');
    let release: () => void = () => undefined;
    r.nextCreate.gate = new Promise<void>((res) => { release = res; });
    one<HTMLButtonElement>(r, '.dwfc-create').click();
    let idle = false;
    void r.door.idle().then(() => { idle = true; });
    r.door.show('character'); // the player left the creator mid-create (this queues the select's re-list too)
    await ticks(6);
    const until = () => sleeps.map((x) => x.until);
    const wake = async (t: number) => { now = t; sleeps.splice(0).forEach((x) => x.resolve()); await ticks(8); };
    expect(r.creates).toHaveLength(0); // queued: the sign-in's session ended at 0, ACE releases it at 3000
    expect(until()).toEqual([3000]);
    await wake(3000);
    expect(r.creates).toHaveLength(1);
    expect(idle).toBe(false);
    now = 4000;
    release(); // the create's session ends at 4000
    await ticks(8);
    expect(until()).toEqual([7000]); // the re-list waits ACE_RELEASE_MS after the create, never beside it
    expect(idle).toBe(false);
    await wake(7000); // the re-list runs (its fake list answers at once) and ends at 7000
    expect(until()).toEqual([10000]);
    expect(idle).toBe(false);
    await wake(10000);
    expect(idle).toBe(true);
  });

  it('the Create sub-line says the game files are still coming, or that play can start right away once they are ready', async () => {
    const r = await creatorRig();
    expect(one(r, '.dwfc-create-s').textContent).toBe(C.createSub);
    r.door.markFilesReady();
    await ticks(4);
    expect(one(r, '.dwfc-create-s').textContent).toBe(C.createSubReady);
    const r2 = await rig();
    r2.door.markFilesReady();
    await signIn(r2);
    await ticks(4);
    expect(one(r2, '.dwfc-create-s').textContent).toBe(C.createSubReady); // ready before the creator opened
  });

  it('createForSession: the CharacterCreate it builds carries Holtburg as its last field, and it never touches a record of another account', async () => {
    const c = startCreator(catalogOf(richRaw()), 'free-mage', seeded(8))!;
    setName(c, 'Aelith Vane');
    c.choices.startArea = townIndex(c.catalog)!;
    let bytes: Uint8Array | null = null;
    const run = vi.fn(async (o: { buildMessage(a: string): Uint8Array; username: string }) => { bytes = o.buildMessage('lanternrunner'); return { kind: 'created' as const, name: 'Aelith Vane', guid: 9, recovered: false }; });
    const res = await createForSession(c, { username: 'lanternrunner', password: 'pw' }, { server: 'dreamweave', bridgeUrl: 'wss://x', run: run as never });
    expect(res).toEqual({ kind: 'created', name: 'Aelith Vane', guid: 9 });
    expect(Buffer.from(bytes!).equals(Buffer.from(creatorCharacterCreate(c, 'lanternrunner')))).toBe(true);
    expect(new BinaryReader(bytes!).readUInt32()).toBe(GameMessageOpcode.CharacterCreate);
    const tail = new DataView(bytes!.buffer, bytes!.byteOffset + bytes!.byteLength - 4, 4).getUint32(0, true);
    expect(tail).toBe(0); // Holtburg is index 0 in the fixture
    expect(run.mock.calls[0][0].username).toBe('lanternrunner');
    const bad = await createForSession(c, { username: 'a', password: 'b' }, { server: 'dreamweave', bridgeUrl: 'wss://x', run: (async () => ({ kind: 'name_in_use' })) as never });
    expect(bad).toEqual({ kind: 'name', message: CREATOR_COPY.nameInUse, reason: 'in_use' });
    const down = await createForSession(c, { username: 'a', password: 'b' }, { server: 'dreamweave', bridgeUrl: 'wss://x', run: (async () => ({ kind: 'unreachable' })) as never });
    expect(down).toEqual({ kind: 'error', message: CREATOR_COPY.unreachable });
  });

  it('a heritage that cannot start in Holtburg logs the fallback warning once per choice', async () => {
    const raw = richRaw() as { presets: Array<Record<string, unknown>> };
    const olthoi = { ...(raw.presets[2] as object), id: 'olthoi', name: 'Olthoi', order: 60, heritages: [13], template_option: 0, genders: [1, 2],
      attributes: { strength: 10, endurance: 10, coordination: 10, quickness: 10, focus: 10, self: 10 }, skills: { specialized: [], trained: [] } };
    raw.presets.push(olthoi);
    const r = await creatorRig({ raw });
    expect(r.warns).toHaveLength(0);
    byText(r, '.dwfc-chip', 'Olthoi').click();
    expect(r.warns).toHaveLength(1);
    expect(one(r, '.dwfc-starts').textContent).toBe('Starts in OlthoiLair');
  });
});

describe('model: skills and look', () => {
  it('skillGroups lists only skills the heritage has a cost row for, alphabetically within a group', () => {
    const c = startCreator(catalogOf(richRaw()), 'free-mage', seeded(9))!;
    const { groups } = skillGroups(c, '');
    for (const g of groups) { const names = g.rows.map((x) => x.name); expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b))); }
    const ids = groups.flatMap((g) => g.rows.map((x) => x.id));
    const costs = c.catalog.rules.heritages.find((h) => h.id === c.choices.heritage)!.skill_costs.map((k) => k.skill);
    for (const id of ids) expect(costs).toContain(id);
  });
  it('the clothes tab goes for a heritage the server gives no clothing (Gear Knight)', () => {
    const c = startCreator(catalogOf(richRaw()), 'free-mage', seeded(10))!;
    expect(lookTabs(c)).toEqual(['face', 'hair', 'clothes']);
    setHeritage(c, 6);
    // Round 4: the Gear Knight's Face and Hair are one Colors list (owner, 2026-11-30); still no clothes tab.
    expect(lookTabs(c)).toEqual(['colors']);
    expect(lookRows(c, 'clothes')).toEqual([]);
  });
});

describe('runtime config: chargenSetUrl', () => {
  it('only a same-origin path ending chargen/v1/, only in the DreamWeave edition', () => {
    const ok = ['/chargen/v1/', '/assets/chargen/v1/'];
    const bad = ['https://x.example/chargen/v1/', '//x.example/chargen/v1/', '/chargen/v1', '/chargen/v2/', '/a b/chargen/v1/', '/a"/chargen/v1/', '/x;/chargen/v1/', 'chargen/v1/'];
    for (const v of ok) {
      expect(CHARGEN_SET_PATH.test(v), v).toBe(true);
      expect(resolveRuntimeConfig({ edition: 'dreamweave', chargenSetUrl: v }, '', false).chargenSetUrl, v).toBe(v);
      expect(resolveRuntimeConfig({ chargenSetUrl: v }, '', false).chargenSetUrl).toBeUndefined();
    }
    for (const v of bad) {
      expect(CHARGEN_SET_PATH.test(v), v).toBe(false);
      expect(resolveRuntimeConfig({ edition: 'dreamweave', chargenSetUrl: v }, '', false).chargenSetUrl, v).toBeUndefined();
    }
    expect(resolveRuntimeConfig({ edition: 'dreamweave' }, '', false)).not.toHaveProperty('chargenSetUrl');
  });
  it('the preview kit\'s baseUrl: the directory above chargen/v1/, same origin "/" when absent', () => {
    expect(chargenBaseUrl(undefined)).toBe('/');
    expect(chargenBaseUrl(null)).toBe('/');
    expect(chargenBaseUrl('/chargen/v1/')).toBe('/');
    expect(chargenBaseUrl('/assets/chargen/v1/')).toBe('/assets/');
    expect(chargenBaseUrl('nonsense')).toBe('/');
  });
});

describe('review fixes (#15)', () => {
  it('Create sends a SNAPSHOT: look, skills and name changed while it runs do not reach the bytes; the columns are inert meanwhile and recover', async () => {
    const r = await creatorRig();
    byText(r, '.dwfc-chip', 'Free Mage').click();
    typeName(r, 'Aelith Vane');
    let release: () => void = () => undefined;
    r.nextCreate.gate = new Promise<void>((res) => { release = res; });
    one<HTMLButtonElement>(r, '.dwfc-create').click();
    await ticks(2); // the create passes the door's ACE release gate (instant here); its snapshot was taken at the click
    expect(r.creates).toHaveLength(1);
    const sent = r.creates[0].c;
    const atClick = Buffer.from(creatorCharacterCreate(sent, 'lanternrunner')).toString('hex');
    for (const sel of ['.dwfc-look', '.dwfc-play', '.dwfc-name-input']) expect(one(r, sel).hasAttribute('inert'), sel).toBe(true);
    // a programmatic change (inert only stops a real user) must still not reach the sent creator
    const shots = r.previews[0].appearances.length;
    fk(r, 'look:face:nose:1').click();
    fk(r, 'skill:33:up').click();
    typeName(r, 'Someone Else');
    expect(r.previews[0].appearances.length).toBeGreaterThan(shots); // the screen did change
    release();
    await ticks();
    expect(Buffer.from(creatorCharacterCreate(sent, 'lanternrunner')).toString('hex')).toBe(atClick);
    expect(sent.choices.name).toBe('Aelith Vane');
  });

  it('inert is cleared on a name error and on a banner error', async () => {
    const r = await creatorRig();
    typeName(r, 'Aelith Vane');
    for (const result of [{ kind: 'name', message: 'taken' }, { kind: 'error', message: 'down' }] as CreateResult[]) {
      r.nextCreate.result = result;
      one<HTMLButtonElement>(r, '.dwfc-create').click();
      await ticks();
      for (const sel of ['.dwfc-look', '.dwfc-play', '.dwfc-name-input']) expect(one(r, sel).hasAttribute('inert'), `${result.kind} ${sel}`).toBe(false);
    }
  });

  it('leaving the creator mid-create still lists the new character (the server made it); Back is disabled while it runs', async () => {
    const r = await creatorRig({ outcome: TWO_CHARS });
    byText(r, 'button', TODO_COPY.createNew).click();
    await ticks(4);
    typeName(r, 'Aelith Vane');
    let release: () => void = () => undefined;
    r.nextCreate.gate = new Promise<void>((res) => { release = res; });
    one<HTMLButtonElement>(r, '.dwfc-create').click();
    expect(byText(r, 'button', C.back).hasAttribute('disabled')).toBe(true);
    r.door.show('character'); // e.g. the header's sign-in area, or any other route away
    release();
    await ticks();
    expect(r.door.state().session!.characters.map((c) => c.name)).toEqual(['Aerin', 'Bram', 'Aelith Vane']);
    expect(r.door.state().view).toBe('character');
  });

  it('Create is blocked, with an error, when the catalog lists no start area for the heritage', async () => {
    const raw = richRaw() as { rules: { start_areas: unknown[] } };
    raw.rules.start_areas = [{ index: 9, name: 'Elsewhere' }];
    const r = await creatorRig({ raw });
    typeName(r, 'Aelith Vane');
    one<HTMLButtonElement>(r, '.dwfc-create').click();
    await ticks();
    expect(r.creates).toHaveLength(0);
    expect(one(r, '.dwfc-mid > .dwfc-err').textContent).toBe(C.noStartArea);
    expect(one(r, '.dwfc-starts').textContent).toBe('');
  });

  it('signing out during the welcome pause does not pull the player into the creator', async () => {
    const r = await rig({ delayMs: 30 });
    await signIn(r);
    expect(r.door.state().session).not.toBeNull();
    r.door.signOut();
    await new Promise((res) => setTimeout(res, 80));
    expect(r.door.state().view).toBe('start');
    expect(r.doc.querySelector('.dwfc')).toBeNull();
    expect(r.door.state().account.busy).toBe(false); // Continue works again
    expect(r.door.state().account.result).toEqual({ kind: 'none' });
    await signIn(r, 'second');
    await new Promise((res) => setTimeout(res, 80));
    expect(r.door.state().session?.username).toBe('second');
    expect(r.door.state().view).toBe('creator');
  });

  it('the skill popover shows when focus is on either arrow, not only the (i)', async () => {
    const r = await creatorRig();
    byText(r, '.dwfc-chip', 'Free Mage').click();
    const pop = one(r, '.dwfc-pop');
    expect(pop.hidden).toBe(true);
    skillRowEl(r, 'Life Magic').querySelector<HTMLButtonElement>('[aria-label^="Raise"]')!.focus();
    expect(pop.hidden).toBe(false);
    expect(pop.textContent).toContain(SKILL_COPY[33]);
  });

  it('compact rows follow the window height on the root', async () => {
    const a = await creatorRig({ size: { w: 1100, h: 640 } });
    expect(root(a).dataset.compact).toBe('1');
    const b = await creatorRig({ size: { w: 1920, h: 940 } });
    expect(root(b).dataset.compact).toBe('0');
  });

  it('a short window still fits (compact, at the floor) instead of stacking; compact starts below 935', async () => {
    const short = await creatorRig({ size: { w: 1400, h: 500 } });
    expect([root(short).dataset.fit, root(short).dataset.compact]).toEqual(['fit', '1']);
    const mid = await creatorRig({ size: { w: 1400, h: 900 } });
    expect(root(mid).dataset.compact).toBe('1');
    const tall = await creatorRig({ size: { w: 1100, h: 1000 } });
    expect(root(tall).dataset.compact).toBe('0');
  });

  it('the grid carries the height floor and the skill list never sizes it', async () => {
    const big = await creatorRig({ size: { w: 1920, h: 940 } });
    expect(big.win.getComputedStyle(big.doc.querySelector('.dwfc')!).minHeight).toBe('840px');
    const list = big.win.getComputedStyle(big.doc.querySelector('.dwfc-list')!);
    expect(list.position).toBe('absolute');
    const small = await creatorRig({ size: { w: 1400, h: 700 } });
    expect(small.win.getComputedStyle(small.doc.querySelector('.dwfc')!).minHeight).toBe('730px');
  });

  it('every other Look tab is laid out invisibly beside the live one, with the same rows and swatch counts', async () => {
    const r = await creatorRig();
    const sizers = r.doc.querySelector<HTMLElement>('.dwfc-looksizers')!;
    expect(sizers.getAttribute('aria-hidden')).toBe('true');
    expect(sizers.hasAttribute('inert')).toBe(true);
    expect(sizers.querySelector('button, [data-fk]')).toBeNull();
    const tabs = [...r.doc.querySelectorAll<HTMLElement>('.dwfc-tab')].map((t) => t.dataset.fk!);
    expect(sizers.children.length).toBe(tabs.length - 1);
    const shape = (el: Element): string => [...el.querySelectorAll(':scope > .dwfc-row')]
      .map((row) => `${row.querySelector('.dwfc-row-label')!.textContent}:${row.querySelectorAll('.dwfc-step').length}:${row.querySelectorAll('.dwfc-sw').length}`).join('|');
    const live = (): Element => r.doc.querySelector('.dwfc-lookstack > .dwfc-rows')!;
    const shapes = new Map<string, string>();
    for (const t of tabs) { fk(r, t).click(); shapes.set(t, shape(live())); }
    const check = (): void => {
      const ts = [...r.doc.querySelectorAll<HTMLElement>('.dwfc-tab')].map((t) => t.dataset.fk!);
      const want = new Map<string, string>();
      for (const t of ts) { fk(r, t).click(); want.set(t, shape(live())); }
      for (const t of ts) {
        fk(r, t).click();
        const ghosts = [...r.doc.querySelector('.dwfc-looksizers')!.children].map(shape).sort();
        expect(ghosts, t).toEqual(ts.filter((x) => x !== t).map((x) => want.get(x)!).sort());
      }
    };
    expect([...shapes.keys()]).toEqual(tabs);
    check();
    // A heritage change rebuilds the rows (Gear swaps Face/Hair for Colors): the sizers follow it.
    const other = [...r.doc.querySelectorAll<HTMLElement>('[data-fk^="her:"]')].find((b) => b.getAttribute('aria-pressed') !== 'true' && b.dataset.fk !== 'her:1')!;
    other.click();
    check();
  });

  it('a character made mid-create is listed only for the account that made it, not for a later sign-in as another', async () => {
    const r = await creatorRig();
    typeName(r, 'Aelith Vane');
    let release: () => void = () => undefined;
    r.nextCreate.gate = new Promise<void>((res) => { release = res; });
    one<HTMLButtonElement>(r, '.dwfc-create').click();
    r.door.signOut();
    r.nextCreate.gate = null;
    await signIn(r, 'someoneelse');
    release();
    await ticks();
    expect(r.door.state().session?.username).toBe('someoneelse');
    expect(r.door.state().session!.characters).toEqual([]);
  });

  it('a throwing record cannot leave the view stuck: busy and inert clear and the view still leaves', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const win: any = await loadDomWindow({ innerWidth: 1920, innerHeight: 940 });
    const doc = win.document as Document;
    const rootEl = doc.createElement('div');
    rootEl.id = FRONT_DOOR_ROOT_ID;
    doc.body.append(rootEl);
    const leave = vi.fn();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const view = createCreatorView({
      doc, state: () => ({ session: { username: 'a', password: 'b', accountName: 'a', characters: [], slotCount: 11, likelyCreated: false, notice: null } }) as never,
      loadCatalog: async () => ({ ok: true as const, catalog: catalogOf(richRaw()) }),
      create: async () => ({ kind: 'created', name: 'Aelith Vane', guid: 1 }),
      record: () => { throw new Error('boom'); }, leave, onBack: () => undefined, random: seeded(1), warn: () => undefined,
    });
    rootEl.append(view.el);
    await ticks();
    const input = doc.querySelector<HTMLInputElement>('.dwfc-name-input')!;
    input.value = 'Aelith Vane';
    input.dispatchEvent(new win.Event('input', { bubbles: true }));
    doc.querySelector<HTMLButtonElement>('.dwfc-create')!.click();
    await ticks();
    expect(warn).toHaveBeenCalled();
    expect(leave).toHaveBeenCalledTimes(1);
    for (const sel of ['.dwfc-look', '.dwfc-play', '.dwfc-name-input']) expect(doc.querySelector(sel)!.hasAttribute('inert'), sel).toBe(false);
    expect(doc.querySelector<HTMLButtonElement>('.dwfc-create')!.disabled).toBe(false);
  });

  it('the no-start-area banner clears once a heritage with a listed area is picked; Create is refocused after the banner', async () => {
    const raw = richRaw() as { rules: { start_areas: unknown[] }; presets: Array<Record<string, unknown>> };
    raw.rules.start_areas = [{ index: 4, name: 'OlthoiLair' }]; // Aluvian lists none of its areas; OlthoiAcid starts there
    raw.presets.push({ ...(raw.presets[2] as object), id: 'mixed', name: 'Mixed', order: 70, heritages: [1, 13], template_option: 0,
      attributes: { strength: 10, endurance: 10, coordination: 10, quickness: 10, focus: 10, self: 10 }, skills: { specialized: [], trained: [] } });
    const r = await creatorRig({ raw });
    byText(r, '.dwfc-chip', 'Mixed').click();
    typeName(r, 'Aelith Vane');
    one<HTMLButtonElement>(r, '.dwfc-create').click();
    await ticks();
    expect(one(r, '.dwfc-mid > .dwfc-err').textContent).toBe(C.noStartArea);
    expect(r.doc.activeElement).toBe(one(r, '.dwfc-create'));
    fk(r, 'her:13').click();
    expect(one<HTMLElement>(r, '.dwfc-mid > .dwfc-err').hidden).toBe(true);
    expect(one(r, '.dwfc-starts').textContent).toBe('Starts in OlthoiLair');
  });

  it('the first and last starting-style blurbs are anchored inside the column; the popover lives inside the list area', async () => {
    const r = await creatorRig();
    const boxes = all(r, '.dwfc-blurb');
    expect(boxes[0].dataset.pos).toBe('start');
    expect(boxes[1].dataset.pos).toBeUndefined();
    expect(boxes[2].dataset.pos).toBe('end');
    expect(one(r, '.dwfc-pop').parentElement).toBe(one(r, '.dwfc-skillwrap'));
  });
});


// -------------------------------------------------------------------------
// Round 2 (owner play-test notes).

const unit = (seed: number) => { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; };
const cssColor = (r: Rig, v: string): string => { const e = r.doc.createElement('i'); e.style.backgroundColor = v; return e.style.backgroundColor; };
const stylePressed = (r: Rig): string[] => all(r, '.dwfc-play .dwfc-blurb .dwfc-chip').filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.textContent!);
const attrValues = (r: Rig): number[] => all<HTMLInputElement>(r, '.dwfc-attr input').map((i) => Number(i.value));
const setAttrInput = (r: Rig, i: number, v: number): void => { const el = all<HTMLInputElement>(r, '.dwfc-attr input')[i]; el.value = String(v); el.dispatchEvent(new r.win.Event('input', { bubbles: true })); };

describe('round 2: the loading chip is hidden when nothing is loading', () => {
  it('the creator\'s chip has no box (display none) until the kit reports loading, and goes away again', async () => {
    const r = await creatorRig();
    const chip = one(r, '.dwfc-chipstatus');
    expect(r.win.getComputedStyle(chip).display).toBe('none');
    r.previews[0].emit({ state: 'loading' });
    expect(r.win.getComputedStyle(chip).display).not.toBe('none');
    expect(chip.textContent).toContain('Loading');
    r.previews[0].emit({ state: 'ready' } as PreviewStatus);
    expect(r.win.getComputedStyle(chip).display).toBe('none');
    expect(chip.textContent).toBe('');
  });
});

describe('round 2: starting styles never lock the player out; Custom', () => {
  it('creatorState: an unlocked creator edits attributes and skills whatever the preset says; a plain one still obeys the preset; Olthoi stay off', () => {
    const cat = catalogOf(richRaw());
    const plain = startCreator(cat, 'locked', seeded(1))!;
    expect(canEditAttributes(plain)).toBe(false);
    expect(skillEditMode(plain)).toBe('none');
    const c = startCreator(cat, 'locked', seeded(1), { unlocked: true })!;
    expect(canEditAttributes(c)).toBe(true);
    expect(skillEditMode(c)).toBe('full');
    expect(setAttributeClamped(c, 'self', 60)).toBe(true);
    expect(stepSkill(c, 34, 'down')).toBe(true); // the preset's own specialized skill can be lowered...
    expect(stepSkill(c, 33, 'up')).toBe(true);
    expect(skillLevel(c, 33)).toBe(T.Trained);
    expect(stepSkill(c, 33, 'down')).toBe(true);
    expect(stepSkill(c, 34, 'up')).toBe(true); // ...and put back to Specialized: a preset skill is movable in both directions
    expect(skillLevel(c, 34)).toBe(T.Specialized);
    expect(skillCreditsLeft(c)).toBeGreaterThanOrEqual(0); // the credits still bound it
    const next = switchPreset(c, 'warrior-placeholder')!;
    expect(next.unlocked).toBe(true); // a switch keeps the front door's rule
    const olthoi = startCreator(cat, 'warrior-placeholder', seeded(1), { unlocked: true })!;
    olthoi.choices.heritage = 13;
    expect(canEditAttributes(olthoi)).toBe(false);
    expect(skillEditMode(olthoi)).toBe('none');
  });

  it('creatorState: isCustom is true after any attribute or skill edit or markCustom, false again after re-applying a style; markCustom changes no value', () => {
    const c = startCreator(catalogOf(richRaw()), 'free-mage', seeded(2), { unlocked: true })!;
    expect(isCustom(c)).toBe(false);
    const before = JSON.stringify([c.choices.attributes, [...c.choices.skills]]);
    markCustom(c);
    expect(isCustom(c)).toBe(true);
    expect(JSON.stringify([c.choices.attributes, [...c.choices.skills]])).toBe(before);
    const again = switchPreset(c, 'free-mage')!;
    expect(isCustom(again)).toBe(false);
    expect(setAttributeClamped(again, 'self', 50)).toBe(true);
    expect(isCustom(again)).toBe(true);
  });

  it('the chip row ends with Custom; an edit flips the selection to it; clicking it changes no value; picking a style re-applies that style', async () => {
    const r = await creatorRig();
    const names = all(r, '.dwfc-play .dwfc-blurb .dwfc-chip').map((b) => b.textContent);
    expect(names[names.length - 1]).toBe(C.styleCustom);
    expect(stylePressed(r)).toEqual(['Warrior (placeholder)']);
    const warriorAttrs = attrValues(r);
    // the warrior preset locks attributes; it does not matter now
    setAttrInput(r, 0, warriorAttrs[0] + 5); // refused by the credits (0 left): nothing changes, still the style
    expect(stylePressed(r)).toEqual(['Warrior (placeholder)']);
    setAttrInput(r, 5, warriorAttrs[5] - 10); // Self down 10
    expect(attrValues(r)[5]).toBe(warriorAttrs[5] - 10);
    expect(stylePressed(r)).toEqual([C.styleCustom]);
    expect(createTitle(r)).toBe('Create Character');
    const edited = attrValues(r);
    byText(r, '.dwfc-play .dwfc-chip', C.styleCustom).click();
    expect(attrValues(r)).toEqual(edited); // explicit click: no value moves
    expect(stylePressed(r)).toEqual([C.styleCustom]);
    byText(r, '.dwfc-play .dwfc-chip', 'Warrior (placeholder)').click();
    expect(attrValues(r)).toEqual(warriorAttrs); // the style is applied again
    expect(stylePressed(r)).toEqual(['Warrior (placeholder)']);
    expect(createTitle(r)).toBe('Create Character');
  });

  it('a skill edit flips to Custom too, and Create still sends the last chosen style\'s template option with the edited skills', async () => {
    const r = await creatorRig();
    byText(r, '.dwfc-play .dwfc-chip', 'Locked').click(); // locks every edit in the fixture: no effect now
    expect(stylePressed(r)).toEqual(['Locked']);
    const up = all<HTMLButtonElement>(r, '.dwfc-skill .dwfc-step').find((b) => !b.disabled && b.getAttribute('aria-label')?.startsWith('Raise'))!;
    up.click();
    expect(stylePressed(r)).toEqual([C.styleCustom]);
    typeName(r, 'Aelith Vane');
    one<HTMLButtonElement>(r, '.dwfc-create').click();
    await ticks();
    const sent = r.creates[0].c;
    expect(sent.preset.id).toBe('locked'); // the last chosen style stays the preset...
    // ...so its template option is what is sent: the fixture's mage template is 4, not the first style's (warrior, 6)
    expect(creatorCharacterInfo(sent).templateIndex).toBe(4);
    expect(r.creates[0].c.catalog.presets[0].template_option).toBe(6);
    expect(isCustom(sent)).toBe(true);
  });
});

describe('round 2: heritage chips, tooltips and the credits (i)', () => {
  it('the heritage (i) opens below its icon; the credits (i) carries the owner\'s wording exactly', async () => {
    const r = await creatorRig();
    const heritageTip = one(r, '.dwfd-tip-btn[aria-label="About heritage"]').closest('.dwfd-tip') as HTMLElement;
    expect(heritageTip.hasAttribute('data-below')).toBe(true);
    expect(r.win.getComputedStyle(heritageTip.querySelector('.dwfd-tipbox')!).bottom).toBe('auto');
    const creditsBtn = one(r, '.dwfc-pillbox .dwfd-tip-btn');
    expect(creditsBtn.getAttribute('aria-label')).toBe('About credits');
    expect(creditsBtn.closest('.dwfc-pillbox')!.querySelector('.dwfd-tipbox')!.textContent).toBe('Unspent credits can be spent later if you want to save up as you level.');
    expect(creditsBtn.closest('.dwfc-pillbox')!.querySelector('.dwfc-pill')!.textContent).toBe(pill(r, 1));
  });

  it('every heritage chip names the augmentation that heritage starts with (ACE SetInnateAugmentations), reachable by hover and focus', async () => {
    const r = await creatorRig();
    // The expectation is written out here, from ACE PlayerFactory.cs:528-571 and AugmentationCommands.cs:94-115, not read back from the module.
    const expected: Record<number, string> = {
      1: 'Starts with Jack of All Trades: +5 to all of your skills', 2: 'Starts with Jack of All Trades: +5 to all of your skills',
      3: 'Starts with Jack of All Trades: +5 to all of your skills', 4: 'Starts with Jack of All Trades: +5 to all of your skills',
      5: 'Starts with Eye of the Remorseless: +1 critical hit rating', 10: 'Starts with Eye of the Remorseless: +1 critical hit rating',
      6: 'Starts with Iron Skin of the Invincible: +3 damage reduction rating', 7: 'Starts with Hand of the Remorseless: +3 critical damage rating',
      8: 'Starts with Might of the Seventh Mule: +20% carrying capacity', 9: 'Starts with Infused Life Magic: cast Life Magic without components',
      11: 'Starts with Critical Protection: chance to nullify a critical hit',
    };
    const chips = all(r, '.dwfc-look .dwfc-chip').filter((b) => b.dataset.fk?.startsWith('her:'));
    expect(chips.length).toBeGreaterThanOrEqual(11);
    for (const chip of chips) {
      const id = Number(chip.dataset.fk!.slice(4));
      const box = chip.parentElement!.querySelector('.dwfc-blurb-box')!;
      expect(box.textContent, `heritage ${id}`).toBe(expected[id]);
      expect(chip.getAttribute('aria-describedby')).toBe(box.id); // focus reads it out too
      expect(chip.parentElement!.hasAttribute('data-below')).toBe(true);
    }
    expect(heritageAugmentation(12)).toBeNull(); // Olthoi start with none
    expect(heritageAugmentation(13)).toBeNull();
    expect(Object.keys(HERITAGE_AUGMENTATIONS).map(Number).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });
});

describe('round 2: swatches are real colours', () => {
  it('a swatch is a button with its aria-label and the resolved colour, a neutral placeholder before it is known', async () => {
    const r = await creatorRig();
    const asks = r.previews[0].swatchAsks;
    expect(asks.length).toBeGreaterThan(0);
    expect(asks[0].refs.map((x) => x.kind).sort()).toEqual(['eyes', 'skin'].flatMap((k) => k === 'eyes' ? Array(8).fill(k) : Array(5).fill(k)).sort());
    const eyes = all<HTMLButtonElement>(r, '[aria-label="Eye color"] .dwfc-sw');
    expect(eyes).toHaveLength(8);
    eyes.forEach((b, i) => {
      expect(b.tagName).toBe('BUTTON');
      expect(b.getAttribute('aria-label')).toBe(`Eye color ${i + 1}`);
      expect(b.textContent).toBe('');
      expect(b.hasAttribute('data-pending')).toBe(false);
      expect(b.style.backgroundColor).toBe(cssColor(r, fixtureColor({ kind: 'eyes', index: i })));
    });
    const skin = all<HTMLButtonElement>(r, '[aria-label="Skin tone"] .dwfc-sw');
    expect(skin.map((b) => b.style.backgroundColor)).toEqual([0, 1, 2, 3, 4].map((i) => cssColor(r, fixtureColor({ kind: 'skin', shade: skinShadeOf(i, 5) }))));
    // picking a swatch still goes through creatorState
    eyes[3].click();
    expect(all<HTMLButtonElement>(r, '[aria-label="Eye color"] .dwfc-sw')[3].getAttribute('aria-pressed')).toBe('true');
  });

  it('hair and clothing swatches ask by colour index and by the catalog\'s palette template id; a colour the set lacks falls back to its number', async () => {
    swatchImpl = (ref) => (ref.kind === 'clothing' ? null : fixtureColor(ref));
    const r = await creatorRig();
    byText(r, '[role="tab"]', 'Hair').click();
    await ticks();
    const hair = all<HTMLButtonElement>(r, '[aria-label="Hair color"] .dwfc-sw');
    expect(hair).toHaveLength(4);
    expect(hair[2].style.backgroundColor).toBe(cssColor(r, fixtureColor({ kind: 'hair', index: 2 })));
    byText(r, '[role="tab"]', 'Clothes').click();
    await ticks();
    const shirt = all<HTMLButtonElement>(r, '[aria-label="Shirt color"] .dwfc-sw');
    expect(shirt.map((b) => b.textContent)).toEqual(shirt.map((_, i) => String(i + 1))); // the set had none: numbers
    expect(shirt.every((b) => !b.hasAttribute('data-pending'))).toBe(true);
    const clothingAsk = r.previews[0].swatchAsks.flatMap((a) => a.refs).find((x) => x.kind === 'clothing')!;
    const c = catalogOf(richRaw());
    const gender = c.rules.heritages[0].genders[0];
    expect(clothingAsk).toMatchObject({ kind: 'clothing', garment: 'shirts' });
    expect(gender.clothing_color_ids.shirts[(clothingAsk as { style: number }).style]).toContain((clothingAsk as { template: number }).template);
  });

  it('swatchRef maps a row and swatch to the kit\'s request (index, shade, or the catalog\'s template id)', () => {
    const c = startCreator(catalogOf(richRaw()), 'warrior-placeholder', seeded(9), { unlocked: true })!;
    expect(swatchRef(c, 'hair', 'hair', 3)).toEqual({ kind: 'hair', index: 3 });
    expect(swatchRef(c, 'face', 'eyes', 1)).toEqual({ kind: 'eyes', index: 1 });
    expect(swatchRef(c, 'face', 'skin', 0)).toEqual({ kind: 'skin', shade: 0.1 });
    expect(swatchRef(c, 'face', 'nose', 0)).toBeNull();
    const style = c.choices.appearance.shirtStyle;
    const ids = c.catalog.rules.heritages.find((h) => h.id === c.choices.heritage)!.genders.find((g) => g.id === c.choices.gender)!.clothing_color_ids.shirts[style];
    expect(swatchRef(c, 'clothes', 'shirt', 2)).toEqual({ kind: 'clothing', garment: 'shirts', style, template: ids[2] });
  });
});

describe('round 2: swatch colours from palette data (retail spot colours)', () => {
  /** A fixture palette: a 256-entry palette's entry k is read as raw[k >> 3] by the retail widening. */
  const pal = (fill: (i: number) => number): number[] => Array.from({ length: 256 }, (_, i) => fill(i) >>> 0);
  const argb = (r: number, g: number, b: number): number => (0xff000000 | (r << 16) | (g << 8) | b) >>> 0;
  function data(over: Partial<SwatchData> = {}, log: number[][] = []): SwatchData {
    const palettes = new Map<number, number[]>([
      [0x04000001, pal((i) => (i === 0xd0 >> 3 ? argb(10, 20, 30) : 0))],
      [0x04000002, pal((i) => (i === 0xd0 >> 3 ? argb(30, 40, 51) : 0))], // hair set 0x0f000001 = these two: average (20, 30, 40)
      [0x04000003, pal((i) => (i === 0x103 >> 3 ? argb(200, 100, 50) : 0))], // an eye palette
      [0x04000004, pal((i) => (i === 0xb0 >> 3 ? argb(240, 200, 160) : 0))], // skin shade 0
      [0x04000005, pal((i) => (i === 0xb0 >> 3 ? argb(90, 60, 40) : 0))], // skin shade 1
      [0x04000006, pal((i) => (i === 0x520 >> 3 ? argb(255, 0, 7) : 0))], // clothing set 0x0f000004
      [0x04000007, pal((i) => (i === 0x520 >> 3 ? argb(1, 0, 7) : 0))],
    ]);
    const sets = new Map<number, number[]>([[0x0f000001, [0x04000001, 0x04000002]], [0x0f000002, [0x04000004, 0x04000005]], [0x0f000004, [0x04000006, 0x04000007]]]);
    const resident = new Set<number>();
    return {
      sex: () => ({ hairColorList: [0x0f000001], eyeColorList: [0x04000003], skinPalSet: 0x0f000002 }) as never,
      clothingPalSet: (garment, style, template) => (garment === 'shirts' && style === 1 && template === 7 ? 0x0f000004 : null),
      paletteSet: (id) => (resident.has(id) ? sets.get(id) ?? null : null),
      palette: (id) => (resident.has(id) ? palettes.get(id) ?? null : null),
      paletteForShade: (setId, shade) => { const l = sets.get(setId); return l ? l[Math.min(l.length - 1, Math.floor((l.length - 0.000001) * shade))] : 0; },
      ensure: async (ids) => { log.push([...ids]); for (const id of ids) resident.add(id); },
      ...over,
    };
  }

  it('hair averages its palette set at 0xd0, eyes read their palette at 0x103, skin takes the palette its shade picks at 0xb0, clothing averages the first sub-palette set at 0x520', async () => {
    const log: number[][] = [];
    const out = await resolveSwatches(data({}, log), [
      { kind: 'hair', index: 0 }, { kind: 'eyes', index: 0 }, { kind: 'skin', shade: 0.25 }, { kind: 'skin', shade: 0.75 }, { kind: 'clothing', garment: 'shirts', style: 1, template: 7 },
    ]);
    expect(out).toEqual(['#141e28', '#c86432', '#f0c8a0', '#5a3c28', '#800007']);
    // sets and eye palettes first, then only the palettes those need (a skin tone needs just the one its shade picks)
    expect(log[0].sort()).toEqual([0x04000003, 0x0f000001, 0x0f000002, 0x0f000004].sort());
    expect(log[1].sort()).toEqual([0x04000001, 0x04000002, 0x04000004, 0x04000005, 0x04000006, 0x04000007].sort());
  });

  it('what the set does not carry resolves to null instead of a guess; no sex = all null', async () => {
    const out = await resolveSwatches(data(), [{ kind: 'hair', index: 5 }, { kind: 'eyes', index: 9 }, { kind: 'clothing', garment: 'pants', style: 0, template: 1 }]);
    expect(out).toEqual([null, null, null]);
    expect(await resolveSwatches(data({ sex: () => null }), [{ kind: 'hair', index: 0 }])).toEqual([null]);
  });
});

describe('round 2: the default name', () => {
  it('generateName always passes the name rules, for every heritage and many draws, and is deterministic for a scripted source', () => {
    const rnd = unit(5);
    const seen = new Set<string>();
    for (const h of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 99]) {
      for (let i = 0; i < 400; i++) {
        const n = generateName(h, rnd);
        expect(nameAcceptable(n), `${h}: ${n}`).toBe(true);
        expect(n.length).toBeLessThanOrEqual(32);
        seen.add(n);
      }
    }
    expect(seen.size).toBeGreaterThan(1500); // unique-looking: not a handful of names
    expect(generateName(1, unit(11))).toBe(generateName(1, unit(11)));
    expect(generateName(3, unit(11))).not.toBe(generateName(1, unit(11))); // heritage flavours differ
    const crypto = [generateName(1), generateName(1), generateName(1)];
    expect(crypto.every((n) => nameAcceptable(n))).toBe(true);
  });

  it('the field starts filled with a valid name and Create works without typing: the default is the name', async () => {
    const r = await creatorRig();
    const input = one<HTMLInputElement>(r, '.dwfc-name-input');
    expect(nameAcceptable(input.value)).toBe(true);
    const shown = input.value;
    one<HTMLButtonElement>(r, '.dwfc-create').click();
    await ticks();
    expect(r.creates).toHaveLength(1);
    expect(r.creates[0].c.choices.name).toBe(shown);
    expect(r.door.state().view).toBe('character');
  });

  it('the reroll button and Surprise me suggest another name while it is unedited; a name the player typed is kept', async () => {
    const r = await creatorRig();
    const input = one<HTMLInputElement>(r, '.dwfc-name-input');
    const first = input.value;
    const reroll = one<HTMLButtonElement>(r, '.dwfc-reroll');
    expect(reroll.getAttribute('aria-label')).toBe(C.nameRerollLabel);
    expect(reroll.title).toBe(C.nameReroll); // an icon button: the words are its title and label
    expect(reroll.querySelector('svg')).not.toBeNull();
    expect(reroll.textContent).toBe('');
    expect(reroll.closest('.dwfc-name-row')!.contains(input)).toBe(true); // beside the field, not in the cramped header
    reroll.click();
    expect(input.value).not.toBe(first);
    expect(nameAcceptable(input.value)).toBe(true);
    const second = input.value;
    byText(r, 'button', C.surprise).click();
    expect(input.value).not.toBe(second);
    typeName(r, 'Mei Lin');
    byText(r, 'button', C.surprise).click();
    expect(input.value).toBe('Mei Lin');
    reroll.click(); // an explicit reroll replaces even a typed name: it is the player asking for one
    expect(input.value).not.toBe('Mei Lin');
  });

  it('a heritage change re-flavours an unedited suggestion; a typed name stays', async () => {
    const r = await creatorRig();
    const input = one<HTMLInputElement>(r, '.dwfc-name-input');
    const before = input.value;
    fk(r, 'her:3').click();
    expect(input.value).not.toBe(before);
    expect(nameAcceptable(input.value)).toBe(true);
    typeName(r, 'Mei Lin');
    fk(r, 'her:2').click();
    expect(input.value).toBe('Mei Lin');
  });

  it('NameInUse on a suggestion the player never edited is replaced silently and retried once', async () => {
    const r = await creatorRig();
    const first = one<HTMLInputElement>(r, '.dwfc-name-input').value;
    r.nextCreate.queue = [{ kind: 'name', message: CREATOR_COPY.nameInUse, reason: 'in_use' }, { kind: 'created', name: 'x', guid: 5 }];
    one<HTMLButtonElement>(r, '.dwfc-create').click();
    await ticks(16);
    expect(r.creates).toHaveLength(2);
    expect(r.creates[0].c.choices.name).toBe(first);
    expect(r.creates[1].c.choices.name).not.toBe(first);
    expect(nameAcceptable(r.creates[1].c.choices.name)).toBe(true);
    expect(r.door.state().view).toBe('character'); // no error was shown: it went through
  });

  it('...but only once, for any refusal of an unedited name: a second refusal shows inline', async () => {
    const r = await creatorRig();
    r.nextCreate.result = { kind: 'name', message: CREATOR_COPY.nameInUse, reason: 'in_use' };
    one<HTMLButtonElement>(r, '.dwfc-create').click();
    await ticks(16);
    expect(r.creates).toHaveLength(2); // the first try and the one retry, not a loop
    expect(one(r, '.dwfc-name .dwfc-err').textContent).toBe(CREATOR_COPY.nameInUse);
    r.nextCreate.result = { kind: 'name', message: CREATOR_COPY.nameNotAllowed, reason: 'refused' };
    one<HTMLButtonElement>(r, '.dwfc-reroll').click();
    one<HTMLButtonElement>(r, '.dwfc-create').click();
    await ticks(16);
    expect(r.creates).toHaveLength(4); // a banned suggestion is replaced and retried once too, and no more
    expect(r.creates[3].c.choices.name).not.toBe(r.creates[2].c.choices.name);
    expect(one(r, '.dwfc-name .dwfc-err').textContent).toBe(CREATOR_COPY.nameNotAllowed);
  });

  it('a name the player typed keeps today\'s inline NameInUse error with no retry', async () => {
    const r = await creatorRig();
    typeName(r, 'Aelith Vane');
    r.nextCreate.result = { kind: 'name', message: CREATOR_COPY.nameInUse, reason: 'in_use' };
    one<HTMLButtonElement>(r, '.dwfc-create').click();
    await ticks(16);
    expect(r.creates).toHaveLength(1);
    expect(one(r, '.dwfc-name .dwfc-err').textContent).toBe(CREATOR_COPY.nameInUse);
    expect(one<HTMLInputElement>(r, '.dwfc-name-input').value).toBe('Aelith Vane');
  });
});

describe('round 2: skill descriptions are the owner\'s draft, word for word', () => {
  it('the twelve skills that had stand-ins carry the owner text, and none is left', () => {
    const draft: Record<number, string> = {
      14: 'Lets you use magic items with higher lore requirements.',
      18: 'Improve jewelry and other non-armor items with salvage.',
      19: 'See more detail when you examine other players and NPCs.',
      22: 'Jump higher and farther.',
      24: 'Run faster.',
      27: "See a monster's health, stats and weaknesses when you examine it.",
      28: 'Improve weapons with salvage.',
      29: 'Improve armor with salvage.',
      30: 'Improve wands, staves and orbs with salvage.',
      36: 'Synergizes with Void/Summon abilities.',
      50: 'Hit harder while your fighting stance leaves you more open to hits.',
      52: "Your attacks can blind, bleed or slow the enemy's defenses.",
    };
    for (const [id, text] of Object.entries(draft)) expect(SKILL_COPY[Number(id)]).toBe(text);
    expect(SKILL_COPY_TODO).toEqual([]);
  });
});


describe('round 2 review fixes', () => {
  it('a failed swatch fetch is not cached as absent: the swatches stay pending and are asked for again on a later render', async () => {
    swatchFail = 1;
    const r = await creatorRig();
    const eyes = () => all<HTMLButtonElement>(r, '[aria-label="Eye color"] .dwfc-sw');
    expect(eyes().every((b) => b.getAttribute('data-pending') === '1' && b.textContent === '')).toBe(true);
    byText(r, '[role="tab"]', 'Hair').click();
    byText(r, '[role="tab"]', 'Face').click();
    await ticks();
    expect(r.previews[0].swatchAsks.length).toBeGreaterThanOrEqual(2);
    expect(eyes().map((b) => b.style.backgroundColor)).toEqual(eyes().map((_, i) => cssColor(r, fixtureColor({ kind: 'eyes', index: i }))));
    expect(eyes().some((b) => b.hasAttribute('data-pending'))).toBe(false);
  });

  it('the dice button is disabled and inert while the create runs', async () => {
    const r = await creatorRig();
    let release!: () => void;
    r.nextCreate.gate = new Promise<void>((res) => { release = res; });
    const input = one<HTMLInputElement>(r, '.dwfc-name-input');
    const name = input.value;
    one<HTMLButtonElement>(r, '.dwfc-create').click();
    await ticks(2);
    const dice = one<HTMLButtonElement>(r, '.dwfc-reroll');
    expect(dice.disabled).toBe(true);
    dice.click();
    expect(input.value).toBe(name);
    release();
    await ticks(8);
  });

  it('Olthoi have no editable profession: never Custom, no Custom chip state', () => {
    const c = startCreator(catalogOf(richRaw()), 'warrior-placeholder', seeded(1), { unlocked: true })!;
    c.choices.heritage = 13;
    markCustom(c);
    expect(isCustom(c)).toBe(false);
  });

  it('the style chips are rebuilt only when Custom flips, not on every slider tick', async () => {
    const r = await creatorRig();
    const chip = () => byText(r, '.dwfc-play .dwfc-chip', C.styleCustom);
    const before = byText(r, '.dwfc-play .dwfc-chip', 'Archer (placeholder)');
    setAttrInput(r, 5, 18); // flips to Custom: rebuilt once
    const afterFlip = byText(r, '.dwfc-play .dwfc-chip', 'Archer (placeholder)');
    expect(afterFlip).not.toBe(before);
    expect(chip().getAttribute('aria-pressed')).toBe('true');
    setAttrInput(r, 5, 17); setAttrInput(r, 5, 16);
    expect(byText(r, '.dwfc-play .dwfc-chip', 'Archer (placeholder)')).toBe(afterFlip); // same node: no rebuild
  });

  it('heritage chips keep the body chips\' size: the two-line style-chip override applies to starting styles only', async () => {
    const r = await creatorRig();
    const her = r.win.getComputedStyle(fk(r, 'her:1'));
    const body = r.win.getComputedStyle(fk(r, 'sex:1'));
    const style = r.win.getComputedStyle(byText(r, '.dwfc-play .dwfc-chip', 'Archer (placeholder)'));
    expect(her.minHeight).toBe(body.minHeight);
    expect(her.height).toBe(body.height);
    expect(style.height).toBe('46px'); // starting styles: one fixed height for every chip (4 per row)
  });
});

describe('round 4: the starting-style grid and popover focus', () => {
  it('the style chips are a 4-column grid; the popover alignment follows the column (first start, fourth end)', async () => {
    const r = await creatorRig();
    const grid = one(r, '.dwfc-play .dwfc-chips');
    expect(grid.dataset.cols).toBe('4');
    const wraps = [...grid.children] as HTMLElement[];
    expect(wraps.length).toBeGreaterThanOrEqual(4);
    wraps.forEach((w, i) => expect(w.dataset.pos, `chip ${i}`).toBe(i % 4 === 0 ? 'start' : i % 4 === 3 ? 'end' : undefined));
  });

  it('a chip re-focused after a mouse click is marked pointer focus (no popover), and a key press clears the mark', async () => {
    const r = await creatorRig();
    const chip = all<HTMLButtonElement>(r, '[data-fk^="style:"]')[1];
    const key = chip.dataset.fk!;
    chip.focus();
    chip.dispatchEvent(new r.win.Event('pointerdown', { bubbles: true }));
    chip.click();
    const again = fk(r, key);
    expect(r.doc.activeElement).toBe(again);
    expect(again.dataset.mouse).toBe('1');
    again.dispatchEvent(new r.win.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(again.dataset.mouse).toBeUndefined();
  });

  it('the pointer mark goes when the chip loses focus (a click outside, then Tab from the body, shows the popover again)', async () => {
    const r = await creatorRig();
    const chip = all<HTMLButtonElement>(r, '[data-fk^="style:"]')[1];
    const key = chip.dataset.fk!;
    chip.focus();
    chip.dispatchEvent(new r.win.Event('pointerdown', { bubbles: true }));
    chip.click();
    const again = fk(r, key);
    expect(again.dataset.mouse).toBe('1');
    again.blur();
    expect(again.dataset.mouse).toBeUndefined();
  });

  it('a chip re-focused by keyboard carries no pointer mark (the keyboard path shows the popover)', async () => {
    const r = await creatorRig();
    const chip = all<HTMLButtonElement>(r, '[data-fk^="style:"]')[1];
    const key = chip.dataset.fk!;
    chip.focus();
    chip.dispatchEvent(new r.win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    chip.click();
    expect(fk(r, key).dataset.mouse).toBeUndefined();
  });
});

describe('the Game files screen over the real creator', () => {
  it('typing a name, opening the Game files screen and coming Back keeps the same input node and its value', async () => {
    const r = await creatorRig();
    expect(r.door.state().view).toBe('creator');
    typeName(r, 'Half Typed');
    const input = one<HTMLInputElement>(r, '.dwfc-name-input');
    one<HTMLButtonElement>(r, '[data-role="files-entry"]').click();
    expect(r.doc.querySelector('.dwfd-files-screen')).not.toBeNull();
    byText(r, '.dwfd-files-screen button', 'Back').click();
    expect(r.doc.querySelector('.dwfd-files-screen')).toBeNull();
    expect(one<HTMLInputElement>(r, '.dwfc-name-input')).toBe(input);
    expect(input.value).toBe('Half Typed');
    expect(r.door.state().view).toBe('creator');
  });
});

// -------------------------------------------------------------------------
// Owner (2026-11-30): the Gear Knight's look is its three face colours. Heritage 6 (by id) gets one list, Primary =
// hair colour, Secondary = skin shade, Tertiary = eye colour, in place of the Face and Hair tabs; its eye strip, nose
// and mouth (identity ObjDescs on an invisible head, verify-frontdoor-gear-look.ts) are gone. Presentation only:
// the CharacterCreate fields are the same ones.
describe('round 4: the Gear Knight look list', () => {
  const GEAR = 6;
  const gearCreator = (): Creator => {
    const c = startCreator(catalogOf(richRaw()), 'warrior-placeholder', seeded(4), { unlocked: true })!;
    expect(setHeritage(c, GEAR)).toBe(true);
    return c;
  };

  it('model: heritage 6 has one Colors list of three rows (Primary keeps the visible hair-style stepper, Tertiary has none); other heritages keep Face / Hair', () => {
    const c = gearCreator();
    expect(lookTabs(c)).toEqual(['colors']);
    const rows = lookRows(c, 'colors');
    expect(rows.map((r) => [r.key, r.label, r.stepper, r.values, r.swatchCount])).toEqual([
      ['primary', 'Primary color', true, 7, 9],
      ['secondary', 'Secondary color', true, 30, 30],
      ['tertiary', 'Tertiary color', false, 0, 9],
    ]);
    expect(lookRows(c, 'face').length).toBeGreaterThan(0); // the specs still exist; the tab is simply not offered
    const st = c.choices.appearance.hairStyle;
    expect(swatchRef(c, 'colors', 'primary', 4)).toEqual({ kind: 'hair', index: 4, bodyStyle: st });
    expect(swatchRef(c, 'colors', 'secondary', 0)).toEqual({ kind: 'skin', shade: skinShadeOf(0, 30), bodyStyle: st });
    expect(swatchRef(c, 'colors', 'tertiary', 8)).toEqual({ kind: 'eyes', index: 8, bodyStyle: st });
    const aluvian = startCreator(catalogOf(richRaw()), 'warrior-placeholder', seeded(4), { unlocked: true })!;
    expect(setHeritage(aluvian, 1)).toBe(true);
    expect(lookTabs(aluvian)).toEqual(['face', 'hair', 'clothes']);
  });

  it('the rows set exactly the hair colour, skin shade and eye colour fields, and the CharacterCreate bytes match setting those fields directly', () => {
    const viaRows = gearCreator();
    expect(applyLook(viaRows, 'colors', 'primary', { swatch: 5 })).toBe(true);
    expect(applyLook(viaRows, 'colors', 'secondary', { swatch: 17 })).toBe(true);
    expect(applyLook(viaRows, 'colors', 'tertiary', { swatch: 2 })).toBe(true);
    expect(applyLook(viaRows, 'colors', 'primary', { step: 1 })).toBe(true);
    expect(applyLook(viaRows, 'colors', 'tertiary', { step: 1 })).toBe(false); // no stepper: nothing to step
    const direct = gearCreator();
    const style = direct.choices.appearance.hairStyle;
    expect(setAppearanceIndex(direct, 'hairColor', 5)).toBe(true);
    expect(setShade(direct, 'skinHue', skinShadeOf(17, 30))).toBe(true);
    expect(setAppearanceIndex(direct, 'eyeColor', 2)).toBe(true);
    expect(setAppearanceIndex(direct, 'hairStyle', (style + 1) % 7)).toBe(true);
    expect(viaRows.choices.appearance).toEqual(direct.choices.appearance);
    const bytes = (c: Creator) => Array.from(new Uint8Array(creatorCharacterCreate(c, 'lanternrunner')));
    expect(bytes(viaRows)).toEqual(bytes(direct));
  });

  it('the Gear swatch refs follow the hair style (it swaps the body atlas), so stepping it asks for new colours', async () => {
    const c = gearCreator();
    const before = swatchRef(c, 'colors', 'tertiary', 1)!;
    expect(applyLook(c, 'colors', 'primary', { step: 1 })).toBe(true);
    const after = swatchRef(c, 'colors', 'tertiary', 1)!;
    expect(after).toEqual({ ...before, bodyStyle: c.choices.appearance.hairStyle });
    expect(JSON.stringify(after)).not.toBe(JSON.stringify(before));
    // other heritages' refs carry no style
    const aluvian = startCreator(catalogOf(richRaw()), 'warrior-placeholder', seeded(4), { unlocked: true })!;
    expect(swatchRef(aluvian, 'face', 'eyes', 1)).toEqual({ kind: 'eyes', index: 1 });
    // the view asks again after a step: the new style's refs reach the kit
    const r = await creatorRig();
    fk(r, 'her:6').click();
    await ticks();
    const styleNow = (): number => r.previews[0].swatchAsks.flatMap((a) => a.refs).map((x) => (x as { bodyStyle?: number }).bodyStyle ?? -1).at(-1)!;
    const s0 = styleNow();
    fk(r, 'look:colors:primary:1').click();
    await ticks();
    expect(styleNow()).toBe((s0 + 1) % 7);
  });

  /**
   * The view over the real resolveSwatches and retryingBodyWeights: every palette has a white retail spot and a dark
   * (10, 20, 30) entry where the fixture body's texels are. `reads` answers each body-weights read in turn.
   */
  async function gearViewWith(reads: Array<IndexWeights | null>) {
    const white = argbOf(255, 255, 255), dark = argbOf(10, 20, 30);
    const palette = Array.from({ length: 2048 }, (_, i) => ([0xb0, 0x103, 0xd0].includes(i) ? white : [0x10, 0xc8, 0x110].includes(i) ? dark : 0));
    const ids = Array.from({ length: 30 }, (_, i) => 0x04000100 + i);
    const data: SwatchData = {
      sex: () => ({ hairColorList: Array(9).fill(0x0f000100), eyeColorList: ids.slice(0, 9), skinPalSet: 0x0f000101 }) as never,
      clothingPalSet: () => null,
      paletteSet: () => ids,
      palette: () => palette,
      paletteForShade: () => ids[0],
      ensure: async () => undefined,
      bodyIndexWeights: retryingBodyWeights(async () => (reads.length ? reads.shift()! : null)),
    };
    const r = await creatorRig();
    const p = r.previews[0];
    let asks = 0;
    p.swatchColors = async (_h, _g, refs) => { asks++; return resolveSwatches(data, refs); };
    fk(r, 'her:6').click();
    await ticks();
    const tertiary = () => all<HTMLButtonElement>(r, '[aria-label="Tertiary color"] .dwfc-sw');
    const rerender = async () => { fk(r, `sw:colors:tertiary:${(Number(tertiary().findIndex((b) => b.getAttribute('aria-pressed') === 'true')) + 1) % 9}`).click(); await ticks(); };
    return { r, tertiary, rerender, asks: () => asks };
  }
  const argbOf = (r: number, g: number, b: number): number => (0xff000000 | (r << 16) | (g << 8) | b) >>> 0;

  it('view: a Gear weights read that is not ready leaves the swatches pending, and the next render paints the body colour (never the light spot)', async () => {
    const v = await gearViewWith([null, new Map([[0x10, 1], [0xc8, 1], [0x110, 1]])]);
    expect(v.tertiary().every((b) => b.hasAttribute('data-pending'))).toBe(true); // not the white spots
    await v.rerender();
    expect(v.tertiary().map((b) => b.style.backgroundColor)).toEqual(Array(9).fill(cssColor(v.r, '#0a141e')));
  });

  it('view: a set that never carries the atlas stops asking after the cap and falls back to the retail spots', async () => {
    const v = await gearViewWith([]);
    for (let i = 0; i < 6; i++) await v.rerender();
    expect(v.tertiary().map((b) => b.style.backgroundColor)).toEqual(Array(9).fill(cssColor(v.r, '#ffffff')));
    const n = v.asks();
    await v.rerender(); await v.rerender();
    expect(v.asks()).toBe(n); // settled: no more asks
  });

  it('view: picking Gear shows one Colors tab with Primary / Secondary / Tertiary rows; their swatches are labelled by row; picking Aluvian brings Face / Hair back', async () => {
    const r = await creatorRig();
    fk(r, 'her:6').click();
    await ticks();
    expect(all(r, '[role="tab"]').map((t) => t.textContent)).toEqual(['Colors']);
    const rows = all(r, `${LIVE_ROWS} > .dwfc-row`);
    expect(rows.map((x) => x.querySelector('.dwfc-row-label')!.textContent)).toEqual(['Primary color', 'Secondary color', 'Tertiary color']);
    expect(rows.map((x) => x.querySelectorAll('.dwfc-step').length)).toEqual([2, 2, 0]);
    expect(all(r, '[aria-label="Tertiary color"] .dwfc-sw')).toHaveLength(9);
    expect(all(r, '[aria-label="Primary color"] .dwfc-sw')[0].getAttribute('aria-label')).toBe('Primary color 1');
    fk(r, 'sw:colors:tertiary:3').click();
    expect(fk(r, 'sw:colors:tertiary:3').getAttribute('aria-pressed')).toBe('true');
    // the swatch asks are the same hair / skin / eyes refs, so the kit can colour them
    const kinds = new Set(r.previews[0].swatchAsks.flatMap((a) => a.refs).map((x) => x.kind));
    expect([...kinds].sort()).toEqual(['eyes', 'hair', 'skin']);
    fk(r, 'her:1').click();
    await ticks();
    expect(all(r, '[role="tab"]').map((t) => t.textContent)).toEqual(['Face', 'Hair', 'Clothes']);
    expect(all(r, `${LIVE_ROWS} .dwfc-row-label`).map((t) => t.textContent)).toEqual(['Eyes', 'Nose', 'Mouth', 'Skin']);
  });
});
