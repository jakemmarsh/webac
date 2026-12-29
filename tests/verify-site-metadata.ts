// @vitest-environment happy-dom
/**
 * SITE.link-preview-metadata — playwebac.com's page metadata: a title,
 * a description and the Open Graph / Twitter tags that link previews
 * (Discord, Reddit, Slack, iMessage) read. The og:image must be a file the
 * web image actually serves: deploy/web/site/ is copied into Caddy's /srv.
 * SITE.seo-basics adds structured data, crawler-readable page text (SITE.home-text moved it out of <noscript>),
 * robots.txt, sitemap.xml and llms.txt.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(__dirname, '..');
const html = readFileSync(resolve(ROOT, 'packages/renderer/index.html'), 'utf8');
const doc = new DOMParser().parseFromString(html, 'text/html');
const meta = (attr: 'name' | 'property', key: string) =>
  doc.querySelector(`meta[${attr}="${key}"]`)?.getAttribute('content') ?? null;

/** JPEG frame size from the first SOFn marker. */
function jpegSize(buf: Buffer): { width: number; height: number } {
  let i = 2;
  while (i < buf.length) {
    const marker = buf[i + 1];
    const len = buf.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    i += 2 + len;
  }
  throw new Error('no SOF marker');
}

describe('site metadata', () => {
  it('names the site and describes it', () => {
    expect(doc.title).toContain('webAC');
    expect(meta('name', 'description')).toMatch(/Asheron's Call/);
    expect(doc.querySelector('link[rel="canonical"]')?.getAttribute('href')).toBe('https://playwebac.com/');
  });

  it('has the Open Graph and Twitter tags a link preview reads', () => {
    for (const key of ['og:type', 'og:site_name', 'og:url', 'og:title', 'og:description', 'og:image', 'og:image:alt']) {
      expect(meta('property', key), key).toBeTruthy();
    }
    expect(meta('name', 'twitter:card')).toBe('summary_large_image');
  });

  it('points og:image at a shipped file of the declared size', () => {
    const url = new URL(meta('property', 'og:image')!);
    expect(url.origin).toBe('https://playwebac.com');
    const file = resolve(ROOT, 'deploy/web/site', url.pathname.slice(1));
    expect(statSync(file).size).toBeLessThan(5 * 1024 * 1024); // Open Graph consumers cap images at ~5–8 MB
    const { width, height } = jpegSize(readFileSync(file));
    expect(String(width)).toBe(meta('property', 'og:image:width'));
    expect(String(height)).toBe(meta('property', 'og:image:height'));
  });

  it('the web image serves deploy/web/site/ from the site root', () => {
    const lines = readFileSync(resolve(ROOT, 'deploy/web/Dockerfile'), 'utf8').split('\n');
    const caddyStage = lines.findIndex((l) => /^FROM .*caddy/.test(l));
    const copy = lines.findIndex((l) => l.trim() === 'COPY deploy/web/site/ /srv/');
    expect(caddyStage).toBeGreaterThan(-1);
    expect(copy).toBeGreaterThan(caddyStage);
  });
});

describe('search and answer-engine basics', () => {
  const site = (f: string) => readFileSync(resolve(ROOT, 'deploy/web/site', f), 'utf8');

  it('carries valid schema.org JSON-LD for the web app', () => {
    const blocks = [...doc.querySelectorAll('script[type="application/ld+json"]')];
    expect(blocks).toHaveLength(1);
    const ld = JSON.parse(blocks[0].textContent ?? '');
    expect(ld['@context']).toBe('https://schema.org');
    expect(ld['@type']).toBe('WebApplication');
    expect(ld.url).toBe('https://playwebac.com/');
    expect(ld.isAccessibleForFree).toBe(true);
    expect(ld.image).toBe(meta('property', 'og:image'));
    expect(ld.sameAs).toContain('https://github.com/jakemmarsh/webac');
  });

  it('has readable text in the page itself naming the game, the servers and the source (SITE.home-text)', () => {
    // Real markup, not <noscript>: a crawler that runs the page sees it, and so does a player who scrolls.
    expect(doc.querySelector('noscript')).toBeNull();
    const intro = doc.querySelector('body > main#site-intro');
    expect(intro).not.toBeNull();
    expect(intro!.querySelectorAll('h1')).toHaveLength(1);
    expect(intro!.querySelector('h1')!.textContent).toContain("Asheron's Call");
    const text = intro!.innerHTML;
    for (const word of ['ACE', 'Dark Majesty', 'AC1999', 'GDLE', 'https://github.com/jakemmarsh/webac', 'not affiliated']) expect(text).toContain(word);
    // The game canvas stays first in the body, the text after it.
    expect(doc.body.firstElementChild?.id).toBe('game-canvas');
    expect(doc.body.children[1]?.id).toBe('site-intro');
  });

  it('the page text shows only before the game UI or on the launcher, and its fonts and art are files the site ships', () => {
    const css = doc.querySelector('style')!.textContent ?? '';
    // Hidden by default: every state the two launcher / pre-boot rules don't name keeps the fixed page.
    expect(css).toMatch(/#site-intro \{ display: none; \}/);
    expect(css).toMatch(/html, body \{ width: 100%; height: 100%; overflow: hidden;/);
    const shown = css.split('\n').filter((l) => l.includes('#site-intro { display: block; }'));
    expect(shown).toHaveLength(1);
    expect(shown[0].trim().split(' #site-intro')[0]).toBe('html:not(:has(#game-ui-screens))');
    expect(shown[0]).toContain('html:has(#launcher-inner[data-mode="launcher"]) #site-intro');
    const files = [...css.matchAll(/url\((\/s\/[^)]+)\)/g)].map((m) => m[1]);
    expect(files.length).toBeGreaterThan(3);
    for (const f of files) expect(existsSync(resolve(ROOT, 'deploy/web/site', f.slice(1))), f).toBe(true);
  });

  it('the page text links the site\'s pages (root-relative, trailing slash), and og:image:alt states no world count', () => {
    const links = [...doc.querySelectorAll('#site-intro .cards a')].map(a => [a.textContent, a.getAttribute('href')]);
    expect(links).toEqual([
      ["How to play Asheron's Call", '/how-to-play-asherons-call/'],
      ["Asheron's Call servers", '/servers/'],
      ['Mac & Linux', '/mac-linux/'],
      ['Classic and 1999 eras', '/eras/'],
      ['Play with your AI', '/play-with-ai/'],
      ['About & FAQ', '/about/'],
    ]);
    const alt = doc.querySelector('meta[property="og:image:alt"]')?.getAttribute('content') ?? '';
    expect(alt).toContain('the list of public worlds');
    expect(alt).not.toMatch(/\d/);
  });

  it('robots.txt allows crawling and names the sitemap, which lists the home page and every static page', () => {
    const robots = site('robots.txt');
    expect(robots).toMatch(/^User-agent: \*$/m);
    expect(robots).toMatch(/^Allow: \/$/m);
    expect(robots).not.toMatch(/^Disallow: \/\s*$/m);
    const sitemapUrl = robots.match(/^Sitemap: (\S+)$/m)?.[1];
    expect(sitemapUrl).toBe('https://playwebac.com/sitemap.xml');
    const sitemap = new DOMParser().parseFromString(site('sitemap.xml'), 'application/xml');
    const locs = [...sitemap.getElementsByTagName('loc')].map((l) => l.textContent);
    const pages = ['how-to-play-asherons-call', 'servers', 'mac-linux', 'eras', 'play-with-ai', 'about'];
    // Then a page per world (SITE.world-pages), each a shipped file with its own canonical URL.
    const worlds = locs.slice(1 + pages.length);
    expect(locs.slice(0, 1 + pages.length)).toEqual([
      doc.querySelector('link[rel="canonical"]')?.getAttribute('href'),
      ...pages.map((p) => new DOMParser().parseFromString(site(`${p}/index.html`), 'text/html').querySelector('link[rel="canonical"]')?.getAttribute('href')),
    ]);
    expect(worlds.length).toBeGreaterThan(20);
    for (const loc of worlds) {
      const slug = /^https:\/\/playwebac\.com\/servers\/([a-z0-9-]+)\/$/.exec(loc ?? '')?.[1];
      expect(slug, String(loc)).toBeTruthy();
      expect(new DOMParser().parseFromString(site(`servers/${slug}/index.html`), 'text/html').querySelector('link[rel="canonical"]')?.getAttribute('href')).toBe(loc);
    }
  });

  it('llms.txt follows the llmstxt.org shape: H1 name, blockquote summary, link list', () => {
    const lines = site('llms.txt').split('\n');
    expect(lines[0]).toBe('# webAC');
    expect(lines.find((l) => l.startsWith('> '))).toMatch(/Asheron's Call client/);
    expect(lines).toContain('## Links');
    expect(lines.filter((l) => /^- \[[^\]]+\]\(https:\/\/[^)]+\)$/.test(l)).length).toBeGreaterThanOrEqual(3);
  });

  // SITE.about-page: a plain text page Google indexes (the home page renders a canvas once JS runs).
  const about = new DOMParser().parseFromString(site('about/index.html'), 'text/html');

  it('the about page is crawlable text with its own canonical URL and preview tags', () => {
    expect(about.title).toMatch(/webAC/);
    expect(about.querySelector('link[rel="canonical"]')?.getAttribute('href')).toBe('https://playwebac.com/about/');
    expect(about.querySelector('meta[name="description"]')?.getAttribute('content')).toMatch(/Asheron's Call/);
    expect(about.querySelector('meta[property="og:image"]')?.getAttribute('content')).toBe(meta('property', 'og:image'));
    const text = about.body.textContent ?? '';
    for (const term of ['ACE', 'Dark Majesty', 'AC1999', 'GDLE', 'Mac', 'AI coding assistant', 'not affiliated']) {
      expect(text).toContain(term);
    }
    expect(text.split(/\s+/).length).toBeGreaterThan(400);
    expect(about.querySelector('a[href="/"]')).not.toBeNull();
  });

  it('the about page FAQ JSON-LD matches its visible questions', () => {
    const ld = JSON.parse(about.querySelector('script[type="application/ld+json"]')?.textContent ?? '');
    const faq = ld['@graph'].find((n: { '@type': string }) => n['@type'] === 'FAQPage');
    const visible = [...about.querySelectorAll('h3')].map((h) => h.textContent);
    expect(faq.mainEntity.length).toBeGreaterThan(5);
    for (const q of faq.mainEntity) {
      expect(q.acceptedAnswer.text.length).toBeGreaterThan(40);
      expect(visible).toContain(q.name);
    }
  });

  it('the about page only references images the web image ships', () => {
    for (const img of about.querySelectorAll('img')) {
      const src = img.getAttribute('src') ?? '';
      expect(src.startsWith('/')).toBe(true);
      // The favicon is a 32x32 game icon; the screenshots are real captures.
      expect(statSync(resolve(ROOT, 'deploy/web/site', src.slice(1))).size).toBeGreaterThan(src.includes('favicon') ? 500 : 10_000);
    }
  });

  it('Caddy revalidates the about page like the home page', () => {
    expect(readFileSync(resolve(ROOT, 'deploy/web/Caddyfile'), 'utf8')).toMatch(/@html path [^\n]*\/about\//);
  });
});
