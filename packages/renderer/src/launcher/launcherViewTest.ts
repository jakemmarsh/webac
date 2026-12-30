/**
 * UX.launcher-simple-select — the informal A/B test of the launcher's short
 * "where to play" view (featuredWorlds.ts).
 *
 * Only a browser that has never logged in here takes part. On its first
 * launcher with a long directory it is put in one of two groups at random
 * and stays there: `short` opens on the short view, `full` on the whole
 * directory as before. A browser with a remembered login or a favourite is
 * a returning player: no group, and the launcher it already knows.
 *
 * The group rides the page's reports as `lv` (PreworldReporter), so the
 * share of each group that goes on to try a server can be read from the
 * bridge log (tools/player-traffic.py `launcherTest`). No identifier is
 * added: the report says only which of the two screens was shown.
 */
export type LauncherViewGroup = 'short' | 'full';

export const LAUNCHER_VIEW_GROUP_KEY = 'acjs.launcher.viewGroup.v1';

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

/**
 * This browser's group: the stored one, else a new 50/50 draw for a
 * first-time browser (stored), else null. Without storage (private mode
 * that refuses it) a first-time browser still gets a draw for this page.
 */
export function launcherViewGroup(storage: StorageLike | null, returning: boolean, random: () => number = Math.random): LauncherViewGroup | null {
  try {
    const v = storage?.getItem(LAUNCHER_VIEW_GROUP_KEY);
    if (v === 'short' || v === 'full') return v;
  } catch { /* fall through to the draw */ }
  if (returning) return null;
  const group: LauncherViewGroup = random() < 0.5 ? 'short' : 'full';
  try { storage?.setItem(LAUNCHER_VIEW_GROUP_KEY, group); } catch { /* the group lasts the page */ }
  return group;
}

/** What the reports carry: the group, or `short-all` once a short-group visitor opened the whole directory. */
export type LauncherViewToken = 'short' | 'full' | 'short-all';
export const LAUNCHER_VIEW_TOKENS: readonly LauncherViewToken[] = ['short', 'full', 'short-all'];
