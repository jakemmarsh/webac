/**
 * BUG.pending-place-stuck (prod 2026-12-05, end of retail on ACE, one page): after "Source item not
 * found!" every drop on the pack read "Already attempting to place … here", and logging out and
 * entering the world again (twice, same page) didn't clear it.
 *
 * The line is UIElement_ItemList::AcceptDragObject @ 004e4250 refusing a drop while the list shows
 * a pending item (m_pendingItem). Two leaks kept ours:
 *   1. The character session's end left the item lists as they were. Retail's
 *      CPlayerSystem::OnEndCharacterSession @ 00562870 runs Begin @ 0055d410 (mOpenContainerID = 0,
 *      blockingID / blockedID = 0) and the next entry re-parents the inventory's lists
 *      (gmInventoryUI::RecvNotice_SetDisplayInventory @ 004a6750 → ItemList_Flush, dropping
 *      m_pendingItem); ours kept the pending cell, the waiting ghosts and the shown pack.
 *   2. A placement of an object the client no longer has (a ground object gone from view) records
 *      no request (UIAttemptPutInContainer records only for IN_3D_VIEW / contained), so the
 *      server's 0x00A0 for it resolved nothing and nothing cleared the ghost. The 0x00A0 now also
 *      answers the object the message names (guid-matched, so another object's pending cell stays).
 *
 * The real GameUI in happy-dom against stub layout handles, the real tracker and 0x00A0 dispatch.
 * The code is shared by every era; the 1999 watchdog case is pinned too.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { loadDomWindow, installDomGlobals, restoreDomGlobals } from './_harness/dom.js';
import {
  InventoryRequest, InventoryRequestTracker, INVENTORY_REQUEST_WATCHDOG_1999_SECONDS,
  OptimisticEquipmentTracker, EquipmentSystem, EquipMask,
} from '@ac/shared';
import { GameActionType, buildPutItemInContainerPayload } from '@ac/network';
import {
  attemptFailedAnsweredGuids, handleAttemptFailed, recordInventoryRequestFromAction, type InventoryObjectState,
} from '../packages/renderer/src/inventory/InventoryRequests.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const domWindow: any = await loadDomWindow({ innerWidth: 1024, innerHeight: 768 });
const DOM_GLOBALS = ['window', 'document', 'localStorage', 'HTMLElement', 'Node', 'Event', 'MouseEvent', 'WheelEvent'] as const;
const INVENTORY_ELEMENT_IDS = [0x100001d0, 0x100001cd, 0x100001ce, 0x100001cf];
const PLAYER = 0x50000003;
const PACK = 0x80000c01;
const APPLE = 0x80001234; // a ground object the client no longer has
const PEAR = 0x80001235;

const dagger = { id: 7, weenieClassId: 900, name: 'Plain Dagger', value: 0, burden: 1, stackSize: 1, maxStackSize: 1, stackable: false, containerId: 0 };

describe('BUG.pending-place-stuck — the item lists on the real GameUI', () => {
  const saved: Partial<Record<(typeof DOM_GLOBALS)[number], unknown>> = {};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let ui: any;
  let lines: string[];
  let sent: unknown[];

  beforeAll(async () => {
    installDomGlobals(domWindow, DOM_GLOBALS, saved);
    const mod = await import('../packages/renderer/src/ui/GameUI.js');
    const container = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(container);
    ui = new mod.GameUI(container);
    ui.layoutRenderer = {
      renderPanel: (_layoutId: number, parent: HTMLElement) => {
        const root = domWindow.document.createElement('div');
        parent.appendChild(root);
        const elements = new Map<number, HTMLElement>();
        for (const id of INVENTORY_ELEMENT_IDS) {
          const el = domWindow.document.createElement('div');
          root.appendChild(el);
          elements.set(id, el);
        }
        return { root, elements, setText: () => {}, close: () => { root.remove(); } };
      },
    };
    ui.itemShortcutObjectAt = () => 0;
    ui.itemRequestPendingFor = () => false;
    ui.uiTextures.set(0x0600109a, 'data:image/png;base64,G');
    ui.displayErrorText = (t: string) => { lines.push(t); };
    ui.dragCallbacks = { ...ui.dragCallbacks, onItemListDrop: (src: unknown, tgt: unknown) => { sent.push([src, tgt]); return true; } };
  });
  afterAll(() => { restoreDomGlobals(DOM_GLOBALS, saved); });
  beforeEach(() => {
    lines = [];
    sent = [];
    ui.endPendingInPack();
    ui.setInventoryData([dagger], [], 1, 100, 102);
  });

  /** A world object dragged onto the shown pack's grid (AcceptDragObject). */
  function dropOnPack(packSlot = 0): void {
    ui.worldDragGuid = 0x80005555;
    ui.itemListDrop({ list: 'items', packSlot, cellItemId: 0 });
  }

  it('the prod leak: a pending cell from the old session refuses every drop after the relog, until the session-end clear', () => {
    ui.showPendingInPack({ guid: APPLE, packSlot: 0, index: 0, iconDid: 0x06001234, name: 'Apple' });
    dropOnPack();
    expect(lines).toEqual(['Already attempting to place Apple here']);
    expect(sent).toEqual([]);
    // Logout → character list → enter again on the same page: main.ts teardownWorldState runs this.
    ui.endCharacterSessionItemLists();
    expect(ui.pendingPackItemNow()).toBeNull();
    lines = [];
    dropOnPack();
    expect(lines).toEqual([]);
    expect(sent.length).toBe(1);
  });

  it('the session end also drops the ground container\'s pending cell, every waiting ghost, and shows the main pack (Begin: mOpenContainerID = 0)', () => {
    ui.showPendingInContainer({ guid: PEAR, listGuid: 0x80004000, packSlot: 0, index: 0, iconDid: 0x06003333, name: 'Pear' });
    ui.setItemWaiting(7, true);
    ui.setSidePackGuids([0, PACK]);
    ui.selectedPackSlot = 1;
    ui.endCharacterSessionItemLists();
    expect(ui.pendingContainerItemNow()).toBeNull();
    expect(ui.isItemWaiting(7)).toBe(false);
    expect(ui.getSelectedPackSlot()).toBe(0);
  });

  it('the 0x00A0 for an object the client forgot (nothing recorded) clears its ghost by the message\'s guid', () => {
    const tracker = new InventoryRequestTracker();
    // PutItemInContainer of an object the client no longer has: UIAttemptPutInContainer records nothing.
    const unknown = (): InventoryObjectState => 'unknown';
    expect(recordInventoryRequestFromAction(tracker, GameActionType.PutItemInContainer,
      buildPutItemInContainerPayload(APPLE, PLAYER, 0), unknown)).toBeNull();
    ui.showPendingInPack({ guid: APPLE, packSlot: 0, index: 0, iconDid: 0x06001234, name: 'Apple' });
    ui.setItemWaiting(APPLE, true);
    // ACE: "Source item not found!" + InventoryServerSaveFailed(APPLE).
    const outcome = handleAttemptFailed(tracker, APPLE, 0, () => undefined, () => {});
    expect(outcome.objectId).toBe(0); // resolves nothing, as before
    for (const g of attemptFailedAnsweredGuids(outcome, APPLE)) ui.itemRequestAnswered(g);
    expect(ui.pendingPackItemNow()).toBeNull();
    expect(ui.isItemWaiting(APPLE)).toBe(false);
    dropOnPack();
    expect(lines).toEqual([]);
    expect(sent.length).toBe(1);
  });

  it('inverse: a failure naming another object leaves this pending cell in flight', () => {
    const tracker = new InventoryRequestTracker();
    ui.showPendingInPack({ guid: APPLE, packSlot: 0, index: 0, iconDid: 0x06001234, name: 'Apple' });
    const outcome = handleAttemptFailed(tracker, PEAR, 0, () => undefined, () => {});
    for (const g of attemptFailedAnsweredGuids(outcome, PEAR)) ui.itemRequestAnswered(g);
    expect(ui.pendingPackItemNow()?.guid).toBe(APPLE);
    dropOnPack();
    expect(lines).toEqual(['Already attempting to place Apple here']);
    expect(sent).toEqual([]);
  });

  it('a recorded request\'s failure still answers the pending object (retail ServerSaysAttemptFailed_s), even when the message names another', () => {
    const tracker = new InventoryRequestTracker();
    const contained = (): InventoryObjectState => 'contained';
    recordInventoryRequestFromAction(tracker, GameActionType.PutItemInContainer,
      buildPutItemInContainerPayload(APPLE, PACK, 0), contained, 0, () => ({ name: 'Apple', stackSize: 1 }));
    ui.showPendingInPack({ guid: APPLE, packSlot: 0, index: 0, iconDid: 0x06001234, name: 'Apple' });
    // ACE names the merge target for a stuck target stack (Player_Inventory.cs HandleActionStackableMerge).
    const outcome = handleAttemptFailed(tracker, PEAR, 0x29, () => undefined, () => {});
    expect(outcome.cleared).toBe(true);
    expect(attemptFailedAnsweredGuids(outcome, PEAR)).toEqual([APPLE, PEAR]);
    for (const g of attemptFailedAnsweredGuids(outcome, PEAR)) ui.itemRequestAnswered(g);
    expect(ui.pendingPackItemNow()).toBeNull();
  });

  it('AC1999: a refusal arriving after the 105 s watchdog dropped the request still clears the ghost', () => {
    let now = 1000;
    const tracker = new InventoryRequestTracker({ watchdogSeconds: INVENTORY_REQUEST_WATCHDOG_1999_SECONDS, now: () => now });
    const contained = (): InventoryObjectState => 'in3D';
    recordInventoryRequestFromAction(tracker, GameActionType.PutItemInContainer,
      buildPutItemInContainerPayload(APPLE, PLAYER, 0), contained, now, () => ({ name: 'Apple', stackSize: 1 }));
    expect(tracker.pendingRequest).toBe(InventoryRequest.PickUp);
    ui.showPendingInPack({ guid: APPLE, packSlot: 0, index: 0, iconDid: 0x06001234, name: 'Apple' });
    now += INVENTORY_REQUEST_WATCHDOG_1999_SECONDS + 1;
    expect(tracker.pending).toBeNull();
    const outcome = handleAttemptFailed(tracker, APPLE, 0x37, () => undefined, () => {});
    expect(outcome.objectId).toBe(0);
    for (const g of attemptFailedAnsweredGuids(outcome, APPLE)) ui.itemRequestAnswered(g);
    expect(ui.pendingPackItemNow()).toBeNull();
  });

  it('attemptFailedAnsweredGuids: no zeros, no repeats', () => {
    expect(attemptFailedAnsweredGuids({ objectId: 0, request: InventoryRequest.None, text: null, cleared: false }, 0)).toEqual([]);
    expect(attemptFailedAnsweredGuids({ objectId: APPLE, request: InventoryRequest.PickUp, text: null, cleared: true }, APPLE)).toEqual([APPLE]);
  });
});

describe('BUG.pending-place-stuck sweep — the optimistic-equip rollbacks end with the session', () => {
  it('a cleared tracker rolls nothing back on a later failure for the same item', () => {
    const tracker = new OptimisticEquipmentTracker();
    const equipment = new EquipmentSystem();
    const helm = { id: 0x80000d01, name: 'Helm', slot: EquipMask.HeadWear } as never;
    tracker.recordUnequip(0x80000d01, EquipMask.HeadWear, helm);
    expect(tracker.hasPending(0x80000d01)).toBe(true);
    tracker.clear();
    expect(tracker.hasPending(0x80000d01)).toBe(false);
    expect(tracker.rollback(0x80000d01, equipment)).toBe(false);
    expect(equipment.getAll().length).toBe(0);
  });
});
