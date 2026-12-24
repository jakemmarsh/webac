/**
 * AGENT.hosted-mcp-connector — what the player answers themselves, in the game, before an AI may go on: who may play
 * this account (pairing), and handing something to another player (give, trade). The question is a Yes / No dialog the
 * AI can't see or press (GameUI.showPlayerConsent keeps it out of the agent API's dialogs).
 *
 * One question at a time; a second waits its turn. A Yes about a player holds for CONSENT_KEEP_MS, so a handful of
 * items is one question, and a No for CONSENT_NO_MS, so an AI that asks again doesn't nag. No answer is a No.
 */
export const CONSENT_KEEP_MS = 10 * 60_000;
export const CONSENT_NO_MS = 60_000;
export const CONSENT_WAIT_MS = 120_000;
export type ConsentAnswer = 'yes' | 'no' | 'no-answer';

/** Puts the question on screen; returns how to take it down. Null: there is no screen to ask on. */
export type ShowConsent = (text: string, answer: (yes: boolean) => void) => (() => void) | null;

export class PlayerConsent {
  private readonly kept = new Map<string, { yes: boolean; until: number }>();
  private readonly asking = new Map<string, Promise<ConsentAnswer>>();
  private line: Promise<unknown> = Promise.resolve();

  constructor(private readonly show: ShowConsent, private readonly now: () => number = () => Date.now()) {}

  /** The player has a question on screen, or one waiting. */
  get waiting(): boolean { return this.asking.size > 0; }

  /** Ask, or give the answer that still holds for `key`. `keep` false: this answer is for this once. */
  ask(key: string, text: string, keep = true): Promise<ConsentAnswer> {
    const had = this.kept.get(key);
    if (keep && had && had.until > this.now()) return Promise.resolve(had.yes ? 'yes' : 'no');
    const open = this.asking.get(key);
    if (open) return open;
    const p = this.line.then(() => this.put(text)).then((a) => {
      this.asking.delete(key);
      if (keep && a !== 'no-answer') this.kept.set(key, { yes: a === 'yes', until: this.now() + (a === 'yes' ? CONSENT_KEEP_MS : CONSENT_NO_MS) });
      return a;
    });
    this.asking.set(key, p);
    this.line = p;
    return p;
  }

  /** Forget every kept answer (unpaired, switched off, another account). */
  forget(): void { this.kept.clear(); }

  private put(text: string): Promise<ConsentAnswer> {
    return new Promise((done) => {
      let close: (() => void) | null = null;
      const timer = setTimeout(() => { close?.(); done('no-answer'); }, CONSENT_WAIT_MS);
      close = this.show(text, (yes) => { clearTimeout(timer); done(yes ? 'yes' : 'no'); });
      if (!close) { clearTimeout(timer); done('no-answer'); }
    });
  }
}
