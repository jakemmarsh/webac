/**
 * DreamWeave F5 (plan r2 step 9): the claim screen. Shows the account name and password and offers four ways
 * to keep them: a real password-manager form, a text-file download, copy buttons, and "I've saved it".
 * Play is never blocked: it is a closable overlay, nothing waits on it.
 *
 * Password-manager save (the pattern, plan: say which): a real <form> with a username input
 * (autocomplete="username") and a password input (autocomplete="new-password"), a submit button, and on
 * submit event.preventDefault() (nothing navigates and nothing is sent) after which, where the browser has
 * the PasswordCredential API (Chromium: Chrome, Edge), navigator.credentials.store() is called with the same
 * pair, which prompts the save directly. Firefox and Safari have no PasswordCredential; there the visible
 * form plus the submit event is what their save heuristic watches, and the form (only the two inputs and the submit button) is hidden right after the
 * submit for a second (a form that disappears after a submit is the signal single-page apps rely on). [rec: browser
 * behaviour is from recall, not run here; the stage live check confirms it.]
 *
 * The password is only ever written to its input's value, the clipboard, the downloaded Blob and the
 * credential store. It is never logged, put in a URL or sent anywhere.
 */
import { BOOT_NOTICE_BUTTON_LABEL_ARGB, BOOT_NOTICE_FONT_STACK, BOOT_NOTICE_GEOMETRY, buttonFace, showBootNotice } from '../../boot/BootNotice.js';
import { cssFromArgb } from '../../ui/DatTextStyle.js';
import { LOGIN_FILE_NAME, RETURN_COPY } from './copy.js';
import { loginFileText } from './loginFile.js';
import type { AccountRecordLike } from './types.js';

export interface ClaimScreenDeps {
  doc?: Document;
  /** Defaults to navigator.clipboard.writeText. */
  writeClipboard?: (text: string) => Promise<void>;
  /** Defaults to a Blob + object URL + <a download> click. */
  downloadFile?: (name: string, text: string) => void;
  /** Defaults to navigator.credentials.store(new PasswordCredential(...)) where PasswordCredential exists; resolves false when unavailable. */
  storeCredential?: (id: string, password: string) => Promise<boolean>;
  /** "I've saved it": the caller marks the account claimed. */
  onSaved: () => void | Promise<void>;
  /** Close (or Escape, or after saved). */
  onClose?: () => void;
}

export interface ClaimScreenHandle { root: HTMLElement; close(): void }

export const CLAIM_SCREEN_ID = 'dreamweave-claim';
/** How long the form stays out of the DOM flow after a submit before it is restored. */
export const FORM_RESTORE_MS = 1000;
/** The blob URL of a downloaded login file is revoked this long after the click. */
export const BLOB_REVOKE_MS = 30000;

async function defaultStoreCredential(id: string, password: string): Promise<boolean> {
  const w = globalThis as unknown as { PasswordCredential?: new (d: { id: string; password: string; name?: string }) => unknown };
  const creds = (globalThis as { navigator?: { credentials?: { store?: (c: unknown) => Promise<unknown> } } }).navigator?.credentials;
  if (!w.PasswordCredential || !creds?.store) return false;
  await creds.store(new w.PasswordCredential({ id, password, name: id }));
  return true;
}

/** navigator.clipboard is absent outside a secure context: that rejects here, and the screen says "Could not copy". */
async function defaultWriteClipboard(text: string): Promise<void> {
  const clip = (globalThis as { navigator?: { clipboard?: { writeText?: (t: string) => Promise<void> } } }).navigator?.clipboard;
  if (!clip?.writeText) throw new Error('clipboard unavailable');
  await clip.writeText(text);
}

function defaultDownload(doc: Document, name: string, text: string): void {
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = doc.createElement('a');
  a.href = url;
  a.download = name;
  a.style.display = 'none';
  doc.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), BLOB_REVOKE_MS);
}

export function showClaimScreen(record: AccountRecordLike, deps: ClaimScreenDeps): ClaimScreenHandle {
  const doc = deps.doc ?? document;
  const G = BOOT_NOTICE_GEOMETRY;
  const writeClipboard = deps.writeClipboard ?? defaultWriteClipboard;
  const download = deps.downloadFile ?? ((n: string, t: string) => defaultDownload(doc, n, t));
  const storeCredential = deps.storeCredential ?? defaultStoreCredential;
  const opener = doc.activeElement as HTMLElement | null;

  const notice = showBootNotice(doc, {
    id: CLAIM_SCREEN_ID, title: RETURN_COPY.claimTitle,
    paragraphs: [{ text: RETURN_COPY.claimText, className: 'claim-text' }], buttons: [], backdrop: 'black',
  });
  const plate = notice.plate;
  Object.assign(plate.style, { width: '560px', maxHeight: '92vh', overflowY: 'auto', textAlign: 'left' });

  const button = (label: string, cls: string, onClick: () => void): HTMLButtonElement => {
    const b = doc.createElement('button');
    b.type = 'button';
    b.className = `boot-notice-button ${cls}`;
    b.textContent = label;
    const face = (p: boolean): void => { const f = buttonFace(p); b.style.background = f.background; b.style.boxShadow = f.boxShadow; };
    Object.assign(b.style, {
      boxSizing: 'border-box', minWidth: `${G.buttonWidth}px`, height: `${G.buttonHeight}px`, padding: `0 ${G.buttonLabelMargin + 5}px`,
      border: 'none', borderRadius: '0', margin: `${G.lineHeight / 2}px ${G.lineHeight / 2}px 0 0`,
      font: `16px/${G.buttonHeight}px ${BOOT_NOTICE_FONT_STACK}`, color: cssFromArgb(BOOT_NOTICE_BUTTON_LABEL_ARGB), cursor: 'pointer', whiteSpace: 'nowrap',
    });
    face(false);
    b.addEventListener('mousedown', () => face(true));
    b.addEventListener('mouseup', () => face(false));
    b.addEventListener('mouseleave', () => face(false));
    b.addEventListener('click', onClick);
    return b;
  };

  const status = doc.createElement('p');
  status.className = 'claim-status';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  const say = (t: string): void => { status.textContent = t; };

  // ── the form ──
  // The <form> holds ONLY the two inputs (with their labels) and the submit button. Copy and Show are siblings,
  // placed in the same grid, so hiding the form after a submit never takes the copy/reveal buttons with it.
  const grid = doc.createElement('div');
  grid.className = 'claim-grid';
  Object.assign(grid.style, { display: 'grid', gridTemplateColumns: '1fr auto', columnGap: '8px', alignItems: 'center', width: '100%', maxWidth: '530px' });
  const form = doc.createElement('form');
  form.className = 'claim-form';
  form.id = 'dreamweave-claim-form';
  form.setAttribute('autocomplete', 'on');
  form.noValidate = true;
  form.style.display = 'contents'; // the form's children take part in the grid

  const label = (id: string, text: string, row: number): HTMLLabelElement => {
    const l = doc.createElement('label');
    l.htmlFor = id;
    l.textContent = text;
    Object.assign(l.style, { gridColumn: '1 / span 2', gridRow: String(row), marginTop: `${G.lineHeight / 2}px` });
    return l;
  };
  // Not readOnly: whether Chromium/Firefox still offer to save a read-only field is unverified here, so the inputs
  // are real fields that only LOOK read-only, and any edit is undone (the saved pair must be the account's).
  const input = (id: string, name: string, type: string, value: string, autocomplete: string, row: number): HTMLInputElement => {
    const i = doc.createElement('input');
    i.id = id;
    i.name = name;
    i.type = type;
    i.value = value;
    i.setAttribute('autocomplete', autocomplete);
    i.setAttribute('spellcheck', 'false');
    Object.assign(i.style, { gridColumn: '1', gridRow: String(row), minWidth: '0', font: '16px monospace', padding: '4px 6px', background: 'rgba(0,0,0,0.25)', color: 'inherit', border: '1px solid #8a7440', cursor: 'default' });
    i.addEventListener('input', () => { i.value = value; });
    return i;
  };
  const user = input('dreamweave-claim-user', 'username', 'text', record.username, 'username', 2);
  const pass = input('dreamweave-claim-pass', 'password', 'password', record.password, 'new-password', 4);

  const submit = doc.createElement('button');
  submit.type = 'submit';
  submit.className = 'boot-notice-button claim-save-manager';
  submit.textContent = RETURN_COPY.saveInManager;
  const sf = buttonFace(false);
  Object.assign(submit.style, {
    boxSizing: 'border-box', minWidth: `${G.buttonWidth}px`, height: `${G.buttonHeight}px`, padding: `0 ${G.buttonLabelMargin + 5}px`,
    border: 'none', borderRadius: '0', margin: `${G.lineHeight / 2}px 0 0`, background: sf.background, boxShadow: sf.boxShadow,
    font: `16px/${G.buttonHeight}px ${BOOT_NOTICE_FONT_STACK}`, color: cssFromArgb(BOOT_NOTICE_BUTTON_LABEL_ARGB), cursor: 'pointer', whiteSpace: 'nowrap',
    gridColumn: '1 / span 2', gridRow: '5', justifySelf: 'start',
  });
  form.append(label(user.id, RETURN_COPY.accountLabel, 1), user, label(pass.id, RETURN_COPY.passwordLabel, 3), pass, submit);

  const copyBtn = (text: () => string, aria: string, place?: { row: number; col: number }): HTMLButtonElement => {
    const b = button(RETURN_COPY.copy, 'claim-copy', () => {
      void Promise.resolve().then(() => writeClipboard(text())).then(() => say(RETURN_COPY.copied), () => say(RETURN_COPY.copyFailed));
    });
    b.setAttribute('aria-label', aria);
    b.style.margin = '0';
    if (place) Object.assign(b.style, { gridRow: String(place.row), gridColumn: String(place.col) });
    return b;
  };
  const copyUser = copyBtn(() => record.username, RETURN_COPY.copyAccountAria, { row: 2, col: 2 });
  const reveal = button(RETURN_COPY.show, 'claim-reveal', () => {
    const show = pass.type === 'password';
    pass.type = show ? 'text' : 'password';
    reveal.textContent = show ? RETURN_COPY.hide : RETURN_COPY.show;
    reveal.setAttribute('aria-pressed', show ? 'true' : 'false');
  });
  reveal.setAttribute('aria-pressed', 'false');
  // Show and Copy share the password row's second column.
  const passTools = doc.createElement('div');
  Object.assign(passTools.style, { gridRow: '4', gridColumn: '2', display: 'flex', gap: '8px' });
  reveal.style.margin = '0';
  passTools.append(reveal, copyBtn(() => record.password, RETURN_COPY.copyPasswordAria));
  grid.append(form, copyUser, passTools);

  const formBack: { timer: ReturnType<typeof setTimeout> | null } = { timer: null };
  form.addEventListener('submit', (e) => {
    // The browser has seen the submit by now; stop the navigation. Nothing is sent anywhere.
    e.preventDefault();
    void Promise.resolve().then(() => storeCredential(record.username, record.password)).catch(() => false);
    say(RETURN_COPY.managerSent);
    // Firefox/Safari heuristic [rec]: a submitted form that goes away. Only the form (inputs + submit) goes, and only for
    // a second; the Copy and Show buttons are not inside it and stay usable, and the form is restored.
    form.style.display = 'none';
    if (formBack.timer !== null) clearTimeout(formBack.timer);
    formBack.timer = setTimeout(() => { formBack.timer = null; form.style.display = 'contents'; }, FORM_RESTORE_MS);
  });

  // ── the other actions ──
  const actions = doc.createElement('div');
  actions.className = 'claim-actions';
  const dl = button(RETURN_COPY.download, 'claim-download', () => download(LOGIN_FILE_NAME, loginFileText(record)));
  const savedBtn = button(RETURN_COPY.saved, 'claim-saved', () => {
    // A failed save keeps the screen open: the account is NOT claimed, and the player is told.
    void Promise.resolve().then(() => deps.onSaved()).then(() => close(), () => say(RETURN_COPY.saveFailed));
  });
  const closeBtn = button(RETURN_COPY.close, 'claim-close', () => close());
  actions.append(dl, savedBtn, closeBtn);

  const note = doc.createElement('p');
  note.className = 'claim-passwd-note';
  note.textContent = RETURN_COPY.passwdNote;
  Object.assign(note.style, { margin: `${G.lineHeight / 2}px 0 0`, opacity: '0.85' });
  Object.assign(status.style, { margin: `${G.lineHeight / 2}px 0 0`, minHeight: `${G.lineHeight}px` });

  const body = doc.createElement('div');
  body.className = 'claim-body';
  body.style.width = '100%';
  body.append(grid, actions, status, note);
  plate.appendChild(body);

  // ── keyboard: Escape closes, Tab stays inside, focus returns to the opener ──
  let closed = false;
  const hiddenForm = (el: HTMLElement): boolean => form.style.display === 'none' && form.contains(el);
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') { e.preventDefault(); close(); return; }
    if (e.key !== 'Tab') return;
    const f = [...plate.querySelectorAll<HTMLElement>('input, button')].filter((el) => !(el as HTMLButtonElement).disabled && !hiddenForm(el));
    if (!f.length) return;
    const first = f[0]!, last = f[f.length - 1]!;
    const active = doc.activeElement;
    if (e.shiftKey && (active === first || !plate.contains(active))) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && (active === last || !plate.contains(active))) { e.preventDefault(); first.focus(); }
  };
  notice.root.addEventListener('keydown', onKey);
  function close(): void {
    if (closed) return;
    closed = true;
    notice.root.removeEventListener('keydown', onKey);
    notice.close();
    try { opener?.focus?.(); } catch { /* the opener may be gone */ }
    deps.onClose?.();
  }
  user.focus();
  return { root: notice.root, close };
}
