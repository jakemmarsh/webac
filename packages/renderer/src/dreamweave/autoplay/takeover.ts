/**
 * DreamWeave fork, auto-play: which movement inputs are the player taking control (design "Taking over").
 *
 * The player's own movement keys, autorun, Stop Moving (keyboard, a bound mouse control or a UI button), a mouse
 * button bound to a movement command, and the mouse's own run under mouse-look (`mouse_left`; the client has no
 * click-to-move). Turning or looking with the mouse, releasing a key, the agent's own inputs (`agent_*`, which is
 * how the routine engine moves) and untrusted synthetic keydowns are not.
 */
import type { MovementEventSource } from '../../scene/CameraController.js';

const PLAYER_TAKEOVER: ReadonlySet<MovementEventSource> = new Set<MovementEventSource>([
  'key_down', 'autorun', 'stop_moving', 'mouse_left', 'mouse_button_down', 'mouse_stop_moving', 'ui_stop_moving',
]);

export function isPlayerTakeover(source: MovementEventSource): boolean {
  return PLAYER_TAKEOVER.has(source);
}
