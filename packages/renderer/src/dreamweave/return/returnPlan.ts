/**
 * DreamWeave F5 (plan r2 step 9): the return decisions, pure and injectable.
 *
 * - decideReturnLogin: auto-login only when the boot gate says the game files are ready AND an account
 *   record exists. Never otherwise (a login must not start before the files that the world needs are on disk).
 * - badCredentialsFailure: which login failures mean "the stored password no longer works". Everything else
 *   (server down, account in use, a ban) keeps webAC's own message.
 */
import { PASSWORD_MISMATCH_BOOT_REASON } from '../../session/AccountBoot.js';
import type { AccountRecordLike, AccountSource } from './types.js';

export async function decideReturnLogin(
  deps: { filesReady: boolean; source: AccountSource | null; server: string },
): Promise<AccountRecordLike | null> {
  if (!deps.filesReady || !deps.source) return null;
  try { return (await deps.source.getAccount(deps.server)) ?? null; } catch { return null; } // a store error is "no record", never a boot crash
}

export type LoginFailure =
  | { kind: 'boot'; reason: string | undefined | null }
  | { kind: 'netError'; token: string };

/** ACE answers a wrong password with an AccountBoot of PASSWORD_MISMATCH_BOOT_REASON; GDL-style servers with these NetErrors. */
const BAD_CREDENTIAL_TOKENS: ReadonlySet<string> = new Set([
  'ID_ConnectionError_ClientLogOnFailed',
  'ID_ConnectionError_AccountAuthenticationFailed',
]);

export function badCredentialsFailure(f: LoginFailure): boolean {
  return f.kind === 'boot' ? f.reason === PASSWORD_MISMATCH_BOOT_REASON : BAD_CREDENTIAL_TOKENS.has(f.token);
}

/** What to do about a refused stored login: the message to show over the launcher and the account name to prefill. */
export interface StoredLoginRefusal { message: string; prefill: string }

/**
 * The "which message + which prefill" decision for a refused STORED login. Bad credentials only (the stored
 * password no longer works): the plain message and the stored username. null for any other failure, or when the
 * login was not the stored one: webAC's own message then stands.
 */
export function storedLoginRefusal(
  f: LoginFailure, ctx: { storedLoginInFlight: boolean; username: string | null; message: string },
): StoredLoginRefusal | null {
  if (!ctx.storedLoginInFlight || ctx.username === null || !badCredentialsFailure(f)) return null;
  return { message: ctx.message, prefill: ctx.username };
}
