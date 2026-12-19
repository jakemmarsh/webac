/**
 * SEC.bridge-own-sites-only — the header our own non-browser tools send the production bridge.
 *
 * The bridge's origin rule (services/ws-tcp-bridge/src/bridgeUtil.ts originVerdict) refuses a request
 * with no Origin header once BRIDGE_REQUIRE_ORIGIN=enforce, and a Node / curl / Python caller has
 * none. A tool that calls the bridge outside a browser sends the tool key instead, which must equal
 * the bridge's BRIDGE_TOOL_KEY (docs/aws-hosting.md, "Only our own sites use the bridge").
 *
 * Where the key comes from (SEC.bridge-own-sites-enforce-ready), first hit wins:
 *   1. WEBAC_TOOL_KEY in the environment (cloud sessions: the environment's settings);
 *   2. the file WEBAC_TOOL_KEY_FILE names, else ~/.webac/tool-key (the owner's Mac): its first line.
 *      It must be a plain file only its owner can read (chmod 600); any other is ignored with one
 *      warning that names the path, never the content.
 * Neither: no header, and the tool behaves as it always has. The tools only ever READ the key: they
 * never create the file, and never print, log or write the value.
 *
 * The key goes only to our own bridge: bridge.playwebac.com, a loopback host, or a host named in
 * WEBAC_TOOL_KEY_HOSTS (comma list). A tool pointed at anyone else's bridge sends nothing.
 * Other languages: tools/bridge-curl.sh (shell), tools/player-traffic.py `tool_key()` (Python).
 */
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const TOOL_KEY_HEADER = 'x-webac-tool-key';

const OWN_BRIDGE_HOSTS = ['bridge.playwebac.com', 'localhost', '127.0.0.1', '[::1]'];

/** Paths already warned about, so a tool that makes many requests says it once. */
const warned = new Set();

/** The key file's path for `env`: WEBAC_TOOL_KEY_FILE, else ~/.webac/tool-key; null without a home directory. */
export function toolKeyFilePath(env = process.env) {
  const named = (env.WEBAC_TOOL_KEY_FILE ?? '').trim();
  if (named) return named;
  const home = (env.HOME ?? env.USERPROFILE ?? '').trim();
  return home ? join(home, '.webac', 'tool-key') : null;
}

/**
 * The tool key for `env`, or '' when there is none: WEBAC_TOOL_KEY, else the key file's first line.
 * `warn` gets one line per refused file (default: stderr); it never carries the key.
 */
export function readToolKey(env = process.env, warn = (line) => { process.stderr.write(`${line}\n`); }) {
  const fromEnv = (env.WEBAC_TOOL_KEY ?? '').trim();
  if (fromEnv) return fromEnv;
  const file = toolKeyFilePath(env);
  if (!file) return '';
  let text;
  try {
    const st = statSync(file);
    if (!st.isFile() || (process.platform !== 'win32' && (st.mode & 0o077) !== 0)) {
      if (!warned.has(file)) {
        warned.add(file);
        warn(`tool-key: ignoring ${file}: it must be a plain file only you can read (chmod 600)`);
      }
      return '';
    }
    text = readFileSync(file, 'utf8');
  } catch { return ''; }
  return (text.split('\n')[0] ?? '').trim();
}

/** Whether `url` (http(s) or ws(s)) is a bridge the key may go to. */
export function isOwnBridge(url, env = process.env) {
  let host;
  try { host = new URL(String(url)).hostname.toLowerCase(); } catch { return false; }
  const extra = (env.WEBAC_TOOL_KEY_HOSTS ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
  return OWN_BRIDGE_HOSTS.includes(host) || extra.includes(host);
}

/**
 * `{ 'x-webac-tool-key': <key> }` when there is a key and `url` (http(s) or ws(s)) is our own bridge,
 * else `{}`: spread it into the request's headers (fetch), or the `ws` client's `headers` option.
 */
export function toolKeyHeaders(url, env = process.env, warn) {
  if (!isOwnBridge(url, env)) return {};
  const key = readToolKey(env, warn);
  return key ? { [TOOL_KEY_HEADER]: key } : {};
}
