/**
 * BUG.own-public-property-dropped — a PUBLIC property update that names our own character is an
 * update of our own character.
 *
 * Retail has one path for both: the private int handler @ 00558fd0 (int64 @ 00559000, bool
 * @ 00559030, and so on for each type) fills in the SmartBox player id and does exactly what the
 * public one @ 00558d60 (@ 00558d80, @ 00558db0) does. So whichever form a server picks, every
 * panel and formula follows.
 *
 * Servers do pick the public form for the player: ACE's Player.UpdateProperty(WorldObject, …) sends
 * nothing else (Player_Properties.cs), and its EmoteManager sets quest stats through it; the GDL
 * family broadcasts a quest emote's stat changes and a luminance spend to everyone in range, the
 * player included (EmoteManager.cpp, NotifyIntStatUpdated with bPrivate = false).
 *
 * The public handler still runs first (the world record, the radar, a kept item), then the private
 * one, which holds everything the client keeps about its own character. Positions are left out: a
 * private Location moves the player.
 */
import type { PropertyUpdateData, ServerMessageHandlers } from './ServerMessageHandler.js';

const PAIRS = [
  ['onPublicUpdatePropertyInt', 'onPrivateUpdatePropertyInt'],
  ['onPublicUpdatePropertyInt64', 'onPrivateUpdatePropertyInt64'],
  ['onPublicUpdatePropertyBool', 'onPrivateUpdatePropertyBool'],
  ['onPublicUpdatePropertyFloat', 'onPrivateUpdatePropertyFloat'],
  ['onPublicUpdatePropertyString', 'onPrivateUpdatePropertyString'],
  ['onPublicUpdatePropertyDataID', 'onPrivateUpdatePropertyDataID'],
  ['onPublicUpdatePropertyInstanceID', 'onPrivateUpdatePropertyInstanceID'],
] as const satisfies ReadonlyArray<readonly [keyof ServerMessageHandlers, keyof ServerMessageHandlers]>;

/** `handlers` with each public property update for `ownGuid()` also applied as the private one. */
export function routeOwnPublicProperties(handlers: ServerMessageHandlers, ownGuid: () => number | null): ServerMessageHandlers {
  const out: ServerMessageHandlers = { ...handlers };
  for (const [publicKey, privateKey] of PAIRS) {
    const applyPublic = handlers[publicKey];
    const applyPrivate = handlers[privateKey];
    if (!applyPrivate) continue;
    out[publicKey] = (data: PropertyUpdateData): void => {
      applyPublic?.(data);
      if (data.guid !== 0 && data.guid === ownGuid()) applyPrivate(data);
    };
  }
  return out;
}
