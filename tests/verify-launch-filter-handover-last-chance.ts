/**
 * tools/monitor/launch-filter.sh and a draining bridge's sessions (BUG.handover-hard-cut-in-combat): a session moved
 * shortly before the cut is the design when it worked; a failed or slow one, or a page of the new build that was cut
 * anyway (its report names `blockers`), is a finding.
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const FILTER = path.join(__dirname, '..', 'tools', 'monitor', 'launch-filter.sh');
const run = (line: string): string =>
  execFileSync('bash', [FILTER], { input: `${line}\n`, env: { ...process.env, MONITOR_OWN_IPS: '192\\.0\\.2\\.1' } }).toString();
const TR = '2bd3597c8b809f39';
const handover = (fields: string, token = ''): string =>
  `2026-12-29T07:02:14 [INFO]  t="2026-12-29T07:02:14.114Z" event="client_preworld" ip="198.51.100.7" outcome="handover" era="eor" server="s" trace="${TR}" build="814178933aac" screen="world"${token} pageMs=2280114 ${fields}`;

describe('launch-filter.sh: sessions leaving a draining bridge', () => {
  it('drops the moves that worked', () => {
    expect(run(handover('handoverMs=310 reason="safe" path="adopt"'))).not.toContain(TR);
    expect(run(handover('handoverMs=1091 reason="last_chance" path="adopt" blockers="combat_stance,hostile"'))).not.toContain(TR);
  });
  it('shows a last chance that failed, was slow, or lost the session', () => {
    expect(run(handover('handoverMs=310 reason="last_chance" path="adopt" blockers="hostile"', ' token="adopt_other_host"'))).toContain(TR);
    expect(run(handover('handoverMs=12000 reason="last_chance" path="adopt" blockers="hostile"'))).toContain(TR);
    expect(run(handover('handoverMs=9000 reason="last_chance" path="relogin" blockers="hostile"'))).toContain(TR);
  });
  it('a hard cut: an older page\'s is dropped as before, one that names its blockers shows', () => {
    expect(run(handover('handoverMs=9000 reason="hard_cut" path="relogin"'))).not.toContain(TR);
    expect(run(handover('handoverMs=42000 reason="hard_cut" path="relogin"'))).toContain(TR);
    expect(run(handover('handoverMs=9000 reason="hard_cut" path="relogin" blockers="combat_stance"'))).toContain(TR);
  });
});
