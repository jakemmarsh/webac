/**
 * BUG.reply-space-not-expanded — ChatInterface::HandleTextReplacements @ 004f50d0: typing "/r " in the chat entry
 * becomes "@tell <last teller>, " (chat/ReplyTextReplacement.ts), through the real entry of the HUD.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';
import { replyTextReplacement, type ReplyPartners } from '../packages/renderer/src/chat/ReplyTextReplacement.js';

const WHO: ReplyPartners = { teller: 'Dana Vex', monarch: 'Mona', patron: 'Pat' };

describe('replyTextReplacement', () => {
  it('r / rp / reply → the last teller, mr → monarch, pr → patron; / or @, any case, spaces before', () => {
    for (const t of ['/r ', '@r ', '/R ', '/rp ', '@Reply ', '   /r ']) expect(replyTextReplacement(t, WHO)).toBe('@tell Dana Vex, ');
    expect(replyTextReplacement('/mr ', WHO)).toBe('@tell Mona, ');
    expect(replyTextReplacement('@pr ', WHO)).toBe('@tell Pat, ');
  });
  it('keeps what follows (a line recalled or pasted, then a space typed)', () => {
    expect(replyTextReplacement('/r on my way ', WHO)).toBe('@tell Dana Vex, on my way ');
  });
  it('nothing else is touched, nor a word whose name is not known', () => {
    for (const t of ['r ', 'hello /r ', '/retell ', '/rt ', '/roll ', '/ r ', '/r', '', '/tell Bob, r ']) expect(replyTextReplacement(t, WHO)).toBeNull();
    const none: ReplyPartners = { teller: null, monarch: null, patron: null };
    for (const t of ['/r ', '/mr ', '/pr ']) expect(replyTextReplacement(t, none)).toBeNull();
  });
});

/** Real GameUI HUD with a stub layout renderer (every element id resolves), so
 *  the DAT-hosted chat input (0x10000016) and its keydown handler are live. */
async function mountChatHud(callbacks: Record<string, (...a: never[]) => unknown> = {}): Promise<GameUIFixture> {
  const H = await mountGameUI({ callbacks: callbacks as never });
  H.ui.getTexURL = () => null;
  const makeHandle = (_layoutId: number, parent: HTMLElement) => {
    const root = H.win.document.createElement('div') as HTMLElement;
    parent.appendChild(root);
    const elements = new Map<number, HTMLElement>();
    const getOrCreate = (id: number): HTMLElement => {
      let el = elements.get(id);
      if (!el) { el = H.win.document.createElement('div') as HTMLElement; root.appendChild(el); elements.set(id, el); }
      return el;
    };
    return {
      root, elements: { get: (id: number) => getOrCreate(id), set: () => {} }, descs: new Map(),
      setText: () => {}, setFill: () => {}, setPalette: () => {}, setVisible: () => {}, setState: () => {},
      setInteractive: () => {}, onClick: () => {}, setTexture: () => {},
      setScrollable: () => ({ contentEl: root, setPosition() {}, scrollToBottom() {}, appendContent() {} }),
      close: () => root.remove(), destroy: () => root.remove(),
    };
  };
  H.ui.layoutRenderer = {
    render: (id: number, parent: HTMLElement) => makeHandle(id, parent),
    renderPanel: (id: number, parent: HTMLElement) => makeHandle(id, parent),
    getTextureDataURLWithAlpha: () => null,
  };
  H.ui.renderHUD();
  return H;
}

function chatInputOf(H: GameUIFixture): HTMLInputElement {
  const input = H.win.document.getElementById('chat-input') as HTMLInputElement | null;
  if (!input) throw new Error('chat-input not rendered');
  return input;
}

/** What a browser does for one typed character: the value changes, then `input` fires. */
function typeInto(H: GameUIFixture, input: HTMLInputElement, text: string, over: Record<string, unknown> = {}): void {
  for (const ch of text) {
    input.value += ch;
    const ev = new H.win.Event('input', { bubbles: true });
    Object.assign(ev, { inputType: 'insertText', data: ch, isComposing: false, ...over });
    input.dispatchEvent(ev as never);
  }
}

describe('the main chat entry', () => {
  let H: GameUIFixture;
  let who: ReplyPartners | null = WHO;
  beforeAll(async () => { H = await mountChatHud({ replyPartners: () => who }); });
  afterAll(() => H.teardown());

  it('typing "/r hi" writes a tell to the last teller, cursor at the end', () => {
    const input = chatInputOf(H);
    input.value = '';
    typeInto(H, input, '/r ');
    expect(input.value).toBe('@tell Dana Vex, ');
    expect([input.selectionStart, input.selectionEnd]).toEqual([16, 16]);
    typeInto(H, input, 'hi there');
    expect(input.value).toBe('@tell Dana Vex, hi there');
  });
  it('a paste or an unfinished IME composition does not trigger it, nor does an era without it (null)', () => {
    const input = chatInputOf(H);
    input.value = '';
    typeInto(H, input, '/r ', { inputType: 'insertFromPaste' });
    expect(input.value).toBe('/r ');
    input.value = '';
    typeInto(H, input, '/r ', { isComposing: true });
    expect(input.value).toBe('/r ');
    who = null;
    input.value = '';
    typeInto(H, input, '/r ');
    expect(input.value).toBe('/r ');
    who = WHO;
  });
  it('Begin Chat Mode focuses the entry with a line left there selected', () => {
    const input = chatInputOf(H);
    input.value = 'half a line';
    input.setSelectionRange(3, 3);
    H.ui.beginChat();
    expect(H.win.document.activeElement).toBe(input);
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 11]);
    input.setSelectionRange(3, 3);
    H.ui.beginChat(false); // AC1999
    expect([input.selectionStart, input.selectionEnd]).toEqual([3, 3]);
  });
});
