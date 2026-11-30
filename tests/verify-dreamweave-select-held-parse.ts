/**
 * DreamWeave character-select: look.held (held items on the select doll), the summaries contract v1's additive optional
 * field (ACE Docs/WebClient/character-summaries-v1.md). Absent stays absent; anything malformed becomes [] and never
 * voids the look or the summary.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { HELD_MAX_ITEMS, HELD_MAX_LIST, parseHeld, parseSummariesJson, type CharacterSummary } from '../packages/renderer/src/dreamweave/select/summaries.js';

const GOLDEN = readFileSync(resolve(__dirname, 'fixtures/dreamweave-character-summaries-v1-golden.json'), 'utf8');

const SWORD = {
  loc: 1, placement: 1, setup: 0x02000a1b, scale: 1.2, palette: 0x0400007e,
  sub_palettes: [{ id: 0x04000bef, offset: 0, length: 24 }],
  texture_changes: [{ part: 0, old: 0x05000001, new: 0x05000002 }],
  anim_parts: [{ part: 0, model: 0x01000123 }],
};
const SHIELD = { loc: 8, placement: 3, setup: 0x02000b00, scale: 1, palette: 0, sub_palettes: [], texture_changes: [], anim_parts: [] };

/** The golden answer with the first character's look carrying `held` (raw JSON value; undefined = no key). */
function withHeld(held: unknown): CharacterSummary {
  const root = JSON.parse(GOLDEN) as { characters: Array<Record<string, unknown> & { look: Record<string, unknown> }> };
  if (held !== undefined) root.characters[0]!.look.held = held;
  const r = parseSummariesJson(JSON.stringify(root));
  if (!r.ok) throw new Error(`expected ok, got ${r.error.reason}`);
  const c = r.summaries.characters.find((x) => x.guid === root.characters[0]!.guid as number);
  if (!c) throw new Error('the character was dropped');
  return c;
}

/**
 * ACE's exact emitted tail for a one-character answer holding two items: the expectedTail of
 * CharacterSummaryHeldTests.Held_IsEmittedLastInsideLook_WithTheContractFieldOrder (ACE branch feat/web-held-snapshot),
 * copied byte for byte. The fixture dreamweave-character-summaries-v1-held-golden.json is the v1 golden with that
 * `held` spliced into its first character's look (the second character, look null, unchanged).
 */
const ACE_HELD_TAIL =
  '"anim_parts":[{"part":16,"model":16779964}],'
  + '"held":['
  + '{"loc":1,"placement":2,"setup":33554448,"scale":1,"palette":0,"sub_palettes":[],"texture_changes":[{"part":0,"old":83886371,"new":83887190}],"anim_parts":[]},'
  + '{"loc":3,"placement":9,"setup":33554464,"scale":1.2,"palette":67108990,"sub_palettes":[{"id":67113524,"offset":0,"length":24},{"id":67131000,"offset":24,"length":8}],"texture_changes":[{"part":0,"old":83886371,"new":83887190}],"anim_parts":[{"part":16,"model":16779964}]}'
  + ']}}]}';
const HELD_GOLDEN_BYTES = readFileSync(resolve(__dirname, 'fixtures/dreamweave-character-summaries-v1-held-golden.json'));

describe('ACE golden with held', () => {
  it('the fixture is the v1 golden with ACE\'s exact held bytes spliced into the first look (length + sha256)', () => {
    const text = HELD_GOLDEN_BYTES.toString('utf8');
    expect(HELD_GOLDEN_BYTES.length).toBe(1177);
    expect(createHash('sha256').update(HELD_GOLDEN_BYTES).digest('hex')).toBe('cad201a7313285f2cbfa1084859366723b6165afc9441aec803f191cfa000b29');
    // Through the first character's close: ACE's tail minus the answer's own `]}`.
    const throughCharacter = ACE_HELD_TAIL.slice(0, -2);
    expect(text.split(throughCharacter)).toHaveLength(2);
    // Removing `held` gives the v1 golden back byte for byte.
    const heldPart = ACE_HELD_TAIL.slice(ACE_HELD_TAIL.indexOf(',"held":'), -4);
    expect(text.replace(heldPart, '')).toBe(GOLDEN);
  });

  it('parses: two items, every field, in the contract\'s field order, scales [1, 1.2]; the rest of the answer as v1', () => {
    const r = parseSummariesJson(HELD_GOLDEN_BYTES.toString('utf8'));
    if (!r.ok) throw new Error(r.error.reason);
    const v1 = parseSummariesJson(GOLDEN);
    if (!v1.ok) throw new Error(v1.error.reason);
    const c = r.summaries.characters.find((x) => x.guid === 1342177281)!;
    const held = c.look!.held!;
    expect(held).toEqual([
      { loc: 1, placement: 2, setup: 33554448, scale: 1, palette: 0, sub_palettes: [], texture_changes: [{ part: 0, old: 83886371, new: 83887190 }], anim_parts: [] },
      { loc: 3, placement: 9, setup: 33554464, scale: 1.2, palette: 67108990,
        sub_palettes: [{ id: 67113524, offset: 0, length: 24 }, { id: 67131000, offset: 24, length: 8 }],
        texture_changes: [{ part: 0, old: 83886371, new: 83887190 }], anim_parts: [{ part: 16, model: 16779964 }] },
    ]);
    expect(held.map((h) => h.scale)).toEqual([1, 1.2]);
    for (const h of held) expect(Object.keys(h)).toEqual(['loc', 'placement', 'setup', 'scale', 'palette', 'sub_palettes', 'texture_changes', 'anim_parts']);
    const { held: _h, ...look } = c.look!;
    expect(look).toEqual(v1.summaries.characters.find((x) => x.guid === 1342177281)!.look);
    expect(r.summaries.characters.map((x) => x.name)).toEqual(v1.summaries.characters.map((x) => x.name));
  });
});

describe('look.held', () => {
  it('valid: every field of every entry, in order', () => {
    const c = withHeld([SWORD, SHIELD]);
    expect(c.look?.held).toEqual([SWORD, SHIELD]);
    // The rest of the look is untouched.
    expect(c.look?.setup).toBe(withHeld(undefined).look?.setup);
  });

  it('absent: no held key at all (the golden answer parses exactly as before)', () => {
    const c = withHeld(undefined);
    expect(c.look).not.toBeNull();
    expect('held' in c.look!).toBe(false);
    expect(parseHeld(undefined)).toBeUndefined();
  });

  it('an empty list and exactly HELD_MAX_ITEMS entries are kept', () => {
    expect(withHeld([]).look?.held).toEqual([]);
    const four = [SWORD, SHIELD, { ...SWORD, loc: 2 }, { ...SHIELD, loc: 9 }];
    expect(HELD_MAX_ITEMS).toBe(4);
    expect(withHeld(four).look?.held).toEqual(four);
  });

  it('malformed variants become [] and the look and summary survive', () => {
    const over = (n: number) => Array.from({ length: n }, (_, i) => ({ part: i, model: 0x01000001 }));
    const variants: Array<[string, unknown]> = [
      ['not an array', { 0: SWORD }],
      ['a string', 'sword'],
      ['null', null],
      ['a number', 7],
      [`more than ${HELD_MAX_ITEMS}`, [SWORD, SHIELD, SWORD, SHIELD, SWORD]],
      ['an entry that is not an object', [SWORD, 'x']],
      ['an entry that is null', [null]],
      ['loc missing', [{ ...SWORD, loc: undefined }]],
      ['loc negative', [{ ...SWORD, loc: -1 }]],
      ['placement fractional', [{ ...SWORD, placement: 1.5 }]],
      ['setup over u32', [{ ...SWORD, setup: 0x1_0000_0000 }]],
      ['palette a string', [{ ...SWORD, palette: '0x0400007e' }]],
      ['scale 0', [{ ...SWORD, scale: 0 }]],
      ['scale negative', [{ ...SWORD, scale: -1 }]],
      ['scale null', [{ ...SWORD, scale: null }]],
      ['scale a string', [{ ...SWORD, scale: '1' }]],
      ['scale missing', [{ ...SWORD, scale: undefined }]],
      ['sub_palettes not a list', [{ ...SWORD, sub_palettes: {} }]],
      ['a bad sub_palette', [{ ...SWORD, sub_palettes: [{ id: 1, offset: 'a', length: 2 }] }]],
      ['a bad texture_change', [{ ...SWORD, texture_changes: [{ part: 0, old: 1 }] }]],
      ['a bad anim_part', [{ ...SWORD, anim_parts: [null] }]],
      [`anim_parts over ${HELD_MAX_LIST}`, [{ ...SWORD, anim_parts: over(HELD_MAX_LIST + 1) }]],
      [`texture_changes over ${HELD_MAX_LIST}`, [{ ...SWORD, texture_changes: Array.from({ length: HELD_MAX_LIST + 1 }, () => ({ part: 0, old: 1, new: 2 })) }]],
      ['one bad entry among good ones', [SWORD, { ...SHIELD, setup: -5 }]],
    ];
    const base = withHeld(undefined);
    for (const [name, held] of variants) {
      const c = withHeld(held);
      expect(c.look?.held, name).toEqual([]);
      const { held: _h, ...rest } = c.look!;
      expect(rest, name).toEqual(base.look);
      expect(c.name, name).toBe(base.name);
    }
  });

  it(`a list of exactly ${HELD_MAX_LIST} entries is kept`, () => {
    const anim_parts = Array.from({ length: HELD_MAX_LIST }, (_, i) => ({ part: i, model: 0x01000001 + i }));
    expect(withHeld([{ ...SWORD, anim_parts }]).look?.held?.[0]?.anim_parts).toHaveLength(HELD_MAX_LIST);
  });

  it('unknown keys in an entry are ignored, not carried', () => {
    expect(withHeld([{ ...SWORD, extra: 1 }]).look?.held).toEqual([SWORD]);
  });
});
