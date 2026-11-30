/**
 * The creator's Create button, from the signed-in front-door session to the server: ONE headless session
 * (onboarding/headlessSession.ts createCharacterHeadless) with the account the player typed, sending the
 * CharacterCreate that `creatorCharacterCreate` builds (webAC's one encoder). Unlike onboarding/submit.ts it never
 * generates or replaces an account record: the credential is the session's.
 */
import { CREATOR_COPY } from '../../onboarding/copy.js';
import { addCharacter, getAccount } from '../../onboarding/accountStore.js';
import { createCharacterHeadless, type HeadlessConnection, type HeadlessTimeouts } from '../../onboarding/headlessSession.js';
import { creatorCharacterCreate } from '../../onboarding/encode.js';
import { nameAcceptable, type Creator } from '../../onboarding/creatorState.js';
import { outcomeText } from '../../onboarding/submit.js';

export interface CreateDeps {
  /** The edition id the account record is stored under. */
  server: string;
  bridgeUrl: string;
  makeConnection?: (url: string) => HeadlessConnection;
  timeouts?: Partial<HeadlessTimeouts>;
  onPhase?(phase: 'connecting' | 'creating'): void;
  /** Test seam: the session runner. */
  run?: typeof createCharacterHeadless;
}

export interface CreateCredentials { username: string; password: string }

export type CreateResult =
  | { kind: 'created'; name: string; guid: number }
  /** The name was refused (taken, not allowed): shown under the name field. */
  | { kind: 'name'; message: string }
  /** Anything else: a banner. */
  | { kind: 'error'; message: string };

export async function createForSession(c: Creator, who: CreateCredentials, deps: CreateDeps): Promise<CreateResult> {
  if (!nameAcceptable(c.choices.name)) return { kind: 'name', message: CREATOR_COPY.nameNotAllowed };
  const outcome = await (deps.run ?? createCharacterHeadless)({
    url: deps.bridgeUrl,
    username: who.username,
    password: who.password,
    characterName: c.choices.name,
    buildMessage: (accountName) => creatorCharacterCreate(c, accountName),
    makeConnection: deps.makeConnection,
    timeouts: deps.timeouts,
    onPhase: deps.onPhase,
  });
  if (outcome.kind !== 'created') {
    const t = outcomeText(outcome)!;
    return t.kind === 'name' ? { kind: 'name', message: t.message } : { kind: 'error', message: t.message };
  }
  // The stored record (Remember me) lists characters as a convenience: add to it only when it is THIS account's.
  try {
    const stored = await getAccount(deps.server);
    if (stored && stored.username === who.username) await addCharacter(deps.server, outcome.name);
  } catch { /* the character exists on the server; the record is a convenience */ }
  return { kind: 'created', name: outcome.name, guid: outcome.guid };
}
