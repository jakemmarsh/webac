/**
 * A stack's count, value and burden, kept together (BUG.agent-stack-burden-stale).
 *
 * The figures a server sends for an object are the whole stack's as it was then. A count change (0x0197 SetStackSize)
 * brings the new count and the new value and no burden, in every era: ACE GameMessageSetStackSize.cs, GDLE and AC1999
 * CWeenieObject::NotifyStackSizeUpdated (WeenieObject.cpp). Retail's client therefore keeps the burden of the last
 * description (ServerSaysSetStackSize @ 0058cc40 writes _stackSize and _value; PublicWeenieDesc::_burden is written
 * only by its unpack and copy) and never draws it: the examine window prints the appraisal's own EncumbranceVal.
 * Ours is read (the agent's inventory, loot rules, packing), so a record remembers the count its burden was told for.
 *
 * Every count or burden change of a record that holds a burden goes through setStackCount / setToldBurden, and every
 * reader of a stack's burden through currentBurden.
 */
import { PropertyInt } from '../weenie-types.js';

export interface StackFigures {
  /** The count now (0 = the description carried none: one item, until a server's count says 0). */
  stackSize?: number;
  /** The whole stack's value; the server sends it with every count. */
  value?: number;
  /** The whole stack's burden as the server last told it. */
  burden?: number;
  /** The count `burden` was told for, kept from the first count change after it; absent = the count now. */
  burdenStack?: number;
}

/** A new count from the server, with the value it came with (absent: a bare StackSize property, SetStackSize @ 0058c2c0). */
export function setStackCount(rec: StackFigures, stackSize: number, value?: number): void {
  rec.burdenStack ??= Math.max(1, rec.stackSize ?? 1);
  rec.stackSize = stackSize;
  // Unconditional in retail: 0 is a stack worth nothing, not "no value sent".
  if (value !== undefined) rec.value = value;
}

/** A burden told by the server: it is the count's now. */
export function setToldBurden(rec: StackFigures, burden: number): void {
  rec.burden = burden;
  rec.burdenStack = undefined;
}

/** The burden of the stack as it is now; undefined when the server told none. */
export function currentBurden(rec: StackFigures): number | undefined {
  const { burden, burdenStack } = rec;
  if (burden === undefined || burdenStack === undefined) return burden;
  return Math.round((burden / burdenStack) * Math.max(0, rec.stackSize ?? 1));
}

/** The public ints that are a stack's figures. Retail's OnStatUpdated @ 0058df20 takes the first two; no reference server sends an item's third. */
export const STACK_FIGURE_INTS: ReadonlySet<number> = new Set([PropertyInt.StackSize, PropertyInt.Value, PropertyInt.EncumbranceVal]);

/** A public int update of one of STACK_FIGURE_INTS. False for any other key. */
export function applyStackPropertyInt(rec: StackFigures, key: number, value: number): boolean {
  switch (key) {
    case PropertyInt.StackSize: setStackCount(rec, value); return true;
    case PropertyInt.Value: rec.value = value; return true;
    case PropertyInt.EncumbranceVal: setToldBurden(rec, value); return true;
    default: return false;
  }
}
