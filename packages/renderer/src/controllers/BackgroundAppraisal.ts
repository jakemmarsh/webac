/**
 * BUG.ac1999-auto-turn-to-mobs (webac#20): whether the client may appraise something on its own, a
 * look the player did not ask for (the agent API's level looks at a monster coming at you, Mag-Tools'
 * "my kill?" corpse check, UtilityBelt's nametag assessor, a routine's door ID).
 *
 * The AC1999 server turns the appraiser to face what they appraised: CClientEvents::Identify →
 * TurnToAppraiseTarget (reference/ac1999/Server/Source/ClientEvents.cpp) sends a TurnToObject toward
 * the target's top-level object in the world, as 1999 retail did until the 2002-07 Repercussions patch
 * ("Characters no longer turn towards a target when they try to Appraise it"). It skips your own
 * inventory and gear, and turns nothing while you are busy. So every background look at a monster
 * turned the player toward it, and a running player stopped to turn (webac#20). The 1999 client never
 * appraised on its own: CM_Item::Event_Appraise @ 0x005adca0 is reached only from ExaminePanel::
 * ExamineObject @ 0x005096d0 (the player's examine, or a new selection while the panel examines) and
 * the panel's release paths (ExamineSpell, @ 0x00509650), which send no object; the FellowPanel's
 * appraisal of a fellow follows the player's click on its row. None of those pass through here.
 *
 * End of retail and Dark Majesty (ACE / GDLE) turn nothing, but ACE keeps ONE appraisal target per
 * player (Player.HandleActionIdentifyObject: RequestedAppraisalTarget / CurrentAppraisalTarget): a
 * background look while the Examine window is open takes it, so the window's next re-appraisal
 * (gmExaminationUI::UseTime @ 004ab530) rolls Assess again and can come back failed, then rate-limited
 * for 5 s. While that window is open, background looks wait.
 *
 * Objects you carry, wear, have open (a corpse you loot: you stand at it) or are buying stay allowed
 * in every era: the server turns nothing for them, or you already face them.
 */
import { type TargetLocations } from '@ac/shared';

export interface BackgroundAppraisalContext {
  selfGuid: number | null;
  where: TargetLocations;
  /** The era's server turns the appraiser toward a world object (EraWorldRules.appraisalTurnsAppraiser). */
  turnsAppraiser: boolean;
  /** The player's own Examine window is up (it holds the server's one appraisal target). */
  examineOpen: boolean;
}

/** 'send', or why the look is not sent. */
export type BackgroundAppraisalVerdict = 'send' | 'turns-player' | 'examine-open';

export function backgroundAppraisalVerdict(guid: number, ctx: BackgroundAppraisalContext): BackgroundAppraisalVerdict {
  const g = guid >>> 0;
  const { where } = ctx;
  if (ctx.selfGuid !== null && g === ctx.selfGuid >>> 0) return 'send';
  if (where.inPack(g) || where.worn(g) || where.inOpenContainer(g) || where.forSale?.(g)) return 'send';
  // Not known anywhere: the send path's own resolve gate drops it (sendIdentifyAction).
  if (!where.inWorld(g)) return 'send';
  if (ctx.turnsAppraiser) return 'turns-player';
  if (ctx.examineOpen) return 'examine-open';
  return 'send';
}

/**
 * BUG.nametag-assess-burst (playwebac.com 2026-12-05 19:23:29Z, Frostcull ACE, trace d93553dd6cb16f3b): the one
 * pace every background (quiet) appraisal goes through: UB's nametags, the agent's level looks, Mag-Tools' corpse
 * checks, VTank's loot evaluation, routines, the automation's pack scans. Before this, each caller sent its
 * IdentifyObjects at once: arriving among a crowd sent one per nametag in a single 250 ms tick, and the outgoing pacer
 * held 160 of them (pacedTop f7b1:00c8) beside the player's own movement.
 *
 * Paced as UtilityBelt's own Assessor, which UB's nametags queue into (UB Tools/Nametags.cs TryAssess →
 * `UtilityBeltPlugin.Instance.Assessor.Queue(id)`; UB Tools/Assessor.cs, https://gitlab.com/utilitybelt/utilitybelt,
 * read 2026-12-05): `Queue` adds an id once (`IdentQueue.Contains`), and `Core_RenderFrame` sends one per frame, at
 * least `assessDelay = 75` ms apart, while fewer than 4 are on the wire ("limit to 4 idents on the wire at any time",
 * `IdentSent.Count < 4`). An id stays on the wire until its appraisal arrives (`IdentSent.Remove` in the 0xC9
 * handler) or its 5000 ms deadline passes. Ours, where UB differs:
 * - Nearest first, not first queued (a crowd's nearest tags fill in first; carried items count as distance 0).
 * - No resend at the deadline (UB resent every 1.5 s, up to 10 times): ACE answers every IdentifyObject, even for an
 *   object it cannot find (Player.HandleActionIdentifyObject), and a resend of the same id within 5 s comes back
 *   "failed" from its rate limit anyway. Each caller keeps its own retry (NametagAssessQueue: 10 tries, 5 s apart).
 *   A lapsed send only frees its slot.
 * - Nothing goes while the outgoing pacer holds sends (`outgoingBusy`): a background look never waits in front of
 *   the player's own actions. At ≤ 13 a second it never fills the pacer itself (100 / s, burst 150; SendPacer.ts).
 *
 * The player's own appraisals (the Examine window, a click, E, the window's 0.75 s re-appraisal, the 1999
 * FellowPanel's row click) never come here: they go at once (sendIdentifyAction), and one for an object queued here
 * takes it out of the queue (`forget`).
 */
export const BACKGROUND_APPRAISAL_GAP_MS = 75;
export const BACKGROUND_APPRAISAL_MAX_OUTSTANDING = 4;
export const BACKGROUND_APPRAISAL_TIMEOUT_MS = 5000;

export interface BackgroundAppraisalQueueHost {
  /** Send the quiet IdentifyObject now; false when it was not sent (the object no longer resolves). */
  send(guid: number): boolean;
  /** The outgoing pacer is holding sends: wait. */
  outgoingBusy?(): boolean;
}

export class BackgroundAppraisalQueue {
  /** guid → [distance, order queued]. */
  private readonly waiting = new Map<number, { dist: number; seq: number }>();
  /** guid → deadline (ms). */
  private readonly onWire = new Map<number, number>();
  private nextAt = -Infinity;
  private seq = 0;

  constructor(private readonly host: BackgroundAppraisalQueueHost) {}

  /** Queue a quiet appraisal (once per object; a nearer distance moves it up). */
  request(guid: number, dist = 0): void {
    const g = guid >>> 0;
    const d = Number.isFinite(dist) && dist >= 0 ? dist : Number.MAX_VALUE;
    const w = this.waiting.get(g);
    if (w) { if (d < w.dist) w.dist = d; return; }
    this.waiting.set(g, { dist: d, seq: this.seq++ });
  }

  /** The object's appraisal arrived: its slot is free. */
  answered(guid: number): void { this.onWire.delete(guid >>> 0); }

  /** The player examined it themselves (sent at once): drop the queued look. */
  forget(guid: number): void { this.waiting.delete(guid >>> 0); }

  isQueued(guid: number): boolean { return this.waiting.has(guid >>> 0); }
  get queued(): number { return this.waiting.size; }
  get outstanding(): number { return this.onWire.size; }

  clear(): void { this.waiting.clear(); this.onWire.clear(); this.nextAt = -Infinity; }

  /** Once a frame: send at most one, when the gap, the wire and the pacer allow. Returns the guid sent, or null. */
  pump(now: number): number | null {
    for (const [g, deadline] of this.onWire) if (now >= deadline) this.onWire.delete(g);
    if (this.waiting.size === 0 || now < this.nextAt || this.onWire.size >= BACKGROUND_APPRAISAL_MAX_OUTSTANDING) return null;
    if (this.host.outgoingBusy?.()) return null;
    // Nearest first; the earlier queued on a tie. Objects that no longer resolve are dropped and the next tried.
    while (this.waiting.size) {
      let best: number | null = null;
      let bw: { dist: number; seq: number } | null = null;
      for (const [g, w] of this.waiting) if (!bw || w.dist < bw.dist || (w.dist === bw.dist && w.seq < bw.seq)) { best = g; bw = w; }
      this.waiting.delete(best!);
      if (!this.host.send(best!)) continue;
      this.onWire.set(best!, now + BACKGROUND_APPRAISAL_TIMEOUT_MS);
      this.nextAt = now + BACKGROUND_APPRAISAL_GAP_MS;
      return best!;
    }
    return null;
  }
}
