/**
 * DreamWeave F5 (plan r2 step 9): main.ts's one hook point for one-click return and claim.
 *
 * Every export is a no-op outside the DreamWeave edition.
 *
 * The credential store is step 8's (onboarding/accountStore.ts), bound in accountSourceReal.ts. Step 8's creator runs
 * inside the boot gate (bootEntry.ts: firstRunEntry / offerStandalone are awaited before the gate resolves), so a
 * record created this session already exists when returnFilesReady() reads it.
 */
import { edition, isDreamWeave } from '../edition.js';
import { realAccountSource } from './accountSourceReal.js';
import { ReturnController } from './returnController.js';
import type { LoginFailure, StoredLoginRefusal } from './returnPlan.js';
import type { AccountRecordLike, AccountSource } from './types.js';

/** undefined: the real store. A test may inject a fake, or null for "no store". */
let injected: AccountSource | null | undefined;
function boundSource(): AccountSource | null { return injected === undefined ? realAccountSource : injected; }

/** Test seam: the source the next controller is built with (the real one is bound in boundSource()). */
export function setReturnSourceForTest(source: AccountSource | null): void { injected = source; controller = null; }

let controller: ReturnController | null = null;
const ctl = (): ReturnController | null => {
  if (!isDreamWeave()) return null;
  return (controller ??= new ReturnController({ server: edition(), source: boundSource() }));
};

/**
 * While the front door (dreamweave/frontdoor) is on screen the old one-click return must not run: the door signs the
 * player in itself, and a stored login firing underneath would collide with it ("account in use"). While set,
 * returnTakeAutoLogin() returns null and returnRefreshBanner() does nothing. Set by createFrontDoor and the door's
 * resume, cleared by its suspend (the world is up: frontdoor/handoff.ts) and its dispose.
 */
let frontDoorActive = false;
export function setFrontDoorActive(flag: boolean): void { frontDoorActive = flag; }
export function isFrontDoorActive(): boolean { return frontDoorActive; }

/** Test hook: back to a fresh controller. */
export function resetReturnWiring(): void { controller = null; injected = undefined; frontDoorActive = false; }

/** The boot gate resolved: the game files are ready. Reads the stored account. */
export async function returnFilesReady(): Promise<void> {
  const c = ctl();
  if (!c) return;
  c.noteFilesReady();
  await c.prepare();
}

/** The stored login to use instead of showing the launcher, once per page load; null otherwise. */
export function returnTakeAutoLogin(): AccountRecordLike | null { return frontDoorActive ? null : ctl()?.takeAutoLogin() ?? null; }

/** The launcher is about to be shown: a login that follows is the player's own. Also shows the banner. */
export function returnLauncherShown(): void {
  const c = ctl();
  if (!c) return;
  c.noteManualLogin();
  if (!frontDoorActive) void c.refreshBanner();
}

/** The message and prefill for a refused stored login (bad credentials only), or null. */
export function returnLoginFailed(f: LoginFailure): StoredLoginRefusal | null { return ctl()?.onLoginFailure(f) ?? null; }

export function returnPrefillAccount(): string | null { return ctl()?.prefillAccount() ?? null; }
export function returnRefreshBanner(): void { if (!frontDoorActive) void ctl()?.refreshBanner(); }
export function returnHideBanner(): void { ctl()?.hideBanner(); }

/** A login was accepted (character list received): refreshes a stale stored password after a refused stored login. */
export function returnLoginAccepted(username: string, password: string): void { void ctl()?.loginAccepted(username, password); }
