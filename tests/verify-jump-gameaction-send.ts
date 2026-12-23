/**
 * FAITHFUL.563 / GAP.87 — Production jump trigger ships GameActionType.Jump to
 * the server, with a byte-for-byte-correct JumpPack payload.
 *
 * Prior version of this suite (pre-GAP.87) asserted everything via regex
 * matches against main.ts's SOURCE TEXT — it never called the payload
 * builder or inspected a resulting byte buffer, so a transposed field or a
 * wrong offset would have passed silently. GAP.87 flagged this as
 * "source-text matching, not byte serialization."
 *
 * Fix: the payload construction was extracted out of main.ts's inline
 * `new BinaryWriter(32)` block into `buildJumpActionPayload()` in
 * packages/network/src/MessageSerializer.ts (mirroring the existing
 * buildPositionPayload/buildSpeechPayload convention). main.ts now just
 * calls that shared, exported, testable function. This suite drives the
 * REAL shipped `buildJumpActionPayload` with concrete inputs and decodes the
 * resulting bytes with `parseJumpActionPayload` (or a raw BinaryReader) to
 * assert actual field order and values — genuine behavioral coverage.
 *
 * ACE Player.HandleActionJump (Player.cs:866-958) does five distinct pieces
 * of server work on receipt of this GameAction:
 *   1. Deducts stamina server-side via UpdateVitalDelta.
 *   2. Sets PhysicsObj.set_local_velocity(jump.Velocity) — the authoritative
 *      jump velocity for server physics.
 *   3. EnqueueBroadcast(new GameMessageUpdateMotion / VectorUpdate) — so
 *      OTHER players see the jump animation.
 *   4. Stops existing MoveTo chains (GameActionJump.cs:17-21).
 *   5. Fails active spell-cast (Player.cs:918-924).
 *
 * Wire format (BUG.jump-without-position, 2026-12-23): retail's JumpPack::Pack @ 00516d10, 56 bytes:
 *   Extent f32 + Velocity Vec3 (X,Y,Z f32 local-frame) + Position (cell u32, origin 3×f32,
 *   quaternion WXYZ 4×f32: Position::Pack @ 005a9640) + 4 ushort stamps (instance, server control,
 *   teleport, force position: ClientCombatSystem::DoJump @ 0056b110 passes update_times[8]/[5]/[4]/[6]).
 * Until then ours was the 32 bytes ACE's JumpPack.cs + GameActionJump.cs READ (the stamps straight
 * after the velocity, then two u32s). ACE uses only the extent and velocity, so it never noticed; GDL /
 * GDLE servers read the Position (ClientEvents.cpp MOVEMENT_JUMP), found it tens of kilometres from
 * their copy and forced our position on every jump.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  buildJumpActionPayload, parseJumpActionPayload, JUMP_PACK_SIZE, BinaryReader, BinaryWriter, deserializeMessage, GameActionType,
  parseAutonomousPositionPayload, parseMoveToStatePayload,
} from '@ac/network';
import { MovementSync, type PlayerPosition, type MovementState } from '../packages/renderer/src/network/MovementSync.js';
import * as THREE from 'three';
import { CameraController } from '../packages/renderer/src/scene/CameraController.js';
import { jumpLaunchVelocity } from '../packages/renderer/src/player/JumpLaunch.js';
import { RUN_ANIM_SPEED } from '../packages/shared/src/index.js';

const REPO = resolve(__dirname, '..');
const PLAYER_CS = readFileSync(
  resolve(REPO, 'reference/ACE/Source/ACE.Server/WorldObjects/Player.cs'),
  'utf8',
);
const JUMPACT_CS = readFileSync(
  resolve(REPO, 'reference/ACE/Source/ACE.Server/Network/GameAction/Actions/GameActionJump.cs'),
  'utf8',
);
const JUMPPACK_CS = readFileSync(
  resolve(REPO, 'reference/ACE/Source/ACE.Server/Network/Structure/JumpPack.cs'),
  'utf8',
);

describe('ACE source anchors the wire format we send (FAITHFUL.563)', () => {
  it('GameActionJump.cs constructs JumpPack from payload then reads guid+spellId u32', () => {
    expect(JUMPACT_CS).toMatch(/new JumpPack\(message\.Payload\)/);
    expect(JUMPACT_CS).toMatch(/message\.Payload\.ReadUInt32\(\);[\s\S]+message\.Payload\.ReadUInt32\(\);/);
  });

  it('JumpPack reads Extent (f32) + Velocity (Vec3) + 4 × ushort sequences', () => {
    expect(JUMPPACK_CS).toMatch(/Extent\s*=\s*reader\.ReadSingle\(\)/);
    expect(JUMPPACK_CS).toMatch(/Velocity\s*=\s*reader\.ReadVector3\(\)/);
    expect(JUMPPACK_CS).toMatch(/InstanceSequence\s*=\s*reader\.ReadUInt16\(\)/);
    expect(JUMPPACK_CS).toMatch(/ServerControlSequence\s*=\s*reader\.ReadUInt16\(\)/);
    expect(JUMPPACK_CS).toMatch(/TeleportSequence\s*=\s*reader\.ReadUInt16\(\)/);
    expect(JUMPPACK_CS).toMatch(/ForcePositionSequence\s*=\s*reader\.ReadUInt16\(\)/);
  });

  it('nothing in ACE reads a JumpPack sequence, and GameActionJump never uses objectGuid / spellId', () => {
    // Why the retail shape is safe there: those reads land inside the Position and are dropped.
    expect(PLAYER_CS).not.toMatch(/jump\.(Instance|ServerControl|Teleport|ForcePosition)Sequence/);
    expect(JUMPACT_CS.match(/objectGuid/g)).toHaveLength(1);
    expect(JUMPACT_CS.match(/spellId/g)).toHaveLength(1);
  });

  it('Player.HandleActionJump deducts stamina + broadcasts motion + clears moveto chains', () => {
    expect(PLAYER_CS).toMatch(/UpdateVitalDelta\(Stamina,\s*-staminaCost\)/);
    expect(PLAYER_CS).toMatch(/PhysicsObj\.set_local_velocity\(jump\.Velocity/);
    expect(PLAYER_CS).toMatch(/EnqueueBroadcast\(new GameMessageUpdateMotion/);
    expect(PLAYER_CS).toMatch(/EnqueueBroadcast\(new GameMessageVectorUpdate/);
    expect(JUMPACT_CS).toMatch(/StopExistingMoveToChains\(\)/);
  });
});

/** A position with a distinct value in every field, all exact in float32. */
const POS = {
  landblockId: 0xa9b40019, x: 85.5, y: 20.25, z: 94.125, qw: 0.5, qx: -0.25, qy: 0.125, qz: 0.75,
  instanceSequence: 111, serverControlSequence: 222, teleportSequence: 333, forcePositionSequence: 444,
};
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
/** A server-frame position in global metres (landblock grid × 192 + the cell-local origin). */
const globalOf = (cell: number, x: number, y: number, z: number) => ({ x: ((cell >>> 24) & 0xff) * 192 + x, y: ((cell >>> 16) & 0xff) * 192 + y, z });

describe('buildJumpActionPayload packs retail\'s JumpPack (JumpPack::Pack @ 00516d10)', () => {
  it('is exactly 56 bytes: extent, velocity, Position, four stamps, already aligned', () => {
    const payload = buildJumpActionPayload(0.5, 1, 2, 3, POS);
    expect(payload.length).toBe(56);
    expect(JUMP_PACK_SIZE).toBe(56);
    expect(payload.length % 4).toBe(0);
  });

  it('the exact bytes of a known jump', () => {
    const payload = buildJumpActionPayload(0.75, 11, 22, 33, POS);
    expect(hex(payload)).toBe(
      '0000403f' + '00003041' + '0000b041' + '00000442'            // extent 0.75, velocity 11 / 22 / 33
      + '1900b4a9' + '0000ab42' + '0000a241' + '0040bc42'          // cell, origin 85.5 / 20.25 / 94.125
      + '0000003f' + '000080be' + '0000003e' + '0000403f'          // quaternion w 0.5, x -0.25, y 0.125, z 0.75
      + '6f00' + 'de00' + '4d01' + 'bc01',                          // instance 111, server control 222, teleport 333, force position 444
    );
  });

  it('read back in JumpPack::UnPack @ 00516df0\'s order with a raw reader: no field moved', () => {
    // Not parseJumpActionPayload: primitive reads in retail's order, so this can't share a bug with it.
    const reader = new BinaryReader(buildJumpActionPayload(0.5, 1.5, 2.5, 3.5, POS));
    expect(reader.readFloat32()).toBe(0.5);          // extent
    expect(reader.readFloat32()).toBe(1.5);          // velocity x
    expect(reader.readFloat32()).toBe(2.5);          // velocity y
    expect(reader.readFloat32()).toBe(3.5);          // velocity z
    expect(reader.readUInt32()).toBe(0xa9b40019);    // Position: objcell_id
    expect(reader.readFloat32()).toBe(85.5);         //   origin x
    expect(reader.readFloat32()).toBe(20.25);        //   origin y
    expect(reader.readFloat32()).toBe(94.125);       //   origin z
    expect(reader.readFloat32()).toBe(0.5);          //   qw
    expect(reader.readFloat32()).toBe(-0.25);        //   qx
    expect(reader.readFloat32()).toBe(0.125);        //   qy
    expect(reader.readFloat32()).toBe(0.75);         //   qz
    expect(reader.readUInt16()).toBe(111);           // instance_timestamp
    expect(reader.readUInt16()).toBe(222);           // server_control_timestamp
    expect(reader.readUInt16()).toBe(333);           // teleport_timestamp
    expect(reader.readUInt16()).toBe(444);           // force_position_ts
    expect(reader.remaining).toBe(0);
  });

  it('round-trips through parseJumpActionPayload', () => {
    expect(parseJumpActionPayload(buildJumpActionPayload(0.75, 11, 22, 33, POS))).toEqual({
      extent: 0.75, velocityX: 11, velocityY: 22, velocityZ: 33, position: POS,
    });
  });

  it('masks the stamps down to uint16', () => {
    const parsed = parseJumpActionPayload(buildJumpActionPayload(1, 0, 0, 0, { ...POS, instanceSequence: 0x1ffff, forcePositionSequence: 0x10005 }));
    expect(parsed.position.instanceSequence).toBe(0xffff);
    expect(parsed.position.forcePositionSequence).toBe(5);
  });
});

/** MovementSync wired to a recorder, as main.ts wires it (the Jump itself goes out through main's sendGameAction). */
function syncHarness() {
  const sent: Array<{ type: number; payload: Uint8Array }> = [];
  const conn = {
    sendMessage: (bytes: Uint8Array) => {
      const m = deserializeMessage(bytes);
      if (m.type !== 'action') throw new Error('expected a GameAction');
      sent.push({ type: m.actionType, payload: m.payload });
    },
  };
  let seq = 0;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sync = new MovementSync(conn as any, () => ++seq);
  return { sync, sent };
}
const IDLE: MovementState = { forward: false, backward: false, turnLeft: false, turnRight: false, strafeLeft: false, strafeRight: false, running: true };
// Outdoors in landblock 0xA9B4, cell 0x19, facing north.
const STAND: PlayerPosition = { worldX: 0xa9 * 192 + 85.5, worldZ: 0xb4 * 192 + 20.25, groundY: 94, playerYaw: Math.PI, landblock: 0, localX: 0, localY: 0, localZ: 0, inDungeon: false, onGround: true };

describe('MovementSync.jumpActionPayload: the Jump carries the body\'s position (BUG.jump-without-position)', () => {
  it('the Position and stamps are the ones a MoveToState sent at that moment carries', () => {
    const { sync, sent } = syncHarness();
    sync.originRest = () => 0.005;
    sync.instanceSequence = 7; sync.serverControlSequence = 8; sync.teleportSequence = 9; sync.forcePositionSequence = 10;
    sync.sendMovementEventNow(IDLE, STAND, 1000);
    const mts = parseMoveToStatePayload(sent.find((m) => m.type === GameActionType.MoveToState)!.payload).position;
    const jump = parseJumpActionPayload(sync.jumpActionPayload(0.6, { x: 0, y: 4, z: 5 }, STAND));
    expect(jump.extent).toBeCloseTo(0.6, 6);
    expect([jump.velocityX, jump.velocityY, jump.velocityZ]).toEqual([0, 4, 5]);
    const { contact: _c, standingLongJump: _s, ...mtsPosition } = mts;
    expect(jump.position).toEqual(mtsPosition);
    expect(jump.position.landblockId >>> 0).toBe(0xa9b40019);
    expect(jump.position.z).toBeCloseTo(94.005, 4); // the origin's height, as every position sent
    expect([jump.position.instanceSequence, jump.position.serverControlSequence, jump.position.teleportSequence, jump.position.forcePositionSequence]).toEqual([7, 8, 9, 10]);
  });

  it('building it sends nothing and stamps nothing (DoJump @ 0056b110 does not go through the CommandInterpreter)', () => {
    const { sync, sent } = syncHarness();
    const frames: string[] = [];
    sync.onPositionSent = (f) => { frames.push(f.kind); };
    sync.update(IDLE, STAND, 1000);
    const before = sent.length;
    const framesBefore = frames.length;
    const lastBefore = sync.lastSentPositionEvent;
    // Somewhere else than the last position sent: a stamped Jump would show.
    sync.jumpActionPayload(1, { x: 0, y: 0, z: 5 }, { ...STAND, worldX: STAND.worldX + 3 });
    expect(sent.length).toBe(before);
    expect(frames.length).toBe(framesBefore);
    expect(sync.lastSentPositionEvent).toBe(lastBefore);
    // …and the next frame still follows the position rule from the last AutonomousPosition, not from the Jump.
    sync.update(IDLE, { ...STAND, worldX: STAND.worldX + 3 }, 2100);
    expect(sent.filter((m) => m.type === GameActionType.AutonomousPosition).length).toBe(2);
  });

  it('a GDL / GDLE server (ClientEvents.cpp MOVEMENT_JUMP: extent, Vector, Position) reads the body\'s position: 0 m from its copy', () => {
    const { sync, sent } = syncHarness();
    // The server's copy of the player: the position of the last AutonomousPosition it applied.
    sync.sendAutonomousPositionNow(STAND, 1000);
    const ap = parseAutonomousPositionPayload(sent.find((m) => m.type === GameActionType.AutonomousPosition)!.payload);
    const copy = globalOf(ap.landblockId, ap.x, ap.y, ap.z);
    // Their read of the Jump: Read<float>, Vector::UnPack, Position::UnPack (cell, origin, quaternion).
    const r = new BinaryReader(sync.jumpActionPayload(0.5, { x: 0, y: 0, z: 6 }, STAND));
    r.readFloat32(); r.readFloat32(); r.readFloat32(); r.readFloat32();
    const cell = r.readUInt32();
    const read = globalOf(cell, r.readFloat32(), r.readFloat32(), r.readFloat32());
    const q = [r.readFloat32(), r.readFloat32(), r.readFloat32(), r.readFloat32()];
    const dist = Math.hypot(read.x - copy.x, read.y - copy.y, read.z - copy.z);
    expect(dist).toBe(0);                 // under its 10 m force threshold: no force-position stamp bump
    expect(Math.hypot(...q)).toBeCloseTo(1, 5); // a valid frame (their Frame IsValid)
    expect(q).toEqual([ap.qw, ap.qx, ap.qy, ap.qz]);
  });

  it('the old 32-byte shape read the same way was a position tens of kilometres off (what forced every jump)', () => {
    // The pre-fix bytes: extent, velocity, 4 stamps, two zero u32s. Kept here as the bug's record.
    const old = new BinaryWriter(32);
    old.writeFloat32(0.5); old.writeFloat32(0); old.writeFloat32(0); old.writeFloat32(6);
    old.writeUInt16(7); old.writeUInt16(8); old.writeUInt16(9); old.writeUInt16(10);
    old.writeUInt32(0); old.writeUInt32(0);
    const r = new BinaryReader(old.toBuffer());
    r.readFloat32(); r.readFloat32(); r.readFloat32(); r.readFloat32();
    const cell = r.readUInt32();
    const read = globalOf(cell, r.readFloat32(), r.readFloat32(), r.readFloat32());
    const copy = globalOf(0xa9b40019, 85.5, 20.25, 94.005);
    expect(cell >>> 0).toBe(0x00080007);  // the instance and server-control stamps, read as a cell id
    expect(Math.hypot(read.x - copy.x, read.y - copy.y, read.z - copy.z)).toBeGreaterThan(10_000);
  });

  it('ACE / ClassicACE (JumpPack.cs + GameActionJump.cs) still read the extent and velocity; their six other reads land in the Position', () => {
    const { sync } = syncHarness();
    sync.instanceSequence = 7; sync.serverControlSequence = 8; sync.teleportSequence = 9; sync.forcePositionSequence = 10;
    const payload = sync.jumpActionPayload(0.6, { x: 1, y: 4, z: 5 }, STAND);
    const expected = parseJumpActionPayload(payload).position;
    const r = new BinaryReader(payload);
    // JumpPack(BinaryReader): Extent, Velocity: the only fields Player.HandleActionJump uses.
    expect(r.readFloat32()).toBeCloseTo(0.6, 6);
    expect([r.readFloat32(), r.readFloat32(), r.readFloat32()]).toEqual([1, 4, 5]);
    // Its four "sequences" are the cell id and the origin's x, split in halves; never read again in ACE.
    const cellBytes = new DataView(new ArrayBuffer(8));
    cellBytes.setUint32(0, expected.landblockId, true); cellBytes.setFloat32(4, expected.x, true);
    expect(r.readUInt16()).toBe(cellBytes.getUint16(0, true));   // InstanceSequence
    expect(r.readUInt16()).toBe(cellBytes.getUint16(2, true));   // ServerControlSequence
    expect(r.readUInt16()).toBe(cellBytes.getUint16(4, true));   // TeleportSequence
    expect(r.readUInt16()).toBe(cellBytes.getUint16(6, true));   // ForcePositionSequence
    // GameActionJump's objectGuid / spellId: the origin's y and z bits; both locals are unused.
    const yz = new DataView(new ArrayBuffer(8));
    yz.setFloat32(0, expected.y, true); yz.setFloat32(4, expected.z, true);
    expect(r.readUInt32()).toBe(yz.getUint32(0, true));
    expect(r.readUInt32()).toBe(yz.getUint32(4, true));
    // 24 bytes (the quaternion and the real stamps) are left unread, as with a retail client's Jump.
    expect(r.remaining).toBe(24);
  });
});

// DECOMP.jump-velocity-vertical-only — ClientCombatSystem::DoJump @ 0056b110
// sends get_local_physics_velocity after CMotionInterp::jump, i.e. the
// leave-ground velocity (get_leave_ground_velocity @ 005280c0: the
// interpreted motion's get_state_velocity plus the jump's z). The old
// payload sent (0, 0, vz), so peers saw every running jump as a vertical hop.
// main.ts builds the payload from jumpLaunchVelocity(cameraController, vz).local.
describe('the Jump payload carries the full local launch velocity (DECOMP.jump-velocity-vertical-only)', () => {
  function controller(keys: string[], runRate = 1.5): CameraController {
    const cc = new CameraController(new THREE.PerspectiveCamera(60, 1.6, 0.1, 1000));
    cc.runRate = runRate;
    for (const k of keys) cc.simulateKeyDown(k);
    return cc;
  }

  it('a running jump sends forward = run speed × run rate, side 0, z = the jump velocity', () => {
    const launch = jumpLaunchVelocity(controller(['KeyW']), 5.2);
    const parsed = parseJumpActionPayload(buildJumpActionPayload(0.8, launch.local.x, launch.local.y, launch.local.z, POS));
    expect(parsed.velocityX).toBeCloseTo(0, 5);
    expect(parsed.velocityY).toBeCloseTo(RUN_ANIM_SPEED * 1.5, 4);
    expect(parsed.velocityZ).toBeCloseTo(5.2, 5);
  });

  it('a strafing jump sends a side component, sign = direction (x + right)', () => {
    const right = jumpLaunchVelocity(controller(['KeyC']), 3).local;
    const left = jumpLaunchVelocity(controller(['KeyZ']), 3).local;
    expect(right.x).toBeGreaterThan(0);
    expect(left.x).toBeCloseTo(-right.x, 6);
    expect(right.y).toBe(0);
  });

  it('a backward jump sends a negative forward (WalkForward at −BACKWARDS_FACTOR)', () => {
    expect(jumpLaunchVelocity(controller(['KeyS']), 3).local.y).toBeLessThan(0);
  });

  it('a standing jump sends only z', () => {
    expect(jumpLaunchVelocity(controller([]), 4).local).toEqual({ x: 0, y: 0, z: 4 });
  });

  it('the world launch velocity is the local one turned by the facing', () => {
    const cc = controller(['KeyW'], 1);
    cc.playerYaw = Math.PI; // facing north: forward = (−sin π, −cos π) = (0, +1)
    const { world } = jumpLaunchVelocity(cc, 2);
    expect(world.x).toBeCloseTo(0, 6);
    expect(world.z).toBeCloseTo(RUN_ANIM_SPEED, 6);
  });
});

