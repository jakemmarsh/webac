/**
 * tools/monitor/launch-filter.sh: a world_left whose only errors are WebGL context losses the browser
 * restored is a recovered session, not a finding, however many losses there were. Each loss is one
 * client_error, so errors == contextLossCount (2026-12-20 21:21Z, trace 371e8c2258d76a0c: two losses
 * 2.6 min apart, restored in 1.2 s / 1.7 s, 83 min more play, closed the tab). A loss never restored, an
 * extra error beyond the losses, or a freeze still shows.
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const FILTER = path.join(__dirname, '..', 'tools', 'monitor', 'launch-filter.sh');
const TRACE = '371e8c2258d76a0c';
const run = (lines: string[]): string =>
  execFileSync('bash', [FILTER], { input: `${lines.join('\n')}\n`, env: { ...process.env, MONITOR_OWN_IPS: '192\\.0\\.2\\.1' } }).toString();
const left = (o: { exit?: string; errors: number; freezes?: number; restored?: boolean; count: number }): string =>
  `2026-12-20T20:33:26 [INFO]  t="2026-12-20T20:33:26.621Z" event="client_world" ip="198.51.100.7" outcome="world_left" era="eor" server="coldeve" trace="${TRACE}" build="a3e8ec9ca8ed" eid="c615ae89058a" exit="${o.exit ?? 'closed_tab'}" sessionMs=17067722 contextLost=true errors=${o.errors} freezes=${o.freezes ?? 0} frozenMs=0 lastBeatAgoMs=836 contextRestored=${o.restored ?? true} contextLossCount=${o.count} restoreMs=1680 lostNoticeShown=false lostNoticeReload=false contextLosses=[]`;

describe('launch-filter.sh: sessions whose only errors are restored context losses', () => {
  it('drops two restored losses with errors=2 (the 2026-12-20 trace)', () => {
    expect(run([left({ errors: 2, count: 2 })])).not.toContain(TRACE);
    expect(run([left({ errors: 3, count: 3, exit: 'logout' })])).not.toContain(TRACE);
  });
  it('still drops the single recovered loss', () => {
    expect(run([left({ errors: 1, count: 1 })])).not.toContain(TRACE);
  });
  it('keeps an error beyond the losses', () => {
    expect(run([left({ errors: 3, count: 2 })])).toContain(TRACE);
  });
  it('keeps a loss never restored', () => {
    expect(run([left({ errors: 2, count: 2, restored: false })])).toContain(TRACE);
  });
  it('keeps a session that froze', () => {
    expect(run([left({ errors: 2, count: 2, freezes: 1 })])).toContain(TRACE);
  });
  it('keeps a disconnect', () => {
    expect(run([left({ errors: 2, count: 2, exit: 'disconnected' })])).toContain(TRACE);
  });
});
