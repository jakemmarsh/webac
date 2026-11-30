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
  /**
   * Website and Source are the design's (Main.dc.html). The Discord invite is the server's own: the one the game's
   * welcome text sends (ACE WorldManager.cs) and the market's SiteLinks.Discord use. The design had it pointing at the website.
   */
  websiteHref: 'https://acdreamweave.com',
  discordHref: 'https://discord.gg/p2h3yca4BD',
  sourceHref: 'https://github.com/Awful-Waffle-Rofl/dreamweave-web',
  // CharacterSelect.dc.html / Creator1.dc.html header
  filesChip: 'Game files',
  filesReadyChip: 'Game files ready',
  signedInAs: 'Signed in as',
  signOut: 'Sign out',
  // TODO(owner copy): the signed-in header's entry to the game-files screen, and the screen's way back.
  manageFiles: 'Game files',
  manageFilesLabel: 'Manage game files',
  backFromFiles: 'Back',
  closeFiles: 'Close',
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
  // TODO(owner copy): the folder-first wording.
  ownText: 'Choose your Asheron\'s Call folder. We look for client_portal.dat, client_cell_1.dat and client_local_English.dat in it, and read nothing else.',
  chooseFolder: 'Choose game folder',
  chooseFiles: 'Choose files instead',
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
  // TODO(owner copy): the folder picker found some, but not all, of the three files. {names} is a comma list of file names.
  folderMissing: 'That folder is missing {names}. Pick the folder that holds all three, or use Choose files instead.',
  // TODO(owner copy): the scan stopped at its entry or time limit before finding all three.
  folderTooBig: 'That folder has too many files to search. Pick the folder that holds the game files directly, or use Choose files instead.',
  // TODO(owner copy): a file name found more than once. {name} is the file, {folders} a comma list of folders.
  folderDuplicate: 'Found {name} more than once ({folders}). Pick a folder with only one copy, or use Choose files instead.',
  // TODO(owner copy): the folder input reported a folder with nothing in it.
  folderEmpty: 'That folder has no files in it. Pick the folder that holds your game files.',
  // TODO(owner copy): shown while the chosen folder is being searched.
  folderScanning: 'Looking for your game files...',
  // TODO(owner copy): the folder picker could not be opened or read.
  folderFailed: 'We couldn\'t read that folder. Try again, or use Choose files instead.',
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
  // The select screen's "Create a new character" is the design's own wording (CharacterSelect.dc.html).
  createNew: 'Create a new character',
  filesFailed: 'Something went wrong getting the game files. Try again, or choose your own files instead.',
} as const;

/** "190 of 500 MB" - whole megabytes. */
export const fmtMb = (bytes: number): string => String(Math.round(bytes / (1024 * 1024)));

/** "about 2 min left" (the design's wording), "about 45 sec left" under a minute and a half. */
export function fmtEta(seconds: number): string {
  if (seconds < 90) return fill(TODO_COPY.etaSeconds, { n: Math.max(1, Math.round(seconds)) });
  return `about ${Math.round(seconds / 60)} min left`;
}

/**
 * The one-screen creator (Creator1.dc.html): verbatim from the owner-approved design. A string the design lacks is
 * marked `TODO(owner copy)`. Templates use {name} holes.
 */
export const CREATOR_FD_COPY = {
  lookHeading: '1 \u00b7 Your look',
  surprise: 'Surprise me',
  heritage: 'Heritage',
  heritageTipLabel: 'About heritage',
  heritageTipLead: 'Mostly a look.',
  // TODO(owner copy): the heritage chip's hover line: the augmentation that heritage starts with (ACE PlayerFactory.SetInnateAugmentations).
  heritageStarts: 'Starts with {name}: {effect}',
  heritageTipBody: ' Heritage sets your face, hair and starting clothes, plus a small starting perk. Any heritage can play any style, so pick the one you like the look of.',
  body: 'Body',
  bodyTipLabel: 'About body type',
  bodyTip: 'Purely cosmetic. It changes nothing about how your character plays.',
  bodyGroup: 'Body type',
  appearanceTabs: 'Appearance',
  tabFace: 'Face', tabHair: 'Hair', tabClothes: 'Clothes',
  // The Gear Knight's one look list (owner, 2026-11-30): hair colour = Primary, skin = Secondary, eyes = Tertiary,
  // under one tab the owner named Colors.
  tabColors: 'Colors',
  rowPrimary: 'Primary color', rowSecondary: 'Secondary color', rowTertiary: 'Tertiary color',
  rowEyes: 'Eyes', rowNose: 'Nose', rowMouth: 'Mouth', rowSkin: 'Skin', rowHair: 'Hair style',
  rowHeadgear: 'Headgear', rowShirt: 'Shirt', rowTrousers: 'Trousers', rowFootwear: 'Footwear',
  swatchEyes: 'Eye color', swatchSkin: 'Skin tone', swatchHair: 'Hair color', swatchShirt: 'Shirt color',
  swatchTrousers: 'Trousers color', swatchHeadgear: 'Headgear color', swatchFootwear: 'Footwear color',
  none: 'None',
  valueOf: '{n} of {total}',
  previous: 'Previous {label}',
  next: 'Next {label}',
  // TODO(owner copy): the starting style fixes the look, so the controls are off.
  lookLocked: 'This starting style sets your look.',

  // Owner ruling: the button is always this, never a style or "Custom" (the player is not locked into a build).
  create: 'Create Character',
  createSub: 'Ready to play as soon as the game files finish',
  // TODO(owner copy): the same line once the game files are ready (the line above would say they are still coming).
  createSubReady: 'Ready to play right away',
  // TODO(owner copy): shown on the button while the create runs.
  creating: 'Creating your character...',
  nameLabel: 'Character name',
  // TODO(owner copy): the small dice button beside the name field that suggests another generated name (title and aria-label).
  nameReroll: 'Another name',
  nameRerollLabel: 'Suggest another character name',
  nameTipLabel: 'About names',
  nameTip: 'The name other players see. It has to be unique on DreamWeave, and you can\'t change it later.',
  startsIn: 'Starts in {town}',
  namePlaceholder: 'Aelith Vane',

  previewLabel: 'Character preview',
  previewLoading: 'Loading {heritage} styles',
  // TODO(owner copy): shown over the doll when the 3D view cannot start.
  previewUnavailable: 'The 3D preview isn\'t available here. You can still make your character.',
  turnLeft: 'Turn left', zoomIn: 'Zoom in', zoomOut: 'Zoom out', turnRight: 'Turn right',
  dragToTurn: 'Drag to turn',

  playHeading: '2 \u00b7 How you play',
  styleHeading: 'Starting style',
  styleTipLabel: 'About starting styles',
  // TODO(owner copy): the chip a build becomes the moment attributes or skills differ from the chosen style.
  styleCustom: 'Custom',
  styleCustomBlurb: 'Your own mix of attributes and skills. Pick a style again to start over from it.',
  styleTip: 'A ready-made build with sensible attributes and skills. Pick one and you\'re done, or fine-tune anything below. Most skills can still be trained later as you level.',
  attributes: 'Attributes',
  attributesTipLabel: 'About attributes',
  attributesTip: 'Your raw abilities, {min} to {max} each, {total} points in all. They raise the skills that use them.',
  attributeLabels: { strength: 'Strength', endurance: 'Endurance', coordination: 'Coordination', quickness: 'Quickness', focus: 'Focus', self: 'Self' },
  attributeHelp: {
    strength: 'Melee damage and how much you can carry. Key for heavy and two-handed weapons.',
    endurance: 'Health, stamina and how fast they come back. Good for every style.',
    coordination: 'Accuracy with weapons and bows. Key for archers and finesse fighters.',
    quickness: 'Run speed and how well you dodge.',
    focus: 'Mana, and how fast you learn magic.',
    self: 'Mana, and the strength of your spells and magic defense.',
  },
  aboutAttribute: 'About {name}',
  pointsLeft: '{n} points left',
  skills: 'Skills',
  skillsTipLabel: 'About skills',
  skillsTipSpecialized: 'Specialized',
  skillsTipTrained: 'Trained',
  skillsTipA: ' skills grow fastest and go highest. ',
  skillsTipB: ' skills you can use and raise. Untrained skills wait until you spend credits on them later. Up arrow trains, again specializes; down steps back.',
  searchLabel: 'Search skills',
  searchPlaceholder: 'Search',
  creditsLeft: '{n} credits left',
  creditsTipLabel: 'About credits',
  creditsTip: 'Unspent credits can be spent later if you want to save up as you level.',
  groupSpecialized: 'Specialized', noteSpecialized: 'Grow fastest, go highest',
  groupTrained: 'Trained', noteTrained: 'Usable and raisable',
  groupUntrained: 'Untrained', noteUntrained: 'Raise to train',
  noMatch: 'No skill matches "{q}".',
  trainFree: 'Train free', train: 'Train {n}', spec: 'Spec +{n}', max: 'Max',
  raise: 'Raise {name}', lower: 'Lower {name}', aboutSkill: 'About {name}',
  popoverCosts: ' Trains for {train} credits, specializes for {spec} more.',
  // TODO(owner copy): the starting style fixes these, so the controls are off.
  attributesLocked: 'This starting style sets your attributes.',
  skillsLocked: 'This starting style sets your skills.',

  // TODO(owner copy): the character options could not be loaded.
  // TODO(owner copy): Create is blocked because the catalog lists no start area for this heritage.
  noStartArea: 'This heritage has no starting town right now. Pick another heritage.',
  loadingCatalog: 'Loading character options...',
  catalogUnavailable: 'Character options could not be loaded.',
  retry: 'Try again',
  noStyles: 'No starting styles are available right now.',
  back: 'Back to your characters',
} as const;

/**
 * The character select screen. The design (CharacterSelect.dc.html) has the heading, the list label, the card parts,
 * the offline-bonus box, "Last played", "Play {name}", the turn buttons and "Create a new character"; the rest is
 * marked TODO(owner copy).
 */
export const SELECT_COPY = {
  heading: 'Welcome back',
  listHeading: 'Your characters',
  stageLabel: 'Selected character',
  level: 'Level {n}',
  lastPlayed: 'Last played {when}',
  // TODO(owner copy): never played (the server has no last-played time yet): replaces the whole "Last played ..." line.
  newCharacter: 'New character',
  // TODO(owner copy): the stand-in under a character that has no summary (no heritage or sex to draw).
  silhouetteLabel: 'Preview not available for this character',
  bonusHeading: 'Offline bonus',
  bonusSub: 'Earned while you were away',
  play: 'Play {name}',
  turnLeft: 'Turn left',
  turnRight: 'Turn right',
  previewLabel: 'Character preview',
  // Reuses the creator's wording for the same condition (the 3D view cannot start).
  previewUnavailable: 'The 3D preview isn\'t available here.',
  previewLoading: 'Loading the preview',
  // Under the doll when worn gear fell back to the base figure and the player's own game files are not ready yet.
  gearNeedsFiles: 'Your gear appears here once your game files are ready.',
  // TODO(owner copy): a character marked for deletion (greyed, cannot be played).
  beingDeleted: 'Being deleted',
  // TODO(owner copy): every character slot is taken, so Create is off.
  slotsFull: 'All {n} character slots are in use.',
  // TODO(owner copy): no character can be played (none yet, or all are being deleted).
  nothingToPlay: 'No character to play yet.',
  // The wording the owner gave for Play pressed before the game files are ready.
  waitingForFiles: 'Waiting for game files... you\'ll enter as soon as they finish',
  // TODO(owner copy): cancel the wait above.
  cancelWait: 'Cancel',
  // TODO(owner copy): the waiting line's link to the Game files screen.
  openFiles: 'Open game files',
  // TODO(owner copy): after Play, until the world is shown (frontdoor/handoff.ts).
  entering: 'Entering Dereth...',
} as const;

/** The hand-off's two banners live in handoff.ts (so main.ts does not pull this file into the main bundle). */
export { HANDOFF_COPY } from './handoff.js';
