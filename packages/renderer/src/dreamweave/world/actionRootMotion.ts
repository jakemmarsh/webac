/**
 * DreamWeave rule (owner ruling 2026-12-01): attack and cast animations never move the player.
 *
 * Retail moves a body by the root pos-frames of every node its sequence plays
 * (CPhysicsObj::UpdatePositionInternal; player/LocalSequenceStep.ts). Some of the
 * attack nodes carry pos-frames whose round trip does not cancel: in the human
 * table 0x09000001 a bow shot aimed AimHigh60..90 or AimLow60..90 (0x300045b /
 * 0x3000458, link Ready -> Aim, then Aim -> Ready -> Reload) leaves the archer
 * 1.3-3.7 cm further back every shot, a crossbow up to 6 cm (back when aiming
 * high, forward when aiming low), and the drift adds up shot after shot. A level
 * shot (AimLevel) carries no pos-frames at all. In this edition such nodes play
 * their parts but carry no root translation:
 *
 *  - a node moves the body unless the MotionData it comes from is a cycle,
 *    modifier or link with an ATTACK OR CAST motion at either end: an
 *    Action-class command (melee swings, Shoot, the spell windups MagicPowerUp*,
 *    and the one-shot emotes), the missile substates Reload and AimLevel..AimLow90
 *    (the throw is link Aim -> Reload), the talisman cast gestures
 *    MagicBlast..MagicPray, CastSpell, UseMagicStaff and UseMagicWand;
 *  - locomotion (walk, run, sidestep, turn, their start / stop links, jumps,
 *    Ready), style changes (drawing a weapon), the death fall and every other
 *    substate keep their root motion exactly as before;
 *  - the sequence VELOCITY is untouched (it is the locomotion state's), and the
 *    melee charge is a server MoveTo that moves the body itself (main.ts
 *    playerMoveToDrive), so neither changes.
 *
 * The discriminator is the node's motion commands as the motion table files the
 * MotionData (its cycle / modifier / link keys), not animation ids, so it holds
 * for every motion table.
 */
import type { MotionData, MotionTable } from '@ac/dat-parser/file-types/MotionTable.js';
import type { MotionManager } from '../../animation/MotionManager.js';
import type { ServerObject } from '../../world/ServerObjectManager.js';
import { ObjectDescriptionFlag } from '@ac/shared';
import { MotionCommand, isActionCommand, motionCommandFromWireIndex } from '../../animation/MotionCommands.js';

/** Whether `command` (a full MotionCommand id) is an attack or a spell cast (see the file comment). */
export function isAttackOrCastMotion(command: number): boolean {
  const m = command >>> 0;
  if (isActionCommand(m)) return true;
  if (m === MotionCommand.Reload >>> 0) return true;
  if (m >= MotionCommand.AimLevel >>> 0 && m <= MotionCommand.AimLow90 >>> 0) return true;
  if (m >= MotionCommand.MagicBlast >>> 0 && m <= MotionCommand.MagicPray >>> 0) return true;
  return m === MotionCommand.CastSpell >>> 0 || m === MotionCommand.UseMagicStaff >>> 0 || m === MotionCommand.UseMagicWand >>> 0;
}

/** A cycle / modifier key or a link's outer key: (style << 16) | the command's index (MotionManager.compositeKey). */
const commandOfKey = (key: number): number => (motionCommandFromWireIndex(key & 0xffff) ?? key) >>> 0;
/**
 * A link's inner key is a full MotionCommand id: keep its class bits. Looked up by index, the Action-class
 * 0x10000110 / 0x10000111 (Ready links in 0x09000001) resolved to the enum's 0x0900011x and escaped the rule.
 */
const commandOfLinkTarget = (key: number): number => ((key >>> 24) !== 0 ? key >>> 0 : commandOfKey(key));

const nodeMovesCache = new WeakMap<MotionTable, Map<MotionData, boolean>>();

/** Every MotionData of `table` with whether it may move the body (built once per table). */
function indexTable(table: MotionTable): Map<MotionData, boolean> {
  const index = new Map<MotionData, boolean>();
  const note = (data: MotionData, ...commands: number[]) => {
    index.set(data, !commands.some(isAttackOrCastMotion));
  };
  for (const [key, data] of table.cycles) note(data, commandOfKey(key));
  for (const [key, data] of table.modifiers) note(data, commandOfKey(key));
  for (const [outer, inner] of table.links) for (const [to, data] of inner) note(data, commandOfKey(outer), commandOfLinkTarget(to));
  return index;
}

/**
 * Whether a node of `data` (a MotionData of `table`) moves the body by its root
 * pos-frames: false for attack and cast nodes, true for everything else,
 * including a MotionData the table does not file.
 */
export function nodeCarriesRootMotion(table: MotionTable, data: MotionData): boolean {
  let index = nodeMovesCache.get(table);
  if (!index) {
    index = indexTable(table);
    nodeMovesCache.set(table, index);
  }
  return index.get(data) ?? true;
}

/** Install the rule on a sequence (the local player's, a remote player's): its attack and cast nodes stop moving the body. */
export function installActionRootMotionRule(mm: MotionManager): void {
  mm.rootMotionFilter = nodeCarriesRootMotion;
}

/**
 * ServerObjectManager.onAnimatedObjectReady in this edition: a remote PLAYER's sequence gets the rule (the same
 * human tables, so the same drift, and a remote body is only pulled back once it is past the constraint's start
 * distance, RemotePhysics CREATURE_*_CONSTRAINT_DISTANCE_START). Creatures keep retail's root motion: the ruling is
 * about players, and a monster's attack lunge is part of how it looks.
 */
export function configureRemoteSequence(obj: { objectDescFlags: number }, mm: MotionManager): void {
  if (obj.objectDescFlags & ObjectDescriptionFlag.Player) installActionRootMotionRule(mm);
}

/**
 * main.ts's DreamWeave hook points, in one place: the local player's sequence (`localPlayer`, once its motion
 * table is loaded) and every remote sequence the object manager builds (`objects`). Does nothing outside the
 * DreamWeave edition (`dreamWeave` false): upstream keeps retail's root motion.
 */
export function wireActionRootMotion(
  dreamWeave: boolean,
  targets: { localPlayer?: MotionManager; objects?: { onAnimatedObjectReady: ((obj: ServerObject, mm: MotionManager) => void) | null } },
): void {
  if (!dreamWeave) return;
  if (targets.localPlayer) installActionRootMotionRule(targets.localPlayer);
  if (targets.objects) targets.objects.onAnimatedObjectReady = configureRemoteSequence;
}
