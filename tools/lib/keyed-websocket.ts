/**
 * SEC.bridge-own-sites-enforce-ready — the WebSocket our Node-side game clients open a bridge with.
 *
 * A tool that runs the network package in Node (ClientConnection / Connection1999 call
 * `new WebSocket(url)`) has no Origin header, which the production bridge refuses once
 * BRIDGE_REQUIRE_ORIGIN=enforce. `installKeyedWebSocket()` makes the global WebSocket the `ws`
 * client with the tool key added for our own bridge (tools/lib/tool-key.mjs: nothing for anyone
 * else's, nothing when no key is set). `origin` also sends an Origin header (a probe that stands in
 * for the deployed page). Node's built-in WebSocket takes no headers, so it is replaced.
 */
import WebSocket from 'ws';
import { toolKeyHeaders } from './tool-key.mjs';

type Env = Record<string, string | undefined>;

/** The headers a Node-side socket to `url` carries: the tool key for our own bridge, and `origin` when given. */
export function bridgeSocketHeaders(url: string, origin?: string, env: Env = process.env): Record<string, string> {
  return { ...(origin ? { Origin: origin } : {}), ...toolKeyHeaders(url, env) };
}

/** The `ws` client class whose sockets carry bridgeSocketHeaders. */
export function keyedWebSocketClass(origin?: string, env: Env = process.env): new (url: string | URL, protocols?: string | string[]) => WebSocket {
  return class KeyedWebSocket extends WebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols, { headers: bridgeSocketHeaders(String(url), origin, env) });
    }
  };
}

/** Make the global WebSocket the keyed `ws` client (call before the first connection). */
export function installKeyedWebSocket(origin?: string, env: Env = process.env): void {
  (globalThis as { WebSocket?: unknown }).WebSocket = keyedWebSocketClass(origin, env);
}
