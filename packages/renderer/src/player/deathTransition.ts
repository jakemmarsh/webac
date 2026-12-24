/**
 * RECON.death-flow-behavioral-tests — the edge main.ts's checkPlayerDeath
 * acts on. ACE is authoritative for death (Player_Death.cs): it drops
 * Health to 0 (PlayerKilled + VictimNotification), teleports the player to
 * the lifestone and restores the vitals (75% of max, Player_Death.cs
 * TeleportOnDeath / SetMinimumVitae). The client only follows Health:
 *  - alive → Health <= 0: 'died' (mark dead, stop auto-attack, drop the
 *    target chain and pending casts; no local "You have died!" line,
 *    FAITHFUL.264);
 *  - dead → Health > 0: 'revived' (the death animation state ends).
 */
export type DeathTransition = 'died' | 'revived' | null;

export function deathTransition(wasDead: boolean, isDeadNow: boolean): DeathTransition {
  if (!wasDead && isDeadNow) return 'died';
  if (wasDead && !isDeadNow) return 'revived';
  return null;
}

/**
 * The death state main.ts keeps between frames. BUG.death-state-survives-relog: a session that ended while
 * dead (a logout or a dropped connection before the vitals came back) left it set, so the next login read
 * "restored to life" at its first frame, and a character already at 0 health was never marked dead.
 */
export class PlayerDeathState {
  dead = false;

  /** Once a frame: the edge since the last one. */
  step(isDeadNow: boolean): DeathTransition {
    const edge = deathTransition(this.dead, isDeadNow);
    this.dead = isDeadNow;
    return edge;
  }

  /** The world session is over: the next one starts alive. */
  endSession(): void { this.dead = false; }
}
