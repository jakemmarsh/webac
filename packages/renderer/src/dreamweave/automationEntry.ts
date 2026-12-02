/**
 * DreamWeave fork: the automation entry-point guards main.ts uses.
 *
 * main.ts is one 22k-line boot closure that no test can import, so each guard it needs lives here as a
 * small function that main.ts wraps its handler in. The guard is then code a test can call and a
 * mutation can break, instead of an inline `if` nothing exercises. Every upstream-automation guard is a
 * no-op wrapper while `automationAllowed()` is true (upstream behaviour); `guardStartAutoPlay` follows the
 * separate auto-play switch (`autoPlayAllowed()`).
 */
import { autoPlayAllowed, automationAllowed, bridgeEventAllowed, isDreamWeave } from './edition.js';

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

/**
 * Whether `startAgentImplCore` builds the plugin surfaces (UtilityBelt, UB maps and settings, Virindi Reporter,
 * Mag-Tools, GoArrow, Splitpea and the VirindiTank automation source). Follows `automationAllowed()`, NOT the
 * auto-play switch: the DreamWeave auto-play runtime starts with all of them unbuilt.
 */
export function pluginSurfacesAllowed(): boolean { return automationAllowed(); }

/**
 * The auto-play runtime start: the agent runtime without the page API (`exposeApi` false, so no window.__acAgent).
 * Runs only while `autoPlayAllowed()`; otherwise a no-op. Independent of `guardStartAgent`, which stays the
 * upstream automation switch.
 */
export function guardStartAutoPlay(start: (exposeApi: false) => void): () => void {
  return () => {
    if (!autoPlayAllowed()) return;
    start(false);
  };
}

/**
 * main.ts's `[AC:Chat]` console line for each chat line while an agent runs (tools/ac-agent/daemon.ts and
 * tools/ac1999-playthrough.ts read it). Upstream: whenever an agent runs, whether or not the page API is exposed (the
 * relay's and automation access's agents start without it). DreamWeave: auto-play's routine counts as an agent running,
 * but nothing reads the console then, so only with the page API exposed.
 */
export function agentChatConsoleLine(agentApiExposed: boolean, agentRunning: boolean): boolean {
  return (!isDreamWeave() || agentApiExposed) && agentRunning;
}

/** The plugin chat commands' handlers, each answering whether it took the line. */
export interface AutomationChatHandlers {
  /** Whether the plugin commands exist at all (GameUI.automationAvailable). */
  available: boolean;
  ub?: (m: string) => boolean;
  vt?: (m: string) => boolean;
  mag?: (m: string) => boolean;
  goArrow?: (m: string) => boolean;
  automation?: (m: string) => boolean;
}

/**
 * main.ts's chat routing for /ub (and its aliases), /vt, /mt, /goarrow and /automation: the first handler that
 * takes the line wins, in that order. False without asking any handler while the commands are unavailable, so the
 * line falls through to retail's command table (an unknown command).
 */
export function automationChatHandled(message: string, h: AutomationChatHandlers): boolean {
  if (!h.available) return false;
  for (const handler of [h.ub, h.vt, h.mag, h.goArrow, h.automation]) if (handler?.(message)) return true;
  return false;
}
