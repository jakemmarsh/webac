/**
 * tools/monitor/launch-filter.sh and check.sh: a lone bolt cast from a ledge at a target over 4 m below, on a page that
 * measured its end flat (no endTargetDzM), is the floor above the target, not a finding (Coldeve 2026-12-29, cell 1c130037).
 * A level one, a second in a row from the same spot, and one from a page that does send the height still show.
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const DIR = path.join(__dirname, '..', 'tools', 'monitor');
const viaFilter = (line: string): string =>
  execFileSync('bash', [path.join(DIR, 'launch-filter.sh')], { input: `${line}\n`, env: { ...process.env, MONITOR_OWN_IPS: '192\\.0\\.2\\.1' } }).toString();
/** check.sh's own pattern, run by grep as it runs it. */
const lone = /^lone_bolt='(.*)'$/m.exec(readFileSync(path.join(DIR, 'check.sh'), 'utf8'))![1]!;
const viaCheck = (line: string): string => execFileSync('bash', ['-c', 'grep -vE "$1" || true', '_', lone], { input: `${line}\n` }).toString();
const bolt = (read: string, dz: string, row = 1, height = ''): string =>
  `2026-12-29T08:54:07 [INFO]  t="2026-12-29T08:54:07.026Z" event="client_world" ip="198.51.100.7" outcome="bolt_no_effect" era="eor" server="s" trace="7925f87d2811cbf5" build="751505be97c5" eid="2bcd7a77591b" read="${read}" spellId=2146 cell="1c130037" agent=true row=${row} overlap=0 distM=51.3 targetMovedM=49.4 echoM=0 boltM=1 flownM=1.5 endTargetM=0.4 dzM=${dz} boltDzM=1 ${height}wordsMs=190 manaMs=2595`;

const flew = (moved: string, flown: string, row = 1, end = 'flying'): string =>
  bolt('unclear', '2.4', row).replace('targetMovedM=49.4', `targetMovedM=${moved}`).replace('flownM=1.5', `flownM=${flown}`) + ` pageLagMs=2709 boltEnd="${end}" stance="49"`;

describe.each([['launch-filter.sh', viaFilter], ['check.sh', viaCheck]] as const)('%s: a bolt from a ledge', (_n, run) => {
  it('leaves out the floor over a target well below', () => {
    for (const read of ['at_target', 'born_hit']) for (const dz of ['-14.3', '-24', '-4.5', '-5']) expect(run(bolt(read, dz)), `${read} ${dz}`).not.toContain('2bcd7a77591b');
  });
  it('keeps every other one', () => {
    for (const dz of ['0', '-1.6', '-4', '14.3', '2.5']) expect(run(bolt('at_target', dz)), dz).toContain('2bcd7a77591b');
    expect(run(bolt('at_target', '-14.3', 2))).toContain('2bcd7a77591b');
    expect(run(bolt('born_blocked', '-14.3'))).toContain('2bcd7a77591b');
    expect(run(bolt('at_target', '-14.3', 1, 'endTargetDzM=0.4 '))).toContain('2bcd7a77591b');
  });
  it('leaves out a lone miss still flying past a target that ran', () => {
    expect(run(flew('42.8', '154.7'))).not.toContain('2bcd7a77591b');
    expect(run(flew('5', '100'))).not.toContain('2bcd7a77591b');
  });
  it('keeps one past a target that stood, a short one, a second in a row, and one that ended', () => {
    for (const l of [flew('0', '166'), flew('3.7', '180.5'), flew('42.8', '54.7'), flew('42.8', '154.7', 2), flew('42.8', '154.7', 1, 'state')]) expect(run(l)).toContain('2bcd7a77591b');
  });
  // Coldeve 2026-12-29 12:49-13:01Z: four deleted about 1.5 s out, each past a target that ran.
  const lost = (moved: string, row = 1, ethereal = false, end = 'delete') =>
    flew(moved, '46.6', row, end).replace('read="unclear"', 'read="expired"').replace('row=', `boltEthereal=${ethereal} row=`);
  it('leaves out a lone solid one the server deleted unexploded past a target that ran', () => {
    for (const moved of ['6', '15.8', '42.3']) expect(run(lost(moved)), moved).not.toContain('2bcd7a77591b');
  });
  it('keeps one deleted past a target that stood, a second in a row, an ethereal one, and one that exploded', () => {
    for (const l of [lost('0'), lost('4.9'), lost('42.3', 2), lost('42.3', 1, true), lost('42.3', 1, false, 'explode')]) expect(run(l)).toContain('2bcd7a77591b');
  });
});
