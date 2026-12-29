/**
 * ScreenLayout: the `@saveui` / `@loadui` / `@saveautoui` / `@loadautoui`
 * layout files (gmGamePlayUI::SaveScreenLayout @ 004ead50, LoadScreenLayout
 * @ 004ea8f0, CreateScreenLayoutPath @ 004ea690).
 *
 * Retail writes a text file of 16 lines, one per window:
 *   "<CHAT> X:%d Y: %d W: %d H: %d\n"   (the brackets are in the file)
 * and loads it by resizing, then moving, each tagged window. A page has no
 * files, so each one is a localStorage entry holding the same text. The key
 * prefix is new: the `ac_ui_state[:name]` values older builds wrote for
 * these commands hold open panels as JSON, and are never read here.
 */

/** The 3D view (SmartBox). Its line is written, and skipped on load: ours always fills the browser window. */
export const SMARTBOX_TAG = 'SBOX';

/** Retail's tags in file order, with the WindowID each one's options are stored under. */
export const LAYOUT_TAGS: ReadonlyArray<{ tag: string; windowId: number | null }> = [
  { tag: SMARTBOX_TAG, windowId: null }, // 0x1000049a
  { tag: 'CHAT', windowId: 8 },   // 0x10000601 main chat
  { tag: 'FCH1', windowId: 2 },   // 0x10000505
  { tag: 'FCH2', windowId: 3 },   // 0x1000050e
  { tag: 'FCH3', windowId: 4 },   // 0x1000050f
  { tag: 'FCH4', windowId: 5 },   // 0x10000510
  { tag: 'EXAM', windowId: 7 },   // 0x100005f7 examine
  { tag: 'VITS', windowId: 11 },  // 0x100005fa stacked vitals
  { tag: 'SVIT', windowId: 17 },  // 0x100006d5 side-by-side vitals
  { tag: 'ENVP', windowId: 6 },   // 0x100005fd vendor / trade / container dock
  { tag: 'PANS', windowId: 9 },   // 0x100005ff panels
  { tag: 'TBAR', windowId: 10 },  // 0x10000603 toolbar
  { tag: 'INDI', windowId: 12 },  // 0x10000611 indicators
  { tag: 'PBAR', windowId: 13 },  // 0x10000613 power bar
  { tag: 'COMB', windowId: 15 },  // 0x100006b5 combat
  { tag: 'RADA', windowId: 14 },  // 0x100006d2 radar
];

export interface LayoutRect { x: number; y: number; w: number; h: number }

/** The file's text; a tag `rects` has no entry for is left out. */
export function formatScreenLayout(rects: ReadonlyMap<string, LayoutRect>): string {
  let out = '';
  for (const { tag } of LAYOUT_TAGS) {
    const r = rects.get(tag);
    if (r) out += `<${tag}> X:${Math.round(r.x)} Y: ${Math.round(r.y)} W: ${Math.round(r.w)} H: ${Math.round(r.h)}\n`;
  }
  return out;
}

/** The windows a file places, by tag. Unknown tags and lines that do not parse are skipped. */
export function parseScreenLayout(text: string): Map<string, LayoutRect> {
  const known = new Set(LAYOUT_TAGS.map((t) => t.tag));
  const out = new Map<string, LayoutRect>();
  for (const line of text.split('\n')) {
    const m = /^\s*<(\w+)>\s+X:\s*(-?\d{1,9})\s+Y:\s*(-?\d{1,9})\s+W:\s*(\d{1,9})\s+H:\s*(\d{1,9})/.exec(line);
    if (m && known.has(m[1])) out.set(m[1], { x: +m[2], y: +m[3], w: +m[4], h: +m[5] });
  }
  return out;
}

/** The layout name `@saveautoui` / `@loadautoui` pass, and the one every login looks for. */
export const AUTO_LAYOUT_NAME = '#auto';

const STORAGE_PREFIX = 'ac_ui_layout_v1:';

/**
 * CreateScreenLayoutPath @ 004ea690: "" is UI-Default, "#auto" is
 * UI-<world>-<character>-<W>-<H>, anything else the name itself (so
 * `@saveui UI-Default` writes the unnamed file). Lower case, as Windows file
 * names ignore it.
 *
 * W x H is the display mode in retail, and the file is re-read when it
 * changes. A browser window's size changes with every drag of its corner, so
 * ours is the monitor's resolution (`screen`): one layout per monitor.
 */
export function screenLayoutKey(
  name: string, who: { world: string; character: string }, screen: { width: number; height: number },
): string {
  const file = name === '' ? 'UI-Default'
    : name === AUTO_LAYOUT_NAME ? `UI-${who.world}-${who.character}-${screen.width}-${screen.height}`
    : name;
  return STORAGE_PREFIX + file.toLowerCase();
}
