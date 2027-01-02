/**
 * UX.slow-webkitgtk-browser — does this browser draw without the graphics card?
 *
 * A browser built on WebKitGTK (GNOME Web on Linux) names every chip "Apple GPU", so
 * classifyGpu cannot tell software graphics from a real card. Prod 2026-12-31: a new player's
 * first minutes ran at 0.8-2 s a frame and they left. Seen in GNOME Web 48.5 (user agent
 * "X11; Linux … Version/60.5 Safari/605.1.15", renderer "Apple GPU") in a container without a
 * card, 2027-01-02. So for that browser family alone the boot draws a little and times it.
 *
 * The draw: PROBE_QUADS blended full-canvas triangles of PROBE_SIZE² with four texture reads a
 * pixel, closed by a one-pixel readPixels so the work is really done. Measured: GNOME Web drawing
 * in software on a fast 8-core machine 29-31 ms, Chrome on that machine's own card 1.3-1.7 ms.
 *
 * Slow = the software-graphics adaptation (lower resolution, no MSAA), with nothing shown to the player: a
 * small timed draw can't tell who could play anyway (Jake, 2027-01-02). A doubt means no: the renderer must
 * be the made-up "Apple GPU" name, and the FASTEST of PROBE_ROUNDS draws decides. One busy moment or
 * a card still waking up slows some draws, never all of them; software is slow every time. The draw
 * is about 21 million texture reads, some 5 ms for a 2012 laptop's built-in graphics.
 */
import type { HelpPlatform } from './WebGlDiagnosis.js';

export const PROBE_SIZE = 512;
export const PROBE_QUADS = 20;
/** Timed draws; the first one under SLOW_DRAW_MS ends the probe. */
export const PROBE_ROUNDS = 8;
/** The graphics count as software when even the fastest draw takes this long (ms). */
export const SLOW_DRAW_MS = 25;

const VERTEX = `#version 300 es
void main() { vec2 v = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2); gl_Position = vec4(v * 2.0 - 1.0, 0.0, 1.0); }`;
const FRAGMENT = `#version 300 es
precision highp float;
uniform sampler2D t;
out vec4 o;
void main() {
  vec2 u = gl_FragCoord.xy * 0.01;
  vec4 a = vec4(0.0);
  for (int i = 0; i < 4; i++) a += texture(t, u + float(i) * 0.13);
  o = vec4(a.rgb * 0.2, 0.1);
}`;

/** Linux with a Safari user agent and Apple's name on the graphics: WebKitGTK. Apple's own Safari is never on Linux. */
export function hidesSoftwareGraphics(platform: HelpPlatform, renderer: string | null): boolean {
  return renderer === 'Apple GPU' && platform.browser === 'safari' && (platform.os === 'linux' || platform.os === 'linux_arm');
}

/** The fastest timed draw in ms; null when the browser cannot run the probe. */
export function slowDrawMs(makeCanvas: () => HTMLCanvasElement, now: () => number = () => performance.now()): number | null {
  let gl: WebGL2RenderingContext | null = null;
  try {
    const canvas = makeCanvas();
    canvas.width = canvas.height = PROBE_SIZE;
    gl = canvas.getContext('webgl2');
    if (!gl) return null;
    const g = gl;
    const program = g.createProgram();
    for (const [type, source] of [[g.VERTEX_SHADER, VERTEX], [g.FRAGMENT_SHADER, FRAGMENT]] as const) {
      const shader = g.createShader(type);
      if (!shader) return null;
      g.shaderSource(shader, source);
      g.compileShader(shader);
      g.attachShader(program, shader);
    }
    g.linkProgram(program);
    if (!g.getProgramParameter(program, g.LINK_STATUS)) return null;
    g.useProgram(program);
    g.bindTexture(g.TEXTURE_2D, g.createTexture());
    const texels = new Uint8Array(64 * 64 * 4).map((_, i) => (i * 31) & 255);
    g.texImage2D(g.TEXTURE_2D, 0, g.RGBA, 64, 64, 0, g.RGBA, g.UNSIGNED_BYTE, texels);
    g.generateMipmap(g.TEXTURE_2D);
    g.enable(g.BLEND);
    g.blendFunc(g.SRC_ALPHA, g.ONE_MINUS_SRC_ALPHA);
    const pixel = new Uint8Array(4);
    const draw = (quads: number): number => {
      const from = now();
      for (let i = 0; i < quads; i++) g.drawArrays(g.TRIANGLES, 0, 3);
      g.readPixels(0, 0, 1, 1, g.RGBA, g.UNSIGNED_BYTE, pixel);
      return now() - from;
    };
    // The first draw pays for the shader's compilation.
    draw(1);
    let fastest = Infinity;
    for (let i = 0; i < PROBE_ROUNDS && !(fastest < SLOW_DRAW_MS); i++) fastest = Math.min(fastest, draw(PROBE_QUADS));
    return Number.isFinite(fastest) ? fastest : null;
  } catch {
    return null;
  } finally {
    try { (gl?.getExtension('WEBGL_lose_context') as { loseContext(): void } | null | undefined)?.loseContext(); } catch { /* best effort */ }
  }
}
