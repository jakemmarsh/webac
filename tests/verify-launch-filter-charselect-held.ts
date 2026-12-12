/**
 * tools/monitor/launch-filter.sh: a pre-world `dropped` on char-select (or chargen) whose resume is still held
 * waiting for the tab to be shown (`resume_held` token "held", no "released" after it) stays out of the launch
 * section: the machine slept or the tab froze after the drop and the resume waits for the player by design
 * (BUG.sleep-close-then-freeze-resume). Once the hold is released the drop shows again unless the resume brought
 * the tab back. MON.charselect-held-drop, 2026-12-11 23:11Z, AC1999 trace 2bd3597c8b809f39.
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const FILTER = path.join(__dirname, '..', 'tools', 'monitor', 'launch-filter.sh');
const run = (lines: string[]): string =>
  execFileSync('bash', [FILTER], { input: `${lines.join('\n')}\n`, env: { ...process.env, MONITOR_OWN_IPS: '192\\.0\\.2\\.1' } }).toString();
const TR = '2bd3597c8b809f39';
const dropped = (screen = 'char-select'): string =>
  `2026-12-11T23:11:10 [INFO]  t="2026-12-11T23:11:10.114Z" event="client_preworld" ip="198.51.100.7" outcome="dropped" era="ac1999-retail" server="ac1999" trace="${TR}" build="814178933aac" screen="${screen}" code=1006 token="socket_closed" pageMs=2280114`;
const held = (token: string, at = '23:13:22'): string =>
  `2026-12-11T${at} [INFO]  t="2026-12-11T${at}.782Z" event="client_preworld" ip="198.51.100.7" outcome="resume_held" era="ac1999-retail" server="ac1999" trace="${TR}" build="814178933aac" screen="resuming" token="${token}" pageMs=2283110 heldMs=129861`;

describe('launch-filter.sh: char-select drops whose resume waits for the tab', () => {
  it('drops a char-select or chargen drop whose resume is held (stopped → held)', () => {
    expect(run([dropped(), held('stopped'), held('held')])).not.toContain(TR);
    expect(run([dropped('chargen'), held('held')])).not.toContain(TR);
  });
  it('keeps the drop once the hold was released (the resume ran; its outcome decides)', () => {
    expect(run([dropped(), held('stopped'), held('held'), held('released', '23:20:00')])).toContain(TR);
  });
  it('keeps a char-select drop with no hold, and a held drop on another screen', () => {
    expect(run([dropped()])).toContain(TR);
    expect(run([dropped(), held('stopped')])).toContain(TR);
    expect(run([dropped('connecting'), held('held')])).toContain(TR);
  });
  it('leaves other traces alone', () => {
    const other = dropped().replace(TR, 'aaaaaaaaaaaaaaaa');
    expect(run([other, held('held')])).toContain('aaaaaaaaaaaaaaaa');
  });
});
