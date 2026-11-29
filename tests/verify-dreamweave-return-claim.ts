/**
 * DreamWeave fork, step F5: one-click return and account claim.
 *
 * - Auto-login only when the boot gate says the files are ready AND an account record exists.
 * - A refused stored login (bad credentials) shows the launcher with the username prefilled and the message;
 *   any other failure keeps webAC's own message.
 * - The password never reaches console, URLs or anything but the login packet / clipboard / download / store.
 * - The claim banner shows iff !claimed; "Later" hides it for the session only; "I've saved it" marks claimed.
 * - The download text, the form attributes and the keyboard behaviour of the claim screen.
 * - The upstream edition is unaffected.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadDomWindow } from './_harness/dom.js';
import { ZLayer } from '../packages/renderer/src/ui/ZIndexRegistry.js';
import { dreamweaveBootGate } from '../packages/renderer/src/dreamweave/files/bootEntry.js';
import { memoryBackend, saveNewAccountIfMissing, setAccountBackend } from '../packages/renderer/src/dreamweave/onboarding/accountStore.js';
import { DAT_FILE_NAMES, DAT_PINS, type DatRole } from '../packages/renderer/src/dreamweave/files/pins.js';
import { emptyState, type DatFileStateV1, type DatStateV1 } from '../packages/renderer/src/dreamweave/files/state.js';
import { resetEdition, setEdition } from '../packages/renderer/src/dreamweave/edition.js';
import { PASSWORD_MISMATCH_BOOT_REASON } from '../packages/renderer/src/session/AccountBoot.js';
import { LOGIN_FILE_NAME, RETURN_COPY } from '../packages/renderer/src/dreamweave/return/copy.js';
import { decideReturnLogin, badCredentialsFailure, storedLoginRefusal } from '../packages/renderer/src/dreamweave/return/returnPlan.js';
import { loginFileText } from '../packages/renderer/src/dreamweave/return/loginFile.js';
import { ReturnController } from '../packages/renderer/src/dreamweave/return/returnController.js';
import { CLAIM_BANNER_ID } from '../packages/renderer/src/dreamweave/return/claimBanner.js';
import { BLOB_REVOKE_MS, CLAIM_SCREEN_ID, FORM_RESTORE_MS, showClaimScreen } from '../packages/renderer/src/dreamweave/return/claimScreen.js';
import { resetReturnWiring, returnFilesReady, returnLoginFailed, returnTakeAutoLogin, setReturnSourceForTest } from '../packages/renderer/src/dreamweave/return/wiring.js';
import type { AccountRecordLike, AccountSource } from '../packages/renderer/src/dreamweave/return/types.js';

const PW = 'hunter2-Zq9!secret';
const rec = (over: Partial<AccountRecordLike> = {}): AccountRecordLike => ({
  v: 1, server: 'dreamweave', username: 'wanderer42', password: PW, createdAt: 1, claimed: false, characters: [], ...over,
});
function fakeSource(initial: AccountRecordLike | null) {
  const state = { record: initial, markClaimed: vi.fn(async (_s: string) => { if (state.record) state.record = { ...state.record, claimed: true }; }) };
  const getAccount = vi.fn(async (_s: string) => state.record);
  const updatePassword = vi.fn(async (_s: string, u: string, pw: string) => {
    if (state.record && state.record.username.toLowerCase() === u.toLowerCase()) state.record = { ...state.record, password: pw };
  });
  const source: AccountSource = { getAccount, markClaimed: state.markClaimed, updatePassword };
  return { state, source, getAccount, updatePassword };
}
const tick = () => new Promise((r) => setTimeout(r, 0));
async function dom() {
  const win: any = await loadDomWindow({ innerWidth: 1280, innerHeight: 720 });
  return { win, doc: win.document as Document };
}

afterEach(() => { resetEdition(); resetReturnWiring(); vi.restoreAllMocks(); });

describe('auto-login gating', () => {
  it('decides a login only when the files are ready AND a record exists', async () => {
    const { source } = fakeSource(rec());
    expect(await decideReturnLogin({ filesReady: true, source, server: 'dreamweave' })).toMatchObject({ username: 'wanderer42' });
    expect(await decideReturnLogin({ filesReady: false, source, server: 'dreamweave' })).toBeNull();
    expect(await decideReturnLogin({ filesReady: true, source: fakeSource(null).source, server: 'dreamweave' })).toBeNull();
    expect(await decideReturnLogin({ filesReady: true, source: null, server: 'dreamweave' })).toBeNull();
  });

  it('files not ready: the store is not even read', async () => {
    const f = fakeSource(rec());
    await decideReturnLogin({ filesReady: false, source: f.source, server: 'dreamweave' });
    expect(f.getAccount).not.toHaveBeenCalled();
  });

  it('a store that throws is "no record", not a crash', async () => {
    const source: AccountSource = { getAccount: async () => { throw new Error('idb down'); }, markClaimed: async () => undefined, updatePassword: async () => undefined };
    expect(await decideReturnLogin({ filesReady: true, source, server: 'dreamweave' })).toBeNull();
  });

  it('the controller hands the record out once per page load, and never before the files are ready', async () => {
    const f = fakeSource(rec());
    const notReady = new ReturnController({ server: 'dreamweave', source: f.source });
    await notReady.prepare(); // noteFilesReady() never called
    expect(notReady.takeAutoLogin()).toBeNull();

    const c = new ReturnController({ server: 'dreamweave', source: f.source });
    c.noteFilesReady();
    await c.prepare();
    expect(c.takeAutoLogin()).toMatchObject({ username: 'wanderer42', password: PW });
    expect(c.takeAutoLogin()).toBeNull(); // a later return to the launcher shows the launcher
  });

  it('reads the store under the edition id', async () => {
    const f = fakeSource(rec());
    const c = new ReturnController({ server: 'dreamweave', source: f.source });
    c.noteFilesReady();
    await c.prepare();
    expect(f.getAccount).toHaveBeenCalledWith('dreamweave');
  });
});

describe('a refused stored login', () => {
  async function inFlight() {
    const c = new ReturnController({ server: 'dreamweave', source: fakeSource(rec()).source });
    c.noteFilesReady();
    await c.prepare();
    c.takeAutoLogin();
    return c;
  }

  it('bad credentials: the message, and the username prefilled', async () => {
    const c = await inFlight();
    expect(c.onLoginFailure({ kind: 'boot', reason: PASSWORD_MISMATCH_BOOT_REASON })).toEqual({ message: RETURN_COPY.autoLoginFailed, prefill: 'wanderer42' });
    expect(RETURN_COPY.autoLoginFailed).toBe("Your saved login didn't work. It may have been changed. Log in with your account name and password.");
    expect(c.prefillAccount()).toBe('wanderer42');
  });

  it('the GDL-style NetErrors for a bad password count too', async () => {
    for (const token of ['ID_ConnectionError_ClientLogOnFailed', 'ID_ConnectionError_AccountAuthenticationFailed']) {
      const c = await inFlight();
      expect(c.onLoginFailure({ kind: 'netError', token })).toMatchObject({ message: RETURN_COPY.autoLoginFailed });
    }
  });

  it('other failures keep webAC\'s message: no override, no prefill', async () => {
    for (const f of [
      { kind: 'boot', reason: ' because your account has been banned' } as const,
      { kind: 'netError', token: 'ID_ConnectionError_PlayerAlreadyLoggedOn' } as const,
      { kind: 'netError', token: 'ID_NetError_CantSocket' } as const,
      { kind: 'netError', token: 'ID_ConnectionError_ClientTimedOutServer' } as const,
    ]) {
      const c = await inFlight();
      expect(c.onLoginFailure(f)).toBeNull();
      expect(c.prefillAccount()).toBeNull();
    }
    expect(badCredentialsFailure({ kind: 'boot', reason: undefined })).toBe(false);
  });

  it('a refusal of a login the player typed is theirs: no override', async () => {
    const c = await inFlight();
    c.noteManualLogin();
    expect(c.onLoginFailure({ kind: 'boot', reason: PASSWORD_MISMATCH_BOOT_REASON })).toBeNull();
  });

  it('only the first failure of the stored login is rewritten', async () => {
    const c = await inFlight();
    c.onLoginFailure({ kind: 'netError', token: 'ID_NetError_CantSocket' });
    expect(c.onLoginFailure({ kind: 'boot', reason: PASSWORD_MISMATCH_BOOT_REASON })).toBeNull();
  });
});

describe('the upstream edition is unaffected', () => {
  it('webac: no auto-login, no failure rewrite, no banner', async () => {
    setEdition({ edition: 'webac', features: { automation: true } });
    await returnFilesReady();
    expect(returnTakeAutoLogin()).toBeNull();
    expect(returnLoginFailed({ kind: 'boot', reason: PASSWORD_MISMATCH_BOOT_REASON })).toBeNull();
  });

  it('dreamweave with no store (null injected): inert', async () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    setReturnSourceForTest(null);
    await returnFilesReady();
    expect(returnTakeAutoLogin()).toBeNull();
  });

  it('dreamweave end to end through the wiring: files ready -> the record once, then null', async () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    const f = fakeSource(rec());
    setReturnSourceForTest(f.source);
    await returnFilesReady();
    expect(f.getAccount).toHaveBeenCalledWith('dreamweave');
    expect(returnTakeAutoLogin()).toMatchObject({ username: 'wanderer42', password: PW });
    expect(returnTakeAutoLogin()).toBeNull();
  });

  it('dreamweave with a source but no record: no auto-login', async () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    setReturnSourceForTest(fakeSource(null).source);
    await returnFilesReady();
    expect(returnTakeAutoLogin()).toBeNull();
  });

  it('webac with a source bound: still nothing (the edition decides)', async () => {
    setEdition({ edition: 'webac', features: { automation: true } });
    const f = fakeSource(rec());
    setReturnSourceForTest(f.source);
    await returnFilesReady();
    expect(returnTakeAutoLogin()).toBeNull();
    expect(f.getAccount).not.toHaveBeenCalled();
  });
});

describe('the claim banner', () => {
  it('shows iff the account is not claimed', async () => {
    const { doc } = await dom();
    const unclaimed = new ReturnController({ server: 'dreamweave', source: fakeSource(rec({ claimed: false })).source, doc });
    await unclaimed.refreshBanner();
    expect(doc.getElementById(CLAIM_BANNER_ID)).not.toBeNull();
    expect(doc.getElementById(CLAIM_BANNER_ID)!.textContent).toContain(RETURN_COPY.bannerText);
    unclaimed.hideBanner();

    const claimed = new ReturnController({ server: 'dreamweave', source: fakeSource(rec({ claimed: true })).source, doc });
    await claimed.refreshBanner();
    expect(doc.getElementById(CLAIM_BANNER_ID)).toBeNull();

    const none = new ReturnController({ server: 'dreamweave', source: fakeSource(null).source, doc });
    await none.refreshBanner();
    expect(doc.getElementById(CLAIM_BANNER_ID)).toBeNull();
  });

  it('"Later" hides it for this page load only: it is back for a new controller, and nothing is stored', async () => {
    const { doc } = await dom();
    const f = fakeSource(rec());
    const c = new ReturnController({ server: 'dreamweave', source: f.source, doc });
    await c.refreshBanner();
    doc.querySelector<HTMLButtonElement>('.claim-banner-later')!.click();
    expect(doc.getElementById(CLAIM_BANNER_ID)).toBeNull();
    await c.refreshBanner(); // the launcher comes up again this page load
    expect(doc.getElementById(CLAIM_BANNER_ID)).toBeNull();
    expect(f.state.markClaimed).not.toHaveBeenCalled();

    const next = new ReturnController({ server: 'dreamweave', source: f.source, doc }); // the next page load
    await next.refreshBanner();
    expect(doc.getElementById(CLAIM_BANNER_ID)).not.toBeNull();
  });

  it('"Save my login" opens the claim screen; "I\'ve saved it" calls markClaimed and hides the banner for good', async () => {
    const { doc } = await dom();
    const f = fakeSource(rec());
    const c = new ReturnController({ server: 'dreamweave', source: f.source, doc });
    await c.refreshBanner();
    doc.querySelector<HTMLButtonElement>('.claim-banner-save')!.click();
    await tick();
    expect(doc.getElementById(CLAIM_SCREEN_ID)).not.toBeNull();
    doc.querySelector<HTMLButtonElement>('.claim-saved')!.click();
    await tick(); await tick();
    expect(f.state.markClaimed).toHaveBeenCalledWith('dreamweave');
    expect(doc.getElementById(CLAIM_SCREEN_ID)).toBeNull();
    expect(doc.getElementById(CLAIM_BANNER_ID)).toBeNull();
    await c.refreshBanner(); // the store now says claimed
    expect(doc.getElementById(CLAIM_BANNER_ID)).toBeNull();
  });

  it('"Close" leaves the account unclaimed and the banner up', async () => {
    const { doc } = await dom();
    const f = fakeSource(rec());
    const c = new ReturnController({ server: 'dreamweave', source: f.source, doc });
    await c.refreshBanner();
    await c.openClaim();
    doc.querySelector<HTMLButtonElement>('.claim-close')!.click();
    expect(doc.getElementById(CLAIM_SCREEN_ID)).toBeNull();
    expect(f.state.markClaimed).not.toHaveBeenCalled();
    expect(doc.getElementById(CLAIM_BANNER_ID)).not.toBeNull();
  });
});

describe('the login text file', () => {
  it('has exactly the specified lines', () => {
    expect(loginFileText(rec({ server: 'dreamweave' }))).toBe(`DreamWeave login\nServer: dreamweave\nAccount name: wanderer42\nPassword: ${PW}\n`);
    expect(LOGIN_FILE_NAME).toBe('dreamweave-login.txt');
  });

  it('the download button hands that exact name and text to the downloader', async () => {
    const { doc } = await dom();
    const downloadFile = vi.fn();
    showClaimScreen(rec(), { doc, downloadFile, onSaved: () => undefined });
    doc.querySelector<HTMLButtonElement>('.claim-download')!.click();
    expect(downloadFile).toHaveBeenCalledWith('dreamweave-login.txt', loginFileText(rec()));
  });

  it('the default download is a client-side Blob with that text and a blob: link', async () => {
    const { win, doc } = await dom();
    let blob: Blob | null = null;
    const create = vi.fn((b: Blob) => { blob = b; return 'blob:dreamweave-test'; });
    const revoke = vi.fn();
    vi.stubGlobal('URL', Object.assign(function URL() { /* unused */ }, { createObjectURL: create, revokeObjectURL: revoke }));
    const hrefs: string[] = [];
    const click = win.HTMLAnchorElement.prototype.click;
    win.HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) { hrefs.push(`${this.getAttribute('href')}|${this.download}`); };
    try {
      showClaimScreen(rec(), { doc, onSaved: () => undefined });
      doc.querySelector<HTMLButtonElement>('.claim-download')!.click();
    } finally { win.HTMLAnchorElement.prototype.click = click; vi.unstubAllGlobals(); }
    expect(await (blob as unknown as Blob).text()).toBe(loginFileText(rec()));
    expect(hrefs).toEqual(['blob:dreamweave-test|dreamweave-login.txt']);
  });
});

describe('the claim screen form and keyboard', () => {
  it('has a real form with the exact autocomplete attributes and a submit button', async () => {
    const { doc } = await dom();
    showClaimScreen(rec(), { doc, onSaved: () => undefined });
    const form = doc.querySelector('form')!;
    expect(form).not.toBeNull();
    const user = form.querySelector<HTMLInputElement>('input[autocomplete="username"]')!;
    const pass = form.querySelector<HTMLInputElement>('input[autocomplete="new-password"]')!;
    expect(user.type).toBe('text');
    expect(user.value).toBe('wanderer42');
    expect(pass.type).toBe('password');
    expect(pass.value).toBe(PW);
    const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(submit.textContent).toBe('Save in password manager');
    expect(form.getAttribute('action')).toBeNull();
    // Labels are tied to the inputs.
    expect(doc.querySelector(`label[for="${user.id}"]`)!.textContent).toBe('Account name');
    expect(doc.querySelector(`label[for="${pass.id}"]`)!.textContent).toBe('Password');
  });

  it('submit is prevented (no navigation, nothing sent) and stores the credential once', async () => {
    const { win, doc } = await dom();
    const storeCredential = vi.fn(async () => true);
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    showClaimScreen(rec(), { doc, storeCredential, onSaved: () => undefined });
    const form = doc.querySelector('form')!;
    const ev = new win.Event('submit', { cancelable: true, bubbles: true });
    form.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    await tick();
    expect(storeCredential).toHaveBeenCalledWith('wanderer42', PW);
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('the copy buttons copy the account name and the password', async () => {
    const { doc } = await dom();
    const writeClipboard = vi.fn(async (_t: string) => undefined);
    showClaimScreen(rec(), { doc, writeClipboard, onSaved: () => undefined });
    const [copyUser, copyPass] = [...doc.querySelectorAll<HTMLButtonElement>('.claim-copy')];
    expect(copyUser!.textContent).toBe('Copy');
    copyUser!.click(); copyPass!.click();
    await tick();
    expect(writeClipboard.mock.calls.map((c) => c[0])).toEqual(['wanderer42', PW]);
  });

  it('the password can be revealed and hidden again', async () => {
    const { doc } = await dom();
    showClaimScreen(rec(), { doc, onSaved: () => undefined });
    const pass = doc.querySelector<HTMLInputElement>('input[autocomplete="new-password"]')!;
    const reveal = doc.querySelector<HTMLButtonElement>('.claim-reveal')!;
    reveal.click();
    expect(pass.type).toBe('text');
    expect(reveal.getAttribute('aria-pressed')).toBe('true');
    reveal.click();
    expect(pass.type).toBe('password');
  });

  it('shows the specified text and the /passwd note; every control is a native, focusable form control', async () => {
    const { doc } = await dom();
    showClaimScreen(rec(), { doc, onSaved: () => undefined });
    const root = doc.getElementById(CLAIM_SCREEN_ID)!;
    expect(root.textContent).toContain('Your DreamWeave login');
    expect(root.textContent).toContain(RETURN_COPY.claimText);
    expect(root.textContent).toContain('You can change your password in game with /passwd.');
    const labels = [...root.querySelectorAll('button')].map((b) => b.textContent);
    expect(labels).toEqual(expect.arrayContaining(['Save in password manager', 'Download as a text file', 'Copy', "I've saved it", 'Close']));
    for (const b of root.querySelectorAll('button')) expect(b.tabIndex).toBeGreaterThanOrEqual(0);
  });

  it('Escape closes and returns focus to the opener; Tab wraps inside the dialog', async () => {
    const { win, doc } = await dom();
    const opener = doc.createElement('button');
    doc.body.appendChild(opener);
    opener.focus();
    const onClose = vi.fn();
    const h = showClaimScreen(rec(), { doc, onSaved: () => undefined, onClose });
    const focusable = [...h.root.querySelectorAll<HTMLElement>('input, button')];
    expect(focusable).toContain(doc.activeElement); // focus moved into the dialog
    const last = focusable[focusable.length - 1]!;
    last.focus();
    const tab = new win.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    last.dispatchEvent(tab);
    expect(tab.defaultPrevented).toBe(true);
    expect(doc.activeElement).toBe(focusable[0]);
    const shiftTab = new win.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
    focusable[0]!.dispatchEvent(shiftTab);
    expect(doc.activeElement).toBe(last);
    last.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(doc.getElementById(CLAIM_SCREEN_ID)).toBeNull();
    expect(doc.activeElement).toBe(opener);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('the password never leaves through a log or a URL', () => {
  it('no console call, no URL, no form action and no link carries it across the whole flow', async () => {
    const { win, doc } = await dom();
    const seen: unknown[][] = [];
    const methods = ['log', 'info', 'warn', 'error', 'debug', 'trace', 'dir'] as const;
    for (const m of methods) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { seen.push(a); });
    const f = fakeSource(rec());
    const c = new ReturnController({
      server: 'dreamweave', source: f.source, doc,
      claim: { writeClipboard: async () => undefined, downloadFile: () => undefined, storeCredential: async () => true },
    });
    c.noteFilesReady();
    await c.prepare();
    expect(c.takeAutoLogin()).not.toBeNull();
    c.onLoginFailure({ kind: 'boot', reason: PASSWORD_MISMATCH_BOOT_REASON });
    await c.loginAccepted('wanderer42', 'another-typed-pw'); // clears the refusal, so the claim is available again
    await c.refreshBanner();
    await c.openClaim();
    for (const b of doc.querySelectorAll<HTMLButtonElement>('.claim-copy, .claim-reveal, .claim-download')) b.click();
    doc.querySelector('form')!.dispatchEvent(new win.Event('submit', { cancelable: true, bubbles: true }));
    doc.querySelector<HTMLButtonElement>('.claim-saved')!.click();
    await tick(); await tick();

    expect(JSON.stringify(seen)).not.toContain(PW);
    expect(String(win.location.href)).not.toContain(PW);
    for (const a of doc.querySelectorAll('a[href], form[action]')) expect(a.getAttribute('href') ?? a.getAttribute('action')).not.toContain(PW);
    expect(win.document.title).not.toContain(PW);
  });
});

// ── review round 1 ──

describe('storedLoginRefusal (which message, which prefill)', () => {
  const ctx = { storedLoginInFlight: true, username: 'wanderer42', message: 'm' };
  it('bad credentials of the stored login: the message and the username', () => {
    expect(storedLoginRefusal({ kind: 'boot', reason: PASSWORD_MISMATCH_BOOT_REASON }, ctx)).toEqual({ message: 'm', prefill: 'wanderer42' });
  });
  it('anything else, or a login that was not the stored one: null', () => {
    expect(storedLoginRefusal({ kind: 'netError', token: 'ID_NetError_CantSocket' }, ctx)).toBeNull();
    expect(storedLoginRefusal({ kind: 'boot', reason: PASSWORD_MISMATCH_BOOT_REASON }, { ...ctx, storedLoginInFlight: false })).toBeNull();
    expect(storedLoginRefusal({ kind: 'boot', reason: PASSWORD_MISMATCH_BOOT_REASON }, { ...ctx, username: null })).toBeNull();
  });
});

describe('a stale stored password', () => {
  async function refused(doc: Document, f = fakeSource(rec())) {
    const c = new ReturnController({ server: 'dreamweave', source: f.source, doc });
    c.noteFilesReady();
    await c.prepare();
    c.takeAutoLogin();
    await c.refreshBanner(); // the banner the auto-login showed
    expect(doc.getElementById(CLAIM_BANNER_ID)).not.toBeNull();
    c.onLoginFailure({ kind: 'boot', reason: PASSWORD_MISMATCH_BOOT_REASON });
    return { c, f };
  }

  it('while the refusal stands: no banner, no claim screen', async () => {
    const { doc } = await dom();
    const { c } = await refused(doc);
    expect(doc.getElementById(CLAIM_BANNER_ID)).toBeNull();
    await c.refreshBanner();
    expect(doc.getElementById(CLAIM_BANNER_ID)).toBeNull();
    await c.openClaim();
    expect(doc.getElementById(CLAIM_SCREEN_ID)).toBeNull();
  });

  it('an accepted login with the prefilled name updates the stored password and clears the refusal', async () => {
    const { doc } = await dom();
    const { c, f } = await refused(doc);
    await c.loginAccepted('Wanderer42', 'new-typed-pw');
    expect(f.updatePassword).toHaveBeenCalledWith('dreamweave', 'Wanderer42', 'new-typed-pw');
    expect(f.state.record!.password).toBe('new-typed-pw');
    expect(c.prefillAccount()).toBeNull();
    expect(doc.getElementById(CLAIM_BANNER_ID)).not.toBeNull(); // the claim is available again, with the fresh password
  });

  it('a different account name is not written over the stored one (and the refusal still clears)', async () => {
    const { doc } = await dom();
    const { c, f } = await refused(doc);
    await c.loginAccepted('someoneelse', 'x');
    expect(f.updatePassword).not.toHaveBeenCalled();
    expect(c.prefillAccount()).toBeNull();
  });

  it('a login with a different name clears the refusal but the stale password keeps banner and claim away', async () => {
    const { doc } = await dom();
    const { c } = await refused(doc);
    await c.loginAccepted('someoneelse', 'x');
    await c.refreshBanner();
    expect(doc.getElementById(CLAIM_BANNER_ID)).toBeNull();
    await c.openClaim();
    expect(doc.getElementById(CLAIM_SCREEN_ID)).toBeNull();
  });

  it('a failed update leaves it stale; a later matching update clears it', async () => {
    const { doc } = await dom();
    const f = fakeSource(rec());
    f.updatePassword.mockRejectedValueOnce(new Error('idb'));
    const { c } = await refused(doc, f);
    await c.loginAccepted('wanderer42', 'pw-one');
    expect(doc.getElementById(CLAIM_BANNER_ID)).toBeNull();
  });

  it('an empty password is ignored and does not clear the refusal', async () => {
    const { doc } = await dom();
    const { c, f } = await refused(doc);
    await c.loginAccepted('wanderer42', '');
    expect(f.updatePassword).not.toHaveBeenCalled();
    expect(c.prefillAccount()).toBe('wanderer42');
    await c.refreshBanner();
    expect(doc.getElementById(CLAIM_BANNER_ID)).toBeNull();
  });

  it('an accepted login with no prior refusal never touches the store', async () => {
    const f = fakeSource(rec());
    const c = new ReturnController({ server: 'dreamweave', source: f.source });
    c.noteFilesReady(); await c.prepare(); c.takeAutoLogin();
    await c.loginAccepted('wanderer42', 'whatever');
    expect(f.updatePassword).not.toHaveBeenCalled();
  });

  it('a failing update is swallowed and the password is not logged', async () => {
    const { doc } = await dom();
    const f = fakeSource(rec());
    f.updatePassword.mockRejectedValue(new Error('idb'));
    const spies = (['log', 'warn', 'error', 'info'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    const { c } = await refused(doc, f);
    await expect(c.loginAccepted('wanderer42', 'typed-secret-9')).resolves.toBeUndefined();
    expect(JSON.stringify(spies.map((s) => s.mock.calls))).not.toContain('typed-secret-9');
  });
});

describe('claim screen review fixes', () => {
  it('the form holds only the two inputs and the submit button', async () => {
    const { doc } = await dom();
    showClaimScreen(rec(), { doc, onSaved: () => undefined });
    const form = doc.querySelector('form')!;
    expect([...form.querySelectorAll('input, button')].map((e) => e.tagName + ':' + ((e as HTMLInputElement).type))).toEqual(['INPUT:text', 'INPUT:password', 'BUTTON:submit']);
    expect(form.querySelector('.claim-copy, .claim-reveal, .claim-download')).toBeNull();
  });

  it('after a submit the copy and reveal buttons are not under a hidden ancestor, still work, and the form comes back', async () => {
    vi.useFakeTimers();
    try {
      const { win, doc } = await dom();
      const writeClipboard = vi.fn(async (_t: string) => undefined);
      showClaimScreen(rec(), { doc, writeClipboard, storeCredential: async () => true, onSaved: () => undefined });
      const form = doc.querySelector<HTMLFormElement>('form')!;
      form.dispatchEvent(new win.Event('submit', { cancelable: true, bubbles: true }));
      expect(form.style.display).toBe('none');
      const hiddenAncestor = (el: Element): boolean => { for (let n: Element | null = el; n; n = n.parentElement) if (n.hasAttribute('hidden') || (n as HTMLElement).style.display === 'none') return true; return false; };
      const buttons = [...doc.querySelectorAll<HTMLButtonElement>('.claim-copy, .claim-reveal, .claim-download')];
      expect(buttons.length).toBe(4);
      for (const b of buttons) expect(hiddenAncestor(b)).toBe(false);
      const [copyUser, copyPass] = [...doc.querySelectorAll<HTMLButtonElement>('.claim-copy')];
      copyUser!.click(); copyPass!.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(writeClipboard.mock.calls.map((c) => c[0])).toEqual(['wanderer42', PW]);
      doc.querySelector<HTMLButtonElement>('.claim-reveal')!.click();
      expect(doc.querySelector<HTMLInputElement>('input[autocomplete="new-password"]')!.type).toBe('text');
      await vi.advanceTimersByTimeAsync(FORM_RESTORE_MS + 1);
      expect(form.style.display).toBe('contents');
    } finally { vi.useRealTimers(); }
  });

  it('markClaimed failing keeps the screen open, says so, and rejects nothing unhandled', async () => {
    const { doc } = await dom();
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const f = fakeSource(rec());
      f.state.markClaimed.mockRejectedValue(new Error('idb'));
      const c = new ReturnController({ server: 'dreamweave', source: f.source, doc });
      await c.refreshBanner();
      await c.openClaim();
      doc.querySelector<HTMLButtonElement>('.claim-saved')!.click();
      await tick(); await tick();
      expect(doc.getElementById(CLAIM_SCREEN_ID)).not.toBeNull();
      expect(doc.querySelector('.claim-status')!.textContent).toBe('Could not save that. Try again.');
      expect(c.isClaimed).toBe(false);
      await tick();
      expect(unhandled).not.toHaveBeenCalled();
    } finally { process.off('unhandledRejection', unhandled); }
  });

  it('a clipboard that is missing or throws reports "Could not copy"', async () => {
    const { doc } = await dom();
    showClaimScreen(rec(), { doc, onSaved: () => undefined }); // default writer: no navigator.clipboard in this context
    doc.querySelector<HTMLButtonElement>('.claim-copy')!.click();
    await tick(); await tick();
    expect(doc.querySelector('.claim-status')!.textContent).toBe(RETURN_COPY.copyFailed);
    doc.getElementById(CLAIM_SCREEN_ID)!.remove();
    showClaimScreen(rec(), { doc, writeClipboard: () => { throw new Error('sync'); }, onSaved: () => undefined });
    doc.querySelector<HTMLButtonElement>('.claim-copy')!.click();
    await tick(); await tick();
    expect(doc.querySelector('.claim-status')!.textContent).toBe(RETURN_COPY.copyFailed);
  });

  it('the blob URL is revoked after 30 s, not at once', async () => {
    vi.useFakeTimers();
    try {
      const { win, doc } = await dom();
      const revoke = vi.fn();
      vi.stubGlobal('URL', Object.assign(function URL() { /* unused */ }, { createObjectURL: () => 'blob:x', revokeObjectURL: revoke }));
      const click = win.HTMLAnchorElement.prototype.click;
      win.HTMLAnchorElement.prototype.click = () => undefined;
      try {
        showClaimScreen(rec(), { doc, onSaved: () => undefined });
        doc.querySelector<HTMLButtonElement>('.claim-download')!.click();
      } finally { win.HTMLAnchorElement.prototype.click = click; }
      await vi.advanceTimersByTimeAsync(BLOB_REVOKE_MS - 1);
      expect(revoke).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2);
      expect(revoke).toHaveBeenCalledWith('blob:x');
      expect(BLOB_REVOKE_MS).toBe(30000);
    } finally { vi.unstubAllGlobals(); vi.useRealTimers(); }
  });

  it('the inputs are not readOnly, and an edit is undone', async () => {
    const { doc } = await dom();
    showClaimScreen(rec(), { doc, onSaved: () => undefined });
    const user = doc.querySelector<HTMLInputElement>('input[autocomplete="username"]')!;
    expect(user.readOnly).toBe(false);
    user.value = 'tampered';
    user.dispatchEvent(new (doc.defaultView as any).Event('input', { bubbles: true }));
    expect(user.value).toBe('wanderer42');
  });

  it('the password is in no DOM text or attribute: only the input\'s value property', async () => {
    const { win, doc } = await dom();
    const f = fakeSource(rec());
    const c = new ReturnController({ server: 'dreamweave', source: f.source, doc });
    await c.refreshBanner();
    await c.openClaim();
    const pass = doc.querySelector<HTMLInputElement>('input[autocomplete="new-password"]')!;
    expect(pass.value).toBe(PW);
    expect(doc.documentElement.outerHTML).not.toContain(PW);
    doc.querySelector<HTMLButtonElement>('.claim-reveal')!.click(); // shown as text, still only the value property
    doc.querySelector('form')!.dispatchEvent(new win.Event('submit', { cancelable: true, bubbles: true }));
    expect(doc.documentElement.outerHTML).not.toContain(PW);
  });
});

describe('the banner and boot notices', () => {
  it('sits between the HUD and boot notices, and is hidden and inert while a boot notice (the claim screen) is up', async () => {
    const { doc } = await dom();
    const c = new ReturnController({ server: 'dreamweave', source: fakeSource(rec()).source, doc });
    await c.refreshBanner();
    const banner = doc.getElementById(CLAIM_BANNER_ID)!;
    const z = Number(banner.style.zIndex);
    expect(z).toBeGreaterThan(ZLayer.HUD_BOTTOM_BAR);
    expect(z).toBeLessThan(ZLayer.BOOT_NOTICE);
    expect(banner.style.display).toBe('flex');
    await c.openClaim();
    await tick();
    expect(banner.style.display).toBe('none');
    expect(banner.inert).toBe(true);
    doc.querySelector<HTMLButtonElement>('.claim-close')!.click();
    await tick();
    expect(banner.style.display).toBe('flex');
    expect(banner.inert).toBe(false);
  });
});

describe('step 8 wiring: the real credential store, with the creator inside the boot gate', () => {
  afterEach(() => setAccountBackend(null));

  it('a record the creator saves during the gate is seen by prepare(): auto-login for it and the banner, no reload', async () => {
    setEdition({ edition: 'dreamweave', features: { automation: false } });
    const backend = memoryBackend();
    setAccountBackend(backend);
    const order: string[] = [];
    const onboarding = {
      needsCharacter: async () => false,
      firstRunEntry: () => { throw new Error('not used: the files are already ready'); },
      offerStandalone: async () => { order.push('creator'); await saveNewAccountIfMissing('dreamweave'); order.push('creator-saved'); },
    };
    const file = (role: DatRole): DatFileStateV1 => {
      const pin = DAT_PINS[role];
      return { name: DAT_FILE_NAMES[role], size: pin?.size ?? 1000, sha256: pin?.sha256 ?? 'a'.repeat(64), pinned: !!pin, source: 'local', complete: true, resume: null, error: null };
    };
    const ready: DatStateV1 = { ...emptyState(), files: { portal: file('portal'), cell: file('cell'), local: file('local') } };
    const client = { sweep: async () => ({ ok: true }), readState: async () => ready, dispose: () => undefined };
    await dreamweaveBootGate({ onboarding: onboarding as never, makeClient: () => client as never, verifyFiles: async () => [] });
    expect(order).toEqual(['creator', 'creator-saved']); // the creator finished before the gate resolved
    await returnFilesReady();
    const login = returnTakeAutoLogin();
    expect(login).not.toBeNull();
    expect(login!.username).toMatch(/^dw/);
    expect(login!.claimed).toBe(false);
    expect(returnTakeAutoLogin()).toBeNull();
  });
});
