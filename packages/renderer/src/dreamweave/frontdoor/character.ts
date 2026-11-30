/**
 * DreamWeave front door: the TEMPORARY `character` view (steps 4-5 replace it with character select and the
 * creator). It lists the characters the login returned, or says the account has none.
 */
import { TODO_COPY } from './copy.js';
import { button, h, message } from './kit.js';
import type { FrontDoorState } from './state.js';
import type { ViewHandle } from './frontDoor.js';

/** `onCreate` is given when the creator is wired: the view then offers "Create a new character". */
export function createCharacterPlaceholderView(doc: Document, onCreate?: () => void): ViewHandle {
  const root = h(doc, 'div', 'dwfd-character');
  const heading = h(doc, 'h1', 'dwfd-h1', TODO_COPY.characterHeading);
  const body = h(doc, 'div', 'dwfd-stack');
  body.style.gap = '12px';
  root.append(heading, body);
  return {
    el: root,
    update(s: FrontDoorState) {
      const session = s.session;
      const parts: HTMLElement[] = [];
      if (session?.notice) parts.push(message(doc, 'info', session.notice));
      const live = session?.characters.filter((c) => !c.deleted) ?? [];
      if (live.length === 0) parts.push(h(doc, 'p', 'dwfd-lead', TODO_COPY.characterNone));
      else {
        const ul = h(doc, 'ul', 'dwfd-rows');
        for (const c of live) ul.append(h(doc, 'li', 'dwfd-row', h(doc, 'span', '', c.name)));
        parts.push(ul);
      }
      if (onCreate) parts.push(button(doc, TODO_COPY.createNew, { kind: 'secondary', onClick: onCreate }));
      parts.push(h(doc, 'p', 'dwfd-note', TODO_COPY.characterNote));
      body.replaceChildren(...parts);
    },
  };
}
