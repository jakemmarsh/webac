/**
 * OBS.server-boot-source — prod 2026-12-08 02:54:21Z (end of retail, an ACE world, trace
 * da72fb35479a0e37): 30 s after a bridge handover moved the session, the player logged out and the
 * session ended `world_left` endCause `server_boot`, `loggingOut: true`. `server_boot` lumps
 * AccountBoot, AccountBanned and every account-level CharacterError but Logon, and the event said
 * nothing about which. The account-level ends now carry their source: `bootKind`
 * (boot / banned / character_error / other_tab), `bootCode` (the CharacterError code) and, for an
 * AccountBoot, `bootReason`: PreworldReporter.bootReasonToken's closed code, never the reason's
 * text (ACE's @boot sends " - <admin's free text>", SentinelCommands.cs:333).
 *
 * Drives the real modules main.ts composes (raiseAccountRefusal → accountEnd → raiseServerDied →
 * WorldReporter.left), the real ServerMessageHandler for the boot's reason (end of retail and the
 * AC1999 adapter's pass-through 0xF7DC {u32 0}), and the bridge's real sanitiser. Dark Majesty
 * (ClassicACE / GDLE) reaches the same handlers through ClientConnection as end of retail does.
 */
import { describe, it, expect } from 'vitest';
import { CharacterError } from '@ac/shared';
import { accountEnd, type AccountEndSource } from '../packages/renderer/src/session/RefusalRoute.js';
import { PASSWORD_MISMATCH_BOOT_REASON } from '../packages/renderer/src/session/AccountBoot.js';
import {
  WorldReporter, WORLD_BOOT_KINDS, BOOT_CODE_MAX, type WorldEvent, type FirstMinuteEvent, type WorldLeftEvent,
} from '../packages/renderer/src/telemetry/WorldReporter.js';
import { BOOT_REASON_TOKENS, bootReasonToken } from '../packages/renderer/src/telemetry/PreworldReporter.js';
import { ServerMessageHandler } from '../packages/renderer/src/network/ServerMessageHandler.js';
import { BinaryWriter, deserializeMessage } from '../packages/network/src/MessageSerializer.js';
import { Adapter1999 } from '../packages/network/src/era1999/Adapter1999.js';
import { codecs1999 } from '../packages/network/src/era1999/codecs/index.js';
import { Writer1999 } from '../packages/network/src/era1999/Wire1999.js';
import {
  sanitizeClientWorld, WORLD_BOOT_KINDS as BRIDGE_BOOT_KINDS, BOOT_CODE_MAX as BRIDGE_BOOT_CODE_MAX,
  BOOT_REASON_TOKENS as BRIDGE_BOOT_REASON_TOKENS,
} from '../services/ws-tcp-bridge/src/clientWorld.js';
import { CLIENT_PREWORLD_MAX_BODY } from '../services/ws-tcp-bridge/src/clientPreworld.js';

function rig(era = 'eor') {
  const clock = { t: 1000 };
  const events: WorldEvent[] = [];
  const raw: string[] = [];
  const r = new WorldReporter({
    endpoint: 'http://x/client-preworld', build: 'abc1234', trace: 'da72fb35479a0e37', era: () => era, server: () => 'coldeve',
    now: () => clock.t, send: (_u, b) => { const e = JSON.parse(b) as WorldEvent; if (e.outcome !== 'resource_beat') { raw.push(b); events.push(e); } }, // resource beats (a loss sends one) are tests/verify-resource-beat.ts's
  });
  return { r, clock, events, raw };
}

/** What main.ts's raiseAccountRefusal → raiseServerDied hands WorldReporter.left for an account-level end in the world. */
function endInWorld(source: AccountEndSource, opts: { afterMinute: boolean; loggingOut: boolean; era?: string }) {
  const g = rig(opts.era);
  g.r.enteredWorld();
  if (opts.afterMinute) { g.clock.t += 61_000; g.r.tick(); }
  g.clock.t += 30_000;
  const { endCause, ...boot } = accountEnd(source);
  g.r.left('disconnected', { endCause, ...boot, loggingOut: opts.loggingOut });
  const ev = g.events[g.events.length - 1];
  return { ev, raw: g.raw[g.raw.length - 1] };
}

/** The boot reason as main.ts's onAccountBoot reads it: the real handler on an AccountBoot message's bytes. */
function bootReasonFromWire(bytes: Uint8Array): string {
  const h = new ServerMessageHandler();
  let reason: string | null = null;
  h.setHandlers({ onAccountBoot: (d) => { reason = d.reason; } });
  h.handleMessage(deserializeMessage(bytes));
  expect(reason).not.toBeNull();
  return reason!;
}
function aceBoot(reason?: string): Uint8Array {
  const w = new BinaryWriter(256);
  w.writeUInt32(0xf7dc);
  if (reason !== undefined) w.writeString16(reason);
  return w.toBuffer();
}

describe('accountEnd — the cause and its source', () => {
  it('names the kind, the CharacterError code and the boot reason token', () => {
    expect(accountEnd({ kind: 'character_error', code: CharacterError.ServerCrash1 }))
      .toEqual({ endCause: 'server_boot', bootKind: 'character_error', bootCode: 4 });
    expect(accountEnd({ kind: 'character_error', code: CharacterError.Logon }))
      .toEqual({ endCause: 'account_taken', bootKind: 'character_error', bootCode: 1 });
    expect(accountEnd({ kind: 'boot', reasonToken: 'boot_admin' })).toEqual({ endCause: 'server_boot', bootKind: 'boot', bootReason: 'boot_admin' });
    expect(accountEnd({ kind: 'banned' })).toEqual({ endCause: 'server_boot', bootKind: 'banned' });
    expect(accountEnd({ kind: 'other_tab' })).toEqual({ endCause: 'other_tab', bootKind: 'other_tab' });
  });
});

describe('world telemetry: which message ended the session', () => {
  it('a CharacterError AccountLogin during a logout (the prod shape): world_left says character_error, code 3, loggingOut', () => {
    const { ev } = endInWorld({ kind: 'character_error', code: CharacterError.AccountLogin }, { afterMinute: true, loggingOut: true });
    expect(ev).toMatchObject({
      outcome: 'world_left', exit: 'disconnected', endCause: 'server_boot', loggingOut: true, bootKind: 'character_error', bootCode: 3,
    });
    expect('bootReason' in ev).toBe(false);
    // The bridge keeps all of it.
    expect(sanitizeClientWorld(ev)).toMatchObject({ endCause: 'server_boot', loggingOut: true, bootKind: 'character_error', bootCode: 3 });
  });

  it('a CharacterError ServerCrash inside the first minute rides first_minute', () => {
    const { ev } = endInWorld({ kind: 'character_error', code: CharacterError.ServerCrash1 }, { afterMinute: false, loggingOut: true });
    expect(ev).toMatchObject({ outcome: 'first_minute', endCause: 'server_boot', loggingOut: true, bootKind: 'character_error', bootCode: 4 });
    expect(sanitizeClientWorld(ev)).toMatchObject({ bootKind: 'character_error', bootCode: 4 });
  });

  it('an ACE AccountBoot reports boot with the reason\'s closed code, never an admin\'s text', () => {
    const reason = bootReasonFromWire(aceBoot(' - griefing Bob near the Holtburg lifestone'));
    const { ev, raw } = endInWorld({ kind: 'boot', reasonToken: bootReasonToken(reason) }, { afterMinute: true, loggingOut: false });
    expect(ev).toMatchObject({ endCause: 'server_boot', bootKind: 'boot', bootReason: 'boot_admin' });
    expect('bootCode' in ev).toBe(false);
    expect('loggingOut' in ev).toBe(false);
    expect(raw).not.toMatch(/griefing|Bob|Holtburg/);
    expect(sanitizeClientWorld(ev)).toMatchObject({ bootKind: 'boot', bootReason: 'boot_admin' });

    const forced = bootReasonFromWire(aceBoot(' because the character was forced to log off by system'));
    expect(endInWorld({ kind: 'boot', reasonToken: bootReasonToken(forced) }, { afterMinute: true, loggingOut: true }).ev)
      .toMatchObject({ bootKind: 'boot', bootReason: 'boot_forced_logoff_system', loggingOut: true });
    // ACE's GameMessageBootAccount(null) writes no reason at all.
    expect(bootReasonToken(bootReasonFromWire(aceBoot()))).toBe('boot_no_reason');
  });

  it('AC1999: the server\'s 0xF7DC {u32 0} passes through the adapter and reports boot / boot_no_reason', () => {
    const a = new Adapter1999(codecs1999(), { account: 'acjs', log: () => {} });
    const msgs = a.inbound(new Writer1999().u32(0xf7dc).u32(0).toBytes(), 4);
    expect(msgs).toHaveLength(1);
    const reason = bootReasonFromWire(msgs![0]);
    const { ev } = endInWorld({ kind: 'boot', reasonToken: bootReasonToken(reason) }, { afterMinute: true, loggingOut: false, era: 'ac1999' });
    expect(ev).toMatchObject({ era: 'ac1999', endCause: 'server_boot', bootKind: 'boot', bootReason: 'boot_no_reason' });
    expect(sanitizeClientWorld(ev)).toMatchObject({ bootKind: 'boot', bootReason: 'boot_no_reason' });
  });

  it('a ban reports banned; another tab reports other_tab; Logon reports account_taken with its code', () => {
    expect(endInWorld({ kind: 'banned' }, { afterMinute: true, loggingOut: false }).ev).toMatchObject({ endCause: 'server_boot', bootKind: 'banned' });
    expect(endInWorld({ kind: 'other_tab' }, { afterMinute: true, loggingOut: false }).ev).toMatchObject({ endCause: 'other_tab', bootKind: 'other_tab' });
    expect(endInWorld({ kind: 'character_error', code: CharacterError.Logon }, { afterMinute: true, loggingOut: false }).ev)
      .toMatchObject({ endCause: 'account_taken', bootKind: 'character_error', bootCode: 1 });
  });

  it('the page drops out-of-set values, and boot fields on a drop that is not account-level', () => {
    const g = rig();
    g.r.enteredWorld();
    g.clock.t += 5_000;
    g.r.left('disconnected', { endCause: 'server_boot', bootKind: 'kicked', bootCode: 3 });
    expect(Object.keys(g.events[0]).filter(k => k.startsWith('boot'))).toEqual([]);

    const h = rig();
    h.r.enteredWorld();
    h.clock.t += 5_000;
    h.r.left('disconnected', { endCause: 'server_boot', bootKind: 'character_error', bootCode: 70_000, bootReason: 'boot_admin' });
    expect(h.events[0]).toMatchObject({ bootKind: 'character_error' });
    expect('bootCode' in h.events[0]).toBe(false);
    expect('bootReason' in h.events[0]).toBe(false); // a reason only rides a boot

    const k = rig();
    k.r.enteredWorld();
    k.clock.t += 5_000;
    k.r.left('disconnected', { endCause: 'boot', bootKind: 'boot', bootReason: ' - free text' });
    expect(k.events[0]).toMatchObject({ endCause: null });
    expect(Object.keys(k.events[0]).filter(x => x.startsWith('boot'))).toEqual([]);

    const s = rig();
    s.r.enteredWorld();
    s.clock.t += 5_000;
    s.r.left('disconnected', { endCause: 'socket_closed', closeCode: 1006, bootKind: 'boot' });
    expect('bootKind' in s.events[0]).toBe(false);
  });
});

describe('the bridge', () => {
  it('shares the page\'s closed sets and bound', () => {
    expect([...BRIDGE_BOOT_KINDS]).toEqual([...WORLD_BOOT_KINDS]);
    expect([...BRIDGE_BOOT_REASON_TOKENS]).toEqual([...BOOT_REASON_TOKENS]);
    expect(BRIDGE_BOOT_CODE_MAX).toBe(BOOT_CODE_MAX);
    // Every code bootReasonToken can return is in the set.
    for (const reason of [
      undefined, '', PASSWORD_MISMATCH_BOOT_REASON, ' because your client is not the correct version', ' because the world is now closed',
      ' because the character was forced to log off by an admin', ' - x', 'anything else',
    ]) expect(BOOT_REASON_TOKENS).toContain(bootReasonToken(reason));
  });

  it('keeps valid boot fields, nulls out-of-range ones, and adds none an older page did not send', () => {
    const base = { outcome: 'world_left', exit: 'disconnected', sessionMs: 90_000, contextLost: false, errors: 0, endCause: 'server_boot' };
    expect(sanitizeClientWorld({ ...base, bootKind: 'character_error', bootCode: 255 })).toMatchObject({ bootKind: 'character_error', bootCode: 255 });
    expect(sanitizeClientWorld({ ...base, bootKind: 'boot', bootReason: 'boot_world_closed' })).toMatchObject({ bootKind: 'boot', bootReason: 'boot_world_closed' });
    for (const bad of [256, -1, 1.5, '3', 1e9]) {
      expect(sanitizeClientWorld({ ...base, bootKind: 'character_error', bootCode: bad })).toMatchObject({ bootCode: null });
    }
    expect(sanitizeClientWorld({ ...base, bootKind: 'kicked' })).toMatchObject({ bootKind: null });
    expect(sanitizeClientWorld({ ...base, bootKind: 'boot', bootReason: ' - griefing Bob' })).toMatchObject({ bootReason: null });
    expect(sanitizeClientWorld({ ...base, outcome: 'first_minute', bootKind: 'banned', bootCode: 999 })).toMatchObject({ bootKind: 'banned', bootCode: null });
    const old = sanitizeClientWorld(base)!;
    expect(Object.keys(old).filter(k => k.startsWith('boot'))).toEqual([]);
  });

  it('a first_minute at its largest with an account-level end still fits the route body limit', () => {
    const g = rig();
    g.r.setSources({ screen: () => 'world', canvas: () => ({ width: 16_000, height: 16_000 }), dpr: () => 8, hidden: () => false, glContexts: () => 64 });
    g.r.setGpu('integrated', 'x'.repeat(96));
    g.r.teleportEdge();
    g.r.enteredWorld();
    for (let i = 0; i < 8; i++) {
      g.clock.t += 7000;
      g.r.contextLostNow();
      g.clock.t += 999_999;
      g.r.contextRestoredNow();
    }
    const { endCause, ...boot } = accountEnd({ kind: 'boot', reasonToken: 'boot_dat_location_missing' });
    g.r.left('disconnected', { endCause, ...boot, bootCode: BOOT_CODE_MAX, loggingOut: true, closeCode: 4999 });
    const ev = g.events[0] as FirstMinuteEvent;
    expect(ev).toMatchObject({ bootKind: 'boot', bootReason: 'boot_dat_location_missing', loggingOut: true });
    const largest = {
      ...ev, bootKind: 'character_error', bootCode: BOOT_CODE_MAX, longestHandlerOp: 'x'.repeat(24),
      programsAfterCoverKinds: Array.from({ length: 12 }, () => `${'x'.repeat(48)}×9999999`),
      phaseMs: Object.fromEntries(['nav', 'tags', 'agent', 'routine', 'ub', 'mag', 'physics', 'sweep', 'anim', 'sync'].map((p) => [p, 4999.9])),
    };
    // The outbox adds eid / lateMs on a resend: leave room for both.
    expect(JSON.stringify(largest).length + 80).toBeLessThanOrEqual(CLIENT_PREWORLD_MAX_BODY);
    expect(sanitizeClientWorld(largest)).toMatchObject({ bootKind: 'character_error', bootCode: BOOT_CODE_MAX, bootReason: 'boot_dat_location_missing' });
  });

  it('a world_left with an account-level end is whole through the sanitiser', () => {
    const { ev } = endInWorld({ kind: 'character_error', code: CharacterError.AccountLogin }, { afterMinute: true, loggingOut: true });
    const left = ev as WorldLeftEvent;
    expect(sanitizeClientWorld(left)).toEqual(left);
  });
});
