/**
 * The Veil night sky, step 2: the cloud noise, glow and density (goldens from the approved reference
 * renderer's functions), the cube-face direction table, the glow encoding and the bake fallback.
 */
import { describe, expect, it } from 'vitest';
import {
  bakeFaces, decodeGlow, encodeGlow, faceDir, fbm, hash3, veilDensity, veilGlow, vnoise, type CubeFace,
} from '../packages/renderer/src/dreamweave/gfx/sky/clouds.js';
import { bakeVeilCube } from '../packages/renderer/src/dreamweave/gfx/sky/veilBake.js';
import { GLOW_ENCODE_MAX } from '../packages/renderer/src/dreamweave/gfx/sky/constants.js';

/** [dx, dy, dz, r, g, b, core] from the reference renderer's veil glow() and density() */
const GOLDEN_GLOW: readonly (readonly number[])[] = [
  [0.6763770970748587, -0.35963608187451446, 0.6427876096865393, 0.08350725425803386, 0.05345718066579095, 0.14439678187201488, 0.8],
  [0.6674423866179864, -0.3943916551495964, 0.6316453774817391, 0.09357460475083537, 0.0598492086897142, 0.16177865924607257, 0.7902871638763695],
  [0.7123584663645331, -0.34718039544901064, 0.6099271992743387, 0.05446466877291642, 0.03465933467367409, 0.09407533697140108, 0.7826805863034485],
  [0.6218991080063573, -0.40949816598803335, 0.6674973794055931, 0.06558026781047535, 0.042673389926772, 0.11374191907204705, 0.7590918690248262],
  [0.6805686170599603, -0.2674601007244442, 0.6821227543437935, 0.0868049479257021, 0.05523951231635587, 0.14993581914439452, 0.7332625040927861],
  [0.6426652634105904, -0.49795546325432555, 0.5822557134288735, 0.05240492070621066, 0.03377432764889832, 0.09072895146070073, 0.6501258312230844],
  [0.792800207057641, -0.30470305834901573, 0.5278483474655559, 0.05837334173461765, 0.0371466720129385, 0.10082668117797593, 0.6179028410011589],
  [0.5027883239101308, -0.4602481334258281, 0.7316936223705126, 0.05556182958630454, 0.042702680892794914, 0.09961696276716488, 0.5265355337392833],
  [0.5848247449519337, -0.5429890107185997, 0.6026134349072729, 0.08811479576133767, 0.0574127808417214, 0.15286339727252973, 0.5478206231331842],
  [0.7177965132519911, -0.15003172853014052, 0.6798960552889995, 0.0676187399643874, 0.04303010725006471, 0.11679600539303278, 0.5317657258693348],
  [0.14845250554968492, -0.5540322932223233, 0.8191520442889918, 0.050129629122444085, 0.1563013887663795, 0.14834676176604922, 0.8],
  [0.11761249274898637, -0.5737092740781775, 0.8105707682775516, 0.03327611344665569, 0.10321628972237526, 0.09820628976206205, 0.7806260293431921],
  [0.18407387495033056, -0.579214569321368, 0.7941204513464142, 0.029472395724308143, 0.0924199266449538, 0.08747802563322045, 0.7656197472221471],
  [0.0733943090502176, -0.5428307347590197, 0.8366289911304915, 0.04308063733376708, 0.1332055153577416, 0.12693214825859264, 0.7200130848267698],
  [0.21643840229591146, -0.48570259740681265, 0.8469046019971016, 0.029057185227888485, 0.08093291244900239, 0.08118924632468068, 0.6716859381030691],
  [0.028045390180998546, -0.6376859890221215, 0.7697857075150685, 0.02386327834242663, 0.07359079741556986, 0.07021381708675738, 0.5275689342326916],
  [0.27504869685478855, -0.6279148407973839, 0.7280598650281986, 0.029567835421327935, 0.056598070341029226, 0.06982882391997379, 0.47639965702176784],
  [-0.04853819295313591, -0.47695820516541443, 0.8775847049431929, 0.018431419708968423, 0.05825716836870432, 0.054935136935418565, 0.3455443846831339],
  [-0.04543697100588104, -0.6219925166932652, 0.7817037743566222, 0.025672992440814207, 0.08157048612928502, 0.07672950017568779, 0.3741491329249125],
  [0.3280549048058889, -0.4341326878312894, 0.8389927227271875, 0.032503384959590015, 0.037251826686988815, 0.06436738634785552, 0.3524674070448486],
  [-0.7094064799162225, 0.49673176489215404, 0.49999999999999994, 0.10537982931876966, 0.049590507914715136, 0.06818694838273331, 0.8],
  [-0.6946129271214264, 0.5289561964051029, 0.4875635586879418, 0.06410920114723752, 0.03016903583399413, 0.04148242427174193, 0.7769967930910886],
  [-0.7416408171288614, 0.485255150974892, 0.46313749235056484, 0.09207368397786594, 0.04332879246017221, 0.05957708963273679, 0.7592537512799787],
  [-0.6530800156988762, 0.5422592606120884, 0.5286221593682833, 0.08279383494501069, 0.03896180468000503, 0.05357248143500692, 0.7057391082705453],
  [-0.7308878596367742, 0.4100163042143306, 0.5456093537632916, 0.04201218675512437, 0.019770440825940882, 0.027184356135668712, 0.6497323232483734],
  [-0.6500410246169935, 0.6235762090967467, 0.43428029861302647, 0.08698202129035647, 0.04093271590134422, 0.0562824843643483, 0.4874277206598187],
  [-0.814348669576929, 0.4442775796045569, 0.3734349697323517, 0.06615309644465225, 0.03113086891513047, 0.0428049447583044, 0.4316982731319195],
  [-0.5388160402248431, 0.5852177857489241, 0.6059681658631471, 0.05656364491448068, 0.026618185842108556, 0.036600005532899264, 0.2945793779442758],
  [-0.5904116497533732, 0.663513528202006, 0.45952571389251573, 0.08901651300998532, 0.04189012376940486, 0.05759892018293168, 0.32382387863991974],
  [-0.7821094561114351, 0.2979723472510992, 0.547281718071, 0.049705776690748264, 0.023390953736822716, 0.032162561388131235, 0.3016164680869653],
];
/** [x, y, z, hash3(floor), vnoise, fbm5] */
const GOLDEN_NOISE: readonly (readonly number[])[] = [
  [0.3, 1.7, -2.2, 0.6345039668958634, 0.5206969899103594, 0.49128000569906843],
  [5.5, 5.5, 5.5, 0.4715326747391373, 0.35046111248084344, 0.4209725776448851],
  [-3.1, 0.2, 9.9, 0.6506721121259034, 0.17361919075993082, 0.3970286635835796],
];

const TOL = 1e-12;

describe('Veil cloud noise and glow', () => {
  it('matches the golden hash3 / vnoise / fbm values', () => {
    for (const [x, y, z, h, v, f] of GOLDEN_NOISE) {
      expect(hash3(Math.floor(x), Math.floor(y), Math.floor(z))).toBe(h);
      expect(Math.abs(vnoise(x, y, z) - v)).toBeLessThan(TOL);
      expect(Math.abs(fbm(x, y, z, 5) - f)).toBeLessThan(TOL);
    }
  });

  it('matches the golden glow and density at 30 directions at 1e-12', () => {
    expect(GOLDEN_GLOW.length).toBe(30);
    for (const [dx, dy, dz, r, g, b, core] of GOLDEN_GLOW) {
      const d = [dx, dy, dz];
      const glow = veilGlow(d);
      expect(Math.abs(glow[0] - r)).toBeLessThan(TOL);
      expect(Math.abs(glow[1] - g)).toBeLessThan(TOL);
      expect(Math.abs(glow[2] - b)).toBeLessThan(TOL);
      expect(Math.abs(veilDensity(d).core - core)).toBeLessThan(TOL);
    }
  });

  it('is dark far from every cloud', () => {
    expect(veilGlow([0, 0, -1])).toEqual([0, 0, 0]);
  });
});

describe('Veil cube faces', () => {
  // The WebGL cube-face table (GL spec 3.8.10): per face, [sc, tc, ma] as signed components of the direction.
  const TABLE: Record<number, (r: number[]) => [number, number, number]> = {
    0: (r) => [-r[2], -r[1], r[0]],
    1: (r) => [r[2], -r[1], r[0]],
    2: (r) => [r[0], r[2], r[1]],
    3: (r) => [r[0], -r[2], r[1]],
    4: (r) => [r[0], -r[1], r[2]],
    5: (r) => [-r[0], -r[1], r[2]],
  };

  it('faceDir inverts the spec table for every face at several texel coordinates', () => {
    for (let face = 0; face < 6; face++) {
      for (const [s, t] of [[0.5, 0.5], [0.1, 0.9], [0.75, 0.25], [0.5 / 512, 0.5 / 512], [1 - 0.5 / 512, 0.5]]) {
        const d = faceDir(face as CubeFace, s, t);
        expect(Math.hypot(d[0], d[1], d[2])).toBeCloseTo(1, 12);
        const [sc, tc, ma] = TABLE[face](d);
        expect((sc / Math.abs(ma) + 1) / 2).toBeCloseTo(s, 12);
        expect((tc / Math.abs(ma) + 1) / 2).toBeCloseTo(t, 12);
        // the major axis is the face's own axis and signed to match
        const axis = [0, 0, 1, 1, 2, 2][face], sign = face % 2 === 0 ? 1 : -1;
        expect(Math.sign(d[axis])).toBe(sign);
        expect(Math.abs(d[axis])).toBeGreaterThanOrEqual(Math.abs(d[(axis + 1) % 3]) - 1e-12);
        expect(Math.abs(d[axis])).toBeGreaterThanOrEqual(Math.abs(d[(axis + 2) % 3]) - 1e-12);
      }
    }
  });

  it('face centres look along the six axes', () => {
    const want = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
    for (let f = 0; f < 6; f++) {
      const d = faceDir(f as CubeFace, 0.5, 0.5);
      for (let k = 0; k < 3; k++) expect(d[k]).toBeCloseTo(want[f][k], 12);
    }
  });
});

describe('Veil glow encoding', () => {
  it('round-trips within one quantisation step and clamps', () => {
    expect(encodeGlow(0)).toBe(0);
    expect(encodeGlow(GLOW_ENCODE_MAX)).toBe(255);
    expect(encodeGlow(5)).toBe(255);
    expect(encodeGlow(-1)).toBe(0);
    for (const g of [0.001, 0.01, 0.05, 0.1, 0.2, 0.259]) {
      const back = decodeGlow(encodeGlow(g));
      const step = decodeGlow(Math.min(255, encodeGlow(g) + 1)) - decodeGlow(Math.max(0, encodeGlow(g) - 1));
      expect(Math.abs(back - g)).toBeLessThanOrEqual(step);
    }
  });
});

describe('Veil bake', () => {
  it('bakes six faces of size*size RGBA8 with opaque alpha and some cloud', () => {
    const faces = bakeFaces(16);
    expect(faces.length).toBe(6);
    let lit = 0;
    for (const f of faces) {
      expect(f.length).toBe(16 * 16 * 4);
      for (let i = 0; i < f.length; i += 4) { expect(f[i + 3]).toBe(255); if (f[i] + f[i + 1] + f[i + 2] > 0) lit++; }
    }
    expect(lit).toBeGreaterThan(0);
  });

  it('a texel holds the encoded glow of its direction', () => {
    const size = 16;
    const faces = bakeFaces(size);
    const f = 2, x = 5, y = 9;
    const g = veilGlow(faceDir(f as CubeFace, (x + 0.5) / size, (y + 0.5) / size));
    const i = (y * size + x) * 4;
    expect(faces[f][i]).toBe(encodeGlow(g[0]));
    expect(faces[f][i + 1]).toBe(encodeGlow(g[1]));
    expect(faces[f][i + 2]).toBe(encodeGlow(g[2]));
  });

  it('bakeVeilCube falls back to the main thread when the page has no worker or the worker cannot start', async () => {
    const want = bakeFaces(8);
    for (const makeWorker of [() => null, () => { throw new Error('no worker'); }]) {
      const got = await bakeVeilCube(8, { makeWorker });
      expect(got.length).toBe(6);
      for (let f = 0; f < 6; f++) expect(Array.from(got[f])).toEqual(Array.from(want[f]));
    }
  });

  it('bakeVeilCube takes the worker reply, and falls back when the worker errors', async () => {
    let terminated = 0;
    const reply = [new Uint8Array([1, 2, 3, 255])];
    const okWorker = {
      onmessage: null as null | ((e: { data: unknown }) => void), onerror: null,
      postMessage(m: { size: number }) { expect(m.size).toBe(8); queueMicrotask(() => this.onmessage?.({ data: { faces: reply } })); },
      terminate() { terminated++; },
    };
    const got = await bakeVeilCube(8, { makeWorker: () => okWorker as unknown as Worker });
    expect(got).toBe(reply);
    expect(terminated).toBe(1);
    const badWorker = {
      onmessage: null, onerror: null as null | (() => void),
      postMessage() { queueMicrotask(() => this.onerror?.()); },
      terminate() { terminated++; },
    };
    const fb = await bakeVeilCube(8, { makeWorker: () => badWorker as unknown as Worker });
    expect(fb.length).toBe(6);
    expect(fb[0].length).toBe(8 * 8 * 4);
    expect(terminated).toBe(2);
  });
});
