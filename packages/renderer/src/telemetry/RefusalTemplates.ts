/**
 * TELEMETRY.refusal-name-keying — a refusal's code comes from its TEMPLATE, never from the names
 * substituted into it, and the event carries enough context to tell a legitimate refusal from a
 * bug (TELEMETRY.refusal-context).
 *
 * Production's first day (2026-10-23) showed one code per item: "Using the Scroll of Shock Arc IV",
 * "You must remove your Tunic to wear that", "The Leather Leggings is already being worn" and the
 * ACE transient "You must remove your Breeches to wield Pants" each made a new `c:` / `t:` code,
 * because the reporter's name scrub only knew 3D objects (not pack or worn items) and a client line
 * built from a template was hashed after substitution. Two fixes, both here:
 *
 * 1. `matchClientTemplate`: a line the client built from one of its own templates (the era's text
 *    tables: ServerSaysAttemptFailed's verb lines, AutoWearIsLegal's, ItemHolder::UseObject's for
 *    both eras, the client notices) is replaced by that template with '_' in each %s slot, whatever
 *    the name was. Text after the template's last literal (an attempt-failed suffix) is kept.
 * 2. `knownObjectNames` (main.ts's scrub): the names of every object the client knows, the pack and
 *    the paperdoll included, so a server line (a transient, a WeenieErrorWithString value, a GDLE
 *    text) loses them too.
 *
 * Context (`RefusalDetail`): the "one item at a time" lock carries the pending request's kind and
 * age; a cast refusal carries the spell's target type and where the selection is (and, with
 * nothing selected, what was selected last and how long ago it went). Closed tokens and numbers
 * only: no names, no guids.
 *
 * OBS.refusal-target-templates (2026-11-25, production trace 99a0e959553ab107): the use-on-target refusals
 * (input/TargetCompatible.ts, the era's EraClientRules.useWithTargetText) were in no template list, so every item
 * pair made its own text and code ("Cannot use the _ with the _s" c:583ea42c beside c:385916d7; "Cannot use the
 * Healing _ with the Pyreals" kept item words). Every era's table is now spread in (CLIENT_REFUSAL_LINE_TEMPLATES),
 * with the sweep's other spew refusals built from a %s template: both eras' placement lines (PlacementText,
 * _IsContainerLegal, the 1999 legality head, AcceptDragObject's, AttemptPlaceIn3D's), the auto-wield's "You cannot
 * wield more %s" and cannot-unwield form, the shortcut bar's two named refusals and the examine window's
 * "Only %hs can change the inscription" (a player's name). The added templates match whole lines only.
 */
import {
  ATTEMPT_FAILED_VERB, InventoryRequest, buildRefusalVocabulary, scrubToVocabulary,
  SERVER_REFUSAL_TEMPLATES, BASE_REFUSAL_VOCABULARY_SOURCES, type RefusalVocabulary, type ScrubResult,
  AUTOWIELD_CANNOT_WIELD_MORE, AUTOWIELD_MOVING_TO_BACKPACK, AUTOWIELD_CANNOT_UNWIELD_SUFFIX,
  getObjectName,
} from '@ac/shared';
import { ERA_PROFILES } from '../era/EraProfiles.js';
import { eraClientRules } from '../era/EraFeatures.js';
import {
  AC1999_CONTAINER_LEGAL_STRINGS, AC1999_PLACEMENT_TEXT, CONTAINER_LEGAL_STRINGS, ITEM_LIST_DROP_STRINGS, TOO_BIG_TO_MERGE_1999,
} from '../inventory/ItemHolderPlacement.js';
import { PLACE_IN_3D_STRINGS } from '../inventory/AttemptPlaceIn3D.js';
import { shortcutDuplicateText, shortcutIneligibleText } from '../network/itemShortcutRestore.js';
import { INSCRIPTION_STRINGS } from '../ui/examine/ExaminationWindow.js';
import { BOOK_NOTICE_TEMPLATES } from '../ui/BookModel.js';
import { PAPERDOLL_STRINGS } from '../inventory/PaperdollDragObject.js';
import {
  EOR_USE_OBJECT_RULES, AC1999_USE_OBJECT_RULES, USE_STATUS_TEMPLATES, USE_TARGET_PROMPT_TEMPLATE, type UseObjectRules,
} from '../input/UseObject.js';
import { CLIENT_NOTICES } from '../ui/ClientNotices.js';
import { TRADE_NOTICE_TEMPLATES } from '../ui/SecureTradePanel.js';
import { VENDOR_NOTICE_TEMPLATES } from '../ui/VendorSellDrag.js';
import { SLUMLORD_SPLIT_NOTICE_TEMPLATE } from '../ui/SlumlordPanel.js';
import { SALVAGE_ADDING_CONTENTS_TEMPLATE } from '../ui/SalvagePanel.js';
import { EOR_ENCUMBRANCE_NOTICE, AC1999_ENCUMBRANCE_NOTICE } from '../ui/EncumbranceNotice.js';
import { PORTAL_SPACE_NOTICE } from '../effects/PortalSpaceModel.js';
import { portalStormPresentation } from '../network/portalStormEvents.js';
import { AC1999_FELLOWSHIP_NAME_TEMPLATES, AC1999_FELLOWSHIP_TEXT } from '../ui/FellowshipPanelActions.js';
import { AC1999_ALLEGIANCE_BREAK_TEXT } from '../ui/AllegiancePanelFlow.js';
import { SOCIAL_REFUSAL_LINES_1999, socialRefusalNameTemplates } from '../ui/SocialRefusalLines1999.js';

/** A printf slot as the client's literals write them (%s, %hs, %ls). */
const SLOT = /%[hl]?s/;
const SLOT_G = /%[hl]?s/g;
const escapeRe = (p: string): string => p.replace(/[.*+?^$()|[\]\\{}]/g, '\\$&');

/** The UseObject rules' name templates (and hints) of one era. */
function useRuleTemplates(rules: UseObjectRules): string[] {
  return [rules.mustWield, rules.door, rules.dove, rules.chatHint, rules.combatAttackHint, rules.combatAffectHint]
    .filter((t): t is string => typeof t === 'string');
}

/**
 * ItemHolder::UseObject's hints that are not refusals: the peace-mode "To attack %s, click on the
 * dove icon first" (EoL .rdata 0x7e2aa0) and the 1999 client's chat / attack-button / Cast-button
 * hints (ItemHolder_UseObject @ 0x004e5ee0, Box3D_FoundObject @ 0x59f450), read from each era's
 * UseObjectRules table.
 */
export const USE_HINT_TEMPLATES: readonly string[] = Object.freeze([...new Set(
  [EOR_USE_OBJECT_RULES, AC1999_USE_OBJECT_RULES].flatMap((r) =>
    [r.dove, r.chatHint, r.combatAttackHint, r.combatAffectHint].filter((t): t is string => typeof t === 'string')),
)]);

const templateLine = (t: string): RegExp => new RegExp('^' + t.split(SLOT).map(escapeRe).join('.+') + '$');
const USE_HINT_LINES: readonly RegExp[] = USE_HINT_TEMPLATES.map(templateLine);

/** A spew line that is one of the eras' UseObject hints ("To attack Drudge Sneak, click on the dove icon first"). */
export function isUseHintNotice(text: string): boolean {
  const t = text.trim();
  return USE_HINT_LINES.some((re) => re.test(t));
}

/**
 * Prompts, not refusals: the client's target-mode prompt (UseObject.ts USE_TARGET_PROMPT_TEMPLATE, both eras;
 * production reported "Choose a target for the _" on 2026-10-23).
 */
export const TARGET_PROMPT_TEMPLATES: readonly string[] = Object.freeze([
  USE_TARGET_PROMPT_TEMPLATE,
  // The 1999 fellowship / allegiance click-a-character prompts (FellowPanel_ListenToMessage @ 0x00535770,
  // AllegPanel_ListenToMessage @ 0x00530a70; BUG.ac1999-fellowship-refusal-wording).
  ...Object.values(AC1999_FELLOWSHIP_TEXT.targetMode ?? {}),
  AC1999_ALLEGIANCE_BREAK_TEXT.patronOrVassal, AC1999_ALLEGIANCE_BREAK_TEXT.patron, AC1999_ALLEGIANCE_BREAK_TEXT.vassal,
]);
const TARGET_PROMPT_LINES: readonly RegExp[] = TARGET_PROMPT_TEMPLATES.map(templateLine);

/** A line that is a target-mode prompt ("Choose a target for the Healing Kit"). */
export function isTargetPromptNotice(text: string): boolean {
  const t = text.trim();
  return TARGET_PROMPT_LINES.some((re) => re.test(t));
}

/**
 * TELEMETRY.refusal-client-notice-sweep — the client's own spew (0x1a) lines that report something going ahead or
 * a state change, not a refusal, read from the modules that print them so the text can't drift. Production
 * reported "Trading contents of _" (c:b276169a, Dark Majesty, 2026-10-25) as a refusal: a pack added to a trade.
 * - the ClientNotices catalogue's status entries (ClientNotice.status: AutoRun ON / OFF @ 006b4850, "Casting %hs"
 *   @ 00567c30, "Action interrupted" (Escape while moving, AddTextToScroll 0x1a, decomp :347508), the portal storm's
 *   stages, the streamed-DAT warning);
 * - gmSecureTradeUI: "Trading contents of %s" (.rdata 0x7b7408), "Splitting the %s before trading them" (0x7b7480);
 * - gmVendorUI: "Removing %s from shopping list" (HandleMousePresses @ 004c40d0), "Selling contents of %s"
 *   (AddItem @ 004c14b0), "Splitting the %s before selling them" (AcceptDragObject @ 004c4f00);
 * - the slumlord panel's "Splitting the %s before adding to housing panel" (.rdata 0x7b6bf0);
 * - gmSalvageUI::_AddContainedItems @ 004cb4f0 "Adding contents of %s" (.rdata 0x7b7b10);
 * - the 1999 put's "Too big to merge. Putting in %s." (ItemHolder_AttemptPlaceInContainer @ 0x4e55b0: the put
 *   still goes out);
 * - the encumbrance notices of both eras (CPlayerSystem::OnLoadChanged @ 0055f510, decomp :343068 / :343078; the
 *   1999 PanelUI_Global_Loop @ 0x004f4e10): the load crossed a threshold, nothing was refused;
 * - portal space's "In Portal Space - Please Wait..." and the portal storm's teleport line.
 * Real refusals ("You can't …", "Cannot split the stack to trade it", "You must split the stack before trading it.")
 * are not here and stay reported.
 */
export const SPEW_STATUS_TEMPLATES: readonly string[] = Object.freeze([...new Set([
  ...Object.values(CLIENT_NOTICES).filter((n) => n.status && n.sink === 'spew').map((n) => n.text),
  ...Object.values(TRADE_NOTICE_TEMPLATES),
  ...Object.values(VENDOR_NOTICE_TEMPLATES),
  SLUMLORD_SPLIT_NOTICE_TEMPLATE,
  SALVAGE_ADDING_CONTENTS_TEMPLATE,
  TOO_BIG_TO_MERGE_1999,
  ...[EOR_ENCUMBRANCE_NOTICE, AC1999_ENCUMBRANCE_NOTICE].flatMap((r) => [r.encumbered, r.severe]),
  PORTAL_SPACE_NOTICE,
  // The player called off a 1999 Break (0x0052db90): nothing was refused.
  AC1999_ALLEGIANCE_BREAK_TEXT.cancelled,
  ...(['brewing', 'imminent', 'storm', 'subsided'] as const).map((k) => portalStormPresentation(k).text),
])]);
const SPEW_STATUS_LINES: readonly RegExp[] = SPEW_STATUS_TEMPLATES.map(templateLine);

/** A spew line that is one of the client's status notices (SPEW_STATUS_TEMPLATES), not a refusal. */
export function isSpewStatusNotice(text: string): boolean {
  const t = text.trim();
  return SPEW_STATUS_LINES.some((re) => re.test(t));
}

/**
 * TELEMETRY.refusal-name-safety — server lines that are notices, not refusals, though their wording has a
 * refusal's words ("permission", "does not", "don't"): the whole loot-consent family, read from the servers'
 * own senders (%s = a player's name; production 2026-10-23 logged eight players' names from these, some of
 * them two words, "Ming Masun does not have permission to loot your kills."):
 * - ACE / ClassicACE Entity/Fellowship.cs (the fellowship's loot sharing): 171 / 174 grant, 301 / 325 "no
 *   longer", 335 / 366 "lost permission", 336 / 367 "does not have permission to loot your kills" (also the
 *   answer to the consent-list query).
 * - ACE WorldObjects/Player_Death.cs (/consent, /permit: 750-892): grant, already, always, revoke, the
 *   list ("You have permissions to loot a corpse from these players:" and one name a line), the empty
 *   list ("You do not have permission to loot anyone's corpse."), clear, remove. ClassicACE the same.
 * - GDLE (ClassicDereth / Seedsow Player.cpp 4513-4558, /consent): list, remove, clear.
 * tests/verify-refusal-name-safety.ts scans those sources (when present) for every consent line and checks
 * each is here or a real refusal ("You do not have permission to loot that corpse!" stays a refusal;
 * "%s is not accepting corpse looting permissions from other players." stays one too, name scrubbed).
 */
export const SERVER_TEXT_NOTICE_TEMPLATES: readonly string[] = Object.freeze([
  // Fellowship.cs
  '%s has given you permission to loot his or her kills.',
  "You no longer have permission to loot anyone else's kills.",
  'You have lost permission to loot the kills of %s.',
  '%s does not have permission to loot your kills.',
  // Player_Death.cs
  'You already have permission to loot your corpse.',
  '%s already has permission to loot your corpse.',
  '%s has given you permission to loot one of his or her corpses. This permission will last one hour.',
  'You have given permission to %s to loot one of your corpses. This permission will last one hour.',
  'You always have permission to loot your corpse.',
  "%s doesn't have permission to loot your corpse.",
  '%s has revoked permission to loot one of his or her corpses.',
  "%s's permission to loot your corpse has been revoked.",
  "You do not have permission to loot anyone's corpse.",
  'You have permissions to loot a corpse from these players:%s',
  'You have cleared your consent list. Players will have to permit you again to allow you access to their corpse.',
  "You don't have permission to loot %s's corpse.",
  "You have removed your permissions to loot %s's corpse.",
  // GDLE Player.cpp
  'You have corpse looting permission from:%s',
  "You don't have corpse looting permission from %s.",
  'You have removed the corpse looting permission of %s.',
  "You don't have any corpse consent to clear!",
  // TELEMETRY.refusal-trade-notices — the trade's progress transients (0x02EB), ACE WorldObjects/Player_Trade.cs:
  // HandleActionAcceptTrade 204 (to you) / 212 (to the partner, your name), both accepted 229-230. ClassicACE the
  // same. "Trade confirmation failed..." (HandleActionDeclineTrade 314 / 321) stays a refusal: ACE also sends it
  // when FinalizeTrade's inventory check fails (VerifyTrade_Inventory), as are the busy / encumbered / pack-space
  // lines (353-354, 421-422) and "You cannot trade that!" (142).
  'You have accepted the offer',
  '%s has accepted the offer',
  'The items are being traded',
]);
/**
 * TELEMETRY.refusal-server-notice-sweep (2026-10-27) — the servers' success and state lines that reach the refusal
 * path: a transient (every transient counts as a refusal unless it is a known notice) or a plain line in a refusal's
 * wording. Production logged ACE's "You have learned a new spell." as t:c082a2d0 2156 times in 42 h from one
 * end-of-retail server. Found by sweeping every GameEventCommunicationTransientString / SendTransientError /
 * GameMessageSystemChat literal in ACE.Server and ClassicACE, and every SendText / SendTextToOverlay literal in
 * GDLE (ClassicDereth, Seedsow) and the AC1999 server, through isServerTextRefusal:
 * - ACE Player_Spells.cs:84 (ClassicACE :94): a spell added to the spellbook without the "You learn the %s spell."
 *   chat line (a quest or an NPC handing it over).
 * - ACE Player_Character.cs:358 (ClassicACE :380), GDLE ClassicDereth Player.cpp:3556 and the AC1999 server's
 *   Player.cpp:3530 (SendTextToOverlay, the 1999 OverlayText 0x02EB): a title was added.
 * - ACE Player_Skills.cs:481 / 483 (ClassicACE 544 / 546, SendTransientError): skill credits awarded.
 * - ACE PlayerCommands.cs:172 (ClassicACE :230): /fixcast cleared a stuck cast.
 * - ACE Player.cs:818 SendUngagNotice (Player_Tick.cs:607; ClassicACE Player.cs:1063): a gag ran out. Its WeenieError
 *   twins 0x581-0x583 are notices already (RefusalReporter NOT_REFUSAL_CODES); the gag itself ("Your chat
 *   privileges have been suspended.", Player.cs:812) stays reported, as 0x57F / 0x580 do.
 * - GDLE ClassicDereth ManaStone.cpp:186 / Seedsow Player.cpp:1280 and Seedsow Player.cpp:1320: what a mana stone
 *   that just gave its mana left uncharged (plain LTT_DEFAULT lines, caught by REFUSAL_TEXT's "you need"). ACE folds
 *   the same words into its "The Mana Stone gives …" line (ManaStone.cs:178), which never matched.
 * Every other swept line is a refusal and stays reported ("You are out of ammunition!", "You are too encumbered to
 * carry that!", "Trade confirmation failed...", "You have used this item too recently", "_ is already at full
 * stamina!" …). These lines never leave the page, so their words are not added to the refusal vocabulary.
 */
export const SERVER_STATUS_NOTICE_TEMPLATES: readonly string[] = Object.freeze([
  'You have learned a new spell.',
  'You have been granted a new title.',
  'You have been awarded %s additional skill credits.',
  'You have been awarded an additional skill credit.',
  'Fixed casting state',
  'Your chat privileges have been restored.',
  'You need %s more mana to fully charge your items.',
  'You need %s more mana to fully charge the %s.',
]);

/** Whole-line, across newlines (the consent list is one message, a name a line); a trailing slot may be empty. */
const noticeLine = (t: string): RegExp => new RegExp('^' + t.split('%s').map(escapeRe).join('[\\s\\S]*') + '\\s*$');
const SERVER_TEXT_NOTICE_LINES: readonly RegExp[] = [...SERVER_TEXT_NOTICE_TEMPLATES, ...SERVER_STATUS_NOTICE_TEMPLATES].map(noticeLine);

/** A server line that is a known notice (SERVER_TEXT_NOTICE_TEMPLATES, SERVER_STATUS_NOTICE_TEMPLATES) or a target-mode prompt. */
export function isServerTextNotice(text: string): boolean {
  const t = text.trim();
  return SERVER_TEXT_NOTICE_LINES.some((re) => re.test(t)) || isTargetPromptNotice(t);
}

/**
 * The 1999 "full" lines whose wording swallows other messages: "%s is full" / "The %s is full" (the 1999
 * AttemptPlaceInContainerIsLegal) would turn the server's "Your Fellowship is full" (WeenieError FellowshipFull,
 * every era) into "_ is full", and GDLE / the AC1999 server's "The access list is full" / "The storage access list is
 * full" (ClientEvents.cpp) into "The _ is full". Left out: the 1999 container is a known object, so the reporter's
 * name scrub (knownObjectNames) still takes its name.
 */
const SERVER_LOOKALIKE_CLIENT_TEMPLATES: ReadonlySet<string> = new Set([AC1999_PLACEMENT_TEXT.playerItems, AC1999_PLACEMENT_TEXT.items]);

/**
 * OBS.refusal-target-templates (2026-11-25, trace 99a0e959553ab107) — the client's spew refusals built from a %s
 * template that no other table here covered, read from the modules that print them:
 * - ItemHolder::TargetCompatibleWithObject @ 00587520 / the 1999 0x004e6630 (input/TargetCompatible.ts): every
 *   era's EraClientRules.useWithTargetText ("Cannot use the %s with the %s", "Cannot use the %s on yourself", the
 *   ownership / wield / trade lines; the 1999 ones end in a full stop);
 * - every era's PlacementText (the "full" lines, IsItemLegal's stuck / wielded / holds-containers lines), end of
 *   retail's _IsContainerLegal (CONTAINER_LEGAL_STRINGS), the 1999 legality head (AC1999_CONTAINER_LEGAL_STRINGS),
 *   AcceptDragObject's (ITEM_LIST_DROP_STRINGS) and AttemptPlaceIn3D's (PLACE_IN_3D_STRINGS) lines;
 * - AutoWield's "You cannot wield more %s" and its "Moving %s to your backpack - cannot unwield the %s" failure;
 * - gmToolbarUI::CreateShortcutToItem's "You cannot make a shortcut to the %s" / "There is already a shortcut to the %s";
 * - ItemExamineUI::HandleInscriptionMousePresses @ 004ac230's "Only %hs can change the inscription" (the scribe's name);
 * - OBS.refusal-template-sweep-2 (2026-11-26, production c:a143a3cb "Only _ of _ can change this page"): the book's two
 *   named spew notices (ui/BookModel.ts BOOK_NOTICE_TEMPLATES): ListenToElementMessage @ 004bba10's "Only %s can change
 *   this page" (the page's author) and SetCurPage @ 004bb570's "The %s is already open to a blank page" (the book).
 * Not added (no spew refusal): dialogs (train-skill / spell-delete / character-delete confirms), button faces and
 * tooltips (the 1999 Cast button), the book's page menu rows (menuAuthorFormat), chat lines (fellowship, salvage results, Turbine chat's
 * "Failed to send text to channel: %s", which prints to chat, not the spew), and the two SERVER_LOOKALIKE_CLIENT_TEMPLATES above.
 * The use-on-target lines were reported one code per item pair (production 2026-11-25: c:583ea42c "Cannot use the _
 * with the _s"; "Cannot use the Healing _ with the Pyreals" kept item words).
 */
export const CLIENT_REFUSAL_LINE_TEMPLATES: readonly string[] = Object.freeze([...new Set([
  ...Object.values(ERA_PROFILES).flatMap((p) => {
    const r = eraClientRules(p);
    return [...Object.values(r.useWithTargetText), ...Object.values(r.placementText)];
  }),
  ...Object.values(CONTAINER_LEGAL_STRINGS),
  ...Object.values(AC1999_CONTAINER_LEGAL_STRINGS),
  ...Object.values(ITEM_LIST_DROP_STRINGS),
  ...Object.values(PLACE_IN_3D_STRINGS),
  AUTOWIELD_CANNOT_WIELD_MORE,
  AUTOWIELD_MOVING_TO_BACKPACK + AUTOWIELD_CANNOT_UNWIELD_SUFFIX,
  shortcutIneligibleText('%s'),
  shortcutDuplicateText('%s'),
  ...Object.values(INSCRIPTION_STRINGS),
  ...Object.values(BOOK_NOTICE_TEMPLATES),
].filter((t): t is string => typeof t === 'string' && SLOT.test(t) && !SERVER_LOOKALIKE_CLIENT_TEMPLATES.has(t)))]);

/**
 * The client line templates that match a line's start and keep what follows (an attempt-failed suffix, " - you're
 * too busy"): every table below but CLIENT_REFUSAL_LINE_TEMPLATES.
 */
export const CLIENT_PREFIX_LINE_TEMPLATES: readonly string[] = Object.freeze([...new Set([
  ...Object.values(ATTEMPT_FAILED_VERB).map((v) => v!.template),
  ...Object.values(PAPERDOLL_STRINGS),
  ...useRuleTemplates(EOR_USE_OBJECT_RULES),
  ...useRuleTemplates(AC1999_USE_OBJECT_RULES),
  ...Object.values(USE_STATUS_TEMPLATES),
  // ItemHolder::UseObject @ 00588a80's inline literals (UseObject.ts decideUseObject).
  'You cannot use the %s because you are trading it',
  'Choose a target for the %s',
  'Select your target before using the %s',
  'The %s cannot be used',
  ...Object.values(CLIENT_NOTICES).map((n) => n.text),
  ...AC1999_FELLOWSHIP_NAME_TEMPLATES,
  ...socialRefusalNameTemplates(SOCIAL_REFUSAL_LINES_1999),
].filter((t) => typeof t === 'string' && SLOT.test(t)))]);

/**
 * CLIENT_REFUSAL_LINE_TEMPLATES not already in the prefix list: whole lines only. They are short and generic ("The %s
 * is locked"), and as prefixes they took over server lines ("The fellowship is locked, you were not added to the
 * fellowship." became "The _ is locked, …"); the client prints each of them as a whole line.
 */
const WHOLE_LINE_TEMPLATES: readonly string[] = CLIENT_REFUSAL_LINE_TEMPLATES.filter((t) => !CLIENT_PREFIX_LINE_TEMPLATES.includes(t));

/**
 * Every client line template with a name slot, from the tables the client builds those lines from
 * (every era). Templates without a slot need no entry: their text is already the template.
 */
export const CLIENT_LINE_TEMPLATES: readonly string[] = Object.freeze([...CLIENT_PREFIX_LINE_TEMPLATES, ...WHOLE_LINE_TEMPLATES]);

interface CompiledTemplate { re: RegExp; out: string; literal: number }

/** `whole`: the template must be the entire line (nothing kept after it). */
function compile(t: string, whole = false): CompiledTemplate {
  const parts = t.split(SLOT);
  const endsInSlot = parts[parts.length - 1] === '';
  let src = '^';
  parts.forEach((p, i) => {
    src += escapeRe(p);
    if (i < parts.length - 1) src += i === parts.length - 2 && (endsInSlot || whole) ? '(.+)' : '(.+?)';
  });
  if (endsInSlot || whole) src += '$';
  return { re: new RegExp(src), out: t.replace(SLOT_G, '_'), literal: parts.join('').length };
}

/** Longest literal first, so "Using the %s on %s"-style forms win over their prefixes. */
const COMPILED: readonly CompiledTemplate[] = [
  ...CLIENT_PREFIX_LINE_TEMPLATES.map((t) => compile(t)),
  ...WHOLE_LINE_TEMPLATES.map((t) => compile(t, true)),
].sort((a, b) => b.literal - a.literal);

/**
 * TELEMETRY.refusal-name-safety — the server's own templates with a value slot ('_' in the WeenieError and
 * WeenieErrorWithString texts), as client templates: a server text that is one of them (GDLE and the AC1999
 * server send several as plain text, "Bob is too busy to accept gifts right now.") keys by the template.
 * A template that is only a slot (0x055E AFK '_') is left out: it would match every line.
 */
export const SERVER_LINE_TEMPLATES: readonly string[] = Object.freeze([...new Set(SERVER_REFUSAL_TEMPLATES
  .filter((t) => t.includes('_') && (t.replace(/_/g, '').match(/[A-Za-z]+/g) ?? []).length >= 2)
  .map((t) => t.replace(/_/g, '%s')))]);
const SERVER_COMPILED: readonly CompiledTemplate[] = SERVER_LINE_TEMPLATES.map((t) => compile(t)).sort((a, b) => b.literal - a.literal);

/** A server text keyed by the server template it came from ('_' in each slot); unchanged when none matches. */
export function matchServerTemplate(text: string): string {
  return matchClientTemplate(text, SERVER_COMPILED);
}

/**
 * The client template `text` was built from, with '_' in every slot and anything after the
 * template's end kept ("The Pants can't be wielded - you're too busy" → "The _ can't be wielded -
 * you're too busy"); the text unchanged when no template matches.
 */
export function matchClientTemplate(text: string, templates: readonly CompiledTemplate[] = COMPILED): string {
  for (const c of templates) {
    const m = c.re.exec(text);
    if (m) return c.out + text.slice(m[0].length);
  }
  return text;
}

/** The same, against a caller's own template list (tests, other tables). */
export function matchTemplates(text: string, templates: readonly string[]): string {
  return matchClientTemplate(text, templates.map((t) => compile(t)).sort((a, b) => b.literal - a.literal));
}

/**
 * TELEMETRY.refusal-name-safety — every word a refusal's text may carry: the shared base (the WeenieError and
 * WeenieErrorWithString texts, the attempt-failed lines, the skill names) plus every client table above (the
 * client line templates, the client notices, the paperdoll strings, both eras' UseObject rules) and the
 * spew notices' own words. A word outside it leaves as '_' (RefusalTextSafety.scrubToVocabulary).
 */
export const REFUSAL_VOCABULARY: RefusalVocabulary = buildRefusalVocabulary(
  ...BASE_REFUSAL_VOCABULARY_SOURCES,
  SERVER_TEXT_NOTICE_TEMPLATES,
  CLIENT_LINE_TEMPLATES,
  Object.values(CLIENT_NOTICES).map((n) => n.text),
  Object.values(PAPERDOLL_STRINGS),
  useRuleTemplates(EOR_USE_OBJECT_RULES),
  useRuleTemplates(AC1999_USE_OBJECT_RULES),
  // BUG.ac1999-fellow-recruit-silent — the 1999 departure lines' generic forms (the named ones are client line templates).
  [...SOCIAL_REFUSAL_LINES_1999.byAction.values(), SOCIAL_REFUSAL_LINES_1999.any].flatMap((m) => [...m.values()].map((l) => l.generic)),
);

/**
 * A subject that leads a refusal ("Reemer is too busy to accept gifts right now.", "The Drudge Sneak cannot be
 * …"): a run of capitalized words before a refusal predicate. Whatever it is, it leaves as '_'.
 */
const NAME_FIRST = /^((?:[A-Z][A-Za-z'-]*)(?: (?:[A-Z][A-Za-z'-]*|of|the|de|du|van|von|al))*) (?=(?:is|are) (?:too busy|not |unable|already|currently)|(?:cannot|can't|can not|won't|will not|may not|refuses|isn't|aren't) )/;
const NOT_A_SUBJECT = /^(You|Your|You're|This|That|It|There|The|A|An)$/;

/**
 * A line as name-free text: the server template it was built from ('_' per slot), a leading subject as '_',
 * then only the vocabulary's words (scrubToVocabulary). `text` null when that leaves too little to vouch for;
 * `scrubbed` (what a code is hashed from) is name-free either way.
 */
export function nameSafeText(text: string): ScrubResult {
  let t = matchServerTemplate(text);
  const m = NAME_FIRST.exec(t);
  if (m && !NOT_A_SUBJECT.test(m[1].split(' ')[0])) t = '_' + t.slice(m[1].length);
  return scrubToVocabulary(t, REFUSAL_VOCABULARY);
}

/** Anything with a name, as main.ts's object stores hold them. */
export interface NamedThing { name?: string | null; pluralName?: string | null; materialType?: number }

/**
 * Every name the client knows, for the reporter's scrub: the player's own, every server object
 * (the 3D world, open containers), and every carried and worn item (the pack and paperdoll records
 * are separate from the 3D object store). Plural names too ("Leather Leggings" / a stack's plural).
 */
export function knownObjectNames(playerName: string | null | undefined, ...sources: Iterable<NamedThing>[]): string[] {
  const out: string[] = [];
  if (playerName) out.push(playerName);
  for (const src of sources) {
    for (const o of src) {
      if (!o) continue;
      if (o.name) out.push(o.name);
      if (o.pluralName) out.push(o.pluralName);
      // As the client's own lines name it ("Ivory Cestus").
      if (o.name && o.materialType) {
        const shown = { name: o.name, pluralName: o.pluralName ?? undefined, materialType: o.materialType };
        out.push(getObjectName(shown, 'singular'), getObjectName(shown, 'plural'));
      }
    }
  }
  return out;
}

/* ── context ─────────────────────────────────────────────────────────── */

/** The pending inventory request's kind (InventoryRequest), as a closed token. */
export const PENDING_REQUEST_TOKENS = ['merge', 'split', 'move', 'pick_up', 'put_in_container', 'drop', 'wield', 'shop_event', 'give'] as const;
export type PendingRequestToken = typeof PENDING_REQUEST_TOKENS[number];

const REQUEST_TOKEN: Readonly<Partial<Record<InventoryRequest, PendingRequestToken>>> = Object.freeze({
  [InventoryRequest.Merge]: 'merge',
  [InventoryRequest.Split]: 'split',
  [InventoryRequest.Move]: 'move',
  [InventoryRequest.PickUp]: 'pick_up',
  [InventoryRequest.PutInContainer]: 'put_in_container',
  [InventoryRequest.Drop]: 'drop',
  [InventoryRequest.Wield]: 'wield',
  [InventoryRequest.ShopEvent]: 'shop_event',
  [InventoryRequest.Give]: 'give',
});

/** Where a selected object is, from the client's point of view. */
export const SELECTION_PLACES = ['none', 'self', 'pack', 'worn', 'world', 'unknown'] as const;
export type SelectionPlace = typeof SELECTION_PLACES[number];

/** A week: the ceiling of every duration field. */
export const MAX_DETAIL_MS = 7 * 24 * 3600_000;

/** What pressed Cast (BUG.cast-flood-remaining): a keyboard binding, the mouse (bar, button, bound control), the agent API. */
export const CAST_INPUTS = ['key', 'mouse', 'agent'] as const;
export type CastInput = typeof CAST_INPUTS[number];

export interface RefusalDetail {
  /** The "one item at a time" lock: the pending request's kind. */
  pending?: PendingRequestToken;
  /** How long it had been pending. */
  pendingMs?: number;
  /** A cast refusal: the spell's formula target type (an ItemType mask; 0 = untargeted). */
  spellTargetType?: number;
  /** Where the selection is. */
  selection?: SelectionPlace;
  /** The selected object's ItemType. */
  selectionType?: number;
  /** With nothing selected: where the last selection was (as it resolves now; 'unknown' = gone). */
  prevSelection?: SelectionPlace;
  prevSelectionType?: number;
  /** With nothing selected: how long ago the selection went. */
  selectionGoneMs?: number;
  /** A cast (or its server refusal): what pressed Cast. */
  castInput?: CastInput;
  /** Since the cast press before it (absent for the page's first). */
  castGapMs?: number;
  /** TELEM.pack-refusal-counts — a "no room in the container" refusal: our main pack's items, its capacity, the packs and foci in it. */
  packItems?: number;
  packCap?: number;
  packSide?: number;
}

/** A pack's item count or capacity (retail's main pack: 102). */
const MAX_PACK_COUNT = 9999;
/**
 * TELEM.pack-refusal-counts — ACE's "Unable to put _ into container" (Player_Inventory.cs:1322, TryAddToInventory with
 * limitToMainPackOnly): the pack was full by the server's count while ours let the pick go out. Null for any other line.
 */
export function packRefusalDetail(message: string, read: () => { items: number; capacity: number; packs: number }): RefusalDetail | null {
  if (!/^\s*Unable to put .+ into container\s*$/s.test(message)) return null;
  const p = read();
  return { packItems: p.items, packCap: p.capacity, packSide: p.packs };
}

/** The pending-request part of the detail, from the tracker's pending record (`time` in seconds). */
export function pendingRequestDetail(pending: { request: InventoryRequest; time: number } | null, nowSec: number): RefusalDetail {
  if (!pending) return {};
  const token = REQUEST_TOKEN[pending.request];
  if (!token) return {};
  const ms = Math.round((nowSec - pending.time) * 1000);
  return Number.isFinite(ms) && ms >= 0 ? { pending: token, pendingMs: Math.min(ms, MAX_DETAIL_MS) } : { pending: token };
}

const uint = (v: unknown, max: number): number | undefined =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max ? v : undefined;
const pick = <T extends string>(v: unknown, allowed: readonly T[]): T | undefined => allowed.find((a) => a === v);

/** Only the closed fields, validated (the page side; the bridge repeats it). Empty when nothing is left. */
export function cleanRefusalDetail(d: unknown): RefusalDetail {
  if (!d || typeof d !== 'object') return {};
  const b = d as Record<string, unknown>;
  const out: RefusalDetail = {
    pending: pick(b.pending, PENDING_REQUEST_TOKENS),
    pendingMs: uint(b.pendingMs, MAX_DETAIL_MS),
    spellTargetType: uint(b.spellTargetType, 0xffffffff),
    selection: pick(b.selection, SELECTION_PLACES),
    selectionType: uint(b.selectionType, 0xffffffff),
    prevSelection: pick(b.prevSelection, SELECTION_PLACES),
    prevSelectionType: uint(b.prevSelectionType, 0xffffffff),
    selectionGoneMs: uint(b.selectionGoneMs, MAX_DETAIL_MS),
    castInput: pick(b.castInput, CAST_INPUTS),
    castGapMs: uint(b.castGapMs, MAX_DETAIL_MS),
    packItems: uint(b.packItems, MAX_PACK_COUNT),
    packCap: uint(b.packCap, MAX_PACK_COUNT),
    packSide: uint(b.packSide, MAX_PACK_COUNT),
  };
  for (const k of Object.keys(out) as (keyof RefusalDetail)[]) if (out[k] === undefined) delete out[k];
  return out;
}

/** Where an object is and its ItemType, as main.ts resolves a guid. */
export interface PlacedObject { place: SelectionPlace; itemType?: number }

/**
 * The cast refusal's context: the spell's formula target type, where the selection is and its
 * ItemType; with nothing selected, where the previous selection resolves now ('unknown' once it is
 * gone, e.g. a dead creature's deleted object) and how long ago the selection changed.
 */
export function castRefusalDetail(args: {
  spellTargetType: number;
  selectedGuid: number;
  prevSelectedGuid: number;
  msSinceSelectionChange: number | null;
  placeOf: (guid: number) => PlacedObject;
}): RefusalDetail {
  return { spellTargetType: args.spellTargetType >>> 0, ...selectionRefusalDetail(args) };
}

/**
 * Where the selection is and its ItemType; with nothing selected, where the previous selection
 * resolves now ('unknown' once it is gone) and how long ago the selection changed. The cast
 * refusal's context, and a placement refusal's (BUG.ac1999-placement-item-not-valid: a drag off
 * a pack, the corpse strip or the paperdoll selects its object first, ItemList_BeginDrag, so the
 * selection is the object the placement refused).
 */
export function selectionRefusalDetail(args: {
  selectedGuid: number;
  prevSelectedGuid: number;
  msSinceSelectionChange: number | null;
  placeOf: (guid: number) => PlacedObject;
}): RefusalDetail {
  const d: RefusalDetail = {};
  const typeOf = (o: PlacedObject): number | undefined =>
    typeof o.itemType === 'number' && Number.isFinite(o.itemType) ? o.itemType >>> 0 : undefined;
  if (args.selectedGuid) {
    const o = args.placeOf(args.selectedGuid >>> 0);
    d.selection = o.place;
    const t = typeOf(o); if (t !== undefined) d.selectionType = t;
    return d;
  }
  d.selection = 'none';
  if (args.prevSelectedGuid) {
    const o = args.placeOf(args.prevSelectedGuid >>> 0);
    d.prevSelection = o.place;
    const t = typeOf(o); if (t !== undefined) d.prevSelectionType = t;
  }
  if (args.msSinceSelectionChange !== null && Number.isFinite(args.msSinceSelectionChange)) {
    d.selectionGoneMs = Math.min(MAX_DETAIL_MS, Math.max(0, Math.round(args.msSinceSelectionChange)));
  }
  return d;
}

/**
 * BUG.cast-flood-remaining — each cast press's source and cadence, for the refusal context. AC1999
 * players logged "You're too busy!" at 4-8 a second with held-key repeats already stopped; a press
 * says what made it and how long after the previous one it came, so a roll-up shows whether the
 * casts are a player's presses or something sending them on its own.
 */
export class CastPressTracker {
  private source: CastInput | null = null;
  private lastAt: number | null = null;
  /** What pressed Cast last (the cast itself can go out up to 500 ms later, once magic mode is taken). */
  lastInput: CastInput | null = null;

  constructor(private readonly now: () => number) {}

  /** Run `f` with `input` as the source of any cast press it makes (none set: the mouse, GameUI's own handlers). */
  during<T>(input: CastInput, f: () => T): T {
    const before = this.source;
    this.source = input;
    try { return f(); } finally { this.source = before; }
  }

  /** A cast press: its source and the gap since the previous one. */
  notePress(): RefusalDetail {
    const at = this.now();
    const d: RefusalDetail = { castInput: this.source ?? 'mouse' };
    if (this.lastAt !== null && Number.isFinite(at - this.lastAt)) d.castGapMs = Math.min(MAX_DETAIL_MS, Math.max(0, Math.round(at - this.lastAt)));
    this.lastAt = at;
    this.lastInput = d.castInput ?? null;
    return d;
  }
}
