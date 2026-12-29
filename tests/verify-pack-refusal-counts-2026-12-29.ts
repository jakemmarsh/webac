/**
 * TELEM.pack-refusal-counts — ACE's "Unable to put _ into container" (Player_Inventory.cs:1322) carries the client's own
 * main-pack counts, and those counts follow the servers' rule: ACE Container.cs:525-527 counts Inventory without
 * UseBackpackSlot (WeenieType Container, or RequiresBackpackSlot: the foci); GDLE / AC1999 Container.cpp m_Items leaves
 * out RequiresPackSlot, the same test. Worn items are in neither list.
 */
import { describe, expect, it } from 'vitest';
import { mainPackCounts, packSlotCounts } from '../packages/renderer/src/agent/packCounts.js';
import { isRetailContainer, BF_REQUIRES_PACK_SLOT } from '../packages/renderer/src/inventory/RetailIsContainer.js';
import { cleanRefusalDetail, packRefusalDetail } from '../packages/renderer/src/telemetry/RefusalTemplates.js';
import { RefusalReporter, showServerText, type RefusalEvent } from '../packages/renderer/src/telemetry/RefusalReporter.js';
import { sanitizeClientRefusal } from '../services/ws-tcp-bridge/src/clientRefusal.js';

const ME = 0x50000001, SACK = 0x80000010;
const items = [
  { id: 1, containerId: ME }, { id: 2, containerId: 0 }, // loose
  { id: 3, containerId: ME }, // worn: the paperdoll has it
  { id: SACK, containerId: ME, itemsCapacity: 24, itemType: 0x200 }, // a side pack
  { id: 5, containerId: ME, itemType: 0x80, objectDescFlags: BF_REQUIRES_PACK_SLOT }, // a focus
  { id: 6, containerId: SACK }, { id: 7, containerId: SACK }, // in the side pack
];
const ctx = { playerGuid: ME, worn: new Set([3]), isPack: isRetailContainer };

describe('the main pack is counted as the servers count it', () => {
  it('loose items take item slots; packs and foci take pack slots; worn and side-pack items neither', () => {
    expect(mainPackCounts(items, ctx)).toEqual({ items: 2, packs: 2 });
  });
  it('the agent\'s per-pack rows agree with it', () => {
    const rows = packSlotCounts(items, { ...ctx, sidePackGuids: [0, SACK], capacityOf: (slot) => (slot ? 24 : 102) });
    expect(rows.map((r) => r.count)).toEqual([2, 2]);
  });
});

describe('the refusal carries the counts', () => {
  const read = () => ({ items: 98, capacity: 102, packs: 7 });
  it('only the no-room line reads them', () => {
    let reads = 0;
    const count = () => { reads++; return read(); };
    expect(packRefusalDetail('Unable to put Bag of Salvaged Steel into container', count)).toEqual({ packItems: 98, packCap: 102, packSide: 7 });
    expect(packRefusalDetail('Item not found!', count)).toBeNull();
    expect(reads).toBe(1);
  });

  it('page to bridge: counts kept, the item\'s name not', () => {
    const events: RefusalEvent[] = [];
    const r = new RefusalReporter({
      endpoint: 'http://x/client-preworld', build: 'b1', trace: 'feedc0de12345678', era: () => 'eor', server: () => 'levistras',
      now: () => 1000, send: (_u: string, body: string) => { events.push(JSON.parse(body) as RefusalEvent); },
    });
    const text = 'Unable to put Zorblax Blade into container';
    r.withDetail(packRefusalDetail(text, read), () => showServerText(r, 'transient', text, null, () => {}));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ source: 'server', context: 'transient', packItems: 98, packCap: 102, packSide: 7 });
    const logged = sanitizeClientRefusal(events[0])!;
    expect(logged).toMatchObject({ packItems: 98, packCap: 102, packSide: 7 });
    expect(JSON.stringify(logged)).not.toContain('Zorblax');
  });

  it('junk is dropped on both sides', () => {
    const junk = { packItems: -1, packCap: 'x', packSide: 1e9 };
    expect(cleanRefusalDetail(junk)).toEqual({});
    const s = sanitizeClientRefusal({ outcome: 'refusal', code: 't:ae4a37b3', ...junk })!;
    for (const k of Object.keys(junk)) expect(s).not.toHaveProperty(k);
  });
});
