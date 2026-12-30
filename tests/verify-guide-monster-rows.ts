import { describe, expect, it } from 'vitest';
import { VT_DAMAGE, VT_DEFAULT_MONSTER, VT_MONSTER_COLUMNS, type VtMonsterRow } from '@ac/shared';
import { GUIDE_TOPICS } from '../tools/ac-agent/hostedGuide.js';

/** The ac_guide routines topic explains the vtank.monsters rows; its example and letters must stay what the macro reads. */
describe('ac_guide routines: the per-monster rows', () => {
  const text = GUIDE_TOPICS.routines;
  it('gives an example row with the fields and values of a real one', () => {
    const row = JSON.parse(/\{"name":"Shadow Wraith".*?\}/.exec(text)![0]) as VtMonsterRow;
    expect(Object.keys(row).sort()).toEqual(Object.keys(VT_DEFAULT_MONSTER).sort());
    expect(row.on.every((c) => VT_MONSTER_COLUMNS.includes(c))).toBe(true);
    expect(row.on).toContain('V');
    expect(row.damage).toBe(VT_DAMAGE.Fire);
    expect(row.exVuln).toBe(VT_DAMAGE.None);
  });
  it('names the element numbers as the profile stores them', () => {
    for (const [n, el] of [[0, 'Pierce'], [1, 'Bludgeon'], [2, 'Slash'], [3, 'Acid'], [4, 'Lightning'], [5, 'Cold'], [6, 'Fire'], [8, 'Auto'], [98, 'None']] as const) {
      expect(VT_DAMAGE[el]).toBe(n);
      expect(text).toContain(`${n} ${el.toLowerCase()}`);
    }
  });
});
