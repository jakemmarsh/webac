/**
 * Quest markers over NPCs (modelled on scene/Nametags.ts NametagOverlay): pooled small 3D glyphs, chosen four
 * times a second (chooseQuestMarkers) and following their objects every frame. Each marker is a root Group at the
 * follow position (a top-level scene child, so the indoor two-pass draw puts it with its NPC's cell) holding an inner Group (yaw toward the camera, and the mirror) with two meshes: a
 * black BackSide outline shell and the matcap-shaded body. Geometry is shared per glyph kind and materials per
 * status, so a marker costs two draws and no allocations. Matcaps do not read world lights, so the look is the
 * same by day and night.
 */
import * as THREE from 'three';
import { QuestStatus } from './questStatus.js';
import { QUEST_MARKER_COLORS, QUEST_MARKER_MAX, QUEST_MARKER_SIZE, type QuestMarkerChoice } from './questMarkers.js';
import {
  COARSE_DETAIL, GLYPH_HEIGHT, OUTLINE_PAD, QUEST_MARKER_STYLE, askGeometry, bangGeometry, matcap,
} from './questGlyphMesh.js';

export type QuestGlyphKind = 'ask' | 'bang';

/** The glyph kind and colour (CSS) for a status, or null for None (no marker). */
export function questMarkerLook(status: QuestStatus): { kind: QuestGlyphKind; css: string } | null {
  switch (status) {
    case QuestStatus.Available: return { kind: 'ask', css: QUEST_MARKER_COLORS.available };
    case QuestStatus.InProgress: return { kind: 'ask', css: QUEST_MARKER_COLORS.inProgress };
    case QuestStatus.TurnIn: return { kind: 'bang', css: QUEST_MARKER_COLORS.turnIn };
    default: return null;
  }
}

/** Makes the matcap texture for a colour, or null when it cannot be drawn (no 2D canvas). */
export type QuestMatcapFactory = (css: string) => THREE.Texture | null;
export const canvasQuestMatcapFactory: QuestMatcapFactory = (css) => matcap(css, QUEST_MARKER_STYLE);

interface Marker {
  root: THREE.Group;
  inner: THREE.Group;
  outline: THREE.Mesh;
  body: THREE.Mesh;
  status: QuestStatus;
  lift: number;
}

/** Name of every marker root (a top-level scene child). */
export const QUEST_MARKER_NAME = 'quest-marker';

export class QuestMarkerOverlay {
  private markers = new Map<number, Marker>();
  private pool: Marker[] = [];
  private bodyGeo = new Map<QuestGlyphKind, THREE.BufferGeometry>();
  private outlineGeo = new Map<QuestGlyphKind, THREE.BufferGeometry>();
  private bodyMat = new Map<QuestStatus, THREE.Material>();
  private outlineMat: THREE.MeshBasicMaterial | null = null;
  private warm: THREE.Object3D | null = null;
  /** Matcap textures drawn since construction (tests: at most one per status). */
  matcapDraws = 0;

  constructor(
    private readonly scene: THREE.Object3D,
    private readonly matcaps: QuestMatcapFactory = canvasQuestMatcapFactory,
  ) {}

  get count(): number { return this.markers.size; }
  markerOf(guid: number): THREE.Object3D | null { return this.markers.get(guid)?.root ?? null; }

  private geometry(kind: QuestGlyphKind): { body: THREE.BufferGeometry; outline: THREE.BufferGeometry } {
    let body = this.bodyGeo.get(kind);
    let outline = this.outlineGeo.get(kind);
    if (!body || !outline) {
      const build = kind === 'ask' ? askGeometry : bangGeometry;
      body = build(0);
      outline = build(OUTLINE_PAD[QUEST_MARKER_STYLE], COARSE_DETAIL);
      this.bodyGeo.set(kind, body);
      this.outlineGeo.set(kind, outline);
    }
    return { body, outline };
  }

  private material(status: QuestStatus, css: string): THREE.Material {
    let m = this.bodyMat.get(status);
    if (m) return m;
    const texture = this.matcaps(css);
    if (texture) {
      this.matcapDraws++;
      m = new THREE.MeshMatcapMaterial({ matcap: texture, fog: false });
    } else {
      // No canvas: a flat colour still shows (never an invisible marker), and is not retried every tick.
      m = new THREE.MeshBasicMaterial({ color: css, fog: false });
    }
    this.bodyMat.set(status, m);
    return m;
  }

  private outlineMaterial(): THREE.MeshBasicMaterial {
    return this.outlineMat ??= new THREE.MeshBasicMaterial({ color: 0x141414, side: THREE.BackSide, fog: false });
  }

  private makeMarker(): Marker {
    const root = new THREE.Group();
    const inner = new THREE.Group();
    const k = QUEST_MARKER_SIZE / GLYPH_HEIGHT;
    // The world camera mirrors clip-space x (scene/WorldMirror.ts), so the asymmetric "?" would read backwards:
    // mirror it once more here. installMirrorAwareCulling then makes the net face culling come out right.
    inner.scale.set(-k, k, k);
    const outline = new THREE.Mesh();
    const body = new THREE.Mesh();
    for (const m of [outline, body]) {
      // No renderOrder: both meshes are opaque and depth-tested, so draw order does not matter.
      m.raycast = () => {}; // never under the mouse
      inner.add(m);
    }
    root.add(inner);
    root.name = QUEST_MARKER_NAME;
    const marker: Marker = { root, inner, outline, body, status: QuestStatus.None, lift: 0 };
    // Indoors the world draws in two passes (scene/IndoorView.ts): the landscape, a depth clear, then the viewer's
    // cells. Each root is a top-level scene child so it draws in its NPC's pass; the anchor is the NPC's own
    // position (the marker minus its lift), so a marker over an NPC in the viewer's room is not cleared away.
    root.userData.indoorAnchor = (out: THREE.Vector3) =>
      out.set(root.position.x, root.position.y - marker.lift, root.position.z);
    return marker;
  }

  private release(m: Marker): void {
    m.root.visible = false;
    m.root.removeFromParent();
    if (this.pool.length < QUEST_MARKER_MAX) this.pool.push(m);
  }

  /** The markers to show (chooseQuestMarkers). Objects no longer listed lose theirs. */
  setMarkers(choices: readonly QuestMarkerChoice[]): void {
    const keep = new Set<number>();
    for (const c of choices) {
      const look = questMarkerLook(c.status);
      if (!look) continue;
      keep.add(c.guid);
      let m = this.markers.get(c.guid);
      if (!m) {
        m = this.pool.pop() ?? this.makeMarker();
        this.scene.add(m.root);
        this.markers.set(c.guid, m);
      }
      const geo = this.geometry(look.kind);
      m.body.geometry = geo.body;
      m.outline.geometry = geo.outline;
      m.body.material = this.material(c.status, look.css);
      m.outline.material = this.outlineMaterial();
      m.status = c.status;
      m.lift = c.lift;
    }
    for (const [guid, m] of this.markers) {
      if (keep.has(guid)) continue;
      this.release(m);
      this.markers.delete(guid);
    }
  }

  /**
   * Each frame: every marker to its object's drawn place (null: hide it this frame), yawed toward `camera`
   * and held still (no sway or bob: owner ruling 2026-12-01).
   */
  follow(posOf: (guid: number) => { x: number; y: number; z: number } | null, camera: THREE.Camera): void {
    const cp = camera.position;
    for (const [guid, m] of this.markers) {
      const p = posOf(guid);
      if (!p) { m.root.visible = false; continue; }
      m.root.position.set(p.x, p.y + m.lift, p.z);
      m.root.visible = true;
      const face = Math.atan2(cp.x - p.x, cp.z - p.z);
      m.inner.rotation.y = face;
    }
  }

  /**
   * A throwaway marker far below the world that uses the SHARED geometry and materials, for RendererWarmup.precompile:
   * MeshMatcapMaterial and the BackSide outline are new programs, and without it the first marker would compile
   * them mid-frame. The caller adds the returned group to the scene; dispose() removes it.
   */
  warmupObject(): THREE.Object3D {
    if (!this.warm) {
      const m = this.makeMarker();
      const look = questMarkerLook(QuestStatus.Available)!;
      const geo = this.geometry(look.kind);
      m.body.geometry = geo.body;
      m.outline.geometry = geo.outline;
      m.body.material = this.material(QuestStatus.Available, look.css);
      m.outline.material = this.outlineMaterial();
      m.root.position.set(0, -1e5, 0);
      m.root.name = 'quest-marker-warmup';
      this.warm = m.root;
    }
    return this.warm;
  }

  /** Every marker gone (the shared geometry and materials stay). */
  clear(): void {
    if (!this.markers.size) return;
    this.setMarkers([]);
  }

  dispose(): void {
    this.clear();
    this.warm?.removeFromParent();
    this.warm = null;
    for (const g of this.bodyGeo.values()) g.dispose();
    for (const g of this.outlineGeo.values()) g.dispose();
    this.bodyGeo.clear();
    this.outlineGeo.clear();
    for (const m of this.bodyMat.values()) {
      (m as THREE.MeshMatcapMaterial).matcap?.dispose();
      m.dispose();
    }
    this.bodyMat.clear();
    this.outlineMat?.dispose();
    this.outlineMat = null;
    this.pool = [];
  }
}
