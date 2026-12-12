/**
 * MON.takeover-page-left — tools/monitor/launch-filter.sh drops a page_left / page_hidden on the
 * Disconnected screen from a tab whose world session ended because another login took the
 * account (world_left endCause account_taken / other_tab in the same window): the takeover is
 * already reported under resume-check.py's STOPPED BY DESIGN. Shape of production trace
 * 6785af5014a7ec54 (2026-12-04: account_taken at 16:55Z, the tab closed 7.8 min later), addresses
 * replaced. A Disconnected-screen page_left from any other trace still alerts.
 *
 * Kept apart from the public tests: tools/monitor is private.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as path from 'node:path';

const FILTER = path.join(__dirname, '..', 'tools', 'monitor', 'launch-filter.sh');

function filter(lines: string[]): string {
  return execFileSync('bash', [FILTER], { input: `${lines.join('\n')}\n`, env: { ...process.env, MONITOR_OWN_IPS: '192\\.0\\.2\\.1' } }).toString();
}

const worldLeft = (trace: string, endCause: string) =>
  `2026-12-04T16:55:31 [INFO]  t="2026-12-04T16:55:31.085Z" event="client_world" outcome="world_left" ip="198.51.100.7" era="eor" server="26d9ec3d-9fbf-4fda-95f9-8d87e005ae3a" trace="${trace}" build="570a5897532c" eid="dc42d3fdf3f3" exit="disconnected" sessionMs=20673938 contextLost=false errors=0 endCause="${endCause}" hiddenMs=69944`;

const disconnectedLeave = (trace: string, outcome: 'page_left' | 'page_hidden') =>
  `2026-12-04T17:04:14 [INFO]  t="2026-12-04T17:04:14.037Z" event="client_preworld" outcome="${outcome}" ip="198.51.100.7" era="eor" server="26d9ec3d-9fbf-4fda-95f9-8d87e005ae3a" trace="${trace}" build="570a5897532c" screen="disconnected" pageMs=21211777 screenMs=466432 sinceLoginMs=21202027 eid="302ecf44ecae" net={"rxAgoMs":522703}`;

describe('launch-filter.sh: leaving the Disconnected screen after an account takeover', () => {
  it('drops the page_left and page_hidden of a tab whose account another login took', () => {
    for (const cause of ['account_taken', 'other_tab']) {
      const out = filter([
        worldLeft('6785af5014a7ec54', cause),
        disconnectedLeave('6785af5014a7ec54', 'page_hidden'),
        disconnectedLeave('6785af5014a7ec54', 'page_left'),
      ]);
      expect(out).not.toMatch(/outcome="page_(left|hidden)"/);
    }
  });

  it('keeps a Disconnected-screen page_left from a tab with no takeover, beside one that had one', () => {
    const out = filter([
      worldLeft('6785af5014a7ec54', 'account_taken'),
      disconnectedLeave('6785af5014a7ec54', 'page_left'),
      disconnectedLeave('aaaabbbbccccdddd', 'page_left'),
    ]);
    expect(out.match(/outcome="page_left"/g)).toHaveLength(1);
    expect(out).toMatch(/trace="aaaabbbbccccdddd"/);
  });

  it('keeps a Disconnected-screen page_left after a server_boot end (not a takeover)', () => {
    const out = filter([
      worldLeft('6785af5014a7ec54', 'server_boot'),
      disconnectedLeave('6785af5014a7ec54', 'page_left'),
    ]);
    expect(out).toMatch(/outcome="page_left"/);
  });
});

/**
 * MON.takeover-first-minute — a takeover inside the session's first minute is reported by the world
 * reporter's first_minute (exit="disconnected" + endCause), never by world_left (WorldReporter.left).
 * Shape of production trace 7bb6c649dc8d767c (2026-12-12 11:28Z: a second tab of the same browser
 * logged in to the account 2.4 s after this one entered; ACE's CharacterError.Logon then landed on
 * the Disconnected screen), addresses replaced.
 */
const firstMinuteLeft = (trace: string, endCause: string) =>
  `2026-12-12T11:28:25 [INFO]  t="2026-12-12T11:28:25.180Z" event="client_world" ip="198.51.100.7" outcome="first_minute" era="eor" server="26d9ec3d-9fbf-4fda-95f9-8d87e005ae3a" trace="${trace}" build="c6b3bd611a00" eid="d2a0f366c711" exit="disconnected" leftAfterMs=2411 resumed=false startedHidden=false frames=38 worldFrames=0 errors=0 endCause="${endCause}"`;

const logonCharError = (trace: string) =>
  `2026-12-12T11:28:25 [INFO]  t="2026-12-12T11:28:25.216Z" event="client_preworld" ip="198.51.100.7" outcome="char_error" era="eor" server="26d9ec3d-9fbf-4fda-95f9-8d87e005ae3a" trace="${trace}" build="c6b3bd611a00" screen="disconnected" code=1 token="ID_CHAR_ERROR_LOGON" pageMs=20392 screenMs=0 sinceLoginMs=8419 eid="a5313b8429a4"`;

describe('launch-filter.sh: a takeover inside the first minute in the world', () => {
  it('drops the Logon char_error of a tab whose first_minute ended other_tab / account_taken', () => {
    for (const cause of ['other_tab', 'account_taken']) {
      const out = filter([firstMinuteLeft('7bb6c649dc8d767c', cause), logonCharError('7bb6c649dc8d767c')]);
      expect(out).not.toMatch(/outcome="char_error"/);
    }
  });

  it('keeps the Logon char_error after a first_minute that ended any other way, or on another trace', () => {
    expect(filter([firstMinuteLeft('7bb6c649dc8d767c', 'server_boot'), logonCharError('7bb6c649dc8d767c')]))
      .toMatch(/outcome="char_error"/);
    expect(filter([firstMinuteLeft('7bb6c649dc8d767c', 'other_tab'), logonCharError('aaaabbbbccccdddd')]))
      .toMatch(/outcome="char_error".*trace="aaaabbbbccccdddd"/);
  });
});
