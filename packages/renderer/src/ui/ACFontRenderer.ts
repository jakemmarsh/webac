import type { ACFont, FontCharDesc } from '@ac/dat-parser/file-types/ACFont.js';
import { calcJustification } from './UIElementTextLayout.js';
import { noteFontSheetBad } from './ContextHealth.js';
import { keptTextCanvas, noteTextCanvasSig, releaseCanvas, retryUnfinishedCanvasRedraws, trackTextCanvas } from './CanvasBacking.js';

export interface GlyphLayout {
  charDesc: FontCharDesc;
  x: number;  // x position to draw at
  y: number;  // y position to draw at
}

export interface TextLayout {
  glyphs: GlyphLayout[];
  width: number;   // total text width in pixels
  height: number;  // total text height in pixels
}

/**
 * CORE.17.k.b.a — one background-sheet blit of the outline pass: the source
 * rectangle on the font's BACKGROUND surface and where it lands relative to
 * the text origin. `SurfaceWindow::DrawCharacter @ 00442bd0` builds it with
 * `CreateCharRectPair` from the glyph's own rect grown by the font's border
 * pixels on every side (the background sheet holds each glyph's halo at the
 * same offsets, `numHorizontalBorderPixels` / `numVerticalBorderPixels`
 * wider), so the halo draws around the glyph without moving it.
 */
export interface OutlineGlyphRect {
  charDesc: FontCharDesc;
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  dx: number;
  dy: number;
}

/**
 * The eight neighbour offsets of the fallback outline pass — a font with no
 * background surface draws the glyph itself once per offset in the outline
 * colour (`UIElement_Text::DrawSelf @ 00467aa0`: `for dy in -1..1, dx in
 * -1..1, skipping (0,0)`, mode 0x9000).
 */
export const OUTLINE_NEIGHBOUR_OFFSETS: ReadonlyArray<readonly [number, number]> = Object.freeze([
  [-1, -1], [0, -1], [1, -1],
  [-1, 0], [1, 0],
  [-1, 1], [0, 1], [1, 1],
]);

/**
 * The index in `text` where each of `lines` (wrapText's output for `text`)
 * starts. The wrapper consumes exactly one separator between lines — the
 * space it broke at or the hard "\n" — so the lines are walked in order.
 */
export function lineSourceSpans(text: string, lines: ReadonlyArray<string>): number[] {
  const starts: number[] = [];
  let pos = 0;
  for (const line of lines) {
    if (!text.startsWith(line, pos)) {
      const at = text.indexOf(line, pos);
      if (at >= 0) pos = at;
    }
    starts.push(pos);
    pos += line.length;
    if (text[pos] === '\n' || text[pos] === ' ') pos++;
  }
  return starts;
}

/** Pre-tinted glyph sheets kept per renderer (UI text uses a few dozen colours). */
const TINT_CACHE_MAX = 48;

/** A glyph sheet's source pixels, kept so a sheet that comes back blank (or loses its backing) can be rebuilt. */
interface SheetSource { width: number; height: number; data: Uint8Array; probe: number }

/** The byte index of the first texel with alpha in `data` (RGBA), or -1 for an all-transparent sheet. */
function firstInkedAlpha(data: Uint8Array): number {
  for (let i = 3; i < data.length; i += 4) if (data[i] !== 0) return i;
  return -1;
}

type Ctx2d = CanvasRenderingContext2D & { isContextLost?: () => boolean };

/**
 * BUG.hud-text-blank-font-sheet — whether `canvas` really holds ink at the
 * source's first inked texel. A 2D canvas the browser could not back (memory
 * pressure, IOSurface exhaustion) or whose context was lost draws nothing and
 * reads back zeros, and a cached blank sheet blanked every later label until
 * a reload (2026-10-22: every HUD label blank, no error). Where the context
 * cannot read back (test stubs) the sheet is taken as drawn.
 */
function sheetHasInk(canvas: HTMLCanvasElement, probe: number): boolean {
  const ctx = canvas.getContext('2d') as Ctx2d | null;
  if (!ctx) return false;
  if (typeof ctx.isContextLost === 'function' && ctx.isContextLost()) return false;
  if (probe < 0 || typeof ctx.getImageData !== 'function') return true;
  const texel = (probe - 3) / 4;
  const x = texel % canvas.width;
  const y = Math.floor(texel / canvas.width);
  try {
    const px = ctx.getImageData(x, y, 1, 1)?.data;
    return px ? px[3] !== 0 : true;
  } catch {
    return false;
  }
}

/** A colour that tints to nothing (zero alpha): its tinted sheet is blank by design, not broken. */
function isTransparentColor(color: string): boolean {
  const c = color.trim().toLowerCase();
  return c === 'transparent' || /^rgba\(.*,\s*0*(\.0*)?\s*\)$/.test(c) || /^#[0-9a-f]{3}0$/.test(c) || /^#[0-9a-f]{6}00$/.test(c);
}

export class ACFontRenderer {
  /**
   * Least time between rebuilds of a sheet that came back blank: each try
   * makes a new canvas, and under the memory pressure that blanked it a try
   * per label paint would only make it worse.
   */
  static rebuildIntervalMs = 1000;

  private font: ACFont;
  private charMap: Map<number, FontCharDesc>;
  private spritesheetCanvas: HTMLCanvasElement | null = null;
  private backgroundCanvas: HTMLCanvasElement | null = null;
  /** The sheets' source pixels (initSpritesheet / initBackgroundSpritesheet), for rebuilds. */
  private foregroundSource: SheetSource | null = null;
  private backgroundSource: SheetSource | null = null;
  /** When the last rebuild of a missing sheet was tried (rebuildIntervalMs). */
  private lastRebuildAt = -Infinity;
  /** A sheet was found blank (or lost) since the sheets were last whole: the next whole build is a heal. */
  private unhealthy = false;
  private readonly healListeners = new Set<() => void>();
  /**
   * PERF.ui-text-canvas-churn — the glyph sheets pre-tinted per colour (an LRU
   * of TINT_CACHE_MAX). Tinted text used to draw its glyphs onto a fresh
   * scratch canvas, fill it 'source-in' and copy it out: one throwaway canvas
   * per label render, about half of all UI canvas churn. A sheet tinted the
   * same way once gives the same pixels, because the tint is a uniform colour
   * over each glyph's own alpha. Overlapping glyphs union their alpha either way.
   */
  private tintedSheets = new Map<string, HTMLCanvasElement>();
  private tintedBackgrounds = new Map<string, HTMLCanvasElement>();
  /**
   * PERF.char-panel-rebuilds — what a text canvas of this renderer was drawn from, for CanvasBacking's
   * keptTextCanvas: this renderer (`sigId`) and the state of its sheets (`drawGen`). `drawGen` moves whenever a
   * later draw could differ from an earlier one or an earlier one may have come out wrong: new sheet pixels, a
   * sheet or tint found blank, the sheets dropped (a lost context), a heal. A canvas drawn under an older
   * `drawGen` is never kept in place of a new one.
   */
  private static nextSigId = 1;
  private readonly sigId = ACFontRenderer.nextSigId++;
  private drawGen = 0;

  constructor(font: ACFont) {
    this.font = font;
    // Build lookup map from unicode codepoint to char descriptor
    this.charMap = new Map();
    for (const desc of font.charDescs) {
      this.charMap.set(desc.unicode, desc);
    }
  }

  /** Get the font's spritesheet texture ID */
  get foregroundTextureId(): number { return this.font.foregroundSurfaceDataId; }
  get backgroundTextureId(): number { return this.font.backgroundSurfaceDataId; }
  get lineHeight(): number { return this.font.maxCharHeight; }

  /** Look up a character descriptor */
  getChar(codepoint: number): FontCharDesc | undefined {
    return this.charMap.get(codepoint);
  }

  /**
   * Initialize the spritesheet canvas from RGBA pixel data.
   * Must be called before renderToCanvas() can work. A sheet that reads back
   * blank is not kept: isReady stays false (text takes the fallback) and the
   * sheet is rebuilt from these pixels on a later use.
   */
  initSpritesheet(width: number, height: number, rgbaData: Uint8Array): void {
    this.foregroundSource = { width, height, data: rgbaData, probe: firstInkedAlpha(rgbaData) };
    this.drawGen++;
    this.dropForeground();
    this.spritesheetCanvas = this.buildSheet(this.foregroundSource);
    this.settle();
  }

  /**
   * One glyph sheet canvas from `src`, or null (counted on __acHealth) when it
   * reads back blank. A kept sheet drops itself, and every tint, if its 2D
   * context is lost, so the next use rebuilds it.
   */
  private buildSheet(src: SheetSource): HTMLCanvasElement | null {
    const canvas = document.createElement('canvas');
    canvas.width = src.width;
    canvas.height = src.height;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      const imageData = ctx.createImageData(src.width, src.height);
      imageData.data.set(src.data);
      ctx.putImageData(imageData, 0, 0);
    }
    if (!ctx || !sheetHasInk(canvas, src.probe)) {
      noteFontSheetBad();
      this.unhealthy = true;
      this.drawGen++;
      releaseCanvas(canvas);
      return null;
    }
    this.watchContext(canvas);
    return canvas;
  }

  /** A sheet or tint losing its 2D context drops every cached sheet; its restore rebuilds them at once. */
  private watchContext(canvas: HTMLCanvasElement): void {
    const target = canvas as unknown as { addEventListener?: (type: string, l: () => void) => void };
    if (typeof target.addEventListener !== 'function') return;
    // A sheet already dropped says nothing about the ones in use. A GPU reset
    // sends one contextlost and one contextrestored per sheet and per tint,
    // and each restore used to drop the sheets just rebuilt and heal again:
    // every label repainted once per tint (BUG.text-canvas-backing-churn).
    // Now the first lost drops them (kept alive, so their restores still
    // come), the first restore rebuilds, and the rest find the sheets whole.
    target.addEventListener('contextlost', () => { if (this.holdsSheet(canvas)) this.dropSheets(false); });
    target.addEventListener('contextrestored', () => {
      if (this.holdsSheet(canvas)) this.dropSheets();
      else if (!this.unhealthy) return;
      this.lastRebuildAt = -Infinity;
      this.rebuildMissing();
    });
  }

  /** Whether `canvas` is one of the sheets or tints in use now. */
  private holdsSheet(canvas: HTMLCanvasElement): boolean {
    if (canvas === this.spritesheetCanvas || canvas === this.backgroundCanvas) return true;
    for (const t of this.tintedSheets.values()) if (t === canvas) return true;
    for (const t of this.tintedBackgrounds.values()) if (t === canvas) return true;
    return false;
  }

  /** Forget every tint in `cache`, giving each one's backing back. */
  private clearTints(cache: Map<string, HTMLCanvasElement>): void {
    const old = [...cache.values()];
    cache.clear();
    for (const t of old) releaseCanvas(t);
  }

  /** Forget the foreground / background sheet and its tints, backing released. */
  private dropForeground(): void {
    const old = this.spritesheetCanvas;
    this.spritesheetCanvas = null;
    this.clearTints(this.tintedSheets);
    releaseCanvas(old);
  }
  private dropBackground(): void {
    const old = this.backgroundCanvas;
    this.backgroundCanvas = null;
    this.clearTints(this.tintedBackgrounds);
    releaseCanvas(old);
  }

  /**
   * Forget every built sheet (the sources stay): the next isReady rebuilds
   * them. `release` false leaves the canvases as they are (a lost context
   * holds no backing, and resizing one could cost it its restore event).
   */
  private dropSheets(release = true): void {
    this.unhealthy = true;
    this.drawGen++;
    if (release) { this.dropForeground(); this.dropBackground(); return; }
    this.spritesheetCanvas = null;
    this.backgroundCanvas = null;
    this.tintedSheets.clear();
    this.tintedBackgrounds.clear();
  }

  /** Every sheet with a source is built again after a failure: the renderer healed, so tell the listeners. */
  private settle(): void {
    const fgOk = !this.foregroundSource || this.spritesheetCanvas !== null;
    const bgOk = !this.backgroundSource || this.backgroundCanvas !== null;
    if (!fgOk || !bgOk || !this.unhealthy) return;
    this.unhealthy = false;
    this.drawGen++;
    for (const listener of [...this.healListeners]) {
      try { listener(); } catch (e) { console.warn('[AC] font heal listener failed:', e); }
    }
    // Text canvases restored after a 2D context loss while the sheets were still down drew nothing: now they can.
    retryUnfinishedCanvasRedraws();
  }

  /**
   * Run `listener` whenever this renderer heals (a blank or lost glyph sheet
   * rebuilt good), so text drawn with the fallback meanwhile is drawn again
   * (LayoutRenderer.repaintAllLabels, GameUI's chat logs). Returns the unsubscribe.
   */
  onHeal(listener: () => void): () => void {
    this.healListeners.add(listener);
    return () => { this.healListeners.delete(listener); };
  }

  /** Build the sheets that are missing, at most once per rebuildIntervalMs; true when the foreground sheet is built. */
  private rebuildMissing(): boolean {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (now - this.lastRebuildAt < ACFontRenderer.rebuildIntervalMs) return this.spritesheetCanvas !== null;
    this.lastRebuildAt = now;
    if (!this.spritesheetCanvas && this.foregroundSource) {
      this.clearTints(this.tintedSheets);
      this.spritesheetCanvas = this.buildSheet(this.foregroundSource);
    }
    if (!this.backgroundCanvas && this.backgroundSource) {
      this.clearTints(this.tintedBackgrounds);
      this.backgroundCanvas = this.buildSheet(this.backgroundSource);
    }
    this.settle();
    return this.spritesheetCanvas !== null;
  }

  /**
   * `sheet` with every texel's colour replaced by `color` and its alpha kept
   * (the old per-label 'source-in' tint), cached. A tint that reads back blank
   * is used this once but not cached (counted); if the sheet it came from now
   * reads blank too, that sheet is dropped and rebuilt on the next use.
   */
  private tinted(cache: Map<string, HTMLCanvasElement>, sheet: HTMLCanvasElement, color: string): HTMLCanvasElement {
    let t = cache.get(color);
    if (t) { cache.delete(color); cache.set(color, t); return t; }   // LRU touch
    t = document.createElement('canvas');
    t.width = sheet.width;
    t.height = sheet.height;
    const ctx = t.getContext('2d');
    if (ctx) {
      ctx.drawImage(sheet, 0, 0);
      ctx.globalCompositeOperation = 'source-in';
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, t.width, t.height);
    }
    const isBackground = sheet === this.backgroundCanvas;
    const src = isBackground ? this.backgroundSource : this.foregroundSource;
    if (!ctx || (src && !isTransparentColor(color) && !sheetHasInk(t, src.probe))) {
      noteFontSheetBad();
      this.drawGen++;
      if (src && !sheetHasInk(sheet, src.probe)) {
        this.unhealthy = true;
        if (isBackground) this.dropBackground();
        else this.dropForeground();
      }
      return t;
    }
    this.watchContext(t);
    cache.set(color, t);
    if (cache.size > TINT_CACHE_MAX) {
      const oldest = cache.keys().next().value as string;
      const evicted = cache.get(oldest);
      cache.delete(oldest);
      releaseCanvas(evicted);
    }
    return t;
  }

  /**
   * Whether the spritesheet is loaded and rendering is possible. A sheet that
   * came back blank or lost its context is rebuilt here (rate-limited), so a
   * label painted after the heal draws with the font again.
   */
  get isReady(): boolean {
    if (this.spritesheetCanvas !== null && (this.backgroundCanvas !== null || !this.backgroundSource)) return true;
    if (!this.foregroundSource) return this.spritesheetCanvas !== null;
    return this.rebuildMissing();
  }

  /** Font sheets this renderer still has to rebuild (a blank or lost sheet): probes and tests. */
  get needsRebuild(): boolean { return this.unhealthy; }

  /**
   * CORE.17.k.b.a — the font's BACKGROUND surface (`Font::GetSubObjects @
   * 004435e0` loads `m_BackgroundSurfaceDataID` next to the foreground): the
   * same glyph grid with every glyph's soft halo, `numHorizontalBorderPixels`
   * / `numVerticalBorderPixels` wider on each side. It is what the outline
   * pass tints with the outline colour.
   */
  initBackgroundSpritesheet(width: number, height: number, rgbaData: Uint8Array): void {
    this.backgroundSource = { width, height, data: rgbaData, probe: firstInkedAlpha(rgbaData) };
    this.drawGen++;
    this.dropBackground();
    this.backgroundCanvas = this.buildSheet(this.backgroundSource);
    this.settle();
  }

  /** Whether the background (halo) sheet is loaded — the outline pass uses it when it is. */
  get hasBackgroundSpritesheet(): boolean { return this.backgroundCanvas !== null; }

  /**
   * How far the outline pass reaches outside the glyph rectangles: the font's
   * border pixels when it has a background surface (`CreateCharRectPair @
   * 00441480` grows the rects by them), else the 1px neighbour ring.
   */
  get outlinePadding(): { x: number; y: number } {
    if (this.font.backgroundSurfaceDataId) {
      return { x: this.font.numHorizontalBorderPixels, y: this.font.numVerticalBorderPixels };
    }
    return { x: 1, y: 1 };
  }

  /**
   * The background-sheet blits of the outline pass for `text` (pure layout:
   * `layoutText` positions grown by the border pixels on every side).
   */
  outlineGlyphRects(text: string): OutlineGlyphRect[] {
    const { x: bx, y: by } = { x: this.font.numHorizontalBorderPixels, y: this.font.numVerticalBorderPixels };
    return this.layoutText(text).glyphs.map(({ charDesc, x, y }) => ({
      charDesc,
      sx: charDesc.offsetX - bx,
      sy: charDesc.offsetY - by,
      sw: charDesc.width + 2 * bx,
      sh: charDesc.height + 2 * by,
      dx: x - bx,
      dy: y - by,
    }));
  }

  /**
   * CORE.17.k.b.a — `UIElement_Text::DrawSelf @ 00467aa0` pass 0 for an
   * outlined element (bitfield 0x10, property p33): with a background surface,
   * `DrawCharacter(..., mode 0x7000, m_curOutlineColor)` draws each glyph's
   * halo from that sheet tinted with the outline colour; without one, the
   * glyph itself is drawn at the eight ±1px neighbour offsets in the outline
   * colour (mode 0x9000). Pass 1 (the normal glyph draw) follows on top.
   */
  private renderOutlineToCanvas(ctx: CanvasRenderingContext2D, layout: TextLayout, x: number, y: number, outlineColor: string): void {
    if (!this.spritesheetCanvas || layout.glyphs.length === 0) return;
    if (this.backgroundCanvas) {
      const halo = this.tinted(this.tintedBackgrounds, this.backgroundCanvas, outlineColor);
      const bx = this.font.numHorizontalBorderPixels;
      const by = this.font.numVerticalBorderPixels;
      for (const glyph of layout.glyphs) {
        const { charDesc } = glyph;
        // The halo rect starts bx/by left/above the glyph.
        ctx.drawImage(
          halo,
          charDesc.offsetX - bx, charDesc.offsetY - by,
          charDesc.width + 2 * bx, charDesc.height + 2 * by,
          x + glyph.x - bx, y + glyph.y - by,
          charDesc.width + 2 * bx, charDesc.height + 2 * by,
        );
      }
    } else {
      const sheet = this.tinted(this.tintedSheets, this.spritesheetCanvas, outlineColor);
      for (const [ox, oy] of OUTLINE_NEIGHBOUR_OFFSETS) {
        for (const glyph of layout.glyphs) {
          const { charDesc } = glyph;
          ctx.drawImage(
            sheet,
            charDesc.offsetX, charDesc.offsetY,
            charDesc.width, charDesc.height,
            x + glyph.x + ox, y + glyph.y + oy,
            charDesc.width, charDesc.height,
          );
        }
      }
    }
  }

  /**
   * Render text onto a canvas context at the given position.
   * The spritesheet must be initialized first via initSpritesheet().
   * @param color Optional tint color (CSS color string). If provided,
   *   draws glyphs then applies color via globalCompositeOperation.
   * @param outlineColor CORE.17.k.b.a — when given, the outline pass (p33 /
   *   p34) is drawn first, reaching `outlinePadding` outside the glyphs.
   */
  renderToCanvas(
    ctx: CanvasRenderingContext2D,
    text: string,
    x: number,
    y: number,
    color?: string,
    outlineColor?: string,
  ): TextLayout {
    const layout = this.layoutText(text);
    // isReady rebuilds a sheet that came back blank (rate-limited) before giving up.
    if (layout.glyphs.length === 0 || !this.isReady || !this.spritesheetCanvas) return layout;

    if (outlineColor) this.renderOutlineToCanvas(ctx, layout, x, y, outlineColor);
    // The outline's tint can find the sheet itself blank and drop it.
    if (!this.spritesheetCanvas) return layout;

    // A tinted run draws from the colour's pre-tinted sheet; an untinted one from the sheet itself.
    const sheet = color ? this.tinted(this.tintedSheets, this.spritesheetCanvas, color) : this.spritesheetCanvas;
    for (const glyph of layout.glyphs) {
      const { charDesc } = glyph;
      ctx.drawImage(
        sheet,
        charDesc.offsetX, charDesc.offsetY,
        charDesc.width, charDesc.height,
        x + glyph.x, y + glyph.y,
        charDesc.width, charDesc.height,
      );
    }

    return layout;
  }

  /**
   * Render text to a standalone canvas element (for embedding in DOM).
   * Returns the canvas element. With `outlineColor` the canvas is grown by
   * `outlinePadding` on every side and the text drawn at that inset, so the
   * caller keeps the glyphs where they were by pulling the canvas back with
   * negative margins (`GameUI.renderACText`).
   */
  renderTextToCanvas(text: string, color?: string, scale = 1, outlineColor?: string): HTMLCanvasElement {
    const gen = this.drawGen;
    const sig = JSON.stringify(['acfont', this.sigId, gen, text, color ?? null, scale, outlineColor ?? null]);
    const kept = keptTextCanvas<HTMLCanvasElement>(sig);
    if (kept) return kept;
    const canvas = document.createElement('canvas');
    // Sizes and draws the canvas: now, and again if it comes back into the
    // document after its backing was released (CanvasBacking trackTextCanvas).
    // False when the glyph sheets were not there to draw from: a redraw after a context loss is run again on the heal.
    const draw = (): boolean => {
      const layout = this.layoutText(text);
      const ready = layout.glyphs.length === 0 || this.isReady;
      const pad = outlineColor ? this.outlinePadding : { x: 0, y: 0 };
      canvas.width = Math.max(1, Math.ceil((layout.width + 2 * pad.x) * scale));
      canvas.height = Math.max(1, Math.ceil((layout.height + 2 * pad.y) * scale));
      const ctx = canvas.getContext('2d')!;

      if (scale !== 1) {
        ctx.scale(scale, scale);
      }

      if (layout.glyphs.length > 0) this.renderToCanvas(ctx, text, pad.x, pad.y, color, outlineColor);
      return ready && (layout.glyphs.length === 0 || this.spritesheetCanvas !== null);
    };
    const drawn = draw();
    trackTextCanvas(canvas, draw);
    // Only a whole draw from sheets that stayed as they were is one a later rebuild may keep.
    if (drawn && this.drawGen === gen) noteTextCanvasSig(canvas, sig);
    return canvas;
  }

  /**
   * Compute layout positions for a string of text.
   * Returns glyph positions and total dimensions.
   */
  layoutText(text: string): TextLayout {
    const glyphs: GlyphLayout[] = [];
    let cursorX = 0;
    let maxHeight = 0;

    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      const desc = this.charMap.get(code);
      if (!desc) continue;

      cursorX += desc.horizontalOffsetBefore;

      glyphs.push({
        charDesc: desc,
        x: cursorX,
        y: desc.verticalOffsetBefore,
      });

      cursorX += desc.width + desc.horizontalOffsetAfter;
      const charBottom = desc.verticalOffsetBefore + desc.height;
      if (charBottom > maxHeight) maxHeight = charBottom;
    }

    // VISUAL.examine-misc-list-row-sliver — the line is maxCharHeight tall
    // whatever its ink: Glyph::SetFont @ 004749a0 gives every glyph m_height
    // = Font::maxCharHeight, and UIElement_Text::DrawSelf @ 00467aa0 hands
    // max(maxCharHeight, text height) to CalcJustification @ 00467260. An
    // ink-tall canvas centred "Endurance" 2 px below "Strength" in a 20 px row.
    return {
      glyphs,
      width: cursorX,
      height: Math.max(maxHeight, this.font.maxCharHeight),
    };
  }

  /**
   * Measure the width of a text string without computing full layout.
   */
  measureText(text: string): number {
    let width = 0;
    for (let i = 0; i < text.length; i++) {
      const desc = this.charMap.get(text.charCodeAt(i));
      if (!desc) continue;
      width += desc.horizontalOffsetBefore + desc.width + desc.horizontalOffsetAfter;
    }
    return width;
  }

  /**
   * Render text to a data URL (for use in <img> tags or CSS backgrounds).
   * Returns a data:image/png URL string.
   */
  renderTextToDataURL(text: string, color?: string, scale = 1): string {
    const canvas = this.renderTextToCanvas(text, color, scale);
    const url = canvas.toDataURL('image/png');
    releaseCanvas(canvas);
    return url;
  }

  /**
   * Render word-wrapped text to a canvas element.
   * Breaks text at word boundaries to fit within maxWidth pixels.
   */
  /**
   * CORE.17.k.b.b.a.d — GlyphList::Recalculate's answer for a wrapped run: the
   * widest line's ink width and the lines' total height at `maxWidth`
   * (UIElement_Text::InqSizewMargins sizes a tooltip to THIS, not to the
   * wrap width — renderWrappedTextToCanvas pads its canvas out to maxWidth).
   */
  measureWrappedText(text: string, maxWidth: number): { width: number; height: number; lines: number } {
    const lineHeight = this.lineHeight;
    const lines = this.wrapText(text, maxWidth);
    let width = 0;
    for (const line of lines) width = Math.max(width, this.layoutText(line).width);
    return { width: Math.ceil(width), height: lines.length * lineHeight, lines: lines.length };
  }

  /**
   * `hJustify` — CORE.17.k.b.b.c.c.a: the element's p20, applied per line as
   * UIElement_Text::DrawSelf does (each line's x is CalcJustification of its
   * width against the box: 1 centred, 3 far edge, else the near edge — the
   * house-page rows 0x21000025:0x100001e7 centre every wrapped line).
   */
  renderWrappedTextToCanvas(text: string, maxWidth: number, color?: string, scale = 1, outlineColor?: string, hJustify: number = 2): HTMLCanvasElement {
    return this.renderWrappedRunsToCanvas([{ text, color }], maxWidth, scale, outlineColor, hJustify);
  }

  /**
   * VISUAL.chargen-heritage-lore-spacing — renderWrappedTextToCanvas for ONE
   * text built from several coloured runs, the way UIElement_Text::
   * SetStringInfoWithFont + AppendStringInfoWithFont build one: the runs are
   * concatenated and laid out as a single glyph list (so a run's own "\n"
   * ends its line and the next run starts on the following one — no blank
   * line between separately-laid-out blocks), and each glyph keeps its run's
   * colour.
   */
  renderWrappedRunsToCanvas(runs: ReadonlyArray<{ text: string; color?: string }>, maxWidth: number, scale = 1, outlineColor?: string, hJustify: number = 2): HTMLCanvasElement {
    const gen = this.drawGen;
    const sig = JSON.stringify(['acfont-wrapped', this.sigId, gen, runs.map((r) => [r.text, r.color ?? null]), maxWidth, scale, outlineColor ?? null, hJustify]);
    const kept = keptTextCanvas<HTMLCanvasElement>(sig);
    if (kept) return kept;
    // The runs as they are now: `draw` runs again later (a context restore), whatever the caller does with its array.
    runs = runs.map((r) => ({ text: r.text, color: r.color }));
    const canvas = document.createElement('canvas');
    // Sizes and draws the canvas: now, and again if it comes back into the
    // document after its backing was released (CanvasBacking trackTextCanvas).
    // False when the glyph sheets were not there to draw from: a redraw after a context loss is run again on the heal.
    const draw = (): boolean => {
      const text = runs.map(r => r.text).join('');
      // CORE.17.s.a — the row pitch is the font's maxCharHeight and nothing
      // more: Glyph::SetFont @ 004749a0 gives every glyph m_height =
      // Font::maxCharHeight, GlyphList::Recalculate @ 00473800 closes each
      // line with m_nLineHeight = its tallest glyph, and UIElement_Text::
      // DrawSelf @ 00467aa0 advances y by that line height (no leading — the
      // former "+2px line spacing" made 16px chat rows 18px, 4 rows in the
      // 73px log where retail fits 4 full + a clipped fifth).
      const lineHeight = this.lineHeight;
      const effectiveMax = maxWidth / scale;
      const lines = this.wrapText(text, effectiveMax);
      const pad = outlineColor ? this.outlinePadding : { x: 0, y: 0 };

      // Calculate total dimensions using layoutText for accuracy
      const totalHeight = lines.length * lineHeight;
      let totalWidth = 0;
      const lineWidths: number[] = [];
      for (const line of lines) {
        const layout = this.layoutText(line);
        lineWidths.push(layout.width);
        if (layout.width > totalWidth) totalWidth = layout.width;
      }
      const avail = Math.max(totalWidth, effectiveMax);

      // Use maxWidth as minimum canvas width to prevent clipping
      const canvasWidth = Math.max(1, Math.ceil((Math.max(totalWidth, effectiveMax) + 2 * pad.x) * scale));

      canvas.width = canvasWidth;
      canvas.height = Math.max(1, Math.ceil((totalHeight + 2 * pad.y) * scale));
      const ctx = canvas.getContext('2d')!;

      if (scale !== 1) {
        ctx.scale(scale, scale);
      }

      const ready = this.isReady;
      if (ready) {
        const spans = lineSourceSpans(text, lines);
        // Run boundaries in the concatenated text: runs[k] covers [ends[k-1], ends[k]).
        const ends: number[] = [];
        let acc = 0;
        for (const r of runs) { acc += r.text.length; ends.push(acc); }
        let y = pad.y;
        lines.forEach((line, i) => {
          const x0 = pad.x + calcJustification(Math.floor(lineWidths[i]), avail, avail, hJustify);
          const start = spans[i];
          let k = 0;
          let off = 0;
          while (off < line.length) {
            while (k < ends.length - 1 && start + off >= ends[k]) k++;
            const segEnd = Math.min(line.length, ends[k] - start);
            const seg = line.slice(off, segEnd > off ? segEnd : line.length);
            this.renderToCanvas(ctx, seg, x0 + this.measureText(line.slice(0, off)), y, runs[k].color, outlineColor);
            off += seg.length;
          }
          y += lineHeight;
        });
      }
      return ready && this.spritesheetCanvas !== null;
    };
    const drawn = draw();
    trackTextCanvas(canvas, draw);
    if (drawn && this.drawGen === gen) noteTextCanvasSig(canvas, sig);
    return canvas;
  }

  /**
   * Break text into lines that fit within maxWidth pixels.
   *
   * FAITHFUL.513 — Hard "\n" line breaks are honored. Pre-fix wrapText
   *  split only on " ", so embedded "\n" stayed inside a word; the
   *  newline glyph (0x0A) has no entry in the AC bitmap font, so
   *  measureText silently skipped it and layoutText collapsed every
   *  paragraph onto one row. Callers that use renderWrappedTextToCanvas
   *  with multi-paragraph content (e.g. spell descriptions with
   *  multi-line `desc` strings) saw their paragraph breaks erased.
   *
   *  Fix: pre-split on "\n" and run the word-wrap pass on each
   *  paragraph independently. Consecutive "\n\n" produces an empty
   *  line in the output so vertical paragraph spacing is preserved.
   */
  private wrapText(text: string, maxWidth: number): string[] {
    const lines: string[] = [];
    const paragraphs = text.split('\n');

    for (let p = 0; p < paragraphs.length; p++) {
      const paragraph = paragraphs[p];
      // Empty paragraphs (from "\n\n") preserve a blank line of vertical space.
      if (paragraph === '') {
        lines.push('');
        continue;
      }
      const words = paragraph.split(' ');
      let currentLine = '';
      for (let i = 0; i < words.length; i++) {
        const word = words[i];
        // CORE.17.s.a — leading spaces are glyphs too: GlyphList::Recalculate
        // @ 00473800 lays every whitespace glyph out at its width (only a
        // line's TRAILING whitespace is left out of m_nLineWidth), so ACE's
        // "  powered by ACEmulator" keeps its two-space indent in the Wine
        // frame. Joining on `currentLine ?` dropped them (an empty first
        // word left currentLine empty).
        const testLine = i === 0 ? word : currentLine + ' ' + word;
        const testWidth = this.measureText(testLine);
        if (testWidth > maxWidth && currentLine) {
          lines.push(currentLine);
          currentLine = word;
        } else {
          currentLine = testLine;
        }
      }
      if (currentLine) lines.push(currentLine);
    }

    return lines.length > 0 ? lines : [''];
  }

  /** Get the number of characters in this font */
  get characterCount(): number { return this.charMap.size; }
}
