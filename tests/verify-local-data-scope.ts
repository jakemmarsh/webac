/**
 * BUG.journal-saved-over-another-characters — the journal was read once per page, so a character entered after
 * another showed that one's pages and saved them over its own.
 * BUG.local-data-shared-across-worlds — browser-kept data was keyed by account and character only: the same names
 * on two worlds shared one copy.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadDomWindow, installDomGlobals, restoreDomGlobals } from './_harness/dom.js';
import { adoptScope, scopedAccount } from '../packages/renderer/src/session/CharacterScope.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const domWindow: any = await loadDomWindow({ innerWidth: 1024, innerHeight: 768 });
const DOM_GLOBALS = ['window', 'document', 'localStorage', 'HTMLElement', 'Node', 'Event', 'MouseEvent'] as const;

describe('what the browser keeps belongs to one character on one world', () => {
  const saved: Partial<Record<(typeof DOM_GLOBALS)[number], unknown>> = {};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let ui: any;
  beforeAll(async () => {
    installDomGlobals(domWindow, DOM_GLOBALS, saved);
    const { GameUI } = await import('../packages/renderer/src/ui/GameUI.js');
    ui = new GameUI(domWindow.document.body.appendChild(domWindow.document.createElement('div')));
  });
  afterAll(() => restoreDomGlobals(DOM_GLOBALS, saved));
  beforeEach(() => domWindow.localStorage.clear());

  const pages = (): string[] => { ui.loadJournalPages(); return ui.journalPages.map((p: { notes: string }) => p.notes); };
  const write = (notes: string): void => { ui.loadJournalPages(); ui.journalPages[0].notes = notes; ui.saveJournalPages(); };

  it('a character entered after another in the same page has its own journal, and saving it leaves the other alone', () => {
    ui.setChatHistoryScope('acct', 'Ann', 'w1');
    write('Ann\'s notes');
    ui.setChatHistoryScope('acct', 'Ben', 'w1');
    expect(pages()).toEqual(['']);
    write('Ben\'s notes');
    ui.setChatHistoryScope('acct', 'Ann', 'w1');
    expect(pages()).toEqual(['Ann\'s notes']);
    ui.setChatHistoryScope('acct', 'Ben', 'w1');
    expect(pages()).toEqual(['Ben\'s notes']);
  });

  it('the same account and character on two worlds share neither journal nor chat recall', () => {
    ui.setChatHistoryScope('acct', 'Ann', 'w1');
    write('first world');
    ui.pushChatHistory('hello w1');
    ui.setChatHistoryScope('acct', 'Ann', 'w2');
    expect(pages()).toEqual(['']);
    expect(ui.chatHistoryState.toArray()).toEqual([]);
    write('second world');
    ui.setChatHistoryScope('acct', 'Ann', 'w1');
    expect(pages()).toEqual(['first world']);
    expect(ui.chatHistoryState.toArray()).toEqual(['hello w1']);
  });

  it('what was kept before this change is still there, on the first login to each world', () => {
    ui.setChatHistoryScope('acct', 'Ann');
    write('from before');
    ui.setChatHistoryScope('acct', 'Ann', 'w1');
    expect(pages()).toEqual(['from before']);
    write('changed since');
    ui.setChatHistoryScope('acct', 'Ann', 'w1');
    expect(pages()).toEqual(['changed since']); // the old copy never comes back over newer notes
    ui.setChatHistoryScope('acct', 'Ann', 'w2');
    expect(pages()).toEqual(['from before']);
  });

  it('adoptScope copies every kind of key of that character only, the chat windows\' recall included', () => {
    const ls = domWindow.localStorage as Storage;
    for (const k of ['ac_panel_pos_v2:a:Ann', 'ac_floaty_windows_v1:a:Ann', 'ac_floaty_chat_v1:a:Ann', 'ac_chat_history_v1:a:Ann:w2', 'ac_journal_v1:a:Anna', 'ac_journal_v1:aa:Ann', 'ac_options_settings_v1', 'other:a:Ann']) ls.setItem(k, k);
    const before = ls.length;
    adoptScope(ls, 'a:Ann', `${scopedAccount('a', 'host/?x=1')}:Ann`);
    for (const k of ['ac_panel_pos_v2', 'ac_floaty_windows_v1', 'ac_floaty_chat_v1']) expect(ls.getItem(`${k}:host/?x=1|a:Ann`)).toBe(`${k}:a:Ann`);
    expect(ls.getItem('ac_chat_history_v1:host/?x=1|a:Ann:w2')).toBe('ac_chat_history_v1:a:Ann:w2');
    expect(ls.length).toBe(before + 4);
  });

  it('blocked storage never stops an entry', () => {
    const blocked = { get length(): number { throw new Error('blocked'); }, key: () => null, getItem: () => null, setItem: () => {} };
    expect(() => adoptScope(blocked, 'a:Ann', 'w|a:Ann')).not.toThrow();
  });
});
