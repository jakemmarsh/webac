/**
 * SEC.bridge-own-sites-only — the header our own non-browser tools send the production bridge.
 *
 * The bridge's origin rule (services/ws-tcp-bridge/src/bridgeUtil.ts originVerdict) refuses a request
 * with no Origin header once BRIDGE_REQUIRE_ORIGIN=enforce, and a Node / curl / Python caller has
 * none. A tool that calls the bridge outside a browser sends the tool key instead: the caller's
 * WEBAC_TOOL_KEY, which must equal the bridge's BRIDGE_TOOL_KEY (docs/aws-hosting.md, "Only our own
 * sites use the bridge"). Unset: no header, and the tool behaves as it always has.
 *
 * The key goes only to our own bridge: bridge.playwebac.com, a loopback host, or a host named in
 * WEBAC_TOOL_KEY_HOSTS (comma list). A tool pointed at anyone else's bridge sends nothing.
 * The value is never printed, logged or written anywhere by these helpers. Shell callers:
 *   curl ${WEBAC_TOOL_KEY:+-H "x-webac-tool-key: $WEBAC_TOOL_KEY"} https://bridge.playwebac.com/servers
 */
export const TOOL_KEY_HEADER = 'x-webac-tool-key';

const OWN_BRIDGE_HOSTS = ['bridge.playwebac.com', 'localhost', '127.0.0.1', '[::1]'];

/**
 * `{ 'x-webac-tool-key': <key> }` when WEBAC_TOOL_KEY is set and `url` (http(s) or ws(s)) is our own
 * bridge, else `{}`: spread it into the request's headers.
 */
export function toolKeyHeaders(url, env = process.env) {
  const key = (env.WEBAC_TOOL_KEY ?? '').trim();
  if (!key) return {};
  let host;
  try { host = new URL(String(url)).hostname.toLowerCase(); } catch { return {}; }
  const extra = (env.WEBAC_TOOL_KEY_HOSTS ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
  return OWN_BRIDGE_HOSTS.includes(host) || extra.includes(host) ? { [TOOL_KEY_HEADER]: key } : {};
}
