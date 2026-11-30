/**
 * DreamWeave front door: the Start screen (design: Main.dc.html). Two cards that run at the same time: the account
 * (sign in or make one) and the game files. The DOM is built once; `update` patches it from the state, so typing,
 * focus and an open tooltip survive a progress tick.
 */
import { START_COPY as C } from './copy.js';
import type { AccountFlow } from './accountFlow.js';
import type { FilesFlow } from './filesFlow.js';
import { ICONS, button, card, checkbox, h, message, textField, tip } from './kit.js';
import type { FrontDoorState } from './state.js';
import { createFilesPanel } from './filesPanel.js';
import type { ViewHandle } from './frontDoor.js';

export interface StartDeps { doc: Document; account: AccountFlow; files: FilesFlow }

export function createStartView(d: StartDeps): ViewHandle {
  const { doc } = d;
  const root = h(doc, 'div', 'dwfd-start');
  root.append(
    h(doc, 'h1', 'dwfd-h1', C.heading),
    h(doc, 'p', 'dwfd-lead', C.intro),
  );
  const grid = h(doc, 'div', 'dwfd-grid');
  root.append(grid, h(doc, 'p', 'dwfd-fine', C.footer));

  // -- account card --
  const tips = [tip(doc, C.accountTip, C.accountTipLabel), tip(doc, C.rememberTip, C.rememberTipLabel, { small: true }), tip(doc, C.filesTip, C.filesTipLabel)];
  const acct = card(doc, { step: '1', headingId: 'dwfd-acct-h', heading: C.accountHeading, tip: tips[0] });
  const hint = h(doc, 'div', 'dwfd-hint',
    h(doc, 'div', 'dwfd-hint-row', ICONS.plus(doc), h(doc, 'span', '', h(doc, 'strong', '', C.newHereLead), C.newHereBody)),
    h(doc, 'div', 'dwfd-hint-row', ICONS.signIn(doc), h(doc, 'span', '', h(doc, 'strong', '', C.playedBeforeLead), C.playedBeforeBody)));
  const form = h(doc, 'form', 'dwfd-stack');
  form.style.gap = '16px';
  form.noValidate = true;
  const name = textField(doc, { id: 'dwfd-acct', label: C.accountNameLabel, autocomplete: 'username', placeholder: C.accountNamePlaceholder, onInput: (v) => d.account.setName(v) });
  const pw = textField(doc, { id: 'dwfd-pw', label: C.passwordLabel, type: 'password', autocomplete: 'current-password', placeholder: C.passwordPlaceholder, showLabel: C.show, hideLabel: C.hide, showAria: C.showPasswordLabel, onInput: (v) => d.account.setPassword(v) });
  const remember = checkbox(doc, C.remember, { checked: true, onChange: (c) => d.account.setRemember(c) });
  // The (i) sits beside the label, not inside it: a click on the tooltip button must not toggle the box.
  const rememberRow = h(doc, 'div', 'dwfd-check-row', remember.label, tips[1].root);
  const cont = button(doc, C.continue, { large: true });
  cont.type = 'submit';
  const result = h(doc, 'div', 'dwfd-stack');
  result.style.gap = '16px';
  const note = h(doc, 'p', 'dwfd-note', C.continueNote);
  form.append(name.wrap, pw.wrap, rememberRow, cont, result, note);
  form.addEventListener('submit', (e) => { e.preventDefault(); void d.account.continue(); });
  acct.body.append(hint, form);

  // -- files card --
  const files = card(doc, { step: '2', headingId: 'dwfd-files-h', heading: C.filesHeading, tip: tips[2] });
  grid.append(acct.section, files.section);
  const filesPanel = createFilesPanel(doc, d.files);
  files.body.append(filesPanel.el);

  // -- patching --
  const syncAccount = (s: FrontDoorState): void => {
    const a = s.account;
    // Typing updates the state first, so a difference here is an outside change (prefill, sign out): show it.
    if (name.input.value !== a.name) name.input.value = a.name;
    if (pw.input.value !== a.password) pw.input.value = a.password;
    if (remember.input.checked !== a.remember) remember.input.checked = a.remember;
    cont.disabled = a.busy || a.name.trim() === '' || a.password === '';
    cont.setAttribute('aria-busy', String(a.busy));
    const r = a.result;
    const nm = a.name.trim().toLowerCase();
    const msgs: HTMLElement[] = [];
    if (r.kind === 'created') msgs.push(message(doc, 'ok', C.createdPrefix, h(doc, 'strong', '', nm), C.createdSuffix));
    else if (r.kind === 'wrongPassword') msgs.push(message(doc, 'error', C.wrongPrefix, h(doc, 'strong', '', nm), C.wrongSuffix));
    else if (r.kind === 'error') msgs.push(message(doc, 'error', r.message));
    const bad = r.kind === 'error' || r.kind === 'wrongPassword';
    for (const i of [name.input, pw.input]) {
      if (bad) { i.setAttribute('aria-invalid', 'true'); i.setAttribute('aria-describedby', 'dwfd-acct-msg'); } else { i.removeAttribute('aria-invalid'); i.removeAttribute('aria-describedby'); }
    }
    if (msgs[0]) msgs[0].id = 'dwfd-acct-msg';
    const key = `${r.kind}|${nm}|${r.kind === 'error' ? r.message : ''}`;
    if (result.dataset.key !== key) { result.dataset.key = key; result.replaceChildren(...msgs); }
  };
  const syncFiles = (s: FrontDoorState): void => { filesPanel.update(s.files); };

  return {
    el: root,
    update(s) { syncAccount(s); syncFiles(s); },
    dispose() { for (const t of tips) t.dispose(); },
  };
}
