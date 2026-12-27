/**
 * What the server's chat lines say of a cast: shared by the agent's cast reply (AgentApi.castOnce) and the
 * `bolt_no_effect` telemetry (telemetry/BoltOutcomeReporter.ts), so both read a line the same way.
 */

/** A cast's outcome among its reply lines (AgentApi.castOnce waits for one): it landed, fizzled, was refused or resisted, did damage, restored or drained a vital, or the target died. */
export const CAST_OUTCOME = /you cast|fizzle|do not have|don't have|don't know that spell|can't|cannot|not enough|unable|refuse|too busy|out of range|resists?|you fail to affect|invalid target|you are not|your spell|\bpoints? with\b|\byou (?:restore|drain) [\d,]+ points? of\b|hit the environment|you've earned [\d,]+ experience/i;
/** Your bolt got to its target: its damage line, or the target's resist (ACE SpellProjectile.OnCollideObject, WorldObject_Magic TryResistSpell). */
export const BOLT_REACHED = /\bpoints? with\b|resists your spell/i;
/** A combat line about something hitting (or missing) you: "Drudge Servant stabs your lower arm for 11 points…",
 *  "Critical hit! Lich scorches you for 30 points with Flame Bolt II.", "You evaded Drudge Servant!", "You resist the spell
 *  cast by Lich". */
export const incomingCombat = (line: string): boolean => {
  // After retail's prefixes (CombatDialog: "Critical hit!", "Sneak Attack!", …), your own lines start "You …".
  const l = line.replace(/^(?:[A-Z][\w ]*! )+/, '');
  return /^you (?:evaded|resist(?:ed)?)\b/i.test(l) || (!/^you\b/i.test(l) && /\byour?\b/i.test(l) && /\bfor [\d,]+ points?\b/i.test(l));
};
/**
 * Somebody else took your mana: "Tumerok Priest casts Mana Drain Other V and drains 40 points of your mana." (ACE
 * WorldObject_Magic.cs, the GDL family's SpellcastingManager.cpp), "You lose 40 points of mana due to Tumerok Priest
 * casting Drain Mana Other V on you". Your mana falling beside one is no sign that your own cast went off.
 */
export const MANA_DRAINED = /\bdrains? [\d,]+ points? of your mana\b|^you lose [\d,]+ points? of mana due to .+ casting .+ on you\b/i;
/**
 * The components a cast used up (ACE and ClassicACE Spell.GetConsumeString, the GDL family's SpellcastingManager.cpp).
 * ACE burns them in DoCastSpell_Inner, right before it makes the bolt; which ones burn is a roll, so none is no sign.
 */
export const COMPONENTS_BURNED = /^the spell consumed the following components\b/i;
