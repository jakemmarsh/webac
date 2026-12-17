/**
 * tools/monitor/launch-filter.sh: a world session the page's link check closed (world_left endCause link_dead)
 * whose resume came back (first_minute resumed=true) keeps its bridge session_close out of the launch section
 * even with closedDrops (the server's late burst after the page gave up). MON.linkdead-resumed-closed-drops,
 * 2026-12-17 00:25Z, trace ebdbd7331d8f55ad. Without the resume, or with drops while open, it still shows.
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const FILTER = path.join(__dirname, '..', 'tools', 'monitor', 'launch-filter.sh');
const run = (lines: string[]): string =>
  execFileSync('bash', [FILTER], { input: `${lines.join('\n')}\n`, env: { ...process.env, MONITOR_OWN_IPS: '192\\.0\\.2\\.1' } }).toString();
const TR = 'ebdbd7331d8f55ad';
const left = `2026-12-17T00:25:03 [INFO]  t="2026-12-17T00:25:03.368Z" event="client_world" ip="198.51.100.7" outcome="world_left" era="eor" server="srv" trace="${TR}" build="b" eid="e1" exit="disconnected" sessionMs=1862348 contextLost=false errors=0 endCause="link_dead" net={"rxAgoMs":39853}`;
const close = (mid = 'dropped=0 wsBuffered=0 wsBufferedMax=0 closedDrops=6 closedDropBytes=2048'): string =>
  `2026-12-17T00:25:04 [INFO]  t="2026-12-17T00:25:04.133Z" event="session_close" session=436 ip="198.51.100.7" server="srv" reason="ws_close" trace="${TR}" durationMs=1877297 browserQuietMs=764 serverQuietMs=14 bytesFromBrowser=207237 bytesToServer=206868 bytesFromServer=3198760 bytesToBrowser=3196712 packetsUp=3600 packetsDown=15076 ${mid} peerCloseCode=1005 active=10`;
const back = `2026-12-17T00:26:11 [INFO]  t="2026-12-17T00:26:11.414Z" event="client_world" ip="198.51.100.7" outcome="first_minute" era="eor" server="srv" trace="${TR}" build="b" eid="e2" exit="still_in" resumed=true startedHidden=false frames=3378 worldFrames=3067 keys=0`;
const closeLines = (out: string): string[] => out.split('\n').filter((l) => l.includes('event="session_close"'));

describe('launch-filter.sh: link-dead world drop whose resume came back', () => {
  it('drops the session_close with closedDrops', () => {
    expect(closeLines(run([left, close(), back]))).toEqual([]);
  });
  it('keeps it when the resume never came back', () => {
    expect(closeLines(run([left, close()]))).toHaveLength(1);
  });
  it('keeps it when datagrams were dropped while the socket was open', () => {
    expect(closeLines(run([left, close('dropped=4 wsBuffered=0 wsBufferedMax=0 closedDrops=6 closedDropBytes=2048'), back]))).toHaveLength(1);
  });
  it('keeps it for a drop that was not the link check', () => {
    expect(closeLines(run([left.replace('link_dead', 'socket_closed'), close(), back]))).toHaveLength(1);
  });
});
