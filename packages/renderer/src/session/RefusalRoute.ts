/**
 * RefusalRoute — where a refusal the player can meet is shown.
 *
 * Retail's surfaces (ui/ConnectionNotices.ts has the decomp anchors):
 *  - gmUIFlow::RecvNotice_CharacterError @ 0047a7c0 queues the Disconnected
 *    UI mode (layout 0x21000002) for its account-level codes and the
 *    character-management mode with the OK dialog (0x2100003C type 3) for
 *    the rest; its `default:` shows nothing.
 *  - CPlayerSystem::Handle_AccountBooted @ 00562a70 / Handle_AccountBanned
 *    @ 00562bd0 move the flow to the Disconnected mode.
 *
 * Retail had no launcher: a refused login ended the process, and the player
 * picked a world and typed the password again in the separate launcher.
 * Ours keeps the player in the page, so the rule here (a named browser-UX
 * consistency choice, Jake 2026-10-18) is:
 *  - **Before the world** every account-level refusal (an AccountBoot or
 *    AccountBanned on login, the account-level CharacterErrors, another tab
 *    of this browser taking the account) is the OK dialog. A launcher login
 *    shows it over the launcher, where the player can fix what was refused;
 *    a URL login (dev tooling, no launcher in its flow) shows it where it is
 *    and OK relaunches the connect cycle, as the Disconnected screen's
 *    button did.
 *  - **From the world** (in it, or an automatic resume of a drop from it)
 *    retail's Disconnected screen stays.
 *  - A CharacterError outside retail's switch ends a pre-world wait with the
 *    generic "Could not enter the game" dialog over character select instead
 *    of leaving the Entering World dialog up forever; in the world it still
 *    shows nothing, as retail.
 */

import { CharacterError } from '@ac/shared';
import { characterErrorNotice, type ConnectionNotice } from '../ui/ConnectionNotices.js';
import { loginFailureText, type World } from '../launcher/worldDirectory.js';
import type { WorldBootKind } from '../telemetry/WorldReporter.js';

export interface RefusalContext {
  /** In the world: PlayerCreate arrived (SessionLifecycle.inWorld) or the world is running. */
  inWorld: boolean;
  /**
   * An automatic resume of a drop is under way (SessionLifecycle.resumingAfterDrop): from the
   * world, chargen or character select (UX.charselect-resume). A refusal of its login ends it on
   * the Disconnected screen, where the drop would have left the player without the resume.
   */
  resuming: boolean;
  /** The player logged in from the launcher (not a dev URL login). */
  launcherLogin: boolean;
}

/**
 * An account-level refusal: 'disconnected' = retail's Disconnected screen
 * (from the world), 'launcher' = the OK dialog over the launcher (a launcher
 * login before the world), 'relaunch' = the OK dialog whose OK relaunches the
 * connect cycle (a URL login before the world).
 */
export type AccountRefusalRoute = 'disconnected' | 'launcher' | 'relaunch';

export function accountRefusalRoute(ctx: RefusalContext): AccountRefusalRoute {
  if (ctx.inWorld || ctx.resuming) return 'disconnected';
  return ctx.launcherLogin ? 'launcher' : 'relaunch';
}

/**
 * A CharacterError's route: 'account' (accountRefusalRoute decides the
 * surface), 'charselect' (the OK dialog over character select), or 'none'
 * (retail's `default:` in the world: nothing shown).
 */
export interface CharacterErrorRoute {
  route: 'account' | 'charselect' | 'none';
  /** The dialog / screen text. */
  text: string;
  /** The retail notice (token '' for a code outside the switch). */
  notice: ConnectionNotice;
}

/**
 * The connecting screen's line while ACE still holds the account's last
 * session (CharacterError.Logon with a timed fresh login scheduled:
 * ClientConnection.scheduleLoginRetryAfterReject, up to 40 tries). Retail
 * showed the Disconnected screen at once; ours waits, so it says for what.
 */
export function staleSessionWaitText(attempt: number, max: number): string {
  const base = 'Waiting for the server to release your last session…';
  return attempt > 0 && max > 0 ? `${base} (try ${attempt} of ${max})` : base;
}

/** The text that ends a pre-world wait for a code retail's switch does not list. */
export function genericEnterRefusalText(): string {
  return characterErrorNotice(CharacterError.EnterGameOldCharacter).text;
}

/**
 * `connecting`: the connecting screen is still up (no character list of this
 * connect yet). A refusal there has no character select to return to, so a
 * would-be char-select dialog ends the connect as an account-level refusal
 * does (an OK alone would leave Please Wait up with nothing behind it).
 *
 * `loginRefused`: the code refused the login itself, before this connect's
 * character list (ConnectionEvent.beforeCharacterList). Such an
 * account-level refusal is worded for the launcher's `world` like a NetError
 * login refusal (worldDirectory loginFailureText): a LogonServerFull on a
 * world with a per-address session rule is that rule, a resume's attempt
 * included (the Disconnected screen shows the same text). After the list
 * the same code is ACE's closed world or shutdown, and keeps retail's text.
 */
export function characterErrorRoute(
  code: number,
  ctx: { inWorld: boolean; connecting?: boolean; loginRefused?: boolean; world?: Pick<World, 'name' | 'registration' | 'registrationUrl' | 'perIpLimits'> | null },
): CharacterErrorRoute {
  const notice = characterErrorNotice(code);
  if (notice.surface === 'disconnected') {
    const text = ctx.loginRefused ? loginFailureText(notice, ctx.world ?? null, false) : notice.text;
    return { route: 'account', text, notice };
  }
  if (notice.surface === 'none' && ctx.inWorld) return { route: 'none', text: notice.text, notice };
  const text = notice.surface === 'dialog' ? notice.text : genericEnterRefusalText();
  if (!ctx.inWorld && ctx.connecting) return { route: 'account', text, notice };
  return { route: 'charselect', text, notice };
}

/**
 * TELEMETRY.account-taken-endcause — the world telemetry's endCause for an
 * account-level end (WorldReporter WORLD_END_CAUSES). Every one of them is a
 * deliberate stop (no automatic resume), and the monitor's resume check needs
 * to tell it from a drop that should have resumed: prod 2026-11-01..08, ten
 * in-world `world_left` disconnects with no resume all came from here and
 * carried no endCause.
 *  - 'other_tab': AccountTabGuard (another tab of this browser took the
 *    account, or the player chose "log this tab out" there).
 *  - 'account_taken': CharacterError.Logon, which ACE sends to the old session
 *    when the account logs in elsewhere (AuthenticationHandler.cs:189).
 *  - 'server_boot': AccountBoot / AccountBanned, and every other
 *    account-level CharacterError (ACE's AccountLogin on a failed save,
 *    ServerCrash, AccountInvalid, …).
 */
export type AccountEndCause = 'account_taken' | 'other_tab' | 'server_boot';

export type AccountEndSource =
  | { kind: 'other_tab' }
  /** `reasonToken`: the boot reason as PreworldReporter.bootReasonToken's closed code, never the text. */
  | { kind: 'boot'; reasonToken?: string }
  | { kind: 'banned' }
  | { kind: 'character_error'; code: number };

/**
 * OBS.server-boot-source — an account-level end as the world telemetry reports it: the cause, and
 * which message ended the session (WorldReporter WORLD_BOOT_KINDS; dropFields bounds each field).
 */
export interface AccountEnd {
  endCause: AccountEndCause;
  bootKind: WorldBootKind;
  /** character_error only: the CharacterError code. */
  bootCode?: number;
  /** boot only: the reason's closed code (PreworldReporter BOOT_REASON_TOKENS). */
  bootReason?: string;
}

export function accountEnd(source: AccountEndSource): AccountEnd {
  const endCause = accountEndCause(source);
  switch (source.kind) {
    case 'character_error': return { endCause, bootKind: 'character_error', bootCode: source.code >>> 0 };
    case 'boot': return { endCause, bootKind: 'boot', ...(source.reasonToken ? { bootReason: source.reasonToken } : {}) };
    default: return { endCause, bootKind: source.kind };
  }
}

export function accountEndCause(source: AccountEndSource): AccountEndCause {
  switch (source.kind) {
    case 'other_tab': return 'other_tab';
    case 'character_error': return source.code === CharacterError.Logon ? 'account_taken' : 'server_boot';
    default: return 'server_boot';
  }
}

/**
 * Why the Disconnected screen is up: 'connection_lost' (retail's ServerDied: a
 * drop the automatic resume could not bring back) or 'account' (the server or
 * another login ended this account's session: ACE's in-world
 * CharacterError.Logon when another client logged in, GDL's AccountBoot,
 * AccountTabGuard's stand-down, the player choosing "log this tab out" in
 * another tab, or any other boot / ban / account-level CharacterError).
 */
export type DisconnectedCause = 'connection_lost' | 'account';

/**
 * What the Disconnected screen's "Quit Game" button (0x10000418) does.
 * Retail exited the process; a tab cannot, so after a lost connection it
 * logs in again (a fresh connect cycle). BUG.old-tab-quit-steals-account
 * (Coldeve 2026-11-06): after another tab's login took the account, Quit
 * Game in the old tab logged it back in, which booted the newer tab, and the
 * player had to log in there twice. After an account-level end it now leaves
 * for the server select instead, with no login: logging in again from there
 * is the player's own choice. A URL login (dev tooling, no launcher in its
 * flow) keeps the relaunch.
 */
export function disconnectedQuitAction(ctx: { cause: DisconnectedCause; launcherLogin: boolean }): 'relaunch' | 'launcher' {
  return ctx.cause === 'account' && ctx.launcherLogin ? 'launcher' : 'relaunch';
}
