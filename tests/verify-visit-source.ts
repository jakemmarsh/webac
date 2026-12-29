/**
 * OBS.visit-source — where a visit came from: the referring site's host name only, on the page's first
 * pre-world report (renderer telemetry/VisitSource.ts → PreworldReporter `src` → bridge clientPreworld.ts).
 */
import { describe, it, expect } from 'vitest';
import { visitSource, visitTag, VISIT_SOURCE_PATTERN } from '../packages/renderer/src/telemetry/VisitSource.js';
import { PreworldReporter, type PreworldEvent } from '../packages/renderer/src/telemetry/PreworldReporter.js';
import { sanitizeClientPreworld, VISIT_SOURCE_PATTERN as BRIDGE_PATTERN } from '../services/ws-tcp-bridge/src/clientPreworld.js';

const OWN = 'playwebac.com';

describe('visitSource', () => {
  it('no referrer is direct', () => {
    for (const r of ['', '   ', null, undefined]) expect(visitSource(r, OWN)).toBe('direct');
  });

  it('keeps the host name only: no path, query, fragment, port or credentials', () => {
    expect(visitSource('https://www.reddit.com/r/AsheronsCall/comments/abc123/my_secret_post/?utm_source=share&user=bob#c1', OWN)).toBe('reddit.com');
    expect(visitSource('https://old.reddit.com/r/x', OWN)).toBe('old.reddit.com');
    expect(visitSource('https://user:pw@Example.ORG:8443/private/page?token=xyz', OWN)).toBe('example.org');
    expect(visitSource('https://www.google.com/', OWN)).toBe('google.com');
    expect(visitSource('http://news.ycombinator.com/item?id=1', OWN)).toBe('news.ycombinator.com');
  });

  it('our own pages are internal, on any of our hosts', () => {
    expect(visitSource('https://playwebac.com/servers/', OWN)).toBe('internal');
    expect(visitSource('https://www.playwebac.com/', 'next.playwebac.com')).toBe('internal');
    expect(visitSource('http://localhost:5173/x', 'localhost:5173')).toBe('internal');
    expect(visitSource('https://notplaywebac.com/', OWN)).toBe('notplaywebac.com');
  });

  it('a referrer that could name a private network or is not a web page is other', () => {
    for (const r of [
      'http://192.168.1.20/wiki', 'http://[fe80::1]/x', 'http://intranet/page', 'https://wiki.acme.internal/a', 'http://nas.local/',
      'http://printer.lan/', 'android-app://com.reddit.frontpage', 'file:///Users/someone/notes.html', 'not a url', 'https://xn--/',
      `https://${'a'.repeat(70)}.com/`,
    ]) expect(visitSource(r, OWN), r).toBe('other');
  });

  it('every token it can return is one the bridge accepts, and the two patterns are the same', () => {
    expect(String(VISIT_SOURCE_PATTERN)).toBe(String(BRIDGE_PATTERN));
    for (const r of ['', 'https://playwebac.com/', 'http://10.0.0.1/', 'https://www.reddit.com/r/x', 'https://sub.example.co.uk/a?b=c']) {
      expect(visitSource(r, OWN)).toMatch(BRIDGE_PATTERN);
    }
  });
});

describe('a tagged link (OBS.visit-tag)', () => {
  it("names the place we posted it, over any referrer or none", () => {
    expect(visitSource('', OWN, '?from=discord')).toBe('via-discord');
    expect(visitSource('https://www.reddit.com/r/x', OWN, '?era=eor&from=Reddit-Post')).toBe('via-reddit-post');
    expect(visitSource('https://playwebac.com/servers/', OWN, '?from=yt')).toBe('via-yt');
  });

  it('only a short plain word is a tag; anything else leaves the referrer rule as it was', () => {
    for (const q of ['', '?', '?from=', '?from=a.b', '?from=bob@example.com', '?from=a b', '?from=x/y', `?from=${'a'.repeat(25)}`, '?from=-x', '?other=discord', '?from=%E2%9C%93']) {
      expect(visitTag(q), q).toBeNull();
      expect(visitSource('', OWN, q), q).toBe('direct');
      expect(visitSource('https://www.google.com/', OWN, q), q).toBe('google.com');
    }
    expect(visitSource('', OWN)).toBe('direct');
    expect(visitSource('', OWN, null)).toBe('direct');
  });

  it('a tag token is never a host name and the bridge accepts it', () => {
    for (const q of ['?from=discord', '?from=a', `?from=${'z9-'.repeat(8)}`]) {
      const t = visitSource('', OWN, q);
      expect(t).toMatch(BRIDGE_PATTERN);
      expect(t.includes('.')).toBe(false);
      expect(sanitizeClientPreworld({ outcome: 'char_list', era: 'eor', trace: 'feedc0de12345678', build: 'abc1234', screen: 'char-select', count: 1, src: t })?.src).toBe(t);
    }
  });
});

function harness(source?: string | null) {
  const sent: PreworldEvent[] = [];
  const clock = { t: 1000 };
  const r = new PreworldReporter({
    endpoint: 'https://bridge.example/client-preworld', build: 'abc1234', era: () => 'eor', server: () => 'coldeve',
    screen: () => 'connecting', now: () => clock.t, trace: 'feedc0de12345678',
    send: (_u, raw) => { sent.push(JSON.parse(raw) as PreworldEvent); },
    ...(source !== undefined ? { source } : {}),
  });
  return { r, sent };
}

describe('PreworldReporter src', () => {
  it("the page's first report carries the source, and no later one does", () => {
    const { r, sent } = harness('reddit.com');
    r.characterList(2);
    r.chargenSent();
    r.leftForLauncher('world_box');
    expect(sent.map((e) => e.src)).toEqual(['reddit.com', undefined, undefined]);
  });

  it('no source, or one that is not a bare token, sends nothing', () => {
    for (const s of [undefined, null, '', 'https://reddit.com/r/x', 'Reddit.com', 'a b', 'reddit.com/r/x?u=bob']) {
      const { r, sent } = harness(s);
      r.characterList(1);
      expect(sent).toHaveLength(1);
      expect('src' in sent[0]!, String(s)).toBe(false);
    }
  });
});

describe('sanitizeClientPreworld src', () => {
  const base = { outcome: 'char_list', era: 'eor', trace: 'feedc0de12345678', build: 'abc1234', screen: 'char-select', count: 1 };

  it('keeps a host name or a fixed token', () => {
    for (const src of ['direct', 'internal', 'other', 'reddit.com', 'news.ycombinator.com']) {
      expect(sanitizeClientPreworld({ ...base, src })?.src).toBe(src);
    }
  });

  it('drops anything that is more than a host name', () => {
    for (const src of ['https://reddit.com', 'reddit.com/r/AsheronsCall', 'reddit.com?user=bob', 'Bob Smith', 'bob@example.com', '', 7, null, { host: 'x' }, 'a'.repeat(64)]) {
      const ev = sanitizeClientPreworld({ ...base, src });
      expect(ev).not.toBeNull();
      expect('src' in ev!, String(src)).toBe(false);
    }
  });

  it('a report without it has no src key (the log line does not grow)', () => {
    expect('src' in sanitizeClientPreworld(base)!).toBe(false);
  });
});
