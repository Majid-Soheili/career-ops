#!/usr/bin/env node
// by-date.mjs — fork-only. Builds a browse-by-date view of reports and CVs
// without moving them: data/by-date/{YYYY-MM-DD}/ holds relative symlinks to
// reports/*.md and output/cv-*.{pdf,html} for that day. The real files stay
// flat in reports/ and output/, where every career-ops script and the web app
// look for them. Rebuilt from scratch on every run, so it is always in sync.
//
// Each day also gets shortlist.md: every position evaluated that day (tracker
// Date column), sorted by score and grouped Apply (>= 4.0) / Consider (3.5-3.9)
// / Skip (< 3.5). Today's file also lists the eligible jobs in the job database
// with a screen score >= 3.5 that are not evaluated yet. Every day the job
// database found jobs on also lists all of them (company, role, link, fast
// screen score, eligibility, evaluation result), so the file is the day's
// report; jobs-funnel.mjs rebuilds it after each chunk.
//
//   node by-date.mjs           rebuild the view
//   node by-date.mjs --json    rebuild and print {date: [files]} as JSON

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, relative } from 'node:path';
import { getCareerOpsRoot } from './path-resolver.mjs';
import { resolveTrackerPath } from './path-resolver.mjs';
import { openJobsDb, jobsDbPath, screenEligibility } from './lib/jobs-db.mjs';

const root = getCareerOpsRoot();
const viewDir = join(root, 'data', 'by-date');
const DATE = /(\d{4}-\d{2}-\d{2})/;

const byDate = new Map();
const add = (date, abs) => {
  if (!byDate.has(date)) byDate.set(date, []);
  byDate.get(date).push(abs);
};
const list = (dir) => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : [])
  .filter((d) => d.isFile()).map((d) => d.name);

// Reports: {###}-{slug}-{YYYY-MM-DD}.md
const reportsDir = join(root, 'reports');
for (const name of list(reportsDir)) {
  const m = name.match(/^\d{3,}-.+-(\d{4}-\d{2}-\d{2})\.md$/);
  if (m) add(m[1], join(reportsDir, name));
}

// CVs: the PDF name carries the date; its HTML (same stem, no date) joins the
// newest PDF built from it.
const outDir = join(root, 'output');
const outNames = list(outDir);
const htmlDate = new Map();
for (const name of outNames) {
  const m = name.match(/^(cv-.+)-(\d{4}-\d{2}-\d{2})\.pdf$/);
  if (!m) continue;
  add(m[2], join(outDir, name));
  if (!htmlDate.has(m[1]) || m[2] > htmlDate.get(m[1])) htmlDate.set(m[1], m[2]);
}
for (const name of outNames) {
  const m = name.match(/^(cv-.+)\.html$/);
  if (m && htmlDate.has(m[1])) add(htmlDate.get(m[1]), join(outDir, name));
}

rmSync(viewDir, { recursive: true, force: true });
for (const [date, files] of byDate) {
  const dayDir = join(viewDir, date);
  mkdirSync(dayDir, { recursive: true });
  for (const abs of files) {
    const name = abs.slice(abs.lastIndexOf('/') + 1);
    symlinkSync(relative(dayDir, abs), join(dayDir, name));
  }
}

// ── per-day shortlist.md ──
const today = new Date().toLocaleDateString('sv-SE'); // YYYY-MM-DD, local time
const evaluatedByDate = new Map();
try {
  const lines = readFileSync(resolveTrackerPath(root), 'utf8').split('\n');
  const header = lines.find((l) => /^\|\s*#\s*\|/.test(l));
  const cols = header.split('|').slice(1, -1).map((c) => c.trim().toLowerCase());
  const at = (name) => cols.indexOf(name);
  for (const line of lines) {
    if (!/^\|\s*\d+\s*\|/.test(line)) continue;
    const c = line.split('|').slice(1, -1).map((x) => x.trim());
    const date = c[at('date')];
    const score = parseFloat(c[at('score')]);
    if (!DATE.test(date || '') || !Number.isFinite(score)) continue;
    const report = (c[at('report')] || '').match(/\(([^)]+)\)/)?.[1]?.split('/').pop() || null;
    const notes = c[at('notes')] || '';
    if (!evaluatedByDate.has(date)) evaluatedByDate.set(date, []);
    evaluatedByDate.get(date).push({ num: c[at('#')], company: c[at('company')], role: c[at('role')], score, status: c[at('status')], report, notes });
  }
} catch (err) {
  console.error(`shortlist: tracker not read (${err.message})`);
}

let waiting = [];
try {
  const out = execFileSync('node', [join(root, 'jobs-db.mjs'), 'shortlist', '--eligible', '--json'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const parsed = JSON.parse(out);
  const rows = parsed.positions || parsed.jobs || parsed;
  waiting = rows.filter((j) => !['evaluated', 'promoted'].includes(j.stage) && (j.score ?? 0) >= 3.5)
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
} catch { /* job database not available: no waiting section */ }

// Every job the database first saw on each (local) day, with its screen and evaluation.
const foundByDate = new Map();
const reportFiles = list(reportsDir);
try {
  const dbPath = process.env.CAREER_OPS_JOBS_DB || jobsDbPath(root);
  if (existsSync(dbPath)) {
    const db = await openJobsDb({ path: dbPath, dataRoot: root });
    try {
      const rows = db.prepare(`
        SELECT j.id, j.company, j.title, j.location, j.workplace, j.url, j.first_seen, j.stage, j.dup_of,
          j.skip_reason, j.promoted_at, j.report, j.eval_score,
          (SELECT COUNT(*) FROM jd WHERE jd.job_id = j.id) AS has_jd,
          h.score AS screen_score, h.flags, h.verdict, h.details
        FROM jobs j LEFT JOIN latest_screen h ON h.job_id = j.id AND h.level = 'haiku'`).all();
      for (const r of rows) {
        const date = new Date(r.first_seen).toLocaleDateString('sv-SE');
        if (!foundByDate.has(date)) foundByDate.set(date, []);
        foundByDate.get(date).push(r);
      }
    } finally {
      db.close();
    }
  }
} catch (err) {
  console.error(`shortlist: job database not read (${err.message})`);
}

// Status of one found job, and the order groups appear in.
function foundStatus(r) {
  if (r.stage === 'evaluated') return [0, 'evaluated'];
  if (r.stage === 'duplicate') return [5, `duplicate of #${r.dup_of}`];
  if (r.stage === 'skipped') return [5, `skipped${r.skip_reason ? `: ${r.skip_reason}` : ''}`];
  if (r.screen_score == null && !r.verdict) return r.has_jd ? [3, 'JD in, not screened yet'] : [3, 'waiting for its job page'];
  const e = screenEligibility({ verdict: r.verdict, flags: r.flags, details: r.details });
  if (!e.eligible) return [4, `not eligible: ${e.reason}`];
  return [r.promoted_at ? 1 : 2, r.promoted_at ? 'eligible · promoted' : 'eligible'];
}
const verdictOf = (s) => (s >= 4.0 ? 'Apply' : s >= 3.5 ? 'Consider' : 'Skip');
const FLAGS = { 'jd-german': 'DE JD', 'german-required': 'DE req', 'german-nice': 'DE nice', 'german-unchecked': 'DE?', agency: 'agency', 'screen-failed': 'screen failed' };

const oneLine = (s) => s.replace(/\|/g, '/').replace(/\s+/g, ' ').trim();
const groups = [['Apply (4.0 and up)', (s) => s >= 4.0], ['Consider (3.5 to 3.9)', (s) => s >= 3.5 && s < 4.0], ['Skip (below 3.5)', (s) => s < 3.5]];
for (const date of new Set([...evaluatedByDate.keys(), ...foundByDate.keys(), today])) {
  const rows = (evaluatedByDate.get(date) || []).sort((a, b) => b.score - a.score || a.num - b.num);
  const found = (foundByDate.get(date) || []).map((r) => ({ ...r, st: foundStatus(r) }))
    .sort((a, b) => a.st[0] - b.st[0] || (b.eval_score ?? -1) - (a.eval_score ?? -1) || (b.screen_score ?? -1) - (a.screen_score ?? -1) || a.id - b.id);
  if (!rows.length && !found.length && date !== today) continue;
  const count = (g) => found.filter((r) => r.st[0] === g).length;
  const md = [`# Shortlist ${date}`, ''];
  if (found.length) {
    md.push(`Updated ${new Date().toLocaleString('sv-SE').slice(0, 16)}. Found on ${date}: **${found.length}** job(s) — ${count(0)} evaluated · ${count(1) + count(2)} eligible, not evaluated · ${count(3)} waiting for job page or screen · ${count(4)} not eligible · ${count(5)} duplicate or closed.`, '');
  }
  md.push(`${rows.length} position(s) evaluated on ${date}, sorted by score.`, '');
  for (const [title, test] of groups) {
    const g = rows.filter((r) => test(r.score));
    md.push(`## ${title}: ${g.length}`, '');
    if (!g.length) { md.push('None.', ''); continue; }
    md.push('| Rank | Score | Company | Role | Status | Report | Notes |', '|---|---|---|---|---|---|---|');
    g.forEach((r) => md.push(`| ${rows.indexOf(r) + 1} | ${r.score.toFixed(1)} | ${oneLine(r.company)} | ${oneLine(r.role)} | ${r.status} | ${r.report ? `[${r.num}](${r.report})` : '—'} | ${oneLine(r.notes)} |`));
    md.push('');
  }
  if (date === today) {
    md.push(`## Not evaluated yet, screen score 3.5 and up: ${waiting.length}`, '');
    if (!waiting.length) md.push('None.', '');
    else {
      md.push('Eligible jobs in the job database (screen score from Haiku, not an evaluation score).', '',
        '| Job id | Screen | Company | Role | Flags |', '|---|---|---|---|---|');
      for (const j of waiting) md.push(`| ${j.id} | ${j.score} | ${oneLine(j.company || '')} | ${oneLine(j.title || '')} | ${(j.flags || []).join(', ')} |`);
      md.push('');
    }
  }
  if (found.length) {
    md.push(`## All jobs found on ${date}: ${found.length}`, '',
      'Fast score = Haiku screen (0–5), not an evaluation. Evaluation = full report score and verdict.', '',
      '| # | Job id | Company | Role | Location | Fast score | Flags | Status | Evaluation | Link |', '|---|---|---|---|---|---|---|---|---|---|');
    found.forEach((r, i) => {
      const file = r.report ? reportFiles.find((f) => f.startsWith(`${r.report}-`)) : null;
      const evalCell = r.eval_score != null ? `${Number(r.eval_score).toFixed(1)} ${verdictOf(r.eval_score)}${r.report ? ` · ${file ? `[report ${r.report}](${relative(join(viewDir, date), join(reportsDir, file))})` : `report ${r.report}`}` : ''}` : '—';
      let flags = [];
      try { flags = JSON.parse(r.flags || '[]'); } catch { /* none */ }
      const loc = `${r.location || ''}${r.workplace && !String(r.location || '').includes(r.workplace) ? ` (${r.workplace})` : ''}`;
      md.push(`| ${i + 1} | ${r.id} | ${oneLine(r.company || '')} | ${oneLine(r.title || '')} | ${oneLine(loc)} | ${r.screen_score ?? '—'} | ${flags.map((f) => FLAGS[f] || f).join(', ')} | ${oneLine(r.st[1])} | ${evalCell} | [linkedin](${r.url}) |`);
    });
    md.push('');
  }
  const dayDir = join(viewDir, date);
  mkdirSync(dayDir, { recursive: true });
  writeFileSync(join(dayDir, 'shortlist.md'), md.join('\n'));
}

const dates = [...byDate.keys()].sort();
if (process.argv.includes('--json')) {
  console.log(JSON.stringify(Object.fromEntries(dates.map((d) => [d, byDate.get(d).map((f) => relative(root, f))])), null, 2));
} else {
  const total = dates.reduce((n, d) => n + byDate.get(d).length, 0);
  console.log(`data/by-date: ${dates.length} day(s), ${total} link(s)`);
  for (const d of dates) console.log(`  ${d}  ${byDate.get(d).length}`);
}
