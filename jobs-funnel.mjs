#!/usr/bin/env node

/**
 * jobs-funnel.mjs — the whole job funnel in one command (fork-only, branch
 * feature/linkedin-scan): scan → Haiku screen → shortlist.
 *
 *   L0  one scan chunk per enabled source (scan-linkedin.mjs; no model): LinkedIn
 *       searches once a day (result pages only), later chunks read job pages
 *       (JD + company) within the page budget; "not allowed now" (exit 3) is
 *       a normal outcome, not a problem
 *   L2  jobs-screen: Haiku reads every new job (5 per call, your own Claude login)
 *   →   data/jobs/shortlist.md (current state: every open position), plus a dated
 *       snapshot of this run's new positions in data/jobs/shortlists/{date}_{time}.md,
 *       and today's report data/by-date/{date}/shortlist.md (by-date.mjs: every job found
 *       today with its fast score and evaluation result),
 *       and a short summary
 *
 * Never evaluates and never writes data/pipeline.md: full evaluation is only
 * `/career-ops linkedin-eval` (or `jobs-db.mjs promote`) for jobs the user picks.
 * Running it twice in a row costs nothing the second time: the scan skips jobs
 * already in the database before opening a page, and the screen only reads
 * jobs at stage `new`.
 *
 * Usage:
 *   node jobs-funnel.mjs                    # all enabled sources
 *   node jobs-funnel.mjs --source linkedin
 *   node jobs-funnel.mjs --skip-scan        # screen + shortlist only
 *   node jobs-funnel.mjs --skip-screen      # scan + shortlist only
 *   node jobs-funnel.mjs --headed           # show the scan's browser window
 *   node jobs-funnel.mjs --json
 */

import { execFileSync, spawn } from 'child_process';
import { createWriteStream, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { createInterface } from 'readline';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { getCareerOpsRoot } from './path-resolver.mjs';
import { isMainModule } from './lib/is-main-module.mjs';
import { flagValue, hasFlag, validateFlags } from './lib/cli-flags.mjs';
import { openJobsDb, jobsDbPath, shortlistRows } from './lib/jobs-db.mjs';
import { writeShortlist, renderShortlist } from './lib/shortlist.mjs';
import { runScreen, readCv, DEFAULT_LIMIT } from './jobs-screen.mjs';
import { BATCH_SIZE } from './lib/screen-prompt.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

/** The scanner command of each source the funnel knows how to run. */
export const SCANNERS = Object.freeze({ linkedin: 'scan-linkedin.mjs' });

const KNOWN_FLAGS = ['--source', '--skip-scan', '--skip-screen', '--headed', '--json', '--help', '-h'];
const VALUE_FLAGS = ['--source'];
const USAGE = `Usage: node jobs-funnel.mjs [--source S] [--skip-scan] [--skip-screen] [--headed] [--json]
  Scan (no model) → Haiku screen (your own Claude login) → data/jobs/shortlist.md.
  Never evaluates and never writes data/pipeline.md.`;

// Scanner lines worth showing while it runs: login, one per search, one per
// job page, errors. Everything else (and these) goes to the log file.
const PROGRESS_LINE = /^\s*(?:\d+ search\(es\)|Search \d+\/\d+|Search:|→|\d+ new job|No new jobs|Job \d+[:/]|Job pages:|Page budget|Not now|Nothing to do|Cool-down|LinkedIn:|ERROR|SKIPPED|STOPPED|Stopped|Fatal|Error)/;

/** Exit code of a scanner chunk that was not allowed to run now (budget, active hours, cool-down). */
export const SCAN_NOT_NOW = 3;

/** The scanner line to show as progress (trimmed), or null to keep it in the log only. */
export function scanProgressLine(line) {
  return PROGRESS_LINE.test(line) ? line.trim() : null;
}

/**
 * Default scan step: the source's scanner as a child process. All its output
 * goes to a log file; progress lines are also passed to `progress`.
 * The numbers in the summary come from the database's runs table.
 * Returns { code, log, tail }.
 */
export function spawnScanner(root, source, { headed = false, progress = () => {} } = {}) {
  const script = SCANNERS[source];
  const logDir = join(root, 'data', 'jobs', 'logs');
  mkdirSync(logDir, { recursive: true });
  const log = join(logDir, `scan-${source}-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.log`);
  return new Promise((resolve) => {
    const out = createWriteStream(log);
    const child = spawn(process.execPath, [join(HERE, script), ...(headed ? ['--headed'] : [])], { stdio: ['ignore', 'pipe', 'pipe'] });
    for (const stream of [child.stdout, child.stderr]) {
      createInterface({ input: stream }).on('line', (line) => {
        out.write(`${line}\n`);
        const shown = scanProgressLine(line);
        if (shown) progress(shown);
      });
    }
    child.on('error', (err) => { out.end(); resolve({ code: 1, log, tail: [err.message] }); });
    child.on('close', (code) => {
      out.end(() => {
        let tail = [];
        try { tail = readFileSync(log, 'utf-8').trim().split('\n').slice(-15); } catch { /* none */ }
        resolve({ code: code ?? 1, log, tail });
      });
    });
  });
}

/** Sources to run: --source, else every enabled source the funnel has a scanner for. */
export function funnelSources(db, only = null) {
  const enabled = db.prepare('SELECT name FROM sources WHERE enabled = 1 ORDER BY name').all().map((r) => r.name);
  const names = only ? [only] : enabled;
  return names.filter((n) => SCANNERS[n]);
}

/**
 * Run the funnel. Steps are injectable for tests:
 *   scan(source) → { code, log?, tail? }   (writes a `runs` row of kind scan)
 *   call         → the Haiku call for runScreen
 * Returns the summary object.
 */
export async function runFunnel(db, root, { source = null, skipScan = false, skipScreen = false, headed = false, scan, call, cv, now = () => Date.now(), progress = () => {}, rebuildDaily = !scan } = {}) {
  const startedAt = new Date(now()).toISOString();
  const t0 = Date.now();
  const elapsed = () => { const s = Math.round((Date.now() - t0) / 1000); return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`; };
  const steps = (skipScan ? 0 : 1) + (skipScreen ? 0 : 1) + 1;
  let step = 0;
  const header = (text) => progress(`[${++step}/${steps}] ${text} (${elapsed()})`);
  const summary = { startedAt, sources: [], scans: [], screen: null, newRows: [], shortlist: null, problems: [] };
  const sources = funnelSources(db, source);
  summary.sources = sources;
  if (source && !SCANNERS[source]) summary.problems.push(`no scanner for source "${source}"`);

  if (!skipScan) {
    header(`Scan ${sources.join(', ') || '(no source)'} — no model; log in data/jobs/logs/`);
    for (const s of sources) {
      const res = await (scan ? scan(s) : spawnScanner(root, s, { headed, progress: (l) => progress(`  ${l}`) }));
      const runs = db.prepare(`SELECT * FROM runs WHERE kind IN ('scan', 'search', 'details') AND source = ? AND started_at >= ? ORDER BY id`).all(s, startedAt);
      const sum = (k, kind = null) => runs.filter((r) => !kind || r.kind === kind).reduce((n, r) => n + (r[k] || 0), 0);
      const errors = runs.flatMap((r) => (r.errors ? JSON.parse(r.errors) : []));
      const notNow = res.code === SCAN_NOT_NOW ? (res.tail || []).map((l) => l.trim()).find((l) => /^(Not now|Stopped|STOPPED)/.test(l)) || 'not allowed now' : null;
      summary.scans.push({
        source: s, code: res.code, log: res.log || null,
        kinds: [...new Set(runs.map((r) => r.kind))],
        cards: sum('cards'), newJobs: sum('new_jobs', 'search') + sum('new_jobs', 'scan'), duplicates: sum('duplicates'),
        pagesOpened: sum('pages_opened'), jdStored: sum('new_jobs', 'details'),
        errors: errors.length, notNow,
      });
      if (res.code !== 0 && res.code !== SCAN_NOT_NOW) summary.problems.push(`${s} scan exited ${res.code}${res.tail?.length ? `:\n    ${res.tail.slice(-5).join('\n    ')}` : ''}${res.log ? `\n    full log: ${res.log}` : ''}`);
    }
  }

  if (!skipScreen) {
    if (!cv) cv = readCv(root);
    if (!cv) summary.problems.push('cv.md not found in the data root: screen skipped (the score needs it)');
    else {
      const waiting = db.prepare(`SELECT COUNT(*) AS n FROM jobs j JOIN jd ON jd.job_id = j.id WHERE j.stage = 'new' AND (? IS NULL OR j.source = ?)`).get(source, source).n;
      const n = Math.min(waiting, DEFAULT_LIMIT);
      header(n ? `Screen ${n} new job(s) with Haiku — ${BATCH_SIZE} per call, ${Math.ceil(n / BATCH_SIZE)} call(s)` : 'Screen — no new job waiting, no call');
      const r = runScreen(db, { cv, ...(call ? { call } : {}), source, limit: DEFAULT_LIMIT, now, progress: (l) => progress(`  ${l}`) });
      summary.screen = {
        sent: r.sent, screened: r.screened.length, failed: r.failed.length, left: r.left, noJd: r.noJd,
        calls: r.calls, callErrors: r.errors?.length || 0, aborted: r.aborted || null, flagCounts: r.flagCounts,
        tokensIn: r.inputTokens || 0, tokensOut: r.outputTokens || 0,
      };
      if (r.aborted) summary.problems.push(`screen stopped early: ${r.aborted}`);
    }
  }

  header('Shortlist');
  const sl = writeShortlist(db, root, { source });
  summary.shortlist = { path: sl.path, total: sl.rows.length, eligible: sl.rows.filter((x) => x.eligible).length };
  const sinceRow = skipScan
    ? db.prepare(`SELECT started_at FROM runs WHERE kind = 'scan' AND finished_at IS NOT NULL ORDER BY id DESC LIMIT 1`).get()
    : { started_at: startedAt };
  const since = sinceRow?.started_at || '9999';
  // New positions = the ones screened in this run (a job's JD can arrive hours after its search).
  summary.newRows = shortlistRows(db, skipScan ? { source, onlyNewSince: since } : { source, onlyScreenedSince: startedAt }).map((x) => ({
    id: x.id, company: x.company, title: x.title, location: x.location, industry: x.company_industry || null, size: x.company_size || null,
    score: x.screen_score, flags: x.screen_flags, reason: x.screen_reason, eligible: x.eligible, ineligibleReason: x.ineligible_reason || null,
  }));
  // Eligible first, each part best score first (shortlistRows order).
  summary.newRows.sort((a, b) => Number(b.eligible) - Number(a.eligible));

  // A dated record of what this run found; shortlist.md keeps changing, this does not.
  if (!skipScan) {
    const rows = shortlistRows(db, { source, onlyScreenedSince: startedAt });
    const stamp = startedAt.slice(0, 16).replace('T', '_').replace(':', '');
    const dir = join(root, 'data', 'jobs', 'shortlists');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${stamp}.md`);
    writeFileSync(path, renderShortlist(rows, { title: `New positions — run of ${startedAt.slice(0, 16).replace('T', ' ')} UTC`, generatedAt: startedAt }));
    summary.snapshot = { path, rows: rows.length };
  }
  // The day's report (data/by-date/{today}/shortlist.md): every job found today with
  // its fast score and evaluation result. A failure here never fails the funnel.
  if (rebuildDaily) {
    try {
      execFileSync(process.execPath, [join(root, 'by-date.mjs')], { cwd: root, stdio: 'ignore', env: process.env });
      summary.daily = join(root, 'data', 'by-date', new Date(now()).toLocaleDateString('sv-SE'), 'shortlist.md');
    } catch (err) {
      summary.problems.push(`daily report not rebuilt: ${err.message.split('\n')[0]}`);
    }
  }
  progress(`Done (${elapsed()})`);
  return summary;
}

/** The 10–20 line text summary (plus one line per new position). */
export function renderSummary(s, root = '') {
  const lines = [];
  for (const sc of s.scans) {
    const what = sc.kinds?.includes('details') && !sc.kinds.includes('search') && !sc.kinds.includes('scan')
      ? `job pages — ${sc.jdStored} JD stored · ${sc.pagesOpened} pages opened`
      : `${sc.newJobs} new · ${sc.duplicates} duplicates · ${sc.cards} result cards${sc.jdStored ? ` · ${sc.jdStored} JD stored` : ''} · ${sc.pagesOpened} job pages opened`;
    const ran = sc.kinds?.length > 0;
    lines.push(`Scan ${sc.source}: ${ran ? what : `nothing loaded — ${sc.notNow || 'nothing to do'}`}${ran && sc.notNow ? ` · then stopped: ${sc.notNow}` : ''}${sc.errors && !sc.notNow ? ` · ${sc.errors} error(s)` : ''}`);
  }
  if (s.screen) {
    const sc = s.screen;
    lines.push(`Screen (Haiku): ${sc.screened} screened in ${sc.calls} call(s)${sc.failed ? ` · ${sc.failed} failed checks (retried next run)` : ''}${sc.callErrors ? ` · ${sc.callErrors} call error(s)` : ''}${sc.left > sc.failed ? ` · ${sc.left - sc.failed} still waiting` : ''}${sc.noJd ? ` · ${sc.noJd} without JD` : ''}`);
  }
  for (const p of s.problems) lines.push(`⚠️  ${p}`);
  const el = s.newRows.filter((r) => r.eligible);
  lines.push('', `New positions: ${s.newRows.length} (${el.length} eligible for full evaluation)`);
  el.forEach((r, i) => {
    const flags = (r.flags || []).length ? ` [${r.flags.join(', ')}]` : '';
    const co = r.industry ? `${r.company} (${r.industry}${r.size ? `, ${r.size}` : ''})` : r.company;
    lines.push(`${String(i + 1).padStart(3)}. #${r.id}  ${r.score ?? '—'}  ${co} | ${r.title}${flags}`);
  });
  // Not eligible ones in one line: they are in shortlist.md, and promote refuses them anyway.
  const out = s.newRows.filter((r) => !r.eligible);
  if (out.length) {
    const why = {};
    for (const r of out) { const k = String(r.ineligibleReason || '?').replace(/ \(industry:.*\)$/, ''); why[k] = (why[k] || 0) + 1; }
    lines.push(`  Not eligible: ${out.length} (${Object.entries(why).map(([k, n]) => `${k} ${n}`).join(', ')}) — listed in shortlist.md`);
  }
  if (s.shortlist) lines.push('', `Shortlist: ${s.shortlist.total} position(s), ${s.shortlist.eligible} eligible → ${s.shortlist.path.replace(root ? `${root}/` : '', '')}`);
  if (s.snapshot) lines.push(`This run's new positions: ${s.snapshot.path.replace(root ? `${root}/` : '', '')}`);
  if (s.daily) lines.push(`Today's report (all jobs found today, fast score, evaluation): ${s.daily.replace(root ? `${root}/` : '', '')}`);
  return lines.join('\n');
}

async function main(args) {
  if (hasFlag(args, '--help') || hasFlag(args, '-h')) { console.log(USAGE); return 0; }
  const root = getCareerOpsRoot();
  const db = await openJobsDb({ path: process.env.CAREER_OPS_JOBS_DB || jobsDbPath(root), dataRoot: root });
  const json = hasFlag(args, '--json');
  try {
    const s = await runFunnel(db, root, {
      source: hasFlag(args, '--source') ? flagValue(args, '--source') : null,
      skipScan: hasFlag(args, '--skip-scan'),
      skipScreen: hasFlag(args, '--skip-screen'),
      headed: hasFlag(args, '--headed'),
      progress: json ? () => {} : (m) => console.error(`  ${m}`),
    });
    console.log(json ? JSON.stringify(s, null, 2) : renderSummary(s, root));
    return s.problems.length ? 1 : 0;
  } finally {
    db.close();
  }
}

if (isMainModule(import.meta.url)) {
  const args = process.argv.slice(2);
  validateFlags(args, KNOWN_FLAGS, USAGE, { valueFlags: VALUE_FLAGS, requireOperand: true });
  main(args).then((code) => { process.exitCode = code; }, (err) => {
    console.error('Fatal:', err.message);
    process.exitCode = 1;
  });
}
