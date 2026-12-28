/**
 * SWEEP1006B placement — retail's one path for putting an object into a
 * container, as the decompiled client (reference/client-eol, build
 * ac1_sep13) runs it for every pick-up, unwield and pack drop:
 *
 *   CPlayerSystem::PlaceInBackpack @ 0055d8c0
 *     → AttemptToPlaceInContainer(item, player, mOpenContainerID (or the
 *       player when MainPackPreferred), autoMerge = 1, placement = 0)
 *   UIElement_ItemList::AcceptDragObject @ 004e4250
 *     → AttemptMerge(item, cell item, quiet), else
 *       AttemptToPlaceInContainer(item, list container | the cell's pack,
 *       0, autoMerge = cell is a pack, placement = the cell's index)
 *
 *   ItemHolder::AttemptToPlaceInContainer @ 00588140 (decomp :377084)
 *     1. a requested container that is not a holder (bitfield & 1, or the
 *        player), is the item itself, is being traded or fails
 *        CheckHookStatus becomes 0;
 *     2. autoMerge → AttemptAutoMerge(item, holder, requested);
 *     3. the first of requested → holder → each of the holder's packs that
 *        WillItemFitInContainer gets UIAttemptPutInContainer (or
 *        UIAttemptSplitToContainer for a partial split);
 *     4. none fits → a 0x1a line built from the HOLDER's name, nothing sent:
 *        holder IsPlayer (vtable +0x10) → '%s is completely full!' /
 *        '%s can carry no more containers!'; else 'The %s is completely
 *        full!' / 'The %s can fit no more containers!' (acclient.exe .rdata
 *        0x7e2848 / 0x7e2878 / 0x7e27c8 / 0x7e2800, picked by
 *        IsContainer(item) — disassembly 5882c1..588377).
 *   ItemHolder::AttemptAutoMerge @ 00587c40 (:376779) — a stackable merges
 *     into the first legal stack of the holder's exhaustive list (its own
 *     items, then each pack's items: ACCWeenieObject::
 *     GetExhaustiveContainedItemsList @ 0058bf10) whose room is at least
 *     GenItemHolder::splitSize, through AttemptMerge @ 005878f0 (amount =
 *     the split size for the selected object, else its whole stack, capped
 *     at the room).
 *   ItemHolder::WillItemFitInContainer @ 00587d60 (:376835) — a full
 *     container (capacity != -1 and count >= capacity) still "fits" an
 *     object already inside it, and for a non-container only when the split
 *     is the whole stack.
 *
 * ACE never merges on PutItemInContainer and refuses a full side pack
 * (Player_Inventory.cs:1320 "Unable to put X into container"), so the
 * client has to make both decisions, as retail did.
 *
 * House hooks: ItemHolder::CheckHookStatus @ 00586e90 (:376138) gates
 *   _IsContainerLegal, WillItemFitInContainer and AttemptToPlaceInContainer's
 *   requested container, and gmExternalContainerUI::DragItemAcceptable
 *   @ 004cbb60 (:197399) — a hook only takes items while its house is owned
 *   and the item's hook type / ITEM_TYPE match the hook's.
 *
 * AttemptToPlaceInContainer_IsItemLegal @ 005870c0 is isItemLegalHead.
 * Not ported: IsDragIntoContainerAttemptLegal @ 00587e90 (:376924), which only decides
 * AcceptDragObject's pending placeholder cell.
 *
 * The 1999 client (PlacementWorld.rule 'ac1999'; EraClientRules.inventoryPlacement, INV-1) has no
 * holder / requested split: ItemHolder_AttemptPlaceInContainer(item, container, placement,
 * autoMerge) @ 0x4e55b0 auto-merges only into `container`'s own items list (no side packs),
 * then AttemptPlaceInContainerIsLegal @ 0x4e57b0 checks THAT container only and the put or split
 * goes there or nowhere, refused with the container's own no-room line (the era's wording). When a
 * stack matched but had no room for the split, the put is followed by "Too big to merge. Putting
 * in <container>.".
 * PlaceInBackpack (0x004ffb80) always asks for the player, so a pick-up, a loot or an unwield
 * lands in the main pack whatever pack the inventory shows. The AC1999 server would accept a put
 * into a side pack (Monster.cpp MoveItemToContainer), so this is the client's own rule.
 */

/** The PublicWeenieDesc / ACCWeenieObject slice the placement reads. */
export interface PlacementObject {
  id: number;
  /** GetObjectNameWide(NAME_APPROPRIATE), for the refusal lines. */
  name: string;
  weenieClassId: number;
  /** pwd._stackSize (0 → 1). */
  stackSize: number;
  /** pwd._maxStackSize (merges need > 1). */
  maxStackSize: number;
  /** pwd._itemsCapacity (-1 = unlimited, 0 = holds no items). */
  itemsCapacity: number;
  /** pwd._containersCapacity. */
  containersCapacity: number;
  /** ACCWeenieObject::IsContainer @ 004a4530 (RequiresPackSlot or a capacity). */
  isContainer: boolean;
  /** pwd._bitfield & 1 — a holder (Openable). The player is always one. */
  holder: boolean;
  /** tradeState == 1. */
  inTrade: boolean;
  /** vtable +0x10 ACCWeenieObject::IsPlayer. */
  isPlayer: boolean;
  /** pwd._hook_type (HookType, PropertyInt 151): a hook's accepted mounts, an item's mount kinds. 0/absent = none. */
  hookType?: number;
  /** pwd._hook_item_types (PropertyInt 152): the ITEM_TYPE mask a hook accepts. 0/absent = not a hook. */
  hookItemTypes?: number;
  /** pwd._house_owner_iid: the owner of the hook's house (0/absent = unowned). */
  houseOwnerId?: number;
  /** ITEM_TYPE (vtable +0x18, pwd._type). */
  itemType?: number;
  /** pwd._bitfield & 4 (BF_STUCK). Absent = not stuck. */
  stuck?: boolean;
  /** pwd._containerID != 0 || pwd._wielderID != 0 (in a container or wielded). Absent = neither. */
  contained?: boolean;
  /** ACCWeenieObject::IsOwnedByPlayer @ 0058d160. Absent = not owned. */
  ownedByPlayer?: boolean;
  /** pwd._location (the wielded slot mask; 0 = not wielded). Absent = 0. */
  wieldedLocation?: number;
}

export interface PlacementWorld {
  playerId: number;
  object(id: number): PlacementObject | undefined;
  /** CObjectInventory._itemsList — the non-container objects directly inside. */
  itemsOf(holderId: number): readonly number[];
  /** CObjectInventory._containersList — the packs directly inside. */
  containersOf(holderId: number): readonly number[];
  /** GenItemHolder::splitSize / maxSplitSize (the toolbar split). */
  splitSize: number;
  maxSplitSize: number;
  /** ItemHolder::GetObjectSplitSize — the amount a merge of `id` carries. */
  objectSplitSize(id: number): number;
  /** The amount and whether it is a partial split, for the put/split choice. */
  dragSplit(id: number): { amount: number; partial: boolean };
  /** The era client's refusal wording (end of retail's when absent). */
  text?: PlacementText;
  /** Whose AttemptToPlaceInContainer runs (EraClientRules.inventoryPlacement); absent = end of retail's. */
  rule?: 'eor' | 'ac1999';
}

export type PlacementResult =
  /** UIAttemptMerge → StackableMerge(item, target, amount). */
  | { kind: 'merge'; targetId: number; amount: number }
  /** UIAttemptPutInContainer → PutItemInContainer(item, container, placement); `notice` follows the send. */
  | { kind: 'put'; containerId: number; placement: number; notice?: string }
  /** UIAttemptSplitToContainer → StackableSplitToContainer(item, container, placement, amount); `notice` follows the send. */
  | { kind: 'split'; containerId: number; placement: number; amount: number; notice?: string }
  /** Nothing sent; `notice` is the 0x1a line (absent = silent). */
  | { kind: 'refused'; notice?: string };

/**
 * ItemHolder::CheckHookStatus(item, ground, &noOwner) @ 00586e90 (:376138).
 * Either missing → refused. A ground object that is not a hook (hook_type 0
 * or hook_item_types 0) → ok. An unowned hook → refused with noOwner. Else
 * the item's hook_type must overlap the hook's and its ITEM_TYPE be in
 * hook_item_types.
 */
export function checkHookStatus(
  item: PlacementObject | undefined, ground: PlacementObject | undefined,
): { ok: boolean; noOwner: boolean } {
  if (!item || !ground) return { ok: false, noOwner: false };
  const hookType = ground.hookType ?? 0;
  const hookItemTypes = ground.hookItemTypes ?? 0;
  if (hookType === 0 || hookItemTypes === 0) return { ok: true, noOwner: false };
  if ((ground.houseOwnerId ?? 0) === 0) return { ok: false, noOwner: true };
  const itemHook = item.hookType ?? 0;
  if (itemHook !== 0 && (hookType & itemHook) !== 0) {
    return { ok: ((item.itemType ?? 0) & hookItemTypes) !== 0, noOwner: false };
  }
  return { ok: false, noOwner: false };
}

/**
 * gmExternalContainerUI::DragItemAcceptable @ 004cbb60 (:197399): no ground
 * object, or one the client does not know → true; an unknown item → false;
 * else CheckHookStatus.
 */
export function externalContainerDragAcceptable(
  groundObjectId: number, ground: PlacementObject | undefined, item: PlacementObject | undefined,
): boolean {
  if (groundObjectId === 0 || !ground) return true;
  if (!item) return false;
  return checkHookStatus(item, ground).ok;
}

/** _IsContainerLegal's 0x1a lines (acclient.exe .rdata 0x7e2778 / 0x7e2720 / 0x7e237c / 0x7e26f0 / 0x7e26a0 / 0x7e2640, UTF-16). */
export const CONTAINER_LEGAL_STRINGS = {
  invalid: 'The destination container is not valid!',
  withinItself: 'You cannot place an object within itself!',
  locked: 'The %s is locked',
  traded: 'The %s is being traded',
  hook: 'That item cannot be placed on the hook.',
  /** sprintf_append'ed to `hook` when CheckHookStatus reports no owner (disassembly 587bcd..587be4). */
  hookNoOwner: ' You must own the house to manipulate the hook.',
} as const;

/**
 * ItemHolder::AttemptToPlaceInContainer_IsContainerLegal(item, container,
 * quiet) @ 005879b0 (:376674). `notice` is the 0x1a line (never when quiet).
 * Order: unknown container, the item itself, not a holder (bitfield & 1,
 * unless the player) → "The %s is locked", being traded, CheckHookStatus.
 */
export function isContainerLegal(
  itemId: number, containerId: number, quiet: boolean, w: PlacementWorld,
): { ok: boolean; notice?: string } {
  const c = w.object(containerId);
  const no = (notice: string) => (quiet ? { ok: false } : { ok: false, notice });
  if (!c) return no(CONTAINER_LEGAL_STRINGS.invalid);
  if (itemId === containerId) return no(CONTAINER_LEGAL_STRINGS.withinItself);
  if (!validHolder(c, containerId, w)) return no(CONTAINER_LEGAL_STRINGS.locked.replace('%s', c.name));
  if (c.inTrade) return no(CONTAINER_LEGAL_STRINGS.traded.replace('%s', c.name));
  const hook = checkHookStatus(w.object(itemId), c);
  if (hook.ok) return { ok: true };
  return no(CONTAINER_LEGAL_STRINGS.hook + (hook.noOwner ? CONTAINER_LEGAL_STRINGS.hookNoOwner : ''));
}

/** ItemHolder::IsMergeAttemptLegal @ 00586f30, quiet (param_3 = 1). */
export function isMergeLegalQuiet(item: PlacementObject | undefined, target: PlacementObject | undefined): boolean {
  if (!item || !target || item.id === target.id) return false;
  if (!(item.maxStackSize > 1) || !(target.maxStackSize > 1)) return false;
  if (item.inTrade || target.inTrade) return false;
  if (item.weenieClassId !== target.weenieClassId) return false;
  return target.stackSize < target.maxStackSize;
}

/** ItemHolder::AttemptMerge @ 005878f0's amount: GetObjectSplitSize capped at the room. */
export function attemptMergeAmount(itemId: number, target: PlacementObject, w: PlacementWorld): number {
  const send = Math.max(1, Math.floor(w.objectSplitSize(itemId)) || 1);
  const room = target.maxStackSize - Math.max(1, target.stackSize);
  return Math.max(0, Math.min(send, room));
}

/** ItemHolder::AttemptMerge(item, target, quiet): the merge, or null when it is not legal. */
export function attemptMerge(itemId: number, targetId: number, w: PlacementWorld): PlacementResult | null {
  const target = w.object(targetId);
  if (!isMergeLegalQuiet(w.object(itemId), target)) return null;
  return { kind: 'merge', targetId, amount: attemptMergeAmount(itemId, target!, w) };
}

/** ACCWeenieObject::GetExhaustiveContainedItemsList @ 0058bf10. */
export function exhaustiveContainedItems(holderId: number, w: PlacementWorld): number[] {
  const out = [...w.itemsOf(holderId)];
  for (const pack of w.containersOf(holderId)) out.push(...w.itemsOf(pack));
  return out;
}

/** ItemHolder::AttemptAutoMerge @ 00587c40. */
export function attemptAutoMerge(itemId: number, holderId: number, w: PlacementWorld): PlacementResult | null {
  const item = w.object(itemId);
  if (!item || !w.object(holderId) || !(item.maxStackSize > 1)) return null;
  for (const id of exhaustiveContainedItems(holderId, w)) {
    if (id === itemId) continue;
    const target = w.object(id);
    if (!target || !isMergeLegalQuiet(item, target)) continue;
    if (w.splitSize <= target.maxStackSize - Math.max(1, target.stackSize)) {
      return { kind: 'merge', targetId: id, amount: attemptMergeAmount(itemId, target, w) };
    }
  }
  return null;
}

/** A holder the placement may target: a holder bit, or the player. */
function validHolder(o: PlacementObject | undefined, id: number, w: PlacementWorld): boolean {
  return !!o && (o.holder || id === w.playerId);
}

/** ItemHolder::WillItemFitInContainer @ 00587d60. */
export function willItemFitInContainer(itemId: number, targetId: number, w: PlacementWorld): boolean {
  const target = w.object(targetId);
  if (!target || itemId === targetId) return false;
  if (!validHolder(target, targetId, w)) return false;
  if (target.inTrade) return false;
  const item = w.object(itemId);
  if (!checkHookStatus(item, target).ok) return false;
  if (!item) return false;
  if (!item.isContainer) {
    const cap = target.itemsCapacity;
    if (cap !== -1 && cap <= w.itemsOf(targetId).length) {
      if (w.splitSize !== w.maxSplitSize) return false;
      return w.itemsOf(targetId).includes(itemId);
    }
    return true;
  }
  const cap = target.containersCapacity;
  if (cap !== -1 && cap <= w.containersOf(targetId).length) {
    return w.containersOf(targetId).includes(itemId);
  }
  return true;
}

/**
 * The placement and merge refusals as the era's client words them (SWEEP1999.messages INV-11;
 * eraClientRules().placementText, handed in on PlacementWorld.text / PlaceIn3DContext.text).
 * "%s" = the object's name. End of retail: the literals below. 1999: ItemHolder_
 * AttemptPlaceInContainerIsLegal @ 0x004e5a10's and ItemHolder_AttemptMergeIsLegal's, none with a "!".
 */
export interface PlacementText {
  readonly playerItems: string;
  readonly playerContainers: string;
  readonly items: string;
  readonly containers: string;
  readonly creature: string;
  readonly stuck: string;
  readonly wieldedElsewhere: string;
  readonly holdsContainers: string;
  readonly mergeDifferentTypes: string;
  readonly mergeStackFull: string;
  /** The keyboard Give's line when the previous selection is not a creature. */
  readonly giveNeedsCreature: string;
}

/** The four "full" 0x1a lines (acclient.exe .rdata, UTF-16). */
export const PLACEMENT_FULL_STRINGS = {
  playerItems: '%s is completely full!',
  playerContainers: '%s can carry no more containers!',
  items: 'The %s is completely full!',
  containers: 'The %s can fit no more containers!',
} as const;

/** AttemptToPlaceInContainer's no-room line for `holder`. */
export function placementFullNotice(holder: PlacementObject, itemIsContainer: boolean, text: PlacementText = EOR_PLACEMENT_TEXT): string {
  const fmt = holder.isPlayer
    ? (itemIsContainer ? text.playerContainers : text.playerItems)
    : (itemIsContainer ? text.containers : text.items);
  return fmt.replace('%s', holder.name);
}

/**
 * ItemHolder_AttemptPlaceInContainer @ 0x4e55b0's line after the put when a stack of the same kind
 * matched but had no room for the split ("Too big to merge. Putting in " + name + "." 0x600f60).
 * The no-room and legality wording is the era's PlacementText (SWEEP1999.messages).
 */
export const TOO_BIG_TO_MERGE_1999 = 'Too big to merge. Putting in %s.';

/**
 * The 1999 client.exe's own lines for the head of ItemHolder_AttemptPlaceInContainerIsLegal
 * @ 0x004e57b0 (0x6010a4 / 0x60106c + 0x601094, 0x60105c + 0x60104c, 0x601028). End of retail has
 * none of these words: its "The destination container is not valid!" / "You cannot place an object
 * within itself!" / "You cannot place yourself within a container!" are not in the 1999 binary.
 */
export const AC1999_CONTAINER_LEGAL_STRINGS = {
  /** The item is unknown: the CONTAINER's name ([ebp-4] at 0x004e5821). */
  itemInvalid: 'The item to be placed in the %s is not valid',
  /** The container is unknown: the ITEM's name ([ebp-8] at 0x004e588b). */
  containerInvalid: 'The container in which to place the %s is not valid',
  withinItself: "Can't place %s within itself",
  /** The container's name ([ebp-4] at 0x004e596a). */
  self: "Can't place yourself within the %s",
  locked: 'The %s is locked',
} as const;

/**
 * The 1999 ItemHolder_AttemptPlaceInContainerIsLegal @ 0x004e57b0 up to its capacity checks, in its
 * order: the item unknown, the container unknown, the item itself, the player, a creature, a stuck
 * object loose in the world, one another creature wields, a container that is not a holder ("The %s
 * is locked", the player's own pack excepted). No trade or hook test (1999 has neither).
 * Returns the refusal line, '' for a silent refusal, or null when legal so far.
 */
export function placementLegalHead1999(itemId: number, containerId: number, w: PlacementWorld): string | null {
  const s = AC1999_CONTAINER_LEGAL_STRINGS;
  const item = w.object(itemId);
  const container = w.object(containerId);
  if (!item) return container ? s.itemInvalid.replace('%s', container.name) : '';
  if (!container) return s.containerInvalid.replace('%s', item.name);
  if (itemId === containerId) return s.withinItself.replace('%s', item.name);
  if (itemId === w.playerId) return s.self.replace('%s', container.name);
  const head = isItemLegalHead(itemId, w);
  if (head) return head;
  if (!validHolder(container, containerId, w)) return s.locked.replace('%s', container.name);
  return null;
}

/**
 * The 1999 ItemHolder_AttemptPlaceInContainer @ 0x4e55b0 (item, container, placement, autoMerge):
 * the same item / container legality as end of retail's, then an auto-merge over the
 * container's own items only, then the container or a refusal.
 */
function attemptPlaceInContainer1999(
  itemId: number, containerId: number, autoMerge: boolean, placement: number, w: PlacementWorld,
): PlacementResult {
  const head = placementLegalHead1999(itemId, containerId, w);
  if (head !== null) return head === '' ? { kind: 'refused' } : { kind: 'refused', notice: head };
  const item = w.object(itemId);
  const container = w.object(containerId);
  if (!item || !container) return { kind: 'refused' };
  let matchedWithoutRoom = false;
  if (autoMerge && item.maxStackSize > 1) {
    for (const id of w.itemsOf(containerId)) {
      if (id === itemId) continue;
      const target = w.object(id);
      if (!target || !isMergeLegalQuiet(item, target)) continue;
      matchedWithoutRoom = true;
      if (w.splitSize <= target.maxStackSize - Math.max(1, target.stackSize)) {
        return { kind: 'merge', targetId: id, amount: attemptMergeAmount(itemId, target, w) };
      }
    }
  }
  // The era's no-room wording (PlacementWorld.text, SWEEP1999.messages) is the container's own line.
  if (!willItemFitInContainer(itemId, containerId, w)) return { kind: 'refused', notice: placementFullNotice(container, item.isContainer, w.text) };
  const notice = matchedWithoutRoom ? TOO_BIG_TO_MERGE_1999.replace('%s', container.name) : undefined;
  const split = w.dragSplit(itemId);
  if (split.partial) return { kind: 'split', containerId, placement, amount: split.amount, ...(notice ? { notice } : {}) };
  return { kind: 'put', containerId, placement, ...(notice ? { notice } : {}) };
}

/** acclient.exe literals AttemptToPlaceInContainer_IsItemLegal @ 005870c0 raises (SendNotice_DisplayStringInfo 0x1a). */
export const ITEM_LEGAL_STRINGS = {
  /** The object is not in the client's object table (GetWeenieObject null, the branch's head @ 005870d8). */
  invalid: 'That item is not valid!',
  self: 'You cannot place yourself within a container!',
  creature: 'You cannot pick up creatures!',
  /** Stuck and in no container, wielded by nobody (push 0x7e227c @ 00587264). */
  stuck: 'The %s cannot be picked up!',
  /** Not owned by the player and wielded (pwd._location != 0; push 0x7e2228 @ 005872db). */
  wieldedElsewhere: 'The %s is being wielded by someone else!',
  /** A container that holds containers (IsContainer && _containersCapacity != 0; push 0x7e21f0 @ 00587353). */
  holdsContainers: "The %s can't be picked up!",
} as const;

/** End of retail's placement and merge lines (ItemHolder::IsMergeAttemptLegal @ 00586f30 for the merge pair). */
export const EOR_PLACEMENT_TEXT: PlacementText = Object.freeze({
  ...PLACEMENT_FULL_STRINGS,
  creature: ITEM_LEGAL_STRINGS.creature,
  stuck: ITEM_LEGAL_STRINGS.stuck,
  wieldedElsewhere: ITEM_LEGAL_STRINGS.wieldedElsewhere,
  holdsContainers: ITEM_LEGAL_STRINGS.holdsContainers,
  mergeDifferentTypes: 'You cannot merge different types of items.',
  mergeStackFull: 'The destination stack is already full.',
  // CPlayerSystem::OnAction case 0x15 (its trailing "\n" right-trimmed by the spew box).
  giveNeedsCreature: 'You must select a creature or a character to give that to.',
});

/**
 * The 1999 client.exe's lines: AttemptPlaceInContainerIsLegal ("The " + name + " is full", the
 * player's own "<name> is full", " can carry / can fit no more containers", "The creature can't be
 * picked up", " cannot be picked up", " is being wielded by someone else", " can't be picked up")
 * and AttemptMergeIsLegal ("Cannot Merge Different Stack Types.", "This stack's too big to add to").
 */
export const AC1999_PLACEMENT_TEXT: PlacementText = Object.freeze({
  playerItems: '%s is full',
  playerContainers: '%s can carry no more containers',
  items: 'The %s is full',
  containers: 'The %s can fit no more containers',
  creature: "The creature can't be picked up",
  stuck: 'The %s cannot be picked up',
  wieldedElsewhere: 'The %s is being wielded by someone else',
  holdsContainers: "The %s can't be picked up",
  mergeDifferentTypes: 'Cannot Merge Different Stack Types.',
  mergeStackFull: "This stack's too big to add to",
  // PanelUI_HandleCommand case 0x90000a6: no full stop in the 1999 literal.
  giveNeedsCreature: 'You must select a creature or a character to give that to',
});

/**
 * ItemHolder::AttemptToPlaceInContainer_IsItemLegal(item, quiet = 0)
 * @ 005870c0: the player itself (id == player_id); a creature (InqType ==
 * 0x10 exactly — so another player too); a stuck object in no container and
 * wielded by nobody; an object the player does not own that something
 * wields; and a container that holds containers (a chest, a corpse) — each
 * refused with its 0x1a line (the object's name formatted in). The literal
 * each branch pushes was read from the acclient.exe disassembly. Before them
 * all, an object the client's object table does not hold: "That item is not
 * valid!" (BUG.ac1999-placement-item-not-valid sweep: ours returned null and
 * the caller refused in silence). Null = legal.
 */
export function isItemLegalHead(itemId: number, w: PlacementWorld): string | null {
  if (itemId === w.playerId) return ITEM_LEGAL_STRINGS.self;
  const item = w.object(itemId);
  if (!item) return ITEM_LEGAL_STRINGS.invalid;
  const text = w.text ?? EOR_PLACEMENT_TEXT;
  if ((item.itemType ?? 0) === 0x10) return text.creature;
  if (item.stuck && !item.contained) return text.stuck.replace('%s', item.name);
  if (!item.ownedByPlayer && (item.wieldedLocation ?? 0) !== 0) return text.wieldedElsewhere.replace('%s', item.name);
  if (item.isContainer && item.containersCapacity !== 0) return text.holdsContainers.replace('%s', item.name);
  return null;
}

/**
 * ItemHolder::AttemptToPlaceInContainer(item, holder, requested, autoMerge,
 * placement) @ 00588140 — after the readiness gate, which the caller runs,
 * then _IsItemLegal (its head: isItemLegalHead), then _IsContainerLegal(item, holder).
 */
export function attemptToPlaceInContainer(
  itemId: number, holderId: number, requestedId: number, autoMerge: boolean, placement: number, w: PlacementWorld,
): PlacementResult {
  // INV-1 — the 1999 client places into the container asked for (the holder) and nowhere else.
  if (w.rule === 'ac1999') return attemptPlaceInContainer1999(itemId, holderId, autoMerge, placement, w);
  const illegal = isItemLegalHead(itemId, w);
  if (illegal) return { kind: 'refused', notice: illegal };
  const legal = isContainerLegal(itemId, holderId, false, w);
  if (!legal.ok) return { kind: 'refused', notice: legal.notice };
  const requested = w.object(requestedId);
  let preferred = requestedId;
  if (!requested || itemId === requestedId || !validHolder(requested, requestedId, w) || requested.inTrade
    || !checkHookStatus(w.object(itemId), requested).ok) preferred = 0;
  if (autoMerge) {
    const merge = attemptAutoMerge(itemId, holderId, w);
    if (merge) return merge;
  }
  const item = w.object(itemId);
  const holder = w.object(holderId);
  if (!item || !holder) return { kind: 'refused' };
  let dest = 0;
  if (preferred && willItemFitInContainer(itemId, preferred, w)) dest = preferred;
  else if (willItemFitInContainer(itemId, holderId, w)) dest = holderId;
  else dest = w.containersOf(holderId).find((pack) => willItemFitInContainer(itemId, pack, w)) ?? 0;
  if (!dest) return { kind: 'refused', notice: placementFullNotice(holder, item.isContainer, w.text) };
  const split = w.dragSplit(itemId);
  if (split.partial) return { kind: 'split', containerId: dest, placement, amount: split.amount };
  return { kind: 'put', containerId: dest, placement };
}

/**
 * CPlayerSystem::PlaceInBackpack @ 0055d8c0: the shown pack, or the player
 * when MainPackPreferred is on (or none is shown), auto-merge on, placement 0.
 * The 1999 PlaceInBackpack (0x004ffb80) asks for the player alone: the
 * 'ac1999' placement ignores the shown pack.
 */
export function placeInBackpack(
  itemId: number, shownPackId: number, mainPackPreferred: boolean, w: PlacementWorld,
): PlacementResult {
  const requested = mainPackPreferred || !shownPackId ? w.playerId : shownPackId;
  return attemptToPlaceInContainer(itemId, w.playerId, requested, true, 0, w);
}

/** acclient.exe .rdata 0x7bfd04 / 0x7bfd88 / 0x7bfdd0 — AcceptDragObject's refusals. */
export const ITEM_LIST_DROP_STRINGS = {
  cannotAcceptItems: 'The %s cannot accept items',
  containerInItemList: 'Cannot place container in item list',
  itemInContainerList: 'Cannot place item in container list',
  /** The player (the main-pack cell) dropped on the player's own list: AcceptDragObject @ 004e4250, 1999 ItemList_AcceptDragObject @ 0x0053ade0. */
  selfInInventory: 'You cannot place yourself in your inventory!',
  /**
   * UIElement_ItemList::AcceptDragObject @ 004e4250 (.rdata 0x7bfd40): a drop on a list that still shows a pending
   * item (%s = that item's GetObjectNameWide(id, 2)); GameUI.alreadyPlacingText.
   */
  alreadyPlacing: 'Already attempting to place %s here',
} as const;

export interface ItemListDrop {
  itemId: number;
  /** The object in the cell under the mouse (0 = an empty cell). */
  cellItemId: number;
  /** UIElement_ItemList::parentContainerID — the pack the list shows. */
  listContainerId: number;
  /** The placement for a drop into the list's own container (the cell's slot). */
  cellPlacement: number;
  /** The list is the pack strip (containerList) rather than the item grid. */
  containerList: boolean;
}

/**
 * UIElement_ItemList::AcceptDragObject @ 004e4250 (decomp :219367): merge
 * onto the cell's stack, else into the cell's pack (auto-merge on) or the
 * list's container at the cell, through AttemptToPlaceInContainer with no
 * preferred container — so a full main pack falls back to the side packs,
 * and a full side pack refuses with its "The %s is completely full!".
 */
export function acceptItemListDrop(d: ItemListDrop, w: PlacementWorld): PlacementResult {
  // Both clients ask this first (the main-pack drag onto the player's own list).
  if (d.itemId === w.playerId && d.listContainerId === w.playerId) {
    return { kind: 'refused', notice: ITEM_LIST_DROP_STRINGS.selfInInventory };
  }
  const item = w.object(d.itemId);
  if (!item) return { kind: 'refused' };
  const draggingContainer = item.isContainer;
  if (!d.containerList && draggingContainer) return { kind: 'refused', notice: ITEM_LIST_DROP_STRINGS.containerInItemList };
  if (d.containerList && !draggingContainer && d.cellItemId === 0) return { kind: 'refused', notice: ITEM_LIST_DROP_STRINGS.itemInContainerList };
  if (d.cellItemId) {
    const merge = attemptMerge(d.itemId, d.cellItemId, w);
    if (merge) return merge;
  }
  let dest = d.listContainerId;
  let autoMerge = false;
  const cell = d.cellItemId ? w.object(d.cellItemId) : undefined;
  if (cell) {
    if (!draggingContainer) {
      if (cell.itemsCapacity !== 0) { dest = d.cellItemId; autoMerge = true; }
      // The 1999 list has no such refusal ("The %s cannot accept items" is not in its binary): a
      // container cell that takes no items is passed over and the item goes into the list's own
      // container at that cell (ItemList_AcceptDragObject: the cell is the destination only when
      // it can hold the item).
      else if (cell.isContainer && w.rule !== 'ac1999') return { kind: 'refused', notice: ITEM_LIST_DROP_STRINGS.cannotAcceptItems.replace('%s', cell.name) };
    } else if (cell.containersCapacity !== 0) {
      dest = d.cellItemId;
    }
  }
  if (!dest) return { kind: 'refused' };
  if (dest !== d.listContainerId) return attemptToPlaceInContainer(d.itemId, dest, 0, autoMerge, 0, w);
  // GetPlaceInItemsList / GetPlaceInContainersList: a drop where the object already is, or whole into the cell just
  // after it, does nothing. A whole move forward names the cell one earlier, since the server takes the object out
  // before it puts it in (1999 the same, 0x0053ade0). BUG.drag-forward-lands-one-cell-far
  const place = (draggingContainer ? w.containersOf(dest) : w.itemsOf(dest)).indexOf(d.itemId);
  let placement = d.cellPlacement;
  if (place !== -1) {
    const whole = w.splitSize === w.maxSplitSize;
    if (placement === place || (placement === place + 1 && whole)) return { kind: 'refused' };
    if (place < placement && whole) placement -= 1;
  }
  return attemptToPlaceInContainer(d.itemId, dest, 0, autoMerge, placement, w);
}
