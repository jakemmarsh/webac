/**
 * DreamWeave F5 (plan r2 step 9): the one-click-return controller main.ts drives (through wiring.ts).
 * All state for the page load lives here; the credential store comes in as an AccountSource.
 *
 * Lifecycle: noteFilesReady() (the boot gate resolved) -> prepare() (read the record) -> takeAutoLogin()
 * (once per page load: the record to log in with, or null) -> onLoginFailure() (bad credentials: the message to
 * show over the launcher, with the username prefilled; any other failure returns null and webAC's own message
 * stands) -> banner/claim. The password is handed to the caller only inside the record that takeAutoLogin
 * returns, and to the claim screen; this class never logs.
 */
import { createClaimBanner, type ClaimBannerHandle } from './claimBanner.js';
import { showClaimScreen, type ClaimScreenDeps, type ClaimScreenHandle } from './claimScreen.js';
import { RETURN_COPY } from './copy.js';
import { decideReturnLogin, storedLoginRefusal, type LoginFailure, type StoredLoginRefusal } from './returnPlan.js';
import type { AccountRecordLike, AccountSource } from './types.js';

export interface ReturnControllerDeps {
  server: string;
  source: AccountSource | null;
  doc?: Document;
  /** Test seams for the claim screen (clipboard, download, credential store). */
  claim?: Partial<Pick<ClaimScreenDeps, 'writeClipboard' | 'downloadFile' | 'storeCredential'>>;
}

export class ReturnController {
  private ready = false;
  private record: AccountRecordLike | null = null;
  private attempted = false;
  private inFlight = false;
  private prefill: string | null = null;
  private refused = false;
  /** The stored password is known to be wrong: set with `refused`, cleared ONLY once updatePassword resolved for the matching account. */
  private stale = false;
  private claimed = false;
  private screen: ClaimScreenHandle | null = null;
  private readonly banner: ClaimBannerHandle;

  constructor(private readonly deps: ReturnControllerDeps) {
    this.banner = createClaimBanner({ doc: deps.doc, onOpen: () => { void this.openClaim(); } });
  }

  noteFilesReady(): void { this.ready = true; }

  async prepare(): Promise<void> {
    this.record = await decideReturnLogin({ filesReady: this.ready, source: this.deps.source, server: this.deps.server });
    this.claimed = this.record?.claimed ?? false;
  }

  /** The record to log in with, once per page load, only when the files are ready and a record exists. */
  takeAutoLogin(): AccountRecordLike | null {
    if (this.attempted || !this.record) return null; // readiness is decided once, in prepare() (decideReturnLogin)
    this.attempted = true;
    this.inFlight = true;
    return this.record;
  }

  /** The player is logging in by hand (the launcher answered): a later refusal is theirs, not the stored login's. */
  noteManualLogin(): void { this.inFlight = false; }

  /**
   * The message and prefill for a refused stored login (bad credentials only), or null. While it stands (until a login
   * with that account is accepted) the claim banner and screen stay away: the stored password is known to be stale.
   */
  onLoginFailure(f: LoginFailure): StoredLoginRefusal | null {
    const r = storedLoginRefusal(f, { storedLoginInFlight: this.inFlight, username: this.record?.username ?? null, message: RETURN_COPY.autoLoginFailed });
    this.inFlight = false;
    if (!r) return null;
    this.prefill = r.prefill;
    this.refused = true;
    this.stale = true;
    this.banner.hide();
    this.screen?.close();
    return r;
  }

  /**
   * A login was accepted (the character list arrived). If it followed a refused stored login and used the prefilled
   * account name, the typed password replaces the stored one (the store ignores a username mismatch). Clears the refused state.
   * The password is only passed on to the store; it is never logged.
   */
  async loginAccepted(username: string, password: string): Promise<void> {
    if (!this.refused || !password) return; // an empty password proves nothing and must not clear the refusal
    this.refused = false;
    const prefill = this.prefill;
    this.prefill = null;
    if (prefill === null || prefill.toLowerCase() !== username.toLowerCase() || !this.deps.source) return;
    try {
      await this.deps.source.updatePassword(this.deps.server, username, password);
      this.stale = false;
    } catch { /* the old record stays stale; the next return shows the launcher again */ }
    await this.refreshBanner();
  }

  prefillAccount(): string | null { return this.prefill; }

  /** Show the banner iff there is an unclaimed record and the player has not said "Later" this page load. */
  async refreshBanner(): Promise<void> {
    if (!this.deps.source) return;
    if (this.refused || this.stale) { this.banner.hide(); return; }
    let rec: AccountRecordLike | null = null;
    try { rec = await this.deps.source.getAccount(this.deps.server); } catch { rec = null; }
    this.record = rec ?? this.record;
    this.claimed = rec?.claimed ?? this.claimed;
    if (rec && !rec.claimed) this.banner.show(); else this.banner.hide();
  }

  hideBanner(): void { this.banner.hide(); }

  async openClaim(): Promise<void> {
    if (this.screen || this.refused || this.stale) return;
    const source = this.deps.source;
    let rec = this.record;
    if (source) { try { rec = (await source.getAccount(this.deps.server)) ?? rec; } catch { /* keep the one in hand */ } }
    if (!rec) return;
    this.screen = showClaimScreen(rec, {
      doc: this.deps.doc, ...this.deps.claim,
      onSaved: async () => {
        await source?.markClaimed(this.deps.server);
        this.claimed = true;
        this.banner.hide();
      },
      onClose: () => { this.screen = null; },
    });
  }

  get bannerVisible(): boolean { return this.banner.visible; }
  get isClaimed(): boolean { return this.claimed; }
}
