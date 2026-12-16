/**
 * tools/monitor/launch-filter.sh: a first minute that started hidden and never showed stays out of the launch
 * section even when the hidden tab's throttled rAF still delivered a few frames (Firefox, ~1 a second;
 * 2026-12-15 18:27Z, trace f6056c877570fbad: frames=3, worldFrames=0, median 2000 ms, closed hidden). A minute
 * that ran at a visible pace or took keys still shows.
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const FILTER = path.join(__dirname, '..', 'tools', 'monitor', 'launch-filter.sh');
const run = (lines: string[]): string =>
  execFileSync('bash', [FILTER], { input: `${lines.join('\n')}\n`, env: { ...process.env, MONITOR_OWN_IPS: '192\\.0\\.2\\.1' } }).toString();
const minute = (frames: number, worldFrames: number, median: number, keys = 0): string =>
  `2026-12-15T18:27:13 [INFO]  t="2026-12-15T18:27:13.425Z" event="client_world" ip="198.51.100.7" outcome="first_minute" era="eor" server="s" trace="f6056c877570fbad" build="1f52209d5cc1" eid="087a5f6e173b" exit="closed_tab" leftAfterMs=14250 resumed=false startedHidden=true frames=${frames} worldFrames=${worldFrames} frameMedianMs=${median} frameP95Ms=2000 frameMaxMs=4000 contextLost=false screen="portal_space" unresolvedMisses=0 keys=${keys} errors=0 frameMeanMs=3005 browser="firefox"`;

describe('launch-filter.sh: a hidden tab whose throttled rAF still ran', () => {
  it('drops a hidden minute with a few throttled frames and no world drawn', () => {
    expect(run([minute(3, 0, 2000)])).not.toContain('f6056c877570fbad');
    expect(run([minute(12, 0, 1000)])).not.toContain('f6056c877570fbad');
  });
  it('still drops the frames=0 shape', () => {
    expect(run([minute(0, 0, 0)])).not.toContain('f6056c877570fbad');
  });
  it('keeps a minute that ran at a visible pace or took keys', () => {
    expect(run([minute(300, 0, 999)])).toContain('f6056c877570fbad');
    expect(run([minute(3, 0, 2000, 4)])).toContain('f6056c877570fbad');
  });
});
