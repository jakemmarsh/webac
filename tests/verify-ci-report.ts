import { describe, it, expect } from 'vitest';
import { fileRows, fileStatus } from '../tools/ci-report.mjs';

describe('ci-report file status', () => {
  it('calls a file skipped only when every assertion was skipped', () => {
    expect(fileStatus({ status: 'passed', assertionResults: [{ status: 'pending' }, { status: 'skipped' }] })).toBe('skipped');
    expect(fileStatus({ status: 'passed', assertionResults: [{ status: 'pending' }, { status: 'passed' }] })).toBe('passed');
    expect(fileStatus({ status: 'failed', assertionResults: [{ status: 'failed' }] })).toBe('failed');
    expect(fileStatus({ status: 'passed', assertionResults: [] })).toBe('passed');
  });
  it('carries the derived status into the rows', () => {
    const rows = fileRows({ testResults: [{ name: '/w/tests/a.ts', startTime: 0, endTime: 2000, status: 'passed', assertionResults: [{ status: 'pending' }] }] }, 1, '/w');
    expect(rows).toEqual([{ file: 'tests/a.ts', shard: 1, seconds: 2, status: 'skipped' }]);
  });
});
