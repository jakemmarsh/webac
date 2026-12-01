/**
 * BUG.drag-swallows-key-release (DreamWeave owner report, 2026-11-29): an
 * item picked up by dragging it while a movement key was held kept turning
 * after the key came up, until the key was pressed and released again; and
 * WASD did nothing while the drag was in flight.
 *
 * Cause: the item drags (the 3D view's sr_Drag, GameUI's inventory and
 * paperdoll cells) are native HTML drags, and the HTML drag-and-drop
 * processing model suppresses device input for the whole operation: "From
 * the moment that the user agent is to initiate the drag-and-drop operation,
 * until the end of the drag-and-drop operation, device input events (e.g.
 * mouse and keyboard events) must be suppressed."
 * (https://html.spec.whatwg.org/multipage/dnd.html, drag-and-drop processing
 * model). A key released during the drag never sends its keyup, so
 * CameraController keeps it held: the turn goes on, and pressing that key
 * again is taken as an OS repeat of a held key (pressKey ignores it), so
 * only the next keyup releases it.
 *
 * Retail reads the keyboard through DirectInput, so a drag there never hides
 * a key transition. The browser gives no key state at all during a native
 * drag, so the client cannot tell which keys are still down when it ends:
 * it releases everything held, as it already does when the window loses
 * focus (the keyups for keys held while focus leaves are never delivered
 * either). A key the player still holds presses again on its next OS repeat.
 *
 * This module owns WHEN that release runs: window blur, the page going
 * hidden, and the end of a native drag (dragend, or a drop when the source
 * element was removed mid-drag and its dragend never fires). main.ts owns
 * WHAT is released.
 */

/** The window / document surface the triggers are read from (an EventTarget in tests). */
export interface HeldInputReleaseTargets {
  window: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>;
  document: Pick<EventTarget, 'addEventListener' | 'removeEventListener'> & { visibilityState?: string };
}

/** Why held input was released (diagnostics). */
export type HeldInputReleaseReason = 'blur' | 'hidden' | 'drag_end';

/**
 * Run `release` whenever held keys can have lost their keyups. Returns a
 * function that removes the listeners.
 */
export function bindHeldInputRelease(
  targets: HeldInputReleaseTargets,
  release: (reason: HeldInputReleaseReason) => void,
  /** A drop / dragend this returns true for is not a lost-keyup drag (the DreamWeave pointer drag shim's), so it releases nothing. */
  ignoreDragEvent?: (e: Event) => boolean,
): () => void {
  const onBlur = (): void => release('blur');
  const onVisibility = (): void => { if (targets.document.visibilityState === 'hidden') release('hidden'); };
  const onDragEnd = (e: Event): void => { if (ignoreDragEvent?.(e)) return; release('drag_end'); };
  targets.window.addEventListener('blur', onBlur);
  targets.document.addEventListener('visibilitychange', onVisibility);
  // Capture phase on the window: it runs before any drop target's own
  // handler. That order matters: the target's handler sends the pickup
  // (PutItemInContainer), and ACE cancels a pickup's walk on any MoveToState
  // that follows it (StopExistingMoveToChains), so the stop for a key
  // released during the drag must go out first; that key is guaranteed not
  // to cancel the pickup. A key still physically held through the drop is
  // released here too, and presses again on its next OS auto-repeat: that
  // press is a MoveToState after the pickup and cancels its walk, as a
  // movement key pressed during a pickup walk does in retail. The dragend
  // that follows the drop finds nothing held and sends nothing. A drag
  // dropped outside the page, or cancelled with Escape, ends with the
  // dragend alone.
  targets.window.addEventListener('dragend', onDragEnd, true);
  targets.window.addEventListener('drop', onDragEnd, true);
  return () => {
    targets.window.removeEventListener('blur', onBlur);
    targets.document.removeEventListener('visibilitychange', onVisibility);
    targets.window.removeEventListener('dragend', onDragEnd, true);
    targets.window.removeEventListener('drop', onDragEnd, true);
  };
}
