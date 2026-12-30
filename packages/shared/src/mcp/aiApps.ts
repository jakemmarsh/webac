/**
 * The AI apps the hosted connector knows (AGENT.hosted-mcp-connector): one rule for the bridge (which addresses a
 * sign-in may return to, oauth.ts), the connect page (which addresses it may follow, ConnectScreen.ts) and the game
 * (what to call the app, claudePairing.ts). An app is named with certainty only by the address its sign-in returns
 * to: the name a client registers is whatever it says. Loopback addresses are a program on the player's own
 * computer (Claude Code, Codex, MCP Inspector …), whose name is its own claim.
 *
 * Any app may sign in (Jake, 2026-12-30: the list used to refuse every other one, which turned Gemini away). One at a
 * public https address the list doesn't name goes by that address's host, never by the name it gives itself, so
 * nobody poses as Claude; the game's question and the connect page say webAC doesn't know it. What protects the
 * player is unchanged: the code typed in the game, the Yes there, ALLOW on the page.
 */
export interface AiApp {
  id: string;
  name: string;
  /** Return addresses, matched whole (no query, no fragment). */
  returns: readonly string[];
  /** A return address of the form `<prefix><one id segment>` (ChatGPT makes one per connector). */
  returnPrefix?: string;
}

/** Sources: each app's own docs, read 2026-12-24 (docs/hosted-agent-connector.md §2.1). */
export const AI_APPS: readonly AiApp[] = [
  { id: 'claude', name: 'Claude', returns: ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback'] },
  { id: 'chatgpt', name: 'ChatGPT', returns: ['https://chatgpt.com/connector_platform_oauth_redirect'], returnPrefix: 'https://chatgpt.com/connector/oauth/' },
  { id: 'vscode', name: 'VS Code', returns: ['https://vscode.dev/redirect', 'https://insiders.vscode.dev/redirect'] },
  // The desktop app's own address: a fixed private scheme, and the code it carries is useless without the PKCE verifier.
  { id: 'cursor', name: 'Cursor', returns: ['https://www.cursor.com/agents/mcp/oauth/callback', 'cursor://anysphere.cursor-mcp/oauth/callback'] },
  { id: 'antigravity', name: 'Antigravity', returns: ['https://antigravity.google/oauth-callback'] },
  // One address per user and server. The host answers for other Google projects too (/r/<project id>), but a project id
  // can't hold an underscore, so this prefix is Gemini's own. From client reports, 2026-12-30 (§2.1); Google names none.
  { id: 'gemini', name: 'Gemini', returns: [], returnPrefix: 'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-' },
  { id: 'meta', name: 'Meta AI', returns: ['https://agent.meta.ai/api/hatch/oauth/callback'] },
];

/** What an unnamed app is called in a sentence. */
export const UNNAMED_AI = 'Your AI';
const LABEL_MAX = 40;

/** The address without its query and fragment (compared as text: URL parsers disagree on private schemes). */
const bare = (uri: string): string => uri.split(/[?#]/, 1)[0];

/** A program on the player's own computer: http to loopback, any port. */
export function isLoopbackReturn(uri: string): boolean {
  try {
    const u = new URL(uri);
    return u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]') && !u.username && !u.password;
  } catch { return false; }
}

/** The host of a public https address (default port, no sign-in in it, a dotted name), or null: a site we may not know. */
export function siteOfReturn(uri: string): string | null {
  // As written: no spaces, backslashes or control characters, which a parser would drop or rewrite.
  if (!/^https:\/\/[\x21-\x7e]+$/.test(uri) || uri.includes('\\')) return null;
  try {
    const u = new URL(uri);
    if (u.port || u.username || u.password) return null;
    const host = u.hostname;
    return /^(?:[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?\.)+[a-z](?:[a-z0-9-]*[a-z0-9])$/.test(host) && !/\.(?:local|localhost|internal|test|invalid)$/.test(host) ? host : null;
  } catch { return null; }
}

/** The app a return address belongs to (its query is the answer it carries), or null. */
export function appForReturn(uri: string): AiApp | null {
  const at = bare(uri);
  return AI_APPS.find((a) => a.returns.includes(at) || (!!a.returnPrefix && at.startsWith(a.returnPrefix) && /^[A-Za-z0-9_-]{1,128}$/.test(at.slice(a.returnPrefix.length)))) ?? null;
}

/** Where a sign-in's answer may be sent: a known app's own address, any public https one, or loopback. */
export function isAppReturn(uri: string): boolean { return appForReturn(uri) !== null || siteOfReturn(uri) !== null || isLoopbackReturn(uri); }

/** Whether a client may register this return address: as isAppReturn, with no fragment, and no query on a known app's own. */
export function returnRegistrable(uri: string): boolean {
  if (isLoopbackReturn(uri)) return true;
  if (appForReturn(uri)) return bare(uri) === uri;
  return siteOfReturn(uri) !== null && !uri.includes('#');
}

/** A client's own name as shown to the player: printable, one line, short. */
export function cleanAppName(name: unknown): string {
  if (typeof name !== 'string') return '';
  const s = name.normalize('NFKC').replace(/[^\x20-\x7e\xa0-\xff]/g, '').replace(/[<>"“”]/g, '').replace(/\s+/g, ' ').trim();
  return s.length > LABEL_MAX ? s.slice(0, LABEL_MAX).trim() : s;
}

export interface AppIdentity {
  /** What to call it: the app the address proves, a site's host, or the name a program on this computer gave. */
  label: string;
  /** The return address names an app we know. */
  verified: boolean;
  /** Where the answer goes: a host, or "this computer" for loopback. */
  from: string;
}

/** `from` for a program on the player's own computer. */
export const FROM_THIS_COMPUTER = 'this computer';
/** A host kept to `max` characters by its end: the start is what a look-alike (claude.ai.example.com) would show. */
export const shortHost = (host: string, max: number): string => (host.length > max ? `…${host.slice(1 - max)}` : host);

/** Who is asking, from the name a client registered and the address its answer goes to. */
export function appIdentity(clientName: unknown, returnUri: string): AppIdentity {
  const app = appForReturn(returnUri);
  if (app) {
    const at = bare(returnUri);
    return { label: app.name, verified: true, from: at.startsWith('https://') ? at.slice(8).split('/', 1)[0] : `the ${app.name} app` };
  }
  const site = isLoopbackReturn(returnUri) ? null : siteOfReturn(returnUri);
  if (site) { const host = shortHost(site, LABEL_MAX); return { label: host, verified: false, from: host }; }
  // "Claude Code (webac)": the part in brackets is the player's own name for the connection.
  const label = cleanAppName(clientName).replace(/\s*\([^)]*\)\s*$/, '');
  return { label: label || UNNAMED_AI, verified: false, from: FROM_THIS_COMPUTER };
}

/** A stable id for an app label (usage counts, the per-app switch): the known app's, else the label as a word. */
export function appIdOf(label: string): string {
  const l = label.trim().toLowerCase();
  const known = AI_APPS.find((a) => a.name.toLowerCase() === l);
  return known?.id ?? (l.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, LABEL_MAX) || 'unnamed');
}
