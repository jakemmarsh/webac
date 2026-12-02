/**
 * DreamWeave fork: the edition switch.
 *
 * One source tree builds both editions. The DreamWeave edition shows the DreamWeave world only, says
 * "DreamWeave" where upstream says "webAC", and sends no telemetry. In-game automation is allowed here except
 * inside Threads (owner ruling 2026-12-01), but upstream's wider automation surface (agent/MCP, pairing,
 * relay automation, routine sync, the plugin windows and their chat commands) stays off until a scoped release
 * turns a piece on, with a code change, never with a config value. `automationAllowed()` is the switch behind
 * that upstream surface; the code stays in the tree behind it, so upstream merges stay easy.
 *
 * Where the edition comes from, strongest first:
 *   1. The BUILD define VITE_ACJS_EDITION (the DreamWeave image and release build set it to `dreamweave`).
 *      A DreamWeave build is DreamWeave whatever config.json says, or fails to say (a missing or
 *      unparseable config.json must not fall back to upstream with automation on).
 *   2. config.json's `edition`. Exactly `webac` or `dreamweave`; any other PRESENT value is a typo and
 *      fails closed (the DreamWeave edition, or upstream with automation off if the build says webac).
 *   3. Nothing set: upstream, byte for byte.
 *
 * The state is module-level: main.ts calls `setEdition` once, right after the runtime config loads.
 * Before that (and in tests that never call it) the build define alone decides.
 */

export type Edition = 'webac' | 'dreamweave';
export interface EditionFeatures { automation: boolean }

export interface EditionState { edition: Edition; features: EditionFeatures }

/**
 * The edition this bundle was built for (VITE_ACJS_EDITION), or null when unset (upstream behaviour).
 * A non-empty value that is not `webac` is read as `dreamweave`: an unknown build tag fails closed
 * (vite.config.ts also refuses to build with one).
 */
export function buildEdition(): Edition | null {
  const v: unknown = import.meta.env?.VITE_ACJS_EDITION;
  if (typeof v !== 'string' || v === '') return null;
  return v === 'webac' ? 'webac' : 'dreamweave';
}

/**
 * The edition and feature switches for a config.json (`file`, null when missing or unparseable) under the
 * build's edition define (`build`, default: this bundle's).
 */
export function resolveEdition(file: unknown, build: Edition | null = buildEdition()): EditionState {
  const f = file && typeof file === 'object' ? (file as Record<string, unknown>) : {};
  const feats = f.features && typeof f.features === 'object' ? (f.features as Record<string, unknown>) : {};
  let edition: Edition;
  let typo = false;
  if (build === 'dreamweave') edition = 'dreamweave';
  else if (f.edition === undefined) edition = build ?? 'webac';
  else if (f.edition === 'webac' || f.edition === 'dreamweave') edition = f.edition;
  else { typo = true; edition = build ?? 'dreamweave'; }
  // DreamWeave: never on. Upstream: on unless the file turns it off, and off after an unreadable `edition`.
  const automation = edition === 'dreamweave' ? false : !typo && feats.automation !== false;
  return { edition, features: { automation } };
}

let current: EditionState | null = null;
const state = (): EditionState => current ?? resolveEdition(null);

/** Boot hook: main.ts passes the loaded runtime config. The DreamWeave edition cannot be given automation here. */
export function setEdition(cfg: { edition: Edition; features: EditionFeatures }): void {
  current = { edition: cfg.edition, features: { automation: cfg.edition !== 'dreamweave' && cfg.features.automation } };
}

/** Test hook: back to what the build define alone says. */
export function resetEdition(): void { current = null; }

export function edition(): Edition { return state().edition; }
export function isDreamWeave(): boolean { return state().edition === 'dreamweave'; }

/**
 * THE automation switch. False means: no agent API (`?agent`, window.__acAgent), no /ub, aliases,
 * /vt, /mt, /goarrow or /automation, no routine sync or relay link, no plugin windows (UB, VTank,
 * Mag-Tools, VCS5, Virindi Reporter, GoArrow, maps, Nametags).
 */
export function automationAllowed(): boolean { return state().features.automation; }

/**
 * The auto-play switch (Auto Fight and Patrol, docs/superpowers/specs/2026-12-01-autoplay-mvp-design.md): on
 * exactly in the DreamWeave edition, off upstream (upstream has its own automation surface behind
 * `automationAllowed()`). Separate from that switch on purpose: turning auto-play on never turns on the agent API,
 * the relay or the plugin windows. A code constant per edition, never a config value.
 */
export function autoPlayAllowed(): boolean { return isDreamWeave(); }

/**
 * Whether the client may send telemetry (the error, pre-world, world, automation, portal, objsend, move-limiter and
 * refusal reporters, and the web-origin reports). Off in the DreamWeave edition until an owner-approved backend exists.
 */
export function telemetryAllowed(): boolean { return state().edition !== 'dreamweave'; }

/** The product name the launcher shows: "webAC" upstream, "DreamWeave" in the DreamWeave edition. */
export function productName(): string { return isDreamWeave() ? 'DreamWeave' : 'webAC'; }

/** Player-visible upstream text with its product name swapped for the edition's ("webAC" -> "DreamWeave"). */
export function brandText(text: string): string {
  return isDreamWeave() ? text.replace(/\bwebAC\b/g, 'DreamWeave') : text;
}

/**
 * The bridge messages that belong to automation (the Claude relay, pairing, routine storage, the account's
 * automation allowlist). main.ts drops them when the switch is off; `previewAccess` is telemetry-only upstream.
 */
export const AUTOMATION_BRIDGE_EVENTS: ReadonlySet<string> = new Set([
  'agentCall', 'agentPairing', 'relayLink', 'routinesGrant', 'automationAccess', 'previewAccess',
]);

/** False for an automation bridge message while the switch is off. */
export function bridgeEventAllowed(type: string): boolean {
  return automationAllowed() || !AUTOMATION_BRIDGE_EVENTS.has(type);
}
