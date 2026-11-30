/**
 * DreamWeave front door: the signed-in "Game files" dialog. Opened from the header (or the select screen's link) as a
 * modal over whatever view the player is on: a dimmed backdrop, a close button, Escape (frontDoor.ts), focus inside
 * while open (Tab wraps) and the page behind it inert (frontDoor.ts). That view stays mounted and visible behind the
 * dim, so closing returns to exactly where they were. The body is the Start screen's files panel (filesPanel.ts), so
 * choosing, replacing and clearing files is the same code, not a copy.
 */
import { HEADER_COPY, START_COPY as C } from './copy.js';
import type { FilesFlow } from './filesFlow.js';
import { button, h } from './kit.js';
import { createFilesPanel } from './filesPanel.js';
import type { FrontDoorState } from './state.js';

export interface FilesScreen { /** The backdrop (what the shell mounts). */ el: HTMLElement; /** The dialog box: what takes focus when it opens. */ dialog: HTMLElement; update(s: Readonly<FrontDoorState>): void }

const FOCUSABLE = 'button:not(:disabled),a[href],input:not(:disabled),select:not(:disabled),textarea:not(:disabled),[tabindex]:not([tabindex="-1"])';

/** Wrap Tab inside `root`: Tab on the last control goes to the first, Shift+Tab on the first to the last. Returns true when it acted. */
export function wrapTabFocus(root: HTMLElement, e: KeyboardEvent): boolean {
  if (e.key !== 'Tab') return false;
  const items = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((x) => !x.hidden && x.getAttribute('aria-hidden') !== 'true');
  if (items.length === 0) { e.preventDefault(); return true; }
  const active = root.ownerDocument.activeElement;
  const first = items[0], last = items[items.length - 1];
  if (e.shiftKey && (active === first || active === root || !root.contains(active))) { e.preventDefault(); last.focus(); return true; }
  if (!e.shiftKey && (active === last || !root.contains(active))) { e.preventDefault(); first.focus(); return true; }
  return false;
}

export function createFilesScreen(doc: Document, files: FilesFlow, onBack: () => void): FilesScreen {
  const panel = createFilesPanel(doc, files);
  const back = button(doc, HEADER_COPY.backFromFiles, { kind: 'ghost', onClick: onBack });
  const x = h(doc, 'button', 'dwfd-modal-x', 'X');
  x.type = 'button';
  x.setAttribute('aria-label', HEADER_COPY.closeFiles);
  x.title = HEADER_COPY.closeFiles;
  x.addEventListener('click', onBack);
  const heading = h(doc, 'h2', 'dwfd-h1 dwfd-modal-h', C.filesHeading);
  heading.id = 'dwfd-files-modal-h';
  const dialog = h(doc, 'section', 'dwfd-files-screen', h(doc, 'div', 'dwfd-modal-head', heading, x), panel.el, back);
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', heading.id);
  dialog.tabIndex = -1; // focused when it opens (frontDoor.ts), so keyboard users start inside it
  dialog.style.outline = 'none';
  dialog.addEventListener('keydown', (e) => { wrapTabFocus(dialog, e); });
  const root = h(doc, 'div', 'dwfd-modal', dialog);
  root.dataset.screen = 'files';
  // A press on the dimmed backdrop (not inside the dialog) closes it.
  root.addEventListener('mousedown', (e) => { if (e.target === root) onBack(); });
  return { el: root, dialog, update: (s) => panel.update(s.files) };
}
