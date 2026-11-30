#!/usr/bin/env node
// CI report for the sharded test run (.github/workflows/ci.yml, job "report").
//
// Reads the per-shard vitest JSON reports (shard-<i>.json), asks the Actions API for the
// job and step timings of this run, then writes a job summary with:
//   - per-shard test-step and job times, and the type-check time (every run, so creep shows
//     long before the budget is hit);
//   - the critical path (first test/type-check job start to last test/type-check job end)
//     against the budget, with a ::warning:: annotation when it is exceeded. Never fails the
//     run on time;
//   - the slowest test files (default 25), each with its shard, to guide splitting/rebalancing;
//   - the vitest skip counts (DAT-gated suites skip on CI; this keeps that visible).
// It exits 1 only when the shard set is wrong (a shard index missing or extra), because then
// part of the suite did not run.
//
//   node tools/ci-report.mjs --reports <dir> --shards <N> --budget <seconds>
//        [--jobs-file <jobs.json>] [--summary <file>] [--top 25] [--profile-out <file>]
// Without --jobs-file it reads GITHUB_REPOSITORY / GITHUB_RUN_ID / GITHUB_TOKEN.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const fmt = (s) => (s == null || !Number.isFinite(s) ? 'n/a' : s >= 60 ? `${Math.floor(s / 60)}m ${String(Math.round(s % 60)).padStart(2, '0')}s` : `${s.toFixed(1)}s`);
const secs = (a, b) => (a && b ? (Date.parse(b) - Date.parse(a)) / 1000 : null);

/** Shard index parsed from "test (3)" style job names. */
const shardOfJob = (name) => /^test \((\d+)\)$/.exec(name)?.[1];

/** vitest's JSON reporter marks a file `passed` even when every assertion in it was skipped; call that file skipped. */
export function fileStatus(t) {
  const a = t.assertionResults ?? [];
  return a.length > 0 && a.every((x) => x.status === 'pending' || x.status === 'skipped') ? 'skipped' : t.status;
}

export function fileRows(report, shard, root) {
  const norm = (p) => p.replace(/\\/g, '/');
  const base = root ? norm(root).replace(/\/?$/, '/') : '';
  return report.testResults.map((t) => {
    const name = norm(t.name);
    return { file: base && name.startsWith(base) ? name.slice(base.length) : name, shard, seconds: (t.endTime - t.startTime) / 1000, status: fileStatus(t) };
  });
}

export function analyse({ reports, jobs, shards, budget, top = 25, root }) {
  const present = Object.keys(reports).map(Number).sort((a, b) => a - b);
  const expected = Array.from({ length: shards }, (_, i) => i + 1);
  const missing = expected.filter((i) => !present.includes(i));
  const extra = present.filter((i) => i < 1 || i > shards);
  const jobShards = jobs.map((j) => Number(shardOfJob(j.name))).filter(Boolean);
  const jobMissing = expected.filter((i) => !jobShards.includes(i));
  const jobExtra = jobShards.filter((i) => i < 1 || i > shards);

  const stepSecs = (job, step) => {
    const s = (job.steps ?? []).find((x) => x.name === step);
    return s ? secs(s.started_at, s.completed_at) : null;
  };
  const shardRows = expected.map((i) => {
    const job = jobs.find((j) => shardOfJob(j.name) === String(i));
    const rows = reports[i] ? fileRows(reports[i], i, root) : [];
    return {
      shard: i,
      testStep: job ? stepSecs(job, 'Run tests') : null,
      job: job ? secs(job.started_at, job.completed_at) : null,
      conclusion: job?.conclusion ?? 'unknown',
      files: rows.length,
    };
  });
  const tc = jobs.find((j) => j.name === 'typecheck');
  const typecheck = { step: tc ? stepSecs(tc, 'Type check') : null, job: tc ? secs(tc.started_at, tc.completed_at) : null, conclusion: tc?.conclusion ?? 'unknown' };

  const gated = jobs.filter((j) => shardOfJob(j.name) || j.name === 'typecheck');
  const starts = gated.map((j) => Date.parse(j.started_at)).filter(Number.isFinite);
  const ends = gated.map((j) => Date.parse(j.completed_at)).filter(Number.isFinite);
  const critical = starts.length && ends.length ? (Math.max(...ends) - Math.min(...starts)) / 1000 : null;

  const all = expected.flatMap((i) => (reports[i] ? fileRows(reports[i], i, root) : []));
  all.sort((a, b) => b.seconds - a.seconds);
  const skippedFiles = all.filter((r) => r.status === 'skipped').length;
  const skippedTests = Object.values(reports).reduce((n, r) => n + (r.numPendingTests ?? 0) + (r.numTodoTests ?? 0), 0);
  const totalTests = Object.values(reports).reduce((n, r) => n + (r.numTotalTests ?? 0), 0);

  const slowest = shardRows.filter((r) => r.testStep != null).sort((a, b) => b.testStep - a.testStep)[0];
  return { shardRows, typecheck, critical, over: critical != null && critical > budget, slowest, topFiles: all.slice(0, top), fileCount: all.length, skippedFiles, skippedTests, totalTests, missing, extra, jobMissing, jobExtra, budget };
}

export function render(a) {
  const L = [];
  L.push('### CI critical path');
  L.push('');
  L.push(`**${fmt(a.critical)}** from the first test/type-check job starting to the last one finishing (budget ${fmt(a.budget)}${a.over ? ', **EXCEEDED**' : ', ok'}).`);
  L.push('');
  L.push('| Job | Work step | Whole job | Result |');
  L.push('| --- | --- | --- | --- |');
  for (const r of a.shardRows) L.push(`| test shard ${r.shard} (${r.files} files) | ${fmt(r.testStep)} | ${fmt(r.job)} | ${r.conclusion} |`);
  L.push(`| typecheck | ${fmt(a.typecheck.step)} | ${fmt(a.typecheck.job)} | ${a.typecheck.conclusion} |`);
  L.push('');
  L.push(`Slowest shard: ${a.slowest ? `shard ${a.slowest.shard} (${fmt(a.slowest.testStep)} in the test step)` : 'n/a'}. When the critical path nears the budget, raise SHARD_TOTAL and the matrix list in ci.yml together.`);
  L.push('');
  L.push(`### ${a.topFiles.length} slowest test files`);
  L.push('');
  L.push('Per-file time is the vitest JSON reporter\'s endTime - startTime for the file (run time, as that reporter measures it). Files are split across shards by vitest, not by duration.');
  L.push('');
  L.push('| # | File | Shard | Seconds |');
  L.push('| --- | --- | --- | --- |');
  a.topFiles.forEach((r, i) => L.push(`| ${i + 1} | ${r.file} | ${r.shard} | ${r.seconds.toFixed(1)} |`));
  L.push('');
  L.push('### Vitest skip visibility');
  L.push('');
  L.push('CI runners have no DAT files or world DB; DAT-gated suites skip silently via `describe.skipIf`. Green CI does **not** imply full coverage - the skipped portion below only runs locally.');
  L.push('');
  L.push(`**${a.skippedFiles} of ${a.fileCount} test files / ${a.skippedTests} of ${a.totalTests} tests skipped or todo** (missing DAT files and other skipIf conditions), summed over all shards.`);
  return L.join('\n') + '\n';
}

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
}

async function loadJobs() {
  const file = arg('jobs-file');
  if (file) return JSON.parse(readFileSync(file, 'utf8')).jobs;
  const { GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: run, GITHUB_TOKEN: token } = process.env;
  const jobs = [];
  for (let page = 1; ; page++) {
    const res = await fetch(`https://api.github.com/repos/${repo}/actions/runs/${run}/jobs?per_page=100&page=${page}`, { headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' } });
    if (!res.ok) throw new Error(`jobs API ${res.status}`);
    const body = await res.json();
    jobs.push(...body.jobs);
    if (jobs.length >= body.total_count) return jobs;
  }
}

async function main() {
  const dir = arg('reports', 'reports');
  const shards = Number(arg('shards'));
  const budget = Number(arg('budget', 300));
  if (!shards) throw new Error('--shards <N> is required');
  const reports = {};
  for (let i = 1; i <= shards; i++) {
    const f = join(dir, `shard-${i}.json`);
    if (existsSync(f)) reports[i] = JSON.parse(readFileSync(f, 'utf8'));
  }
  let jobs = [];
  try { jobs = await loadJobs(); } catch (e) { console.log(`::warning::could not read job timings: ${e.message}`); }
  const a = analyse({ reports, jobs, shards, budget, top: Number(arg('top', 25)), root: process.env.GITHUB_WORKSPACE });
  const md = render(a);
  console.log(md);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
  const out = arg('profile-out');
  if (out) writeFileSync(out, JSON.stringify(a, null, 2));

  for (const r of a.shardRows) console.log(`shard ${r.shard}: test step ${fmt(r.testStep)}, job ${fmt(r.job)}`);
  console.log(`typecheck: ${fmt(a.typecheck.step)}, job ${fmt(a.typecheck.job)}`);
  console.log(`critical path: ${fmt(a.critical)} (budget ${fmt(budget)})`);
  if (a.over) {
    const files = a.topFiles.slice(0, 3).map((r) => `${r.file} ${r.seconds.toFixed(0)}s`).join(', ');
    const msg = `CI critical path ${fmt(a.critical)} exceeds the ${fmt(budget)} budget. Slowest shard: ${a.slowest ? `${a.slowest.shard} (${fmt(a.slowest.testStep)})` : 'n/a'}. Slowest files: ${files}.`;
    console.log(`::warning title=CI time budget exceeded::${msg}`);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n> **WARNING: ${msg}**\n`);
  }
  const bad = [];
  if (a.missing.length) bad.push(`no report for shard(s) ${a.missing.join(',')}`);
  if (a.extra.length) bad.push(`unexpected report shard(s) ${a.extra.join(',')}`);
  if (jobs.length && a.jobMissing.length) bad.push(`matrix has no job for shard(s) ${a.jobMissing.join(',')} (SHARD_TOTAL and the matrix list disagree)`);
  if (jobs.length && a.jobExtra.length) bad.push(`matrix has job(s) for shard(s) ${a.jobExtra.join(',')} beyond SHARD_TOTAL`);
  if (bad.length) {
    console.log(`::error title=CI shard set is wrong::${bad.join('; ')}. Part of the suite may not have run.`);
    process.exitCode = 1;
  }
}

if (/ci-report\.mjs$/.test(process.argv[1] ?? '')) await main();
