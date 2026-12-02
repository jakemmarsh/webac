/**
 * The Veil night sky, step 1: the star catalog. Goldens were computed from the approved reference renderer's
 * own functions (veil variant), so a change to the seed, the draw order or the arithmetic fails here.
 */
import { describe, expect, it } from 'vitest';
import { buildCatalog } from '../packages/renderer/src/dreamweave/gfx/sky/catalog.js';
import { CONST } from '../packages/renderer/src/dreamweave/gfx/sky/constellations.js';
import { VEIL_EXTRA_BRIGHT_COUNT, VEIL_CLUSTER_COUNT, VEIL_FIELD_STAR_COUNT } from '../packages/renderer/src/dreamweave/gfx/sky/constants.js';
import { dirAzAlt } from '../packages/renderer/src/dreamweave/gfx/sky/skyMath.js';

const GOLDEN_COUNT = 34153;
const GOLDEN_SUMS = { m: 223289.59754756934, r: 30126.001619693612, g: 29500.992548532035, b: 30436.209753050796, x: 1183.1061572510362, y: -930.9890372691273, z: 3627.7082440470385 };
/** [index, dx, dy, dz, mag, r, g, b] */
const GOLDEN_STARS: readonly (readonly number[])[] = [
  [0, -0.5382846749680912, 0.5851719919995959, 0.6064844173379242, 7.5945205947356875, 0.6152253941103232, 0.7114928681512966, 1],
  [1797, 0.515631168694792, -0.49479960686931157, 0.6994982822798193, 5.546625167617517, 1, 0.8428688303264332, 0.6707257156132483],
  [3594, -0.8486523352439033, -0.5040411155376064, 0.16041124565526843, 7.479330522959687, 0.6378917402825227, 0.7287192912421682, 1],
  [5392, 0.1617112194000473, -0.3872468079136147, -0.907683530356735, 6.90224514214926, 0.806626688652471, 0.8566332376003266, 0.999458975994996],
  [7189, -0.7836363350706289, 0.40753919346040424, 0.46885594818741083, 7.25137404313182, 0.6078431372549019, 0.7058823529411765, 1],
  [8987, 0.17591253469078766, 0.8192543618029005, 0.54578115651384, 6.787815833643911, 1, 0.972709602311838, 0.9373098414866071],
  [10784, 0.4875717900968119, -0.30423295711297677, 0.8183618132025003, 7.587507469843422, 1, 0.8985861393166523, 0.7326338367134917],
  [12582, 0.6075113569518612, 0.19127290914307932, 0.7709374977275729, 4.607107043963699, 1, 0.9683774260511877, 0.9240726362457317],
  [14379, 0.707055627879012, -0.3822664042211096, 0.594932546839118, 7.417715037414965, 0.7813513106027362, 0.8377485646855306, 1],
  [16177, 0.6388521821032841, -0.6329999580650449, 0.4372401428408921, 5.677005251249026, 0.7279998005605212, 0.797201417053447, 1],
  [17974, 0.4040868739209911, -0.9137508290855881, 0.042109626810997725, 6.58052942576891, 1, 0.9709999988900097, 0.9320860532532428],
  [19772, 0.06626182842547651, -0.15601765244357477, 0.9855292295105755, 7.595538377176928, 1, 0.9115382258477164, 0.7503973022906802],
  [21569, -0.41937987718200437, -0.08449380595132032, 0.9038701872341335, 6.217243340198776, 1, 0.8298241393458025, 0.6562316145236585],
  [23367, 0.047747392404907704, 0.6464014630638418, 0.7615020256489515, 7.182316545063321, 0.6078431372549019, 0.7058823529411765, 1],
  [25164, -0.11545337400297351, 0.8518472081719799, 0.5109078707173467, 3.3419991179843738, 0.8207371888207454, 0.8656639577080222, 0.9966368759613411],
  [26962, -0.15384615340408458, 0.976648782158082, -0.14996171975508332, 7.594673698730778, 0.6078431372549019, 0.7058823529411765, 1],
  [28759, 0.5363611169948559, -0.7984710873320277, -0.2734239837154746, 7.146662051300335, 0.8334089413577435, 0.873773879331701, 0.9941025254539415],
  [30557, -0.36340809373709154, -0.447521048775718, 0.8171043191105127, 7.440221611434849, 1, 0.8333398087048063, 0.6601379138114406],
  [32354, 0.3063571178643242, -0.5281412580023628, 0.791967251803726, 6.409234117320806, 1, 0.8729410751792146, 0.7041393210052275],
  [34152, -0.1033925270168821, -0.8219515873668907, 0.5600942540163328, 2.9, 0.8823529411764706, 0.9050980392156863, 0.984313725490196],
];

const FIGURE_COUNTS = [5, 8, 8, 7, 9, 8, 6, 5, 7, 8, 2, 7];
const TOL = 1e-12;

describe('Veil star catalog', () => {
  const cat = buildCatalog();

  it('has the golden total, split into field, bright, cluster and figure stars', () => {
    const figStars = FIGURE_COUNTS.reduce((a, b) => a + b, 0);
    expect(cat.count).toBe(GOLDEN_COUNT);
    expect(cat.count).toBe(VEIL_FIELD_STAR_COUNT + VEIL_EXTRA_BRIGHT_COUNT + VEIL_CLUSTER_COUNT + figStars);
    expect(cat.dir.length).toBe(cat.count * 3);
    expect(cat.mag.length).toBe(cat.count);
    expect(cat.rgb.length).toBe(cat.count * 3);
  });

  it('has the twelve figures with their star counts, as the last stars in CONST order', () => {
    expect(cat.figures.map((f) => f.count)).toEqual(FIGURE_COUNTS);
    expect(cat.figures.map((f) => f.name)).toEqual(CONST.map((f) => f.name));
    let next = cat.count - FIGURE_COUNTS.reduce((a, b) => a + b, 0);
    for (const f of cat.figures) { expect(f.first).toBe(next); next += f.count; }
    expect(next).toBe(cat.count);
  });

  it('keeps every figure line inside its figure', () => {
    for (const f of cat.figures) for (const [a, b] of f.lines) { expect(a).toBeLessThan(f.count); expect(b).toBeLessThan(f.count); }
  });

  it('puts the Anchor pole star (figure 0, star 0) at az 0, alt 48', () => {
    const i = cat.figures[0].first;
    const want = dirAzAlt(0, 48);
    for (let k = 0; k < 3; k++) expect(Math.abs(cat.dir[i * 3 + k] - want[k])).toBeLessThan(TOL);
    expect(cat.mag[i]).toBe(0.6);
  });

  it('matches 20 golden stars at 1e-12', () => {
    for (const [i, dx, dy, dz, m, r, g, b] of GOLDEN_STARS) {
      expect(Math.abs(cat.dir[i * 3] - dx), `star ${i} x`).toBeLessThan(TOL);
      expect(Math.abs(cat.dir[i * 3 + 1] - dy), `star ${i} y`).toBeLessThan(TOL);
      expect(Math.abs(cat.dir[i * 3 + 2] - dz), `star ${i} z`).toBeLessThan(TOL);
      expect(Math.abs(cat.mag[i] - m), `star ${i} mag`).toBeLessThan(TOL);
      expect(Math.abs(cat.rgb[i * 3] - r), `star ${i} r`).toBeLessThan(TOL);
      expect(Math.abs(cat.rgb[i * 3 + 1] - g), `star ${i} g`).toBeLessThan(TOL);
      expect(Math.abs(cat.rgb[i * 3 + 2] - b), `star ${i} b`).toBeLessThan(TOL);
    }
  });

  it('matches the golden sums of magnitude, colour and direction within 1e-8', () => {
    let m = 0, r = 0, g = 0, b = 0, x = 0, y = 0, z = 0;
    for (let i = 0; i < cat.count; i++) {
      m += cat.mag[i]; r += cat.rgb[i * 3]; g += cat.rgb[i * 3 + 1]; b += cat.rgb[i * 3 + 2];
      x += cat.dir[i * 3]; y += cat.dir[i * 3 + 1]; z += cat.dir[i * 3 + 2];
    }
    for (const [got, want] of [[m, GOLDEN_SUMS.m], [r, GOLDEN_SUMS.r], [g, GOLDEN_SUMS.g], [b, GOLDEN_SUMS.b], [x, GOLDEN_SUMS.x], [y, GOLDEN_SUMS.y], [z, GOLDEN_SUMS.z]]) {
      expect(Math.abs(got - want)).toBeLessThan(1e-8);
    }
  });

  it('is deterministic and every direction is a unit vector', () => {
    const again = buildCatalog();
    expect(Array.from(again.dir.subarray(0, 300))).toEqual(Array.from(cat.dir.subarray(0, 300)));
    for (let i = 0; i < cat.count; i++) {
      const l = Math.hypot(cat.dir[i * 3], cat.dir[i * 3 + 1], cat.dir[i * 3 + 2]);
      if (Math.abs(l - 1) > 1e-12) throw new Error(`star ${i} is not unit length: ${l}`);
    }
  });
});
