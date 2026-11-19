#!/usr/bin/env node

/**
 * jobs-db.mjs — command line for the job database (data/jobs/jobs.db).
 *
 * Fork-only (branch feature/linkedin-scan). Static, zero tokens. The database
 * holds every job a scanner fetched (with its JD), the duplicate marks, and
 * the search keywords and locations. Design: .claude/plans/linkedin-static-funnel.md.
 *
 * A job reaches evaluation only through `promote`: that writes its JD to
 * jds/ and its line to data/pipeline.md. Scans never write pipeline.md.
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { getCareerOpsRoot, getProfilePath } from './path-resolver.mjs';
import { isMainModule } from './lib/is-main-module.mjs';
import { loadYaml } from './lib/yaml-document.mjs';
import {
  openJobsDb, jobsDbPath, jobStats, listJobs, getJob, getJd, promoteJob, unpromoteJob, skipJob,
  liveCheckReusable, setLive, LIVE_REUSE_HOURS, jobEligibility, markEvaluated,
  addKeyword, listKeywords, findKeyword, setKeywordEnabled, removeKeyword,
  addLocation, listLocations, findLocation, setLocationEnabled, seedFromConfig,
  shortlistRows, latestScanStart, keywordStats,
} from './lib/jobs-db.mjs';
import { writeShortlist } from './lib/shortlist.mjs';
import { jdRelativePath, formatJdFile, pipelineNote } from './lib/linkedin-search.mjs';

const USAGE = `Usage: node jobs-db.mjs <command> [options]

Jobs
  stats [--source S]                      counts per source and stage
  show <id> [--json]                      one job: row, JD start, screens
  shortlist [--min-score N] [--new] [--eligible] [--source S] [--json]
                                          ranked positions (not duplicate / skipped / evaluated);
                                          --eligible: only those full evaluation accepts;
                                          also rewrites data/jobs/shortlist.md
  promote <id> [<id>…]                    send to evaluation: write jds/ file + data/pipeline.md line
                                          only eligible jobs (screened, not German required, not an
                                          agency; --force overrides); LinkedIn jobs get a live check
                                          first (reused if < 48 h); closed → skipped; --no-check
                                          promotes unconfirmed (also undoes a duplicate or skip mark)
  mark-evaluated <id> --report N [--score X]
                                          full evaluation saved: stage evaluated, report, score
  skip <id> --reason "…"                  never screen or evaluate this job
  export --tsv [--source S]               all jobs as TSV on stdout

Keywords (searched by every scanner; --source limits one to a platform)
  keywords list [--source S]
  keywords add "<text>" [--source S] [--priority N] [--note "…"]
  keywords enable|disable|remove <id|text>
  keywords stats [--since 30d]            per keyword: searches, new jobs, duplicates, screen flags
  keywords seed                           copy today's keywords + locations from portals.yml / profile (once)
  keywords import <file>                  one keyword per line (# comments ok)
  keywords export                         enabled keywords, one per line

Locations
  locations list [--source S]
  locations add "<name>" [--geo-id N] [--distance-km N] [--source S]
  locations enable|disable <id|name>

Database: data/jobs/jobs.db under the career-ops data root.`;

// ── tiny arg parser: positionals + --flag value / --flag ──

const VALUE_FLAGS = new Set(['--source', '--priority', '--note', '--reason', '--geo-id', '--distance-km', '--min-score', '--since', '--report', '--score']);
const BOOL_FLAGS = new Set(['--json', '--tsv', '--new', '--no-check', '--force', '--eligible', '--help', '-h']);

export function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (VALUE_FLAGS.has(a)) {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} needs a value`);
      flags[a.slice(2)] = v;
      i++;
    } else if (BOOL_FLAGS.has(a)) {
      flags[a.replace(/^-+/, '')] = true;
    } else if (a.startsWith('-')) {
      throw new UsageError(`unknown flag ${a}`);
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

class UsageError extends Error {}

const out = (s = '') => process.stdout.write(s + '\n');

// ── promote: the only path from the DB into data/pipeline.md ──

function jdFileFor(job) {
  return job.source === 'linkedin' ? jdRelativePath(job.source_job_id) : `jds/${job.source}-${job.source_job_id}.md`;
}

async function writePromotion(root, db, job, { checkedAt = null } = {}) {
  const jd = getJd(db, job.id);
  const offer = {
    url: job.url,
    company: job.company || '',
    title: job.title || '',
    location: job.location || '',
    workplaceType: job.workplace || '',
    applicants: job.applicants || '',
    postedAt: job.posted_at ? Date.parse(job.posted_at) : undefined,
    source: job.source,
  };
  if (jd?.text) {
    const rel = jdFileFor(job);
    const file = join(root, rel);
    mkdirSync(dirname(file), { recursive: true });
    let body = formatJdFile(offer, jd.text, jd.fetched_at.slice(0, 10));
    if (job.source !== 'linkedin') body = body.replace('**Source:** LinkedIn (scan-linkedin.mjs, logged-in session)', `**Source:** ${job.source} (jobs.db #${job.id})`);
    writeFileSync(file, body);
    offer.note = job.source === 'linkedin' ? pipelineNote(job.source_job_id, { checkedAt }) : `jd local:${rel}`;
  }
  const { appendToPipeline } = await import('./scan.mjs');
  await appendToPipeline([offer]);
}

/**
 * Promote jobs, with the live check done here instead of by the evaluating
 * agent (plan, phase 3). A LinkedIn job whose stored verdict is `active` and
 * younger than LIVE_REUSE_HOURS is promoted without a page; the rest are
 * checked in one browser session (no model). active → promoted with
 * "LinkedIn live check {date}" in the pipeline note; expired → skipped and
 * recorded in scan-history, not promoted; uncertain → not promoted (try again
 * later, or --no-check). Returns the number of jobs not promoted.
 *
 * @param {object} opts
 * @param {(urls: string[]) => Promise<{url, result, code?, reason?}[]>} [opts.checkLive]
 * @param {(verdicts: object[]) => Promise<number>} [opts.recordExpired]
 */
export async function promoteJobs(db, root, ids, { noCheck = false, force = false, now = () => Date.now(), log = out, checkLive, recordExpired } = {}) {
  let failed = 0;
  const todo = [];
  for (const id of ids) {
    const job = getJob(db, id);
    if (!job) { log(`#${id}: no such job`); failed++; continue; }
    if (job.promoted_at) { log(`#${id}: already promoted (${job.promoted_at.slice(0, 10)}), nothing written`); continue; }
    // Gate (plan decision 21): full evaluation only for screened jobs that are not German required / agency.
    const gate = jobEligibility(db, job.id);
    if (!gate.eligible && !force) {
      log(`#${id}: not eligible — ${gate.reason}${gate.quote ? `: "${gate.quote}"` : ''}. Not promoted (--force to promote anyway)`);
      failed++;
      continue;
    }
    todo.push(job);
  }

  const checkedAt = new Map();
  const toCheck = [];
  for (const job of todo) {
    if (job.source !== 'linkedin' || noCheck) continue;
    if (liveCheckReusable(job, { now: now() })) checkedAt.set(job.id, job.live_checked_at);
    else toCheck.push(job);
  }
  const blocked = new Set();
  if (toCheck.length) {
    log(`Live check: ${toCheck.length} job(s) on LinkedIn (no model; checks younger than ${LIVE_REUSE_HOURS} h are reused)…`);
    if (!checkLive) checkLive = async (urls) => (await import('./scan-linkedin.mjs')).checkLinkedinJobs(urls);
    let verdicts;
    try {
      verdicts = await checkLive(toCheck.map((j) => j.url));
    } catch (err) {
      verdicts = toCheck.map((j) => ({ url: j.url, result: 'uncertain', reason: err.message }));
    }
    const expired = [];
    for (const [i, job] of toCheck.entries()) {
      const v = verdicts[i] || { result: 'uncertain', reason: 'no answer' };
      setLive(db, job.id, v.result, { now: now() });
      if (v.result === 'active') { checkedAt.set(job.id, new Date(now()).toISOString()); continue; }
      blocked.add(job.id);
      failed++;
      if (v.result === 'expired') {
        skipJob(db, job.id, 'expired');
        expired.push({ url: job.url, result: 'expired' });
        log(`#${job.id}: closed on LinkedIn (${v.reason || v.code || 'expired'}) — skipped, not promoted`);
      } else {
        log(`#${job.id}: live check uncertain (${v.reason || v.code || 'unknown'}) — not promoted; try again later, or --no-check to promote it unconfirmed`);
      }
    }
    if (expired.length) {
      if (!recordExpired) recordExpired = async (v) => (await import('./check-liveness.mjs')).recordExpiredVerdicts(v);
      try { await recordExpired(expired); } catch { /* scan-history is a convenience here */ }
    }
  }

  for (const job of todo) {
    if (blocked.has(job.id)) continue;
    promoteJob(db, job.id, { now: now() });
    try {
      await writePromotion(root, db, job, { checkedAt: checkedAt.get(job.id) || null });
      const live = checkedAt.has(job.id) ? `, live ${checkedAt.get(job.id).slice(0, 10)}` : job.source === 'linkedin' ? ', live check skipped' : '';
      log(`#${job.id}: promoted — ${job.company} | ${job.title}${getJd(db, job.id) ? ` (JD in ${jdFileFor(job)})` : ' (no JD stored)'}${live}`);
    } catch (err) {
      unpromoteJob(db, job.id);
      log(`#${job.id}: FAILED to write the pipeline line: ${err.message}`);
      failed++;
    }
  }
  return failed;
}

// ── commands ──

function printJobLine(j) {
  return `#${j.id} [${j.source}] ${j.stage}${j.dup_of ? ` (dup of #${j.dup_of})` : ''}${j.promoted_at ? ' promoted' : ''} — ${j.company || '?'} | ${j.title || '?'} | ${j.location || ''}`;
}

const TSV_COLUMNS = ['id', 'source', 'source_job_id', 'stage', 'dup_of', 'company', 'title', 'location', 'workplace', 'posted_at', 'first_seen', 'live', 'promoted_at', 'report', 'eval_score', 'url'];
const tsvCell = (v) => String(v ?? '').replace(/[\t\r\n]+/g, ' ');

async function cmdJobs(cmd, pos, flags, { db, root }) {
  switch (cmd) {
    case 'stats': {
      const s = jobStats(db, { source: flags.source || null });
      out(`Jobs: ${s.total} (with JD: ${s.withJd}, promoted: ${s.promoted})`);
      for (const r of s.byStage) out(`  ${r.source.padEnd(10)} ${r.stage.padEnd(10)} ${r.n}`);
      for (const src of db.prepare('SELECT * FROM sources ORDER BY name').all()) {
        out(`Source ${src.name}: last run ${src.last_run_at || 'never'}${src.enabled ? '' : ' (disabled)'}`);
      }
      const kw = db.prepare('SELECT COUNT(*) AS n, SUM(enabled) AS on_ FROM keywords').get();
      out(`Keywords: ${kw.on_ || 0} enabled of ${kw.n}`);
      return 0;
    }
    case 'show': {
      const job = getJob(db, pos[0]);
      if (!job) throw new UsageError(`no job #${pos[0]}`);
      const jd = getJd(db, job.id);
      const screens = db.prepare('SELECT * FROM screens WHERE job_id = ? ORDER BY id').all(job.id);
      const keywords = db.prepare('SELECT k.keyword FROM job_keywords jk JOIN keywords k ON k.id = jk.keyword_id WHERE jk.job_id = ?').all(job.id).map((r) => r.keyword);
      if (flags.json) {
        out(JSON.stringify({ job, keywords, eligibility: jobEligibility(db, job.id), screens, jd: jd?.text ?? null }, null, 2));
        return 0;
      }
      out(printJobLine(job));
      out(`  url: ${job.url}`);
      out(`  posted: ${job.posted_at || '?'} · first seen: ${job.first_seen} · live: ${job.live || '?'}${job.live_checked_at ? ` (${job.live_checked_at})` : ''}`);
      if (job.workplace || job.applicants) out(`  ${[job.workplace, job.applicants].filter(Boolean).join(' · ')}`);
      if (job.company_industry || job.company_size) out(`  company: ${[job.company_industry, job.company_size && `${job.company_size} employees`].filter(Boolean).join(' · ')}`);
      if (keywords.length) out(`  found by: ${keywords.join(', ')}`);
      if (job.skip_reason) out(`  skipped: ${job.skip_reason}`);
      if (job.report) out(`  evaluated: report ${job.report}${job.eval_score != null ? ` · ${job.eval_score}/5` : ''} (${String(job.eval_at || '').slice(0, 10)})`);
      else {
        const gate = jobEligibility(db, job.id);
        out(`  full evaluation: ${gate.eligible ? 'eligible' : `not eligible — ${gate.reason}${gate.quote ? `: "${gate.quote}"` : ''}`}`);
      }
      // Latest Haiku screen only; older rows (and the removed L1 prescore) stay in --json.
      const latest = screens.filter((s) => s.level === 'haiku').pop();
      if (latest) out(`  screen: ${latest.verdict ? latest.verdict.replace(/_/g, ' ') : `${latest.score}/5`}${latest.reason ? ` · ${latest.reason}` : ''}`);
      else out('  screen: not screened yet');
      out(jd ? `\n${jd.text.slice(0, 600)}${jd.text.length > 600 ? '\n…' : ''}` : '\n(no JD stored)');
      return 0;
    }
    case 'shortlist': {
      const minScore = flags['min-score'] != null ? Number(flags['min-score']) : null;
      if (minScore != null && !Number.isFinite(minScore)) throw new UsageError('--min-score must be a number');
      const source = flags.source || null;
      const newSince = latestScanStart(db, { source });
      const { path } = writeShortlist(db, root, { source });
      const rows = shortlistRows(db, { source, minScore, onlyNewSince: flags.new ? (newSince || '9999') : null, eligibleOnly: !!flags.eligible });
      if (flags.json) {
        out(JSON.stringify(rows.map((r, i) => ({
          n: i + 1, id: r.id, source: r.source, company: r.company, title: r.title, location: r.location, url: r.url,
          industry: r.company_industry || null, size: r.company_size || null,
          score: r.screen_score, flags: r.screen_flags, reason: r.screen_reason, stage: r.stage, new: !!(newSince && r.first_seen >= newSince),
          eligible: r.eligible, ineligible_reason: r.ineligible_reason || null, promoted: !!r.promoted_at,
        })), null, 2));
        return 0;
      }
      if (!rows.length) out('No positions match.');
      rows.forEach((r, i) => {
        const isNew = newSince && r.first_seen >= newSince ? ' 🆕' : '';
        const f = (r.screen_flags || []).length ? `  [${r.screen_flags.join(', ')}]` : '';
        out(`${String(i + 1).padStart(3)}. #${r.id}${isNew}  ${r.screen_score ?? '—'}  ${r.company}${r.company_industry ? ` (${r.company_industry}${r.company_size ? `, ${r.company_size}` : ''})` : ''} | ${r.title}${f}`);
      });
      out(`\n${rows.length} position(s). Table: ${path.replace(root + '/', '')}`);
      return 0;
    }
    case 'promote': {
      if (!pos.length) throw new UsageError('promote needs at least one job id');
      const failed = await promoteJobs(db, root, pos, { noCheck: !!flags['no-check'], force: !!flags.force });
      return failed ? 1 : 0;
    }
    case 'mark-evaluated': {
      if (pos.length !== 1) throw new UsageError('mark-evaluated needs one job id');
      const report = flags.report;
      if (!report || !/^\d+$/.test(report)) throw new UsageError('mark-evaluated needs --report N (the report number)');
      let score = null;
      if (flags.score != null) {
        score = Number(String(flags.score).replace(/\/5$/, ''));
        if (!Number.isFinite(score) || score < 0 || score > 5) throw new UsageError('--score must be a number from 0 to 5');
      }
      const job = getJob(db, pos[0]);
      if (!job) { out(`#${pos[0]}: no such job`); return 1; }
      markEvaluated(db, job.id, { report: report.padStart(3, '0'), score });
      out(`#${job.id}: evaluated — report ${report.padStart(3, '0')}${score != null ? `, ${score}/5` : ''} — ${job.company} | ${job.title}`);
      return 0;
    }
    case 'skip': {
      if (!pos[0]) throw new UsageError('skip needs a job id');
      if (!flags.reason) throw new UsageError('skip needs --reason "…"');
      if (!skipJob(db, pos[0], flags.reason)) throw new UsageError(`no job #${pos[0]}`);
      out(`#${pos[0]}: skipped (${flags.reason})`);
      return 0;
    }
    case 'export': {
      if (!flags.tsv) throw new UsageError('export needs --tsv');
      out(TSV_COLUMNS.join('\t'));
      for (const j of listJobs(db, { source: flags.source || null })) out(TSV_COLUMNS.map((c) => tsvCell(j[c])).join('\t'));
      return 0;
    }
    default:
      throw new UsageError(`unknown command "${cmd}"`);
  }
}

function readYaml(path) {
  return existsSync(path) ? loadYaml(readFileSync(path, 'utf-8')) || {} : {};
}

async function cmdKeywords(sub, pos, flags, { db }) {
  const source = flags.source || null;
  const one = () => {
    if (!pos[0]) throw new UsageError(`keywords ${sub} needs an id or the keyword text`);
    const k = findKeyword(db, pos.join(' '));
    if (!k) throw new UsageError(`no keyword "${pos.join(' ')}"`);
    return k;
  };
  switch (sub || 'list') {
    case 'list': {
      const rows = listKeywords(db, { source });
      if (!rows.length) out('No keywords yet. Run `node jobs-db.mjs keywords seed` or `keywords add "…"`.');
      for (const k of rows) out(`${String(k.id).padStart(3)}  ${k.enabled ? 'on ' : 'off'}  p${String(k.priority).padEnd(4)} ${k.keyword}${k.source ? `  [${k.source}]` : ''}${k.origin ? `  (${k.origin})` : ''}${k.note ? `  — ${k.note}` : ''}`);
      return 0;
    }
    case 'add': {
      const text = pos.join(' ');
      const priority = flags.priority != null ? Number.parseInt(flags.priority, 10) : 100;
      if (!Number.isInteger(priority)) throw new UsageError('--priority must be a whole number');
      const { id, added } = addKeyword(db, { keyword: text, source, priority, note: flags.note || null, origin: 'user' });
      out(added ? `added keyword #${id}: ${text}` : `keyword already exists (#${id})`);
      return 0;
    }
    case 'enable':
    case 'disable': {
      const k = one();
      setKeywordEnabled(db, k.id, sub === 'enable');
      out(`keyword #${k.id} "${k.keyword}" ${sub}d`);
      return 0;
    }
    case 'remove': {
      const k = one();
      const r = removeKeyword(db, k.id);
      out(r.removed ? `removed keyword #${k.id} "${k.keyword}"` : `kept keyword #${k.id}: ${r.reason}`);
      return r.removed ? 0 : 1;
    }
    case 'stats': {
      let sinceIso = null;
      if (flags.since) {
        const m = String(flags.since).match(/^(\d+)d$/);
        if (!m) throw new UsageError('--since takes days, e.g. 30d');
        sinceIso = new Date(Date.now() - Number(m[1]) * 86400e3).toISOString();
      }
      const rows = keywordStats(db, { sinceIso });
      if (flags.json) { out(JSON.stringify(rows, null, 2)); return 0; }
      out('  id  on   searches  cards  new  dup  filtered | jobs  screened  avg  DE-req  agency  keyword');
      for (const k of rows) {
        out(`${String(k.id).padStart(4)}  ${k.enabled ? 'on ' : 'off'}  ${String(k.searches).padStart(8)}  ${String(k.cards).padStart(5)}  ${String(k.newJobs).padStart(3)}  ${String(k.duplicates).padStart(3)}  ${String(k.filtered).padStart(8)} | ${String(k.jobs).padStart(4)}  ${String(k.screened).padStart(8)}  ${String(k.avgScore ?? '—').padStart(3)}  ${String(k.germanRequired).padStart(6)}  ${String(k.agency).padStart(6)}  ${k.keyword}`);
      }
      out('\nnew = jobs this keyword found first; jobs = all jobs it found (also ones another keyword found first).');
      return 0;
    }
    case 'seed': {
      const { PORTALS_PATH } = await import('./scan.mjs');
      const { resolveLinkedinConfig } = await import('./lib/linkedin-search.mjs');
      const portals = readYaml(PORTALS_PATH);
      // The seed copies every keyword; max_keywords stays a per-run cap in the scan.
      const uncapped = { ...portals, linkedin_search: { ...(portals.linkedin_search || {}), max_keywords: 1000 } };
      const cfg = resolveLinkedinConfig(uncapped, readYaml(getProfilePath()));
      const r = seedFromConfig(db, cfg);
      out(`Keywords from ${cfg.keywordSource}: ${r.keywordsAdded.length} added${r.keywordsKept.length ? `, ${r.keywordsKept.length} already there` : ''}`);
      for (const k of r.keywordsAdded) out(`  + ${k}`);
      out(`Locations: ${r.locationsAdded.length} added${r.locationsKept.length ? `, ${r.locationsKept.length} already there` : ''}`);
      for (const l of r.locationsAdded) out(`  + ${l}`);
      if (!cfg.keywords.length) out('No keywords found in portals.yml linkedin_search.keywords or config/profile.yml archetypes. Add some with `keywords add`.');
      return 0;
    }
    case 'import': {
      if (!pos[0]) throw new UsageError('keywords import needs a file');
      const lines = readFileSync(pos[0], 'utf-8').split('\n').map((l) => l.replace(/#.*/, '').trim()).filter(Boolean);
      let added = 0;
      for (const line of lines) if (addKeyword(db, { keyword: line, source, origin: 'import' }).added) added++;
      out(`imported ${added} new keyword(s), ${lines.length - added} already there`);
      return 0;
    }
    case 'export': {
      for (const k of listKeywords(db, { source })) if (k.enabled) out(k.keyword);
      return 0;
    }
    default:
      throw new UsageError(`unknown keywords command "${sub}"`);
  }
}

function cmdLocations(sub, pos, flags, { db }) {
  const source = flags.source || null;
  switch (sub || 'list') {
    case 'list': {
      const rows = listLocations(db, { source });
      if (!rows.length) out('No locations yet. Run `node jobs-db.mjs keywords seed` or `locations add "…"`.');
      for (const l of rows) out(`${String(l.id).padStart(3)}  ${l.enabled ? 'on ' : 'off'}  ${l.name}${l.geo_id ? `  geoId ${l.geo_id}` : ''}${l.distance_km != null ? `  ${l.distance_km} km` : ''}${l.source ? `  [${l.source}]` : ''}`);
      return 0;
    }
    case 'add': {
      const name = pos.join(' ');
      if (flags['geo-id'] && !/^\d+$/.test(flags['geo-id'])) throw new UsageError('--geo-id must be digits');
      const { id, added } = addLocation(db, { name, source, geoId: flags['geo-id'] || null, distanceKm: flags['distance-km'] ?? null });
      out(added ? `added location #${id}: ${name}` : `location already exists (#${id})`);
      return 0;
    }
    case 'enable':
    case 'disable': {
      const l = findLocation(db, pos.join(' '));
      if (!l) throw new UsageError(`no location "${pos.join(' ')}"`);
      setLocationEnabled(db, l.id, sub === 'enable');
      out(`location #${l.id} "${l.name}" ${sub}d`);
      return 0;
    }
    default:
      throw new UsageError(`unknown locations command "${sub}"`);
  }
}

export async function main(argv = process.argv.slice(2)) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    console.error(`Error: ${err.message}\n\n${USAGE}`);
    return 2;
  }
  const { pos, flags } = parsed;
  if (flags.help || flags.h || !pos.length) {
    out(USAGE);
    return flags.help || flags.h ? 0 : 2;
  }
  const root = getCareerOpsRoot();
  const db = await openJobsDb({ path: process.env.CAREER_OPS_JOBS_DB || jobsDbPath(root), dataRoot: root });
  try {
    const [cmd, ...rest] = pos;
    if (cmd === 'keywords') return await cmdKeywords(rest[0], rest.slice(1), flags, { db, root });
    if (cmd === 'locations') return cmdLocations(rest[0], rest.slice(1), flags, { db, root });
    return await cmdJobs(cmd, rest, flags, { db, root });
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`Error: ${err.message}`);
      return 2;
    }
    throw err;
  } finally {
    db.close();
  }
}

if (isMainModule(import.meta.url)) {
  main().then((code) => { process.exitCode = code ?? 0; }, (err) => {
    console.error('Fatal:', err.message);
    process.exitCode = 1;
  });
}
