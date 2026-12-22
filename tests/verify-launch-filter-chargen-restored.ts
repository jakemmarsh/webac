/**
 * tools/monitor/launch-filter.sh: a pre-world `dropped` on screen `chargen` whose tab came back through the
 * chargen resume (resume_ended chargen_restored / chargen_created, UX.chargen-resume) stays out of the launch
 * section, as char-select drops followed by charselect_restored already did. A chargen drop with no such
 * resume_ended (the attempts failed: Disconnected screen) still shows. 2026-12-10 01:10Z, trace
 * b2c4aa638ae08d39: a hidden tab's socket closed in the skills step and was back in chargen 2 s later.
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const FILTER = path.join(__dirname, '..', 'tools', 'monitor', 'launch-filter.sh');
const run = (lines: string[]): string =>
  execFileSync('bash', [FILTER], { input: `${lines.join('\n')}\n`, env: { ...process.env, MONITOR_OWN_IPS: '192\\.0\\.2\\.1' } }).toString();
const TR = 'b2c4aa638ae08d39';
const dropped = `2026-12-10T01:10:45 [INFO]  t="2026-12-10T01:10:45.157Z" event="client_preworld" ip="198.51.100.7" outcome="dropped" era="eor" server="s1" trace="${TR}" build="0412403e0cb3" screen="chargen" step="skills" code=1006 token="socket_closed" pageMs=173620`;
const ended = (token: string): string =>
  `2026-12-10T01:10:47 [INFO]  t="2026-12-10T01:10:47.302Z" event="client_preworld" ip="198.51.100.7" outcome="resume_ended" era="eor" server="s1" trace="${TR}" build="0412403e0cb3" screen="char-select" token="${token}" pageMs=176170`;

describe('launch-filter.sh: chargen drops the chargen resume brought back', () => {
  it('drops a chargen drop followed by chargen_restored or chargen_created', () => {
    expect(run([dropped, ended('chargen_restored')])).not.toContain(TR);
    expect(run([dropped, ended('chargen_created')])).not.toContain(TR);
  });
  it('drops a chargen drop whose resume reconnected onto character select (chargen_invalid: draft expired)', () => {
    // MON.chargen-invalid-launch, 2026-12-22 01:04Z, trace c9715e9513bf9884: asleep 42 h, reconnected on waking.
    expect(run([dropped, ended('chargen_invalid')])).not.toContain(TR);
  });
  it('keeps a chargen drop with no resume back (or only an offer after a manual login)', () => {
    expect(run([dropped])).toContain(TR);
    expect(run([dropped, ended('chargen_offered')])).toContain(TR);
  });
});
