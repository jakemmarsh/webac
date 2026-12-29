// OBS.visit-tag: a visitor who arrived on a tagged link (?from=discord) keeps the tag on links to our own
// pages, so the game's first report can name where the link was posted (renderer telemetry/VisitSource.ts).
// Nothing is stored and nothing is sent from here.
(() => {
  let tag = '';
  try { tag = (new URLSearchParams(location.search).get('from') || '').trim().toLowerCase(); } catch { return; }
  if (!/^[a-z0-9][a-z0-9-]{0,23}$/.test(tag)) return;
  for (const a of document.querySelectorAll('a[href^="/"]')) {
    const href = a.getAttribute('href');
    if (href.startsWith('//') || /[?&]from=/.test(href)) continue;
    const hash = href.indexOf('#');
    const base = hash < 0 ? href : href.slice(0, hash);
    a.setAttribute('href', `${base}${base.includes('?') ? '&' : '?'}from=${tag}${hash < 0 ? '' : href.slice(hash)}`);
  }
})();
