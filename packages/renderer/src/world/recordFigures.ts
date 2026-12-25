/** Changing a stack's count, value or burden on every record the client keeps of it (@ac/shared stackFigures.ts). */
import type { CreateObjectData } from '@ac/network';
import type { StackFigures } from '@ac/shared';

/** A kept description: replaced, never written in place, since two stores can hold the same CreateObject. */
export function updateRecordFigures<T extends StackFigures>(records: Map<number, T>, guid: number, change: (rec: StackFigures) => void): void {
  const rec = records.get(guid >>> 0);
  if (!rec) return;
  const next = { ...rec };
  change(next);
  records.set(guid >>> 0, next);
}

/** A world object: its record, and the CreateObject kept on it that a pick-up carries over (carryFromWorld). */
export function updateWorldObjectFigures(obj: StackFigures & { createData?: CreateObjectData }, change: (rec: StackFigures) => void): void {
  change(obj);
  if (!obj.createData) return;
  const kept = { ...obj.createData };
  change(kept);
  obj.createData = kept;
}
