/**
 * The twelve constellation figures, ported verbatim from the approved reference renderer (names, points, lines).
 * Each point is [dx, dy, magnitude, colourT] in degrees of tangent offset from the figure's (az, alt) centre.
 */
export interface ConstellationDef {
  readonly name: string;
  readonly az: number;
  readonly alt: number;
  readonly rot: number;
  readonly pts: readonly (readonly [number, number, number, number])[];
  readonly lines: readonly (readonly [number, number])[];
}

/** The Portal's ring of seven plus its centre star (the reference's inline Array.from expression, unchanged). */
const PORTAL_PTS = Array.from({ length: 7 }, (_, i) => { const a = i / 7 * Math.PI * 2; return [4.2 * Math.sin(a), 4.2 * Math.cos(a), i === 0 ? 1.1 : 2.2 + (i % 3) * 0.25, 0.15]; }).concat([[0, 0, 3.1, 0.05]]) as [number, number, number, number][];

export const CONST: readonly ConstellationDef[] = [
  { name: 'The Anchor (pole star)', az: 0, alt: 48, rot: 0, pts: [[0, 0, 0.6, 0.35], [0, -3.2, 2.4, 0.5], [-2.2, -5.2, 2.7, 0.5], [2.2, -5.2, 2.7, 0.5], [0, -6.2, 3.0, 0.5]], lines: [[0, 1], [1, 4], [2, 4], [4, 3]] },
  { name: 'The Portal', az: 148, alt: 56, rot: 10, pts: PORTAL_PTS, lines: [[0, 1], [1, 2], [2, 3], [3, 4], [4, 5], [5, 6], [6, 0]] },
  { name: "The Lugian's Hammer", az: 214, alt: 33, rot: -28, pts: [[0, -9, 2.6, 0.7], [0, -5, 2.4, 0.7], [0, -1, 2.3, 0.7], [0, 2.5, 1.6, 0.85], [-4, 3.5, 1.9, 0.8], [4, 3.5, 2.0, 0.8], [-4, 1.2, 2.5, 0.8], [4, 1.2, 2.5, 0.8]], lines: [[0, 1], [1, 2], [2, 3], [4, 5], [4, 6], [5, 7], [6, 7]] },
  { name: "The Wanderer's Spear", az: 38, alt: 30, rot: 62, pts: [[-11, 0, 2.5, 0.5], [-6, 0.4, 2.3, 0.5], [-1, 0.6, 2.2, 0.45], [4, 0.5, 2.0, 0.4], [9, 0.2, 1.4, 0.3], [11.5, 1.6, 2.6, 0.3], [11.5, -1.3, 2.6, 0.3]], lines: [[0, 1], [1, 2], [2, 3], [3, 4], [4, 5], [4, 6]] },
  { name: 'The Hollow Crown', az: 92, alt: 28, rot: 4, pts: [[-6, 0, 2.3, 0.55], [-2, 0, 2.6, 0.55], [2, 0, 2.6, 0.55], [6, 0, 2.3, 0.55], [-6.5, 5.5, 1.9, 0.6], [0, 7, 1.3, 0.6], [6.5, 5.5, 1.9, 0.6], [-3.2, 2.8, 3.2, 0.6], [3.2, 2.8, 3.2, 0.6]], lines: [[0, 1], [1, 2], [2, 3], [0, 4], [4, 7], [7, 5], [5, 8], [8, 6], [6, 3]] },
  { name: 'The Scarab', az: 296, alt: 52, rot: 20, pts: [[0, 3, 1.8, 0.9], [-2, 0, 2.2, 0.85], [2, 0, 2.2, 0.85], [0, -3.5, 2.0, 0.9], [-4.5, 2, 3.0, 0.8], [4.5, 2, 3.0, 0.8], [-4.8, -2.5, 3.0, 0.8], [4.8, -2.5, 3.0, 0.8]], lines: [[0, 1], [0, 2], [1, 3], [2, 3], [1, 4], [2, 5], [1, 6], [2, 7]] },
  { name: 'The Wisp', az: 258, alt: 18, rot: 0, pts: [[0, 0, 1.2, 0.1], [2.5, 1.5, 2.3, 0.15], [5, 1, 2.6, 0.2], [7, -1, 2.8, 0.25], [9.5, -1.5, 3.0, 0.3], [12, 0, 3.3, 0.3]], lines: [[0, 1], [1, 2], [2, 3], [3, 4], [4, 5]] },
  { name: 'The Shard', az: 30, alt: 72, rot: 15, pts: [[0, 6, 1.9, 0.2], [-1.8, 0, 2.3, 0.2], [1.8, 0, 2.3, 0.2], [0, -5, 2.1, 0.2], [0, 0.4, 2.9, 0.05]], lines: [[0, 1], [0, 2], [1, 3], [2, 3]] },
  { name: 'The Tusker', az: 334, alt: 22, rot: -6, pts: [[0, 0, 1.7, 0.95], [-2.5, 2, 2.4, 0.9], [2.5, 2, 2.4, 0.9], [-4, -2, 2.6, 0.9], [-5, -5, 2.9, 0.9], [4, -2, 2.6, 0.9], [5, -5, 2.9, 0.9]], lines: [[1, 0], [0, 2], [1, 2], [0, 3], [3, 4], [0, 5], [5, 6]] },
  { name: "The Drudge's Claw", az: 122, alt: 12, rot: 8, pts: [[0, 0, 2.0, 0.7], [0, 2.5, 2.4, 0.7], [-3, 5, 2.7, 0.7], [-4, 8, 3.0, 0.7], [0, 6, 2.6, 0.7], [0, 9, 3.0, 0.7], [3, 5, 2.7, 0.7], [4, 8, 3.0, 0.7]], lines: [[0, 1], [1, 2], [2, 3], [1, 4], [4, 5], [1, 6], [6, 7]] },
  { name: 'The Twin Lanterns', az: 190, alt: 76, rot: 0, pts: [[-1.1, 0, 0.9, 0.0], [1.1, 0.3, 1.0, 1.0]], lines: [[0, 1]] },
  { name: "The Ferryman's Oar", az: 178, alt: 40, rot: 35, pts: [[-8, 0, 2.6, 0.4], [-4, 0.5, 2.7, 0.4], [0, 0.6, 2.5, 0.4], [4, 0.3, 2.4, 0.4], [7, 1.4, 2.2, 0.35], [7.5, -1, 2.3, 0.35], [9.5, 0.2, 2.9, 0.35]], lines: [[0, 1], [1, 2], [2, 3], [3, 4], [3, 5], [4, 6], [5, 6]] },
];
