/**
 * TELEMETRY.error-message-tail — prod 2026-12-08, Firefox Nightly 161 on Linux:
 * a TypeError arrived as `TypeError: ({0:3.36, 1:0.5, 2:3.98, ...` and stopped.
 * Firefox starts the message with the uneval'd value ("({…}).getFrame is not a
 * function"), so the 500-char head clip lost what failed. Every clip of an
 * error message on its way to telemetry now keeps head and tail (clipMiddle):
 * ErrorReporter (client_error), WebReport (the page-origin report), the bridge's
 * sanitizeClientError and the report Worker's validateReport. Shared by every
 * era (end of retail, Dark Majesty, AC1999).
 */
import { describe, it, expect } from 'vitest';
import { ErrorReporter, clipMiddle, ERROR_MESSAGE_MAX } from '../packages/renderer/src/telemetry/ErrorReporter';
import { buildWebReport } from '../packages/renderer/src/telemetry/WebReport';
import { sanitizeClientError } from '../services/ws-tcp-bridge/src/clientErrors';
import { validateReport } from '../deploy/web/cloudflare/report-worker.mjs';

/** A Firefox-shaped TypeError message: a long uneval'd object, then what failed. */
function firefoxMessage(n = 400): string {
  const props = Array.from({ length: n }, (_, i) => `${i}:${(i * 0.37).toFixed(2)}`).join(', ');
  return `TypeError: ({${props}}).getFrame is not a function`;
}

function reporter() {
  const sent: Array<{ message: string }> = [];
  const r = new ErrorReporter({
    endpoint: 'https://bridge.example/client-errors', build: 'test', screen: () => 'world',
    userAgent: 'Firefox/161', send: (_u, body) => { sent.push(JSON.parse(body)); },
  });
  return { r, sent };
}

describe('clipMiddle', () => {
  it('returns text within the cap unchanged', () => {
    expect(clipMiddle('x is not a function', 500)).toBe('x is not a function');
    expect(clipMiddle('a'.repeat(500), 500)).toBe('a'.repeat(500));
  });

  it('keeps head and tail, never longer than the cap', () => {
    const m = firefoxMessage();
    for (const max of [5, 50, 120, 121, 500]) {
      const c = clipMiddle(m, max);
      expect(c.length).toBe(max);
      expect(c.startsWith(m.slice(0, Math.floor((max - 3) / 2)))).toBe(true);
      expect(c.endsWith(m.slice(m.length - Math.floor((max - 3) / 2)))).toBe(true);
    }
    expect(clipMiddle(m, 500)).toContain(' … ');
  });
});

describe('ErrorReporter message clip', () => {
  it('a long Firefox TypeError keeps "is not a function" and the start of the value', () => {
    const { r, sent } = reporter();
    const m = firefoxMessage();
    expect(m.length).toBeGreaterThan(ERROR_MESSAGE_MAX);
    r.report('error', m);
    expect(sent).toHaveLength(1);
    expect(sent[0].message.length).toBeLessThanOrEqual(ERROR_MESSAGE_MAX);
    expect(sent[0].message.startsWith('TypeError: ({0:0.00, 1:0.37')).toBe(true);
    expect(sent[0].message.endsWith('}).getFrame is not a function')).toBe(true);
  });

  it('a short message is sent unchanged', () => {
    const { r, sent } = reporter();
    r.report('error', 'TypeError: a.getFrame is not a function');
    expect(sent[0].message).toBe('TypeError: a.getFrame is not a function');
  });

  it('strips URL queries before clipping, so the kept tail carries none', () => {
    const { r, sent } = reporter();
    r.report('error', `${firefoxMessage()} at https://playwebac.com/?account=bob&password=hunter2`);
    expect(sent[0].message.endsWith('at https://playwebac.com/')).toBe(true);
    expect(sent[0].message).not.toContain('hunter2');
    expect(sent[0].message).not.toContain('account=');
  });
});

describe('the other clips of an error message', () => {
  it('WebReport keeps the tail within its 120 chars and strips queries', () => {
    const msg = `${firefoxMessage()} wss://bridge.playwebac.com/?password=hunter2`;
    const r = buildWebReport({
      kind: 'world_list_failed', build: 'b', attempts: 1, elapsedMs: 5, failedStep: 'servers',
      error: new TypeError(msg), bridgeUrl: 'wss://bridge.playwebac.com',
    }, {});
    expect(r.errorMessage!.length).toBe(120);
    expect(r.errorMessage!.endsWith('wss://bridge.playwebac.com/')).toBe(true);
    expect(r.errorMessage).not.toContain('hunter2');
    expect(buildWebReport({
      kind: 'world_list_failed', build: 'b', attempts: 1, elapsedMs: 5, failedStep: 'servers',
      error: new TypeError('Failed to fetch'), bridgeUrl: 'wss://bridge.playwebac.com',
    }, {}).errorMessage).toBe('Failed to fetch');
  });

  it('the bridge keeps an over-long message\'s tail within 500, a client-clipped one unchanged', () => {
    const long = sanitizeClientError({ kind: 'error', message: firefoxMessage() })!;
    expect(long.message.length).toBe(500);
    expect(long.message.endsWith('is not a function')).toBe(true);
    const clipped = clipMiddle(firefoxMessage(), ERROR_MESSAGE_MAX);
    expect(sanitizeClientError({ kind: 'error', message: clipped })!.message).toBe(clipped);
    expect(sanitizeClientError({ kind: 'error', message: 'short' })!.message).toBe('short');
  });

  it('the report Worker keeps the tail within 120', () => {
    const v = validateReport({ kind: 'world_list_failed', errorMessage: firefoxMessage(100) }) as { errorMessage: string };
    expect(v.errorMessage.length).toBe(120);
    expect(v.errorMessage.endsWith('is not a function')).toBe(true);
    expect((validateReport({ kind: 'world_list_failed', errorMessage: 'Failed to fetch' }) as { errorMessage: string }).errorMessage).toBe('Failed to fetch');
  });
});
