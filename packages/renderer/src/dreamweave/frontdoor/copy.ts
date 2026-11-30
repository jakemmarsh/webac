/**
 * DreamWeave front door: every player-facing string, in one place.
 *
 * Source of truth is the owner-approved design (dw-frontdoor-design: Main.dc.html for the Start screen,
 * CharacterSelect.dc.html and Creator1.dc.html for the shared header). Those strings are verbatim. A string the
 * design does not have is marked `// TODO(owner copy)` and needs the owner's wording; each is listed in the PR body.
 *
 * Templates use {name} holes, filled with `fill`.
 */

export const fill = (template: string, vars: Record<string, string | number>): string =>
  template.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));

export const HEADER_COPY = {
  wordmark: 'DreamWeave',
  navLabel: 'Links',
  website: 'Website',
  discord: 'Discord',
  source: 'Source code',
  /** The links as the design has them (Main.dc.html). The Discord href is the design's own: it points at the website. */
  websiteHref: 'https://acdreamweave.com',
  discordHref: 'https://acdreamweave.com',
  sourceHref: 'https://github.com/Awful-Waffle-Rofl/dreamweave-web',
  // CharacterSelect.dc.html / Creator1.dc.html header
  filesChip: 'Game files',
  filesReadyChip: 'Game files ready',
  signedInAs: 'Signed in as',
  signOut: 'Sign out',
} as const;

export const START_COPY = {
  heading: 'Step into Dereth',
  intro: 'DreamWeave is a free Asheron\'s Call server you can play right here in your browser. Two quick things to get started, and they run at the same time.',
  footer: 'DreamWeave is a free, fan-run server. Asheron\'s Call is a trademark of its owners; DreamWeave isn\'t affiliated with them.',

  accountHeading: 'Your account',
  accountTip: 'One account holds all your characters. It lives on the DreamWeave server, so the same login works in the browser and in the classic client.',
  accountTipLabel: 'About accounts',
  newHereLead: 'New here?',
  newHereBody: ' Make up an account name and a password. We create the account for you when you continue.',
  playedBeforeLead: 'Played before?',
  playedBeforeBody: ' Use the account name and password you already have.',
  accountNameLabel: 'Account name',
  accountNamePlaceholder: 'for example, lanternrunner',
  passwordLabel: 'Password',
  passwordPlaceholder: 'At least 8 characters',
  show: 'Show',
  hide: 'Hide',
  showPasswordLabel: 'Show password',
  remember: 'Remember me on this device',
  rememberTip: 'Signs you straight in next time you open DreamWeave. Leave it off on a shared computer.',
  rememberTipLabel: 'About remember me',
  continue: 'Continue',
  createdPrefix: 'Welcome! We created the account ',
  createdSuffix: ' for you.',
  wrongPrefix: 'That password doesn\'t match the account ',
  wrongSuffix: '. If you\'re new, that name is taken, so pick a different one.',
  continueNote: 'Continue takes you to your characters, or to character creation if you\'re new. The game files keep downloading in the background.',

  filesHeading: 'Game files',
  filesTip: 'DreamWeave runs the original Asheron\'s Call game files in your browser. They aren\'t part of DreamWeave, so you get them once, and they stay saved in this browser for next time.',
  filesTipLabel: 'About game files',
  downloadHeading: 'Download them for me',
  recommended: 'Recommended',
  downloadText: 'About 500 MB from the community archive on mega.nz. Needs about 1.7 GB of free space while it downloads.',
  consent: 'I\'m OK downloading the original game files from mega.nz',
  startDownload: 'Start download',
  ownHeading: 'I already have Asheron\'s Call',
  ownText: 'Choose client_portal.dat, client_cell_1.dat and client_local_English.dat from your game folder.',
  chooseFiles: 'Choose files',
  filesProgressLabel: 'Game files',
  rowLanguage: 'Language file',
  rowWorld: 'World map',
  rowArt: 'Art and models',
  rowDone: 'Done',
  rowDownloading: 'Downloading',
  rowWaiting: 'Waiting',
  keepGoing: 'Keep going. You can sign in and make your character while this finishes.',
  cancelDownload: 'Cancel download',
  filesReadyTitle: 'Game files ready',
  filesReadyBody: 'Saved in this browser. Next time you\'ll start instantly.',
  useDifferent: 'Use different files',
} as const;

/** Text the design does not have. Entries marked TODO(owner copy) still need the owner's wording; the rest is orchestrator-written. */
export const TODO_COPY = {
  // Reuses the wording of onboarding/copy.ts CREATOR_COPY.unreachable.
  unreachable: 'Can\'t reach the DreamWeave server right now. Try again in a moment.',
  // TODO(owner copy)
  signInFailed: 'We couldn\'t sign you in: {reason}. Try again.',
  // TODO(owner copy): the reasons are onboarding/copy.ts's placeholder reasons, kept for the login-time failures.
  reasons: {
    server_full: 'the server is full',
    no_new_accounts: 'the server is not accepting new accounts right now',
    account_in_use: 'the account is already logged in', // not shown: accountInUse is used instead
    banned: 'this account is banned',
    refused: 'the server refused the login',
    credentials_refused: 'the server refused the login',
    no_slot: 'this account has no free character slot',
    too_many_sessions: 'too many DreamWeave sessions are open from your network',
    timeout: 'the server did not answer in time',
    connection_lost: 'the connection to the server closed',
    files_mismatch: 'the game files do not match the server',
    heritage_unavailable: 'that heritage is not available right now',
    rejected: 'the server did not accept the login',
    database: 'the server could not read the account',
    server_error: 'the server sent something unexpected',
  },
  accountNameTooLong: 'Account names can be up to 50 characters.',
  rememberFailed: 'You\'re signed in, but this browser couldn\'t remember you. You\'ll need to sign in again next time.',
  recordKept: 'You\'re signed in. This browser already remembers a different account, so it kept that one.',
  accountInUse: 'That account is signed in somewhere else. Log out there, then try again.',
  // TODO(owner copy): carried over from the old first-run screen (files/firstRun.ts persistRefused).
  persistRefused: 'Your browser may clear these files if your disk gets full.',
  rowProblem: 'Problem',
  etaSeconds: 'about {n} sec left',
  // TODO(owner copy): the temporary character view (steps 4-5 replace it).
  characterHeading: 'Your characters',
  characterNone: 'This account has no characters yet.',
  characterNote: 'Character creation and selection arrive in the next step.',
  filesFailed: 'Something went wrong getting the game files. Try again, or choose your own files instead.',
} as const;

/** "190 of 500 MB" - whole megabytes. */
export const fmtMb = (bytes: number): string => String(Math.round(bytes / (1024 * 1024)));

/** "about 2 min left" (the design's wording), "about 45 sec left" under a minute and a half. */
export function fmtEta(seconds: number): string {
  if (seconds < 90) return fill(TODO_COPY.etaSeconds, { n: Math.max(1, Math.round(seconds)) });
  return `about ${Math.round(seconds / 60)} min left`;
}
