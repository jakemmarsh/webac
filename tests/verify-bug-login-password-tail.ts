/**
 * BUG.login-password-tail: retail ends an auth type 2 LoginRequest at the
 * password's last character (NetAuthenticator::CGrowBuffer::StreamPack @
 * 0x00540780), and ACE's rewritten network code (draft PR 4620) ignores one
 * with anything after it. GDLE needs a zero there. An unknown server gets both.
 */
import { describe, it, expect } from 'vitest';
import { ClientConnection, type LoginProfile, type PasswordTail } from '@ac/network';
import { passwordTailFor } from '../packages/renderer/src/session/LoginCredentialCase';

const g = globalThis as { WebSocket?: unknown };
if (typeof g.WebSocket === 'undefined') g.WebSocket = class { static readonly OPEN = 1; };

function request(password: string, passwordTail: PasswordTail | undefined, resend = 0): Buffer {
  const profile: LoginProfile = { clientVersion: '1802', authStyle: 'account-password', passwordTail };
  const conn = new ClientConnection('ws://unit-test-not-connected', { loginProfile: profile });
  const sent: Uint8Array[] = [];
  const c = conn as unknown as { ws: unknown; sendLoginRequest(a: string, p: string, resend?: number): void };
  c.ws = { readyState: 1, send: (d: Uint8Array) => sent.push(new Uint8Array(d)) };
  c.sendLoginRequest('testaccount', password, resend);
  return Buffer.from(sent[0].subarray(20));
}

/** Bytes after the password, with both declared lengths checked against the payload. */
function tailOf(payload: Buffer, password: string): number {
  expect(payload.readUInt32LE(8)).toBe(payload.length - 12); // everything behind the length field
  const at = 12 + 12 + 16 + 4; // auth head, "testaccount" padded, nobody to log in as
  expect(payload.readUInt32LE(at)).toBe(password.length + 1);
  expect(payload[at + 4]).toBe(password.length);
  expect(payload.toString('latin1', at + 5, at + 5 + password.length)).toBe(password);
  return payload.length - (at + 5 + password.length);
}

const PASSWORDS = ['p', 'pw', 'pwd', 'pw12', 'betapw1', 'testpassword'];

describe('BUG.login-password-tail', () => {
  it('exact: nothing follows the password, whatever its length', () => {
    for (const p of PASSWORDS) expect(tailOf(request(p, 'exact'), p)).toBe(0);
  });

  it('exact is the request byte for byte', () => {
    expect(request('testpassword', 'exact').toString('hex')).toBe(
      '0400313830320000' + '31000000' + '020000000000000000000000' +
      '0b00746573746163636f756e74000000' + '00000000' + '0d0000000c7465737470617373776f7264');
  });

  it('zeroed: one to four zeros up to a dword, on every send (GDLE)', () => {
    for (const p of PASSWORDS) for (const resend of [0, 1, 2]) {
      const b = request(p, 'zeroed', resend);
      const n = tailOf(b, p);
      expect(n).toBeGreaterThanOrEqual(1);
      expect(n).toBeLessThanOrEqual(4);
      expect(b.length % 4).toBe(0);
      expect(b.subarray(b.length - n).every((x) => x === 0)).toBe(true);
    }
  });

  it('unknown server: zeroed first, exact on the first resend, then turn about', () => {
    const tails = [0, 1, 2, 3].map((n) => tailOf(request('betapw1', undefined, n), 'betapw1'));
    expect(tails.map((t) => t > 0)).toEqual([true, false, true, false]);
  });

  it("the world's emulator picks it", () => {
    expect(['GDL', 'GDLE', 'gdle'].map(passwordTailFor)).toEqual(['zeroed', 'zeroed', 'zeroed']);
    expect(['ACE', 'ace'].map(passwordTailFor)).toEqual(['exact', 'exact']);
    expect([null, undefined, ''].map(passwordTailFor)).toEqual([undefined, undefined, undefined]);
  });
});
