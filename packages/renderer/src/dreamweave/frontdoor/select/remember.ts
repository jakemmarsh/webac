/**
 * The last character played, per account, kept in this browser's localStorage (the account record in
 * accountStore.ts has no field for it and its format stays as it is). Every access is guarded: a blocked or full
 * storage just means nothing is remembered.
 */
export interface SelectionMemory {
  get(username: string): number | null;
  set(username: string, guid: number): void;
}

const KEY_PREFIX = 'dreamweave.frontdoor.lastcharacter.v1:';

export function localSelectionMemory(win: Window | null | undefined): SelectionMemory {
  const store = (): Storage | null => { try { return win?.localStorage ?? null; } catch { return null; } };
  return {
    get(username) {
      try {
        const raw = store()?.getItem(KEY_PREFIX + username);
        if (raw == null) return null;
        const n = Number(raw);
        return Number.isInteger(n) && n >= 0 && n <= 0xFFFFFFFF ? n : null;
      } catch { return null; }
    },
    set(username, guid) { try { store()?.setItem(KEY_PREFIX + username, String(guid)); } catch { /* storage blocked or full */ } },
  };
}
