/**
 * BUG.reply-space-not-expanded — ChatInterface::HandleTextReplacements @ 004f50d0: a space typed into the chat
 * entry (ListenToElementMessage case 0x12, character 0x20) turns a reply word into the tell it stands for.
 *
 *   /r  /rp  /reply  → the last player who told you something   SetReplyTextInChatBox @ 004f4760
 *   /mr              → the last speaker on @monarch             SetMonarchReplyTextInChatBox @ 004f4b70
 *   /pr              → the last speaker on @patron              SetPatronReplyTextInChatBox @ 004f4e20
 *
 * Each one: nothing while its name is unknown; the text trimmed on the left must start with '/' or '@', then the word
 * and a space, in any case; prefix and word are replaced with L"@tell %hs," (the space stays), the cursor goes to the
 * end and nothing is selected. The 1999 client.exe has none of it (no such format string).
 */
export interface ReplyPartners {
  teller: string | null;
  monarch: string | null;
  patron: string | null;
}

const REPLY_WORDS: ReadonlyArray<readonly [word: string, partner: keyof ReplyPartners]> = [
  ['r', 'teller'], ['rp', 'teller'], ['reply', 'teller'], ['mr', 'monarch'], ['pr', 'patron'],
];

/** The entry's text after a space was typed into it, or null when it stays as it is. */
export function replyTextReplacement(text: string, partners: ReplyPartners): string | null {
  const line = text.trimStart();
  if (line[0] !== '/' && line[0] !== '@') return null;
  const space = line.indexOf(' ');
  if (space < 0) return null;
  const word = line.slice(1, space).toLowerCase();
  const partner = REPLY_WORDS.find(([w]) => w === word)?.[1];
  const name = partner && partners[partner];
  if (!name) return null;
  return `@tell ${name},${line.slice(space)}`;
}

/** Run it on a chat entry as the player types a space. `partners` returns null where the era's client has no replacement. */
export function bindReplyTextReplacement(input: HTMLInputElement, partners: () => ReplyPartners | null): void {
  input.addEventListener('input', (e) => {
    const typed = e as InputEvent;
    if (typed.isComposing || typed.inputType !== 'insertText' || typed.data !== ' ') return;
    const who = partners();
    const next = who && replyTextReplacement(input.value, who);
    if (!next) return;
    input.value = next;
    input.setSelectionRange(next.length, next.length);
  });
}
