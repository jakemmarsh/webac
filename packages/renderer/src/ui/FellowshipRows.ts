/**
 * One fellow's row in the Fellowship pane (template 0x21000030:0x10000281), built once and then updated in place.
 *
 * Retail sets a fellow's texts and meters on the row it already has: gmFellowshipUI::FellowUpdated @ 0048fcd0 calls
 * UpdateFellowVitals @ 0048ed60 for a vitals update and UpdateFellowStats @ 0048eb20 for a stats one. Only a Full
 * update or a changed roster runs Update @ 0048f440, which flushes the list box and adds the rows again.
 *
 * `apply` is the only code that puts a fellow's values on a row, for a new row and an old one alike. It touches an
 * element only when what that element draws differs (BUG.fellow-update-rebuilds-social-panel: the whole panel was
 * rebuilt for every vitals change of every fellow).
 */
/** What a row draws of its fellow. */
export interface FellowRowValues {
  name: string;
  /** LEVEL/EXPERIENCE%, or the level alone where the roster has no share flags. */
  stats: string;
  selected: boolean;
  /** Health, stamina, mana; null = the roster carries none, so no bar. */
  vitals: ReadonlyArray<{ cur: number; max: number } | null>;
}

export interface FellowRowDeps {
  /** A text run drawn as the row template's element `path` draws it. */
  text(text: string, ...path: number[]): HTMLElement;
  texUrl(did: number): string | null;
  /** The name strip's media: at rest, and state 6 (selected). */
  stripMedia: { normal: number; selected: number };
  /** A bar's ID_Fellowship_Fellow*Status text. */
  statusText(token: string, cur: number, max: number): string;
  /** Plain colours for when the media is not there. */
  colors: { meterEmpty: string; meterFill: string; strip: string; stripSelected: string };
}

const STRIP = 0x10000282;
const NAME = 0x10000283;
const STATS = 0x10000284;
/** The three 93x16 meters: element, its readout, fill and empty media, the readout's string. */
const BARS = [
  { bar: 0x10000285, text: 0x10000286, fill: 0x0600251c, empty: 0x0600251d, token: 'ID_Fellowship_FellowHealthStatus' },
  { bar: 0x10000287, text: 0x10000288, fill: 0x06002520, empty: 0x06002521, token: 'ID_Fellowship_FellowStaminaStatus' },
  { bar: 0x10000289, text: 0x1000028a, fill: 0x0600251e, empty: 0x0600251f, token: 'ID_Fellowship_FellowManaStatus' },
] as const;

/** One text run of the row, drawn again only when its text changes. */
class RowText {
  private drawn: string | null = null;
  private el: HTMLElement | null = null;
  constructor(private readonly host: HTMLElement, private readonly draw: (text: string) => HTMLElement) {}

  set(text: string): void {
    if (text === this.drawn) return;
    const next = this.draw(text);
    // A press or the pointer lands on the row, never on a run an update may replace: the click then reaches the row.
    next.style.pointerEvents = 'none';
    if (this.el) this.el.replaceWith(next); else this.host.appendChild(next);
    this.el = next;
    this.drawn = text;
  }
}

class VitalsBar {
  readonly el = document.createElement('div');
  private readonly fill = document.createElement('div');
  private readonly label: RowText;
  private cur = NaN;
  private max = NaN;
  private emptyUrl: string | null | undefined;
  private fillUrl: string | null | undefined;

  constructor(private readonly deps: FellowRowDeps, private readonly def: (typeof BARS)[number]) {
    Object.assign(this.el.style, {
      position: 'relative', width: '93px', height: '16px', overflow: 'hidden', flexShrink: '0',
      display: 'flex', alignItems: 'center', justifyContent: 'center',
    });
    Object.assign(this.fill.style, { position: 'absolute', left: '0', top: '0', height: '100%', overflow: 'hidden' });
    this.el.appendChild(this.fill);
    this.label = new RowText(this.el, (text) => {
      const run = deps.text(text, def.bar, def.text);
      Object.assign(run.style, { position: 'relative', zIndex: '1' });
      return run;
    });
  }

  apply(cur: number, max: number): void {
    const { deps, def } = this;
    const emptyUrl = deps.texUrl(def.empty);
    if (emptyUrl !== this.emptyUrl) {
      this.emptyUrl = emptyUrl;
      Object.assign(this.el.style, emptyUrl
        ? { background: '', backgroundImage: `url(${emptyUrl})`, backgroundSize: '100% 100%' }
        : { background: deps.colors.meterEmpty });
    }
    const fillUrl = deps.texUrl(def.fill);
    if (fillUrl !== this.fillUrl) {
      this.fillUrl = fillUrl;
      Object.assign(this.fill.style, fillUrl
        ? { background: '', backgroundImage: `url(${fillUrl})`, backgroundSize: 'auto 100%', backgroundRepeat: 'repeat-x' }
        : { background: deps.colors.meterFill });
    }
    if (cur === this.cur && max === this.max) return;
    this.cur = cur;
    this.max = max;
    // UpdateFellowVitals sets the meter's fraction (p105 = 0x69) and the "CUR/MAX" text on its inner element.
    this.fill.style.width = `${(max > 0 ? Math.max(0, Math.min(1, cur / max)) : 0) * 100}%`;
    this.label.set(deps.statusText(def.token, cur, max));
  }
}

export class FellowRow {
  readonly el = document.createElement('div');
  private readonly strip = document.createElement('div');
  private readonly barsEl = document.createElement('div');
  private readonly name: RowText;
  private readonly stats: RowText;
  private readonly bars: Array<VitalsBar | null> = BARS.map(() => null);
  private selected: boolean | null = null;
  private stripUrl: string | null | undefined;

  constructor(private readonly deps: FellowRowDeps, readonly guid: number) {
    // The 1999 one-click modes pass a press here through (WorldTargetMode oneClickPressRoute).
    this.el.dataset.fellowGuid = String(guid);
    Object.assign(this.el.style, { height: '32px', flexShrink: '0', cursor: 'pointer' });
    // Line 1: the navy name strip, the name near and LVL/XP% far.
    Object.assign(this.strip.style, {
      display: 'flex', justifyContent: 'space-between', alignItems: 'center',
      height: '16px', padding: '0 2px', boxSizing: 'border-box',
    });
    this.name = new RowText(this.strip, (t) => deps.text(t, STRIP, NAME));
    this.stats = new RowText(this.strip, (t) => deps.text(t, STRIP, STATS));
    // Line 2: the vitals bars the roster carries.
    Object.assign(this.barsEl.style, { display: 'flex', height: '16px' });
    this.barsEl.dataset.fellowVitals = '0';
    this.el.append(this.strip, this.barsEl);
  }

  apply(v: FellowRowValues): void {
    const { deps } = this;
    const stripUrl = deps.texUrl(v.selected ? deps.stripMedia.selected : deps.stripMedia.normal);
    if (v.selected !== this.selected || stripUrl !== this.stripUrl) {
      this.selected = v.selected;
      this.stripUrl = stripUrl;
      this.el.className = v.selected ? 'fellow-row selected' : 'fellow-row';
      Object.assign(this.strip.style, stripUrl
        ? { background: '', backgroundImage: `url(${stripUrl})`, backgroundSize: '100% 100%' }
        : { background: v.selected ? deps.colors.stripSelected : deps.colors.strip });
    }
    if (this.el.dataset.fellowName !== v.name) this.el.dataset.fellowName = v.name;
    this.name.set(v.name);
    this.stats.set(v.stats);
    let barsChanged = false;
    BARS.forEach((def, i) => {
      const vital = v.vitals[i];
      if (!vital) {
        if (this.bars[i]) { this.bars[i] = null; barsChanged = true; }
        return;
      }
      let bar = this.bars[i];
      if (!bar) { bar = this.bars[i] = new VitalsBar(deps, def); barsChanged = true; }
      bar.apply(vital.cur, vital.max);
    });
    if (barsChanged) {
      const shown = this.bars.filter((b): b is VitalsBar => b !== null);
      this.barsEl.replaceChildren(...shown.map((b) => b.el));
      this.barsEl.dataset.fellowVitals = String(shown.length);
    }
  }
}
