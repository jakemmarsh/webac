/**
 * When the gameplay UI (the HUD) comes up for a session.
 *
 * Retail: gmCharacterManagementUI::RecvNotice_BeginEnterWorld @ 004e79f0 →
 * QueueUIMode(0x10000008), and gmGamePlayUI's constructor @ 004ea010 builds
 * the gameplay layout (SetupChildren @ 004e9ec0: the 3D view, radar, vitals,
 * chat windows) and Show(true)s it at once, so the login tunnel runs under the
 * HUD. (RecvNotice_PlayerDescReceived @ 004eb660 later loads the saved screen
 * layout.)
 *
 * Ours (main.ts): when a streamed-DAT login hold begins, the HUD comes up as
 * soon as its art is resident (LayoutRenderer draws once), while the hold is
 * still running; otherwise when the game starts. Before 2026-10-09 it waited
 * for the hold to release, so a fresh login showed bare portal space.
 */
export class GameplayUiShow {
  private shown = false;
  /** Bumped by reset(): a readiness wait from an earlier session never shows this one's UI. */
  private session = 0;

  /**
   * `show` builds the UI. It may return an iterator of build steps (a
   * generator): enter() runs every step at once, enterSteps() hands them to
   * a driver that runs them across frames (dreamweave/ui/HudFirstBuild.ts).
   */
  constructor(private readonly show: () => void | Iterator<unknown>) {}

  get isShown(): boolean { return this.shown; }

  /** Changes on every reset(): a build started for one session can tell it is no longer wanted. */
  get sessionId(): number { return this.session; }

  /** Bring the gameplay UI up (once per session). */
  enter(): void {
    const steps = this.enterSteps();
    if (steps) while (!steps.next().done) { /* every step, now */ }
  }

  /** Mark it up and return its build steps unrun (null when it is already up). */
  enterSteps(): Iterator<unknown> | null {
    if (this.shown) return null;
    this.shown = true;
    const steps = this.show();
    return steps ?? [].values();
  }

  /**
   * Bring it up once `ready` (the HUD's art) resolves, if `stillWanted()`
   * (the arrival is still held) — never after a reset in between. A failed
   * wait leaves it to the game start.
   */
  enterWhen(ready: Promise<unknown>, stillWanted: () => boolean): void {
    if (this.shown) return;
    const session = this.session;
    ready.then(() => { if (session === this.session && stillWanted()) this.enter(); }, () => { /* the game start shows it */ });
  }

  /** The session ended (logout, disconnect): the next one shows it again. */
  reset(): void {
    this.shown = false;
    this.session++;
  }
}
