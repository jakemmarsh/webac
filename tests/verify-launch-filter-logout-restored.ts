/**
 * tools/monitor/launch-filter.sh: a pre-world `dropped` on screen `world` with loggingOut=true whose logout resume
 * landed on character select (resume_ended logout_restored, UX.logout-drop-resume) stays out of the launch section;
 * resume-check.py already reports it as LOGOUT RESUMED. A logout drop with no logout_restored, and an in-world drop
 * without loggingOut, still show. MON.logout-drop-launch, 2026-12-12 13:06Z, AC1999 trace a35ac98398ecc285.
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const FILTER = path.join(__dirname, '..', 'tools', 'monitor', 'launch-filter.sh');
const run = (lines: string[]): string =>
  execFileSync('bash', [FILTER], { input: `${lines.join('\n')}\n`, env: { ...process.env, MONITOR_OWN_IPS: '192\\.0\\.2\\.1' } }).toString();
const TR = 'a35ac98398ecc285';
const dropped = (logging: boolean, screen = 'world'): string =>
  `2026-12-12T13:06:02 [INFO]  t="2026-12-12T13:06:02.109Z" event="client_preworld" ip="198.51.100.7" outcome="dropped" era="ac1999-retail" server="ac1999" trace="${TR}" build="c6b3bd611a00" screen="${screen}" token="link_dead" pageMs=2391477 net={"rxAgoMs":39895} slowLine="list" slowLineShownMs=3784 hidden=false${logging ? ' loggingOut=true' : ''}`;
const ended = (token: string): string =>
  `2026-12-12T13:06:04 [INFO]  t="2026-12-12T13:06:04.444Z" event="client_preworld" ip="198.51.100.7" outcome="resume_ended" era="ac1999-retail" server="ac1999" trace="${TR}" build="c6b3bd611a00" screen="char-select" token="${token}" pageMs=2393812`;

describe('launch-filter.sh: logout drops the logout resume brought back', () => {
  it('drops a loggingOut world drop followed by logout_restored', () => {
    expect(run([dropped(true), ended('logout_restored')])).not.toContain(TR);
  });
  it('drops one whose logout had already put up the connecting screen (2026-12-24, trace 10985d344999fee7)', () => {
    expect(run([dropped(true, 'connecting'), ended('logout_restored')])).not.toContain(TR);
    expect(run([dropped(true, 'connecting')])).toContain(TR);
    expect(run([dropped(false, 'connecting'), ended('logout_restored')])).toContain(TR);
  });
  it('keeps a logout drop with no logout_restored, or one that gave up', () => {
    expect(run([dropped(true)])).toContain(TR);
    expect(run([dropped(true), ended('budget_spent')])).toContain(TR);
  });
  it('keeps an in-world drop that was not a logout even if another resume of the trace restored a logout', () => {
    expect(run([dropped(false), ended('logout_restored')])).toContain(TR);
  });
});
