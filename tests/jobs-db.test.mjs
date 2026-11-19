// Job database (fork-only, feature/linkedin-scan): schema, dedup, keywords.
// In-memory DB or a temp dir only; never the real data/jobs/jobs.db.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  openJobsDb, migrate, SCHEMA_VERSION, getSource, companyNorm, titleNorm,
  findKnown, findDuplicate, insertJob, touchJob, promoteJob, skipJob, getJob, getJd,
  addKeyword, listKeywords, findKeyword, setKeywordEnabled, removeKeyword, enabledKeywords,
  addLocation, enabledLocations, seedFromConfig, startRun, recordKeywordRun, linkJobKeyword, jobStats,
} from '../lib/jobs-db.mjs';

const DAY = 86400e3;
const T0 = Date.parse('2026-11-19T10:00:00Z');

function tempRoot(lastRun) {
  const root = mkdtempSync(join(tmpdir(), 'jobs-db-'));
  if (lastRun !== undefined) {
    mkdirSync(join(root, 'data', '.linkedin'), { recursive: true });
    writeFileSync(join(root, 'data', '.linkedin', 'last-run.json'), JSON.stringify({ lastSuccessfulRunAt: lastRun }));
  }
  return root;
}

const memDb = (dataRoot) => openJobsDb({ path: ':memory:', dataRoot: dataRoot || tempRoot() });

function job(over = {}) {
  return {
    source: 'linkedin', sourceJobId: String(over.sourceJobId ?? Math.floor(Math.random() * 1e9) + 1e6),
    company: 'Acme GmbH', title: 'AI Engineer (m/w/d)', location: 'Berlin', stage: 'new',
    ...over,
    url: over.url || `https://www.linkedin.com/jobs/view/${over.sourceJobId ?? Math.floor(Math.random() * 1e9) + 1e6}/`,
  };
}

// ── schema ───────────────────────────────────────────────────────────

test('schema: created once, migration idempotent, linkedin source present', async () => {
  const root = tempRoot();
  const file = join(root, 'data', 'jobs', 'jobs.db');
  const db = await openJobsDb({ path: file, dataRoot: root });
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
  assert.equal(getSource(db, 'linkedin').needs_login, 1);
  migrate(db, { dataRoot: root }); // again: no error
  db.close();
  const again = await openJobsDb({ path: file, dataRoot: root });
  assert.equal(again.prepare('SELECT COUNT(*) AS n FROM sources').get().n, 1);
  again.close();
  rmSync(root, { recursive: true, force: true });
});

test('empty start: no jobs; LinkedIn window seeded from last-run.json', async () => {
  const db = await memDb(tempRoot('2026-11-14T21:22:30.013Z'));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n, 0);
  assert.equal(getSource(db, 'linkedin').last_run_at, '2026-11-14T21:22:30.013Z');
  const fresh = await memDb(tempRoot());
  assert.equal(getSource(fresh, 'linkedin').last_run_at, null);
  const broken = await memDb(tempRoot('not a date'));
  assert.equal(getSource(broken, 'linkedin').last_run_at, null);
});

// ── normalizers ──────────────────────────────────────────────────────

test('company and title keys', () => {
  for (const [a, b] of [
    ['Acme GmbH', 'ACME'], ['Acme GmbH & Co. KG', 'Acme'], ['Deutsche Bank AG', 'deutsche bank'],
    ['SAP SE', 'SAP'], ['N26', 'n26'],
  ]) assert.equal(companyNorm(a), companyNorm(b), `${a} ~ ${b}`);
  assert.notEqual(companyNorm('Acme'), companyNorm('Acme Labs Research'));

  for (const [a, b] of [
    ['AI Engineer (m/w/d)', 'AI Engineer'], ['AI Engineer (w/m/d)', 'ai engineer'],
    ['AI Engineer (f/m/x)', 'AI Engineer'], ['AI Engineer (all genders)', 'AI Engineer'],
    ['AI Engineer (gn*)', 'AI Engineer'], ['AI Engineer m/w/d', 'AI Engineer'],
    ['Senior AI-Engineer', 'senior ai engineer'], ['Data Scientist – NLP', 'data scientist nlp'],
  ]) assert.equal(titleNorm(a), titleNorm(b), `${a} ~ ${b}`);
  assert.equal(titleNorm('C# / .NET Developer'), 'c# net developer');
  assert.notEqual(titleNorm('Senior AI Engineer'), titleNorm('AI Engineer'));
});

// ── dedup ────────────────────────────────────────────────────────────

test('dedup: same company + title within 30 days is a duplicate, older is a new position', async () => {
  const db = await memDb();
  const orig = insertJob(db, job({ sourceJobId: '1001', postedAt: T0 - 40 * DAY }), { now: T0 });
  const card = { company: 'ACME', title: 'AI Engineer', postedAt: T0 };
  // existing posted 40 days before the card → not a duplicate
  assert.equal(findDuplicate(db, card, { today: T0 }), null);
  db.prepare('UPDATE jobs SET posted_at = ? WHERE id = ?').run('2026-11-09', orig);
  assert.equal(findDuplicate(db, card, { today: T0 }).id, orig);
  // window is configurable
  assert.equal(findDuplicate(db, card, { today: T0, days: 5 }), null);
  // different title → new
  assert.equal(findDuplicate(db, { ...card, title: 'Senior AI Engineer' }, { today: T0 }), null);
  // empty company or title is never a duplicate
  assert.equal(findDuplicate(db, { ...card, company: '' }, { today: T0 }), null);
});

test('dedup: any platform; missing dates fall back to first_seen / today', async () => {
  const db = await memDb();
  const orig = insertJob(db, job({ sourceJobId: '2001' }), { now: T0 - 10 * DAY }); // no posted_at
  const fromStepstone = { company: 'Acme', title: 'AI Engineer (all genders)' }; // no posted_at either
  assert.equal(findDuplicate(db, fromStepstone, { today: T0 }).id, orig);
  assert.equal(findDuplicate(db, fromStepstone, { today: T0 + 25 * DAY }), null);
});

test('dedup: a duplicate points at the original, never at another duplicate', async () => {
  const db = await memDb();
  const orig = insertJob(db, job({ sourceJobId: '3001', postedAt: T0 - 2 * DAY }), { now: T0 });
  const dup = insertJob(db, job({ sourceJobId: '3002', postedAt: T0 - DAY, stage: 'duplicate', dupOf: orig, dupReason: 'company+title+date' }), { now: T0 });
  assert.equal(findDuplicate(db, { company: 'Acme', title: 'AI Engineer', postedAt: T0 }, { today: T0 }).id, orig);
  assert.equal(getJob(db, dup).dup_of, orig);
});

test('known: same platform id or same URL', async () => {
  const db = await memDb();
  const id = insertJob(db, job({ sourceJobId: '4001', url: 'https://www.linkedin.com/jobs/view/4001/' }), { now: T0 });
  assert.equal(findKnown(db, { source: 'linkedin', sourceJobId: '4001', url: 'x' }).id, id);
  assert.equal(findKnown(db, { source: 'other', sourceJobId: 'zz', url: 'https://www.linkedin.com/jobs/view/4001' }).id, id);
  assert.equal(findKnown(db, { source: 'linkedin', sourceJobId: '4002', url: 'https://www.linkedin.com/jobs/view/4002/' }), null);
  assert.throws(() => insertJob(db, job({ sourceJobId: '4001' })), /UNIQUE/);
  touchJob(db, id, { now: T0 + DAY });
  assert.equal(getJob(db, id).last_seen, new Date(T0 + DAY).toISOString());
});

test('insert stores the JD; promote clears a duplicate mark once; skip records a reason', async () => {
  const db = await memDb();
  const id = insertJob(db, job({ sourceJobId: '5001', jdText: 'We build agents.', live: 'active' }), { now: T0 });
  assert.equal(getJd(db, id).text, 'We build agents.');
  assert.equal(getJob(db, id).live_checked_at, new Date(T0).toISOString());
  const dup = insertJob(db, job({ sourceJobId: '5002', stage: 'duplicate', dupOf: id }), { now: T0 });
  const first = promoteJob(db, dup, { now: T0 });
  assert.equal(first.alreadyPromoted, false);
  assert.equal(first.job.stage, 'new');
  assert.equal(first.job.dup_of, null);
  assert.equal(promoteJob(db, dup).alreadyPromoted, true);
  assert.equal(promoteJob(db, 999).job, null);
  assert.equal(skipJob(db, id, 'not my field'), true);
  assert.equal(getJob(db, id).skip_reason, 'not my field');
  const stats = jobStats(db);
  assert.equal(stats.total, 2);
  assert.equal(stats.promoted, 1);
});

// ── keywords / locations ─────────────────────────────────────────────

test('keywords: case-insensitive unique (also for shared NULL source), enable/disable, priority order', async () => {
  const db = await memDb();
  assert.equal(addKeyword(db, { keyword: 'AI Engineer', priority: 20 }).added, true);
  assert.equal(addKeyword(db, { keyword: 'ai  engineer' }).added, false);
  assert.equal(addKeyword(db, { keyword: 'AI Engineer', source: 'linkedin' }).added, true); // per-source row is separate
  const { id: ds } = addKeyword(db, { keyword: 'Data Scientist', priority: 10 });
  assert.deepEqual(enabledKeywords(db, 'linkedin').map((k) => k.keyword), ['Data Scientist', 'AI Engineer', 'AI Engineer']);
  setKeywordEnabled(db, ds, false);
  assert.deepEqual(enabledKeywords(db, 'linkedin').map((k) => k.keyword), ['AI Engineer', 'AI Engineer']);
  assert.equal(enabledKeywords(db, 'linkedin', { max: 1 }).length, 1);
  assert.throws(() => findKeyword(db, 'ai engineer'), /use the id/);
  assert.equal(findKeyword(db, String(ds)).keyword, 'Data Scientist');
  assert.equal(listKeywords(db).length, 3);
});

test('keywords: remove refuses when the keyword has history', async () => {
  const db = await memDb();
  const { id } = addKeyword(db, { keyword: 'LLMOps' });
  const { id: loc } = addLocation(db, { name: 'Germany', geoId: '101282230' });
  const run = startRun(db, { source: 'linkedin' });
  recordKeywordRun(db, { runId: run, keywordId: id, locationId: loc, cards: 3 });
  assert.equal(removeKeyword(db, id).removed, false);
  const { id: other } = addKeyword(db, { keyword: 'Unused' });
  assert.equal(removeKeyword(db, other).removed, true);
  const jobId = insertJob(db, job({ sourceJobId: '6001' }));
  linkJobKeyword(db, jobId, id);
  linkJobKeyword(db, jobId, id); // once only
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM job_keywords').get().n, 1);
});

test('seed: copies config once; second run adds nothing', async () => {
  const db = await memDb();
  const cfg = {
    keywordSource: 'config/profile.yml archetypes',
    keywords: ['AI Engineer', 'LLM Engineer', 'Data Scientist'],
    locations: [{ name: 'Germany', geoId: '101282230', distanceKm: null }],
  };
  const first = seedFromConfig(db, cfg);
  assert.deepEqual(first.keywordsAdded, cfg.keywords);
  assert.deepEqual(first.locationsAdded, ['Germany']);
  const second = seedFromConfig(db, cfg);
  assert.equal(second.keywordsAdded.length, 0);
  assert.equal(second.locationsAdded.length, 0);
  assert.deepEqual(enabledKeywords(db, 'linkedin').map((k) => k.keyword), cfg.keywords);
  assert.equal(enabledKeywords(db, 'linkedin')[0].origin, 'seed:profile');
  assert.equal(enabledLocations(db, 'linkedin')[0].geo_id, '101282230');
});
