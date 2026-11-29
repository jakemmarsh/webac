/**
 * DreamWeave fork: the automation entry-point guards main.ts uses.
 *
 * main.ts is one 22k-line boot closure that no test can import, so each guard it needs lives here as a
 * small function that main.ts wraps its handler in. The guard is then code a test can call and a
 * mutation can break, instead of an inline `if` nothing exercises. Every function is a no-op wrapper
 * while `automationAllowed()` is true (upstream behaviour).
 */
import { automationAllowed, bridgeEventAllowed } from './edition.js';

/** `startAgent`: builds the agent API, UB, VTank, Mag-Tools, GoArrow, maps, Nametags and routine sync. Does nothing when off. */
export function guardStartAgent<A extends unknown[]>(startAgent: (...args: A) => void): (...args: A) => void {
  return (...args: A) => {
    if (!automationAllowed()) return;
    startAgent(...args);
  };
}

/** The game connection's listener: automation bridge messages (relay, pairing, routines, access grants) never reach it when off. */
export function guardBridgeListener<E extends { type: string }>(listener: (e: E) => void): (e: E) => void {
  return (e) => {
    if (!bridgeEventAllowed(e.type)) return;
    listener(e);
  };
}

/** `?connect=<request>` opens the Claude connector's pairing screen: the bridge origin to pair against, or null when off. */
export function connectScreenOrigin(origin: string | null): string | null {
  return automationAllowed() ? origin : null;
}

/** The chat handler for `/automation pair|unpair|claude`: reports a line unhandled (false) without asking the handler when off. */
export function guardPairingChat(handler: ((line: string) => boolean) | null): (line: string) => boolean {
  return (line) => automationAllowed() && !!handler?.(line);
}
