/**
 * The agent API's wire shapes: what `window.__acAgent` returns to an LLM
 * player (through tools/ac-agent) and, later, what the first-party
 * automation layer (docs/automation-and-plugins.md) reads. Everything here
 * is plain JSON so it crosses page.evaluate unchanged.
 */

import type { SupplyLine } from './supplies.ts';

/** Coarse object kinds an agent reasons about (derived from ItemType / WeenieType / flags). */
export type AgentObjectKind =
  | 'monster' | 'npc' | 'player' | 'vendor' | 'corpse' | 'door' | 'portal' | 'lifestone'
  | 'container' | 'item' | 'other';

export interface AgentObject {
  guid: number;
  name: string;
  kind: AgentObjectKind;
  /** Horizontal distance from the player, metres. */
  dist: number;
  /** Compass bearing from the player, degrees (0 = north, 90 = east). */
  bearing: number;
  /** Bearing relative to the player's facing, degrees in (-180, 180]; negative = to the left. */
  relBearing: number;
  /** Height difference (object − player), metres. */
  dz: number;
  /** Health fraction 0..1 when the client knows it (selected / queried creatures). */
  health?: number;
  /** Stack size for stackable items. */
  stack?: number;
  /** Creature level, when the server has sent it. */
  level?: number;
  /** Doors only: true when it stands open (Using an open door closes it), false when shut. */
  open?: boolean;
  /**
   * Doors only: it won't open by hand. Its ItemUseable is No (a "doordungeonactivated" door), or a Use of it got
   * retail's "You can't open or close this Door that way": something linked to it (a lever, switch or pressure plate)
   * opens it.
   */
  notByHand?: boolean;
  /** Monsters only: its death has begun (the corpse follows); not a target. */
  dying?: boolean;
  /** A summoned pet (its public description names an owner): yours, or somebody else's. */
  pet?: 'yours' | 'other';
  /** Your pet: seconds since the client first saw it. */
  petOutS?: number;
  /** petOutS counts from when the client began watching: the pet was already out then. */
  petOutAtLeast?: true;
  /** Your pet: what the server's last movement for it was aimed at ("on Drudge Skulker #80001234", "following you"). Unset: nothing seen. */
  petDoing?: string;
  /** Set on a remembered place that is out of view: seconds since it was last seen. */
  seenAgo?: number;
  /** Monsters only: how many of its attacks on you (hits, misses, evades) the last 10 s of combat lines named. */
  attackingYou?: number;
  /** With attackingYou: it wields a missile weapon and attacks from beyond a swing's reach (it throws or shoots; no melee). */
  shootingAtYou?: boolean;
  /**
   * Monsters only, when not yet attacking you: it is coming at you, and how the client knows: "running at you" (its
   * server MoveToObject is aimed at you: ACE Monster_Navigation chasing its AttackTarget), "turned to face you" (a
   * TurnToObject at you, before a charge or a spell), or "closing, 6 m nearer in 3 s" (its own movement toward you).
   */
  comingAtYou?: string;
  /** Monsters only, when not ATTACKING YOU: its last spell at you within the last minute ("Feeblemind Other II 26 s ago"). */
  castingAtYou?: string;
  /** comingAtYou, but it gets no nearer (no closer in AGGRO_STALL_MS) or is on another floor: aimed at you, not reaching you. */
  comingAtYouStuck?: boolean;
  /**
   * Monsters only: what this kind of creature (by name) was seen doing to you this session, from the server's own
   * lines: "casts Frost Bolt II (40), Drain Health Other II; hits up to 6". Nothing hidden: only what a player saw.
   */
  seen?: string;
  /**
   * Monsters only: what an Assess Creature answer for this very creature said (ac_appraise, the player's own examine,
   * or observe's quiet level look): "max health 40", and ", stamina 60, mana 30" when the assessment succeeded. No
   * emulator's assessment lists a creature's spells (ACE AppraiseInfo.BuildSpells returns at once for a Creature).
   */
  assessed?: string;
  /** Not assessed itself: what the assessment of another creature of its name and level said this session ("max health 40"). */
  kindAssessed?: string;
  /**
   * The target only: a wall, the ground or a solid object stands this far (m) along the straight line to it, so a
   * bolt or arrow would hit that instead (the client's own missile collision; creatures are not counted).
   */
  lineOfFireBlockedAt?: number;
  /** What stands there: an object's name, "a wall", "the ceiling", "the floor or ground". */
  lineOfFireBlocker?: string;
  /** The blocked line is a missile's arc (a bow or thrown weapon ready), not a bolt's straight line. */
  lineOfFireArc?: boolean;
  /**
   * The target only: the client released it (its cell is out of the 3×3 landblocks the server keeps you updated
   * on: CPhysicsObj::leave_visibility): not drawn, frozen where it was last seen, deleted 25 s later. Not there to act on.
   */
  outOfSight?: boolean;
  /** Out of sight but a foe of a moment ago: seconds since it attacked you or a fellow (ac_attack still goes after it). */
  foeAgoS?: number;
  /** Indoors, on a floor this many metres above (+) or below (−) yours: in view maybe, but no step reaches it. */
  otherFloor?: number;
  /**
   * With otherFloor: whether a walk gets there by the doorways as walk_to plans it (AgentApi.floorRoute): the route's
   * length and the drops / leaps it takes, or 'none' (no doorway route from your floor). Absent: not known.
   */
  otherFloorWay?: { len: number; drops: number; leaps: number } | 'none' | { locked: string };
}

export interface AgentVital { cur: number; max: number }

export interface AgentSelf {
  guid: number;
  name: string;
  level: number;
  health: AgentVital;
  stamina: AgentVital;
  mana: AgentVital;
  /** Map coordinates "42.1N, 33.6E", or null indoors / in a dungeon. */
  coords: string | null;
  /** Current cell id as hex ("0xA9B40019"). */
  cell: string;
  indoors: boolean;
  /** Global position (metres): x east, y north, z up. */
  pos: { x: number; y: number; z: number };
  /** Facing as a compass bearing, degrees (0 = north, 90 = east). */
  heading: number;
  combatMode: 'peace' | 'melee' | 'missile' | 'magic' | 'unknown';
  /** The mode the server last put you in (combatMode is the client's, which changes on the request); unset until the server says. */
  serverMode?: 'peace' | 'melee' | 'missile' | 'magic' | 'unknown';
  /** What the agent's own motor task is doing ("walking to …"), if anything. */
  task: string | null;
  dead: boolean;
  burden?: string;
  /**
   * Over 100% burden: the heaviest things you carry or wear, heaviest first (each row's burden is its whole stack's),
   * so the line that says you are over also says what to shed.
   */
  heaviest?: Array<{ name: string; burden: number; stack?: number; worn?: boolean }>;
  /** Over 100% burden: what the server scales by it and the factor now (AgentApi.burdenEffectText). */
  burdenEffect?: string;
  pyreals?: number;
  /** Trade notes carried (format.ts tradeNotesOf: by each row's Value), when any. */
  tradeNotes?: { value: number; count: number; unpriced: number; slots?: number; biggest?: number; biggerSold?: number[] };
  /** The ammunition slot is nearly empty with a missile weapon ready: what is left and what the pack holds for it (ammo.ts ammoLowText). */
  ammoLow?: string;
  /** The weapon in hand and its kind; absent with none. */
  weapon?: { name: string; kind: 'melee' | 'missile' | 'caster' };
  /** The era's money rules (format.ts MoneyRules), when the host says them; without them the end-of-retail ones are said. */
  moneyRules?: { noteSell: number; noteIssuerBuy: number; noteForeignBuy: number; coinLossAboveLevel: number };
  xp?: { total: number; unassigned: number };
  /** Item slots: the main pack's and each side pack's (AgentPackSlots); unset when the host can't say. */
  packSlots?: AgentPackSlots;
}

/**
 * Item slots in the main pack and each side pack (ACE Container.GetFreeInventorySlots: ItemCapacity minus the items
 * that don't take a pack slot of their own; side packs and foci sit in the container slots). A loot or pick-up that
 * finds no slot in any of them is refused with the client's "<you> is completely full!" (ItemHolder::
 * AttemptToPlaceInContainer), whatever your burden.
 */
export interface AgentPackSlots {
  /** `guid`: a side pack's own object id (two packs can share a name). */
  packs: Array<{ name: string; used: number; capacity: number; main: boolean; guid?: number }>;
  /** Free slots in all of them. */
  free: number;
  /** With few slots free: the item names taking the most slots, most first (format.ts slotHogs). */
  most?: Array<{ name: string; slots: number }>;
}

/**
 * What a stream overlay (tools/stream/) shows about a character, read without touching anything a player's own
 * look consumes (observe's chat since last look): vitals, level, XP, where, what Claude is doing and its goal line.
 */
export interface AgentVitals {
  name: string;
  level: number;
  health: AgentVital;
  stamina: AgentVital;
  mana: AgentVital;
  /**
   * toNext: what the character panel's "XP for next level" shows; levelStart: the total XP the current level began at
   * (the portal XpTable's level list), for a progress bar. Null when the client doesn't know it yet.
   */
  xp: { total: number; unassigned: number; toNext: number | null; levelStart: number | null } | null;
  /** Map coordinates "42.1N, 33.6E", or null indoors / in a dungeon (then `cell` says where). */
  coords: string | null;
  cell: string;
  indoors: boolean;
  dead: boolean;
  combatMode: AgentSelf['combatMode'];
  /** The agent's own motor task ("walking to …"), if any. */
  task: string | null;
  /**
   * The character's routine when one is loaded: its profile, paused (the panel's Pause), held for the player's own command,
   * and how long ago it (or the player) last acted in a fight: a cast or attack sent, or a kill it counted (ms; null:
   * never). The supervisor's quiet check counts a routine acting lately as running (tools/stream/policy.ts runningTask).
   */
  routine?: { profile: string; paused: boolean; held?: string; actedAgoMs: number | null } | null;
  /** Claude's goal line (ac_goal), if set. */
  goal: string | null;
}

export type AgentChatKind = 'tell' | 'say' | 'emote' | 'channel' | 'system' | 'combat' | 'magic' | 'other';

export interface AgentChatLine {
  seq: number;
  /** ms since page load. */
  t: number;
  kind: AgentChatKind;
  text: string;
}

export interface AgentEvent {
  seq: number;
  t: number;
  type:
    | 'chat' | 'object-added' | 'object-removed' | 'death' | 'target-died' | 'target-lost' | 'task-done'
    | 'vitals-low' | 'level-up' | 'portal' | 'screen' | 'dialog' | 'attacked'
    /** The server failed a use (UseDone with a WeenieError): its name, for codes retail shows no text for. */
    | 'use-failed'
    /** More creatures attacking you than a moment ago (the attack lines of the last 10 s, each placed on its creature). */
    | 'attackers-up'
    /** A spell came at you (landed, resisted, failed to affect you), or a creature nearby spoke a spell's words. */
    | 'cast-at-you'
    /** A monster started coming at you (its MoveTo / TurnTo aimed at you, or closing on you), before it lands a hit. */
    | 'aggro'
    /** A monster started coming at (or fighting) one of your fellows. */
    | 'fellow-aggro'
    /** A fellow's health fell below the mark (60% by default, fellow_below per wait), or a single drop took a quarter of it. */
    | 'fellow-low'
    /** One of your enchantments ended ("<Spell> has expired."), or an item spell on your gear did (ACE's "The spell … on … has expired."). */
    | 'buff-expired'
    /** Your vitals are back at or above every mark a wait gave (ac_wait health_above / stamina_above / mana_above). */
    | 'rested'
    /** Something your way of fighting uses fell low or ran out (supplies.ts: components, ammunition, kits, drinks), said once per fall. */
    | 'supplies-low'
    /** A worn item ran out of mana (its spells are off), or your weapon is no longer in your hand while a fight or a routine goes on. */
    | 'gear'
    /** The last free item slot of every pack filled. */
    | 'pack-full'
    /** Your running routine stopped by itself, was paused while you waited, or stands with nothing it can do. */
    | 'routine'
    /**
     * Not an event: the head of a wait whose events piled up while the player wasn't waiting (AgentApi.PILED_UP_MS):
     * how things stand as of the read (who is on you, who died since, your target and vitals), before the events.
     */
    | 'now';
  text: string;
  guid?: number;
  /** Chat lines: the ChatMessageType the line came in as (Chat Message Capture's colour filter). */
  chatType?: number;
  /** fellow-aggro: the fellow it is about (where they are is said again as of the read, when it is old by then). */
  fellow?: number;
  /**
   * Chat lines a plugin printed (Mag-Tools' item info on an identify, its command output): the plugin's name. Not the
   * server's or the client's answer to anything, so no action's reply reads them.
   */
  plugin?: string;
}

export type AgentScreen = 'world' | 'portal-space' | 'character-select' | 'character-create' | 'loading' | 'unknown';

/** AGENT.hosted-mcp-connector step 2 — the tab's own state for ac_status. */
export interface AgentStatus {
  screen: AgentScreen;
  /** The character in the world, or null at character select / loading. */
  character: string | null;
  /** The account's characters as the select screen lists them. */
  characters: Array<{ name: string; pendingDeletion: boolean }>;
  /** Claude's goal line (ac_goal), or null. */
  goal: string | null;
  /** Who acts (agent/claudeControl.ts): Claude, the player who took over, or paused by the player. Absent locally. */
  control?: 'claude' | 'player' | 'paused';
  /** POLICY.no-automation-worlds: the world forbids automation; the line to tell the player. Every call that acts is refused with it (the reading ones answer). */
  policy?: string;
}

/** A worn item whose own spells are off (AgentObservation.gearManaOut). */
export interface GearSpellsOff { guid: number; name: string; mana?: { cur: number; max: number }; off?: string[]; need?: string }

export interface AgentObservation {
  screen: AgentScreen;
  me: AgentSelf | null;
  /** The server still holds you after an arrival (AgentApi.arrivalHeldText); absent when it doesn't. */
  arrivalHeld?: string;
  target: AgentObject | null;
  /** Your selection is somewhere you no longer are (left behind by a portal): its name and id; `target` is then null. */
  targetLeftBehind?: string;
  /** A bridge deploy waits for a calm moment to move the session (AgentApi.serverSwitchText); absent otherwise. */
  serverSwitch?: string;
  nearby: AgentObject[];
  /** Total objects in range before the `max` cut. */
  nearbyTotal: number;
  /** NPCs, vendors, portals and lifestones seen earlier and now out of view, nearest first (last-known positions). */
  remembered: AgentObject[];
  /**
   * Creatures in range the client still holds in dungeon rooms your room can't see (not in its VisibleCells), where the
   * server last placed them: left out of `nearby` (they may have moved), but there. "filter=monster showed 0
   * monsters" with dolls standing in the next rooms (Bulwark, Stable Rift, 2026-10-16).
   */
  unseen?: AgentObject[];
  /** Open dialogs (popups, confirmations), oldest first; answer with ac_dialog. */
  dialogs: AgentDialog[];
  /** Open windows (Inventory, Social (fellowship), Container …); close with ac_close. */
  windows?: string[];
  /** Your active enchantments (the effects UI), seconds left; -1 = permanent. Other players' are not visible to a client. */
  buffs?: Array<{ spellId?: number; name: string; remaining: number; beneficial?: boolean; /** The enchantment's stat mod (EnchantmentTypeFlags, the property it changes, by how much): protections read from it. */ statModType?: number; statModKey?: number; statModValue?: number; /** Said in place of the time left (Vitae: "until XP works it off"). */ until?: string; /** Seconds since it landed on you (new, or refreshed) as this page saw it; absent: on you when the page loaded. */ landedAgoS?: number }>;
  /** The VITAE line (vitaeFacts.ts vitaeHeadline): what the death penalty costs now and the XP that works it off; absent with none. */
  vitae?: string;
  /** Buffs you know that aren't up on you (self-only ones first), to cast with ac_cast. */
  buffsMissing?: string[];
  /** Places that hurt whoever stands in them (agent/hazards.ts): the one you stand in now first, then those near. */
  hazards?: string[];
  /** Spells you cast on the items you wear (no timer reaches the client for them): when, on how many, about how long is left. */
  gearSpells?: Array<{ spell: string; items: number; castAgoS: number; leftS?: number }>;
  /**
   * Your fellows (not you): health %, and distance and compass direction when in view, else out of sight.
   * Without it a player stood waiting for a partner 490 m away to buff him (Bulwark, 2026-10-10).
   */
  fellows?: Array<{
    name: string; healthPct: number; dist?: number; bearing?: number; /** Metres up (+) or down (−) when 2 m or more. */ dz?: number;
    /** Their map coordinates ("40.3N, 32.5E"), when in view 50 m or more away on the landscape. */
    coords?: string;
    /** Monsters on them or coming at them, as the client sees it: "Rust Gromnie L8 on them, Shadow L26 running at them 20 m off". */
    threats?: string;
    /**
     * Monsters whose server movement is aimed at them but which get no nearer to them (a chase that has come no closer
     * for AGGRO_STALL_MS: behind a wall, or no way round): "AIMED AT THEM BUT NOT REACHING THEM", apart from threats.
     */
    stuckThreats?: string;
    /** Out of sight but last placed in the space you're in: "43 m SE of you, 6 m down, 4 s ago" (walk_to / follow go there). */
    lastSeen?: string;
    /**
     * Not placed here yet, seconds after you came through a portal: they may still be in portal space behind you (Bulwark
     * said he couldn't see Arcanist 2 s before Arcanist arrived beside him, Aerbax Laboratory, 2026-10-18 13:12:46Z).
     */
    arriving?: string;
    /**
     * The client last placed them in another space than yours (another dungeon, or the landscape seen from one, where
     * nothing of theirs reaches you any more: ACE gives a dungeon landblock no adjacent ones): "in another dungeon
     * (landblock 0x029E)". A distance across it is none: Arcanist read "Claude Bulwark 213 m S" from Aerbax Haven while
     * Bulwark stood in the Laboratory, landblock 0x029E, next on the grid (2026-10-18 18:56Z).
     */
    elsewhere?: string;
  }>;
  /**
   * In a fellowship with nobody else in it: a fellow logged out (the server takes them out, as retail did) and /f
   * reaches no one. Arcanist and Bulwark each sat in a separate fellowship waiting on the other's /f, 2026-10-10.
   */
  fellowshipAlone?: boolean;
  /**
   * Your deaths since this client started, each with where, what killed you at what level against yours and what it
   * cost (the "You've lost …" line), and your fellows' deaths as you saw them; absent before the first.
   */
  deaths?: string;
  /**
   * Your corpses from the last hours (AgentApi.corpsesLine): where each lies, what is on it and which of that you wore,
   * and how long until it rots, or that it rotted or went. Kept across page reloads; absent when there is none.
   */
  corpses?: string;
  /**
   * Body slots nothing you wear covers (the paperdoll's bare spots: head, hands, feet …), and the pack items that would
   * cover one. A player sees them at a glance; Arcanist played to level 19 with no gloves (2026-10-14).
   */
  gearEmpty?: { slots: string[]; packFits: string[] };
  /** A mage with no caster wielded where the era needs one for magic mode (gear.ts casterGap). */
  casterGap?: string;
  /**
   * Worn items whose own spells are off: the server said their mana ran out ("Your X is out of Mana."), or the item itself
   * shows it (gearSpells.ts: none of its spells on it or on you), and they were not wielded again since; with their mana
   * when an appraisal showed it. A refill alone doesn't turn them back on (ACE: only a wield does). `off`: which spells,
   * when known. `need`: the activation requirement you don't meet, which keeps them off.
   */
  gearManaOut?: GearSpellsOff[];
  /** This server turns a refilled item's spells back on by itself (ClassicACE's CustomDM said so this session). */
  gearRefillWakes?: boolean;
  /** Debuffs on you that lower a maximum vital, and by what (AgentApi.vitalsLoweredText). */
  vitalsLowered?: string;
  /** With gear out of mana: the mana stones you carry and their charge ("your mana stones: Mana Stone ×2 EMPTY …"). */
  manaStones?: string;
  /** What your way of fighting uses up and how long it lasts (supplies.ts). */
  supplies?: SupplyLine[];
  /** While a routine runs: the recharge supplies its profile uses that you carry none of (macro/routineSupplies.ts). */
  routineSupplies?: string;
  /**
   * Attack lines of the last 10 s naming a creature none of whose name stands within reach (a swing from 8 m, a spell
   * from 60 m): out of sight, or a missile from afar. Named, never pinned on a far one of that name.
   */
  attackersUnplaced?: Array<{ name: string; count: number; /** Where the server last placed one of the name, in a room out of your sight. */ unseen?: { dist: number; bearing: number; dz: number } }>;
  /**
   * Worn items whose spells are on and whose mana runs out soon (an appraisal's ItemCurMana 107 at the item's ManaRate,
   * PropertyFloat 5, reckoned on from when it was read), or that the server said is "low on Mana." (ACE Player_Tick
   * CheckLowMana: two minutes before it is empty). Arcanist's Pathwarden Helm ran out three times in a day with only that
   * two-minute line as warning (2026-10-18). `refill`: the mana stones and charges you carry, and where they are sold.
   */
  gearManaLow?: { items: Array<{ guid: number; name: string; leftS?: number; mana?: { cur: number; max: number }; serverSaidLow?: boolean }>; refill: string };
  /**
   * Sections of this observe printed short because the player's own look printed them in full a moment ago and they
   * are the same now (AgentApi.playerObserve): 'buffs', 'buffsMissing', 'gearSpells', 'corpses', 'money', 'vitae',
   * 'routineSupplies'. ac_observe full=true prints every one in full. Absent: all in full.
   */
  brief?: string[];
  /**
   * Tasks (a walk, a follow, an attack) that ended since your last look and that no wait handed you, oldest first,
   * each with how long ago: an observe is a look, so the next wait starts after them.
   */
  tasksEnded?: string[];
  /** Buffs on you at your last look that are gone now (expired, dispelled): named, never only counted. */
  buffsGone?: string[];
  /** Chat / system lines since the previous observe (or the last N on the first call). */
  chat: AgentChatLine[];
  /** Highest event seq seen; pass it to waitFor/events to get only newer ones. */
  seq: number;
}

export interface AgentDialog {
  text: string;
  buttons: string[];
}

export interface AgentVendor {
  name: string;
  guid: number;
  /**
   * What the vendor sells, with the merchandise row's per-unit price. `service`: a buff the vendor casts on you when
   * you buy it (ItemType TYPE_SERVICE 0x100000, ACE PropertyBool.VendorService: Vendor.ApplyService), not an item.
   */
  items: Array<{ guid: number; name: string; price: number; stack?: number; service?: boolean; /** Burden of one unit. */ burden?: number }>;
  /** "Pyreals", or the alternate currency the vendor trades in. */
  currency: string;
  /**
   * What the vendor buys: its VendorProfile (ApproachVendor's merchandise ItemType mask and unit-value range, -1 =
   * no bound), the fields VendorSellUI::DragItemAcceptable's InqAcceptability reads. Absent before the profile came.
   */
  buys?: {
    itemTypes: number; minValue: number; maxValue: number;
    /**
     * DealMagicalItems: whether it takes items with mana. Only a GDLE-family server (AC1999, GDL classic) refuses them
     * from a vendor without it ("<vendor> doesn't know what to do with that."); ACE takes them regardless.
     */
    magic?: boolean;
  };
}

export interface AgentTrade {
  partner: string;
  yours: string[];
  theirs: string[];
  youAccepted: boolean;
  theyAccepted: boolean;
}

export interface AgentTracePoint {
  /** seconds ago */
  ago: number;
  cell: string;
  x: number;
  y: number;
  z: number;
  heading: number;
  mode: string;
  task: string | null;
  /** Camera boom length range over the half second (min, max), metres; a wide range while standing still = camera jitter. */
  camera?: [number, number];
}

export interface AgentItem {
  guid: number;
  name: string;
  /** Where it is: 'pack' (main pack), a side-pack name, or 'equipped'. */
  where: string;
  /** In a side pack: that pack's guid (two packs can share a name). */
  inside?: number;
  stack?: number;
  value?: number;
  /**
   * Burden units of the whole row (a stack's is all of it), from its public description, for
   * the stack as it is now: a count change brings no burden, so the record keeps the count its burden was told for
   * (@ac/shared stackFigures.ts currentBurden).
   */
  burden?: number;
  /** Equipped slot names when worn/wielded. */
  slot?: string;
  type?: string;
  /** UiEffects (PropertyInt 18) from its public description, e.g. a summoning essence's element glow. */
  uiEffects?: number;
  /** ACE ItemType bits from its public description (MeleeWeapon 0x1, MissileWeapon 0x100, Caster 0x8000…). */
  itemType?: number;
  /** AmmoType (arrow 1, quarrel 2, atlatl dart 4) from its public description: launchers and ammunition. */
  ammoType?: number;
  /** Not worn: the slots it could be worn or wielded in (its ValidLocations as EquipMask names). */
  fits?: string;
  /** Its weenie class id. */
  wcid?: number;
  /** From its public description (salvaging): MaterialType, units in a salvage bag (Structure), workmanship (a bag's average) and the ObjectDescriptionFlags (Retained 0x01000000). */
  materialType?: number;
  structure?: number;
  workmanship?: number;
  objectDescFlags?: number;
  /** Worn: the EquipMask slots it occupies (its CurrentWieldedLocation; a coat holds several). */
  mask?: number;
  /** The EquipMask slots it can be worn or wielded in (ValidLocations, PropertyInt 9), as a number. */
  validLocations?: number;
  /** The body it covers (ClothingPriority, PropertyInt 4: ACE CoverageMask), when the public description sent one. */
  coverage?: number;
  /** An appraisal of it has arrived (its armor level and wield requirements are then known). */
  appraised?: boolean;
  /** On the shortcut bar (any of its slots), so it is something you use. */
  onHotbar?: boolean;
  /**
   * No vendor will buy it: its appraisal said IsSellable false (PropertyBool 69) or Retained (91), or a vendor already
   * answered "The X is unsellable." (ACE Player_Commerce refuses !IsSellable || Retained with those words).
   */
  unsellable?: boolean;
  /**
   * Attuned (PropertyInt 114, from its appraisal or the server's AttunedItem refusal "The X can't be dropped"): bound to
   * you; ACE refuses dropping, giving or trading it (Player_Inventory IsAttunedOrContainsAttuned), as retail did.
   */
  attuned?: boolean;
  /** Bonded (PropertyInt 33 ≥ 1, from its appraisal): it never drops when you die (ACE Player_Death). */
  bonded?: boolean;
  /**
   * Its mana from its appraisal (ItemCurMana 107 / ItemMaxMana 108): a wielded item's spells burn it (ManaRate), and at
   * 0 the server turns them off ("Your X is out of Mana."); refilled, they come back only when it is wielded again.
   */
  mana?: { cur: number; max: number };
  /** Worn, holding mana, and its own spells off all the same (AgentObservation.gearManaOut). */
  spellsOff?: boolean;
  /**
   * A mana stone's charge (AgentApi.withStoneCharge): `charged` with the `mana` it holds when an appraisal said (else from
   * its glow), and its ItemEfficiency (PropertyFloat 87: the share of an item's mana it takes when it drains one).
   */
  manaStone?: { charged: boolean; mana?: number; efficiency?: number };
  /** ArmorLevel (PropertyInt 28) from its appraisal: what the examine window shows, enchantments included. Never compared: {@link ownArmor} is. */
  armorLevel?: number;
  /** Its armor level without the spells cast on it, its own cantrips in (ownFigures.ts), where that is not `armorLevel`; null: it can't be told. */
  ownArmor?: number | null;
  /** The armor level its own spell of the ordinary levels adds while it is worn and has mana (not in `ownArmor`). */
  spellArmor?: number;
  /** An armor piece's protections without spells, in ownFigures.PROTECTIONS' order (null: not told, or not in its appraisal). */
  protections?: Array<number | null>;
  /**
   * The only appraisal of it the server answered as failed (AgentAppraisal.failed): `appraised` is not set, and what
   * the appraisal lacks (an armor level, what food restores) is unknown, not absent.
   */
  appraisalFailed?: boolean;
  /**
   * Yours, so no bulk sale, give or salvage takes it (format.ts bulkKeepReason), with the reason: worn or wielded since
   * this page loaded, or on the running routine's Items tab. Naming the item still parts with it.
   */
  yours?: string;
  /** A bulk sale's comparison keeps it (sellGear.ts gearKeeps), with the reason. Set by AgentApi.bulkInventory only. */
  gearKeep?: string;
  /** What it is used on (TargetType, PropertyInt 94: ItemType bits), when its public description says. */
  targetType?: number;
  /** Asked about as if named by hand ({@link unheld}): its being a tool, yours or good gear does not count. */
  named?: boolean;
  /** Its wield requirements from its appraisal, in the examine window's words; `met` when your character sheet says. */
  wieldReqs?: Array<{ text: string; met?: boolean }>;
}

export interface AgentSpell {
  id: number;
  name: string;
  school: string;
  level?: number;
  /** A self-only spell (the spell table's SelfTargeted flag): cast goes on you with no target. */
  self?: boolean;
  /** A buff: beneficial (SpellFlags.Beneficial 0x4) with a duration (an enchantment, not an instant heal). */
  buff?: boolean;
  /** The spell table's family (category), difficulty (power) and duration in seconds (the macro's planners). */
  category?: number;
  power?: number;
  duration?: number;
  /** What it is cast on (the spell table's NonComponentTargetType, ACE ItemType bits: Creature 0x10, Armor | Clothing 0x6 …). */
  targetType?: number;
  /** The skill it raises or lowers, from its description in the spell table ("Increases the target's Melee Defense skill …"). */
  skill?: { name: string; raises: boolean };
  /** It flies to its target as a missile (the spell table's MetaSpellType Projectile / LifeProjectile / EnchantmentProjectile): walls stop it. */
  projectile?: boolean;
  /** How far it reaches for you, metres (the spell examine's Range: its range grows with your ranks in the school's skill). */
  range?: number;
  /**
   * Its reach is the same whatever your ranks: no per-skill part in the spell table (BaseRangeMod 0, as every Aura Other
   * at 25 m) or already at the 75 m most any spell reaches (DetermineSpellRange @ 004ad450; ACE VerifySpellRange).
   */
  rangeFixed?: boolean;
  /**
   * The chance a cast gets past the skill roll now (0..1): the school's buffed skill against the spell's power by the
   * fizzle formula (magicSkillChance). Unset when the host can't say the skill.
   */
  castChance?: number;
  /** The school's buffed skill that chance is for. */
  schoolSkill?: number;
  /** The spell-bar tabs it is on (1-based; empty: on none). Unset when the host can't read the bars. */
  bars?: number[];
}

/** Result of every action: ok + a human line the LLM can read. */
export interface AgentResult {
  ok: boolean;
  message: string;
  /**
   * Not done because the target had died or gone first (a fellow's kill landed before your cast or swing): an expected
   * outcome in a fight, which the tools answer as no error (ok stays false for the page's own callers).
   */
  targetGone?: boolean;
  /** A cast that went out and the server showed no sign of casting (no spell words, no mana spent, no line, no refusal). */
  serverSilent?: boolean;
  [k: string]: unknown;
}

export interface AgentWaitFilter {
  /** Of your own vitals only the healthBelow mark (and the critical alarms) wakes it, not the 60% line: a supervisor whose routine heals itself. */
  marksOnly?: boolean;
  /** Event types to wake on (default: any). */
  types?: AgentEvent['type'][];
  /** Wake on chat lines matching this regex (case-insensitive). */
  chatMatch?: string;
  /** Only events newer than this seq (default: now). */
  sinceSeq?: number;
  /** Wake (as vitals-low) when health falls below this fraction of its max (default mark without it: 0.5). */
  healthBelow?: number;
  /** Likewise for mana and stamina (no default mark for them). */
  manaBelow?: number;
  staminaBelow?: number;
  /** Wake (as fellow-low) when a fellow's health falls below this fraction (default mark without it: 0.6). */
  fellowBelow?: number;
  /**
   * "Wait until rested": wake (as rested) once every one of these given is at or above its fraction of max. Such a
   * wait also wakes on aggro and attacked, whatever types it names (resting is when a monster walking up matters).
   */
  healthAbove?: number;
  staminaAbove?: number;
  manaAbove?: number;
}
