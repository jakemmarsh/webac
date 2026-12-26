/**
 * tools/monitor/launch-filter.sh, MON.unasked-move-confirmed-recall (2026-12-26): a short PlayerTeleport 14 s after
 * the server set the player's motion is ACE's marketplace recall (a fixed 14 s wait, Player_Location.cs:243) on a
 * world that asks first. Prod trace 97d57f352e08bcfb, five times; the third had pushed our Yes out of lastSends. Everything near that shape still shows.
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const FILTER = path.join(__dirname, '..', 'tools', 'monitor', 'launch-filter.sh');
const TR = '97d57f352e08bcfb';
const shows = (via: string, smMs: number): boolean =>
  execFileSync('bash', [FILTER], {
    input: `2026-12-26T08:39:11 [INFO]  t="2026-12-26T08:39:11.916Z" event="client_world" ip="198.51.100.7" outcome="portal_unasked_move" era="eor" server="w" trace="${TR}" build="1b0af601ebde" via="${via}" dist=4.3 dz=0 smType=0 smFwd=3 smMs=${smMs} stood="c228z72" lastSends=[{"seq":1,"flags":"0x00000006","what":"f7b1:0055","agoMs":963}]\n`,
    env: { ...process.env, MONITOR_OWN_IPS: '192\\.0\\.2\\.1' },
  }).toString().includes(TR);

describe('launch-filter.sh: a recall the world asked about first', () => {
  it('drops the prod events', () => {
    for (const ms of [14059, 14080, 14101]) expect(shows('tp', ms)).toBe(false);
  });
  it('keeps a server motion of any other age, and a blip', () => {
    for (const ms of [1410, 13999, 14200, 141010]) expect(shows('tp', ms)).toBe(true);
    expect(shows('blip', 14101)).toBe(true);
  });
});
