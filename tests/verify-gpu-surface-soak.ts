/**
 * TOOL.gpu-surface-soak — the surface probe and the decisions of the real-GPU
 * soak's surface budgets and graphics-loss step (tools/lib/gpu-surfaces.ts,
 * used by tools/perf-soak.ts). The browser side is the lead's live run; this
 * drives the parsing and every pass / fail rule with the numbers measured on
 * 2026-12-20 (BUG.text-canvas-backing-churn).
 */
import { describe, it, expect } from 'vitest';
import {
  LOSS_RECOVERY_MS, SURFACE_CEILING, findGpuProcessPid, gpuProcessPid, ioSurfaceCount, lossStepFailures, parseVmmapIOSurfaces,
  summarizeSurfaces, surfaceBudgetBreaches, surfaceReturnBound, type LossEvidence,
} from '../tools/lib/gpu-surfaces.ts';

const VMMAP = `Process:         Chromium Helper (GPU) [41234]
Physical footprint:         412.6M
==== Summary for process 41234
ReadOnly portion of Libraries: Total=1.1G resident=310.2M(28%) swapped_out_or_unallocated=806.0M(72%)

                                VIRTUAL RESIDENT    DIRTY  SWAPPED VOLATILE   NONVOL    EMPTY   REGION
REGION TYPE                        SIZE     SIZE     SIZE     SIZE     SIZE     SIZE     SIZE    COUNT (non-coalesced)
===========                     ======= ========    =====  ======= ========   ======    =====  =======
CoreAnimation                      880K     880K     880K       0K       0K     880K       0K       18
IOAccelerator                    212.4M   180.1M   180.1M       0K       0K   180.1M       0K      611
IOSurface                         96.5M    96.5M    96.5M       0K       0K    96.5M       0K      184
MALLOC_TINY                       8192K    3312K    3312K       0K       0K       0K       0K        2         see MALLOC ZONE table below
Stack                             44.2M     512K     512K       0K       0K       0K       0K       28
===========                     ======= ========    =====  ======= ========   ======    =====  =======
TOTAL                              3.4G   612.0M   301.4M       0K       0K   277.5M       0K     3712

                                 VIRTUAL   RESIDENT      DIRTY    SWAPPED ALLOCATION      BYTES DIRTY+SWAP          REGION
MALLOC ZONE                         SIZE       SIZE       SIZE       SIZE      COUNT  ALLOCATED  FRAG SIZE  % FRAG   COUNT
===========                      =======  =========  =========  =========  =========  =========  =========  ======  ======
DefaultMallocZone_0x104b3c000     176.0M      22.1M      22.1M         0K     101234      18.4M      3712K     17%      31
`;

describe('parseVmmapIOSurfaces — the IOSurface row of vmmap --summary', () => {
  it('reads the region count (the last column), not a size', () => {
    expect(parseVmmapIOSurfaces(VMMAP)).toBe(184);
  });
  it('a summary with no IOSurface row is 0; text that is no summary is null', () => {
    expect(parseVmmapIOSurfaces(VMMAP.split('\n').filter((l) => !l.startsWith('IOSurface')).join('\n'))).toBe(0);
    expect(parseVmmapIOSurfaces('vmmap: no process with pid 41234')).toBeNull();
    expect(parseVmmapIOSurfaces('')).toBeNull();
  });
  it('adds up more than one IOSurface row and ignores rows that only mention the word', () => {
    const two = VMMAP.replace('MALLOC_TINY', 'IOSurface (reserved)               64K       0K       0K       0K       0K       0K       0K        3 \nMALLOC_TINY');
    expect(parseVmmapIOSurfaces(two)).toBe(187);
    expect(parseVmmapIOSurfaces(VMMAP.replace('CoreAnimation     ', 'NotIOSurface      '))).toBe(184);
  });
});

describe('findGpuProcessPid — the GPU process of OUR browser, by parent pid', () => {
  const ps = [
    '  501     1 /sbin/launchd',
    ' 7000   501 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ' 7010  7000 /Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Helper (GPU).app/Contents/MacOS/Google Chrome Helper (GPU) --type=gpu-process --user-data-dir=/x',
    ' 9000  8999 /Users/x/Library/Caches/ms-playwright/chromium-1200/chrome-mac/Chromium.app/Contents/MacOS/Chromium --headless --remote-debugging-pipe',
    ' 9004  9000 /Users/x/…/Chromium Helper.app/Contents/MacOS/Chromium Helper --type=utility --utility-sub-type=network.mojom.NetworkService',
    ' 9005  9000 /Users/x/…/Chromium Helper (Renderer).app/Contents/MacOS/Chromium Helper (Renderer) --type=renderer --note=--type=gpu-process-like',
    ' 9007  9000 /Users/x/…/Chromium Helper (GPU).app/Contents/MacOS/Chromium Helper (GPU) --type=gpu-process --ignore-gpu-blocklist',
    ' 9100  9050 /Users/x/…/Chromium Helper (GPU).app/Contents/MacOS/Chromium Helper (GPU) --type=gpu-process',
  ].join('\n');
  it('takes the --type=gpu-process child of the given browser and no other browser\'s', () => {
    expect(findGpuProcessPid(ps, 9000)).toBe(9007);
    expect(findGpuProcessPid(ps, 7000)).toBe(7010);
    expect(findGpuProcessPid(ps, 9050)).toBe(9100);
  });
  it('null when that browser has none (between a crash and the relaunch) or is unknown', () => {
    expect(findGpuProcessPid(ps.split('\n').filter((l) => !l.includes(' 9007 ')).join('\n'), 9000)).toBeNull();
    expect(findGpuProcessPid(ps, 4242)).toBeNull();
    expect(findGpuProcessPid('', 9000)).toBeNull();
  });
  it('the live probes answer null without a pid, off macOS, and for a pid that is not a process', () => {
    expect(gpuProcessPid(undefined)).toBeNull();
    expect(ioSurfaceCount(null)).toBeNull();
    expect(ioSurfaceCount(process.pid, 'linux')).toBeNull();
    // This test's own process has no --type=gpu-process child.
    expect(gpuProcessPid(process.pid)).toBeNull();
  });
});

describe('the surface budgets — a ceiling, and back to baseline after the workload', () => {
  it('the fixed build (141 idle, 177-184 through 144 toggles) passes', () => {
    const s = summarizeSurfaces([141, 177, 184, 181, null, 179, 178, 150])!;
    expect(s).toEqual({ samples: 7, baseline: 141, min: 141, max: 184, final: 150, ceiling: SURFACE_CEILING, returnBound: 276 });
    expect(surfaceBudgetBreaches(s)).toEqual([]);
  });
  it('the old build\'s swing (155 idle, 500-1730) fails the return to baseline; a climb past the ceiling fails that too', () => {
    const old = summarizeSurfaces([155, 512, 1730, 1104, 640])!;
    expect(surfaceReturnBound(155)).toBe(293);
    // With the ceiling at 1500 the 1730 peak fails as well as the return to baseline (the live pre-fix run peaked at 3944, 2026-12-20).
    expect(surfaceBudgetBreaches(old)).toEqual(expect.arrayContaining([expect.stringMatching(/155 → 640 after the workload \(> 293/), expect.stringMatching(/peaked at 1730 \(> ceiling 1500/)]));
    const loop = summarizeSurfaces([155, 2100, 9800, 16_300, 210])!;
    expect(surfaceBudgetBreaches(loop)).toEqual([expect.stringMatching(/peaked at 16300 \(> ceiling 1500/)]);
    const both = summarizeSurfaces([155, 4001, 4001])!;
    expect(surfaceBudgetBreaches(both)).toHaveLength(2);
  });
  it('exactly at the bounds passes, the ceiling can be changed, and no reading is no summary', () => {
    expect(surfaceBudgetBreaches(summarizeSurfaces([100, 1500, 225])!)).toEqual([]);
    expect(surfaceBudgetBreaches(summarizeSurfaces([100, 1500, 226])!)).toHaveLength(1);
    expect(surfaceBudgetBreaches(summarizeSurfaces([100, 600, 120], 500)!)).toEqual([expect.stringMatching(/peaked at 600 \(> ceiling 500/)]);
    expect(summarizeSurfaces([null, undefined])).toBeNull();
    expect(summarizeSurfaces([])).toBeNull();
  });
});

describe('lossStepFailures — after the page loses graphics', () => {
  /** Readings every 2.5 s for 60 s. */
  const readings = (at: (ms: number) => number | null) => Array.from({ length: 24 }, (_, i) => ({ ms: (i + 1) * 2500, surfaces: at((i + 1) * 2500) }));
  const good: LossEvidence = {
    mode: 'gpu-process', baseline: 180, after: readings((ms) => (ms < 10_000 ? 40 : 176)),
    gpuPidBefore: 9007, gpuPidAfter: 9311, webglLost: 1, canvas2dLost: 212,
    gameContextLive: false, noticeShown: true, inkBefore: { inked: 212, blank: 3 }, inkAfter: { inked: 212, blank: 3 }, surfacesExpected: true,
  };

  it('a real crash the page heals from passes: surfaces back and flat, the notice up, the text drawn', () => {
    expect(lossStepFailures(good)).toEqual([]);
    // The world coming back instead of the notice is as good.
    expect(lossStepFailures({ ...good, gameContextLive: true, noticeShown: false })).toEqual([]);
  });

  it('the 2026-12-20 loop (about 100 surfaces a second after the crash) fails on the count and on the climb', () => {
    const f = lossStepFailures({ ...good, after: readings((ms) => 180 + Math.round(ms / 10)) });
    expect(f).toEqual([
      expect.stringMatching(/not back to baseline 60 s after the loss: 6180 at 60 s \(baseline 180, bound 325\)/),
      expect.stringMatching(/still climbing after the loss: \+2000 over the last 20 s/),
      expect.stringMatching(/peaked at 6180 after the loss/),
    ]);
  });

  it('a slow steady climb inside the bound is still a climb', () => {
    const f = lossStepFailures({ ...good, after: readings((ms) => 100 + Math.round(ms / 300)) });
    expect(f).toEqual([expect.stringMatching(/still climbing after the loss: \+67 over the last 20 s \(233 → 300\)/)]);
  });

  it('a spike that is over by the last 20 s is recovery, not a failure', () => {
    expect(lossStepFailures({ ...good, after: readings((ms) => (ms < 30_000 ? 900 : 190)) })).toEqual([]);
  });

  it('blank labels and missing text fail; the strict mode allows no added blank canvas', () => {
    expect(lossStepFailures({ ...good, inkAfter: { inked: 211, blank: 4 } })).toEqual([expect.stringMatching(/blank labels after the loss: 4 .*\(3 before\)/)]);
    expect(lossStepFailures({ ...good, inkAfter: { inked: 150, blank: 3 } })).toEqual([expect.stringMatching(/text not drawn again after the loss: 150 .*\(212 before, need 190\)/)]);
    expect(lossStepFailures({ ...good, inkBefore: { inked: 0, blank: 0 }, inkAfter: { inked: 0, blank: 0 } })).toEqual([expect.stringMatching(/nothing to compare/)]);
    const webgl: LossEvidence = { ...good, mode: 'webgl', gpuPidAfter: 9007, canvas2dLost: 0, gameContextLive: true, noticeShown: false };
    expect(lossStepFailures({ ...webgl, inkAfter: { inked: 205, blank: 5 } })).toEqual([]);
    expect(lossStepFailures({ ...webgl, inkAfter: { inked: 205, blank: 6 } })).toHaveLength(1);
  });

  it('neither the world nor the notice is a failure', () => {
    expect(lossStepFailures({ ...good, gameContextLive: false, noticeShown: false })).toEqual([expect.stringMatching(/still lost and the lost-graphics notice is not showing/)]);
  });

  it('a step that lost nothing tested nothing', () => {
    expect(lossStepFailures({ ...good, gpuPidAfter: 9007 })).toEqual([expect.stringMatching(/GPU process did not crash \(still pid 9007\)/)]);
    expect(lossStepFailures({ ...good, webglLost: 0, canvas2dLost: 0 })).toEqual([expect.stringMatching(/saw no context loss/)]);
    expect(lossStepFailures({ ...good, mode: 'webgl', gpuPidAfter: 9007, webglLost: 0, gameContextLive: true })).toEqual([expect.stringMatching(/never reported webglcontextlost/)]);
  });

  it('no surface reading: a failure for the real crash on macOS, a skip for the page-level loss and off macOS', () => {
    const none = { ...good, baseline: null, after: readings(() => null) };
    expect(lossStepFailures(none)).toEqual([expect.stringMatching(/no GPU surface reading/)]);
    expect(lossStepFailures({ ...none, surfacesExpected: false })).toEqual([]);
    expect(lossStepFailures({ ...none, mode: 'webgl', gpuPidAfter: 9007, gameContextLive: true })).toEqual([]);
    // Readings that stop early never count as a recovery.
    expect(lossStepFailures({ ...good, after: good.after.filter((r) => r.ms <= 40_000) })).toEqual([expect.stringMatching(/readings stop 40 s after the loss \(need 60 s\)/)]);
    expect(LOSS_RECOVERY_MS).toBe(60_000);
  });
});
