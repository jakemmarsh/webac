/**
 * FAITHFUL.364 — PropertyBool.Locked + UiHidden broadcasts reach the mirrored ServerObject.
 *
 * ACE broadcasts Locked from Chest.cs:251, Door.cs:220 and Lock.cs:275,310 and UiHidden from
 * Hook.cs:259 (the homeowner's "show item on hook"); the mirror stayed at its CreateObject values.
 * Drives the parser with ACE-shaped bytes into the shipped routing (it was a source-text pin until
 * BUG.public-bool-iid-not-applied). Locked's Openable bit: verify-gdl-own-and-object-updates.ts.
 */
import { describe, it, expect } from 'vitest';
import { BinaryWriter, GameMessageOpcode } from '@ac/network';
import { ObjectDescriptionFlag, PropertyBool } from '@ac/shared';
import { ServerMessageHandler } from '../packages/renderer/src/network/ServerMessageHandler.js';
import { applyPublicUpdatePropertyBool, type ServerObject } from '../packages/renderer/src/world/ServerObjectManager.js';

function broadcast(obj: ServerObject, key: number, value: boolean): void {
  const h = new ServerMessageHandler();
  h.setHandlers({ onPublicUpdatePropertyBool: (d) => { if (d.guid === obj.guid) applyPublicUpdatePropertyBool(obj, d.key, d.value as boolean); } });
  const w = new BinaryWriter(16);
  w.writeUInt8(1); w.writeUInt32(obj.guid); w.writeUInt32(key); w.writeUInt32(value ? 1 : 0);
  h.handleMessage({ type: 'direct', opcode: GameMessageOpcode.PublicUpdatePropertyBool, payload: w.toBuffer() } as never);
}
const object = (): ServerObject => ({ guid: 0x7a9b4001, objectDescFlags: 0 }) as ServerObject;

describe('PublicUpdatePropertyBool routes Locked + UiHidden (FAITHFUL.364)', () => {
  it('Locked sets and clears isLocked', () => {
    const door = object();
    broadcast(door, PropertyBool.Locked, true);
    expect(door.isLocked).toBe(true);
    broadcast(door, PropertyBool.Locked, false);
    expect(door.isLocked).toBe(false);
  });

  it('UiHidden sets and clears uiHidden and its description bit', () => {
    const item = object();
    broadcast(item, PropertyBool.UiHidden, true);
    expect(item.uiHidden).toBe(true);
    expect(item.objectDescFlags).toBe(ObjectDescriptionFlag.UiHidden);
    broadcast(item, PropertyBool.UiHidden, false);
    expect(item.uiHidden).toBe(false);
    expect(item.objectDescFlags).toBe(0);
  });

  it('a bool the description does not keep changes nothing', () => {
    const item = object();
    broadcast(item, PropertyBool.Attackable, true);
    expect(item).toEqual(object());
  });
});
