/**
 * tools/monitor/launch-filter.sh: a tab at character select (or chargen) whose machine slept reports `dropped`
 * token client_suspended on wake, its char-select resume arms (screen "resuming"), and the player closes the tab
 * within a second. That `page_left` on "resuming" is leaving character select, a choice, so it stays out of the
 * launch section when it comes under 5 s into the screen. MON.sleep-wake-charselect-close (AC1999 trace
 * a54e05c779948d46, 2026-12-19 23:18Z: page_left 0.8 s after the wake; the same shape in 59760c3051a8c5cf,
 * 7c3945e24f1a7bfb, 77913f438ba0787c).
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const FILTER = path.join(__dirname, '..', 'tools', 'monitor', 'launch-filter.sh');
const run = (lines: string[]): string =>
  execFileSync('bash', [FILTER], { input: `${lines.join('\n')}\n`, env: { ...process.env, MONITOR_OWN_IPS: '192\\.0\\.2\\.1' } }).toString();
const TR = 'a54e05c779948d46';
const dropped = (screen = 'char-select', token = 'client_suspended'): string =>
  `2026-12-19T23:18:22 [INFO]  t="2026-12-19T23:18:22.069Z" event="client_preworld" ip="198.51.100.7" outcome="dropped" era="ac1999-retail" server="ac1999" trace="${TR}" build="e3def5842114" screen="${screen}" code=1006 token="${token}" pageMs=7037509 screenMs=1933183 sinceLoginMs=1933320 eid="bcbd874ba970" hidden=false`;
const left = (screenMs: number, screen = 'resuming'): string =>
  `2026-12-19T23:18:22 [INFO]  t="2026-12-19T23:18:22.880Z" event="client_preworld" ip="198.51.100.7" outcome="page_left" era="ac1999-retail" server="ac1999" trace="${TR}" build="e3def5842114" screen="${screen}" pageMs=7038319 screenMs=${screenMs} sinceLoginMs=1934130 eid="276fa1258be7" net={"rxAgoMs":1033891}`;

describe('launch-filter.sh: a char-select tab closed on waking from sleep', () => {
  it('drops a page_left under 5 s into resuming after a client_suspended char-select or chargen drop', () => {
    expect(run([dropped(), left(794)])).not.toContain('outcome="page_left"');
    expect(run([dropped(), left(4999)])).not.toContain('outcome="page_left"');
    expect(run([dropped('chargen'), left(12)])).not.toContain('outcome="page_left"');
  });
  it('keeps a page_left 5 s or more into resuming (the player may have given up on a slow resume)', () => {
    expect(run([dropped(), left(5000)])).toContain('outcome="page_left"');
    expect(run([dropped(), left(63000)])).toContain('outcome="page_left"');
  });
  it('keeps it after a drop that was not a sleep, or a sleep drop from another screen', () => {
    expect(run([dropped('char-select', 'socket_closed'), left(794)])).toContain('outcome="page_left"');
    expect(run([dropped('world'), left(794)])).toContain('outcome="page_left"');
    expect(run([left(794)])).toContain('outcome="page_left"');
  });
  it('leaves other traces alone', () => {
    const other = left(794).replace(TR, 'bbbbbbbbbbbbbbbb');
    expect(run([dropped(), other])).toContain('bbbbbbbbbbbbbbbb');
  });
});
