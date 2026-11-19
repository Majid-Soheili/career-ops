#!/usr/bin/env node

/**
 * jobs-screen.mjs — level 2 of the job funnel: Haiku reads each new posting.
 *
 * Fork-only (branch feature/linkedin-scan). For every job in data/jobs/jobs.db
 * at stage `new` with a JD: sends 5 postings per `claude -p --model haiku` call
 * (the user's own Claude login, no API key), and gets back facts only —
 * language, German required / a plus, agency, seniority, must-have skills,
 * with word-for-word quotes. Code checks every answer (ids, quotes found in
 * that posting), computes the 0–5 score from the facts and cv.md, stores a
 * `screens` row (level `haiku`) and moves the job to `screened`. A job whose
 * answer fails the checks is retried alone once, then recorded as
 * `screen_failed` and left at `new`. Flags never drop a job.
 *
 * Usage:
 *   node jobs-screen.mjs                    # screen new jobs (default at most 100)
 *   node jobs-screen.mjs --limit 20 --source linkedin
 *   node jobs-screen.mjs --dry-run          # print the system prompt and one batch; no call
 *   node jobs-screen.mjs --eval data/jobs/screen-eval.jsonl [--shuffle]
 *                                           # accuracy against hand labels; writes nothing
 *   node jobs-screen.mjs --compare-l1       # Haiku vs the stored old L1 flags; no call
 *   node jobs-screen.mjs --rescore          # recompute score / flags from stored answers (cv.md, industry); no call
 *   node jobs-screen.mjs --json             # machine-readable summary
 */

import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { getCareerOpsRoot } from './path-resolver.mjs';
import { isMainModule } from './lib/is-main-module.mjs';
import { flagValue, hasFlag, validateFlags, safeIntFlag } from './lib/cli-flags.mjs';
import { openJobsDb, jobsDbPath, jobsAtStage, recordScreen, startRun, finishRun, transaction, latestHaikuScreens, updateScreen } from './lib/jobs-db.mjs';
import { SYSTEM_PROMPT, SCREEN_SCHEMA, BATCH_SIZE, batchMessage } from './lib/screen-prompt.mjs';
import { checkBatch, cvProfile, screenRow } from './lib/screen-check.mjs';
import { callHaiku } from './lib/screen-call.mjs';
import { writeShortlist } from './lib/shortlist.mjs';

export const DEFAULT_LIMIT = 100;
/** Stop the run after this many failed calls in a row (CLI down, rate limit…). */
export const MAX_CALL_ERRORS_IN_A_ROW = 3;

const KNOWN_FLAGS = ['--limit', '--source', '--dry-run', '--json', '--eval', '--shuffle', '--compare-l1', '--rescore', '--help', '-h'];
const VALUE_FLAGS = ['--limit', '--source', '--eval'];
const USAGE = `Usage: node jobs-screen.mjs [--limit N] [--source S] [--dry-run] [--json]
       node jobs-screen.mjs --eval <labels.jsonl> [--shuffle] [--json]
       node jobs-screen.mjs --compare-l1 [--json]
       node jobs-screen.mjs --rescore [--json]   (recompute scores from stored answers; no call)
  Haiku reads every new job in data/jobs/jobs.db (5 per \`claude -p\` call, your own login);
  code checks the answers and computes the score. Default --limit ${DEFAULT_LIMIT}.`;

const chunk = (arr, n) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n));

/**
 * The screening loop, shared by a real run and --eval.
 *
 * @param {object[]} jobs - rows with id, title, company, location, jd_text
 * @param {object} opts
 * @param {(sys: object) => object} opts.call - callHaiku-like
 * @param {(job, row, usage) => void} opts.accept - one accepted job (row = screenRow output + fields)
 * @param {(job, problems, usage) => void} opts.fail - a job that failed twice
 * @param {(msg: string) => void} [opts.progress]
 */
export function screenJobs(jobs, { call, cv, accept, fail, progress = () => {} }) {
  const stats = { calls: 0, callErrors: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, aborted: null, errors: [] };
  let errorsInARow = 0;

  // One call; returns { result, error }. Usage is shared evenly across the jobs sent.
  const attempt = (batch) => {
    stats.calls++;
    try {
      const r = call({ system: SYSTEM_PROMPT, message: batchMessage(batch), schema: SCREEN_SCHEMA });
      errorsInARow = 0;
      stats.inputTokens += r.inputTokens;
      stats.outputTokens += r.outputTokens;
      stats.costUsd += r.costUsd || 0;
      const share = {
        model: r.model,
        inputTokens: Math.round(r.inputTokens / batch.length),
        outputTokens: Math.round(r.outputTokens / batch.length),
        costUsd: r.costUsd == null ? null : r.costUsd / batch.length,
      };
      const sent = batch.map((j) => ({ id: j.id, jdText: j.jd_text }));
      return { check: checkBatch(sent, r.output), share };
    } catch (err) {
      stats.callErrors++;
      errorsInARow++;
      stats.errors.push(err.message);
      if (err.fatal || errorsInARow >= MAX_CALL_ERRORS_IN_A_ROW) {
        stats.aborted = err.fatal ? err.message : `${errorsInARow} calls failed in a row (last: ${err.message})`;
      }
      return { error: err.message };
    }
  };

  const batches = chunk(jobs, BATCH_SIZE);
  for (const [i, batch] of batches.entries()) {
    if (stats.aborted) break;
    const first = attempt(batch);
    const retry = [];
    if (first.error) {
      for (const j of batch) retry.push({ job: j, problems: [first.error] });
    } else {
      for (const j of batch) {
        if (first.check.accepted.has(j.id)) accept(j, first.check.accepted.get(j.id), first.share);
        else retry.push({ job: j, problems: first.check.failed.get(j.id) });
      }
    }
    progress(`batch ${i + 1}/${batches.length}: ${batch.length - retry.length} ok${retry.length ? `, ${retry.length} retried alone` : ''}`);
    for (const { job, problems } of retry) {
      if (stats.aborted) break;
      const again = attempt([job]);
      if (again.error) fail(job, [...problems, `retry: ${again.error}`], null);
      else if (again.check.accepted.has(job.id)) accept(job, again.check.accepted.get(job.id), again.share);
      else fail(job, [...problems, ...again.check.failed.get(job.id).map((p) => `retry: ${p}`)], again.share);
    }
  }
  stats.costUsd = Math.round(stats.costUsd * 1e6) / 1e6;
  return stats;
}

/** Real run over the DB: stores screens, moves stages, records the run. */
export function runScreen(db, { cv, call = callHaiku, source = null, limit = DEFAULT_LIMIT, now = () => Date.now(), progress } = {}) {
  const all = jobsAtStage(db, 'new', { source });
  const withJd = all.filter((j) => j.jd_text && j.jd_text.trim());
  const jobs = Number.isInteger(limit) && limit > 0 ? withJd.slice(0, limit) : withJd;
  const runId = startRun(db, { source, kind: 'screen', now: now() });
  const screened = [];
  const failed = [];
  const flagCounts = {};

  const stats = screenJobs(jobs, {
    call, cv, progress,
    accept: (job, fields, share) => {
      const row = screenRow(fields, job.jd_text, cv, { industry: job.company_industry });
      const stored = recordScreen(db, job.id, { level: 'haiku', ...row, ...share }, { fromStage: 'new', nextStage: 'screened', now: now() });
      if (!stored) return;
      for (const f of row.flags) flagCounts[f] = (flagCounts[f] || 0) + 1;
      screened.push({ id: job.id, company: job.company, title: job.title, score: row.score, flags: row.flags, reason: row.reason });
    },
    fail: (job, problems, share) => {
      // Recorded for the summary and history; the job stays `new`, so the next run tries again.
      recordScreen(db, job.id, {
        level: 'haiku', verdict: 'screen_failed', flags: ['screen-failed'], reason: problems.join('; ').slice(0, 300),
        details: { problems }, ...(share || {}),
      }, { fromStage: 'new', nextStage: 'new', now: now() });
      failed.push({ id: job.id, company: job.company, title: job.title, problems });
    },
  });

  transaction(db, () => finishRun(db, runId, { llmCalls: stats.calls, costUsd: stats.costUsd, errors: stats.errors }, { now: now() }));
  return {
    runId, waiting: withJd.length, noJd: all.length - withJd.length, sent: jobs.length,
    screened, failed, flagCounts, left: withJd.length - screened.length, ...stats,
  };
}

// ── --rescore: zero tokens ──

/**
 * Recompute score, flags and reason of every job's latest Haiku screen from
 * the stored answer, the current cv.md and the company industry. No call.
 * Returns the jobs whose score or flags changed.
 */
export function rescoreScreens(db, { cv }) {
  const changed = [];
  transaction(db, () => {
    for (const r of latestHaikuScreens(db)) {
      let old;
      try { old = JSON.parse(r.details || '{}'); } catch { continue; }
      if (typeof old.german_evidence !== 'string') continue;
      const prev = db.prepare('SELECT score, flags FROM screens WHERE id = ?').get(r.screen_id);
      const row = screenRow(old, r.jd_text || '', cv, { industry: r.company_industry });
      updateScreen(db, r.screen_id, row);
      if (prev.score !== row.score || prev.flags !== JSON.stringify(row.flags)) {
        changed.push({ id: r.id, company: r.company, title: r.title, from: prev.score, to: row.score, flags: row.flags });
      }
    }
  });
  return changed;
}

// ── --eval: accuracy against hand labels, writes nothing ──

const EVAL_FIELDS = ['german_required', 'german_nice', 'agency'];

/** Read a labels file: one JSON object per line, {id, german_required, german_nice, agency, note?}. */
export function readLabels(text) {
  const out = [];
  for (const [n, line] of String(text).split('\n').entries()) {
    const t = line.trim();
    if (!t || t.startsWith('#') || t.startsWith('//')) continue;
    let o;
    try { o = JSON.parse(t); } catch { throw new Error(`labels line ${n + 1}: not JSON`); }
    if (!Number.isInteger(o.id)) throw new Error(`labels line ${n + 1}: id must be a jobs.db id`);
    for (const f of EVAL_FIELDS) if (typeof o[f] !== 'boolean') throw new Error(`labels line ${n + 1}: ${f} must be true or false`);
    out.push(o);
  }
  return out;
}

/** Deterministic shuffle (so a failing order can be repeated). */
export function shuffled(arr, seed = 1) {
  const a = [...arr];
  let s = seed >>> 0 || 1;
  for (let i = a.length - 1; i > 0; i--) {
    s = (s * 1664525 + 1013904223) >>> 0;
    const j = s % (i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export function runEval(db, labels, { cv, call = callHaiku, shuffle = false, progress } = {}) {
  const byId = new Map(labels.map((l) => [l.id, l]));
  const getJob = db.prepare('SELECT j.*, jd.text AS jd_text FROM jobs j LEFT JOIN jd ON jd.job_id = j.id WHERE j.id = ?');
  const missing = [];
  let jobs = [];
  for (const l of labels) {
    const j = getJob.get(l.id);
    if (!j || !j.jd_text) missing.push(l.id);
    else jobs.push(j);
  }
  if (shuffle) jobs = shuffled(jobs, Date.now() % 1e6);
  const got = new Map();
  const failed = [];
  const stats = screenJobs(jobs, {
    call, cv, progress,
    accept: (job, fields) => got.set(job.id, fields),
    fail: (job, problems) => failed.push({ id: job.id, problems }),
  });
  const perField = Object.fromEntries(EVAL_FIELDS.map((f) => [f, { right: 0, wrong: 0 }]));
  const disagreements = [];
  for (const [id, fields] of got) {
    const label = byId.get(id);
    for (const f of EVAL_FIELDS) {
      if (fields[f] === label[f]) perField[f].right++;
      else {
        perField[f].wrong++;
        const job = jobs.find((j) => j.id === id);
        disagreements.push({
          id, company: job.company, title: job.title, field: f, label: label[f], haiku: fields[f],
          quote: f === 'agency' ? fields.agency_evidence : fields.german_evidence, note: label.note || null,
        });
      }
    }
  }
  return {
    labelled: labels.length, missing, screened: got.size, failed, perField, disagreements,
    order: jobs.map((j) => j.id), results: Object.fromEntries(got),
    tokensPerJob: got.size ? Math.round((stats.inputTokens + stats.outputTokens) / jobs.length) : null,
    ...stats,
  };
}

// ── --compare-l1: Haiku vs the stored flags of the removed static prescore ──

export function compareWithL1(db) {
  const rows = db.prepare(`
    SELECT j.id, j.company, j.title, h.flags AS h_flags, h.details AS h_details, p.flags AS p_flags, p.details AS p_details
    FROM jobs j
    JOIN latest_screen h ON h.job_id = j.id AND h.level = 'haiku' AND h.verdict IS NULL
    JOIN latest_screen p ON p.job_id = j.id AND p.level = 'prescore'
    ORDER BY j.id`).all();
  const parse = (t, d) => { try { return JSON.parse(t); } catch { return d; } };
  const checks = [['german-required', 'german'], ['german-nice', 'german'], ['agency', 'agency'], ['jd-german', null]];
  const counts = Object.fromEntries(checks.map(([f]) => [f, { same: 0, onlyHaiku: 0, onlyL1: 0 }]));
  const diffs = [];
  for (const r of rows) {
    const h = new Set(parse(r.h_flags, []));
    const p = new Set(parse(r.p_flags, []));
    const hd = parse(r.h_details, {});
    const pd = parse(r.p_details, {});
    for (const [flag, kind] of checks) {
      if (h.has(flag) === p.has(flag)) { counts[flag].same++; continue; }
      counts[flag][h.has(flag) ? 'onlyHaiku' : 'onlyL1']++;
      diffs.push({
        id: r.id, company: r.company, title: r.title, flag, haiku: h.has(flag), l1: p.has(flag),
        haikuQuote: kind === 'german' ? hd.german_evidence : kind === 'agency' ? hd.agency_evidence : `jd_language=${hd.jd_language}`,
        l1Quote: kind === 'german' ? pd.german?.evidence : kind === 'agency' ? pd.agency?.evidence : pd.language?.lang,
      });
    }
  }
  return { compared: rows.length, counts, diffs };
}

// ── CLI ──

export function readCv(root) {
  const cvPath = join(root, 'cv.md');
  if (!existsSync(cvPath)) return null;
  return cvProfile(readFileSync(cvPath, 'utf-8'));
}

async function main(args) {
  if (hasFlag(args, '--help') || hasFlag(args, '-h')) {
    console.log(USAGE);
    return 0;
  }
  const json = hasFlag(args, '--json');
  const root = getCareerOpsRoot();
  const source = hasFlag(args, '--source') ? flagValue(args, '--source') : null;
  const limit = hasFlag(args, '--limit') ? safeIntFlag(flagValue(args, '--limit'), null) : DEFAULT_LIMIT;
  if (limit == null) {
    console.error('--limit must be a whole number');
    return 2;
  }
  const db = await openJobsDb({ path: process.env.CAREER_OPS_JOBS_DB || jobsDbPath(root), dataRoot: root });
  const progress = json ? () => {} : (m) => console.error(`  ${m}`);
  try {
    if (hasFlag(args, '--compare-l1')) {
      const r = compareWithL1(db);
      if (json) { console.log(JSON.stringify(r, null, 2)); return 0; }
      console.log(`Haiku vs stored L1 flags on ${r.compared} job(s)`);
      for (const [f, c] of Object.entries(r.counts)) console.log(`  ${f.padEnd(16)} same ${c.same}, only Haiku ${c.onlyHaiku}, only L1 ${c.onlyL1}`);
      for (const d of r.diffs) {
        console.log(`\n#${d.id} ${d.company} | ${d.title} — ${d.flag}: Haiku ${d.haiku ? 'yes' : 'no'}, L1 ${d.l1 ? 'yes' : 'no'}`);
        if (d.haikuQuote) console.log(`  Haiku: "${d.haikuQuote}"`);
        if (d.l1Quote) console.log(`  L1:    "${d.l1Quote}"`);
      }
      return 0;
    }

    const cv = readCv(root);
    if (!cv) {
      console.error('Error: cv.md not found in the data root; the score needs it.');
      return 1;
    }

    if (hasFlag(args, '--rescore')) {
      const changed = rescoreScreens(db, { cv });
      const shortlist = writeShortlist(db, root, { source });
      if (json) { console.log(JSON.stringify({ changed, shortlist: shortlist.path }, null, 2)); return 0; }
      console.log(`Rescore: ${changed.length} job(s) changed (no call)`);
      for (const c of changed) console.log(`  #${c.id} ${c.company} | ${c.title}: ${c.from} → ${c.to} [${c.flags.join(', ')}]`);
      console.log(`Shortlist: ${shortlist.rows.length} position(s) → ${shortlist.path.replace(root + '/', '')}`);
      return 0;
    }

    if (hasFlag(args, '--dry-run')) {
      const jobs = jobsAtStage(db, 'new', { source }).filter((j) => j.jd_text && j.jd_text.trim());
      console.log(`=== system prompt ===\n${SYSTEM_PROMPT}\n\n=== json schema ===\n${JSON.stringify(SCREEN_SCHEMA)}\n`);
      if (!jobs.length) { console.log('(no new job with a JD to show)'); return 0; }
      const message = batchMessage(jobs.slice(0, BATCH_SIZE));
      console.log(`=== first batch message (${message.length} chars) ===\n${message}\n`);
      console.log(`${Math.min(jobs.length, limit)} job(s) would be sent in ${Math.ceil(Math.min(jobs.length, limit) / BATCH_SIZE)} call(s). Nothing was sent.`);
      return 0;
    }

    if (hasFlag(args, '--eval')) {
      const file = flagValue(args, '--eval');
      const labels = readLabels(readFileSync(file, 'utf-8'));
      const r = runEval(db, labels, { cv, shuffle: hasFlag(args, '--shuffle'), progress });
      if (json) { console.log(JSON.stringify(r, null, 2)); return r.aborted ? 1 : 0; }
      console.log(`Eval: ${r.screened}/${r.labelled} answered${r.missing.length ? `, ${r.missing.length} not in the DB or without JD: ${r.missing.join(', ')}` : ''}${r.failed.length ? `, ${r.failed.length} failed checks` : ''}`);
      for (const [f, c] of Object.entries(r.perField)) console.log(`  ${f.padEnd(16)} ${c.right}/${c.right + c.wrong} right`);
      for (const d of r.disagreements) {
        console.log(`  ✗ #${d.id} ${d.company} | ${d.title} — ${d.field}: label ${d.label}, Haiku ${d.haiku}${d.quote ? ` — "${d.quote}"` : ''}${d.note ? ` (note: ${d.note})` : ''}`);
      }
      for (const f of r.failed) console.log(`  ! #${f.id}: ${f.problems.join('; ')}`);
      console.log(`Calls: ${r.calls} · tokens per job: ${r.tokensPerJob ?? '—'} · cost (list price, informational): $${r.costUsd}`);
      if (r.aborted) console.log(`Stopped early: ${r.aborted}`);
      return r.aborted ? 1 : 0;
    }

    const r = runScreen(db, { cv, source, limit, progress });
    const shortlist = writeShortlist(db, root, { source });
    if (json) {
      console.log(JSON.stringify({ ...r, shortlist: shortlist.path }, null, 2));
      return r.aborted ? 1 : 0;
    }
    console.log(`Haiku screen: ${r.screened.length} screened, ${r.failed.length} failed checks, ${r.left} still waiting${r.noJd ? ` (+${r.noJd} without JD, not sent)` : ''}`);
    console.log(`Calls: ${r.calls} (${r.callErrors} errors) · tokens in ${r.inputTokens} / out ${r.outputTokens} · cost (list price, informational): $${r.costUsd}`);
    for (const [flag, n] of Object.entries(r.flagCounts).sort((a, b) => b[1] - a[1])) console.log(`  ${flag.padEnd(16)} ${n}`);
    for (const f of r.failed) console.log(`  ! #${f.id} ${f.company} | ${f.title}: ${f.problems.join('; ')}`);
    if (r.aborted) console.log(`Stopped early: ${r.aborted}. The jobs not reached stay \`new\`; run again later.`);
    console.log(`Shortlist: ${shortlist.rows.length} position(s) → ${shortlist.path.replace(root + '/', '')}`);
    return r.aborted ? 1 : 0;
  } finally {
    db.close();
  }
}

if (isMainModule(import.meta.url)) {
  const args = process.argv.slice(2);
  validateFlags(args, KNOWN_FLAGS, USAGE, { valueFlags: VALUE_FLAGS, requireOperand: true });
  main(args).then((code) => { process.exitCode = code ?? 0; }, (err) => {
    console.error('Fatal:', err.message);
    process.exitCode = 1;
  });
}
