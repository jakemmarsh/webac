/**
 * AGENT.hosted-mcp-connector step 4 — the player always wins
 * (agent/claudeControl.ts, docs/hosted-agent-connector.md §5): acting while
 * Claude plays takes over; Claude's acting calls are refused until the player
 * has been idle 60 s or resumes; pause refuses all but status; the history.
 * Through the real TabRelay, as the bridge's calls arrive.
 */
import { describe, expect, it } from 'vitest';
import { CLAUDE_ACTIVE_MS, ClaudeControl, PLAYER_IDLE_RESUME_MS } from '../packages/renderer/src/agent/claudeControl';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi';
import { presetProfile } from '@ac/shared';
import { FakeHost } from './_harness/agentFake';
import { TabRelay } from '../packages/renderer/src/agent/relayTab';
import { parsePairingCommand } from '../packages/renderer/src/agent/claudePairing';
import { formatStatus } from '../tools/ac-agent/tools';

function setup() {
  let t = 1_000_000;
  const said: string[] = [];
  const did: string[] = [];
  const control = new ClaudeControl({ stopMoving: () => did.push('stop'), pauseRoutine: () => did.push('pause-routine'), say: (s) => said.push(s) }, () => t);
  const sent: Array<{ id: number; ok: boolean; result?: unknown; error?: string }> = [];
  const surface = { observe: () => 'seen', walkTo: () => 'walking', routineStart: () => 'started', routineStop: () => 'stopped', status: () => ({ control: 'x' }), say: (t: string) => `sent: ${t}` };
  const relay = new TabRelay((text) => sent.push(JSON.parse(text).agentResult), () => surface, control, () => t);
  relay.on = true;
  let id = 0;
  const call = async (method: string, args: unknown[] = [], app = 'Claude') => { await relay.handle({ id: ++id, method, args, deadlineMs: 5000, app }); return sent[sent.length - 1]; };
  return { control, said, did, call, advance: (ms: number) => { t += ms; } };
}

/** The real RoutineEngine behind ClaudeControl's hooks, as main.ts wires them, on one fake clock. */
function withRoutine() {
  let t = 1_000_000;
  const said: string[] = [];
  const timers: Array<{ at: number; fn: () => void }> = [];
  const api = new AgentApi(new FakeHost() as never);
  const control = new ClaudeControl({
    stopMoving: () => { api.stopMoving('player'); }, pauseRoutine: () => { api.routine.pause('takeover'); },
    resumeRoutine: () => api.routine.resumeTakeover(), say: (s) => said.push(s), stillActing: () => api.routine.status().running,
  }, () => t, (fn, ms) => timers.push({ at: t + ms, fn }));
  control.gate('routineStart', [], 'Claude');
  api.routine.start({ ...presetProfile('melee-hunt'), name: 'Hunt' });
  const advance = (ms: number): void => {
    const end = t + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      if (!timers.length || timers[0].at > end) break;
      const next = timers.shift()!; t = next.at; next.fn();
    }
    t = end;
  };
  return { control, api, said, advance, paused: () => api.routine.status().paused };
}

describe('a routine paused by a takeover carries on as the player was told (BUG.takeover-routine-stays-paused)', () => {
  it('after 60 s with no player input, counted from the last one, and only then', () => {
    const { control, said, advance, paused } = withRoutine();
    control.playerInput();
    expect(paused()).toBe(true);
    advance(40_000);
    control.playerInput();
    advance(PLAYER_IDLE_RESUME_MS - 1);
    expect(paused()).toBe(true);
    advance(1);
    expect(paused()).toBe(false);
    expect(control.control).toBe('ai');
    expect(said.at(-1)).toBe("Claude's routine carries on.");
    // It can be taken over again.
    control.playerInput();
    expect(paused()).toBe(true);
    advance(PLAYER_IDLE_RESUME_MS);
    expect(paused()).toBe(false);
  });

  it('/automation resume carries it on at once; /automation pause holds it however long', () => {
    const { control, advance, paused } = withRoutine();
    control.playerInput();
    expect(control.resume()).toBe('Claude can play again; its routine carries on.');
    expect(paused()).toBe(false);
    advance(1000);
    control.playerInput();
    control.pause();
    advance(10 * PLAYER_IDLE_RESUME_MS);
    expect(paused()).toBe(true);
    control.resume();
    expect(paused()).toBe(false);
  });

  it('never one paused by hand since, stopped, or already paused before the takeover', () => {
    const a = withRoutine();
    a.control.playerInput();
    a.api.routine.resume();
    a.api.routine.pause();
    a.advance(2 * PLAYER_IDLE_RESUME_MS);
    expect(a.paused()).toBe(true);
    const b = withRoutine();
    b.control.playerInput();
    b.api.routine.stop('stopped', 'player');
    b.advance(2 * PLAYER_IDLE_RESUME_MS);
    expect(b.api.routine.status().running).toBe(false);
    const c = withRoutine();
    c.api.routine.pause();
    c.control.playerInput();
    c.advance(2 * PLAYER_IDLE_RESUME_MS);
    expect(c.paused()).toBe(true);
  });
});

describe('the player and Claude', () => {
  it('Claude acts; the player acts too: Claude stops, its routine pauses, acting is refused, reading still answers', async () => {
    const { control, said, did, call, advance } = setup();
    expect(await call('routineStart')).toMatchObject({ ok: true, result: 'started' });
    expect(said).toEqual(['Claude is playing this character. Act yourself to take over; /automation pause stops it.']);
    expect(await call('walkTo')).toMatchObject({ ok: true });
    advance(2000);
    control.playerInput();
    expect(control.control).toBe('player');
    expect(did).toEqual(['stop', 'pause-routine']);
    expect(said[1]).toMatch(/^You took control; Claude stopped\. It carries on after you've been idle 60 s, or type \/automation resume\.$/);
    advance(10_000);
    expect(await call('walkTo')).toMatchObject({ ok: false, error: /the player has taken control \(10 s ago\); wait until they have been idle 60 s/ });
    expect(await call('observe')).toMatchObject({ ok: true, result: 'seen' });
    // The player keeps acting: the clock restarts; then idle for 60 s and Claude may act again.
    control.playerInput();
    advance(PLAYER_IDLE_RESUME_MS - 1);
    expect((await call('walkTo')).ok).toBe(false);
    advance(1);
    expect((await call('walkTo')).ok).toBe(true);
    expect(control.control).toBe('ai');
    expect(said).toHaveLength(2); // one announcement, one take-over line
  });

  it('a walk Claude started that outlives its last call still yields to the player (BUG.recall-not-cancelled-by-moving sweep)', () => {
    // The real AgentApi task flag and RoutineEngine status stand behind stillActing in main.ts.
    let t = 1_000_000;
    let walking = false;
    let routineRunning = false;
    const did: string[] = [];
    const control = new ClaudeControl({
      stopMoving: () => { did.push('stop'); walking = false; },
      pauseRoutine: () => did.push('pause-routine'),
      say: () => {},
      stillActing: (claudeRoutine) => walking || (claudeRoutine && routineRunning),
    }, () => t);
    expect(control.gate('walkTo')).toBeNull();
    walking = true;
    t += CLAUDE_ACTIVE_MS + 5000; // the walk keeps holding W long after the call
    control.playerInput();
    expect(control.control).toBe('player');
    expect(did).toEqual(['stop']);
    // Idle Claude with nothing in flight: the player's keys are just play.
    control.resume();
    t += CLAUDE_ACTIVE_MS + 1;
    control.playerInput();
    expect(control.control).toBe('ai');
    // A routine Claude started still runs: the player's key takes over and pauses it.
    expect(control.gate('routineStart')).toBeNull();
    routineRunning = true;
    t += CLAUDE_ACTIVE_MS + 1;
    control.playerInput();
    expect(control.control).toBe('player');
    expect(did).toEqual(['stop', 'stop', 'pause-routine']);
  });

  it('player input while Claude is idle (or never acted) changes nothing; a routine the player started is never paused', async () => {
    const { control, did, call, advance } = setup();
    control.playerInput();
    expect(control.control).toBe('ai');
    await call('walkTo');
    advance(CLAUDE_ACTIVE_MS + 1);
    control.playerInput();
    expect(control.control).toBe('ai');
    advance(1000);
    await call('walkTo');
    control.playerInput();
    expect(control.control).toBe('player');
    expect(did).toEqual(['stop']);
  });

  it('the lines name the app that is calling; another app is announced afresh', async () => {
    const { control, said, call } = setup();
    expect(control.summary(null)).toBe('Your AI has control');
    await call('walkTo', [], 'ChatGPT');
    await call('walkTo', [], 'ChatGPT');
    await call('walkTo', [], 'Codex');
    expect(said).toEqual(['ChatGPT is playing this character. Act yourself to take over; /automation pause stops it.', 'Codex is playing this character. Act yourself to take over; /automation pause stops it.']);
    control.playerInput();
    expect(said[2]).toMatch(/^You took control; Codex stopped/);
  });

  it('the player\'s own switches are not the AI\'s to type, nor the plugin command that gives without asking', async () => {
    const { call } = setup();
    for (const t of ['/automation ai ask off', '@Automation resume', ' /automation pair ABC-234', '/automation claude off', '/automation unpair']) expect(await call('say', [t]), t).toMatchObject({ ok: false, error: /the player's own/ });
    for (const t of ['/ub give 5 Pyreal to Bob', '/ub givepr .* to Bob', '/ub ig loot to Bob']) expect(await call('say', [t]), t).toMatchObject({ ok: false, error: /use ac_give/ });
    for (const t of ['/ub give stop', 'hello', '/tell Bob, /automation pause works', '/ub autovendor']) expect((await call('say', [t])).ok, t).toBe(true);
  });

  it('pause refuses everything but status until resume; resume hands back from either state', async () => {
    const { control, call } = setup();
    await call('observe');
    expect(control.pause()).toBe('Claude is paused: its calls are refused. /automation resume hands back.');
    expect(control.pause()).toMatch(/already paused/);
    expect(await call('observe')).toMatchObject({ ok: false, error: /paused by the player/ });
    expect(await call('status')).toMatchObject({ ok: true });
    expect(control.resume()).toBe('Claude can play again.');
    expect(control.resume()).toBe('Claude already has control.');
    expect((await call('walkTo')).ok).toBe(true);
    control.playerInput();
    expect(control.resume()).toBe('Claude can play again.');
    expect((await call('walkTo')).ok).toBe(true);
  });

  it('history keeps the last 100 calls (no arguments) and the summary says who has control', async () => {
    const { control, call, advance } = setup();
    for (let i = 0; i < 105; i++) await call('observe');
    expect(control.history).toHaveLength(100);
    expect(control.history[99]).toMatchObject({ method: 'observe', ok: true });
    advance(12_000);
    expect(control.summary('farm drudges')).toBe('Claude has control · last call observe 12 s ago · goal: farm drudges');
    expect(control.recent(2)).toHaveLength(2);
    expect(control.recent(1)[0]).toMatch(/^\d\d:\d\d:\d\d observe ok \d+ ms$/);
    control.pause();
    expect(control.summary(null)).toMatch(/^paused · last call/);
  });

  it('the commands and ac_status\'s control lines', () => {
    expect(parsePairingCommand('/automation pause')).toEqual({ kind: 'pause' });
    expect(parsePairingCommand('/Automation RESUME')).toEqual({ kind: 'resume' });
    expect(parsePairingCommand('/automation pause now')).toBeNull();
    expect(formatStatus(null, { screen: 'world', character: 'Jake', characters: [], goal: null, control: 'player' }, null)).toMatch(/control: the player took over/);
    expect(formatStatus(null, { screen: 'world', character: 'Jake', characters: [], goal: null, control: 'paused' }, null)).toMatch(/control: paused by the player/);
    expect(formatStatus(null, { screen: 'world', character: 'Jake', characters: [], goal: null, control: 'claude' }, null)).toBe('screen: world; in the world: Jake');
  });
});
