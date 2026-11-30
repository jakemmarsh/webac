/**
 * Dev page for the front door character preview: heritage / sex and option
 * controls over the kit, fed from the set the dev server maps at /chargen/v1/
 * (tools/frontdoor-preview-dev.vite.config.ts). Query: ?pair=<heritage>:<gender>
 * and any AppearanceInfo field (?shirtColor=2&shirtHue=0.5) for scripted
 * screenshots; window.__dwPreview exposes the kit and its last status.
 */
import type { AppearanceInfo } from '@ac/shared';
import { createCharacterPreview, defaultAppearanceFor, type PreviewStatus } from '../index.js';

const HERITAGES: Record<number, string> = {
  1: 'Aluvian', 2: "Gharu'ndim", 3: 'Sho', 4: 'Viamontian', 5: 'Umbraen', 6: 'Gear Knight', 7: 'Tumerok',
  8: 'Lugian', 9: 'Empyrean', 10: 'Penumbraen', 11: 'Undead', 12: 'Olthoi', 13: 'Olthoi Acid',
};

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const canvas = $<HTMLCanvasElement>('doll');
const preview = createCharacterPreview(canvas);
const q = new URLSearchParams(location.search);
const state: { heritage: number; gender: number; app: AppearanceInfo | null; status: PreviewStatus | null; statuses: PreviewStatus[] } = {
  heritage: 1, gender: 1, app: null, status: null, statuses: [],
};
(window as unknown as { __dwPreview: unknown }).__dwPreview = { preview, state };

preview.onStatus((s) => {
  state.status = s; state.statuses.push(s);
  $('spin').classList.toggle('on', s.state === 'loading');
  renderStats();
});

function renderStats(): void {
  const st = preview.debug.fetcher.stats;
  $('stats').textContent = `status   ${state.status ? JSON.stringify(state.status) : '-'}\nrequests ${st.requests}  bytes ${st.bytes}  retries ${st.retries}  rejected ${st.rejected}\nresident ${preview.debug.fetcher.resident.size} files  frames ${preview.debug.frames()}`;
}
setInterval(renderStats, 500);

type Field = keyof AppearanceInfo;
function rows(): Array<{ field: Field; label: string; count: number; min?: number; hue?: boolean }> {
  const figures = preview.debug.controller.figures;
  const sex = figures.sex(state.heritage, state.gender);
  if (!sex || !state.app) return [];
  const colors = figures.builder.getChargenClothingColors(state.heritage, state.gender, state.app);
  return [
    { field: 'hairStyle', label: 'Hair', count: sex.hairStyleList.length },
    { field: 'hairColor', label: 'Hair colour', count: sex.hairColorList.length },
    { field: 'hairHue', label: 'Hair shade', count: 0, hue: true },
    { field: 'skinHue', label: 'Skin shade', count: 0, hue: true },
    { field: 'eyesStrip', label: 'Eyes', count: sex.eyeStripList.length },
    { field: 'eyeColor', label: 'Eye colour', count: sex.eyeColorList.length },
    { field: 'noseStyle', label: 'Nose', count: sex.noseStripList.length },
    { field: 'mouthStyle', label: 'Mouth', count: sex.mouthStripList.length },
    { field: 'headgearStyle', label: 'Headgear', count: sex.headgearList.length, min: -1 },
    { field: 'headgearColor', label: 'Headgear colour', count: colors.headgear.templateIds.length },
    { field: 'shirtStyle', label: 'Shirt', count: sex.shirtList.length },
    { field: 'shirtColor', label: 'Shirt colour', count: colors.shirt.templateIds.length },
    { field: 'shirtHue', label: 'Shirt shade', count: 0, hue: true },
    { field: 'pantsStyle', label: 'Trousers', count: sex.pantsList.length },
    { field: 'pantsColor', label: 'Trousers colour', count: colors.pants.templateIds.length },
    { field: 'pantsHue', label: 'Trousers shade', count: 0, hue: true },
    { field: 'footwearStyle', label: 'Footwear', count: sex.footwearList.length },
    { field: 'footwearColor', label: 'Footwear colour', count: colors.footwear.templateIds.length },
  ];
}

function apply(): void {
  if (state.app) void preview.setAppearance(state.heritage, state.gender, state.app).then(renderOptions);
}

function renderOptions(): void {
  const box = $('opts');
  box.textContent = '';
  for (const r of rows()) {
    const row = document.createElement('div');
    row.className = 'row';
    const label = document.createElement('label');
    label.textContent = r.label;
    row.append(label);
    const value = (state.app as unknown as Record<string, number>)[r.field] ?? 0;
    if (r.hue) {
      const input = document.createElement('input');
      input.type = 'range'; input.min = '0'; input.max = '0.999'; input.step = '0.01'; input.value = String(value);
      input.onchange = () => { (state.app as unknown as Record<string, number>)[r.field] = Number(input.value); apply(); };
      row.append(input);
    } else {
      const min = r.min ?? 0, max = r.count - 1;
      const out = document.createElement('output');
      out.textContent = String(value);
      const step = (d: number) => {
        const next = value + d;
        return next < min || next > max ? null : next;
      };
      for (const [d, text] of [[-1, '<'], [1, '>']] as const) {
        const b = document.createElement('button');
        b.textContent = text;
        b.disabled = step(d) === null;
        b.onclick = () => { const n = step(d); if (n === null) return; (state.app as unknown as Record<string, number>)[r.field] = n; apply(); };
        // Intent: resting on the arrow prefetches the option it would pick.
        const intent = () => { const n = step(d); if (n !== null) preview.prefetchIntent({ [r.field]: n }); };
        b.onpointerenter = intent; b.onfocus = intent;
        b.onpointerleave = () => preview.prefetchIntent(null); b.onblur = () => preview.prefetchIntent(null);
        if (d < 0) row.append(b, out); else row.append(b);
      }
    }
    box.append(row);
  }
}

async function selectPair(heritage: number, gender: number, overrides: Record<string, number> = {}): Promise<void> {
  state.heritage = heritage; state.gender = gender;
  await preview.debug.fetcher.pack(heritage, gender);
  const sex = preview.debug.controller.figures.sex(heritage, gender);
  if (!sex) return;
  state.app = { ...defaultAppearanceFor(sex), ...overrides } as AppearanceInfo;
  renderOptions();
  apply();
}

async function main(): Promise<void> {
  const pointer = await preview.debug.fetcher.pointer();
  const sel = $<HTMLSelectElement>('pair');
  for (const p of pointer.packs) {
    const o = document.createElement('option');
    o.value = `${p.heritage}:${p.gender}`;
    o.textContent = `${HERITAGES[p.heritage] ?? p.heritage} ${p.gender === 1 ? 'male' : 'female'}`;
    sel.append(o);
  }
  sel.onchange = () => { const [h, g] = sel.value.split(':').map(Number); void selectPair(h, g); };
  $('rl').onclick = () => preview.rotate(-Math.PI / 8);
  $('rr').onclick = () => preview.rotate(Math.PI / 8);
  $('zi').onclick = () => preview.zoom(1);
  $('zo').onclick = () => preview.zoom(-1);
  const [h, g] = (q.get('pair') ?? '1:1').split(':').map(Number);
  sel.value = `${h}:${g}`;
  const overrides: Record<string, number> = {};
  for (const [k, v] of q) if (k !== 'pair' && k !== 'zoom' && Number.isFinite(Number(v))) overrides[k] = Number(v);
  if (q.get('zoom')) preview.zoom(Number(q.get('zoom')));
  await selectPair(h, g, overrides);
}

void main();
