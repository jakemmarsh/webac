/**
 * BUG.combat-attack-charge-build — retail's melee/missile attack request and
 * power-bar build, ported from ClientCombatSystem (EoL acclient.exe). Pure
 * logic: the clock, the target, the stance check and every side effect come
 * in through AttackRequestDeps, so the state machine runs the same in tests.
 *
 * The classic (non-Advanced) combat UI, which is retail's default:
 *   - key / button DOWN → SetRequestedAttackHeight @ 0056c8f0 →
 *     StartAttackRequest @ 0056c040: needs an attackable target ("You must
 *     select a valid combat target before attacking" in the spew box
 *     otherwise), then cmdinterp->MaybeStopCompletely stands the player
 *     still (controllers/StopCompletely.ts) and AttemptStartBuildingAttack
 *     @ 0056bb00 starts the meter at 0.0.
 *   - every frame UseTime @ 0056c1f0 pushes GetPowerBarLevel @ 0056ade0 =
 *     (now − buildStartTime) / ATTACK_POWERUP_TIME (1 s; 0.8 s dual wield),
 *     clamped 0..1, to the bar (SetPowerBarLevel @ 0056a890).
 *   - key / button UP → EndAttackRequest @ 0056c0e0 at USE_POWER_BAR_LEVEL:
 *     the requested power is max(bar, slider). A bar at or past the slider
 *     swings now at the bar's power, and then again at the slider's (the
 *     binary really calls ExecuteAttack twice; ACE queues the second power
 *     in Player.AttackQueue for the next swing). A bar short of the slider
 *     keeps building, and UseTime swings once it reaches the slider.
 *   - ExecuteAttack @ 0056bb70 sends TargetedMelee/MissileAttack and holds
 *     the bar until the server's AttackDone (HandleAttackDoneEvent @
 *     0056c500), which clears it (0.0) or, while auto-repeating, rebuilds it
 *     (StartPowerBarBuild @ 0056adb0, an automatic build that never sends).
 *   - a selection change (RecvNotice_SelectionChanged @ 0056bd80) cancels a
 *     live repeat attack, and a selection lost to anything but Escape in
 *     melee / missile mode runs AutoTarget @ 0056bc80 when the Auto Target
 *     option is on: select the last attacker if it hit or swung at us in the
 *     last 15 s, else the nearest compass item (SelectNext). It never swings.
 */

/** ATTACK_POWERUP_TIME (acclient global, 1.0 s). */
export const ATTACK_POWERUP_TIME = 1.0;
/** DUAL_WIELD_POWERUP_TIME (acclient global, 0.8 s). */
export const DUAL_WIELD_POWERUP_TIME = 0.8;
/** USE_POWER_BAR_LEVEL (acclient global, -1): EndAttackRequest reads the bar. */
export const USE_POWER_BAR_LEVEL = -1;
/** The DualWieldCombat motion style GetPowerBarLevel tests (0x80000046). */
export const DUAL_WIELD_COMBAT_STYLE = 0x80000046;
/** AUTO_TARGET_LAST_ATTACKER_MAX_INTERVAL (acclient global, 15 s). */
export const AUTO_TARGET_LAST_ATTACKER_MAX_INTERVAL = 15;
/**
 * webac#16 — the longest the automatic build waits, out of the ready position,
 * for the server's Ready (BUG.missile-repeat-attack-stall's hold). Ours, not
 * retail's: retail cancels at once. The AC1999 server sends that Ready in the
 * same tick as the AttackDone (WeenieObject.cpp OnMotionDone: AttackManager::
 * OnMotionDone's 0x1A7, then DoForcedStopCompletely), so the wait only has to
 * cover the two datagrams arriving apart. An AttackDone {0} with no Ready
 * behind it (AttackManager::OnAttackCancelled(0) after a 15 s timeout or a
 * failed Aim, AttackEventData.cpp CheckTimeout / OnMotionDone) held the bar
 * at 0 forever, the server's attack already over: combat stopped until the
 * player walked. Past this the retail cancel runs.
 */
export const SERVER_READY_WAIT = 1.0;
/**
 * webac#16 — how long a parked automatic build (the repeat's bar refilled to the
 * swing's power) waits for the server's CommenceAttack before the repeat is
 * treated as over. Ours, not retail's (retail waits for ever). A GDLE-family
 * server (the AC1999 server included) starts every repeat with 0x1B8 when its
 * charge, power × 1 s (+1 s for a missile reload), expires (AttackEventData.cpp
 * Update; AttackTimeMod 1.0, AttackEventData.h:57), the same clock as our
 * build. But it also reports a CANCELLED attack as AttackDone {0}, the code
 * of a finished swing: AttackManager::OnAttackCancelled(0) after Cancel()
 * (AttackEventData.cpp OnMotionDone(!success), e.g. a [MOTION-FLUSH]
 * leave-ground mid-Aim, live 2026-11-03 16:22:28). The client then rebuilt,
 * parked and waited for a swing that would never come, with the bar showing.
 * ACE never sends CommenceAttack, so the wait is armed only on a server that
 * has sent one during a repeat (or is known to: serverCommencesRepeats).
 */
export const COMMENCE_WAIT = 3.0;
/** HandleAttackDoneEvent's |requested − slider| threshold (___real_3c23d70a). */
const POWER_EPSILON = 0.01;

/**
 * TELEM.attack-repeat-ended — why a running repeat ended (the `attack_repeat_ended` event's `reason`; the bridge's
 * allowlist is the same list). One token per path that clears repeatAttacking:
 *   ready_wait        UseTime's cancel, the body still in the server's Aim / Reload after SERVER_READY_WAIT
 *   not_ready         UseTime's cancel, out of the ready position for any other reason (walking forward / back)
 *   commence_wait     no CommenceAttack COMMENCE_WAIT after the automatic build parked
 *   attack_done_error AttackDone with a code other than 0 (`error` carries it)
 *   repeat_off        AttackDone {0} with the Repeat Attacks option turned off meanwhile
 *   selection         RecvNotice_SelectionChanged
 *   take_control      a movement key (TakeControlFromServer's AbortAutomaticAttack)
 *   weenie_error      a WeenieError that aborts the repeat (`error` carries it)
 *   escape            Escape's AbortAutomaticAttack
 *   jump              CommenceJump
 *   mode_change       the player changed combat mode (reset)
 *   mode_refused      the server refused a combat mode change (reset)
 *   reset             any other reset
 *   abort             AbortAutomaticAttack from a caller that named no reason
 *   unknown           repeatAttacking cleared with no reason: a path this list misses (tests fail on it)
 */
/** WeenieError YouAreOutOfAmmunition (ACE.Entity/Enum/WeenieError.cs; the AC1999 server's WERROR_COMBAT_OUT_OF_AMMO). */
export const OUT_OF_AMMO_ERROR = 0x3f8;
/** Its text, as ACE sends it in a transient string (Player_Missile.cs). */
export const OUT_OF_AMMO_TEXT = 'You are out of ammunition!';

export const REPEAT_END_REASONS = [
  'ready_wait', 'not_ready', 'commence_wait', 'attack_done_error', 'repeat_off', 'selection', 'take_control',
  'weenie_error', 'escape', 'jump', 'mode_change', 'mode_refused', 'reset', 'abort', 'unknown',
  // The server said "You are out of ammunition!" during the repeat (noteOutOfAmmunition): whatever then ended it
  // (an AttackDone code, the stance change, a cancel) is reported under this reason, with that end's code.
  'out_of_ammo',
] as const;
export type RepeatEndReason = typeof REPEAT_END_REASONS[number];

/** TELEM.attack-repeat-ended — what the controller knows when a running repeat ends. */
export interface RepeatEndInfo {
  reason: RepeatEndReason;
  /** The AttackDone / WeenieError code, when the reason has one. */
  error: number | null;
  /** The combat mode the repeat's last attack was sent in. */
  mode: 'melee' | 'missile' | null;
  /** The repeat's target (for the reporter's "did it die" test; never sent). */
  target: number;
  /** AttackDone {0} received during this repeat. */
  shots: number;
  /**
   * BUG.commence-twice-busy-pin — CommenceAttacks received during this repeat while the one before had no AttackDone
   * yet (each would have left the busy count one up for the session).
   */
  recommences: number;
  /** ms since this repeat's last AttackDone / CommenceAttack / attack sent; null when there was none. */
  sinceDoneMs: number | null;
  sinceCommenceMs: number | null;
  sinceSentMs: number | null;
}

export const NO_TARGET_TEXT = 'You must select a valid combat target before attacking';

export type AttackHeightName = 'high' | 'medium' | 'low';

/**
 * HandleCombatAction @ 0056d600: the melee (0x1000005d-5f) and missile
 * (0x100000f1-f3) Low / Medium / High Attack commands. Null for any other.
 */
export function attackHeightForAction(id: number): AttackHeightName | null {
  switch (id) {
    case 0x1000005d: case 0x100000f1: return 'low';
    case 0x1000005e: case 0x100000f2: return 'medium';
    case 0x1000005f: case 0x100000f3: return 'high';
    default: return null;
  }
}

/**
 * HandleAttackDoneEvent's repeat test: the attack chain survives an
 * AttackDone only when the code is 0 (the server queued the next swing)
 * and Repeat Attacks is on. ACE's end-of-swing ActionCancelled (0x36) and
 * every real rejection end it.
 */
export function attackDoneEndsChain(errorCode: number, autoRepeat: boolean): boolean {
  return errorCode !== 0 || !autoRepeat;
}

export interface AttackRequestDeps {
  /** Timer::cur_time, in seconds. */
  now(): number;
  /** GetAttackTarget: the selected object's guid, 0 for none. */
  getTarget(): number;
  /** ObjectIsAttackable @ 0056a600. */
  isAttackable(guid: number): boolean;
  /**
   * PlayerInReadyPosition(true) @ 0056b820: melee with a combat table, or a
   * missile style while the interpreted forward command is Ready (moving
   * forward / backward is not ready; strafing and turning are).
   */
  inReadyPosition(): boolean;
  /**
   * BUG.missile-repeat-attack-stall — the player is out of the ready position
   * only because a motion the SERVER applied (a missile Reload / Aim) still
   * holds the forward command, not because the player is walking. Absent →
   * never (retail's plain cancel).
   */
  forwardHeldByServer?(): boolean;
  /** 'melee' | 'missile' for the current COMBAT_MODE, null otherwise. */
  combatMode(): 'melee' | 'missile' | null;
  /** The player's current motion style (dual wield shortens the build). */
  currentStyle(): number;
  /** m_rUIRequestedPower: the combat bar's power slider, 0..1. */
  sliderPower(): number;
  /** PlayerModule::AutoRepeatAttack: the "Repeat Attacks" option. */
  autoRepeat(): boolean;
  /** CM_Combat::Event_TargetedMelee/MissileAttack. */
  sendAttack(mode: 'melee' | 'missile', target: number, height: AttackHeightName, power: number): void;
  /** CM_Character::SendNotice_SetPowerbarLevel(PBM_COMBAT, level): the combat bar's meter. */
  setPowerBarLevel(level: number): void;
  /**
   * PlayerModule::AdvancedCombatUI — the "Advanced Combat Interface"
   * option, latched into m_bAdvancedCombatMode by SetCombatMode @ 0056be30
   * (latchAdvancedCombatMode). Absent → off.
   */
  advancedCombatUI?(): boolean;
  /**
   * PBM_ADVANCED_COMBAT: SendNotice_BeginPowerbar(2) — gmPowerbarUI::
   * RecvNotice_BeginPowerbar @ 004da730 shows the floaty power bar in its
   * melee (0x10000043) or missile (0x10000044) state.
   */
  beginAdvancedPowerBar?(mode: 'melee' | 'missile'): void;
  /** SendNotice_SetPowerbarLevel(PBM_ADVANCED_COMBAT, level): the floaty bar's fill. */
  setAdvancedPowerBarLevel?(level: number): void;
  /** SendNotice_FinishPowerbar(PBM_ADVANCED_COMBAT) — @ 004da580 empties and hides the floaty bar. */
  finishAdvancedPowerBar?(): void;
  /** AddTextToScroll(text, 0x1a): the spew box. */
  showError(text: string): void;
  /** CM_Combat::Event_CancelAttack. */
  sendCancelAttack(): void;
  /** PlayerModule::AutoTarget: the "Auto Target" option. */
  autoTarget(): boolean;
  /** InqInstanceID(CurrentAttacker = 0xb): the player's last attacker, 0 for none. */
  lastAttacker(): number;
  /** GetWeenieObject(guid) exists and is not beingRemoved. */
  objectPresent(guid: number): boolean;
  /** ACCWeenieObject::SetSelectedObject(guid, 0); 0 clears the selection. */
  selectObject(guid: number): void;
  /** ACCWeenieObject::selectedID: the raw selection, 0 for none (defaults to getTarget). */
  selectedId?(): number;
  /**
   * GetAttackTarget @ 0056a8f0 on the current selection: 0 for none, an
   * unknown object or one the player owns (a pack or worn item), the
   * physics parent for a held child part (defaults to getTarget).
   */
  attackTarget?(): number;
  /** SmartBox::smartbox->player_id (defaults to 0). */
  playerId?(): number;
  /** CPlayerSystem::SelectNext(1, 1, SELECTION_TYPE_COMPASS_ITEM, 0). */
  selectNextCompassItem(): void;
  /** ClientUISystem::IncrementBusyCount / DecrementBusyCount (ui/BusyCount.ts): the Wait cursor. */
  incrementBusyCount?(): void;
  decrementBusyCount?(): void;
  /** cmdinterp->MaybeStopCompletely (controllers/StopCompletely.ts). */
  maybeStopCompletely?(): void;
  /** cmdinterp->FinishJump (+0x50): a jump charge ends without a jump. */
  finishJump?(): void;
  /** The server is known to send CommenceAttack on every repeat (the AC1999 server). Absent → learned when one arrives. */
  serverCommencesRepeats?(): boolean;
  /** TELEM.attack-repeat-ended — a running repeat ended (telemetry only; nothing reads a result). */
  onRepeatEnded?(info: RepeatEndInfo): void;
  /** TELEM.attack-repeat-ended — an attack press is about to stand the body still (before MaybeStopCompletely). */
  onAttackPress?(): void;
}

export class AttackRequestController {
  /** m_bAdvancedCombatMode — the "Advanced Combat Interface" option, latched at each SetCombatMode. */
  advancedCombatMode = false;
  attackRequestInProgress = false;
  buildInProgress = false;
  buildStartTime = 0;
  requestedAttackPower = 0;
  requestedAttackHeight: AttackHeightName = 'medium';
  attackServerResponsePending = false;
  attackWhenResponseReceived = false;
  attackWhenResponseReceivedPower = 0;
  currentBuildIsAutomatic = false;
  /** When the current automatic build began (HandleAttackDoneEvent), for SERVER_READY_WAIT. */
  automaticBuildBeganAt = 0;
  /** When the automatic build parked at the swing's power (0: not parked), for COMMENCE_WAIT. */
  automaticBuildParkedAt = 0;
  /** The server starts each repeat with CommenceAttack (seen once, or serverCommencesRepeats). */
  serverCommencesRepeats = false;
  private repeating = false;
  /** TELEM.attack-repeat-ended — this repeat's counters (seconds on deps.now's clock; 0: none yet). */
  private repeatShots = 0;
  private repeatRecommences = 0;
  private repeatOutOfAmmo = false;
  private repeatTarget = 0;
  private repeatMode: 'melee' | 'missile' | null = null;
  private repeatSentAt = 0;
  private repeatCommenceAt = 0;
  private repeatDoneAt = 0;
  /** attackInProgress: CommenceAttack received, AttackDone not yet. */
  attackInProgress = false;
  /** targetWillinglyLost: the selection was dropped by Escape, so no AutoTarget. */
  targetWillinglyLost = false;
  /** lastAttackedTime: the last Defender / EvasionDefender notification. */
  lastAttackedTime = 0;
  /**
   * powerBarMode: PBM_UNDEF (0), PBM_COMBAT (1, the combat bar's meter) or
   * PBM_ADVANCED_COMBAT (2, the floaty power bar). The jump bar (PBM_JUMP)
   * is the movement code's.
   */
  powerBarMode: 0 | 1 | 2 = 0;
  latestPowerBarLevel = 0;

  constructor(private readonly deps: AttackRequestDeps) {
    this.serverCommencesRepeats = !!deps.serverCommencesRepeats?.();
    this.latchAdvancedCombatMode();
  }

  /** repeatAttacking (+0x44): the server is repeating the attack on its own. */
  get repeatAttacking(): boolean { return this.repeating; }
  /**
   * Code in this class ends a repeat through endRepeat(reason). A plain `repeatAttacking = false` still works and is
   * reported as 'unknown', so a path added without a reason shows in the telemetry (and fails
   * tests/verify-attack-repeat-ended-telemetry.ts).
   */
  set repeatAttacking(v: boolean) {
    if (v) this.beginRepeat();
    else this.endRepeat('unknown');
  }

  /**
   * The server's out-of-ammunition notice (WeenieError 0x3F8 from GDLE and the AC1999 server; ACE's transient string
   * of the same text). Telemetry only: neither client ends a repeat on it (0x3F8 is not one of HandleFailureEvent's
   * five abort codes), so nothing about the attack changes here.
   */
  noteOutOfAmmunition(): void {
    if (this.repeating) this.repeatOutOfAmmo = true;
  }

  private beginRepeat(): void {
    if (this.repeating) return;
    this.repeating = true;
    this.repeatShots = 0;
    this.repeatRecommences = 0;
    this.repeatOutOfAmmo = false;
    this.repeatTarget = 0;
    this.repeatMode = null;
    this.repeatSentAt = 0;
    this.repeatCommenceAt = 0;
    this.repeatDoneAt = 0;
  }

  /** TELEM.attack-repeat-ended — the one place a repeat ends: clears the flag and says why. */
  private endRepeat(reason: RepeatEndReason, error: number | null = null): void {
    if (!this.repeating) return;
    this.repeating = false;
    if (!this.deps.onRepeatEnded) return;
    try {
      const now = this.deps.now();
      const since = (at: number): number | null => (at === 0 ? null : Math.max(0, Math.round((now - at) * 1000)));
      // TELEM.attack-repeat-ended — a repeat the server ran out of ammunition in ends as that, whatever ended it.
      if (this.repeatOutOfAmmo) { reason = 'out_of_ammo'; error ??= OUT_OF_AMMO_ERROR; }
      this.deps.onRepeatEnded({
        reason, error, mode: this.repeatMode, target: this.repeatTarget, shots: this.repeatShots,
        recommences: this.repeatRecommences,
        sinceDoneMs: since(this.repeatDoneAt), sinceCommenceMs: since(this.repeatCommenceAt), sinceSentMs: since(this.repeatSentAt),
      });
    } catch { /* telemetry never changes the attack */ }
  }

  /**
   * SetCombatMode @ 0056be30: `m_bAdvancedCombatMode =
   * PlayerModule::AdvancedCombatUI()` on every mode change, so toggling the
   * option takes effect at the next combat-mode change.
   */
  latchAdvancedCombatMode(): void {
    this.advancedCombatMode = !!this.deps.advancedCombatUI?.();
  }

  /** The bar a build drives: (m_bAdvancedCombatMode != 0) + PBM_COMBAT. */
  private openPowerBar(): void {
    this.powerBarMode = this.advancedCombatMode ? 2 : 1;
    if (this.powerBarMode === 1) {
      this.deps.setPowerBarLevel(0);
    } else {
      const mode = this.deps.combatMode();
      if (mode) this.deps.beginAdvancedPowerBar?.(mode);
    }
  }

  /** SetRequestedAttackHeight @ 0056c8f0 — the key / button press. */
  setRequestedAttackHeight(height: AttackHeightName): void {
    const prev = this.requestedAttackHeight;
    this.requestedAttackHeight = height;
    if (prev !== height || !this.attackRequestInProgress) this.startAttackRequest();
  }

  /** StartAttackRequest @ 0056c040. */
  startAttackRequest(): void {
    const target = this.deps.getTarget();
    if (!this.advancedCombatMode && (target === 0 || !this.deps.isAttackable(target))) {
      this.deps.showError(NO_TARGET_TEXT);
      return;
    }
    this.attackRequestInProgress = true;
    this.requestedAttackPower = 1.0;
    // cmdinterp->FinishJump() (+0x50), then MaybeStopCompletely() (+0xc0): an
    // attack request abandons a jump charge and stands the player still
    // (held movement keys need a fresh press).
    try { this.deps.onAttackPress?.(); } catch { /* telemetry only */ }
    this.deps.finishJump?.();
    this.deps.maybeStopCompletely?.();
    this.currentBuildIsAutomatic = false;
    this.attemptStartBuildingAttack();
  }

  /** EndAttackRequest @ 0056c0e0 — the key / button release. */
  endAttackRequest(height: AttackHeightName = this.requestedAttackHeight, power = USE_POWER_BAR_LEVEL): void {
    if (!this.attackRequestInProgress) return;
    this.attackRequestInProgress = false;
    const level = this.getPowerBarLevel();
    const slider = this.deps.sliderPower();
    if (power === USE_POWER_BAR_LEVEL) {
      this.requestedAttackPower = this.advancedCombatMode ? level : Math.max(level, slider);
    } else {
      this.requestedAttackPower = power;
    }
    if (this.attackServerResponsePending) {
      this.attackWhenResponseReceived = true;
      this.attackWhenResponseReceivedPower = this.requestedAttackPower;
      return;
    }
    if (this.advancedCombatMode || slider <= level || this.repeatAttacking) {
      this.executeAttack(height, true);
      if (!this.advancedCombatMode && slider < this.requestedAttackPower) {
        this.requestedAttackPower = slider;
        this.executeAttack(height, true);
      }
    }
  }

  /** GetPowerBarLevel @ 0056ade0. */
  getPowerBarLevel(): number {
    if (!this.buildInProgress) return 0;
    const powerup = this.deps.currentStyle() === DUAL_WIELD_COMBAT_STYLE ? DUAL_WIELD_POWERUP_TIME : ATTACK_POWERUP_TIME;
    const level = (this.deps.now() - this.buildStartTime) / powerup;
    return level > 1 ? 1 : level < 0 ? 0 : level;
  }

  /** UseTime @ 0056c1f0 — once per frame. */
  useTime(): void {
    if (this.automaticBuildParkedAt !== 0 && this.serverCommencesRepeats && this.repeatAttacking
      && !this.attackRequestInProgress && !this.attackServerResponsePending
      && this.deps.now() - this.automaticBuildParkedAt >= COMMENCE_WAIT) {
      // webac#16 — the server's repeat ended without saying so (COMMENCE_WAIT).
      this.automaticBuildParkedAt = 0;
      this.abortAutomaticAttack('commence_wait');
      this.hidePowerBar();
    }
    if (this.buildInProgress && this.powerBarMode !== 0) {
      const level = this.getPowerBarLevel();
      if (this.deps.inReadyPosition()) {
        if (this.attackRequestInProgress || this.advancedCombatMode || level < this.requestedAttackPower) {
          this.setPowerBarLevel(level);
        } else {
          this.setPowerBarLevel(Math.min(this.requestedAttackPower, level));
          if (!this.currentBuildIsAutomatic) {
            this.executeAttack(this.requestedAttackHeight, true);
          } else {
            this.buildInProgress = false;
            this.buildStartTime = 0;
            this.automaticBuildParkedAt = this.deps.now();
          }
        }
      } else if (this.currentBuildIsAutomatic && !this.attackRequestInProgress && this.deps.forwardHeldByServer?.()
        && this.deps.now() - this.automaticBuildBeganAt < SERVER_READY_WAIT) {
        // BUG.missile-repeat-attack-stall — the repeat's automatic build began
        // while the server's own Reload still holds the forward command. The
        // AC1999 server sends a reload's AttackDone (AttackManager.cpp
        // OnMotionDone) BEFORE the Ready that ends it (WeenieObject.cpp
        // DoForcedStopCompletely), each in its own datagram, and our socket
        // hands each to its own task, so a frame can run between them. Retail
        // cancels a not-ready repeat (UseTime @ 0056c1f0; 1999 PanelUI_Global_Loop
        // @ 0x004f4e10 → 0x004f9530), but its loop drains the network first, so
        // the pair lands together; a cancel here ended the server's repeat after
        // one shot. Hold the bar at 0 until the server's Ready (at most
        // SERVER_READY_WAIT); a player who walks (input forward / back) is
        // still cancelled below.
        this.buildStartTime = this.deps.now();
        this.setPowerBarLevel(0);
      } else {
        // Out of the ready position mid-build (a missile build while moving
        // forward / back): with Repeat Attacks on the attack is cancelled.
        if (this.deps.autoRepeat()) {
          this.deps.sendCancelAttack();
          if (this.repeating) this.endRepeat(this.currentBuildIsAutomatic && this.deps.forwardHeldByServer?.() ? 'ready_wait' : 'not_ready');
        }
        if (!this.attackRequestInProgress) {
          this.hidePowerBar();
        } else {
          this.buildInProgress = false;
          this.buildStartTime = 0;
          this.setPowerBarLevel(0);
        }
      }
    }
    if (this.attackRequestInProgress && !this.buildInProgress && !this.attackServerResponsePending) {
      this.attemptStartBuildingAttack();
    }
  }

  /**
   * HandleAttackDoneEvent @ 0056c500 (the server's AttackDone). Code 0 means
   * the server queued the next swing itself (ACE Player_Melee / Player_
   * Missile repeat at the AttackQueue power), so the client sends nothing
   * unless the slider moved: then it re-sends once at the slider's power,
   * which ACE only enqueues for the next swing. Any other code ends the
   * repeat with AbortAutomaticAttack, CancelAttack included.
   */
  handleAttackDone(errorCode: number): void {
    this.automaticBuildParkedAt = 0;
    // The busy count is released only for an attack it counted.
    if (this.attackInProgress) this.deps.decrementBusyCount?.();
    this.attackInProgress = false;
    this.attackServerResponsePending = false;
    if (this.repeating) {
      this.repeatDoneAt = this.deps.now();
      if (errorCode === 0) this.repeatShots++;
    }
    // BUG.ac1999-melee-never-swings — a refusal while repeating is AbortAutomaticAttack, which
    // sends CancelAttack (EoL @ 0056c500 → 0056ae90 → CM_Combat::Event_CancelAttack; 1999
    // @ 0x004f8bb0 → 0x004f94b0 → 0x004f9530). The AC1999 server refuses a request without
    // touching the repeat it is running (Monster.cpp TryMeleeAttack "too soon"), so without the
    // cancel that repeat went on unseen while this client had stopped.
    if (errorCode !== 0 && this.repeatAttacking) this.abortAutomaticAttack('attack_done_error', errorCode);
    if (!this.attackRequestInProgress && !this.advancedCombatMode && this.deps.autoRepeat() && this.repeatAttacking) {
      const slider = this.deps.sliderPower();
      if (Math.abs(this.requestedAttackPower - slider) > POWER_EPSILON) {
        this.requestedAttackPower = slider;
        this.executeAttack(this.requestedAttackHeight, false);
      }
    }
    if (this.deps.autoRepeat() && this.repeatAttacking) {
      if (!this.attackRequestInProgress) {
        this.startPowerBarBuild();
        this.currentBuildIsAutomatic = true;
        this.automaticBuildBeganAt = this.deps.now();
      }
    } else {
      this.endRepeat('repeat_off');
      this.hidePowerBar();
    }
    if (this.attackRequestInProgress && !this.buildInProgress && !this.attackServerResponsePending) {
      this.attemptStartBuildingAttack();
    }
    if (this.attackWhenResponseReceived) {
      const power = this.attackWhenResponseReceivedPower;
      this.attackWhenResponseReceived = false;
      this.attackWhenResponseReceivedPower = 0;
      this.startAttackRequest();
      this.endAttackRequest(this.requestedAttackHeight, power);
    }
  }

  /**
   * HandleCommenceAttackEvent @ 0056ad20 (offsets via objdump:
   * attackInProgress +0x3c, attackServerResponsePending +0x3d,
   * attackRequestInProgress +0x3e, requestedAttackPower +0x40,
   * latestPowerBarLevel +0x38, buildInProgress +0x30). With no key held the
   * bar opens if undefined and holds at the swing's power, stopping any
   * automatic rebuild until AttackDone. The response stays pending, so a
   * release now queues (attackWhenResponseReceived) instead of swinging.
   * Every CommenceAttack ends with IncrementBusyCount (the Wait cursor until
   * AttackDone), the request-in-progress early-out included.
   *
   * BUG.commence-twice-busy-pin (ours, a named browser-UX exception): both
   * clients increment on every CommenceAttack (end of retail @ 0056ad20, 1999
   * @ 0x004f8dc0) and AttackDone gives back one count behind the one
   * attackInProgress flag (@ 0056c500, 1999 @ 0x004f8bb0), so a second
   * CommenceAttack with no AttackDone between leaves a count nothing ever
   * releases: the hourglass until the session ends. The AC1999 server (and
   * GDLE, the same AttackManager) does send that: a missile repeat's only
   * AttackDone is the one behind its Reload's motion-done (AttackManager.cpp
   * OnMotionDone; CMissileAttackEvent::ShouldNotifyAttackDone is false), while
   * the next CommenceAttack goes out when the charge clock, power + 1 s, runs
   * out (AttackEventData.cpp Update), Reload finished or not. The attack in
   * progress holds one count however often the server commences it.
   */
  handleCommenceAttack(): void {
    if (this.currentBuildIsAutomatic && this.repeatAttacking) this.serverCommencesRepeats = true;
    this.automaticBuildParkedAt = 0;
    if (this.repeating) this.repeatCommenceAt = this.deps.now();
    const counted = this.attackInProgress;
    if (counted && this.repeating) this.repeatRecommences++;
    this.attackInProgress = true;
    this.attackServerResponsePending = true;
    if (!this.attackRequestInProgress) {
      if (this.powerBarMode === 0) this.openPowerBar();
      this.setPowerBarLevel(this.requestedAttackPower);
      this.buildInProgress = false;
      this.buildStartTime = 0;
    }
    if (!counted) this.deps.incrementBusyCount?.();
  }

  /** HandleDefenderNotificationEvent @ 0056c920 / HandleEvasionDefenderNotificationEvent @ 0056c620. */
  noteAttacked(): void {
    this.lastAttackedTime = this.deps.now();
    // Both handlers' tail (0056c620 / 0056c920): in melee or missile mode,
    // with Auto Target on and nothing selected, select the attacker (or the
    // nearest compass item). targetWillinglyLost plays no part here.
    if (this.deps.combatMode() !== null && this.deps.autoTarget() && this.selectedId() === 0) this.autoTarget();
  }

  /**
   * SetCombatMode @ 0056be30, after the mode is set: entering melee or
   * missile swaps the selection for its attack target (the holder of a
   * selected child part; nothing for an NPC, a pack item or anything else
   * not attackable), leaving the player selected alone, then runs
   * AutoTarget when the option is on and no attackable target remains.
   */
  onCombatModeSet(): void {
    this.latchAdvancedCombatMode();
    if (this.deps.combatMode() === null) return;
    const selected = this.selectedId();
    const playerId = this.deps.playerId?.() ?? 0;
    if (selected !== playerId) {
      const t = this.attackTarget();
      // ObjectIsAttackable(0) is true, so an empty attack target clears.
      const attackable = t === 0 || this.deps.isAttackable(t);
      if (!attackable || selected !== t) this.deps.selectObject(attackable ? t : 0);
    }
    if (!this.deps.autoTarget()) return;
    const t = this.attackTarget();
    if (t !== 0 && this.deps.isAttackable(t)) return;
    this.autoTarget();
  }

  private selectedId(): number {
    return this.deps.selectedId ? this.deps.selectedId() : this.deps.getTarget();
  }

  private attackTarget(): number {
    return this.deps.attackTarget ? this.deps.attackTarget() : this.deps.getTarget();
  }

  /** ClientUISystem::OnAction's Escape deselect (and CleanUpGameUI). */
  setSelectionWillinglyLost(): void {
    this.targetWillinglyLost = true;
  }

  /**
   * RecvNotice_SelectionChanged @ 0056bd80, with the new selection (0 for
   * none). Offsets from the binary: attackInProgress +0x3c,
   * attackServerResponsePending +0x3d, attackRequestInProgress +0x3e,
   * repeatAttacking +0x44, targetWillinglyLost +0x46, combatMode +0x1c.
   */
  onSelectionChanged(selectedId: number): void {
    if (this.deps.autoRepeat()
      && (this.attackInProgress || this.powerBarMode === 1)
      && (this.attackServerResponsePending || this.attackRequestInProgress || this.attackInProgress || this.repeatAttacking)) {
      this.deps.sendCancelAttack();
      this.endRepeat('selection');
      if (this.buildInProgress && this.powerBarMode === 1) this.hidePowerBar();
    }
    if (selectedId !== 0) return;
    if (this.targetWillinglyLost) {
      this.targetWillinglyLost = false;
      return;
    }
    if (this.deps.combatMode() !== null && this.deps.autoTarget()) this.autoTarget();
  }

  /** AutoTarget @ 0056bc80: select, never attack. */
  autoTarget(): void {
    const attacker = this.deps.lastAttacker();
    if (attacker !== 0
      && this.deps.now() - this.lastAttackedTime < AUTO_TARGET_LAST_ATTACKER_MAX_INTERVAL
      && this.deps.objectPresent(attacker)) {
      this.deps.selectObject(attacker);
    } else {
      this.deps.selectNextCompassItem();
    }
  }

  /** Leaving combat, dying, teleporting: drop the request and the bar. */
  reset(reason: RepeatEndReason = 'reset'): void {
    this.automaticBuildParkedAt = 0;
    this.attackRequestInProgress = false;
    // Retail clears attackInProgress only in HandleAttackDoneEvent (and
    // ClientCombatSystem::Begin); this reset clears it early, so it releases
    // the busy count with it rather than leave the Wait cursor unpaired.
    if (this.attackInProgress) this.deps.decrementBusyCount?.();
    this.attackInProgress = false;
    this.attackServerResponsePending = false;
    this.attackWhenResponseReceived = false;
    this.attackWhenResponseReceivedPower = 0;
    this.endRepeat(reason);
    this.currentBuildIsAutomatic = false;
    this.hidePowerBar();
  }

  /** ExecuteAttack @ 0056bb70. */
  private executeAttack(height: AttackHeightName, keepPending: boolean): void {
    this.buildInProgress = false;
    this.buildStartTime = 0;
    const target = this.deps.getTarget();
    const attackable = target !== 0 && this.deps.isAttackable(target);
    const mode = this.deps.combatMode();
    if (this.deps.inReadyPosition()) {
      if (attackable && mode) {
        this.deps.sendAttack(mode, target, height, this.requestedAttackPower);
        if (this.deps.autoRepeat()) {
          this.beginRepeat();
          this.repeatTarget = target;
          this.repeatMode = mode;
          this.repeatSentAt = this.deps.now();
        }
        this.attackServerResponsePending = true;
      } else {
        this.deps.showError(NO_TARGET_TEXT);
      }
    } else if (!attackable) {
      this.deps.showError(NO_TARGET_TEXT);
    }
    if (!this.attackServerResponsePending) this.hidePowerBar();
    if (!keepPending) this.attackServerResponsePending = false;
  }

  /** AttemptStartBuildingAttack @ 0056bb00. */
  private attemptStartBuildingAttack(): void {
    if (this.deps.inReadyPosition() && !this.buildInProgress) {
      this.openPowerBar();
      this.startPowerBarBuild();
    }
  }

  /** StartPowerBarBuild @ 0056adb0. */
  private startPowerBarBuild(): void {
    if (this.powerBarMode === 0) this.powerBarMode = this.advancedCombatMode ? 2 : 1;
    this.buildInProgress = true;
    this.buildStartTime = this.deps.now();
    this.setPowerBarLevel(0);
  }

  /**
   * HidePowerBar @ 0056a8b0: PBM_COMBAT sets the meter back to 0.0; any
   * other mode is SendNotice_FinishPowerbar (the floaty bar hides).
   */
  private hidePowerBar(): void {
    this.buildInProgress = false;
    this.buildStartTime = 0;
    if (this.powerBarMode === 1) this.deps.setPowerBarLevel(0);
    else if (this.powerBarMode === 2) this.deps.finishAdvancedPowerBar?.();
    this.latestPowerBarLevel = 0;
    this.powerBarMode = 0;
  }

  /** AbortAutomaticAttack's local half: the repeat ends and a combat build's bar hides. */
  private stopRepeating(reason: RepeatEndReason, error: number | null): void {
    this.endRepeat(reason, error);
    if (this.buildInProgress && this.powerBarMode === 1) this.hidePowerBar();
  }

  /**
   * ClientCombatSystem::RepeatAttackInProgress @ 0056a860: the "Repeat
   * Attacks" option is on and an attack is in progress or the combat power
   * bar is up (powerBarMode == PBM_COMBAT).
   */
  repeatAttackInProgress(): boolean {
    return this.deps.autoRepeat() && (this.attackInProgress || this.powerBarMode === 1);
  }

  /**
   * webac#16 — an attack of ours is still running: the server owes an answer,
   * a swing is in progress, or the repeat goes on. Unlike
   * repeatAttackInProgress (retail's, which a bar left showing keeps true after
   * the repeat ended), a finished or aborted repeat is not pending. The agent
   * tools' "wait, an attack is pending" test: with repeatAttackInProgress a bar
   * parked after the server's silent cancel blocked every new attack.
   */
  attackChainPending(): boolean {
    return this.attackServerResponsePending || this.attackInProgress || this.attackRequestInProgress
      || (this.deps.autoRepeat() && this.repeatAttacking);
  }

  /**
   * ClientCombatSystem::AbortAutomaticAttack @ 0056ae90: with any of
   * attackServerResponsePending / attackRequestInProgress / attackInProgress
   * / repeatAttacking set, send CancelAttack, end the repeat, and hide the
   * power bar when a combat build is running. Otherwise nothing.
   */
  abortAutomaticAttack(reason: RepeatEndReason = 'abort', error: number | null = null): void {
    if (!(this.attackServerResponsePending || this.attackRequestInProgress || this.attackInProgress || this.repeatAttacking)) return;
    this.deps.sendCancelAttack();
    this.stopRepeating(reason, error);
  }

  /**
   * SWEEP1006 jump vs repeat — ClientCombatSystem::CommenceJump @ 0056af90:
   * once charge_jump accepts the jump, with the Repeat Attacks option on it
   * sends CancelAttack and ends the repeat, and the power bar becomes the
   * jump bar (PBM_JUMP, level 0): a combat build stops.
   */
  commenceJump(): void {
    if (this.deps.autoRepeat()) {
      this.deps.sendCancelAttack();
      this.endRepeat('jump');
    }
    // SendNotice_SetPowerbarLevel(powerBarMode, 0.0), then the bar becomes
    // the jump bar (BeginPowerbar(PBM_JUMP), the caller's): no Finish.
    if (this.powerBarMode !== 0) this.setPowerBarLevel(0);
    this.buildInProgress = false;
    this.buildStartTime = 0;
    this.latestPowerBarLevel = 0;
    this.powerBarMode = 0;
  }

  /** SetPowerBarLevel @ 0056a890: SendNotice_SetPowerbarLevel(powerBarMode, level). */
  private setPowerBarLevel(level: number): void {
    if (this.powerBarMode === 2) this.deps.setAdvancedPowerBarLevel?.(level);
    else this.deps.setPowerBarLevel(level);
    this.latestPowerBarLevel = level;
  }
}
