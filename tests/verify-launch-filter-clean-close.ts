/**
 * tools/monitor/launch-filter.sh: a clean browser close (dropped=0, peer 1005/1001) stays out of the
 * launch section after BUG.linkdead-busy-main-thread added wsBuffered / wsBufferedMax to the bridge's
 * session_close (2026-12-08: two AC1999 logouts surfaced as findings). A close that dropped datagrams
 * (backpressureDrops / closedDrops, present only when non-zero) still shows.
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const FILTER = path.join(__dirname, '..', 'tools', 'monitor', 'launch-filter.sh');
const run = (lines: string[]): string =>
  execFileSync('bash', [FILTER], { input: `${lines.join('\n')}\n`, env: { ...process.env, MONITOR_OWN_IPS: '192\\.0\\.2\\.1' } }).toString();
const close = (mid: string, peer = 1005): string =>
  `2026-12-08T03:06:52 [INFO]  t="2026-12-08T03:06:52.993Z" event="session_close" session=20 ip="198.51.100.7" server="ac1999" reason="ws_close" trace="5667074fdfc950c8" durationMs=132584 browserQuietMs=1 serverQuietMs=572 bytesFromBrowser=49939 bytesToServer=49468 bytesFromServer=1340175 bytesToBrowser=1340175 packetsUp=546 packetsDown=16736 dropped=0${mid} peerCloseCode=${peer} active=13`;

describe('launch-filter.sh: clean closes with the bridge buffer fields', () => {
  it('drops a clean close with wsBuffered / wsBufferedMax', () => {
    expect(run([close(' wsBuffered=0 wsBufferedMax=0')])).not.toContain('5667074fdfc950c8');
    expect(run([close(' wsBuffered=0 wsBufferedMax=4096', 1001)])).not.toContain('5667074fdfc950c8');
  });
  it('still drops the older bridge line without them', () => {
    expect(run([close('')])).not.toContain('5667074fdfc950c8');
  });
  it('drops a clean close with one trailing ack-sized datagram (2026-12-13, traces b630d6478e078c81 / ab5b20b29761502c)', () => {
    expect(run([close(' wsBuffered=0 wsBufferedMax=0 closedDrops=1 closedDropBytes=28')])).not.toContain('5667074fdfc950c8');
    expect(run([close(' wsBuffered=0 wsBufferedMax=0 closedDrops=1 closedDropBytes=24')])).not.toContain('5667074fdfc950c8');
    expect(run([close(' wsBuffered=0 wsBufferedMax=0 closedDrops=1 closedDropBytes=60', 1001)])).not.toContain('5667074fdfc950c8');
  });
  it('keeps a close with more or larger trailing datagrams', () => {
    expect(run([close(' wsBuffered=0 wsBufferedMax=0 closedDrops=1 closedDropBytes=61')])).toContain('5667074fdfc950c8');
    expect(run([close(' wsBuffered=0 wsBufferedMax=0 closedDrops=2 closedDropBytes=48')])).toContain('5667074fdfc950c8');
    expect(run([close(' wsBuffered=0 wsBufferedMax=0 closedDrops=180 closedDropBytes=77537')])).toContain('5667074fdfc950c8');
  });
  it('keeps a close that dropped datagrams', () => {
    expect(run([close(' wsBuffered=0 wsBufferedMax=2000000 backpressureDrops=12')])).toContain('5667074fdfc950c8');
  });
});
