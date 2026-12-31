/**
 * What the server's chat lines say of a cast: shared by the agent's cast reply (AgentApi.castOnce) and the
 * `bolt_no_effect` telemetry (telemetry/BoltOutcomeReporter.ts), so both read a line the same way.
 */

/** A cast's outcome among its reply lines (AgentApi.castOnce waits for one): it landed, fizzled, was refused or resisted, did damage, restored or drained a vital, or the target died.
 *  A transfer's own line is "You gain 40 points of health due to casting Drain Health Other II on Drudge Skulker" (every server:
 *  ACE WorldObject_Magic.cs HandleCastSpell_Transfer, the GDL family's and the AC1999 server's SpellcastingManager.cpp); the one cast at you names its
 *  caster before "casting". */
export const CAST_OUTCOME = /you (?:quick)?cast|\bfailed to cast\b|fizzle|do not have|don't have|don't know that spell|can't|cannot|not enough|unable|refuse|too busy|out of range|resists?|you fail to affect|invalid target|you are not|your spell|\bpoints? with\b|\byou (?:restore|drain) [\d,]+ points? of\b|^you (?:gain|lose) [\d,]+ points? of \w+ due to (?:quick)?casting\b|hit the environment|you've earned [\d,]+ experience/i;
/**
 * A cast line in ClassicACE's words put in everyone's: "You quickcast extended Imperil Other I on X." names the metaspell
 * before the spell (WorldObject_Magic.CreateEnchantment), and a buff something else on the target keeps off "is blocked by"
 * it, where ACE says surpassed. Any other line comes back as it was.
 */
export const plainCastLine = (line: string): string => line
  .replace(/\b(?:quick)?cast(s|ing)?\b (?:(?:delayed|extended|enchained|maximized|empowered) )*/, 'cast$1 ')
  .replace(/, but it is blocked by (?=[^,]+$)/i, ', but it is surpassed by ');
/**
 * The items a server line names. ClassicACE's lines put an item's material before its name ("You cast Impenetrability V on
 * Silver Breastplate.", "Your Silver Breastplate is out of Mana.": WorldObject.NameWithMaterial), which the item's own name
 * lacks; every other server says the name alone. So with no item of the whole name, those whose name ends it
 * (BUG.classicace-material-names).
 */
export function itemsNamed<T extends { name: string }>(said: string, items: readonly T[]): T[] {
  const s = said.trim().toLowerCase();
  const exact = items.filter((i) => i.name.toLowerCase() === s);
  return exact.length ? exact : items.filter((i) => i.name !== '' && s.endsWith(` ${i.name.toLowerCase()}`));
}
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
