/**
 * tools/monitor/launch-filter.sh shows every name our own client refuses (`chargen_blocked` `name_banned`). It was hidden
 * as the player's own input, which hid BUG.chargen-refuses-apostrophe for twelve weeks (2026-10-07 to 2026-12-29).
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const FILTER = path.join(__dirname, '..', 'tools', 'monitor', 'launch-filter.sh');
const run = (lines: string[]): string =>
  execFileSync('bash', [FILTER], { input: `${lines.join('\n')}\n`, env: { ...process.env, MONITOR_OWN_IPS: '192\\.0\\.2\\.1' } }).toString();
const blocked = (token: string): string =>
  `2026-12-28T10:00:00 [INFO]  t="2026-12-28T10:00:00.000Z" event="client_preworld" ip="198.51.100.7" outcome="chargen_blocked" era="eor" server="s" trace="0123456789abcdef" build="3ace1d9d4fc6" screen="chargen" step="summary" token="${token}" pageMs=196621`;

describe('launch-filter.sh: names refused by our own client', () => {
  it('lists name_banned', () => { expect(run([blocked('name_banned')])).toContain('name_banned'); });
  it('still leaves out a missing name and unspent credits', () => {
    expect(run([blocked('no_name'), blocked('credit_warning')])).not.toContain('chargen_blocked');
  });
});
