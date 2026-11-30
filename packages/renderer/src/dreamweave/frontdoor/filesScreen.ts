/**
 * DreamWeave front door: the signed-in "Game files" screen. Opened from the header over whatever view the player is on
 * (that view stays mounted, only hidden), so Back returns to exactly where they were. It is the Start screen's files
 * panel (filesPanel.ts), so choosing, replacing and clearing files is the same code, not a copy.
 */
import { HEADER_COPY, START_COPY as C } from './copy.js';
import type { FilesFlow } from './filesFlow.js';
import { button, h } from './kit.js';
import { createFilesPanel } from './filesPanel.js';
import type { FrontDoorState } from './state.js';

export interface FilesScreen { el: HTMLElement; update(s: Readonly<FrontDoorState>): void }

export function createFilesScreen(doc: Document, files: FilesFlow, onBack: () => void): FilesScreen {
  const panel = createFilesPanel(doc, files);
  const back = button(doc, HEADER_COPY.backFromFiles, { kind: 'ghost', onClick: onBack });
  const root = h(doc, 'section', 'dwfd-files-screen', h(doc, 'h1', 'dwfd-h1', C.filesHeading), panel.el, back);
  root.dataset.screen = 'files';
  root.tabIndex = -1; // focused when the screen opens (frontDoor.ts), so keyboard users start inside it
  root.style.outline = 'none';
  return { el: root, update: (s) => panel.update(s.files) };
}
