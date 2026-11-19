#!/usr/bin/env node

/**
 * jobs-prescore.mjs — level 1 of the job funnel: static rules, zero tokens.
 *
 * Fork-only (branch feature/linkedin-scan). For every job in data/jobs/jobs.db
 * at stage `new`: detects the JD language, a German requirement, a staffing
 * agency, off-target words, and the skill overlap with cv.md; stores the
 * result as a `screens` row (level `prescore`) and moves the job to
 * `prescored`. Flags never drop a job. Then regenerates data/jobs/shortlist.md.
 *
 * Rules: config/prescore.yml if present, else templates/prescore.example.yml.
 *
 * Usage:
 *   node jobs-prescore.mjs                 # prescore every new job
 *   node jobs-prescore.mjs --limit 20      # at most 20
 *   node jobs-prescore.mjs --source linkedin
 *   node jobs-prescore.mjs --rescore       # run again over prescored jobs (after editing the rules)
 *   node jobs-prescore.mjs --dry-run       # print results, write nothing
 *   node jobs-prescore.mjs --json          # machine-readable summary
 */

import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { getCareerOpsRoot } from './path-resolver.mjs';
import { isMainModule } from './lib/is-main-module.mjs';
import { flagValue, hasFlag, validateFlags, safeIntFlag } from './lib/cli-flags.mjs';
import { openJobsDb, jobsDbPath, jobsAtStage, recordScreen } from './lib/jobs-db.mjs';
import { loadRules, prescore } from './lib/prescore.mjs';
import { writeShortlist } from './lib/shortlist.mjs';
import { extractSkills } from './skill-extract.mjs';

const KNOWN_FLAGS = ['--limit', '--source', '--rescore', '--dry-run', '--json', '--help', '-h'];
const VALUE_FLAGS = ['--limit', '--source'];
const USAGE = `Usage: node jobs-prescore.mjs [--limit N] [--source S] [--rescore] [--dry-run] [--json]
  Static rules over every new job in data/jobs/jobs.db (zero tokens); flags never drop a job.
  Rules: config/prescore.yml, else templates/prescore.example.yml.`;

/**
 * Prescore jobs. Returns a summary; writes nothing when dryRun.
 */
export function runPrescore(db, { rules, cvSkills, source = null, limit = null, rescore = false, dryRun = false, now = Date.now() } = {}) {
  const stage = rescore ? 'prescored' : 'new';
  const jobs = jobsAtStage(db, stage, { source, limit });
  const results = [];
  const flagCounts = {};
  for (const job of jobs) {
    const r = prescore({ company: job.company, jdText: job.jd_text }, rules, cvSkills);
    for (const f of r.flags) flagCounts[f] = (flagCounts[f] || 0) + 1;
    let stored = false;
    if (!dryRun) {
      stored = recordScreen(db, job.id, { level: 'prescore', score: r.score, reason: r.reason, flags: r.flags, details: r.details }, { fromStage: stage, nextStage: 'prescored', now });
    }
    results.push({ id: job.id, company: job.company, title: job.title, ...r, stored });
  }
  return { processed: jobs.length, flagCounts, results };
}

async function main(args) {
  if (hasFlag(args, '--help') || hasFlag(args, '-h')) {
    console.log(USAGE);
    return 0;
  }
  const root = getCareerOpsRoot();
  const cvPath = join(root, 'cv.md');
  if (!existsSync(cvPath)) {
    console.error('Error: cv.md not found in the data root; the skill check needs it.');
    return 1;
  }
  const { path: rulesFile, rules } = loadRules(root);
  const cvSkills = extractSkills(readFileSync(cvPath, 'utf-8'));
  const dryRun = hasFlag(args, '--dry-run');
  const source = hasFlag(args, '--source') ? flagValue(args, '--source') : null;
  const limit = hasFlag(args, '--limit') ? safeIntFlag(flagValue(args, '--limit'), null) : null;

  const db = await openJobsDb({ path: process.env.CAREER_OPS_JOBS_DB || jobsDbPath(root), dataRoot: root });
  try {
    const summary = runPrescore(db, { rules, cvSkills, source, limit, rescore: hasFlag(args, '--rescore'), dryRun });
    const shortlist = dryRun ? null : writeShortlist(db, root, { source });
    if (hasFlag(args, '--json')) {
      console.log(JSON.stringify({ rules: rulesFile, dryRun, ...summary, shortlist: shortlist?.path ?? null }, null, 2));
      return 0;
    }
    console.log(`Prescore (rules: ${rulesFile.replace(root + '/', '')}${dryRun ? ', dry run' : ''})`);
    console.log(`Jobs scored: ${summary.processed}`);
    for (const [flag, n] of Object.entries(summary.flagCounts).sort((a, b) => b[1] - a[1])) console.log(`  ${flag.padEnd(16)} ${n}`);
    if (dryRun) {
      for (const r of summary.results) console.log(`  #${r.id} ${r.score ?? '—'}  ${r.company} | ${r.title} — ${r.reason}`);
    }
    if (shortlist) console.log(`Shortlist: ${shortlist.rows.length} position(s) → ${shortlist.path.replace(root + '/', '')}`);
    return 0;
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
