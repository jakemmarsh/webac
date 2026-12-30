/**
 * validateName: what FINISH may send as a character's name.
 *
 * BUG.chargen-refuses-apostrophe (2026-12-29): FINISH applied the DAT's
 * NameFilterTable (FAITHFUL.178), whose list of extra characters is EMPTY, so
 * every name with an apostrophe or hyphen was refused in every era. These tests
 * had assumed "'-" there and never read the DAT. The retail client loads that
 * table and nothing reads it (only Serialize touches its fields); its name box
 * takes letters, apostrophe, space and hyphen (NameInputFilter @ 004663b0).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync } from 'node:fs';
import { CreateResult, validateName } from '@ac/shared';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { NameFilterTable } from '../packages/dat-parser/src/file-types/NameFilterTable.js';
import { TabooTable } from '../packages/dat-parser/src/file-types/TabooTable.js';
import { nameInputAllowed } from '../packages/renderer/src/ui/ChargenSummary.js';

const ok = (n: string, taboo: ((s: string) => boolean) | null = null): boolean => validateName(n, taboo) === CreateResult.Success;

describe('validateName', () => {
  it.each(["Testra'a Quill", "Dra'ven", 'Zhan-Ri', "Kael'thas-Vorn Mox", 'Aaron Glenn', 'X'])('takes %s', (n) => expect(ok(n)).toBe(true));
  it.each(['Ayaeia', 'Xtrhan', 'Brrrok', 'Mrbgxyz'])("does not judge letters as the unread NameFilterTable would: %s", (n) => expect(ok(n)).toBe(true));
  it.each(['', '   ', ' Aaron', 'Aaron ', 'A'.repeat(33), 'Aaron2', 'Aaron!', 'Name ]Brenna Qaeol'])('refuses %j', (n) => expect(ok(n)).toBe(false));
  it('32 characters fit', () => expect(ok('A'.repeat(32))).toBe(true));
  it('refuses a banned word', () => {
    const banned = (s: string): boolean => s.toLowerCase() === 'fubar';
    expect(ok('Fubar', banned)).toBe(false);
    expect(ok('Alice', banned)).toBe(true);
  });
  it('takes every ASCII character the name box takes, and no other', () => {
    for (let c = 0x20; c < 0x7f; c++) {
      const ch = String.fromCharCode(c);
      expect(ok(`A${ch}b`), ch).toBe(nameInputAllowed(ch));
    }
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal))("the end-of-retail DAT's own tables", () => {
  let filter: NameFilterTable;
  let taboo: TabooTable;
  beforeAll(() => {
    filter = NameFilterTable.read(openDat(DAT_PATHS.portal).getReader(0x0e000020));
    taboo = TabooTable.read(openDat(DAT_PATHS.portal).getReader(0x0e00001e));
  });
  it('the NameFilterTable lists no extra characters: applied, it refuses every apostrophe and hyphen', () => {
    expect(filter.languageData.get(1)?.extraAllowedCharacters).toBe('');
  });
  it("the banned words leave ordinary names alone and refuse one of their own", () => {
    const check = (s: string): boolean => taboo.containsBadWord(s);
    for (const n of ["Testra'a Quill", 'Zhan-Ri', 'Borrim Vale']) expect(ok(n, check), n).toBe(true);
    const word = [...taboo.entries.values()][0].bannedPatterns.map((p) => p.replace(/\*/g, '')).find((p) => /^[a-z]+$/.test(p)) as string;
    expect(ok(word, check)).toBe(false);
  });
});
