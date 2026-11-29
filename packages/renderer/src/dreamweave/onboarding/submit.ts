/**
 * DreamWeave onboarding (plan r2 step 8): one "Create character" press, from the creator's choices to the
 * stored record, as text the creator shows.
 *
 * Order (invariant 6): the account record is written (and read back) BEFORE the login that creates the account
 * on the server, then the character is added to it after the server confirms the create.
 */
import { CREATOR_COPY, CREATOR_PLACEHOLDER_COPY, fill } from './copy.js';
import { addCharacter, getAccount, replaceAccountWithoutCharacters, saveNewAccountIfMissing } from './accountStore.js';
import { creatorCharacterCreate } from './encode.js';
import { createCharacterHeadless, type CreateOutcome, type HeadlessConnection, type HeadlessTimeouts } from './headlessSession.js';
import { nameAcceptable, type Creator } from './creatorState.js';

export interface SubmitDeps {
  /** The edition id the record is stored under. */
  server: string;
  /** The relay WebSocket URL (the edition config's bridgeUrl). */
  bridgeUrl: string;
  makeConnection?: (url: string) => HeadlessConnection;
  timeouts?: Partial<HeadlessTimeouts>;
  onPhase?(phase: 'connecting' | 'creating'): void;
  /** Test seam: the session runner. */
  run?: typeof createCharacterHeadless;
}

export type SubmitResult =
  | { kind: 'created'; name: string; message: string; accountNotice: string }
  /** Back to the name step with this message (the name was refused). */
  | { kind: 'name'; message: string }
  /** Stay on the name step; pressing Create again retries. */
  | { kind: 'error'; message: string }
  /**
   * The server refused the stored credentials and the stored account has no character: offer to start over with a
   * fresh account (startOverAndSubmit). Never offered for an account with characters.
   */
  | { kind: 'start_over'; message: string };

export function outcomeText(o: CreateOutcome): SubmitResult | null {
  switch (o.kind) {
    case 'created': return null;
    case 'name_in_use': return { kind: 'name', message: CREATOR_COPY.nameInUse };
    case 'name_banned': return { kind: 'name', message: CREATOR_COPY.nameNotAllowed };
    case 'unreachable': return { kind: 'error', message: CREATOR_COPY.unreachable };
    case 'failed': return { kind: 'error', message: fill(CREATOR_COPY.failed, { reason: CREATOR_PLACEHOLDER_COPY.reasons[o.reason] }) };
  }
}

export async function submitCharacter(c: Creator, deps: SubmitDeps): Promise<SubmitResult> {
  if (!nameAcceptable(c.choices.name)) return { kind: 'name', message: CREATOR_COPY.nameNotAllowed };
  let account;
  try {
    account = await saveNewAccountIfMissing(deps.server);
  } catch {
    return { kind: 'error', message: fill(CREATOR_COPY.failed, { reason: CREATOR_PLACEHOLDER_COPY.saveFailed }) };
  }
  const outcome = await (deps.run ?? createCharacterHeadless)({
    url: deps.bridgeUrl,
    username: account.username,
    password: account.password,
    characterName: c.choices.name,
    buildMessage: (accountName) => creatorCharacterCreate(c, accountName),
    makeConnection: deps.makeConnection,
    timeouts: deps.timeouts,
    onPhase: deps.onPhase,
  });
  if (outcome.kind === 'failed' && outcome.reason === 'credentials_refused') {
    const stored = await getAccount(deps.server);
    if (stored && stored.characters.length === 0) return { kind: 'start_over', message: CREATOR_COPY.startOverPrompt };
  }
  if (outcome.kind !== 'created') return outcomeText(outcome)!;
  try { await addCharacter(deps.server, outcome.name); } catch { /* the character exists on the server; the list is a convenience */ }
  return {
    kind: 'created', name: outcome.name,
    message: fill(CREATOR_COPY.success, { name: outcome.name }),
    accountNotice: CREATOR_COPY.accountNotice,
  };
}

/** "Start over": replace the stored account (only one with no character) with a fresh one, then create again. */
export async function startOverAndSubmit(c: Creator, deps: SubmitDeps): Promise<SubmitResult> {
  try {
    await replaceAccountWithoutCharacters(deps.server);
  } catch {
    return { kind: 'error', message: fill(CREATOR_COPY.failed, { reason: CREATOR_PLACEHOLDER_COPY.saveFailed }) };
  }
  return submitCharacter(c, deps);
}
