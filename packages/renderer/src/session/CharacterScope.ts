/**
 * CharacterScope — whose browser-kept data this is: world, account and
 * character (journal pages, chat recall, window and panel places).
 *
 * BUG.local-data-shared-across-worlds (2026-12-29): the scope was
 * account:character, so the same names on two worlds shared one copy and a save
 * on one replaced the other's. Retail's journal file is named from the
 * character and a second name the client holds (gmJournalUI::CreateJournalPath @ 00496660).
 */
type ScopeStorage = Pick<Storage, 'getItem' | 'setItem' | 'key' | 'length'>;

/** The account half of a scope: with the world (chargenWorldKey), or as before where none is known. */
export function scopedAccount(accountName: string, world: string): string {
  return world ? `${world}|${accountName}` : accountName;
}

/**
 * Data kept under the scope without a world (`from`), copied to this world's
 * (`to`) where it has none yet, so nothing kept before is lost. The old copy
 * stays: which world it came from is not known. Never throws.
 */
export function adoptScope(storage: ScopeStorage | null, from: string, to: string): void {
  if (!storage || from === to) return;
  try {
    const keys = Array.from({ length: storage.length }, (_, i) => storage.key(i) ?? '');
    for (const key of keys) {
      // "<name>:<scope>" or "<name>:<scope>:w<window>" (the chat windows' recall).
      const m = /^(ac_\w+):(.*?)(:w\d+)?$/.exec(key);
      if (!m || m[2] !== from) continue;
      const own = `${m[1]}:${to}${m[3] ?? ''}`;
      if (storage.getItem(own) === null) storage.setItem(own, storage.getItem(key)!);
    }
  } catch { /* storage off or full: this world starts empty */ }
}
