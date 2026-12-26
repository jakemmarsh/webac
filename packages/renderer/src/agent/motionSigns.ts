/**
 * What the server's movements say of a creature, as the agent's host object carries it: whom it is after now (its running
 * MoveTo / TurnTo, or what it is stuck to), whom it last was, and the server's own style for it (a thrower between throws
 * shows nothing else: world/AttackReach.ts shootsFromAfar).
 */
import { MoveType } from '../controllers/MoveToManager.js';
import type { ServerObject } from '../world/ServerObjectManager.js';
import type { AgentHostObject } from './AgentApi.ts';

export function motionSigns(o: Pick<ServerObject, 'moveTo' | 'physics' | 'motionStyle' | 'chase'>): Pick<AgentHostObject, 'seeks' | 'style' | 'lastAim'> {
  return {
    ...seeksOf(o),
    ...(o.motionStyle ? { style: o.motionStyle } : {}),
    ...(o.chase ? { lastAim: { guid: o.chase.guid, kind: o.chase.kind, at: o.chase.orderAt } } : {}),
  };
}

function seeksOf(o: Pick<ServerObject, 'moveTo' | 'physics'>): Pick<AgentHostObject, 'seeks'> {
  const mt = o.moveTo;
  if (mt?.isMovingTo()) {
    if (mt.movementType === MoveType.MoveToPosition) return { seeks: { guid: 0, kind: 'position' } };
    if (mt.topLevelObjectId) return { seeks: { guid: mt.topLevelObjectId >>> 0, kind: mt.movementType === MoveType.TurnToObject ? 'turn' : 'move' } };
  }
  const stuck = o.physics?.stickyObjectId() ?? 0;
  return stuck ? { seeks: { guid: stuck >>> 0, kind: 'stick' } } : {};
}
