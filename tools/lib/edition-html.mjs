/**
 * DreamWeave fork: the page identity of index.html per edition (used by vite.config.ts's transformIndexHtml
 * and tested on the real packages/renderer/index.html).
 *
 * Upstream's index.html names webAC, playwebac.com and its repository (canonical, Open Graph, JSON-LD,
 * the noscript page). The DreamWeave edition keeps none of that: a title, a description and the noscript
 * line, copy supplied by the owner, and no link-preview image. The page also records its edition
 * (`<meta name="acjs-edition">`) so the release tooling can refuse a build made for the other edition.
 */

export const DREAMWEAVE_TITLE = 'DreamWeave';
export const DREAMWEAVE_DESCRIPTION = 'Play DreamWeave, an Asheron\'s Call server, in your web browser.';
export const DREAMWEAVE_NOSCRIPT = 'DreamWeave needs JavaScript. On your first visit it can download the original game files (about 500 MB) with your permission, or use your own copy.';

const NOSCRIPT_MAIN_STYLE = 'max-width: 40em; margin: 3em auto; padding: 0 1em; color: #ddd; font: 16px/1.5 sans-serif;';

/** `edition`: 'dreamweave', 'webac' (upstream's page plus the edition marker) or null (no edition set: the page unchanged). */
export function applyEdition(html, edition) {
  const marker = (e) => `<meta name="acjs-edition" content="${e}" />`;
  if (edition === 'webac') return html.replace('</title>', `</title>\n  ${marker('webac')}`);
  if (edition !== 'dreamweave') return html;
  let out = html;
  const drop = (re) => { out = out.replace(re, ''); };
  out = out.replace(/<title>[\s\S]*?<\/title>/, `<title>${DREAMWEAVE_TITLE}</title>\n  ${marker('dreamweave')}`);
  out = out.replace(/<meta name="description"[^>]*>/, `<meta name="description" content="${DREAMWEAVE_DESCRIPTION}" />`);
  drop(/[ \t]*<link rel="canonical"[^>]*>\n?/g);
  drop(/[ \t]*<meta property="og:[^>]*>\n?/g);
  drop(/[ \t]*<meta name="twitter:[^>]*>\n?/g);
  drop(/[ \t]*<!-- Link previews[\s\S]*?-->\n?/);
  drop(/[ \t]*<!-- What the site is[\s\S]*?-->\n?/);
  drop(/[ \t]*<script type="application\/ld\+json">[\s\S]*?<\/script>\n?/g);
  out = out.replace(/<noscript>[\s\S]*?<\/noscript>/,
    `<noscript>\n    <main style="${NOSCRIPT_MAIN_STYLE}">\n      <p>${DREAMWEAVE_NOSCRIPT}</p>\n    </main>\n  </noscript>`);
  return out;
}
