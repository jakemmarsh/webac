/**
 * Quest markers over NPCs (modelled on scene/Nametags.ts NametagOverlay): pooled camera-facing sprites, chosen
 * four times a second (chooseQuestMarkers) and following their objects every frame. Three glyph textures
 * (yellow "?", grey "?", green "!") are drawn once and shared by every sprite.
 */
import * as THREE from 'three';
import { QuestStatus } from './questStatus.js';
import { QUEST_MARKER_COLORS, QUEST_MARKER_MAX, QUEST_MARKER_SIZE, type QuestMarkerChoice } from './questMarkers.js';

export const QUEST_GLYPH_PX = 128;

export function questGlyphSpec(status: QuestStatus): { char: string; css: string } | null {
  switch (status) {
    case QuestStatus.Available: return { char: '?', css: QUEST_MARKER_COLORS.available };
    case QuestStatus.InProgress: return { char: '?', css: QUEST_MARKER_COLORS.inProgress };
    case QuestStatus.TurnIn: return { char: '!', css: QUEST_MARKER_COLORS.turnIn };
    default: return null;
  }
}

/** Draws one glyph: a bold character in `css` with a dark outline, centred in a size x size square. */
export function drawQuestGlyph(ctx: CanvasRenderingContext2D, size: number, char: string, css: string): void {
  ctx.clearRect(0, 0, size, size);
  ctx.font = `bold ${Math.round(size * 0.82)}px Arial, Arimo, "Liberation Sans", Helvetica, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.lineWidth = Math.round(size * 0.12);
  ctx.strokeStyle = '#141414';
  ctx.strokeText(char, size / 2, size * 0.54);
  ctx.fillStyle = css;
  ctx.fillText(char, size / 2, size * 0.54);
}

/** Makes the texture for a status, or null when it cannot be drawn (no 2D canvas). */
export type QuestGlyphFactory = (status: QuestStatus) => THREE.Texture | null;

export const canvasQuestGlyphFactory: QuestGlyphFactory = (status) => {
  const spec = questGlyphSpec(status);
  if (!spec || typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = QUEST_GLYPH_PX;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  drawQuestGlyph(ctx, QUEST_GLYPH_PX, spec.char, spec.css);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  // The world camera carries a mirror on X (see scene/Nametags.ts nametagTextureFromCanvas): flip once to cancel it.
  texture.repeat.x = -1;
  texture.offset.x = 1;
  return texture;
};

interface Marker { sprite: THREE.Sprite; status: QuestStatus; lift: number }

export class QuestMarkerOverlay {
  readonly group = new THREE.Group();
  private markers = new Map<number, Marker>();
  private pool: THREE.Sprite[] = [];
  private materials = new Map<QuestStatus, THREE.SpriteMaterial>();
  /** Statuses whose glyph failed to draw: not retried every selection tick. */
  private failed = new Set<QuestStatus>();
  /** Glyph textures drawn since construction (tests: at most one per status). */
  glyphDraws = 0;

  constructor(private readonly scene: THREE.Object3D, private readonly glyphs: QuestGlyphFactory = canvasQuestGlyphFactory) {
    this.group.name = 'quest-markers';
  }

  get count(): number { return this.markers.size; }
  spriteOf(guid: number): THREE.Sprite | null { return this.markers.get(guid)?.sprite ?? null; }

  private material(status: QuestStatus): THREE.SpriteMaterial | null {
    let m = this.materials.get(status);
    if (m) return m;
    if (this.failed.has(status)) return null;
    const texture = this.glyphs(status);
    if (!texture) { this.failed.add(status); return null; }
    this.glyphDraws++;
    m = new THREE.SpriteMaterial({ map: texture, transparent: true, depthTest: true, depthWrite: false, fog: false });
    this.materials.set(status, m);
    return m;
  }

  private sprite(mat: THREE.SpriteMaterial): THREE.Sprite {
    const s = this.pool.pop() ?? new THREE.Sprite(mat);
    s.center.set(0.5, 0);
    s.renderOrder = 12;
    s.raycast = () => {}; // never under the mouse
    s.scale.set(QUEST_MARKER_SIZE, QUEST_MARKER_SIZE, 1);
    return s;
  }

  private release(m: Marker): void {
    m.sprite.visible = false;
    m.sprite.removeFromParent();
    if (this.pool.length < QUEST_MARKER_MAX) this.pool.push(m.sprite);
  }

  /** The markers to show (chooseQuestMarkers). Objects no longer listed lose theirs. */
  setMarkers(choices: readonly QuestMarkerChoice[]): void {
    const keep = new Set<number>();
    for (const c of choices) {
      const mat = this.material(c.status);
      if (!mat) continue; // glyph not drawable: no marker (never a blank sprite)
      keep.add(c.guid);
      let m = this.markers.get(c.guid);
      if (!m) {
        m = { sprite: this.sprite(mat), status: c.status, lift: c.lift };
        this.group.add(m.sprite);
        this.markers.set(c.guid, m);
      }
      m.status = c.status;
      m.lift = c.lift;
      m.sprite.material = mat;
    }
    for (const [guid, m] of this.markers) {
      if (keep.has(guid)) continue;
      this.release(m);
      this.markers.delete(guid);
    }
    if (this.markers.size && !this.group.parent) this.scene.add(this.group);
    else if (!this.markers.size && this.group.parent) this.group.removeFromParent();
  }

  /** Each frame: every marker to its object's drawn place (null: hide it this frame). */
  follow(posOf: (guid: number) => { x: number; y: number; z: number } | null): void {
    for (const [guid, m] of this.markers) {
      const p = posOf(guid);
      if (!p) { m.sprite.visible = false; continue; }
      m.sprite.position.set(p.x, p.y + m.lift, p.z);
      m.sprite.visible = true;
    }
  }

  /** Every marker gone (the shared glyph textures stay). */
  clear(): void {
    if (!this.markers.size && !this.group.parent) return;
    this.setMarkers([]);
  }

  dispose(): void {
    this.clear();
    for (const m of this.materials.values()) { m.map?.dispose(); m.dispose(); }
    this.materials.clear();
    this.failed.clear();
    this.pool = [];
  }
}
