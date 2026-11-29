/** DreamWeave F5 (plan r2 step 9): the one-click-return and claim wording. Orchestrator-owned and verbatim; PLACEHOLDER marks a string the spec did not supply. */
export const RETURN_COPY = {
  bannerText: 'Keep your account: save your login so you can play from other devices.',
  bannerSave: 'Save my login',
  bannerLater: 'Later',
  claimTitle: 'Your DreamWeave login',
  claimText: 'This browser logged you in automatically. Save these details in a password manager or a file so you keep your account if this browser\'s data is cleared.',
  accountLabel: 'Account name',
  passwordLabel: 'Password',
  saveInManager: 'Save in password manager',
  download: 'Download as a text file',
  copy: 'Copy',
  saved: 'I\'ve saved it',
  close: 'Close',
  passwdNote: 'You can change your password in game with /passwd.',
  autoLoginFailed: 'Your saved login didn\'t work. It may have been changed. Log in with your account name and password.',
  saveFailed: 'Could not save that. Try again.', // orchestrator copy (review round 1)
  // PLACEHOLDERS (not in the spec):
  show: 'Show password',
  hide: 'Hide password',
  copyAccountAria: 'Copy account name',
  copyPasswordAria: 'Copy password',
  copied: 'Copied.',
  copyFailed: 'Could not copy. Select the text and copy it by hand.',
  managerSent: 'Your browser may now offer to save this login.',
  bannerAria: 'Account reminder',
} as const;

export const LOGIN_FILE_NAME = 'dreamweave-login.txt';
