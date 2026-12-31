/**
 * TELEMETRY.portal-use-failed — a portal the player tried that did nothing.
 *
 * A Levistras player (an ACE server with custom content) reported that the
 * exit portal of the custom "Scrivener's Annex" dungeon (landblock 0x0135)
 * did nothing, and logged in inside the annex twice. The stock exit portal
 * there works in our client (verified on local ACE, 2026-10-21), and we cannot
 * see that server's custom portal data. This event is what explains the next
 * "portal does nothing", for any player on any server.
 *
 * A watch starts when the player tries a portal (an object whose
 * ObjectDescriptionFlag has Portal 0x40000 or whose ItemType has Portal
 * 0x10000):
 * - `use`: a Use on it (double-click, the Use key or button, ac_use), whether
 *   or not the client sent the Use (`useSent` false + `held` say why not);
 * - `walk_in`: the player's body began to touch the portal's physics shape
 *   (main.ts, each 100 ms: the body's Setup spheres against the portal's —
 *   bodyTouchesPortal, the sphere-sphere test a server transition makes —
 *   else, with either shape unknown, the body's middle within the portal's
 *   part-array reach). `closest` is the body's nearest horizontal approach to
 *   the portal's centre during the watch.
 *
 * GDLE (Dark Majesty) has no Use for a walk-in: the portal acts only when the
 * server's own transition of the player sweeps the player's spheres into the
 * portal's (CPhysicsObj::report_object_collision → CPortal::DoCollision), and
 * the server learns where we are from a MoveToState (a swept transition),
 * a once-a-second AutonomousPosition (SetPositionSimple: a placement at the
 * point, no sweep) and its own simulation between them. A walk-in the server
 * never collided with ends here as a failure with no WeenieError
 * (BUG.gdle-walkin-portal-silent, progress.md 2026-10-24).
 *
 * It ends well when the server teleports us (PlayerTeleport 0xF751, which
 * starts portal space): one light `portal_used` with the ms from the try to
 * the teleport. With no teleport within PORTAL_REPLY_MS of the last sign of
 * progress (the try, a UseDone, a step of the server's walk to the portal)
 * it ends as one `portal_use_failed`, carrying what came back meanwhile: the
 * UseDone code, every WeenieError code, and the first server chat line about
 * portals as a template.
 *
 * PORTAL_REPLY_MS (5 s): ACE runs a portal's use as soon as the player is in
 * range (Portal.cs ActOnUse → WorldManager.ThreadSafeTeleport → Player.Teleport,
 * which sends PlayerTeleport at once, or 1 s later when it first clears fog:
 * Player_Location.cs Teleport), and a refusal comes back as a WeenieError from
 * Portal.cs CheckUseRequirements at the same moment. Portal.cs's own
 * minTimeSinceLastPortal is 3.5 s (a second try inside it after a refusal gets
 * no answer at all). Five seconds covers the fog delay and a slow link
 * without folding two tries into one; the server's walk extends the wait
 * while the player is still moving, up to PORTAL_MAX_WAIT_MS.
 *
 * Limits: one event per portal per PORTAL_RATE_MS (a player walking back and
 * forth through a dead portal reports it once a minute), at most
 * MAX_FAILED_EVENTS / MAX_USED_EVENTS per page in any six hours (WindowCap).
 *
 * Privacy (the pre-world reporter's rules): numbers, booleans, closed tokens.
 * No object or player name. Chat is reduced to a template (digits → '#') and
 * only for a server line that speaks of portals, teleporting, a destination,
 * a quest or a recall; any other line is only counted.
 *
 * Transport: the world reporter's route, `POST /client-preworld`, logged by
 * the bridge as `client_world` (services/ws-tcp-bridge/src/clientWorld.ts).
 * Eras: all three; the inputs (Use, UseDone, WeenieError, PlayerTeleport) are
 * the same messages from ACE, GDLE and the AC1999 server.
 *
 * BUG.portal-walk-in-nothing (2026-11-03): 7 days of production counted ~49
 * failures against ~730 uses, and every one but three was a portal acting as
 * retail made it act:
 * - (a use the client itself refused, held 'decided' on an ItemUseable-No
 *   portal such as wcid 28709 "Destroyed Portal to Sanamar", is a refusal too.)
 * - 31 were the server's answer: a WeenieError (0x0474 quest, 0x04AB level,
 *   0x0592 account age; ACE Portal.cs CheckUseRequirements) or the AC1999
 *   server's chat line ("You are not powerful enough to interact with that
 *   portal!"), each shown to the player. They now end as `portal_refused`.
 * - 15 were walk-ins into a portal that cannot act on a walk-in: "Gateway"
 *   (wcid 1955, PhysicsState Ethereal | LightingOn, its Use text "You must use
 *   this portal to activate it. Walking through the portal will not activate
 *   it.") and portals with IgnoreCollisions. A collision reaches the portal's
 *   weenie only when the portal has ReportCollisions and the mover lacks
 *   IgnoreCollisions (retail CPhysicsObj::report_object_collision @ 0x00513060:
 *   `(obj->state & 0x8) && !(this->state & 0x10)`; ACE PhysicsObj.cs
 *   report_object_collision → Portal.OnCollideObject), and an object with
 *   IgnoreCollisions is never a collision candidate (ACE PhysicsObj.cs
 *   FindObjCollisions). Those walk-ins are no try (walkInActs).
 * - 2 were a use the player walked away from (their own movement keys after
 *   the server's walk began) or died during; the player's own movement no
 *   longer extends the wait, a use the player walked off from without
 *   reaching the portal is dropped, and a death drops the watch.
 *
 * BUG.portal-refusal-before-watch (2026-11-06): a refusal can land just before the watch starts.
 * Coldeve (ACE), trace c9340448a5d0ec95: a walk-in into wcid 1307 drew 0x04A7 "You have been
 * teleported too recently!" (shown in chat) at 13:22:20.541, and the walk-in watch began 6 ms later
 * (waitedMs 5065 before 13:22:25.612). weenieError() kept codes only while a watch ran, so the refusal
 * was dropped and the walk-in reported `portal_use_failed` with weenieErrors []. A server collision can
 * beat ours: the body touch is checked every 100 ms on the render loop (a long frame delays it), and
 * the server's transition reaches about 0.1 m wider than bodyTouchesPortal (progress.md 2026-11-03).
 * A portal refusal with no watch running is now held for PORTAL_EARLY_REFUSAL_MS and the next watch
 * that starts takes it (refusalLeadMs says how early it came). It is taken once, only by a watch that
 * starts (a walk-in into a portal that cannot act on walk-ins starts none), only for a portal refusal
 * proper (PORTAL_REFUSAL_CODES or a portal chat line), never one heard before the overlap baseline
 * (portal space, entry), and a teleport or a world change drops it. ITeleported 0x003C, ACE's notice
 * after every portal teleport (Portal.cs ActOnUse), is no refusal in a watch either.
 *
 * BUG.portal-walkin-without-moving (2026-11-06): a touch the player's own movement did not make is no try.
 * Coldeve (ACE), build 20ff651c6: a walk-in watch on wcid 42155 (PhysicsState 0xC0C, ReportCollisions) in
 * cell 0x8a020111 reported `portal_use_failed` with playerMoved false, movesSent 0, serverMoves 0, sends 0:
 * the body never moved; something else closed the distance (the portal arriving into view, a placement).
 * Retail and ACE collide a mover with a portal only during the mover's own transition (report_object_collision
 * runs from the mover's transition; progress.md 2026-11-03: "teleloc onto a 1087 → nothing while standing,
 * teleported on the first step"). main.ts now tells overlaps() whether the player's own movement moved the
 * body since the last check (ownMovementTouch: the body moved, no server placement, and keys, the server's
 * walk, a jump / fall or a MoveToState drove it). A touch without it starts no watch and stays a pending
 * touch: the first own step while still touching starts the watch, as that step is the server's collision.
 *
 * BUG.portal-rim-brush-telemetry (2026-11-08): the server collides on the path it is TOLD, not on the body.
 * Prod (trace 02fe566b3f8f77e2, wcid 24230 Deeper Catacombs in the Lair of Death 0x01AA): a walk-in with
 * dist 2.5, endDist 2.2, closest 1.78, overlapped, playerMoved, no teleport, no WeenieError. The body
 * touched (bodyTouchesPortal reaches 1.835 m for a human) but the server never collided. Live on local ACE,
 * same portal: standing still inside the rim (teleloc to 1.70 / 1.78 / 1.85 / 1.92 m) does nothing, backing
 * straight out from any of them does nothing even at 1.70, strafing along the rim teleports at every one up
 * to 1.92, and a normal walk-in teleports. ACE sweeps the player between the positions it is sent (each
 * MoveToState through SetRequestedLocation, GameActionMoveToState.cs:33, and an AutonomousPosition about
 * once a second; Player_Tick.cs UpdatePlayerPosition) and reports a collision only for a move into or along
 * the portal's sphere, never one leaving it. A body that reaches the rim between two sent positions and
 * turns away is a collision the server never had. Retail's DoCollision (0x0058c3a0) sends nothing on a
 * walk-in either: this is retail behaviour. The watch now follows the path the server was sent
 * (positionSent / positionPlaced from MovementSync and the server's placements) and, when no segment of it
 * came within the server's collision reach (sentPathReach: the same Setup spheres bodyTouchesPortal uses
 * plus serverReachTolerance: 0.1 m outdoors, 0 indoors since BUG.portal-rim-brush-indoor-reach), a silent walk-in ends as `portal_rim_brush` (every field kept, plus
 * `sentClosest` / `sentReached`). A silent walk-in whose sent path DID come inside stays `portal_use_failed`.
 * Era-neutral: ACE, GDLE and the AC1999 server all learn our position only from these two messages.
 *
 * OBS.portal-use-server-walk-run (2026-11-15): did our client run the server's walk, and why did it stop?
 * Prod (DreamWeave ACE, end of retail, wcid 1003604, dungeon cells 0x25610030 → 0x25610028): a use with
 * serverWalk true, serverMoves 1, playerMoved false, movesSent 0, closest = dist = endDist 3.54 (the body never
 * moved in 5.5 s), one UseDone(0) 503 ms after the send, no WeenieError. ACE walks a portal use with
 * MoveToPosition(portal.Location) and polls WithinUseRadius every 0.1 s (Player_Move.cs CreateMoveToChain /
 * MoveToChain; FastTick servers Player_Move2.cs CreateMoveToChain2); its callback(false) → UseDone(0) comes
 * when the chain counter moved (a MoveToState, a Jump, another Use, a pickup / inventory move, a melee attack,
 * a give, a trade or swear request: each StopExistingMoveToChains or a new chain number), the landblock or
 * the target went, or the chain timed out. The event could not say whether our MoveToManager ran the move.
 * Each server movement in a watch now records its type (`moveTypes`) and how our MoveToManager ended it
 * (`moveEnds`: MOVE_TO_ENDS); the last MoveTo's distance to its target at the start and the end
 * (`moveDist` / `moveLeft`), how far the body moved (`moveMoved`), how long it ran (`moveMs`) and what the
 * manager was doing at its last 100 ms sample (`movePhase`: MoveToManager.phase()). The client actions sent
 * after the first Use that stop ACE's chain besides a MoveToState (`movesSent`) and a re-use of this portal
 * (`attempts`) are `chainBreaks` / `chainBreakTypes` (CHAIN_BREAK_ACTIONS). Telemetry only: nothing moves
 * differently.
 *
 * OBS.portal-use-pk-status (2026-11-15): which of ACE's two move-to paths ran. ACE runs a PK-type player
 * (PlayerKillerStatus PK 0x04 or PKLite 0x40: Player_Combat.cs IsPKType) on server physics
 * (Player_Tick.cs `FastTick => IsPKType`): a use walks through Player_Move2.cs CreateMoveToChain2, whose
 * HandleMoveToCallback fails silently when the server's own body ends out of range; everyone else gets
 * Player_Move.cs's WithinUseRadius poll on the positions we send. Every failure carries `pk`: the player's
 * raw PropertyInt.PlayerKillerStatus (134) as the client knew it when the watch began (PortalSnapshot.pk,
 * from PlayerDescription / PrivateUpdatePropertyInt), null when unknown. Era-neutral: GDLE and the AC1999
 * server send the same property; only ACE splits its move-to on it.
 *
 * BUG.portal-walkin-body-spheres-unknown (2026-11-21): until now no walk-in was judged on the player's body.
 * main.ts read our spheres from ServerObjectManager, which never holds our own object (createObject skips our
 * guid), so the touch and the sent path both fell back to the portal's part-array radius (1.919 m), horizontally
 * and at any height: every prod walk-in carried sentReach 2.02 outdoors, never the 1.94 the body gives. ACE
 * collides the player's Setup spheres with the portal's in 3-D at each transition step (PhysicsObj.cs
 * FindObjCollisions → Sphere.cs IntersectsSphere, ObstructionEthereal branch), so on a slope or a stair a
 * horizontal 1.7-1.9 m pass can be out of reach. The body now comes from the collision body's layout
 * (bodySpheresFromLayout), the touch carries serverReachTolerance, and events carry `sentDz`.
 *
 * BUG.portal-walkin-sent-judge-plain-sum (2026-11-21): live on local ACE with the body known, the server's reach on
 * the same spheres varied by site inside (sum, sum + ~0.17] (SERVER_REACH_TOLERANCE_M has the numbers): Coldeve's
 * 24436 never took a pass at 1.88 m or more while a flat Holtburg 1087 took 1.94 m. So the decision changed, not
 * the measure: a silent walk-in is `portal_use_failed` only when its sent path came within the plain radius sum
 * (SENT_JUDGE_TOLERANCE_M 0, indoors and out; `sentReach` reports that sum), else `portal_rim_brush`; the touch
 * that starts a watch keeps a 0.2 m outdoor band and is swept over the body's move between 100 ms checks
 * (sweptPortalTouch), so a band walk-in the server takes is counted as `portal_used`.
 *
 * MON.academy-courtyard-walkin-unasked (2026-12-28): the watch is started by the 100 ms check, and ACE teleports on the
 * first sent position that reaches the portal (Player_Tick.cs UpdatePlayerPosition → Portal.OnCollideObject), so on a
 * short link the PlayerTeleport can beat the check: five walk-ins into the academy's Central Courtyard (wcid 31061)
 * read as `portal_unasked_move`. Only a portal that lands within UNASKED_SHORT_HOP_M shows it; any other missed walk-in
 * sent nothing. A PlayerTeleport with no watch now looks once more (walkedInto): the moves the server was sent in the
 * last WALKED_IN_WINDOW_MS, and the body's since, against each portal, by sentPathReach with the touch band. A portal
 * reached is `portal_used` with `atTeleport` and what the checks had missed.
 */
import { WindowCap } from './WindowCap.js';
import { wrapPi } from '../scene/AcHeading.js';
import { StandLedger, type StoodCause } from './StandLedger.js';
import { BodyTrail, LastHit, type BlockerLookup, type HitEntry, type HitPlace, type TrailEntry } from './BodyTrail.js';
import { StickLedger, type ResumeEntry, type StickEnd, type StickEntry, type StickSource, type TargetPlaces } from './StickLedger.js';
import { boundNetDiagnostics } from '@ac/network';
import { TelemetryOutbox, defaultTelemetrySend, type TelemetrySend } from './TelemetryOutbox.js';
import type { MoveToPhase } from '../controllers/MoveToManager.js';
import type { ObjectLifeReading } from '../world/ServerObjectManager.js';
import { TeleportLedger, type EventGateState, type TeleportLcVia, type TeleportState } from './TeleportLedger.js';

/**
 * OBS.portal-fail-net-snapshot (2026-12-05) — the connection's health when a failure or a late reply is built.
 * Prod trace f88a192950efa011 (Frostcull, ACE, end of retail): a walk-in into a Town Network portal (wcid 43065)
 * ended `portal_use_failed` (overlapped, sentClosest 0.42, sentReached, the fallback Use sent) and the server's
 * MoveTo came as `portal_late_reply` lateReplyMs 15096; nothing said whether the link or the server was lagging
 * then. Every failure outcome (`portal_use_failed` / `portal_refused` / `portal_cancelled` / `portal_rim_brush`)
 * and every `portal_late_reply` now carry `net`: the session connection's NetDiagnostics at that moment, bounded
 * exactly as `world_left` / the pre-world `dropped` carry it (@ac/network boundNetDiagnostics: rxAgoMs,
 * srvAckAgoMs, srvAckAdvAgoMs, txUnacked, naks, txRecent…). Absent when no connection is set or it gives none
 * (never faked). `portal_used` stays light (no `net`).
 *
 * OBS.portal-fail-teleport-state (2026-12-15): is the server still Teleporting, and is it taking our positions?
 * Prod (ACE, end of retail, three sessions on two servers): a walk-in proven inside the portal, and a Use answered
 * UseDone(0) in 135 ms, with no teleport, WeenieError or chat line on a healthy link; a relog cured it. ACE's
 * Portal.CheckUseRequirements refuses silently while player.Teleporting, which only our LoginComplete clears. The
 * four failure outcomes now carry `tp` (TeleportLedger.ts): PlayerTeleports received, arrivals applied and
 * LoginCompletes sent this world session, whether one is owed, the ms since each, the last teleport's kind, and
 * the age and distance of the server's last echo of our position.
 */
export type PortalNetDiagnostics = NonNullable<ReturnType<typeof boundNetDiagnostics>>;

export const PORTAL_OUTCOMES = ['portal_use_failed', 'portal_refused', 'portal_cancelled', 'portal_rim_brush', 'portal_used', 'portal_late_reply'] as const;
export type PortalOutcome = typeof PORTAL_OUTCOMES[number];

/** How the player tried the portal. */
export const PORTAL_TRIGGERS = ['use', 'walk_in'] as const;
export type PortalTrigger = typeof PORTAL_TRIGGERS[number];

/**
 * Why the client did not send a Use it was asked for (main.ts sendUseActionNow):
 * the target no longer resolves (GAP.88), the inventory-request gate refused it
 * (a pending request or an attack), or UseObject decided no Use goes out.
 */
export const PORTAL_USE_HELD = ['stale', 'busy', 'decided'] as const;
export type PortalUseHeld = typeof PORTAL_USE_HELD[number];

/** ObjectDescriptionFlag.Portal (ACE ObjectDescriptionFlag.cs) and ItemType.Portal (ItemType.cs). */
export const ODF_PORTAL = 0x00040000;
export const ITEM_TYPE_PORTAL = 0x00010000;
/** PhysicsState bits (ACE PhysicsState.cs). */
const PS_ETHEREAL = 0x4;
const PS_REPORT_COLLISIONS = 0x8;
const PS_IGNORE_COLLISIONS = 0x10;
const PS_REPORT_COLLISIONS_AS_ENVIRONMENT = 0x200000;
/** WeenieError.ActionCancelled: the server's walk was cancelled (no refusal). */
export const WEENIE_ERROR_ACTION_CANCELLED = 0x0036;
/** WeenieError.ITeleported: ACE's notice after a portal teleport (Portal.cs ActOnUse callback), no refusal. */
export const WEENIE_ERROR_I_TELEPORTED = 0x003c;

/**
 * The WeenieErrors a portal sends refusing a try (ACE Portal.cs CheckUseRequirements and
 * QuestManager.HandlePortalQuestError; ClassicACE's Portal.cs sends the same codes). Only these, or a
 * portal chat line (GDLE Portal.cpp CheckedTeleport and the AC1999 server's Portal.cpp refuse in
 * chat), are held for a watch that has not started yet: any other code is some other request's answer.
 */
export const PORTAL_REFUSAL_CODES: ReadonlySet<number> = new Set([
  0x0446, // QuestSolvedTooLongAgo
  0x045c, // PKsMayNotUsePortal
  0x045d, // NonPKsMayNotUsePortal
  0x0474, // YouMustCompleteQuestToUsePortal
  0x04a7, // YouHaveBeenTeleportedTooRecently
  0x04a8, // YouMustBeAnAdvocateToUsePortal
  0x04aa, // PlayersMayNotUsePortal
  0x04ab, // YouAreNotPowerfulEnoughToUsePortal
  0x04ac, // YouAreTooPowerfulToUsePortal
  0x04cc, // YouHaveBeenInPKBattleTooRecently
  0x04f3, // PKLiteMayNotUsePortal
  0x0554, // MustPurchaseThroneOfDestinyToUsePortal
  0x058f, // OnlyOlthoiMayUsePortal
  0x0590, // OlthoiMayNotUsePortal
  0x0591, // YouMayNotUsePortalWithVitae
  0x0592, // YouMustBeTwoWeeksOldToUsePortal
]);

/**
 * How long a portal refusal heard with no watch running waits for one to start (BUG.portal-refusal-before-watch).
 * Production: 6 ms early. The touch check runs every 100 ms from the render loop, so a frame hitch
 * (streaming after an arrival) can push it out by most of a second; 2 s covers that and stays well
 * inside ACE's 3.5 s minTimeSinceLastPortal, so it never reaches a try the server would answer afresh.
 */
export const PORTAL_EARLY_REFUSAL_MS = 2_000;

export const PORTAL_REFUSED = 'portal_refused' as const;
/**
 * BUG.portal-use-held-keys: the player's own movement event (a MoveToState) went out while a Use was
 * unanswered. ACE cancels the server's walk on any MoveToState (GameActionMoveToState.cs:
 * StopExistingMoveToChains while IsPlayerMovingTo; the next MoveToChain poll, Player_Move.cs, calls back
 * false → Player_Use.cs TryUseItem(item, false) → UseDone(None), no teleport). Retail sends one only for
 * a fresh movement input (CommandInterpreter::HandleKeyboardCommand @ 0x006b3690 → TakeControlFromServer
 * @ 0x006b32d0); a key merely held does not (UseTime @ 0x006b3bf0 waits for the MoveTo to end).
 */
export const PORTAL_CANCELLED = 'portal_cancelled' as const;

/**
 * A portal whose PhysicsState lets a walk-in reach it: ReportCollisions set, IgnoreCollisions and
 * ReportCollisionsAsEnvironment clear (retail CPhysicsObj::report_object_collision @ 0x00513060; ACE
 * PhysicsObj.cs report_object_collision / FindObjCollisions). "Gateway" (wcid 1955, 0x804) is not one:
 * it must be used. The same flags come from ACE, GDLE and the AC1999 server.
 */
export function walkInActs(physicsState: number): boolean {
  const ps = Number.isFinite(physicsState) ? physicsState >>> 0 : 0;
  return (ps & PS_REPORT_COLLISIONS) !== 0 && (ps & (PS_IGNORE_COLLISIONS | PS_REPORT_COLLISIONS_AS_ENVIRONMENT)) === 0;
}

/**
 * OBS.portal-use-server-walk-run — how our MoveToManager ended a server movement:
 * - `arrived`: it completed (CleanUpAndCallWeenie(0): every node done, or none needed: already in range);
 * - `superseded`: a later server movement ended it, a stop or a swing as well as a new MoveTo / TurnTo
 *   (MovementManager::unpack_movement @ 0x00524440 cancels first, whatever the type);
 * - `input`: the player's movement key took control back (CommandInterpreter TakeControlFromServer);
 * - `teleport` / `death` / `teardown`: the teleport, a death, the world ending cancelled it;
 * - `target_gone`: its object vanished (0x37 ObjectGone / 0x38 NoObject); `too_far`: past its fail
 *   distance (0x3D YouChargedTooFar); `cancelled`: ActionCancelled from no named caller; `failed`: any other code;
 * - `running`: still moving at the verdict; `not_started`: the movement carried no MoveTo / TurnTo data.
 */
export const MOVE_TO_ENDS = [
  'arrived', 'superseded', 'input', 'teleport', 'death', 'teardown', 'target_gone', 'too_far', 'cancelled', 'failed',
  'running', 'not_started',
] as const;
export type MoveToEnd = typeof MOVE_TO_ENDS[number];
/** The callers that stop the player's MoveTo on purpose (main.ts), named in `moveEnds`. */
export type MoveToStopReason = 'superseded' | 'input' | 'teleport' | 'death' | 'teardown';
/** Server movement records kept per event (types / ends), and chain-break action codes. */
export const MAX_MOVE_RECORDS = 4;

/**
 * GameActionTypes whose ACE handler stops the player's move-to chain (StopExistingMoveToChains, or a new
 * CreateMoveToChain number, which fails the running chain's next poll: Player_Move.cs MoveToChain):
 * TargetedMeleeAttack (Player_Melee.cs), PutItemInContainer / GetAndWieldItem / StackableSplitToContainer /
 * StackableSplitToWield / StackableMerge / GiveObjectRequest (their landblock-item paths), DropItem /
 * StackableSplitTo3D (StartPickupChain), SwearAllegiance, UseWithTarget, Use, OpenTradeNegotiations, Jump
 * (GameActionJump.cs). MoveToState (0xF61C) is counted in `movesSent`. An upper bound: an inventory move of
 * an item already held makes no chain.
 */
export const CHAIN_BREAK_ACTIONS: ReadonlySet<number> = new Set([
  0x0008, 0x0019, 0x001a, 0x001b, 0x001d, 0x0035, 0x0036, 0x0054, 0x0055, 0x0056, 0x00cd, 0x019b, 0x01f6, 0xf61b,
]);
/** GameActionType.Use. */
const ACTION_USE = 0x0036;

/** A point in the MoveToManager's frame (AC world axes: landblock-global east, north, up, m). */
export interface MovePoint { x: number; y: number; z: number }

/** The least body displacement (m) between two portal checks that counts as the body moving (float noise below). */
export const OWN_MOVE_MIN_M = 0.01;

/** What main.ts knows about the body between two 100 ms portal checks (BUG.portal-walkin-without-moving). */
export interface OwnMovementSample {
  /** How far the body moved since the last check (m); 0 when there was no last check. */
  displacedM: number;
  /** The server placed the body since the last check (a forced position, a teleport arrival, a correction blend). */
  placed: boolean;
  /** The player's movement keys (or autorun) are held. */
  keys: boolean;
  /** The server's MoveTo (or the melee approach) is moving the player. */
  serverWalk: boolean;
  /** The body is in a jump or a fall. */
  airborne: boolean;
  /** A MoveToState went out since the last check. */
  moveSent: boolean;
}

/**
 * The player's own movement moved the body since the last check: the only motion a server transition sweeps
 * into a portal (CPhysicsObj::report_object_collision @ 0x00513060 runs from the mover's own transition).
 * A body that moved with no movement of its own (a placement, an unexplained shift) or a body standing still
 * while something else closed the distance is not.
 */
export function ownMovementTouch(m: OwnMovementSample): boolean {
  if (m.placed || !Number.isFinite(m.displacedM) || m.displacedM < OWN_MOVE_MIN_M) return false;
  return m.keys || m.serverWalk || m.airborne || m.moveSent;
}

/**
 * MON.academy-courtyard-walkin-unasked — how old a sent move may be and still be the walk-in a PlayerTeleport answers:
 * the link and the server's tick, plus the second ACE waits to clear a fog first (Player_Location.cs Teleport).
 */
export const WALKED_IN_WINDOW_MS = 3_000;
/** Asked for this lately, a teleport is the recall's or the death's, not a portal's (ACE's recalls take 14-18 s). */
const OWN_TELEPORT_MS = 30_000;
/**
 * Why no watch ran for a portal walked into: `new` = the last check did not have the body in it yet; `pending` = it did,
 * but not by the player's own movement; `inside` = the body was in it already, its earlier try over.
 */
export const PORTAL_MISSED_AS = ['new', 'pending', 'inside'] as const;
export type PortalMissedAs = typeof PORTAL_MISSED_AS[number];

export const PORTAL_REPLY_MS = 5_000;
export const PORTAL_MAX_WAIT_MS = 30_000;
export const PORTAL_RATE_MS = 60_000;
export const MAX_FAILED_EVENTS = 20;
/**
 * OBS.portal-use-late-reply (2026-11-24) — how long the reporter keeps listening after a `portal_use_failed`.
 * Coldeve (ACE), trace 43bdfafbf10157a2: a Gateway use got no movement, no UseDone, no refusal and no teleport
 * in 5 s. Stock ACE answers every Use it processes at once (a MoveToPosition / TurnToObject for the player, or a
 * UseDone; Player_Use.cs HandleActionUseItem, Player_Move.cs CreateMoveToChain), and its portal walk's UseDone
 * comes only at arrival or the 15 s chain timeout (Player_Move.cs defaultMoveToTimeout). So a failure could not tell
 * "the server answered late" from "the server never answered" (an exception in the handler, the Use lost). After
 * the verdict the first server answer within LATE_REPLY_WINDOW_MS is reported as one `portal_late_reply`
 * (LATE_REPLY_TYPES), or `none` when the window closes with nothing.
 */
export const LATE_REPLY_WINDOW_MS = 30_000;
/**
 * What ended the late window: the first UseDone, a server movement of the player (MoveTo / TurnTo), a teleport
 * (PlayerTeleport, portal space), a WeenieError; `none` = nothing in LATE_REPLY_WINDOW_MS; `new_try` = the player
 * tried a portal again first; `left_world` = the world was left first (sent at the next world entry: reset()).
 */
export const LATE_REPLY_TYPES = ['use_done', 'server_move', 'teleport', 'weenie_error', 'none', 'new_try', 'left_world'] as const;
export type LateReplyType = typeof LATE_REPLY_TYPES[number];
export const MAX_USED_EVENTS = 30;
/**
 * OBS.arrival-held-by-server (2026-12-25) — an arrival the server never finished. Prod, end of retail on an ACE server:
 * out of a portal, the player stayed in the purple bubbles for good, moved nowhere, saw no object, and had a cast and a
 * logout refused; nothing was sent, since `tp` rides only on portal failures. PORTAL_ARRIVAL_HELD goes out once per
 * arrival (a teleport's or the login's) when our own PhysicsState still has Hidden ARRIVAL_HELD_MS after the teleport
 * animation finished, and PORTAL_ARRIVAL_HELD_END once when that ends (ARRIVAL_HELD_ENDS), with how long it lasted.
 *
 * The cause of the prod case is unproven. Reading (docs/monitoring.md): `tp.lcOwed` true = our client never sent the
 * LoginComplete (ours). False = it went out and no un-hide came back: `tp.ageMs`, `tp.coTp` and `tp.echoMs` say whether
 * the server still runs the player, sends objects and takes positions. The GDL family and the AC1999 server un-hide at once on
 * LoginComplete (ExitPortal), so there it is a lost LoginComplete (`net`). Hidden is never a cloak: ACE's Cloaked /
 * Ethereal / NoDraw are other bits, and its OnTeleportComplete clears Hidden for a cloaked admin too.
 *
 * 16 s, not 15: LoginCompleteNotifier's safety valve fires 15 s after the animation, so `tp` shows what it did.
 */
export const PORTAL_ARRIVAL_HELD = 'portal_arrival_held' as const;
export const PORTAL_ARRIVAL_HELD_END = 'portal_arrival_held_end' as const;
export const ARRIVAL_HELD_MS = 16_000;
/** Per page in any six hours; an end is sent only for a start that was. */
export const MAX_ARRIVAL_HELD_EVENTS = 5;
/** `unhidden` = the server's SetState; `teleport` = another PlayerTeleport (a recall out of it); `left_world`. */
export const ARRIVAL_HELD_ENDS = ['unhidden', 'teleport', 'left_world'] as const;
export type ArrivalHeldEnd = typeof ARRIVAL_HELD_ENDS[number];
/** main.ts: where we are and what the client holds. `nearObjects`: server objects placed within 100 m of the player, ourselves left out. */
export interface ArrivalContext { cell: number | null; nearObjects: number; objects: number; parked: number }
/**
 * OBS.unasked-server-move (2026-12-20) — the server placed the player and no portal try was being watched. Prod, an
 * end-of-retail ACE fork: a character walking up a building's stairs got the portal-space tunnel and came out ~4 s
 * later in the same room, and nothing sent said which server message began it. One `portal_unasked_move` per placement:
 * - `via` `tp`: a PlayerTeleport (0xF751) that ended no watched portal try and arrived within UNASKED_SHORT_HOP_M of
 *   the last position the server was sent (the tunnel is retail's: SmartBox::HandlePlayerTeleport @ 0x00452150). A
 *   recall, a death or a command that lands farther is not reported.
 * - `via` `blip`: a forced position (the ObjectForcePosition stamp advanced; retail's SmartBox::BlipPlayer
 *   @ 0x00453940, no tunnel). `transition` = it crossed between the outdoor world and a sealed interior, so the page
 *   rebuilt its geometry (still no tunnel since BUG.forced-position-tunnel-in-buildings).
 * - `via` `recreate`: the player's own CreateObject came again in the world (the page runs its arrival, tunnel included).
 * `dist` / `dz`: m (0.1) from the last position the server was sent to the placement, 3-D and vertical (signed);
 * `sameBlock`: both in one landblock; `indoors`: the placement's cell is an interior (EnvCell) one; `tp`: the ledger.
 *
 * TELEM.unasked-move-place-and-contact (2026-12-21) — where it happened and what ground contact the server had been
 * told. Prod, stock ACE: a blip 31.5 m away and 11.5 m down, same landblock, outdoors. ACE's only cause for that is
 * its z-pos check (Player_Tick.cs:459-490): the requested position is in LastGroundPos's landblock and over 10 m above
 * it, over 1 s after the last jump, and its own physics has the player off a walkable; LastGroundPos is set only by an
 * AutonomousPosition whose contact byte is set (GameActionAutonomousPosition.cs:25-28). Read from ACE, not reproduced.
 * - `cell` / `fromCell`: the placement's cell and the cell of the last position sent, 8 hex digits (null: none sent).
 * - `contactSent`: the contact flag of the last AutonomousPosition sent; `apMs`: ms since it; `contactMs`: ms since
 *   the last one sent with contact set. All null when none went out since the last arrival (world entry, a
 *   PlayerTeleport and its arrival, the player's own CreateObject). A forced position does not start them again: ACE
 *   keeps LastGroundPos across its own reset.
 * - `groundDz`: z of the last position sent (MoveToState or AutonomousPosition) minus z of the last AutonomousPosition
 *   sent with contact set, m (0.1): the number ACE compares with 10.
 * - `airborne`: the movement code had the body off the ground at the event (the flag the contact byte is built from);
 *   `animAirborne`: the motion interp was off the ground (LeaveGround without HitGround: in the air or sliding).
 * Privacy: distances, world cells (a place in the game world) and closed tokens only (no position, name or guid).
 * At most MAX_UNASKED_EVENTS per page in any six hours (a restated arrival has its own cap: MON.unasked-move-arrival-restated below).
 *
 * TELEM.unasked-move-own-recall (2026-12-21) — did the player (or the game's rules) ask for it? Prod, stock ACE, end
 * of retail: three characters each got `via` `tp` 13.8-18.2 m into cell 0x01AC011F, which holds a Life Stone in the
 * stock world: their own lifestone recalls (or deaths) from within 50 m of the stone, reported as unasked.
 * - `recallMs`: ms since the page last sent a request that teleports its own player other than a portal Use: a
 *   recall game action (SELF_TELEPORT_ACTIONS) or a cast of a spell whose SpellTable type moves the caster
 *   (castTeleportsCaster). null: none since the last arrival, or the server refused it (RECALL_REFUSAL_CODES).
 * - `diedMs`: ms since the page saw its own player die (tick's `dead` turning true: the flag the death handling
 *   runs on). null: no death since the last arrival.
 * - `useMs`: ms since the page last sent a Use / UseWithTarget of any object (an NPC, lever or gem whose use
 *   teleports). Context only, never a verdict: most Uses teleport nobody.
 * For `tp` the three are measured to the PlayerTeleport (the time the server took to act; the wait in portal space
 * is not in them); for `blip` / `recreate` to the placement. They start again at each arrival, as the contact fields do.
 * Telemetry only: nothing is sent differently.
 *
 * TELEM.unasked-move-last-sends (2026-12-21) — which of our own sends could the server have answered? The AC1999
 * server forces a position from three places only (read from its source, not reproduced): a MoveToState whose
 * position is 10 m or more from its copy, a Jump 10 m or more from it, an AutonomousPosition 25 m or more from it.
 * `apMs` covers the third; these cover the other two, in every era (the sends are the shared ones):
 * - `mtsMs`: ms since the last MoveToState sent (MovementSync's 'mts' positions, a soul emote's included).
 * - `mtsDist`: m (0.1) from the position that MoveToState carried to the last position sent (the `from` of `dist`),
 *   measured the way `dist` is (sentDistance); 0 = the MoveToState was the last position sent.
 * - `jumpMs`: ms since the last Jump action sent (GameActionType.Jump 0xF61B, through actionSent).
 *   Since 2026-12-23 (BUG.jump-without-position) the Jump carries the body's Position at the take-off, as
 *   retail's does (JumpPack::Pack @ 00516d10). It is NOT counted as a position sent (`dist`'s `from`, `fromCell`,
 *   `groundDz`, `apMs`, `mtsMs` and the swept path are MoveToStates and AutonomousPositions only): ACE and
 *   ClassicACE never read it and the AC1999 codec replaces it with the last position sent; only GDL / GDLE
 *   servers take it as sent (and move their copy there when it is under 10 m from it). `jumpMs` names it.
 * TELEM.unasked-move-mts-source (2026-12-21) — what that MoveToState was, to name a MoveToState the server snapped
 * (AC1999 2026-12-21: `mtsDist` 54.4 from a MoveToState 200 ms after a teleport was placed, 26 ms before an
 * AutonomousPosition; nothing in a frame moves the body that far level, so the height is the suspect: an input's
 * MoveToState reads the last frame's floor height, which an outdoor arrival leaves as it was until the next frame):
 * - `mtsDz`: m (0.1), that MoveToState's z minus the last position sent's: the vertical part of `mtsDist`. Its size
 *   equal to `mtsDist` = only the height differed; 0 with a large `mtsDist` = a level gap.
 * - `mtsVia`: its caller (MovementSync MOVE_SEND_ORIGINS: `arrival` the teleport arrival's own, `event` an input's or
 *   a stop's, `update_*` the frame's, `held` the budget's, `position`; `emote` a soul emote's).
 * - `mtsFirst`: it went out before any AutonomousPosition since the arrival (no frame had reported the body yet).
 * TELEM.unasked-move-server-drift (2026-12-21) — whose copy moved? The AC1999 server simulates the player between our
 * packets from the last raw motion state a MoveToState gave it (its landblock tick runs update_object on players; a
 * MoveToState under 10 m is swept to, and left where it was when the sweep fails; an AutonomousPosition under 25 m is
 * placed), and drops, unanswered, a packet whose teleport or force-position stamp is older than its own. Prod: a snap
 * of 39.7 m on the flat, 4 s after the last AutonomousPosition, 33 ms after a MoveToState.
 * - `apDist`: m from the last AutonomousPosition's position to the last position sent. Near 0 = our body had not moved
 *   since that AutonomousPosition, so the server's copy did. Near `dist` = we moved that far with none sent.
 * - `apTo`: m from the last AutonomousPosition's position to where the server put us. Near 0 = the server's copy was
 *   still at our last AutonomousPosition (ours moved, or it took nothing since).
 * - `mtsCmd` / `mtsPrevCmd` / `mtsPrevMs`: the motion the last MoveToState carried (MovementSync
 *   moveToStateMotionCode: f b o s t r e; '' a standing stop), and the one before it with the ms since: what the server
 *   was simulating until the last one. `fr` there with a body that stood = our stop never went out.
 * - `mts5` / `ap5`: MoveToStates / AutonomousPositions sent in the last 5 s (capped 99).
 * - `apLead5` (BUG.server-runs-through-what-holds-us): of those AutonomousPositions, the ones sent only because the
 *   server's copy had run ahead of a held body (MovementSync.commandVelocity; never on ACE / ClassicACE).
 * - `moveMs`: ms since our own physics last moved the body (null: not since the arrival).
 * - `ctl`: the server had control of the body (CameraController.controlledByServer: keys apply nothing and send
 *   nothing); `keyHeld`: a movement key or autorun was held then (CameraController.movementInputHeld), so `ctl` with
 *   it false = the key came up under server control and no stop was sent; `smType` / `smFwd` / `smMs`: the last non-autonomous movement the server sent for our own body (its
 *   MovementType, its forward command's low 16 bits, ms since). Our body does not follow a type-0 forward command.
 * - `ownMove` (TELEM.unasked-move-own-moveto, 2026-12-27): the last MoveTo / TurnTo the server ordered of our own body,
 *   `[type, ms since it came, m from the body to its target then, how our MoveToManager ended it (MoveToEnd; null: still
 *   running), ms since that end, m the body had moved by then (or by the last order)]`. null: none since the arrival.
 *   `smType` keeps only the last movement, so a server walk ended by its own stop read as a body that stood for no reason.
 * - `stick` (TELEM.unasked-move-stick, 2026-12-29): the last sticky hold of our body (PlayerSticky), `[source, ms since it
 *   began, ms since it ended (null: still on), why (StickEnd), m the body moved in it, m from the body to our copy of the
 *   target, m from that copy to the last place the server gave for the target, ms since that place]`. null: none.
 * - `keyMs`: ms the longest-held movement key still in a CommandList has been down. null: none (autorun alone too).
 * - `resume`: `[ms, m]` since held keys took control back by themselves after a server motion, with no MoveToState since;
 *   null: no such run. `resumeMts`: the same reading at the last MoveToState, when that one ended such a run: a force the
 *   MoveToState itself drew has `resume` null and this set.
 * - `jump` (TELEM.blip-jump-skill, 2026-12-30): what that Jump was launched with, `[Jump skill, load (1 = 100 %), power 0-1,
 *   height m the formula gives (GetJumpHeight), highest m the body has been above its take-off]`. null: no Jump since the
 *   arrival. ACE puts a player back who is over 10 m above the last ground it was told, over 1 s after a jump, with Jump
 *   under 1000 (Player_Tick.cs:459), where the formula stays under 10 m: skill under 1000 with a height over 10 m would
 *   be our fault, a reached height well past the formula's a climb up a slope in the air.
 * - `castMs`: ms since the last spell cast sent.
 * - `stood` / `stoodMs` / `stoodAgo` (TELEM.unasked-move-stood-why): the last run of frames (300 ms or more) in which our
 *   body stood though its movement commands asked it to move: why (StandLedger: cause letter + ms, largest first), how
 *   long, and the ms since it ended (0: still standing). `fr` sent with `stood` = the server's copy ran while ours could not.
 * TELEM.unasked-move-echo-trail (2026-12-22) — the server's own copy, as it told us. The AC1999 server sends our own
 * position back after every AutonomousPosition it handles and once a second while its copy moves (Movement_UpdatePos),
 * so the positions it echoed before the snap say whether its copy was with us and left, or never came along.
 * - `echo`: the last echoes before the snap (at most 8, oldest first, none older than 10 s), each `[ms, d, dz, ap]`:
 *   ms before the snap, m (0.1) from the echoed position to the last position we had sent WHEN IT ARRIVED, the echoed
 *   z minus that position's z, and the ms that position had been sent before the echo (null: none sent).
 *   `d` near 0 then growing with nothing sent between = its simulation carried the copy off; `d` large throughout a
 *   run of our sends = our positions were not being applied (dropped, or its placement failed).
 * null: none since the last arrival (they share the contact fields' ledger, so they start again where those do, and
 * `via` `tp` reads the sends before the PlayerTeleport). Telemetry only.
 * TELEM.unasked-move-stop-overshoot (2026-12-22) — a snap right after a stop. Prod, AC1999, one dungeon, twice: the last
 * MoveToState a stop (`mtsCmd` `r` after `fr` / `tr`), nothing with a position sent for ~0.7 s, the echoes 0 → ~2 → ~7 m
 * from the stop point and the last of them forced at 6.8 / 7.1 m, under the 10 m at which the reference server's three
 * force sites act (its MoveToState, Jump and AutonomousPosition handlers; read, not reproduced: a local run of
 * run-stop bursts, turns through the release, stance toggles and jumps at the release forced nothing). To tell the
 * candidate causes apart:
 * - `stoodSeq` / `stoodSeqEnd` (TELEM.unasked-move-sequence, 2026-12-25): for a stand of over 1 s with cause `z`, what our
 *   sequence played and had queued 1 s into it and in its last such frame (CharacterAnimController.describeMotion).
 * - `bodyTo` / `bodyDist`: m (0.1) from where our body stood just before the placement was applied to the placement /
 *   to the last position sent. `bodyDist` near 0 = the body was where the server had last been told; `bodyTo` under
 *   `dist` = the server put us nearer to where the body really was.
 * - `fwdTo`: the horizontal part of body → placement along the body's facing, m (0.1): + ahead of us, − behind.
 *   Near +`bodyTo` = carried on along the run; near −`bodyTo` = put back; near 0 with a large `bodyTo` = sideways.
 * - `stanceMs`: ms since the last combat mode change sent (GameActionType.ChangeCombatMode 0x0053, through
 *   actionSent). The AC1999 server drops every MoveToState from that request until its stance motion ends.
 *   `jumpMs` and `castMs` (above) are the same kind of reading and are sent whenever one went out since the arrival.
 * - `mtsPrev2Cmd` / `mtsPrev2Ms`: the MoveToState before `mtsPrevCmd`, its motion letters and the ms since: the third
 *   of the last three.
 * - `fpWas` / `fpNow`: the ObjectForcePosition stamp we held before the forcing packet and the packet's (u16);
 *   `tpWas` / `tpNow`: the teleport stamp likewise. `fpNow` more than one past `fpWas` = a force we never received.
 * - `fFlags`: the forcing packet's PositionPack flags, low three bits (1 velocity present, 2 placement id present,
 *   4 grounded / contact); `fVel`: its velocity's size, m/s (0.1), null when it carried none. The AC1999 server's
 *   PositionPack writer never sends a velocity (docs/ac1999-support.md), so `fVel` is null there by construction.
 * TELEM.unasked-move-body-trail (2026-12-23) — what our body did after the last AutonomousPosition (BodyTrail.ts):
 * - `trail`: at most 5 samples of it since then (the last 4 s if that is longer), oldest first, each `[ms before the
 *   snap, m along the heading of that AutonomousPosition, m to its right, degrees turned right since]`. Empty: no
 *   AutonomousPosition since the last arrival or placement.
 * - `hit`: the last collision of our body in the last 10 s: `[ms before, kind, dying, m, wcid]`, kind `creature`,
 *   `player`, `object` (another server object: a door), `static`, `terrain` (a step refused with nothing hit: too
 *   steep, open sea, a ledge) or `cell`; m = from where the blocker stood for us to its last server position; wcid
 *   null for a player. It may be older than the AutonomousPosition: compare its ms with `apMs`.
 * - `hitAt` (TELEM.unasked-move-hit-object, 2026-12-24): `[id, x, y]` of that collision: the DAT id of what `hit` ran into
 *   (a static's Setup or GfxObj, a room's EnvCell; null: a server object, terrain) and where the body stood, m from
 *   the origin of `fromCell`'s landblock. The place to give tools/probe-stuck-spots.ts.
 * - `mtsPrevDist`: m from the position the MoveToState before the last one carried to the placement (`mtsPrevCmd`,
 *   `mtsPrevMs` are that MoveToState's).
 * - `turns` (TELEM.unasked-move-headings, 2026-12-26): `[server, mtsPrev2, mtsPrev, mts, ap]`, whole degrees right (+) or
 *   left of the way our body faced at the snap: the heading the forcing UpdatePosition carried (its copy's), then those
 *   our last three MoveToStates and last AutonomousPosition carried. Null: none sent, or not in the packet.
 * - `motion`: the motion our sequence was in when the body last moved, low 16 bits (0x05 walk, 0x07 run).
 * - `net` (TELEM.unasked-move-net, 2026-12-24): the connection's diagnostics at the snap. A snap back to where we stood
 *   seconds before, `echo` growing, with `resent` / `gapResent` up or `txUnacked` high = our positions never got there.
 * For `via` `tp` `trail` and `hit` are read at the PlayerTeleport (as `recallMs` is), not at the arrival.
 * TELEM.unasked-move-landing (2026-12-25) — where the player was put, and had we been there? Prod, a GDL-family Dark
 * Majesty server, one dungeon (block 0x0283), two players: a PlayerTeleport 1-8 m straight back in the same cell while
 * running. A fixed destination in the world, or the server putting the player back where it last had them?
 * - `land`: `[x, y, z]`, m (0.1), the placement in `cell`'s frame (the landblock's origin; null: no cell or position).
 * - `sentNearMs` / `sentNearDist`: of the positions sent since the last arrival, in the 5 s up to the last one sent (at
 *   most 99), the latest within 1 m of the placement (3-D, sentDistance: any cell, any landblock): ms before the
 *   placement, as `apMs` counts it, and m (0.1) from it. Null: none that close. The contact fields' ledger, so it
 *   starts again where they do.
 *   Null does not rule a put-back out: a runner's positions go about once a second, metres apart, and a GDL-family
 *   server may put the player back to where they entered the cell (docs/monitoring.md).
 *
 * TELEM.unasked-move-sent-path (2026-12-31) — which way had we come? Prod, a hut (0xB59D0103): the last position sent
 * named the room from 10.9 m away, in a room 7 m across. The distances fitted several ways in and none could be replayed.
 * - `sent`: the last positions sent (at most 6, oldest first, those of the 5 s up to the last), each
 *   `[ms before the placement, low 16 bits of the cell named, x, y, z]`, m (0.1) from `fromCell`'s landblock origin.
 *   A row whose place lies outside its own room = we named the wrong cell.
 *
 * The stamps and packet fields are null for `via` `tp` / `recreate` and for a forced position that did not come in an
 * UpdatePosition (a PrivateUpdatePosition); the body fields are null when the page could not read its body.
 *
 * MON.unasked-move-arrival-restated (2026-12-22) — a forced position that only says the arrival point again. Prod, end
 * of retail, one ACE fork (four events, three sessions): `via` `blip` `dist` 0 `dz` 0 with `mtsDist` 0, 19.6-62 s after
 * a PlayerTeleport, the LoginComplete still owed (`tp.lcOwed`) and the server's own state for us already un-Hidden
 * (`tp.hidden` false, `tp.ownState` 0x400408). Stock ACE cannot send it: it takes the next ObjectForcePosition stamp in
 * two places only (Player_Tick.cs:488 the z check, Player.cs:1148 the PKLite bump), drops every position while
 * Teleporting (Player_Tick.cs:417) and un-hides only on LoginComplete (Player_Location.cs:740-760). So that server
 * ends a slow teleport itself and forces the position it teleported to. Nothing moves and the tunnel is still up.
 * Such an event (`isArrivalRestated`) is still sent, but under its own cap (MAX_UNASKED_RESTATED_EVENTS), so a session
 * of slow teleports does not use up the page's MAX_UNASKED_EVENTS before a real snap. A forced position that follows
 * a MoveToState from somewhere else (`mtsDist` not 0: our own stale send) is not one. The AC1999 server's forced
 * position under a second after its PlayerTeleport (`tp.hidden` true; OBS.ac1999-blips-after-portal, cause unproven)
 * shares the cap; the monitor's filter drops only the un-Hidden kind.
 */
export const UNASKED_MOVE = 'portal_unasked_move' as const;
export const UNASKED_MOVE_VIAS = ['tp', 'blip', 'recreate'] as const;
export type UnaskedMoveVia = typeof UNASKED_MOVE_VIAS[number];
export const UNASKED_SHORT_HOP_M = 50;
export const MAX_UNASKED_EVENTS = 6;
/** MON.unasked-move-arrival-restated — the page's cap for forced positions that only restate an unfinished teleport's arrival. */
export const MAX_UNASKED_RESTATED_EVENTS = 3;
/**
 * MON.unasked-move-arrival-restated — a forced position that put the player where the unfinished teleport had put
 * them: the LoginComplete is owed, the placement is the last position sent (`dist` and `dz` 0 as reported, 0.1 m)
 * and so was the last MoveToState (`mtsDist` 0: nothing of ours since the arrival named another spot).
 */
export function isArrivalRestated(o: { via: UnaskedMoveVia; dist: number | null; dz: number | null; mtsDist: number | null; lcOwed: boolean }): boolean {
  return o.via === 'blip' && o.lcOwed === true && o.dist === 0 && o.dz === 0 && o.mtsDist === 0;
}
/**
 * TELEM.unasked-move-own-recall — the GameActions that ask the server to teleport the sender (@ac/network
 * GameActionType; ACE Player_Location.cs HandleActionTeleToHouse / TeleToLifestone / TeleToMarketPlace /
 * RecallAllegianceHometown / TeleToMansion / TeleToPkArena / TeleToPklArena): TeleToPklArena 0x0026, TeleToPkArena
 * 0x0027, TeleToLifestone 0x0063, TeleToHouse 0x0262, TeleToMansion 0x0278, TeleToMarketPlace 0x028D,
 * RecallAllegianceHometown 0x02AB. Every sender (the chat commands, main.ts's arena helpers) goes through
 * serializeTrackedGameAction → actionSent. The 1999 command table has none of them (lifestone recall was a spell).
 */
export const SELF_TELEPORT_ACTIONS: ReadonlySet<number> = new Set([0x0026, 0x0027, 0x0063, 0x0262, 0x0278, 0x028d, 0x02ab]);
/**
 * The WeenieErrors with which ACE's recall handlers refuse or cancel a recall (Player_Location.cs:59-640): the
 * recall the page asked for is not coming, so `recallMs` goes back to null and a later server teleport is not read
 * as the player's own. YoureTooBusy (0x001D) is left out: a second /ls during a running recall draws it and the
 * first recall still happens. A refusal outside this list (ACE's "not attuned to a sanctuary" chat line, another
 * emulator's own answer) leaves `recallMs` running; the reader's time bound is what limits it.
 */
export const RECALL_REFUSAL_CODES: ReadonlySet<number> = new Set([
  0x0414, // YouAreNotInAllegiance
  0x047f, // YouMustOwnHouseToUseCommand
  0x0480, // YourMonarchDoesNotOwnAMansionOrVilla
  0x0481, // YourMonarchsHouseIsNotAMansionOrVilla
  0x0482, // YourMonarchHasClosedTheMansion
  0x0498, // YouHaveMovedTooFar (the recall's own end check: over 8 m from where it began)
  0x04cc, // YouHaveBeenInPKBattleTooRecently
  0x054c, // YourAllegianceDoesNotHaveHometown
  0x055d, // ExitTrainingAcademyToUseCommand
  0x055f, // OnlyPKsMayUseCommand
  0x0560, // OnlyPKLiteMayUseCommand
  0x0593, // OlthoiCanOnlyRecallToLifestone
]);
/** GameActionType.UseWithTarget. */
const ACTION_USE_WITH_TARGET = 0x0035;
/** TELEM.unasked-move-last-sends — GameActionType.Jump. */
const ACTION_JUMP = 0xf61b;
/** GameActionType.ChangeCombatMode (TELEM.unasked-move-stop-overshoot: `stanceMs`). */
const ACTION_CHANGE_COMBAT_MODE = 0x0053;
/** SpellTable MetaSpellType (ACE SpellType.cs; the 1999 table uses the same numbers): PortalRecall, PortalSending, FellowPortalSending. */
const SPELL_PORTAL_RECALL = 6;
const SPELL_PORTAL_SENDING = 8;
const SPELL_FELLOW_PORTAL_SENDING = 13;

/**
 * TELEM.unasked-move-own-recall — a cast of this spell teleports its caster, read from the era's SpellTable type
 * (never a list of spell ids): PortalRecall (lifestone / portal / tie recalls) and PortalSending (lifestone
 * sending, the town and dungeon recalls) cast with no target or on ourselves, and FellowPortalSending on anyone
 * (the caster is in the fellowship it sends). PortalSummon is not one: its portal is then used, a watched try.
 */
export function castTeleportsCaster(metaSpellType: number | null | undefined, target: number | null, self: number | null): boolean {
  if (metaSpellType === SPELL_FELLOW_PORTAL_SENDING) return true;
  if (metaSpellType !== SPELL_PORTAL_RECALL && metaSpellType !== SPELL_PORTAL_SENDING) return false;
  return target === null || (self !== null && target >>> 0 === self >>> 0);
}
/** WeenieError codes kept per event. */
export const MAX_ERROR_CODES = 4;
/** A chat template's longest. */
export const MAX_TEMPLATE_CHARS = 96;

/** A portal object as the client sees it. */
export function isPortalObject(o: { itemType?: number; objectDescFlags?: number } | null | undefined): boolean {
  if (!o) return false;
  return (((o.objectDescFlags ?? 0) & ODF_PORTAL) !== 0) || (((o.itemType ?? 0) & ITEM_TYPE_PORTAL) !== 0);
}

/**
 * The player's body overlaps a portal's shape: horizontal distance within the portal's reach plus the
 * body's radius (touching counts: a solid portal stops the body at its edge), and the portal's base
 * between 1.5 m below the feet and 2 m above them. Render-frame metres.
 */
export function overlapsPortal(horizontalM: number, portalBaseAboveFeetM: number, reachM: number, bodyRadiusM: number): boolean {
  if (!Number.isFinite(horizontalM) || !Number.isFinite(portalBaseAboveFeetM)) return false;
  return horizontalM <= Math.max(0, reachM) + bodyRadiusM + 0.05 && portalBaseAboveFeetM >= -1.5 && portalBaseAboveFeetM <= 2;
}

/**
 * The body touches the portal the way a server transition finds it: any of the body's Setup spheres
 * within (radius sum) of any of the portal's, centres at the objects' origins plus each sphere's height
 * (both Setups' spheres sit on the vertical axis: the portal 0x020001B3 and the heritage bodies).
 * `portalBaseAboveFeetM` = the portal's origin height minus the feet. Empty shapes never touch.
 */
export function bodyTouchesPortal(
  horizontalM: number, portalBaseAboveFeetM: number,
  body: readonly { z: number; radius: number }[], portal: readonly { z: number; radius: number }[],
  toleranceM = 0,
): boolean {
  if (!Number.isFinite(horizontalM) || !Number.isFinite(portalBaseAboveFeetM)) return false;
  const tol = Number.isFinite(toleranceM) ? Math.max(0, toleranceM) : 0;
  for (const b of body) {
    for (const p of portal) {
      const dz = portalBaseAboveFeetM + p.z - b.z;
      if (Math.hypot(horizontalM, dz) <= b.radius + p.radius + tol) return true;
    }
  }
  return false;
}

/**
 * BUG.portal-walkin-body-spheres-unknown (2026-11-21) — the player's own body spheres as the touch check and the
 * sent-path judge need them ({ z: centre height above the feet, radius }), from the collision body's resolved
 * layout (DungeonCollision.bodySphereLayout: the player's Setup spheres × scale, the shapes ACE's transition
 * sweeps: PhysicsObj.transition → trans.InitSphere(PartArray.GetNumSphere(), sphere, Scale)). The player is never
 * a ServerObjectManager object (createObject skips our own guid), so the old lookup of its `physicsSpheres`
 * always came back empty and every walk-in was judged on the portal's part-array radius alone, horizontally.
 * null for no layout or no usable sphere.
 */
export function bodySpheresFromLayout(
  layout: { radius: number; heights: readonly number[] } | null | undefined,
): { z: number; radius: number }[] | null {
  if (!layout || !Number.isFinite(layout.radius) || !(layout.radius > 0)) return null;
  const out = layout.heights.filter((h) => Number.isFinite(h)).map((z) => ({ z, radius: layout.radius }));
  return out.length ? out : null;
}

/** A point in the server's frame: east, north, up (m), landblock × 192 m + the cell-local offset. */
export interface SentPoint { x: number; y: number; z: number }
/** TELEM.unasked-move-place-and-contact — what a sent position was: its cell, its message and its contact flag. */
export const MTS_VIAS = ['event', 'update_state', 'update_jump', 'update_turn', 'held', 'position', 'arrival', 'emote'] as const;
export type MtsVia = typeof MTS_VIAS[number];
export interface SentPositionInfo { cell: number; kind: 'ap' | 'mts'; contact: boolean; origin?: MtsVia; motion?: string; copyLead?: boolean; body?: BodyPose; /** AC heading (radians) the message carried. */ heading?: number }
/** TELEM.unasked-move-body-trail — our body in world m (x east, y north) and its AC heading (radians). */
export interface BodyPose { x: number; y: number; heading: number }
/** What the server has been sent since the last arrival (see UNASKED_MOVE). */
interface SentContact {
  cell: number | null; z: number | null;
  apAt: number | null; apContact: boolean | null;
  groundAt: number | null; groundZ: number | null;
  /** TELEM.unasked-move-last-sends — the last MoveToState (when, and the position it carried) and the last Jump. */
  mtsAt: number | null; mtsPoint: SentPoint | null;
  /** TELEM.unasked-move-mts-source — its caller, and whether no AutonomousPosition had gone since the arrival. */
  mtsVia: MtsVia | null; mtsFirst: boolean | null;
  jumpAt: number | null;
  /** TELEM.blip-jump-skill — see UNASKED_MOVE `jump`. */
  jump: JumpLaunch | null;
  /** TELEM.unasked-move-server-drift */
  apPoint: SentPoint | null;
  mtsCmd: string | null; mtsPrevCmd: string | null; mtsPrevAt: number | null;
  /** TELEM.unasked-move-stop-overshoot — the MoveToState before the previous one, and the last combat mode change sent. */
  mtsPrev2Cmd: string | null; mtsPrev2At: number | null;
  /** TELEM.unasked-move-body-trail — the previous MoveToState's position; the motion playing when the body last moved. */
  mtsPrevPoint: SentPoint | null; resumeMts: ResumeEntry | null; motion: number | null;
  /** TELEM.unasked-move-headings — what the last three MoveToStates (newest last) and the last AutonomousPosition carried. */
  mtsHeadings: (number | null)[]; apHeading: number | null;
  stanceAt: number | null;
  mtsTimes: number[]; apTimes: number[]; leadTimes: number[];
  /** TELEM.unasked-move-landing — the positions sent in the 5 s up to the last one, oldest first (two arrays in step). */
  path: SentPoint[]; pathTimes: number[]; pathCells: (number | null)[];
  bodyMovedAt: number | null;
  smType: number | null; smFwd: number | null; smAt: number | null;
  castAt: number | null;
}
/**
 * TELEM.unasked-move-stop-overshoot — what the forcing UpdatePosition carried beside its position: the
 * ObjectForcePosition and teleport stamps held before it and its own, its PositionPack flags, and its velocity's
 * size (m/s; null: none in the packet).
 */
export interface ForcedPacketInfo { fpWas: number; fpNow: number; tpWas: number; tpNow: number; flags: number; vel: number | null; /** AC heading, radians. */ heading?: number | null }
/** The size (m/s) of a packet's velocity; null when it carried none (or junk). */
export function velocitySize(x: number | undefined, y: number | undefined, z: number | undefined): number | null {
  if (typeof x !== 'number' || typeof y !== 'number' || typeof z !== 'number') return null;
  const v = Math.hypot(x, y, z);
  return Number.isFinite(v) ? v : null;
}
/** TELEM.blip-jump-skill — a Jump's inputs, the formula's height (m), and how high (m) over the take-off the body has been in it. */
export interface JumpLaunch { skill: number; load: number; power: number; height: number; reached: () => number | null }
/** TELEM.unasked-move-echo-trail */
export type OwnMoveEntry = [type: number, ms: number, toM: number | null, end: MoveToEnd | null, endMs: number | null, movedM: number | null];
export type EchoEntry = [ms: number, d: number | null, dz: number | null, ap: number | null];
const ECHO_KEPT = 8;
const ECHO_MAX_AGE_MS = 10_000;
const MOTION_CODE = /^[fbostre]{0,7}$/;
const RECENT_SENDS_MS = 5000;
const recentCount = (times: number[], at: number): number => {
  while (times.length && (at - times[0] > RECENT_SENDS_MS || times.length > 99)) times.shift();
  return times.length;
};
/** Whole degrees right (+) of `facing` that `h` is (AC headings, radians, counter-clockwise), -180..180. */
const degreesRight = (facing: number | null | undefined, h: number | null | undefined): number | null => {
  if (typeof facing !== 'number' || typeof h !== 'number' || !Number.isFinite(facing) || !Number.isFinite(h)) return null;
  return Math.round((wrapPi(facing - h) * 180) / Math.PI) + 0;
};
const noSends = (): SentContact => ({ cell: null, z: null, apAt: null, apContact: null, groundAt: null, groundZ: null, mtsAt: null, mtsPoint: null, mtsVia: null, mtsFirst: null, jumpAt: null, jump: null, apPoint: null, mtsCmd: null, mtsPrevCmd: null, mtsPrevAt: null, mtsPrev2Cmd: null, mtsPrev2At: null, mtsPrevPoint: null, resumeMts: null, motion: null, mtsHeadings: [null, null, null], apHeading: null, stanceAt: null, mtsTimes: [], apTimes: [], leadTimes: [], path: [], pathTimes: [], pathCells: [], bodyMovedAt: null, smType: null, smFwd: null, smAt: null, castAt: null });
const finiteSentPoint = (q: SentPoint | null): q is SentPoint => !!q && Number.isFinite(q.x) && Number.isFinite(q.y) && Number.isFinite(q.z);
/** The 3-D distance (m) between two server-frame points: `dist` and `mtsDist` of `portal_unasked_move`. null: one is unknown. */
export function sentDistance(a: SentPoint | null, b: SentPoint | null): number | null {
  return finiteSentPoint(a) && finiteSentPoint(b) ? Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z) : null;
}
/** TELEM.unasked-move-landing — [x, y, z] in the cell's frame, m (0.1). */
export type LandingPoint = [x: number, y: number, z: number];
/** TELEM.unasked-move-sent-path — one position sent, see UNASKED_MOVE's `sent`. */
export type SentRow = [ms: number, cell: number | null, x: number, y: number, z: number];
/** At most this many rows of `sent`. */
export const SENT_ROWS_MAX = 6;
/** TELEM.unasked-move-landing — a sent position this close (m) to the placement is "we were there". */
export const SENT_NEAR_M = 1;
/** The latest sent position within SENT_NEAR_M of `to`: when it was sent and how far off (m); null: none. */
function lastSentNear(s: SentContact, to: SentPoint | null): { at: number; dist: number } | null {
  for (let i = s.path.length - 1; i >= 0; i--) {
    const dist = sentDistance(s.path[i], to);
    if (dist !== null && dist <= SENT_NEAR_M) return { at: s.pathTimes[i], dist };
  }
  return null;
}
/** The last positions sent, for `sent` (oldest first); ages to `at`, places from the last named cell's landblock origin. */
function sentRows(s: SentContact, at: number, m: (v: number) => number): SentRow[] {
  const bx = s.cell === null ? 0 : ((s.cell >>> 24) & 0xff) * 192, by = s.cell === null ? 0 : ((s.cell >>> 16) & 0xff) * 192;
  const out: SentRow[] = [];
  for (let i = Math.max(0, s.path.length - SENT_ROWS_MAX); i < s.path.length; i++) {
    const p = s.path[i], c = s.pathCells[i];
    out.push([Math.min(86_400_000, Math.max(0, Math.round(at - s.pathTimes[i]))), c === null ? null : c & 0xffff, m(p.x - bx), m(p.y - by), m(p.z)]);
  }
  return out;
}

/** TELEM.unasked-move-own-recall — when the page last asked for a teleport of its own, died, or used something, since the last arrival. */
interface BodyReading { trail: TrailEntry[]; hit: HitEntry | null; hitAt: HitPlace | null }
interface AskedFor { recallAt: number | null; diedAt: number | null; useAt: number | null }
const nothingAsked = (): AskedFor => ({ recallAt: null, diedAt: null, useAt: null });

/**
 * `sameBlock` of `portal_unasked_move`: by the two cell ids' landblocks when both are known, else by the server-frame
 * points. A dungeon's cells keep local origins outside 0..192 (its rooms are laid out past the landblock's square),
 * so two rooms of one dungeon can fall in different 192 m squares (MON.unasked-move-dungeon-sameblock: prod
 * 2026-12-21, 0x01AC011B -> 0x01AC011F read sameBlock=false).
 */
export function sameLandblock(fromCell: number | null, toCell: number | null, from: SentPoint | null, to: SentPoint | null): boolean | null {
  if (fromCell !== null && toCell !== null && Number.isFinite(fromCell) && Number.isFinite(toCell)) return (fromCell >>> 16) === (toCell >>> 16);
  if (!from || !to) return null;
  return Math.floor(from.x / 192) === Math.floor(to.x / 192) && Math.floor(from.y / 192) === Math.floor(to.y / 192);
}

/** The server frame of a cell id + its local origin (a dungeon's cells share their landblock's frame). */
export function serverFramePoint(cellId: number, x: number, y: number, z: number): SentPoint {
  return { x: ((cellId >>> 24) & 0xff) * 192 + x, y: ((cellId >>> 16) & 0xff) * 192 + y, z };
}

/**
 * The TOUCH band: how far past the plain radius sum a walk-in may reach the server's collision, used only to
 * START a watch (main.ts portalUseCheck → bodyTouchesPortal / sweptPortalTouch), so a walk-in the server does
 * take in that band ends as `portal_used` instead of going unseen. It never makes a silent walk-in a finding:
 * that is judged at the plain radius sum (SENT_JUDGE_TOLERANCE_M).
 * Live, local ACE, the same Setup spheres (portal 0x020001B3 / 0x020005D6 r 1.357 at 1.42 m, human r 0.48 at
 * 0.475 / 1.35 m: sum 1.837 m), closest horizontal pass of the body centre:
 * - 2026-11-13 graze, Holtburg spawned 1087 (flat): 1.93 / 1.94 / 1.97 / 1.99 / 2.00 m teleported;
 * - 2026-11-21 graze, Holtburg spawned 1087: 1.67-1.73 and 1.94 m teleported, 2.00 m did not; the 1.94 m pass
 *   teleported with NO event (3-D 1.941 m > sum + 0.1: the old 0.1 m band never started its watch);
 * - 2026-11-21 pass (stock 24436 in place at 0x9E440021, walking north): west side (portal base +0.06..0.13 m
 *   above the feet) 1.84 teleported, 1.92 / 1.94 / 2.01 did not; east side (base -0.20) 1.80 teleported,
 *   1.90 / 1.92 / 1.97 did not.
 * So the server's outdoor reach on the same spheres varies by site within (sum, about sum + 0.17]: 0.2 m covers
 * every teleport measured (2.00 m flat = 3-D 2.001 m).
 */
export const SERVER_REACH_TOLERANCE_M = 0.2;
/**
 * BUG.portal-walkin-sent-judge-plain-sum (2026-11-21) — the tolerance a silent walk-in's SENT path is judged
 * with: none. A walk-in is `portal_use_failed` only when the sent path came within the plain radius sum; one that
 * reached only into the touch band is `portal_rim_brush` (Coldeve 24436 above: 1.92 m passes on both sides,
 * sentDz 0.1 / -0.22, never teleported, and with the 0.1 m band each posted a false `portal_use_failed`).
 */
export const SENT_JUDGE_TOLERANCE_M = 0;
/**
 * BUG.portal-rim-brush-indoor-reach (2026-11-13) — indoors (an EnvCell portal) the server's reach is the plain
 * radius sum. Live on local ACE (end of retail), tools/probe-portal-walk-in.ts graze: a spawned 1087 in the
 * EnvCells 0x01110108 ("Storage") and 0x00070143 ("Town Network"), passes of the body centre at 1.41 / 1.52 /
 * 1.64 / 1.76 m teleported; 1.85 / 1.86 / 1.90 / 1.90 m did not (no WeenieError, no teleport, and the page
 * reported `portal_use_failed` with sentReached true), nor did 1.98-2.30 m. The 0.1 m band misfiled prod
 * traces 80bb16163b8ab6fb (2026-11-10, cell 0x01110105, sentClosest 1.88) and fa1539f3d8670e79 (2026-11-13,
 * portal cell 0x0007012a, sentClosest 1.91) as findings. The 2026-11-08 rim strafes that teleported at up to
 * 1.92 m from a standing teleloc (0x01AA010D, indoors) were moves INTO the portal: re-run 2026-11-13
 * (probe-portal-walk-in.ts rim, 0x01110108, teleloc'd at 1.80 / 1.88 / 1.92 m), the strafe that pointed at
 * the portal teleported from every distance, and every tangent move (forward or strafe) from every distance,
 * 1.80 included, did not.
 */
export const SERVER_REACH_TOLERANCE_INDOOR_M = 0;

/**
 * The touch band (see SERVER_REACH_TOLERANCE_M) for a portal in `portalCell` (fall back to the player's cell when
 * the portal's is unknown): an EnvCell (low 16 bits >= 0x0100) gets SERVER_REACH_TOLERANCE_INDOOR_M, a
 * landcell or an unknown cell SERVER_REACH_TOLERANCE_M. Only starts watches; the verdict uses SENT_JUDGE_TOLERANCE_M.
 * One rule in every era: the measurements are ACE; GDLE and the AC1999 server have none either way and ran
 * the one outdoor-measured band until now.
 */
export function serverReachTolerance(portalCell: number | null | undefined, playerCell?: number | null): number {
  const cell = portalCell ?? playerCell ?? null;
  if (cell === null || !Number.isFinite(cell)) return SERVER_REACH_TOLERANCE_M;
  return ((cell >>> 0) & 0xffff) >= 0x100 ? SERVER_REACH_TOLERANCE_INDOOR_M : SERVER_REACH_TOLERANCE_M;
}
/**
 * A sent segment that starts nearest the portal and leaves it at more than this cosine to the outward
 * direction is a move out of the overlap: ACE reports no collision for it (live 2026-11-08: backing straight
 * out from 1.70 m never teleported; a strafe along the rim, cosine ~0, always did).
 */
export const SENT_OUTWARD_COS = 0.5;

/** One sent segment against a portal: its nearest horizontal approach, and whether the server's sweep reaches the portal on it. */
export interface SentSegmentReach {
  closest: number; reached: boolean;
  /** The portal's origin height minus the sent body's (feet) at the segment's horizontal nearest point, m. */
  dz: number;
}

/**
 * The server's swept move from `a` to `b` (two positions it was sent, body origins) against the portal at
 * `portal`: `closest` = the segment's nearest horizontal approach to the portal's centre (comparable with
 * the body's `closest`); `reached` = some pair of the body's and the portal's Setup spheres (the shapes
 * bodyTouchesPortal tests, on the vertical axis) comes within their radius sum + `toleranceM` (serverReachTolerance) on
 * the way, moving in or along (a chord that dips inside counts even with both ends outside), not leaving
 * an overlap it started in. A segment with no length is no move (standing still collides with nothing).
 * With either shape unknown, the portal's part-array `fallbackReach` stands in, horizontally.
 */
export function sentPathReach(
  a: SentPoint, b: SentPoint, portal: SentPoint,
  body: readonly { z: number; radius: number }[] | null | undefined,
  portalSpheres: readonly { z: number; radius: number }[] | null | undefined,
  fallbackReach: number,
  toleranceM: number = SENT_JUDGE_TOLERANCE_M,
): SentSegmentReach {
  const tol = Number.isFinite(toleranceM) ? Math.max(0, toleranceM) : SENT_JUDGE_TOLERANCE_M;
  const dx = b.x - a.x, dy = b.y - a.y, dz = b.z - a.z;
  // Horizontal nearest approach.
  const h2 = dx * dx + dy * dy;
  const th = h2 > 0 ? Math.min(1, Math.max(0, ((portal.x - a.x) * dx + (portal.y - a.y) * dy) / h2)) : 0;
  const closest = Math.hypot(a.x + th * dx - portal.x, a.y + th * dy - portal.y);
  const nearDz = portal.z - (a.z + th * dz);
  const len = Math.hypot(dx, dy, dz);
  if (!(len > 1e-4)) return { closest, reached: false, dz: nearDz };
  const pairs: { off: number; r: number; horizontal: boolean }[] = [];
  if (body?.length && portalSpheres?.length) {
    for (const s of body) for (const p of portalSpheres) pairs.push({ off: p.z - s.z, r: s.radius + p.radius + tol, horizontal: false });
  } else {
    pairs.push({ off: 0, r: Math.max(0, fallbackReach) + tol, horizontal: true });
  }
  let reached = false;
  for (const pr of pairs) {
    // The body sphere's centre moves a → b (offset by its height); the portal sphere's centre is fixed.
    const qx = portal.x - a.x, qy = portal.y - a.y, qz = pr.horizontal ? 0 : portal.z + pr.off - a.z;
    const sz = pr.horizontal ? 0 : dz;
    const l2 = dx * dx + dy * dy + sz * sz;
    if (!(l2 > 1e-8)) continue;
    const t = Math.min(1, Math.max(0, (qx * dx + qy * dy + qz * sz) / l2));
    const d = Math.hypot(a.x + t * dx - portal.x, a.y + t * dy - portal.y, pr.horizontal ? 0 : a.z + t * dz - (portal.z + pr.off));
    if (d > pr.r) continue;
    if (t > 0) { reached = true; break; }
    // Nearest at the start: a move along the rim counts, a move out of the overlap does not.
    const out = Math.hypot(qx, qy, qz);
    const cos = out > 1e-6 ? -(qx * dx + qy * dy + qz * sz) / (out * Math.sqrt(l2)) : 1;
    if (cos <= SENT_OUTWARD_COS) { reached = true; break; }
  }
  return { closest, reached, dz: nearDz };
}

/**
 * The reach a silent walk-in is judged against (reported as `sentReach`): the largest body/portal radius sum, or
 * the part-array reach with either shape unknown, + SENT_JUDGE_TOLERANCE_M (0: the plain sum, indoors and out).
 */
export function sentReachOf(s: Pick<PortalSnapshot, 'reach' | 'bodySpheres' | 'portalSpheres' | 'portalCell' | 'playerCell'>): number {
  let sum = 0;
  if (s.bodySpheres?.length && s.portalSpheres?.length) {
    for (const b of s.bodySpheres) for (const p of s.portalSpheres) sum = Math.max(sum, b.radius + p.radius);
  } else {
    sum = Math.max(0, s.reach || 0);
  }
  return sum + SENT_JUDGE_TOLERANCE_M;
}

/**
 * BUG.portal-walkin-sent-judge-plain-sum — the body's move since the last 100 ms check against a portal, as a
 * touch: the nearest horizontal point of the segment prev → now (feet heights interpolated), so a graze that
 * crosses the band between two checks still starts a watch. `prev` null = the point `now` alone. Render frame:
 * x / z horizontal, y up; `portalBaseY` = the portal's origin height. Returns whether it touches and the
 * horizontal distance it was judged at.
 */
export function sweptPortalTouch(
  prev: { x: number; y: number; z: number } | null, now: { x: number; y: number; z: number },
  portal: { x: number; baseY: number; z: number },
  body: readonly { z: number; radius: number }[], portalSpheres: readonly { z: number; radius: number }[],
  toleranceM = 0,
): { touching: boolean; horizontal: number } {
  const a = prev ?? now;
  const dx = now.x - a.x, dz = now.z - a.z;
  const h2 = dx * dx + dz * dz;
  const t = h2 > 1e-12 ? Math.min(1, Math.max(0, ((portal.x - a.x) * dx + (portal.z - a.z) * dz) / h2)) : 1;
  const horizontal = Math.hypot(a.x + t * dx - portal.x, a.z + t * dz - portal.z);
  const feetY = a.y + t * (now.y - a.y);
  return { touching: bodyTouchesPortal(horizontal, portal.baseY - feetY, body, portalSpheres, toleranceM), horizontal };
}

/** A server chat line worth a template: it speaks of portals or teleports. */
const PORTAL_CHAT = /portal|teleport|destination|quest|recall|summon/i;

/** A chat line as a template: printable ASCII, every number (hex too) as '#', at most MAX_TEMPLATE_CHARS; null when not about portals. */
export function chatTemplate(text: string): string | null {
  if (!PORTAL_CHAT.test(text)) return null;
  const t = text
    .replace(/0x[0-9a-f]+/gi, '#')
    .replace(/[0-9]+(?:\.[0-9]+)?/g, '#')
    .replace(/[^\x20-\x7e]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TEMPLATE_CHARS);
  return t || null;
}

/** What main.ts reads off a portal and the player, at the try and at the end. */
export interface PortalSnapshot {
  wcid: number;
  itemType: number;
  descFlags: number;
  physicsState: number;
  useRadius: number;
  /** The portal's part-array radius (agent fixtureReach), m. */
  reach: number;
  /** Player → portal in the server's frame: east, north, up (m); null when either position is unknown. */
  rel: { dx: number; dy: number; dz: number } | null;
  playerCell: number | null;
  portalCell: number | null;
  /** BUG.portal-rim-brush-telemetry — the portal's origin in the server's frame (serverFramePoint); null/absent = unknown. */
  portalAt?: SentPoint | null;
  /** The player's and the portal's Setup spheres (the shapes bodyTouchesPortal tests); absent = unknown. */
  bodySpheres?: readonly { z: number; radius: number }[] | null;
  portalSpheres?: readonly { z: number; radius: number }[] | null;
  /**
   * OBS.portal-use-pk-status — the local player's raw PropertyInt.PlayerKillerStatus (134) as the client knows it
   * (PlayerDescription / PrivateUpdatePropertyInt); null/absent = unknown (no PlayerDescription value yet).
   */
  pk?: number | null;
  /** TELEM.portal-object-life — how the client came by its copy of the portal (ServerObjectManager.objectLife). */
  life?: ObjectLifeReading | null;
}

interface Ids { era: string; server: string | null; trace: string; build: string }

export interface PortalUseFailedEvent extends Ids {
  /**
   * `portal_refused`: the server answered the try with a refusal (a WeenieError, a portal chat line).
   * `portal_cancelled`: no refusal, and the player's own movement event went out while a Use was unanswered
   * (PORTAL_CANCELLED: ACE ends the walk and the use on it).
   * `portal_rim_brush`: a silent walk-in whose SENT path never came within the server's collision reach
   * (BUG.portal-rim-brush-telemetry): the body brushed the rim between positions the server was told.
   */
  outcome: 'portal_use_failed' | 'portal_refused' | 'portal_cancelled' | 'portal_rim_brush';
  trigger: PortalTrigger;
  wcid: number;
  itemType: number;
  descFlags: number;
  physicsState: number;
  ethereal: boolean;
  reportCollisions: boolean;
  /** m, 0.01. */
  useRadius: number;
  reach: number;
  /**
   * Player → portal at the try, server frame (east, north, up), m 0.1; and the horizontal distance at the
   * try and at the end. "Player" is the last AutonomousPosition sent (where the server was last told we
   * are), not the body: walking in, it trails the body by up to a second of running.
   */
  dx: number | null;
  dy: number | null;
  dz: number | null;
  dist: number | null;
  endDist: number | null;
  /** Cells, 8 hex digits: the player's at the try and the portal's. */
  playerCell: string | null;
  portalCell: string | null;
  /** The client sent a Use; when it did not for a use, why (PORTAL_USE_HELD). */
  useSent: boolean;
  held: PortalUseHeld | null;
  /** Uses of this portal during the watch (a player double-clicking again counts). */
  attempts: number;
  /** The body overlapped the portal at some point during the watch. */
  overlapped: boolean;
  /** The body's closest horizontal approach to the portal's centre during the watch, m 0.01; null = not measured. */
  closest: number | null;
  /** The server moved the player during the watch (its MoveTo toward the portal). */
  serverWalk: boolean;
  /** The player's own movement keys moved them during the watch. */
  playerMoved: boolean;
  /** The UseDone code that came back (0 = done, no error); null = no UseDone. */
  useDone: number | null;
  /** Uses the client sent (of `attempts`), and those it held because a request was pending ('busy'). */
  sends: number;
  busyHeld: number;
  /** Server movements of the player during the watch (MoveToPosition / MoveToObject / TurnTo). */
  serverMoves: number;
  /** Movement input (a key in a movement list, or autorun) was held when the first Use went out; null = none went out. */
  keysAtSend: boolean | null;
  /** The player's own movement events (MoveToState) sent while a Use was unanswered (after its send, before a UseDone). */
  movesSent: number;
  /** UseDones in the watch, and ms from the first Use sent to the first UseDone. */
  useDones: number;
  firstUseDoneMs: number | null;
  /** WeenieError / WeenieErrorWithString codes that came back, in order. */
  weenieErrors: number[];
  /** Server chat lines in the watch, the first portal line's ChatMessageType and template. */
  chatLines: number;
  chatType: number | null;
  chatTemplate: string | null;
  /** From the try to the verdict. */
  waitedMs: number;
  /** A refusal that came before the watch began (PORTAL_EARLY_REFUSAL_MS): how many ms before; null = none. */
  refusalLeadMs: number | null;
  /**
   * BUG.portal-rim-brush-telemetry — the nearest horizontal approach (m 0.01) of the path the server was sent
   * (segments between consecutive MoveToState / AutonomousPosition positions, from the one before the watch
   * began), and whether it came within the server's collision reach (sentPathReach). null = no segment.
   */
  sentClosest: number | null;
  sentReached: boolean | null;
  /**
   * BUG.portal-rim-brush-indoor-reach — the reach `sentClosest` was judged against, m 0.01: the largest body/portal
   * Setup-sphere radius sum (or the part-array `reach` with either shape unknown) + serverReachTolerance for the
   * portal's cell (0.1 m on a landcell, 0 in an EnvCell). `reach` stays the portal's part-array radius.
   */
  sentReach: number | null;
  /**
   * BUG.portal-walkin-body-spheres-unknown — the portal's origin height minus the sent body's feet at the point of
   * `sentClosest`, m 0.01 (on a slope a horizontal graze is a wider 3-D one: ACE's touch is sphere to sphere).
   * null = no segment.
   */
  sentDz: number | null;
  /**
   * OBS.portal-use-server-walk-run — each server movement of the player in the watch, in order (at most
   * MAX_MOVE_RECORDS): its MovementType (6 MoveToObject, 7 MoveToPosition, 8 TurnToObject, 9 TurnToHeading)
   * and how our MoveToManager ended it (MOVE_TO_ENDS). Empty = no server movement.
   */
  moveTypes: number[];
  moveEnds: MoveToEnd[];
  /**
   * The last MoveTo (6 / 7) of the watch: the body's distance to its target point (body origin to the target's
   * origin, 3-D, m 0.01) when our client started it and when it ended (at the verdict while running); how far
   * the body moved from where it started (m 0.01); the ms it ran; and what the MoveToManager was doing at its
   * last 100 ms sample while running (MoveToManager.phase(); null = never sampled: it ended at once).
   * All null = no MoveTo in the watch.
   */
  moveDist: number | null;
  moveLeft: number | null;
  moveMoved: number | null;
  moveMs: number | null;
  movePhase: MoveToPhase | null;
  /**
   * Client actions sent after the first Use that stop ACE's move-to chain (CHAIN_BREAK_ACTIONS: a Jump, a Use of
   * another object, a pickup / inventory move, a melee attack…), and their GameActionType codes in order (at most
   * MAX_MOVE_RECORDS). MoveToStates are `movesSent`; a re-use of this portal is `attempts`.
   */
  chainBreaks: number;
  chainBreakTypes: number[];
  /**
   * OBS.portal-use-pk-status — the player's raw PlayerKillerStatus (PropertyInt 134; ACE Enum/PlayerKillerStatus.cs:
   * NPK 0x02, PK 0x04, Free 0x20, PKLite 0x40…) when the watch began; null = unknown. PK / PKLite = ACE ran this
   * use's walk on server physics (Player_Tick.cs FastTick, Player_Move2.cs CreateMoveToChain2).
   */
  pk: number | null;
  /** OBS.portal-fail-net-snapshot — the connection's bounded diagnostics at the verdict; absent = none known. */
  net?: PortalNetDiagnostics;
  /**
   * OBS.portal-fail-teleport-state — the session's teleport ledger at the verdict (TeleportLedger.ts): was a
   * LoginComplete owed (the server still Teleporting by our doing), and is the server taking our positions.
   */
  tp: TeleportState;
  /**
   * TELEM.portal-object-life (2026-12-29, BUG.portal-silent-no-teleport) — the client's copy of the portal at the try:
   * `coMs` ms since its CreateObject, `tps` PlayerTeleports since then, `placedMs` ms since the server last placed it,
   * `outs` how often its cell was released (queued for destruction), `shownMs` / `outMs` ms since it was last shown
   * again and how long it had been out, `revived` re-made from the kept record rather than by a CreateObject. A use ACE
   * answers with UseDone 0 and no walk (Player_Use.cs:210-213) is of an object it no longer has: `outMs` near or over
   * 25 000 says the copy outlived the server's. Absent = unknown.
   */
  life?: ObjectLifeReading;
}

export const PORTAL_RIM_BRUSH = 'portal_rim_brush' as const;

export interface PortalUsedEvent extends Ids {
  outcome: 'portal_used';
  trigger: PortalTrigger;
  wcid: number;
  /** The try → PlayerTeleport (portal space starts). */
  ms: number;
  useSent: boolean;
  serverWalk: boolean;
  attempts: number;
  /**
   * MON.academy-courtyard-walkin-unasked — true: no check had started a watch, the walk-in was found when the teleport
   * came. With it: the sent path's nearest horizontal approach (m 0.01), ms since the last check, and PORTAL_MISSED_AS.
   * `ms` then counts from the sent move that reached the portal.
   */
  atTeleport?: true;
  sentClosest?: number;
  checkMs?: number | null;
  missedAs?: PortalMissedAs;
}

/** OBS.portal-use-late-reply — the follow-up to a `portal_use_failed`: what the server said after the verdict. */
export interface PortalLateReplyEvent extends Ids {
  outcome: 'portal_late_reply';
  trigger: PortalTrigger;
  wcid: number;
  /** The failure's waitedMs (the try → its verdict). */
  waitedMs: number;
  lateReplyType: LateReplyType;
  /** The try → the late answer, ms (the same clock as waitedMs); null when nothing answered (none / new_try / left_world). */
  lateReplyMs: number | null;
  /** The UseDone or WeenieError code, or the MovementType of a server movement; null otherwise. */
  lateCode: number | null;
  /**
   * GameActions other than movement the page sent between the verdict and the late answer (a cast's UseDone or a "You're too busy!"
   * answers its own action): 0 = the answer can only be this try's.
   */
  lateActions: number;
  /** OBS.portal-fail-net-snapshot — the connection's bounded diagnostics when this event was built; absent = none known. */
  net?: PortalNetDiagnostics;
}

/** OBS.unasked-server-move — see UNASKED_MOVE. */
export interface PortalUnaskedMoveEvent extends Ids {
  outcome: typeof UNASKED_MOVE;
  via: UnaskedMoveVia;
  dist: number | null;
  dz: number | null;
  sameBlock: boolean | null;
  indoors: boolean;
  transition: boolean;
  cell: string | null;
  fromCell: string | null;
  /** TELEM.unasked-move-landing — see UNASKED_MOVE. */
  land: LandingPoint | null;
  sentNearMs: number | null;
  sentNearDist: number | null;
  /** TELEM.unasked-move-sent-path — see UNASKED_MOVE. */
  sent: SentRow[];
  contactSent: boolean | null;
  contactMs: number | null;
  apMs: number | null;
  groundDz: number | null;
  airborne: boolean | null;
  animAirborne: boolean | null;
  /** MON.academy-courtyard-walkin-unasked — `tp` only: the nearest portal's horizontal distance from the last position sent, m 0.1; null = none held. */
  portalM: number | null;
  /** TELEM.unasked-move-own-recall — ms since the page's own recall request / its player's death / its last Use; null = none. */
  recallMs: number | null;
  diedMs: number | null;
  useMs: number | null;
  /** TELEM.unasked-move-last-sends — ms since the last MoveToState sent, its position's distance from the last position sent (m), ms since the last Jump sent; null = none. */
  mtsMs: number | null;
  mtsDist: number | null;
  jumpMs: number | null;
  /** TELEM.blip-jump-skill — [skill, load, power, formula height, height reached]. */
  jump: [number, number, number, number, number | null] | null;
  /** TELEM.unasked-move-mts-source — that MoveToState's z minus the last position sent's (m), its caller, and whether it went before any AutonomousPosition since the arrival; null = none. */
  mtsDz: number | null;
  mtsVia: MtsVia | null;
  mtsFirst: boolean | null;
  /** TELEM.unasked-move-server-drift — see UNASKED_MOVE. */
  apDist: number | null;
  apTo: number | null;
  mtsCmd: string | null;
  mtsPrevCmd: string | null;
  mtsPrevMs: number | null;
  mts5: number;
  ap5: number;
  apLead5: number;
  moveMs: number | null;
  ctl: boolean | null;
  keyHeld: boolean | null;
  /** TELEM.unasked-move-stick — see UNASKED_MOVE and StickLedger. */
  keyMs: number | null;
  resume: ResumeEntry | null;
  resumeMts: ResumeEntry | null;
  smType: number | null;
  smFwd: number | null;
  smMs: number | null;
  /** TELEM.unasked-move-own-moveto — see UNASKED_MOVE. */
  ownMove: OwnMoveEntry | null;
  /** TELEM.unasked-move-stick — see UNASKED_MOVE and StickLedger. */
  stick: StickEntry | null;
  castMs: number | null;
  /** TELEM.unasked-move-stood-why — see UNASKED_MOVE and StandLedger. */
  stood: string | null;
  stoodMs: number | null;
  stoodAgo: number | null;
  /** TELEM.unasked-move-sequence — see UNASKED_MOVE and StandLedger. */
  stoodSeq: string | null;
  stoodSeqEnd: string | null;
  /** TELEM.unasked-move-stop-overshoot — see UNASKED_MOVE. */
  bodyTo: number | null;
  bodyDist: number | null;
  fwdTo: number | null;
  stanceMs: number | null;
  mtsPrev2Cmd: string | null;
  mtsPrev2Ms: number | null;
  fpWas: number | null;
  fpNow: number | null;
  tpWas: number | null;
  tpNow: number | null;
  fFlags: number | null;
  fVel: number | null;
  /** TELEM.unasked-move-echo-trail — see UNASKED_MOVE. */
  echo: EchoEntry[];
  /** TELEM.unasked-move-body-trail — see UNASKED_MOVE and BodyTrail. */
  trail: TrailEntry[];
  hit: HitEntry | null;
  /** TELEM.unasked-move-hit-object — see UNASKED_MOVE and BodyTrail HitPlace. */
  hitAt: HitPlace | null;
  mtsPrevDist: number | null;
  /** TELEM.unasked-move-headings — see UNASKED_MOVE. */
  turns: (number | null)[];
  motion: number | null;
  tp: TeleportState;
}

/** OBS.arrival-held-by-server — see PORTAL_ARRIVAL_HELD. */
export interface PortalArrivalHeldEvent extends Ids {
  outcome: typeof PORTAL_ARRIVAL_HELD | typeof PORTAL_ARRIVAL_HELD_END;
  /** ms since the teleport animation finished. */
  heldMs: number;
  /** The end event only. */
  endedBy?: ArrivalHeldEnd;
  /** The arrival was the login's, not a PlayerTeleport's. */
  login: boolean;
  cell: string | null;
  nearObjects: number | null;
  objects: number | null;
  /** Messages waiting for an object the client does not hold. */
  parked: number | null;
  tp: TeleportState;
  net?: PortalNetDiagnostics;
}

export type PortalEvent = PortalUseFailedEvent | PortalUsedEvent | PortalLateReplyEvent | PortalUnaskedMoveEvent | PortalArrivalHeldEvent;

export interface PortalUseReporterOptions {
  endpoint: string | null;
  build: string;
  trace: string;
  era: () => string;
  server: () => string | null;
  /** The portal and the player now; null when the object is gone. */
  snapshot: (guid: number) => PortalSnapshot | null;
  /** MON.academy-courtyard-walkin-unasked — the portals the client holds, and where our body is (server frame). */
  portals?: () => Iterable<number>;
  body?: () => SentPoint | null;
  /** TELEM.unasked-move-body-trail — a server object that blocked our body, for `hit`. */
  blocker?: BlockerLookup;
  /** TELEM.unasked-move-stick — our copy of an object and its last server place; read only when an event is built. */
  targetPlaces?: (guid: number) => TargetPlaces | null;
  /** OBS.arrival-held-by-server — what the client holds where the player stands. */
  arrivalContext?: () => ArrivalContext;
  now?: () => number;
  send?: TelemetrySend;
}

interface Watch {
  guid: number;
  trigger: PortalTrigger;
  startedAt: number;
  progressAt: number;
  snap: PortalSnapshot;
  useSent: boolean;
  held: PortalUseHeld | null;
  attempts: number;
  overlapped: boolean;
  closest: number | null;
  serverWalk: boolean;
  playerMoved: boolean;
  /** The body touched the portal after the player's own movement began (a use walked into it). */
  overlappedAfterMove: boolean;
  useDone: number | null;
  errors: number[];
  chatLines: number;
  chatType: number | null;
  chatTemplate: string | null;
  sends: number;
  busyHeld: number;
  serverMoves: number;
  keysAtSend: boolean | null;
  movesSent: number;
  useDones: number;
  firstSendAt: number | null;
  firstUseDoneMs: number | null;
  /** A Use went out and no UseDone has come back since. */
  useOutstanding: boolean;
  refusalLeadMs: number | null;
  sentClosest: number | null;
  sentDz: number | null;
  sentReached: boolean;
  /** OBS.portal-use-server-walk-run — the server movements (types / ends index-aligned), the running one, the last MoveTo. */
  moveTypes: number[];
  moveEnds: (MoveToEnd | null)[];
  move: MoveRecord | null;
  lastMoveTo: MoveRecord | null;
  chainBreaks: number;
  chainBreakTypes: number[];
}

/** One server movement our MoveToManager took (OBS.portal-use-server-walk-run). */
interface MoveRecord {
  type: number;
  /** Its slot in moveEnds; -1 past MAX_MOVE_RECORDS. */
  slot: number;
  startedAt: number;
  endedAt: number | null;
  end: MoveToEnd | null;
  start: MovePoint | null;
  target: MovePoint | null;
  /** The body at the last sample or at the end. */
  last: MovePoint | null;
  phase: MoveToPhase | null;
}

/** A portal refusal heard while no watch ran (BUG.portal-refusal-before-watch). */
interface EarlyRefusal {
  at: number;
  code: number | null;
  chatTemplate: string | null;
  chatType: number | null;
}

function safe<T>(f: (() => T) | undefined, fallback: T): T {
  if (!f) return fallback;
  try { return f(); } catch { return fallback; }
}
const r1 = (v: number): number => Math.round(v * 10) / 10;
const r2 = (v: number): number => Math.round(v * 100) / 100;
const cellHex = (c: number | null): string | null => (c === null || !Number.isFinite(c) || c === 0 ? null : (c >>> 0).toString(16).padStart(8, '0'));
const horiz = (rel: PortalSnapshot['rel']): number | null => (rel ? r1(Math.hypot(rel.dx, rel.dy)) : null);
const u32 = (v: number): number => (Number.isFinite(v) ? v >>> 0 : 0);
const finitePoint = (p: MovePoint | null | undefined): MovePoint | null =>
  (p && Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z) ? { x: p.x, y: p.y, z: p.z } : null);
const dist3 = (a: MovePoint | null, b: MovePoint | null): number | null => (a && b ? r2(Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)) : null);
/** OBS.portal-use-pk-status — a PlayerKillerStatus as reported: a non-negative integer (u32), else null (unknown). */
const ms = (v: number | null): number | null => (v === null || !Number.isFinite(v) ? null : Math.min(86_400_000, Math.max(0, Math.round(v))));
/** TELEM.portal-object-life — whole ms and counts, or nothing when unknown. */
const lifeField = (l: ObjectLifeReading | null | undefined): { life?: ObjectLifeReading } => (l
  ? { life: { coMs: ms(l.coMs) ?? 0, tps: l.tps, placedMs: ms(l.placedMs), outs: l.outs, shownMs: ms(l.shownMs), outMs: ms(l.outMs), revived: l.revived } }
  : {});
const pkOf = (v: number | null | undefined): number | null =>
  (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 0xffffffff ? v : null);
/** A MoveToManager completion status (CleanUpAndCallWeenie) with no named caller, as a MOVE_TO_ENDS token. */
/** m between two points, to 0.1; null when one is unknown. */
const pointsApart = (a: MovePoint | null, b: MovePoint | null): number | null =>
  (a && b ? Math.min(99_999, Math.round(Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) * 10) / 10) : null);
function endOfStatus(status: number): MoveToEnd {
  switch (u32(status)) {
    case 0: return 'arrived';
    case 0x36: return 'cancelled';
    case 0x37: case 0x38: return 'target_gone';
    case 0x3d: return 'too_far';
    default: return 'failed';
  }
}

export class PortalUseReporter {
  private readonly now: () => number;
  private readonly outbox: TelemetryOutbox;
  private watch: Watch | null = null;
  private readonly failedCap = new WindowCap(MAX_FAILED_EVENTS);
  private readonly usedCap = new WindowCap(MAX_USED_EVENTS);
  private readonly unaskedCap = new WindowCap(MAX_UNASKED_EVENTS);
  private readonly restatedCap = new WindowCap(MAX_UNASKED_RESTATED_EVENTS);
  /** OBS.unasked-server-move — the last position sent before the pending PlayerTeleport, and whether it ended no watch. */
  private tpFrom: SentPoint | null = null;
  private tpUnasked = false;
  /** guid → when its last event went (the per-portal rate). */
  private readonly lastEventAt = new Map<number, number>();
  /** Portals the body overlapped at the last check; null = take the next check as the baseline (after a teleport, at entry). */
  private overlapping: Set<number> | null = null;
  /** A portal refusal that came with no watch running; the next watch to start within PORTAL_EARLY_REFUSAL_MS takes it. */
  private early: EarlyRefusal | null = null;
  /** BUG.portal-watch-outlives-session — between worldLeft() and the next entry's reset(): no watch starts. */
  private outOfWorld = false;
  /** BUG.portal-rim-brush-telemetry — the last two points of the path the server was told (prev → last is its latest swept move). */
  private prevSent: SentPoint | null = null;
  private lastSent: SentPoint | null = null;
  /** MON.academy-courtyard-walkin-unasked — the moves the server was sent lately (none across a placement); the last check, and its touches that started no watch. */
  private walked: { a: SentPoint; b: SentPoint; at: number }[] = [];
  private checkAt: number | null = null;
  private pendingTouch = new Set<number>();
  private tpPortalM: number | null = null;
  /** TELEM.unasked-move-place-and-contact — the sends since the last arrival, and those a PlayerTeleport ended. */
  private sends: SentContact = noSends();
  private stand = new StandLedger();
  private tpSends: SentContact | null = null;
  /** TELEM.unasked-move-own-recall — what was asked for since the last arrival, and that as a PlayerTeleport found it (with its time). */
  private asked: AskedFor = nothingAsked();
  private tpAsked: (AskedFor & { at: number }) | null = null;
  private wasDead = false;
  /** OBS.portal-use-late-reply — a `portal_use_failed` still listening for a late answer. */
  private late: { trigger: PortalTrigger; wcid: number; startedAt: number; verdictAt: number; waitedMs: number; actions: number } | null = null;
  /** OBS.portal-fail-net-snapshot — the session connection's getDiagnostics (setNetDiagnostics). */
  private netDiagnostics: (() => unknown) | null = null;
  /** OBS.portal-fail-teleport-state — PlayerTeleports, their arrivals, LoginCompletes and position echoes this world session. */
  private readonly ledger = new TeleportLedger();
  private eventGate: (() => EventGateState | null) | null = null;
  /** OBS.arrival-held-by-server — when the last teleport animation finished with us still Hidden; null = not held. */
  private heldFrom: number | null = null;
  private heldSaid = false;
  private heldLogin = false;
  private readonly heldCap = new WindowCap(MAX_ARRIVAL_HELD_EVENTS);

  constructor(private readonly opts: PortalUseReporterOptions) {
    this.now = opts.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
    this.outbox = new TelemetryOutbox(opts.send ?? defaultTelemetrySend, this.now, true);
  }

  /**
   * OBS.portal-fail-net-snapshot — the session connection's diagnostics (ClientConnection / Connection1999 /
   * NetWorkerClient getDiagnostics; the connection is made after the reporter, and again on each connect).
   * null: none (the field is then left out).
   */
  setNetDiagnostics(read: (() => unknown) | null): void {
    this.netDiagnostics = read;
  }

  /** `{ net }` with the connection's bounded diagnostics now, else nothing. */
  private netField(): { net?: PortalNetDiagnostics } {
    if (!this.netDiagnostics) return {};
    try {
      const net = boundNetDiagnostics(this.netDiagnostics());
      return net ? { net } : {};
    } catch { return {}; }
  }

  /** The portal under watch (tests, the agent trace). */
  get watching(): number | null { return this.watch?.guid ?? null; }

  /**
   * The player used `guid`. `sent` false with `held` = the client kept the Use. Not a portal: nothing.
   * A use of the portal already watched counts as another attempt and restarts the wait.
   */
  useAttempt(
    guid: number, o: { itemType?: number; objectDescFlags?: number } | null | undefined, sent: boolean,
    held: PortalUseHeld | null = null, keysHeld?: boolean,
  ): void {
    if (!isPortalObject(o)) return;
    const at = this.now();
    let w = this.watch;
    if (w && w.guid === guid >>> 0) {
      w.attempts++;
      w.progressAt = at;
      if (sent) { w.useSent = true; w.held = null; } else if (!w.useSent) w.held = held;
    } else {
      this.begin(guid, 'use', at, sent, sent ? null : held);
      w = this.watch;
      if (!w) return;
    }
    if (!sent) { if (held === 'busy') w.busyHeld++; return; }
    w.sends++;
    w.useOutstanding = true;
    if (w.firstSendAt === null) { w.firstSendAt = at; w.keysAtSend = keysHeld ?? null; }
  }

  /**
   * The client sent a MoveToState (MovementSync). While a Use is unanswered ACE cancels the use's walk on it
   * (PORTAL_CANCELLED).
   */
  movementSent(): void {
    const w = this.watch;
    if (!w || !w.useOutstanding) return;
    w.movesSent++;
  }

  /**
   * The portals the player's body overlaps now (main.ts, every 100 ms in the world). A portal newly
   * overlapped starts a walk-in watch unless one is running for it; the first check after a teleport or
   * a world entry only records where the body stands (arriving on a portal is no try).
   * `selfMoved` false (BUG.portal-walkin-without-moving): the player's own movement did not move the body
   * since the last check, so a new touch is no try. It starts no watch and is left out of the overlap
   * set, so the first check the body does move while still touching starts it.
   */
  overlaps(guids: Iterable<number>, selfMoved = true): void {
    const now = new Set<number>();
    for (const g of guids) now.add(g >>> 0);
    this.checkAt = this.now();
    this.pendingTouch.clear();
    const before = this.overlapping;
    if (before === null) { this.overlapping = now; return; }
    for (const g of [...now]) {
      if (before.has(g)) continue;
      const w = this.watch;
      if (w && w.guid === g) {
        w.overlapped = true;
        if (w.playerMoved) w.overlappedAfterMove = true;
        w.progressAt = this.now();
        continue;
      }
      if (!selfMoved) { now.delete(g); this.pendingTouch.add(g); continue; }
      this.begin(g, 'walk_in', this.now(), false, null);
    }
    this.overlapping = now;
  }

  /** The body's horizontal distance (m) to the portal under watch now (main.ts, each check); keeps the closest. */
  approach(guid: number, horizontalM: number): void {
    const w = this.watch;
    if (!w || w.guid !== guid >>> 0 || !Number.isFinite(horizontalM) || horizontalM < 0) return;
    if (w.closest === null || horizontalM < w.closest) w.closest = horizontalM;
  }

  /**
   * A position went out to the server (MoveToState or AutonomousPosition, server frame): the server sweeps the
   * player from the last one to it (BUG.portal-rim-brush-telemetry).
   */
  positionSent(p: SentPoint, info?: SentPositionInfo): void {
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) return;
    const pt = { x: p.x, y: p.y, z: p.z };
    const s = this.sends;
    s.cell = info && Number.isFinite(info.cell) ? info.cell >>> 0 : null;
    s.z = p.z;
    const sentAt = this.now();
    s.path.push(pt); s.pathTimes.push(sentAt); s.pathCells.push(s.cell);
    const kept = recentCount(s.pathTimes, sentAt);
    while (s.path.length > kept) s.path.shift();
    while (s.pathCells.length > kept) s.pathCells.shift();
    if (info?.kind === 'ap') {
      const at = this.now();
      s.apAt = at;
      s.apContact = info.contact === true;
      if (s.apContact) { s.groundAt = at; s.groundZ = p.z; }
      s.apPoint = pt;
      s.apHeading = info.heading ?? null;
      if (info.body) this.trail.start(info.body.x, info.body.y, info.body.heading); else this.trail.clear();
      s.apTimes.push(at); recentCount(s.apTimes, at);
      if (info.copyLead) { s.leadTimes.push(at); recentCount(s.leadTimes, at); }
    } else if (info?.kind === 'mts') {
      s.mtsPrev2Cmd = s.mtsPrevCmd; s.mtsPrev2At = s.mtsPrevAt;
      s.mtsPrevCmd = s.mtsCmd; s.mtsPrevAt = s.mtsAt;
      s.mtsCmd = typeof info.motion === 'string' && MOTION_CODE.test(info.motion) ? info.motion : null;
      s.mtsAt = this.now();
      s.mtsPrevPoint = s.mtsPoint;
      s.mtsHeadings = [s.mtsHeadings[1], s.mtsHeadings[2], info.heading ?? null];
      s.mtsPoint = pt;
      s.mtsTimes.push(s.mtsAt); recentCount(s.mtsTimes, s.mtsAt);
      s.mtsVia = info.origin !== undefined && (MTS_VIAS as readonly string[]).includes(info.origin) ? info.origin : null;
      s.mtsFirst = s.apAt === null;
      // TELEM.unasked-move-stick — the server has been told of the run: a silent resume is over (kept with the MoveToState that said so).
      s.resumeMts = this.stickLedger.readResume(s.mtsAt);
      this.stickLedger.resumeOver();
    }
    if (this.lastSent) {
      this.sentSegment(this.lastSent, pt);
      this.walked.push({ a: this.lastSent, b: pt, at: sentAt });
      while (sentAt - this.walked[0].at > WALKED_IN_WINDOW_MS) this.walked.shift();
    }
    this.prevSent = this.lastSent;
    this.lastSent = pt;
  }

  /** The server placed the player (a teleport arrival, a forced position): the sent path starts again there, unswept. */
  positionPlaced(p: SentPoint | null): void {
    this.stickLedger.placed();
    this.trail.clear();
    this.walked = [];
    this.prevSent = null;
    this.lastSent = p && Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z) ? { x: p.x, y: p.y, z: p.z } : null;
  }

  /**
   * One swept move the server was sent, against the watched portal. A use's watch carries it too (evidence for a
   * use the player then walked into themselves), but only a walk-in is judged on it (the server walks a use in).
   */
  private sentSegment(a: SentPoint, b: SentPoint): void {
    const w = this.watch;
    if (!w || !w.snap.portalAt) return;
    // BUG.portal-walkin-sent-judge-plain-sum — judged at the plain radius sum; the band only starts watches.
    const r = sentPathReach(a, b, w.snap.portalAt, w.snap.bodySpheres, w.snap.portalSpheres, w.snap.reach,
      SENT_JUDGE_TOLERANCE_M);
    if (w.sentClosest === null || r.closest < w.sentClosest) { w.sentClosest = r.closest; w.sentDz = r.dz; }
    if (r.reached) w.sentReached = true;
  }

  /**
   * The server moved the player (a MoveTo / MoveToPosition, our own movement event). main.ts calls it just before
   * performServerMovement with the MovementType and what our MoveToManager is about to take
   * (OBS.portal-use-server-walk-run): `started` = it carries the data a move needs (serverMovementStarts), `at` =
   * the body, `target` = where a MoveTo heads (serverMovementTarget; null for a turn). Without a type only the
   * counts move.
   */
  serverMovement(type?: number, start?: { started: boolean; at: MovePoint | null; target: MovePoint | null }): void {
    if (type !== undefined && Number.isFinite(type)) {
      const at0 = finitePoint(start?.at), t = this.now();
      this.ownMove = { type: u32(type), at: t, from: at0, target: finitePoint(start?.target), end: null, endAt: null, movedM: null };
      if (start && !start.started) { this.ownMove.end = 'not_started'; this.ownMove.endAt = t; this.ownMove.movedM = 0; }
    }
    const w = this.watch;
    if (!w) { this.lateReply('server_move', type === undefined || !Number.isFinite(type) ? null : u32(type)); return; }
    const at = this.now();
    w.serverWalk = true;
    w.serverMoves++;
    w.progressAt = at;
    if (type === undefined || !Number.isFinite(type)) return;
    // A running move main.ts did not end first: the new one replaces it all the same.
    if (w.move && w.move.end === null) this.endMove(w, w.move, 'superseded', null, at);
    const slot = w.moveTypes.length < MAX_MOVE_RECORDS ? w.moveTypes.length : -1;
    if (slot >= 0) { w.moveTypes.push(u32(type)); w.moveEnds.push(null); }
    const rec: MoveRecord = {
      type: u32(type), slot, startedAt: at, endedAt: null, end: null,
      start: finitePoint(start?.at), target: finitePoint(start?.target), last: finitePoint(start?.at), phase: null,
    };
    w.move = rec;
    if (rec.type === 6 || rec.type === 7) w.lastMoveTo = rec;
    if (start && !start.started) this.endMove(w, rec, 'not_started', rec.start, at);
  }

  /**
   * Our MoveToManager ended the player's move (its onComplete: CleanUpAndCallWeenie's status). `reason` names a
   * caller that stopped it on purpose (main.ts); else the status says (endOfStatus). `at` = the body then.
   * A move the watch never saw start (it began before the watch) is ignored.
   */
  moveToEnded(status: number, reason: MoveToStopReason | null, at: MovePoint | null): void {
    const own = this.ownMove;
    if (own && own.end === null) {
      own.end = reason ?? endOfStatus(status);
      own.endAt = this.now();
      own.movedM = pointsApart(own.from, finitePoint(at));
    }
    const w = this.watch;
    const rec = w?.move;
    if (!w || !rec || rec.end !== null) return;
    this.endMove(w, rec, reason ?? endOfStatus(status), finitePoint(at), this.now());
  }

  /** TELEM.unasked-move-own-moveto — kept with or without a portal watch. */
  private ownMove: { type: number; at: number; from: MovePoint | null; target: MovePoint | null; end: MoveToEnd | null; endAt: number | null; movedM: number | null } | null = null;
  private ownMoveEntry(now: number): OwnMoveEntry | null {
    const o = this.ownMove;
    if (!o) return null;
    const ms = (t: number): number => Math.min(86_400_000, Math.max(0, Math.round(now - t)));
    return [Math.min(255, o.type), ms(o.at), pointsApart(o.from, o.target), o.end, o.endAt === null ? null : ms(o.endAt), o.movedM];
  }

  private endMove(w: Watch, rec: MoveRecord, end: MoveToEnd, at: MovePoint | null, now: number): void {
    rec.end = end;
    rec.endedAt = now;
    if (at) rec.last = at;
    if (rec.slot >= 0) w.moveEnds[rec.slot] = end;
  }

  /**
   * A GameAction went out (main.ts serializeTrackedGameAction; `useTarget` = a Use's object). One in
   * CHAIN_BREAK_ACTIONS after the watch's first Use stops ACE's move-to chain (OBS.portal-use-server-walk-run);
   * a Use of the watched portal is an attempt, counted there.
   */
  actionSent(actionType: number, useTarget?: number): void {
    if (this.late) this.late.actions++;
    const t = u32(actionType);
    // TELEM.unasked-move-own-recall — the page's own recall request, and its last Use of anything.
    if (SELF_TELEPORT_ACTIONS.has(t)) this.asked.recallAt = this.now();
    else if (t === ACTION_USE || t === ACTION_USE_WITH_TARGET) this.asked.useAt = this.now();
    // TELEM.unasked-move-last-sends — our own Jump, kept with the positions sent.
    else if (t === ACTION_JUMP) this.sends.jumpAt = this.now();
    // TELEM.unasked-move-stop-overshoot — our own combat mode change.
    else if (t === ACTION_CHANGE_COMBAT_MODE) this.sends.stanceAt = this.now();
    const w = this.watch;
    if (!w || w.firstSendAt === null) return;
    if (!CHAIN_BREAK_ACTIONS.has(t)) return;
    if (t === ACTION_USE && useTarget !== undefined && u32(useTarget) === w.guid) return;
    w.chainBreaks++;
    if (w.chainBreakTypes.length < MAX_MOVE_RECORDS) w.chainBreakTypes.push(t);
  }

  /**
   * TELEM.unasked-move-own-recall — a spell cast went out (main.ts sendCastAction): its SpellTable type, its target
   * (null: untargeted) and our own guid. One that teleports its caster (castTeleportsCaster) counts as a recall request.
   */
  castSent(metaSpellType: number | null | undefined, target: number | null, self: number | null): void {
    if (castTeleportsCaster(metaSpellType, target, self)) this.asked.recallAt = this.now();
    this.sends.castAt = this.now();
  }

  /** UseDone came back (0 = done). */
  useDone(code: number): void {
    const w = this.watch;
    if (!w) { this.lateReply('use_done', u32(code)); return; }
    if (w.useDone === null || code !== 0) w.useDone = u32(code);
    const at = this.now();
    w.progressAt = at;
    w.useDones++;
    w.useOutstanding = false;
    if (w.firstUseDoneMs === null && w.firstSendAt !== null) w.firstUseDoneMs = Math.max(0, Math.round(at - w.firstSendAt));
  }

  /** A WeenieError or WeenieErrorWithString came back (its code only). */
  weenieError(code: number): void {
    // TELEM.unasked-move-own-recall — the server refused or cancelled the recall: no teleport of our asking is coming.
    if (RECALL_REFUSAL_CODES.has(u32(code))) this.asked.recallAt = null;
    const w = this.watch;
    if (!w) {
      this.lateReply('weenie_error', u32(code));
      if (PORTAL_REFUSAL_CODES.has(u32(code))) this.hold({ code: u32(code), chatTemplate: null, chatType: null });
      return;
    }
    if (w.errors.length >= MAX_ERROR_CODES) return;
    w.errors.push(u32(code));
  }

  /** A server chat line (ServerMessage 0xF7E0): counted; the first portal line's template kept. */
  serverChat(text: string, chatType: number): void {
    const w = this.watch;
    if (!w) {
      const t = chatTemplate(text ?? '');
      if (t !== null) this.hold({ code: null, chatTemplate: t, chatType: u32(chatType) });
      return;
    }
    w.chatLines++;
    if (w.chatTemplate !== null) return;
    const t = chatTemplate(text ?? '');
    if (t !== null) { w.chatTemplate = t; w.chatType = u32(chatType); }
  }

  /**
   * MON.academy-courtyard-walkin-unasked — the portal the player had just walked into as a PlayerTeleport came: the
   * nearest one that a move sent in the last WALKED_IN_WINDOW_MS, or the body's since, went into (sentPathReach with
   * the touch band; standing in one or leaving it is no walk-in). null: none, or the player's own recall or death.
   */
  private walkedInto(at: number): { guid: number; at: number; closest: number } | null {
    this.tpPortalM = null;
    const recent = (t: number | null): boolean => t !== null && at - t < OWN_TELEPORT_MS;
    const last = this.lastSent;
    if (this.outOfWorld || !last) return null;
    const own = recent(this.asked.recallAt) || recent(this.asked.diedAt);
    const path = this.walked.filter((m) => at - m.at <= WALKED_IN_WINDOW_MS);
    const body = safe(this.opts.body, null);
    if (finiteSentPoint(body)) path.push({ a: last, b: body, at });
    let best: { guid: number; at: number; closest: number } | null = null;
    for (const g of safe(() => [...(this.opts.portals?.() ?? [])], [] as number[])) {
      const s = safe(() => this.opts.snapshot(g >>> 0), null);
      if (!s?.portalAt) continue;
      const m = Math.hypot(s.portalAt.x - last.x, s.portalAt.y - last.y);
      if (this.tpPortalM === null || m < this.tpPortalM) this.tpPortalM = m;
      if (own || !walkInActs(s.physicsState)) continue;
      let hit: number | null = null, closest = Infinity;
      for (const seg of path) {
        const r = sentPathReach(seg.a, seg.b, s.portalAt, s.bodySpheres, s.portalSpheres, s.reach, SERVER_REACH_TOLERANCE_M);
        if (!r.reached) continue;
        hit ??= seg.at;
        closest = Math.min(closest, r.closest);
      }
      if (hit !== null && (!best || closest < best.closest)) best = { guid: g >>> 0, at: hit, closest };
    }
    return best;
  }

  /** PlayerTeleport: the server took us (portal space starts). The watch ends well; overlaps re-baseline. */
  teleported(): void {
    this.arrivalHeldEnds('teleport');
    const missed = this.watch ? null : this.walkedInto(this.now());
    let found: Pick<PortalUsedEvent, 'atTeleport' | 'sentClosest' | 'checkMs' | 'missedAs'> = {};
    if (missed) {
      found = {
        atTeleport: true, sentClosest: r2(missed.closest), checkMs: this.checkAt === null ? null : Math.max(0, Math.round(this.now() - this.checkAt)),
        missedAs: this.overlapping?.has(missed.guid) ? 'inside' : this.pendingTouch.has(missed.guid) ? 'pending' : 'new',
      };
      this.lateReply('teleport', null); // before begin() ends it as a new try
      this.begin(missed.guid, 'walk_in', this.now(), false, null);
      const begun = this.watch as Watch | null;
      if (begun) begun.startedAt = missed.at;
    }
    this.walked = [];
    this.pendingTouch.clear();
    this.ledger.teleportReceived(this.now(), this.watch ? 'portal' : 'other');
    this.tpFrom = this.lastSent;
    this.tpSends = this.sends;
    this.sends = noSends();
    this.tpAsked = { ...this.asked, at: this.now() };
    this.tpUnasked = !this.watch;
    this.tpBody = this.tpUnasked ? this.readBody(this.now()) : null;
    this.lateReply('teleport', null);
    this.overlapping = null;
    this.early = null;
    this.prevSent = null;
    this.lastSent = null;
    const w = this.watch;
    this.watch = null;
    if (!w) return;
    const at = this.now();
    if (!this.allowed(w.guid, at) || !this.usedCap.take(at)) return;
    this.post({
      outcome: 'portal_used', ...this.ids(), trigger: w.trigger, wcid: u32(w.snap.wcid),
      ms: Math.max(0, Math.round(at - w.startedAt)), useSent: w.useSent, serverWalk: w.serverWalk, attempts: w.attempts, ...found,
    });
  }

  /**
   * OBS.unasked-server-move — the server placed the player at `to` (server frame): call it before positionPlaced.
   * `indoors`: the placement's cell is an interior one; `transition`: a forced position that changed the movement mode.
   * TELEM.unasked-move-stop-overshoot — `body`: where our body stands now, before the placement is applied (server
   * frame); `heading`: its AC heading (radians, 0 north, counter-clockwise: scene/AcHeading.ts); `pkt`: the forcing
   * UpdatePosition's stamps, flags and velocity.
   */
  serverMoved(
    via: UnaskedMoveVia, to: SentPoint | null,
    o: { indoors: boolean; transition?: boolean; cell?: number | null; airborne?: boolean | null; animAirborne?: boolean | null; controlled?: boolean | null; keyHeld?: boolean | null; keyMs?: number | null; body?: SentPoint | null; heading?: number | null; pkt?: ForcedPacketInfo | null },
  ): void {
    const from = via === 'tp' ? this.tpFrom : this.lastSent;
    const s = (via === 'tp' ? this.tpSends : this.sends) ?? noSends();
    const asked = via === 'tp' ? this.tpAsked : { ...this.asked, at: this.now() };
    const tpBody = this.tpBody;
    if (via === 'tp') {
      const unasked = this.tpUnasked;
      this.tpFrom = null;
      this.tpSends = null;
      this.tpAsked = null;
      this.tpBody = null;
      this.tpUnasked = false;
      if (!unasked) return;
    }
    const known = finiteSentPoint(from) && finiteSentPoint(to);
    const dist = sentDistance(from, to);
    const mtsDist = sentDistance(s.mtsPoint, from);
    if (via === 'tp' && (dist === null || dist > UNASKED_SHORT_HOP_M)) return;
    const m = (v: number): number => Math.round(Math.max(-99_999, Math.min(99_999, v)) * 10) / 10 + 0;
    const at = this.now();
    // MON.unasked-move-arrival-restated — its own cap: it never spends a real snap's.
    if (isArrivalRestated({ via, dist: dist === null ? null : m(dist), dz: known ? m(to.z - from.z) : null, mtsDist: mtsDist === null ? null : m(mtsDist), lcOwed: this.ledger.owed })) {
      if (!this.restatedCap.take(at)) return;
    } else if (!this.unaskedCap.take(at)) return;
    const before = (end: number, t: number | null): number | null => (t === null ? null : Math.min(86_400_000, Math.max(0, Math.round(end - t))));
    const since = (t: number | null): number | null => before(at, t);
    const dOrNull = (v: number | null): number | null => (v === null ? null : m(v));
    const body = finiteSentPoint(o.body ?? null) ? o.body! : null;
    const pkt = o.pkt ?? null;
    const cell = typeof o.cell === 'number' && Number.isFinite(o.cell) && o.cell !== 0 ? o.cell : null;
    const near = lastSentNear(s, to);
    const stamp = (v: number | undefined): number | null => (typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) & 0xffff : null);
    this.post({
      outcome: UNASKED_MOVE, ...this.ids(), via,
      dist: dist === null ? null : m(dist),
      dz: known ? m(to.z - from.z) : null,
      sameBlock: sameLandblock(s.cell, o.cell ?? null, known ? from : null, known ? to : null),
      indoors: o.indoors === true,
      transition: o.transition === true,
      cell: cellHex(o.cell ?? null),
      fromCell: cellHex(s.cell),
      land: cell !== null && finiteSentPoint(to) ? [m(to.x - ((cell >>> 24) & 0xff) * 192), m(to.y - ((cell >>> 16) & 0xff) * 192), m(to.z)] : null,
      sentNearMs: since(near?.at ?? null),
      sentNearDist: dOrNull(near?.dist ?? null),
      contactSent: s.apContact,
      contactMs: since(s.groundAt),
      apMs: since(s.apAt),
      groundDz: s.z !== null && s.groundZ !== null ? m(s.z - s.groundZ) : null,
      airborne: typeof o.airborne === 'boolean' ? o.airborne : null,
      animAirborne: typeof o.animAirborne === 'boolean' ? o.animAirborne : null,
      portalM: via === 'tp' ? dOrNull(this.tpPortalM) : null,
      recallMs: asked ? before(asked.at, asked.recallAt) : null,
      diedMs: asked ? before(asked.at, asked.diedAt) : null,
      useMs: asked ? before(asked.at, asked.useAt) : null,
      mtsMs: since(s.mtsAt),
      mtsDist: mtsDist === null ? null : m(mtsDist),
      jumpMs: since(s.jumpAt),
      jump: s.jump ? [Math.round(s.jump.skill), Math.round(s.jump.load * 100) / 100, Math.round(s.jump.power * 100) / 100, m(s.jump.height), dOrNull(s.jump.reached())] : null,
      mtsDz: finiteSentPoint(s.mtsPoint) && finiteSentPoint(from) ? m(s.mtsPoint.z - from.z) : null,
      mtsVia: s.mtsVia,
      mtsFirst: s.mtsFirst,
      apDist: dOrNull(sentDistance(s.apPoint, from)),
      apTo: dOrNull(sentDistance(s.apPoint, to)),
      mtsCmd: s.mtsCmd,
      mtsPrevCmd: s.mtsPrevCmd,
      mtsPrevMs: since(s.mtsPrevAt),
      mts5: recentCount(s.mtsTimes, at),
      ap5: recentCount(s.apTimes, at),
      apLead5: recentCount(s.leadTimes, at),
      moveMs: since(s.bodyMovedAt),
      ctl: typeof o.controlled === 'boolean' ? o.controlled : null,
      keyHeld: typeof o.keyHeld === 'boolean' ? o.keyHeld : null,
      keyMs: typeof o.keyMs === 'number' && Number.isFinite(o.keyMs) ? Math.min(86_400_000, Math.max(0, Math.round(o.keyMs))) : null,
      resume: this.stickLedger.readResume(at),
      resumeMts: s.resumeMts,
      smType: s.smType,
      smFwd: s.smFwd,
      smMs: since(s.smAt),
      ownMove: this.ownMoveEntry(at),
      stick: this.stickLedger.readStick(at, this.opts.targetPlaces),
      castMs: since(s.castAt),
      ...this.stand.read(at),
      bodyTo: dOrNull(sentDistance(body, to)),
      bodyDist: dOrNull(sentDistance(body, from)),
      fwdTo: body && finiteSentPoint(to) && typeof o.heading === 'number' && Number.isFinite(o.heading)
        ? m((to.x - body.x) * -Math.sin(o.heading) + (to.y - body.y) * Math.cos(o.heading)) : null,
      stanceMs: since(s.stanceAt),
      mtsPrev2Cmd: s.mtsPrev2Cmd,
      mtsPrev2Ms: since(s.mtsPrev2At),
      fpWas: stamp(pkt?.fpWas),
      fpNow: stamp(pkt?.fpNow),
      tpWas: stamp(pkt?.tpWas),
      tpNow: stamp(pkt?.tpNow),
      fFlags: pkt && Number.isFinite(pkt.flags) ? (pkt.flags >>> 0) & 7 : null,
      fVel: pkt && typeof pkt.vel === 'number' && Number.isFinite(pkt.vel) ? m(Math.min(1000, Math.abs(pkt.vel))) : null,
      echo: this.echoes.filter((e) => at - e.at <= ECHO_MAX_AGE_MS && at >= e.at).map((e): EchoEntry => [
        Math.round(at - e.at), dOrNull(e.d), dOrNull(e.dz), e.sentAt === null ? null : Math.max(0, Math.round(e.at - e.sentAt)),
      ]),
      ...(via === 'tp' && tpBody ? tpBody : this.readBody(at)),
      sent: sentRows(s, at, m),
      mtsPrevDist: dOrNull(sentDistance(s.mtsPrevPoint, to)),
      turns: [pkt?.heading, ...s.mtsHeadings, s.apHeading].map((h) => degreesRight(o.heading, h)),
      motion: s.motion,
      tp: this.teleportState(),
      ...this.netField(),
    });
  }

  /**
   * OBS.portal-fail-teleport-state — the position update after a PlayerTeleport was applied (main.ts
   * handleTeleportToPosition; the player's own CreateObject in the world too). The contact history starts again.
   */
  teleportArrived(): void { this.ledger.arrivalPlaced(this.now()); this.sends = noSends(); this.ownMove = null; this.asked = nothingAsked(); this.echoes = []; this.trail.clear(); this.lastHit.clear(); this.stickLedger.clear(); }

  /** OBS.portal-fail-teleport-state — the LoginComplete game action went to the connection. */
  loginCompleteSent(via: TeleportLcVia | null = null): void { this.ledger.loginCompleteSent(this.now(), via); }

  /** BUG.portal-space-body-not-held — our own PhysicsState's Hidden bit (main.ts applyPlayerPhysicsState). */
  ownHidden(hidden: boolean): void {
    this.ledger.ownHidden(hidden);
    if (!hidden) this.arrivalHeldEnds('unhidden');
  }

  /**
   * OBS.arrival-held-by-server — the teleport animation finished (GameUI onTeleportAnimationFinished, after the
   * LoginComplete was sent or left pending): the arrival is over on our side, and the server's un-hide is due.
   */
  teleportAnimationEnded(): void {
    if (this.outOfWorld || !this.ledger.isHidden) return;
    this.heldFrom = this.now();
    this.heldSaid = false;
    this.heldLogin = this.ledger.state(this.now(), null).tpRecv === 0;
  }

  /** ms since an arrival's animation finished with the server still holding us Hidden; null = not held (the agent tools read it). */
  arrivalHeldMs(): number | null { return this.heldFrom === null ? null : Math.max(0, this.now() - this.heldFrom); }

  private arrivalHeldEnds(by: ArrivalHeldEnd): void {
    const ms = this.arrivalHeldMs();
    const said = this.heldSaid;
    this.heldFrom = null;
    this.heldSaid = false;
    if (ms !== null && said) this.postArrivalHeld(PORTAL_ARRIVAL_HELD_END, ms, by);
  }

  private postArrivalHeld(outcome: PortalArrivalHeldEvent['outcome'], ms: number, endedBy?: ArrivalHeldEnd): void {
    const c = safe<ArrivalContext | null>(this.opts.arrivalContext, null);
    this.post({
      outcome, ...this.ids(), heldMs: Math.round(ms), ...(endedBy ? { endedBy } : {}), login: this.heldLogin,
      cell: cellHex(c?.cell ?? null), nearObjects: c?.nearObjects ?? null, objects: c?.objects ?? null, parked: c?.parked ?? null,
      tp: this.teleportState(), ...this.netField(),
    });
  }
  /** OBS.portal-own-physics-state — our own PhysicsState, whole (does the server's copy of us report collisions?). */
  ownState(state: number): void { this.ledger.ownState(state); }

  /** TELEM.unasked-move-stood-why — this frame's cause for a body that stood though asked to move; null: it moved or was not asked (main.ts, after the substeps). */
  bodyStood(cause: StoodCause | null, dtMs: number, sequence?: () => string): void { this.stand.frame(cause, dtMs, this.now(), sequence); }
  /** BUG.portal-space-body-not-held — a frame in which our own physics moved the body (main.ts, after the substeps). */
  bodyMoved(motion?: number): void {
    this.ledger.bodyMoved();
    this.sends.bodyMovedAt = this.now();
    this.sends.motion = typeof motion === 'number' && Number.isFinite(motion) ? (motion >>> 0) & 0xffff : null;
  }

  /** TELEM.blip-jump-skill — what the Jump just sent was launched with (main.ts, right after its actionSent). */
  jumped(launch: JumpLaunch): void { this.sends.jump = launch; }
  /** TELEM.unasked-move-body-trail — where our body is, every frame (main.ts, after its movement). */
  bodyAt(x: number, y: number, heading: number): void { this.trail.sample(this.now(), x, y, heading); this.stickLedger.bodyAt(x, y); }
  /** TELEM.unasked-move-stick — our body is held to a target from here (PlayerSticky); the guid only looks up its places. */
  stickBegan(source: StickSource, guid: number): void { this.stickLedger.stick(source, guid, this.now()); }
  stickEnded(why: StickEnd): void { this.stickLedger.unstick(why, this.now()); }
  /** TELEM.unasked-move-stick — held keys took control back by themselves, and no MoveToState says so (CameraController.useTime). */
  silentResume(): void { this.stickLedger.resume(this.now()); }
  private readonly stickLedger = new StickLedger();
  /** TELEM.unasked-move-body-trail — one physics step of our own body (LastHit.step). */
  bodyStep(hitKey: number | string | null, lostM: number, sliding: boolean, indoors: boolean, objId: number | null = null, x = NaN, y = NaN): void {
    this.lastHit.step(this.now(), hitKey, lostM, sliding, indoors, this.opts.blocker ?? null, objId, x, y);
  }
  private readonly trail = new BodyTrail();
  private readonly lastHit = new LastHit();
  /** Read at an unasked PlayerTeleport: the body is Hidden from then until the arrival. */
  private tpBody: BodyReading | null = null;
  private readBody(at: number): BodyReading {
    return { trail: this.trail.read(at), hit: this.lastHit.read(at), hitAt: this.lastHit.place(at, this.sends.cell) };
  }

  /** TELEM.unasked-move-server-drift — the server sent a non-autonomous movement for our own body (main.ts onLocalPlayerServerMotion). */
  ownServerMotion(movementType: number, forwardCommand: number): void {
    const s = this.sends;
    s.smType = Number.isFinite(movementType) ? Math.max(0, Math.min(255, Math.trunc(movementType))) : null;
    s.smFwd = Number.isFinite(forwardCommand) ? (forwardCommand >>> 0) & 0xffff : null;
    s.smAt = this.now();
    this.stickLedger.resumeOver(); // the server has the body again
  }

  /** OBS.arrival-held-by-server — a world object the server created (main.ts onObjectCreate; not us, nothing carried). */
  worldObjectCreated(): void { this.ledger.objectCreated(this.now()); }

  /** OBS.arrival-held-by-server — the server's own Age update for the player. */
  ageUpdated(): void { this.ledger.ageUpdated(this.now()); }

  /** BUG.portal-space-body-not-held — a tunnel viewport mounted (GameUI onPortalTunnelMounted). */
  tunnelMounted(ok: boolean): void { this.ledger.tunnelMounted(ok); }

  /** OBS.portal-fail-teleport-state — the server sent our own position (an UpdatePosition for the player; server frame). */
  serverEcho(p: SentPoint | null, teleportAhead = false): void {
    const at = this.now();
    this.ledger.selfEcho(at, p, teleportAhead);
    if (!finiteSentPoint(p)) return;
    // TELEM.unasked-move-echo-trail — measured now, against what the server had been sent when it said this.
    const ours = this.lastSent;
    const sentAt = Math.max(this.sends.apAt ?? -Infinity, this.sends.mtsAt ?? -Infinity);
    this.echoes.push({
      at,
      d: finiteSentPoint(ours) ? sentDistance(p, ours) : null,
      dz: finiteSentPoint(ours) ? p.z - ours.z : null,
      sentAt: Number.isFinite(sentAt) ? sentAt : null,
    });
    if (this.echoes.length > ECHO_KEPT) this.echoes.shift();
  }
  private echoes: Array<{ at: number; d: number | null; dz: number | null; sentAt: number | null }> = [];

  /** OBS.portal-teleport-unseen — a PlayerTeleport main.ts ignored (no world session). */
  teleportIgnored(): void { this.ledger.teleportIgnored(); }

  /** OBS.portal-teleport-unseen — the session event gate's state (main.ts: GatedEventQueue heldMs / queuedCount); null: none. */
  setEventGate(read: (() => EventGateState | null) | null): void { this.eventGate = read; }
  private gateState(): EventGateState | null {
    try { return this.eventGate?.() ?? null; } catch { return null; }
  }

  /** The teleport ledger now (tests, probes). */
  teleportState(): TeleportState { return this.ledger.state(this.now(), this.lastSent, this.gateState()); }

  /**
   * BUG.portal-watch-outlives-session — the world session ended (a drop, a logout, the tab closing): a try
   * the dead session could not carry is dropped unreported and a late-reply window ends `left_world`, and no
   * watch starts until the next world entry (reset()). Production 2026-12-21 (trace edac057c13c2f39f, a
   * bridge drain's hard cut): a walk-in begun in the 1.5 s between the bridge's close and the page seeing it
   * was judged `portal_use_failed` 5 s later on the resume's new connection, and the new login's
   * TurbineChatIsEnabled (WeenieError 0x051D) read as its `portal_late_reply`.
   */
  worldLeft(): void {
    this.arrivalHeldEnds('left_world');
    this.lateReply('left_world', null);
    this.watch = null;
    this.overlapping = null;
    this.early = null;
    this.prevSent = null;
    this.lastSent = null;
    this.walked = [];
    this.checkAt = null;
    this.pendingTouch.clear();
    this.sends = noSends();
    this.tpSends = null;
    this.asked = nothingAsked();
    this.tpAsked = null;
    this.tpBody = null;
    this.trail.clear();
    this.lastHit.clear();
    this.outOfWorld = true;
  }

  /** Entered or left the world (any way): a watch from the last session is dropped unreported. */
  reset(): void {
    this.arrivalHeldEnds('left_world');
    this.outOfWorld = false;
    this.stand = new StandLedger();
    this.ledger.entered();
    this.lateReply('left_world', null);
    this.watch = null;
    this.overlapping = null;
    this.early = null;
    this.prevSent = null;
    this.lastSent = null;
    this.walked = [];
    this.checkAt = null;
    this.pendingTouch.clear();
    this.sends = noSends();
    this.tpSends = null;
    this.asked = nothingAsked();
    this.tpAsked = null;
    this.tpBody = null;
    this.trail.clear();
    this.lastHit.clear();
    this.stickLedger.clear();
    this.wasDead = false;
  }

  /**
   * The verdict clock: main.ts calls it every 100 ms. `state.serverWalking` = the server's MoveTo is
   * moving the player now (it extends the wait); `state.playerMoving` = the player's own movement keys
   * (they never extend it: retail cancels a use's walk on a movement command); `state.dead` = the
   * player is dead (the watch is dropped: the try ended with the life).
   * A bare boolean is the old `moving` (server walk or keys), kept for callers that cannot tell them apart.
   */
  tick(state: boolean | {
    serverWalking: boolean; playerMoving: boolean; dead?: boolean;
    /** OBS.portal-use-server-walk-run — the body and MoveToManager.phase() while the player's MoveTo runs. */
    moveTo?: { at: MovePoint; phase: MoveToPhase | null } | null;
  }): void {
    this.outbox.retry();
    const heldMs = this.arrivalHeldMs();
    if (heldMs !== null && heldMs >= ARRIVAL_HELD_MS && !this.heldSaid && this.heldCap.take(this.now())) {
      this.heldSaid = true;
      this.postArrivalHeld(PORTAL_ARRIVAL_HELD, heldMs);
    }
    if (this.late && this.now() - this.late.verdictAt >= LATE_REPLY_WINDOW_MS) this.lateReply('none', null);
    const st = typeof state === 'boolean' ? { serverWalking: state, playerMoving: false, dead: false, moveTo: null } : state;
    // TELEM.unasked-move-own-recall — the moment the page's player died (a bare boolean says nothing of death).
    if (typeof state !== 'boolean') {
      const dead = st.dead === true;
      if (dead && !this.wasDead) this.asked.diedAt = this.now();
      this.wasDead = dead;
    }
    const w = this.watch;
    if (!w) return;
    if (st.dead) { this.watch = null; return; }
    const at = this.now();
    if (st.moveTo && w.move && w.move.end === null) {
      const p = finitePoint(st.moveTo.at);
      if (p) w.move.last = p;
      w.move.phase = st.moveTo.phase ?? null;
    }
    if (st.playerMoving) w.playerMoved = true;
    if (st.serverWalking && w.serverWalk) w.progressAt = at;
    if (at - w.progressAt < PORTAL_REPLY_MS && at - w.startedAt < PORTAL_MAX_WAIT_MS) return;
    this.watch = null;
    // The player walked off from a use and never reached the portal: they changed their mind.
    if (w.trigger === 'use' && w.playerMoved && !w.overlappedAfterMove && !this.refused(w)) return;
    if (!this.allowed(w.guid, at) || !this.failedCap.take(at)) return;
    const end = safe(() => this.opts.snapshot(w.guid), null);
    const s = w.snap;
    const mv = w.lastMoveTo;
    const outcome = this.refused(w) ? PORTAL_REFUSED
      : w.trigger === 'use' && w.movesSent > 0 ? PORTAL_CANCELLED
      // BUG.portal-rim-brush-telemetry — the server was never sent a move that reaches the portal.
      : w.trigger === 'walk_in' && w.sentClosest !== null && !w.sentReached ? PORTAL_RIM_BRUSH
      : 'portal_use_failed';
    this.post({
      outcome, ...this.ids(), trigger: w.trigger,
      wcid: u32(s.wcid), itemType: u32(s.itemType), descFlags: u32(s.descFlags), physicsState: u32(s.physicsState),
      ethereal: (s.physicsState & PS_ETHEREAL) !== 0,
      reportCollisions: (s.physicsState & PS_REPORT_COLLISIONS) !== 0,
      useRadius: r2(Math.max(0, s.useRadius || 0)),
      reach: r2(Math.max(0, s.reach || 0)),
      dx: s.rel ? r1(s.rel.dx) : null,
      dy: s.rel ? r1(s.rel.dy) : null,
      dz: s.rel ? r1(s.rel.dz) : null,
      dist: horiz(s.rel),
      endDist: horiz(end?.rel ?? null),
      playerCell: cellHex(s.playerCell),
      portalCell: cellHex(s.portalCell),
      useSent: w.useSent,
      held: w.useSent ? null : w.held,
      attempts: w.attempts,
      overlapped: w.overlapped,
      closest: w.closest === null ? null : r2(w.closest),
      serverWalk: w.serverWalk,
      playerMoved: w.playerMoved,
      useDone: w.useDone,
      sends: w.sends,
      busyHeld: w.busyHeld,
      serverMoves: w.serverMoves,
      keysAtSend: w.keysAtSend,
      movesSent: w.movesSent,
      useDones: w.useDones,
      firstUseDoneMs: w.firstUseDoneMs,
      weenieErrors: [...w.errors],
      chatLines: w.chatLines,
      chatType: w.chatType,
      chatTemplate: w.chatTemplate,
      waitedMs: Math.max(0, Math.round(at - w.startedAt)),
      refusalLeadMs: w.refusalLeadMs,
      sentClosest: w.sentClosest === null ? null : r2(w.sentClosest),
      sentReached: w.sentClosest === null ? null : w.sentReached,
      sentReach: s.portalAt ? r2(sentReachOf(s)) : null,
      sentDz: w.sentClosest === null || w.sentDz === null ? null : r2(w.sentDz),
      moveTypes: [...w.moveTypes],
      moveEnds: w.moveEnds.map((e) => e ?? 'running'),
      moveDist: mv ? dist3(mv.start, mv.target) : null,
      moveLeft: mv ? dist3(mv.last, mv.target) : null,
      moveMoved: mv ? dist3(mv.last, mv.start) : null,
      moveMs: mv ? Math.max(0, Math.round((mv.endedAt ?? at) - mv.startedAt)) : null,
      movePhase: mv ? mv.phase : null,
      chainBreaks: w.chainBreaks,
      chainBreakTypes: [...w.chainBreakTypes],
      pk: pkOf(s.pk),
      ...this.netField(),
      tp: this.ledger.state(at, this.lastSent, this.gateState()),
      ...lifeField(s.life),
    });
    if (outcome === 'portal_use_failed') {
      this.late = { trigger: w.trigger, wcid: u32(s.wcid), startedAt: w.startedAt, verdictAt: at, waitedMs: Math.max(0, Math.round(at - w.startedAt)), actions: 0 };
    }
  }

  /**
   * OBS.portal-use-late-reply — end the late window of the last `portal_use_failed` with what came (or did not):
   * one `portal_late_reply`. Nothing listening: nothing.
   */
  private lateReply(type: LateReplyType, code: number | null): void {
    const l = this.late;
    if (!l) return;
    this.late = null;
    const answered = type !== 'none' && type !== 'new_try' && type !== 'left_world';
    this.post({
      outcome: 'portal_late_reply', ...this.ids(), trigger: l.trigger, wcid: l.wcid, waitedMs: l.waitedMs,
      lateReplyType: type,
      lateReplyMs: answered ? Math.max(0, Math.round(this.now() - l.startedAt)) : null,
      lateCode: answered ? code : null,
      lateActions: l.actions,
      ...this.netField(),
    });
  }

  /** online → retry; a hidden page sends what waits (keepalive fetch), a leaving one by beacon. */
  install(win: Pick<Window, 'addEventListener'>, doc: Pick<Document, 'addEventListener'> & { visibilityState?: string }): void {
    this.outbox.install(win);
    win.addEventListener('pagehide', () => this.outbox.retry(true));
    doc.addEventListener('visibilitychange', () => { if (doc.visibilityState === 'hidden') this.outbox.retry(true); });
  }

  /**
   * The try was answered with a refusal: a server WeenieError other than ActionCancelled, a UseDone
   * carrying an error code other than ActionCancelled (ACE's HandleActionUseItem answers a use while
   * IsBusy with UseDone(YoureTooBusy 0x1D) before any MoveTo, Player_Use.cs; the client shows it through
   * HandleFailureEvent as for a WeenieError; BUG.portal-usedone-error-refusal, prod trace 9501f61ad16d3d47),
   * a portal chat line, or the client's own UseObject refusing a use it never sent (held 'decided': "The
   * Destroyed Portal to Sanamar cannot be used", ItemUseable No; ItemHolder::UseObject @ 0x00588a80).
   */
  private refused(w: Watch): boolean {
    return w.errors.some((c) => c !== WEENIE_ERROR_ACTION_CANCELLED && c !== WEENIE_ERROR_I_TELEPORTED) || w.chatTemplate !== null
      || (w.useDone !== null && w.useDone !== 0 && w.useDone !== WEENIE_ERROR_ACTION_CANCELLED)
      || (!w.useSent && w.held === 'decided');
  }

  private begin(guid: number, trigger: PortalTrigger, at: number, sent: boolean, held: PortalUseHeld | null): void {
    if (this.outOfWorld) return;
    const snap = safe(() => this.opts.snapshot(guid >>> 0), null);
    if (!snap) return;
    // A walk-in reaches only a portal that reports collisions (walkInActs); a Gateway must be used.
    if (trigger === 'walk_in' && !walkInActs(snap.physicsState)) return;
    this.lateReply('new_try', null);
    this.watch = {
      guid: guid >>> 0, trigger, startedAt: at, progressAt: at, snap,
      useSent: sent, held, attempts: trigger === 'use' ? 1 : 0, overlapped: trigger === 'walk_in', closest: null,
      serverWalk: false, playerMoved: false, overlappedAfterMove: false,
      useDone: null, errors: [], chatLines: 0, chatType: null, chatTemplate: null,
      sends: 0, busyHeld: 0, serverMoves: 0, keysAtSend: null, movesSent: 0, useDones: 0,
      firstSendAt: null, firstUseDoneMs: null, useOutstanding: false, refusalLeadMs: null,
      sentClosest: null, sentDz: null, sentReached: false,
      moveTypes: [], moveEnds: [], move: null, lastMoveTo: null, chainBreaks: 0, chainBreakTypes: [],
    };
    // The server's latest swept move (into the last position sent) is part of this walk-in's path.
    if (this.prevSent && this.lastSent) this.sentSegment(this.prevSent, this.lastSent);
    // A portal refusal that beat the watch (BUG.portal-refusal-before-watch) is this try's answer: taken once.
    const e = this.early;
    this.early = null;
    if (!e || at - e.at > PORTAL_EARLY_REFUSAL_MS || at < e.at) return;
    const w = this.watch;
    if (e.code !== null) w.errors.push(e.code);
    if (e.chatTemplate !== null) { w.chatLines++; w.chatTemplate = e.chatTemplate; w.chatType = e.chatType; }
    w.refusalLeadMs = Math.round(at - e.at);
  }

  /**
   * Hold a portal refusal heard with no watch running. Not before the overlap baseline (portal space, an
   * entry: the notices around a teleport, "You have been teleported." among them, answer no try here).
   */
  private hold(r: Omit<EarlyRefusal, 'at'>): void {
    if (this.overlapping === null) return;
    this.early = { at: this.now(), ...r };
  }

  /** One event per portal per PORTAL_RATE_MS; records the send. */
  private allowed(guid: number, at: number): boolean {
    const last = this.lastEventAt.get(guid);
    if (last !== undefined && at - last < PORTAL_RATE_MS) return false;
    this.lastEventAt.set(guid, at);
    if (this.lastEventAt.size > 256) {
      for (const [g, t] of this.lastEventAt) if (at - t >= PORTAL_RATE_MS) this.lastEventAt.delete(g);
    }
    return true;
  }

  private ids(): Ids {
    return { era: safe(this.opts.era, 'unknown'), server: safe(this.opts.server, null), trace: this.opts.trace, build: this.opts.build };
  }

  private post(ev: PortalEvent): void {
    if (!this.opts.endpoint) return;
    this.outbox.post(this.opts.endpoint, JSON.stringify(ev));
  }
}
