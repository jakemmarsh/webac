/**
 * DreamWeave fork: the website sign-in code behind the Abilities and Market icons.
 *
 * `@weblogin` answers with one System chat line, `[WEB] Launch code: <code> (single use, expires in N seconds)`, or one of
 * three `[WEB] ` refusals (ACE Source/ACE.Server/Command/Handlers/WebLaunchCommands.cs, WebLaunchCommandText: "keep them
 * byte-exact"). The request is sent quietly and its reply is swallowed so the code never reaches the chat. The code is
 * never logged.
 */

import { ChatMessageType } from '@ac/shared';

export const LAUNCH_TIMEOUT_MS = 5000;

const PREFIX = '[WEB] ';
const ISSUED_RE = /^\[WEB\] Launch code: (\S+) \(single use, expires in \d+ seconds\)$/;
const DISABLED_TEXT = '[WEB] Signing in to the website from the game is turned off on this server.';
const UNAVAILABLE_TEXT = '[WEB] The website sign-in service is not available right now.';
const TOO_QUICKLY_TEXT = '[WEB] You are requesting website sign-in codes too quickly. Wait a minute and try again.';

export type LaunchResult =
  | { ok: true; code: string }
  | { ok: false; why: 'off' | 'unavailable' | 'too-quick' | 'timeout' | 'send-failed' | 'busy' };

export interface WebLaunchCodeDeps {
  send(line: string): boolean;
  now(): number;
  schedule(fn: () => void, ms: number): void;
}

export class WebLaunchCode {
  private pending: { resolve: (r: LaunchResult) => void; promise: Promise<LaunchResult> } | null = null;

  constructor(private readonly deps: WebLaunchCodeDeps) {}

  request(): Promise<LaunchResult> {
    // A single-use code goes to one consumer: a request while one is pending is refused, never shared.
    if (this.pending) return Promise.resolve({ ok: false, why: 'busy' });
    let resolve!: (r: LaunchResult) => void;
    const promise = new Promise<LaunchResult>((res) => { resolve = res; });
    const entry = { resolve, promise };
    this.pending = entry;
    const settle = (r: LaunchResult): void => {
      if (this.pending !== entry) return;
      this.pending = null;
      resolve(r);
    };
    // '@', not '/': ACE runs only '@' lines as commands (GameActionTalk.cs); a '/weblogin' Talk is said aloud in local chat.
    if (!this.deps.send('@weblogin')) {
      settle({ ok: false, why: 'send-failed' });
      return promise;
    }
    this.deps.schedule(() => settle({ ok: false, why: 'timeout' }), LAUNCH_TIMEOUT_MS);
    return promise;
  }

  /** True (swallow the line) only for a `[WEB] ` line while a request is pending. */
  onServerLine(text: string, chatType: number): boolean {
    const entry = this.pending;
    // ACE sends the reply as a System chat line (WebLaunchCommands.cs); the same text under any other type is not ours.
    if (!entry || chatType !== ChatMessageType.System || !text.startsWith(PREFIX)) return false;
    let r: LaunchResult | null = null;
    const m = ISSUED_RE.exec(text);
    if (m) r = { ok: true, code: m[1]! };
    else if (text === DISABLED_TEXT) r = { ok: false, why: 'off' };
    else if (text === UNAVAILABLE_TEXT) r = { ok: false, why: 'unavailable' };
    else if (text === TOO_QUICKLY_TEXT) r = { ok: false, why: 'too-quick' };
    if (!r) return false;
    this.pending = null;
    entry.resolve(r);
    return true;
  }
}

export type WebPage = 'abilities' | 'market';

export function launchUrl(marketOrigin: string, code: string, page: WebPage): string {
  return `${marketOrigin}/launch?code=${encodeURIComponent(code)}&to=${encodeURIComponent(page === 'abilities' ? '/play/abilities' : '/Browse')}`;
}

/** The plain page URL (no code), for the "Open in browser tab" fallback. */
export function pageUrl(marketOrigin: string, page: WebPage): string {
  return `${marketOrigin}${page === 'abilities' ? '/play/abilities' : '/Browse'}`;
}
