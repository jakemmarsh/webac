/**
 * MON.darkdestiny-release — tools/monitor/dat-release.py: Dark Destiny's server boots every client
 * whose DAT iterations differ from its own (ClassicACE DDDHandler.cs DDD_InterrogationResponse), and
 * never states its iterations, so a DAT-version boot from that world is the one sign its operators
 * shipped a release newer than the set webAC hosts. One finding names the hosted set (the production
 * pointer) and asks for the new link; the ack file quiets it until the hosted set changes.
 *
 * Kept apart from the public tests: tools/monitor is private.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'tools', 'monitor', 'dat-release.py');
const PROD = path.join(ROOT, 'deploy', 'web', 'env', 'production.json');
const DD = '0c4eec44-a1cc-44b9-84b3-9df3e283e54b';
const DOCTIDE = '1528da56-f52c-4e84-947c-a814255c7a23';

let dir: string;
beforeAll(() => { dir = mkdtempSync(path.join(tmpdir(), 'dd-release-')); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

function run(lines: string[], opts: { config?: string; ack?: string } = {}): string {
  const args = [SCRIPT, '--config', opts.config ?? PROD];
  if (opts.ack !== undefined) {
    const f = path.join(dir, `ack-${Math.random().toString(36).slice(2)}`);
    writeFileSync(f, opts.ack);
    args.push('--ack', f);
  }
  return execFileSync('python3', args, { input: `${lines.join('\n')}\n` }).toString();
}

/** A client_preworld login_refused as the bridge logs it (addresses are documentation ranges). */
const refused = (o: { server?: string; era?: string; token: string; trace?: string; at?: string }) =>
  `${o.at ?? '2026-12-20T03:04:05'} [INFO]  t="${o.at ?? '2026-12-20T03:04:05'}.085Z" event="client_preworld" outcome="login_refused" ip="198.51.100.7" era="${o.era ?? 'darkdestiny'}" server="${o.server ?? DD}" trace="${o.trace ?? 'aaaabbbbccccdddd'}" build="570a5897532c" screen="charselect" token="${o.token}" pageMs=41000 screenMs=600 sinceLoginMs=2100`;
/** A client_world end carrying the boot reason's token. */
const worldBoot = (token: string, trace: string) =>
  `2026-12-20T03:09:00 [INFO]  t="2026-12-20T03:09:00.000Z" event="client_world" outcome="world_left" ip="198.51.100.7" era="darkdestiny" server="${DD}" trace="${trace}" build="570a5897532c" exit="disconnected" endCause="server_boot" bootKind="boot" bootReason="${token}"`;

describe('dat-release.py: a DAT-version boot from Dark Destiny', () => {
  it('prints one finding naming the hosted set and the ask, counting sessions once each', () => {
    const out = run([
      refused({ token: 'boot_dat_location_missing', trace: 'aaaabbbbccccdddd', at: '2026-12-20T03:04:05' }),
      refused({ token: 'boot_dat_location_missing', trace: 'aaaabbbbccccdddd', at: '2026-12-20T03:05:00' }),
      refused({ token: 'boot_dat_location_missing', trace: '1111222233334444', at: '2026-12-20T03:01:00' }),
      worldBoot('boot_dat_incomplete', '5555666677778888'),
    ]);
    const lines = out.trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^FINDING darkdestiny release: Dark Destiny has a newer DAT release than darkdestiny-1\.3; Jake pastes the new Mega link/);
    expect(lines[0]).toContain('3 session(s) booted, first 2026-12-20T03:01:00');
    expect(lines[0]).not.toMatch(/198\.51\.100\.7/);
  });

  it('knows the world by its id in any casing, or by the era a page booted', () => {
    expect(run([refused({ server: DD.toUpperCase(), era: 'classicace-infiltration', token: 'boot_dat_location_missing' })])).toMatch(/^FINDING darkdestiny release/);
    expect(run([refused({ server: 'custom-bridge', era: 'darkdestiny', token: 'boot_dat_location_missing' })])).toMatch(/^FINDING darkdestiny release/);
  });

  it('names the set from the config it is given (the next release needs no script change)', () => {
    const cfg = path.join(dir, 'next.json');
    writeFileSync(cfg, JSON.stringify({ eraDatSets: { darkdestiny: 'https://dats.example.org/v1/sets/darkdestiny-1.4.json' } }));
    expect(run([refused({ token: 'boot_dat_location_missing' })], { config: cfg })).toContain('newer DAT release than darkdestiny-1.4;');
  });

  it('says so when the server is BEHIND the hosted set (boot_dat_newer), as its own line', () => {
    const out = run([refused({ token: 'boot_dat_newer' })]);
    expect(out).toMatch(/^FINDING darkdestiny release: Dark Destiny's server runs OLDER DATs than darkdestiny-1\.3/);
    expect(out).not.toContain('Jake pastes');
  });

  it('is silent for other boots on Dark Destiny, for DAT boots on other worlds, and for an empty log', () => {
    expect(run([
      refused({ token: 'boot_password_mismatch' }),
      refused({ token: 'boot_client_version' }),
      refused({ token: 'boot_other' }),
      refused({ server: DOCTIDE, era: 'classicace-infiltration', token: 'boot_dat_location_missing' }),
      refused({ server: DOCTIDE, era: 'eor', token: 'boot_dat_newer' }),
    ])).toBe('');
    expect(run([])).toBe('');
  });

  it('an ack holding the hosted set\'s name quiets it; an ack for an earlier set, or an empty one, does not', () => {
    const boots = [refused({ token: 'boot_dat_location_missing' })];
    expect(run(boots, { ack: 'darkdestiny-1.3\n' })).toMatch(/^ACKNOWLEDGED darkdestiny release: Dark Destiny has a newer DAT release than darkdestiny-1\.3/);
    expect(run(boots, { ack: 'darkdestiny-1.2\n' })).toMatch(/^FINDING darkdestiny release/);
    expect(run(boots, { ack: '' })).toMatch(/^FINDING darkdestiny release/);
  });
});
