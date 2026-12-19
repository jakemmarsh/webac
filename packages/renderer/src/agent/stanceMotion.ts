/**
 * Whether a character's motion table has an action in a stance (BUG.agent-kit-in-combat-stance, 2026-12-19).
 *
 * A healing kit used on yourself plays SkillHealSelf. The end-of-retail and Dark Majesty human motion table
 * (0x09000001) links it from every stance's ready state; the AC1999 one links it from NonCombat (0x8000003D) only. Used
 * in a combat stance there, the AC1999 server starts the motion (CHealerUseEvent::OnReadyToUse →
 * ExecuteUseAnimation(Motion_SkillHealSelf)), nothing plays, and the use ends in silence when its 15 s timeout runs
 * out (CUseEventData::CheckTimeout → Cancel(0) → UseDone with no error). The agent asks the table, not the era.
 */

/** MotionCommand.SkillHealSelf (ACE MotionCommand.cs; the AC1999 server's Motion_SkillHealSelf). */
export const MOTION_SKILL_HEAL_SELF = 0x1000010e;

interface MotionTableLinks {
  styleDefaults: Map<number, number>;
  links: Map<number, Map<number, unknown>>;
}

/**
 * Does `table` link `motion` (an action: a MotionCommand id) out of `style`'s default state? The lookup the motion
 * interpreter makes for an action from the ready pose: Links[(style << 16) | default substate][motion], else the
 * style's any-substate bucket Links[style << 16][motion]. Inner keys are matched on the low 24 bits (the id without
 * its class byte), as the two eras' tables carry them.
 */
export function styleHasAction(table: MotionTableLinks, style: number, motion: number): boolean {
  const def = table.styleDefaults.get(style >>> 0);
  const has = (outer: number): boolean => {
    const bucket = table.links.get(outer >>> 0);
    if (!bucket) return false;
    for (const key of bucket.keys()) if ((key & 0xffffff) === (motion & 0xffffff)) return true;
    return false;
  };
  const s = (style & 0xffff) << 16;
  return (def !== undefined && has((s | (def & 0xffff)) >>> 0)) || has(s >>> 0);
}
