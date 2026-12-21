/**
 * UITextureLoader — loads DAT file textures for use in DOM elements.
 *
 * Converts DAT textures (0x06xxxxxx) to data URLs for use as CSS
 * backgrounds, img sources, etc.
 *
 * AUDIT.canvas2d-other-kinds (2026-12-21): the stretched-canvas and 9-slice
 * renderers and their canvas cache (one kept canvas per texture + size, never
 * evicted) had no caller left and are gone; a cache of canvases here would
 * need a bound and a release on eviction (CanvasBacking releaseCanvas).
 */
import type { TextureManager } from '../models/TextureManager.js';
import { datMissEpoch, noDatMissSince } from '@ac/dat-parser/streaming/DatMiss.js';
import { releaseCanvas } from './CanvasBacking.js';

export class UITextureLoader {
  private textureManager: TextureManager;
  private dataUrlCache = new Map<string, string>();

  constructor(textureManager: TextureManager) {
    this.textureManager = textureManager;
  }

  /**
   * Get a texture as a data URL string for use in CSS or <img> elements.
   * Handles both SurfaceTexture (0x05) and direct Texture (0x06) IDs.
   *
   * @param textureId - DAT texture ID (0x06xxxxxx or 0x05xxxxxx)
   * @param paletteId - Optional palette ID (0x04xxxxxx) for palette-indexed textures.
   *   If provided, the texture is recolored using this palette instead of its default.
   */
  getTextureDataURL(textureId: number, paletteId?: number): string | null {
    if (!textureId) return null;
    const key = paletteId ? `tex:${textureId}:pal:${paletteId}` : `tex:${textureId}`;
    const cached = this.dataUrlCache.get(key);
    if (cached) return cached;

    // Streamed DATs: a texture decoded while its 0x04 palette was not resident
    // (TextureManager's palette-less toRGBA fallback) is drawn but not cached.
    const missEpoch = datMissEpoch();
    try {
      // JPEG-format DAT textures (format 0x1f4, e.g. the full-screen chargen
      // background 0x06004d26) have no RGBA pixel data — getIconDataURL
      // returns null for them, so try the direct JPEG path first.
      const url = this.textureManager.getJPEGDataURL(textureId)
        ?? this.textureManager.getIconDataURL(textureId, paletteId);
      if (!url) return null;
      if (noDatMissSince(missEpoch)) this.dataUrlCache.set(key, url);
      return url;
    } catch {
      // Guard against zero-dimension or missing textures
      return null;
    }
  }

  /**
   * Get a texture as a data URL with its alpha channel scaled by `alphaMultiplier`
   * (0..1). Several DAT UI backgrounds (e.g. the classic_chat window textures
   * 0x0600114d/0x06001115/0x0600113a) are fully opaque R8G8B8 with no per-pixel
   * alpha — the retail client dims them at runtime via a material-opacity call
   * (ChatInterface::SetOpacity/SetActiveOpacity/SetDefaultOpacity in the
   * decompiled client) instead. Baking the alpha into the image (rather than
   * CSS `opacity` on the element) lets that dimming apply to just the
   * background layer without fading DOM content stacked on top of it.
   */
  getTextureDataURLWithAlpha(textureId: number, alphaMultiplier: number, paletteId?: number): string | null {
    if (!textureId) return null;
    const clamped = Math.max(0, Math.min(1, alphaMultiplier));
    const key = paletteId
      ? `tex:${textureId}:pal:${paletteId}:alpha:${clamped}`
      : `tex:${textureId}:alpha:${clamped}`;
    const cached = this.dataUrlCache.get(key);
    if (cached) return cached;

    const missEpoch = datMissEpoch();
    const rgba = this.textureManager.getIconRGBA(textureId, paletteId);
    if (!rgba) return null;

    const canvas = document.createElement('canvas');
    canvas.width = rgba.width;
    canvas.height = rgba.height;
    const ctx = canvas.getContext('2d')!;
    const imageData = ctx.createImageData(rgba.width, rgba.height);
    const src = rgba.data;
    const dst = imageData.data;
    for (let i = 0; i < src.length; i += 4) {
      dst[i] = src[i];
      dst[i + 1] = src[i + 1];
      dst[i + 2] = src[i + 2];
      dst[i + 3] = Math.round(src[i + 3] * clamped);
    }
    ctx.putImageData(imageData, 0, 0);

    const url = canvas.toDataURL('image/png');
    releaseCanvas(canvas);
    if (noDatMissSince(missEpoch)) this.dataUrlCache.set(key, url);
    return url;
  }

  /**
   * Get a texture as a CSS background-image url() value.
   */
  getTextureAsCSS(textureId: number, paletteId?: number): string | null {
    const url = this.getTextureDataURL(textureId, paletteId);
    if (!url) return null;
    return `url(${url})`;
  }

  /**
   * Apply a DAT texture as background to a DOM element.
   */
  applyTextureBackground(element: HTMLElement, textureId: number, paletteId?: number): boolean {
    const url = this.getTextureDataURL(textureId, paletteId);
    if (!url) return false;
    element.style.backgroundImage = `url(${url})`;
    element.style.backgroundSize = 'cover';
    element.style.backgroundRepeat = 'no-repeat';
    return true;
  }

  /** Clear all caches. */
  clear(): void {
    this.dataUrlCache.clear();
  }
}
