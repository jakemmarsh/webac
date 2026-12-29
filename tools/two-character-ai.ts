/**
 * two-character-ai: live-test an AI app playing one character while you play others (AGENT.own-character-orders).
 *
 * Logs the given accounts in (password = account), pairs the FIRST with a stand-in AI app through the real sign-in
 * (register, authorize, the code typed in game chat, Yes, ALLOW, token) and serves a small control port on loopback,
 * so the other characters can be played from a shell. The AI side: any model that is given only the connector's
 * instructions and `mcp.mjs`-style calls (POST <bridge>/mcp with the bearer token written to <out>/token, mode 0600).
 *
 *   BRIDGE_MCP=on BRIDGE_PUBLIC_URL=http://127.0.0.1:9141 npx tsx services/ws-tcp-bridge/src/bridge.ts 9141 127.0.0.1 9000 9001
 *   npx vite --port 5393 --strictPort
 *   npx tsx tools/two-character-ai.ts --out <scratch dir> --base http://localhost:5393 --bridge 127.0.0.1:9141 --accounts agentmage,agentsoldier
 *
 *   curl -G http://127.0.0.1:5399/say    -d who=agentsoldier --data-urlencode 't=/tell Bob, follow me'
 *   curl     http://127.0.0.1:5399/chat?who=agentsoldier&t=8        last chat lines
 *   curl     http://127.0.0.1:5399/shot?who=agentmage&t=name        <out>/name.png
 *   curl -G http://127.0.0.1:5399/agent  -d who=agentsoldier --data-urlencode 't=["attack","Drudge"]'   an agent API call
 *   curl     http://127.0.0.1:5399/click?who=agentmage&x=703&y=440  a real mouse click (the game's Yes)
 *   curl     http://127.0.0.1:5399/close                            logs all out and ends
 *
 * Local servers only: the control port can play the characters it holds.
 */
import http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import type { Browser, Page } from 'playwright';
import { chatLine, enterWorld } from './lib/game-session.ts';
import { chatLines, say } from './lib/two-client.ts';

const arg = (name: string, def?: string): string => {
  const i = process.argv.indexOf(`--${name}`);
  const v = i > 0 ? process.argv[i + 1] : def;
  if (!v) throw new Error(`--${name} is needed`);
  return v;
};
const out = arg('out'), base = arg('base', 'http://localhost:5393'), bridge = arg('bridge', '127.0.0.1:9141');
const accounts = arg('accounts').split(','), port = Number(arg('port', '5399')), B = `http://${bridge}`;
if (!/^(127\.0\.0\.1|localhost):\d+$/.test(bridge)) throw new Error('a local bridge only');

const held = new Map<string, { browser: Browser; page: Page }>();
const close = async (): Promise<void> => {
  // Leaving the page logs the character out; closing the browser alone would leave it standing until the link times out.
  for (const { page, browser } of held.values()) { await page.goto('about:blank').catch(() => {}); await browser.close().catch(() => {}); }
  process.exit(0);
};
process.on('SIGTERM', () => void close());
process.on('SIGINT', () => void close());

for (const a of accounts) {
  const s = await enterWorld({ url: `${base}/?ace&bridge=ws://${bridge}&account=${a}&password=${a}&agent&debug`, gpu: true, settleMs: 3000 });
  held.set(a, s);
  console.log(a, '=', await s.page.evaluate('window.__ac.playerState.name'));
}

const post = async (path: string, body: Record<string, unknown>, form = false): Promise<Record<string, string>> => {
  const r = await fetch(B + path, {
    method: 'POST', headers: { 'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json' },
    body: form ? new URLSearchParams(body as Record<string, string>).toString() : JSON.stringify(body),
  });
  return await r.json() as Record<string, string>;
};
/** The middle of the leftmost dialog button on screen (Yes), whichever kind of dialog it is. */
const yesAt = (page: Page): Promise<{ x: number; y: number } | null> => page.evaluate(`(() => {
  const r = [...document.querySelectorAll('.ac-dialog-button')].map((b) => b.getBoundingClientRect()).filter((q) => q.width > 0).sort((a, b) => a.left - b.left)[0];
  return r ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null; })()`) as Promise<{ x: number; y: number } | null>;

{
  const page = held.get(accounts[0])!.page, redirect = 'http://127.0.0.1:7777/callback', verifier = randomBytes(32).toString('base64url');
  const reg = await post('/oauth/register', { client_name: 'Test AI', redirect_uris: [redirect], token_endpoint_auth_method: 'none' });
  const html = await (await fetch(`${B}/oauth/authorize?` + new URLSearchParams({
    response_type: 'code', client_id: reg.client_id, redirect_uri: redirect, state: 's', resource: `${B}/mcp`,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
  }))).text();
  const req = /req\s*=\s*["']([^"']+)/.exec(html)?.[1], code = /pair <b>([^<]+)/.exec(html)?.[1];
  if (!req || !code) throw new Error('no pairing code on the authorize page');
  await say(page, `/automation pair ${code}`);
  let yes: { x: number; y: number } | null = null;
  for (let i = 0; i < 20 && !yes; i++) { await page.waitForTimeout(500); yes = await yesAt(page); }
  if (!yes) throw new Error('the game did not ask');
  await page.mouse.click(yes.x, yes.y);
  await page.waitForTimeout(2500);
  const d = await post('/oauth/authorize/decision', { req, approve: true });
  const back = Object.values(d).find((v) => typeof v === 'string' && v.startsWith('http'));
  if (!back) throw new Error(`not approved: ${d.error}`);
  const t = await post('/oauth/token', { grant_type: 'authorization_code', code: new URL(back).searchParams.get('code'), redirect_uri: redirect, client_id: reg.client_id, code_verifier: verifier, resource: `${B}/mcp` }, true);
  if (!t.access_token) throw new Error(`no token: ${t.error}`);
  writeFileSync(`${out}/token`, t.access_token, { mode: 0o600 });
  // The click above is the player's own input: hand the character back to the AI.
  await chatLine(page, '/automation resume');
}

http.createServer((q, r) => void (async () => {
  const u = new URL(q.url!, 'http://x'), p = u.searchParams, page = held.get(p.get('who') ?? '')?.page, t = p.get('t') ?? '';
  let o: unknown = 'unknown';
  try {
    if (u.pathname === '/close') { r.end('closing'); return void close(); }
    if (!page) o = `who=${accounts.join(' | ')}`;
    else if (u.pathname === '/say') { await chatLine(page, t); o = 'ok'; }
    else if (u.pathname === '/chat') o = (await chatLines(page)).slice(-Number(t || 12));
    else if (u.pathname === '/shot') { await page.screenshot({ path: `${out}/${t.replace(/[^\w-]/g, '')}.png` }); o = 'ok'; }
    else if (u.pathname === '/click') { await page.mouse.click(Number(p.get('x')), Number(p.get('y'))); o = 'ok'; }
    else if (u.pathname === '/yes') { const y = await yesAt(page); if (y) await page.mouse.click(y.x, y.y); o = !!y; }
    else if (u.pathname === '/agent') { const [m, ...a] = JSON.parse(t) as [string, ...unknown[]]; o = await page.evaluate(`window.__acAgent[${JSON.stringify(m)}](...${JSON.stringify(a)})`); }
  } catch (e) { o = String(e); }
  r.end(typeof o === 'string' ? o : JSON.stringify(o, null, 1));
})()).listen(port, '127.0.0.1', () => console.log('READY'));
