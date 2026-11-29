/**
 * DreamWeave onboarding (plan r2 step 8): the creator's player-facing text.
 *
 * CREATOR_COPY is orchestrator-owned and verbatim. CREATOR_PLACEHOLDER_COPY holds the strings the step needed
 * that were not supplied; each is a clear placeholder awaiting orchestrator wording (listed in the PR body).
 */
import type { FailureReason } from './headlessSession.js';

export const CREATOR_COPY = {
  entryButton: 'Create your character while you wait',
  title: 'Create your character',
  presetHeading: 'Choose a path',
  editHeading: 'Make it yours',
  appearanceHeading: 'Appearance',
  randomize: 'Randomize',
  nameHeading: 'Name your character',
  nameLabel: 'Name',
  create: 'Create character',
  back: 'Back',
  next: 'Next',
  nameInUse: 'That name is taken. Try another.',
  nameNotAllowed: 'That name isn\'t allowed. Try another.',
  unreachable: 'Can\'t reach the DreamWeave server right now. Try again in a moment.',
  failed: 'Character creation failed: {reason}. Try again.',
  startOverPrompt: 'Your saved account could not be used. Start over with a new account?',
  startOver: 'Start over',
  cancel: 'Cancel',
  success: '{name} is ready. You can log in as soon as the game files finish.',
  accountNotice: 'We made an account for you and saved it in this browser. You can claim it later to play from other devices.',
} as const;

/** PLACEHOLDERS: wording pending from the orchestrator. */
export const CREATOR_PLACEHOLDER_COPY = {
  /** Offered on its own when the files are ready and this browser holds no account. */
  standaloneIntro: 'New to DreamWeave? Create a character now, or skip if you already have an account.',
  skip: 'Skip, I have an account',
  continue: 'Continue',
  loadingCatalog: 'Loading character options...',
  catalogUnavailable: 'Character options could not be loaded.',
  retry: 'Try again',
  noPresets: 'No character paths are available right now.',
  creating: 'Creating your character...',
  heritage: 'Heritage',
  gender: 'Gender',
  startArea: 'Starting town',
  attributes: 'Attributes',
  attributeCreditsLeft: 'Attribute points left: {n}',
  skills: 'Skills',
  skillCreditsLeft: 'Skill credits left: {n}',
  skillCost: '{n} credits',
  untrained: 'Untrained',
  trained: 'Trained',
  specialized: 'Specialized',
  noEdits: 'This path is set. Continue to choose how your character looks.',
  appearanceLocked: 'This path sets your look.',
  none: 'None',
  /** "{label} {n} of {total}", e.g. "Hair style 3 of 51". */
  selectorValue: '{label} {n} of {total}',
  previous: 'Previous {label}',
  following: 'Next {label}',
  hairStyle: 'Hair style', hairColor: 'Hair color', eyes: 'Eyes', eyeColor: 'Eye color', nose: 'Nose', mouth: 'Mouth',
  skinShade: 'Skin shade', hairShade: 'Hair shade',
  headgear: 'Headgear', headgearColor: 'Headgear color', headgearShade: 'Headgear shade',
  shirt: 'Shirt', shirtColor: 'Shirt color', shirtShade: 'Shirt shade',
  pants: 'Pants', pantsColor: 'Pants color', pantsShade: 'Pants shade',
  footwear: 'Footwear', footwearColor: 'Footwear color', footwearShade: 'Footwear shade',
  saveFailed: 'this browser could not save your account',
  unexpected: 'something unexpected went wrong',
  reasons: {
    server_full: 'the server is full',
    no_new_accounts: 'the server is not accepting new accounts right now',
    account_in_use: 'the account is already logged in',
    banned: 'this account is banned',
    refused: 'the server refused the login',
    credentials_refused: 'the server refused the account saved in this browser',
    no_slot: 'this account has no free character slot',
    too_many_sessions: 'too many DreamWeave sessions are open from your network',
    timeout: 'the server did not answer in time',
    connection_lost: 'the connection to the server closed',
    files_mismatch: 'the game files do not match the server',
    heritage_unavailable: 'that heritage is not available right now',
    rejected: 'the server did not accept this character',
    database: 'the server could not save the character',
    server_error: 'the server sent something unexpected',
  } satisfies Record<FailureReason, string>,
} as const;

export const fill = (template: string, vars: Record<string, string | number>): string =>
  template.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));
