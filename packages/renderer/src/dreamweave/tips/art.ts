/**
 * DreamWeave tutorial tips: the illustrations. Small inline SVG pictures (keyboard clusters, the mouse, the number pad,
 * the radar) drawn by the client, so nothing is downloaded and nothing is hosted.
 *
 * Every key on a picture comes from the player's CURRENT key bindings (`KeyLookup`), never from a hard-coded letter,
 * so a picture cannot disagree with the controls: a player who moved "Move Forward" to another key sees that key in
 * the forward slot. The slots themselves are fixed by the action, laid out as the retail default cluster.
 */
import { retailKeyLabel } from '../../input/KeyNames.js';
import { baseOfCode } from '../../input/MouseControls.js';
import { RADAR_RGBA, type RadarRGBA } from '../../ui/RadarBlips.js';

export type ArtKind = 'move' | 'camera' | 'chat' | 'radar';

/** Every code bound to a command (KeybindRegistry.getMappings, nulls dropped). */
export type KeyLookup = (actionId: number) => readonly string[];

/** Command ids (ActionMap, see input/KeybindDefaults.generated.ts). */
export const ACTION = {
  forward: 0x29, backward: 0x2a, stop: 0x2b, strafeRight: 0x2c, strafeLeft: 0x2d,
  turnRight: 0x2e, turnLeft: 0x2f, autorun: 0x30,
  camLeft: 0x35, camRight: 0x36, camUp: 0x37, camDown: 0x38, camDefault: 0x39, camOverhead: 0x3b,
  mouselook: 0x3d, chat: 0x10000023, examine: 0x1000002b, use: 0x10000025,
} as const;

const C = {
  cap: '#1b2a45', capEdge: '#3a5283', capText: '#edf0f6',
  hot: '#3a2f17', hotEdge: '#e3b660', hotText: '#f2cd7f',
  dim: '#141f33', dimEdge: '#26365a', dimText: '#5d6b85',
  caption: '#a7b2c6', line: '#3a5283',
} as const;

export function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * The label to draw for a command: its first plain keyboard binding (no modifier, not a mouse button), else its first
 * binding of any kind, else '?' (unbound).
 */
export function keyLabel(keys: KeyLookup, actionId: number): string {
  const codes = keys(actionId);
  const plain = codes.find((c) => !c.includes('+') && !c.startsWith('Mouse'));
  return retailKeyLabel(plain ?? codes[0] ?? null) || '?';
}

/** The code of a command's first plain binding, or null. */
function plainCode(keys: KeyLookup, actionId: number): string | null {
  return keys(actionId).find((c) => !c.includes('+')) ?? null;
}

// 16 x 16 action icons, stroked in the cap's text colour.
export const ICON_PATH: Record<string, string> = {
  up: 'M8 13V3M4 7l4-4 4 4',
  down: 'M8 3v10M4 9l4 4 4-4',
  left: 'M13 8H3M7 4 3 8l4 4',
  right: 'M3 8h10M9 4l4 4-4 4',
  turnLeft: 'M12 12.5A5 5 0 1 0 4.5 6M4.5 2v4h4',
  turnRight: 'M4 12.5A5 5 0 1 1 11.5 6M11.5 2v4h-4',
  stop: 'M4.5 4.5h7v7h-7z',
  autorun: 'M4 8.5 8 4.5l4 4M4 12.5l4-4 4 4',
  overhead: 'M2 8s2.5-4 6-4 6 4 6 4-2.5 4-6 4-6-4-6-4zM8 6.2a1.8 1.8 0 1 0 0 3.6 1.8 1.8 0 0 0 0-3.6',
  reset: 'M3.5 8a4.5 4.5 0 1 0 1.3-3.2M3 2.5v3h3',
  enter: 'M13 3v5H4M7 5 4 8l3 3',
  examine: 'M7 2.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9zM10.3 10.3 13.5 13.5',
  use: 'M8 2.5a5.5 5.5 0 1 1 0 11 5.5 5.5 0 0 1 0-11zM6.6 5.6l3.8 2.4-3.8 2.4z',
};

export interface Cap { x: number; y: number; w: number; h: number; label: string; icon?: string; tone?: 'hot' | 'dim' | 'cap'; size?: number }

export function cap(k: Cap): string {
  const tone = k.tone ?? 'cap';
  const fill = tone === 'hot' ? C.hot : tone === 'dim' ? C.dim : C.cap;
  const edge = tone === 'hot' ? C.hotEdge : tone === 'dim' ? C.dimEdge : C.capEdge;
  const text = tone === 'hot' ? C.hotText : tone === 'dim' ? C.dimText : C.capText;
  const size = k.size ?? 13;
  const parts = [
    `<rect x="${k.x + 0.5}" y="${k.y + 0.5}" width="${k.w - 1}" height="${k.h - 1}" rx="6" fill="${fill}" stroke="${edge}"/>`,
    // The cap's lower lip, a darker band, so it reads as a key and not a button.
    `<path d="M${k.x + 1} ${k.y + k.h - 5}h${k.w - 2}" stroke="${edge}" stroke-opacity=".5"/>`,
  ];
  if (k.icon) {
    parts.push(`<text x="${k.x + 7}" y="${k.y + 5 + size}" font-size="${size}" font-weight="700" fill="${text}">${esc(k.label)}</text>`);
    const s = 16;
    parts.push(`<path transform="translate(${k.x + k.w - s - 5} ${k.y + k.h - s - 7})" d="${ICON_PATH[k.icon]}" fill="none" stroke="${text}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>`);
  } else {
    parts.push(`<text x="${k.x + k.w / 2}" y="${k.y + k.h / 2 + size / 2 - 2}" font-size="${size}" font-weight="700" fill="${text}" text-anchor="middle">${esc(k.label)}</text>`);
  }
  return parts.join('');
}

export function legendRow(x: number, y: number, key: string, what: string): string {
  return `<text x="${x}" y="${y}" font-size="12"><tspan font-weight="700" fill="${C.hotText}">${esc(key)}</tspan><tspan fill="${C.caption}" dx="6">${esc(what)}</tspan></text>`;
}

export function svg(w: number, h: number, body: string, label: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" class="dwtip-art-svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="${esc(label)}" font-family="Inter,system-ui,sans-serif">${body}</svg>`;
}

/** The movement cluster: autorun / forward over turn-left / stop / turn-right over strafe-left / back / strafe-right. */
function moveArt(keys: KeyLookup): string {
  // Examine and Use are not movement, but they sit beside it on the keyboard and are as common: the top row is
  // autorun / forward / examine / use, the retail default Q W E R.
  const s = 44; const g = 6; const ox = 2; const oy = 2;
  const slot = (col: number, row: number, id: number, icon: string, tone?: Cap['tone']): string =>
    cap({ x: ox + col * (s + g), y: oy + row * (s + g), w: s, h: s, label: keyLabel(keys, id), icon, tone });
  const grid = [
    slot(0, 0, ACTION.autorun, 'autorun', 'cap'),
    slot(1, 0, ACTION.forward, 'up', 'hot'),
    slot(2, 0, ACTION.examine, 'examine', 'hot'),
    slot(3, 0, ACTION.use, 'use', 'hot'),
    slot(0, 1, ACTION.turnLeft, 'turnLeft', 'hot'),
    slot(1, 1, ACTION.stop, 'stop', 'cap'),
    slot(2, 1, ACTION.turnRight, 'turnRight', 'hot'),
    slot(0, 2, ACTION.strafeLeft, 'left', 'cap'),
    slot(1, 2, ACTION.backward, 'down', 'hot'),
    slot(2, 2, ACTION.strafeRight, 'right', 'cap'),
  ].join('');
  const lx = ox + 4 * (s + g) + 8;
  const L = (id: number): string => keyLabel(keys, id);
  const rows = [
    [L(ACTION.forward), 'forward'],
    [L(ACTION.backward), 'back'],
    [`${L(ACTION.turnLeft)} ${L(ACTION.turnRight)}`, 'turn'],
    [`${L(ACTION.strafeLeft)} ${L(ACTION.strafeRight)}`, 'strafe'],
    [L(ACTION.stop), 'stop'],
    [L(ACTION.autorun), 'run on'],
    [L(ACTION.examine), 'examine'],
    [L(ACTION.use), 'use'],
  ];
  const legend = rows.map(([k, w], i) => legendRow(lx, 14 + i * 18.5, k, w)).join('');
  return svg(288, 3 * s + 2 * g + 6, grid + legend, 'Movement, examine and use keys');
}

/** A mouse with the mouselook button lit (Button 0 left, 1 right, 2 middle), beside the number pad's camera keys. */
function cameraArt(keys: KeyLookup): string {
  // The game accepts any control bound to Toggle Mouselook, modified or not: a modifier is stripped, buttons 0-2 are
  // drawn lit, and anything else (a side button, a key) is named in the caption with no button lit.
  const lookCodes = keys(ACTION.mouselook);
  const look = lookCodes.map(baseOfCode).find((c) => /^MouseButton[0-2]$/.test(c)) ?? null;
  const btn = look ? Number(look.slice(-1)) : -1;
  const caption = lookCodes.length === 0 ? 'unbound' : btn >= 0 ? 'hold' : `hold ${retailKeyLabel(lookCodes[0]) || '?'}`;
  const HEAD = 22; // the MOUSE / NUMBER PAD headers' band
  const mx = 4; const my = HEAD + 2; const mw = 52; const mh = 80;
  const hot = (on: boolean): string => (on ? `fill="${C.hot}" stroke="${C.hotEdge}"` : `fill="${C.cap}" stroke="${C.capEdge}"`);
  const mouse = [
    `<rect x="${mx}" y="${my}" width="${mw}" height="${mh}" rx="26" fill="${C.cap}" stroke="${C.capEdge}"/>`,
    // Left and right buttons: the top half, split down the middle.
    `<path d="M${mx + mw / 2} ${my} A26 26 0 0 0 ${mx} ${my + 26} V${my + 34} H${mx + mw / 2} Z" ${hot(btn === 0)}/>`,
    `<path d="M${mx + mw / 2} ${my} A26 26 0 0 1 ${mx + mw} ${my + 26} V${my + 34} H${mx + mw / 2} Z" ${hot(btn === 1)}/>`,
    `<rect x="${mx + mw / 2 - 5}" y="${my + 9}" width="10" height="20" rx="5" ${hot(btn === 2)} stroke-width="1.5"/>`,
    // A long caption ("hold Button 3") would overhang the left edge when centred: start it at the mouse edge instead.
    caption.length > 8
      ? `<text x="${mx}" y="${my + mh + 16}" font-size="11" fill="${C.caption}">${esc(caption)}</text>`
      : `<text x="${mx + mw / 2}" y="${my + mh + 16}" font-size="11" fill="${C.caption}" text-anchor="middle">${esc(caption)}</text>`,
  ].join('');

  // Number pad, physical layout: 7 8 9 / 4 5 6 / 1 2 3 / 0 (two wide) and the decimal point.
  const s = 26; const g = 4; const px = 76; const py = HEAD;
  const bound = new Map<string, { icon: string; tone: Cap['tone'] }>();
  const mark = (id: number, icon: string, tone: Cap['tone']): void => {
    const c = plainCode(keys, id);
    if (c && c.startsWith('Numpad')) bound.set(c, { icon, tone });
  };
  mark(ACTION.camUp, 'up', 'cap'); mark(ACTION.camDown, 'down', 'cap');
  mark(ACTION.camLeft, 'left', 'cap'); mark(ACTION.camRight, 'right', 'cap');
  mark(ACTION.camOverhead, 'overhead', 'cap'); mark(ACTION.camDefault, 'reset', 'hot');
  const pad: string[] = [];
  const key = (code: string, label: string, col: number, row: number, wide = false): void => {
    const b = bound.get(code);
    const x = px + col * (s + g); const y = py + row * (s + g); const w = wide ? 2 * s + g : s;
    if (!b) { pad.push(cap({ x, y, w, h: s, label, tone: 'dim', size: 11 })); return; }
    const fill = b.tone === 'hot' ? C.hot : C.cap; const edge = b.tone === 'hot' ? C.hotEdge : C.capEdge;
    const text = b.tone === 'hot' ? C.hotText : C.capText;
    pad.push(`<rect x="${x + 0.5}" y="${y + 0.5}" width="${w - 1}" height="${s - 1}" rx="5" fill="${fill}" stroke="${edge}"/>`);
    pad.push(`<path transform="translate(${x + w / 2 - 8} ${y + s / 2 - 8})" d="${ICON_PATH[b.icon]}" fill="none" stroke="${text}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>`);
  };
  [['7', 0], ['8', 1], ['9', 2]].forEach(([d, c]) => key(`Numpad${d}`, String(d), Number(c), 0));
  [['4', 0], ['5', 1], ['6', 2]].forEach(([d, c]) => key(`Numpad${d}`, String(d), Number(c), 1));
  [['1', 0], ['2', 1], ['3', 2]].forEach(([d, c]) => key(`Numpad${d}`, String(d), Number(c), 2));
  key('Numpad0', '0', 0, 3, true);
  key('NumpadDecimal', '.', 2, 3);

  const lx = px + 3 * (s + g) + 10;
  const L = (id: number): string => keyLabel(keys, id);
  const head = (x: number, text: string, w: number): string =>
    `<text x="${x}" y="13" font-size="11" font-weight="700" letter-spacing="1.6" fill="${C.hotText}">${esc(text)}</text>`
    + `<path d="M${x} 17.5h${w}" stroke="${C.hotEdge}" stroke-opacity=".45"/>`;
  const legend = [
    head(mx, 'MOUSE', mw),
    head(px, 'NUMBER PAD', 288 - px - 2),
    legendRow(lx, py + 16, `${L(ACTION.camUp)} ${L(ACTION.camDown)}`.replace(/Num /g, ''), 'tilt'),
    legendRow(lx, py + 38, `${L(ACTION.camLeft)} ${L(ACTION.camRight)}`.replace(/Num /g, ''), 'rotate'),
    legendRow(lx, py + 60, L(ACTION.camOverhead).replace(/Num /g, ''), 'overhead'),
    legendRow(lx, py + 82, L(ACTION.camDefault).replace(/Num /g, ''), 'reset'),
  ].join('');
  return svg(288, py + 4 * s + 3 * g + 4, mouse + pad.join('') + legend, 'Camera controls');
}

/** The chat key. */
function chatArt(keys: KeyLookup): string {
  const label = keyLabel(keys, ACTION.chat);
  return svg(288, 40, cap({ x: 2, y: 2, w: 86, h: 36, label, icon: 'enter', tone: 'hot' })
    + `<text x="98" y="25" font-size="11.5" fill="${C.caption}">type, then press Enter to send</text>`, 'Chat key');
}

function rgb(c: RadarRGBA): string {
  return `rgb(${Math.round(c.r * 255)},${Math.round(c.g * 255)},${Math.round(c.b * 255)})`;
}

/** A radar disc with one blip of each kind, and its legend. Colours are the client's own radar table. */
function radarArt(): string {
  const cx = 44; const cy = 44; const r = 40;
  const blips: Array<[number, number, RadarRGBA]> = [
    [cx + 14, cy - 18, RADAR_RGBA.Gold], [cx - 22, cy + 6, RADAR_RGBA.Gold],
    [cx - 8, cy - 24, RADAR_RGBA.Yellow], [cx + 22, cy + 14, RADAR_RGBA.White], [cx - 4, cy + 26, RADAR_RGBA.Purple],
  ];
  const disc = [
    `<circle cx="${cx}" cy="${cy}" r="${r}" fill="#0b1322" stroke="${C.line}"/>`,
    `<circle cx="${cx}" cy="${cy}" r="${r / 2}" fill="none" stroke="${C.line}" stroke-opacity=".5"/>`,
    `<path d="M${cx - r} ${cy}h${2 * r}M${cx} ${cy - r}v${2 * r}" stroke="${C.line}" stroke-opacity=".5"/>`,
    `<path d="M${cx} ${cy - 5}l4 8h-8z" fill="${C.capText}"/>`,
    ...blips.map(([x, y, c]) => `<circle cx="${x}" cy="${y}" r="3.2" fill="${rgb(c)}"/>`),
  ].join('');
  const rows: Array<[RadarRGBA, string]> = [
    [RADAR_RGBA.Gold, 'monsters'], [RADAR_RGBA.Yellow, 'vendors'], [RADAR_RGBA.White, 'players and other NPCs'],
    [RADAR_RGBA.Purple, 'portals'], [RADAR_RGBA.BrightGreen, 'your fellowship'],
  ];
  const legend = rows.map(([c, w], i) => `<circle cx="110" cy="${11 + i * 17}" r="4" fill="${rgb(c)}"/>`
    + `<text x="122" y="${15 + i * 17}" font-size="12" fill="${C.caption}">${esc(w)}</text>`).join('');
  return svg(288, 2 * r + 8, disc + legend, 'Radar colours');
}

/** The SVG markup of an illustration. */
export function renderArt(kind: ArtKind, keys: KeyLookup): string {
  switch (kind) {
    case 'move': return moveArt(keys);
    case 'camera': return cameraArt(keys);
    case 'chat': return chatArt(keys);
    case 'radar': return radarArt();
  }
}
