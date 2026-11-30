import { existsSync } from 'fs';
import { resolve } from 'path';

/**
 * DreamWeave: test files that read paths the public mirror never ships
 * (tools/public-export-lib.mjs EXCLUDED / PUBLIC_ROOTS). In the public tree
 * they can only fail, so they are left out of collection there. Each entry
 * names the path it needs; where that path exists (the development repo),
 * the file runs as normal.
 */
const NEEDS: ReadonlyArray<readonly [testFile: string, requiredPath: string]> = [
  ['tests/verify-boot-page-left-progress-monitor.ts', 'tools/monitor/launch-filter.sh'],
  ['tests/verify-client-error-identity-monitor.ts', 'tools/monitor/launch-filter.sh'],
  ['tests/verify-portal-use-late-reply.ts', 'tools/monitor/launch-filter.sh'],
  ['tests/verify-scene-town-framing.ts', 'verification/retail-client/ab/core18-state.json'],
  ['tests/verify-stream-corpse-gear-2026-10-17.ts', '.claude/skills/play/SKILL.md'],
];

export function publicTreeExcludes(root: string): string[] {
  return NEEDS.filter(([, need]) => !existsSync(resolve(root, need))).map(([file]) => file);
}
