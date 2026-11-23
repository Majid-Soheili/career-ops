// Platform-neutral scan loop over the job DB (fork-only, feature/linkedin-scan).
// Stub adapter: no browser, no LinkedIn request.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { openJobsDb, addKeyword, addLocation, enabledKeywords, enabledLocations, insertJob } from '../lib/jobs-db.mjs';
import { runSourceScan } from '../lib/jobs-scan.mjs';

const T0 = Date.parse('2026-11-19T10:00:00Z');
const DAY = 86400e3;
const quiet = () => {};

const card = (id, company, title, extra = {}) => ({
  sourceJobId: String(id), url: `https://www.linkedin.com/jobs/view/${id}/`, company, title, location: 'Berlin, Germany', postedAt: T0 - DAY, ...extra,
});

async function setup() {
  const db = await openJobsDb({ path: ':memory:', dataRoot: mkdtempSync(join(tmpdir(), 'jobs-scan-')) });
  addKeyword(db, { keyword: 'AI Engineer', priority: 10 });
  addKeyword(db, { keyword: 'LLM Engineer', priority: 20 });
  addLocation(db, { name: 'Germany', geoId: '101282230' });
  return db;
}

function stubAdapter(resultsByKeyword, { live = {} } = {}) {
  const reads = [];
  return {
    reads,
    search: async (kw) => resultsByKeyword[kw.keyword] || [],
    readJob: async (c) => {
      reads.push(c.sourceJobId);
      const l = live[c.sourceJobId] || 'active';
      return { live: l, jdText: l === 'expired' ? '' : `JD for ${c.title}`, workplace: 'Hybrid', applicants: '12 applicants' };
    },
  };
}

const run = (db, adapter, extra = {}) => runSourceScan({
  db, source: 'linkedin', adapter, keywords: enabledKeywords(db, 'linkedin'), locations: enabledLocations(db, 'linkedin'),
  clock: () => T0, log: quiet, ...extra,
});

test('new jobs are stored with their JD; nothing is opened twice; second run opens 0 pages', async () => {
  const db = await setup();
  const results = {
    'AI Engineer': [card(101, 'Acme GmbH', 'AI Engineer (m/w/d)'), card(102, 'Beta AG', 'ML Engineer')],
    'LLM Engineer': [card(101, 'Acme GmbH', 'AI Engineer (m/w/d)'), card(103, 'Gamma', 'LLM Engineer')],
  };
  const a1 = stubAdapter(results);
  const r1 = await run(db, a1);
  assert.deepEqual(a1.reads.sort(), ['101', '102', '103']);
  assert.equal(r1.inserted.length, 3);
  assert.equal(r1.distinct, 3);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jd').get().n, 3);
  // job 101 was found by both keywords
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM job_keywords jk JOIN jobs j ON j.id = jk.job_id WHERE j.source_job_id = '101'`).get().n, 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM keyword_runs').get().n, 2);

  const a2 = stubAdapter(results);
  const r2 = await run(db, a2);
  assert.equal(a2.reads.length, 0, 'second run opens no job page');
  assert.equal(r2.inserted.length, 0);
  assert.equal(r2.known, 3);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM runs').get().n, 2);
});

test('same company + title within a month is stored as a duplicate without opening its page', async () => {
  const db = await setup();
  const orig = insertJob(db, { source: 'stepstone', sourceJobId: 'S-1', url: 'https://www.stepstone.de/job/1', company: 'Acme', title: 'AI Engineer', postedAt: T0 - 5 * DAY, stage: 'new' }, { now: T0 - 5 * DAY });
  const a = stubAdapter({ 'AI Engineer': [card(201, 'ACME GmbH', 'AI Engineer (w/m/d)'), card(202, 'Acme', 'AI Engineer (all genders)')] });
  const r = await run(db, a);
  assert.equal(a.reads.length, 0);
  assert.equal(r.duplicates.length, 2);
  const rows = db.prepare(`SELECT stage, dup_of FROM jobs WHERE source = 'linkedin'`).all();
  assert.deepEqual(rows.map((x) => [x.stage, x.dup_of]), [['duplicate', orig], ['duplicate', orig]]);
});

test('two new cards with the same company + title in one run: the second is a duplicate of the first', async () => {
  const db = await setup();
  const a = stubAdapter({ 'AI Engineer': [card(301, 'Delta', 'AI Engineer'), card(302, 'Delta', 'AI Engineer (m/w/d)')] });
  const r = await run(db, a);
  assert.deepEqual(a.reads, ['301']);
  assert.equal(r.duplicates.length, 1);
  const first = db.prepare(`SELECT id FROM jobs WHERE source_job_id = '301'`).get().id;
  assert.equal(db.prepare(`SELECT dup_of FROM jobs WHERE source_job_id = '302'`).get().dup_of, first);
  // dry run catches it too, from memory
  const db2 = await setup();
  const a2 = stubAdapter({ 'AI Engineer': [card(301, 'Delta', 'AI Engineer'), card(302, 'Delta', 'AI Engineer (m/w/d)')] });
  const r2 = await run(db2, a2, { dryRun: true });
  assert.deepEqual(a2.reads, ['301']);
  assert.equal(r2.duplicates.length, 1);
});

test('gate, age filter, expired pages and the page cap', async () => {
  const db = await setup();
  const gate = { check: (c) => (c.sourceJobId === '401' ? 'seen' : c.sourceJobId === '402' ? 'title' : null) };
  const ageFilter = (postedAt) => postedAt > T0 - 30 * DAY;
  const a = stubAdapter({
    'AI Engineer': [
      card(401, 'A', 'AI Engineer'), card(402, 'B', 'Werkstudent'), card(403, 'C', 'AI Engineer', { postedAt: T0 - 60 * DAY }),
      card(404, 'D', 'AI Engineer'), card(405, 'E', 'AI Engineer'), card(406, 'F', 'AI Engineer'),
    ],
  }, { live: { 404: 'expired' } });
  const r = await run(db, a, { gate, ageFilter, maxDetails: 2 });
  assert.equal(r.skipped.seen.length, 1);
  assert.equal(r.skipped.title.length, 1);
  assert.equal(r.skipped.age.length, 1);
  assert.deepEqual(a.reads, ['404', '405']);
  assert.equal(r.expired.length, 1);
  assert.equal(r.deferred.length, 1, 'job 406 is over the page cap and not stored');
  assert.equal(db.prepare(`SELECT stage FROM jobs WHERE source_job_id = '404'`).get().stage, 'skipped');
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE source_job_id IN ('401','402','403','406')`).get().n, 0);
});

test('dry run writes nothing; a failing search is an error, not a crash', async () => {
  const db = await setup();
  const a = stubAdapter({ 'AI Engineer': [card(501, 'Acme', 'AI Engineer')] });
  a.search = async (kw) => {
    if (kw.keyword === 'LLM Engineer') throw new Error('page did not load');
    return [card(501, 'Acme', 'AI Engineer')];
  };
  const r = await run(db, a, { dryRun: true });
  assert.equal(r.inserted.length, 1);
  assert.equal(r.errors.length, 1);
  for (const t of ['jobs', 'jd', 'runs', 'keyword_runs', 'job_keywords']) {
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n, 0, `${t} is empty after a dry run`);
  }
});

test('a location the adapter cannot search is skipped and reported', async () => {
  const db = await setup();
  addLocation(db, { name: 'Atlantis' });
  const a = stubAdapter({ 'AI Engineer': [] });
  a.locationError = (loc) => (loc.geo_id ? null : 'no geoId');
  const r = await run(db, a);
  assert.equal(r.searches, 2);
  assert.deepEqual(r.errors.map((e) => e.location), ['Atlantis']);
});

test('a fatal adapter error (session ended) stops the run, keeps what was stored, records an error', async () => {
  const db = await setup();
  const lost = Object.assign(new Error('LinkedIn ended the session'), { fatal: true });
  const reads = [];
  const adapter = {
    search: async (kw) => (kw.keyword === 'AI Engineer' ? [card(301, 'A', 'AI Engineer'), card(302, 'B', 'ML Engineer'), card(303, 'C', 'Data Scientist')] : []),
    readJob: async (c) => {
      reads.push(c.sourceJobId);
      if (c.sourceJobId === '302') throw lost;
      return { live: 'active', jdText: `JD ${c.title}` };
    },
  };
  const r = await run(db, adapter);
  assert.deepEqual(reads, ['301', '302'], 'nothing opened after the session ended');
  assert.equal(r.inserted.length, 1);
  assert.equal(r.deferred.length, 2);
  assert.match(r.errors.map((e) => e.error).join(), /ended the session/);
  assert.match(db.prepare('SELECT errors FROM runs').get().errors, /ended the session/);

  // A fatal error during search stops the remaining searches too.
  const db2 = await setup();
  const searched = [];
  const r2 = await run(db2, { search: async (kw) => { searched.push(kw.keyword); throw lost; }, readJob: async () => ({}) });
  assert.deepEqual(searched, ['AI Engineer']);
  assert.equal(r2.errors.length, 1);
});

test('pages that never give a JD make the run incomplete (error recorded)', async () => {
  const db = await setup();
  const cards = [card(401, 'A', 'AI Engineer'), card(402, 'B', 'ML Engineer'), card(403, 'C', 'Data Scientist')];
  const r = await run(db, { search: async (kw) => (kw.keyword === 'AI Engineer' ? cards : []), readJob: async () => ({ live: 'active', jdText: '' }) });
  assert.equal(r.inserted.length, 3);
  assert.equal(r.noJd, 3);
  assert.match(r.errors.map((e) => e.error).join(), /no job description read from any of 3 pages/);
});

test('search only: new jobs stored without JD and without opening a page; duplicates still detected', async () => {
  const db = await setup();
  insertJob(db, { source: 'linkedin', sourceJobId: '900', url: 'https://www.linkedin.com/jobs/view/900/', company: 'Acme GmbH', title: 'AI Engineer', postedAt: T0 - 3 * DAY, stage: 'new' }, { now: T0 - 3 * DAY });
  const a = stubAdapter({ 'AI Engineer': [card(401, 'Acme GmbH', 'AI Engineer'), card(402, 'Beta AG', 'LLM Engineer')] });
  const r = await run(db, a, { searchOnly: true, runKind: 'search' });
  assert.equal(a.reads.length, 0, 'no job page opened');
  assert.equal(r.inserted.length, 1);
  assert.equal(r.duplicates.length, 1);
  assert.equal(r.pagesOpened, 0);
  const job = db.prepare(`SELECT * FROM jobs WHERE source_job_id = '402'`).get();
  assert.equal(job.stage, 'new');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM jd WHERE job_id = ?').get(job.id).n, 0);
  assert.equal(db.prepare('SELECT kind FROM runs').get().kind, 'search');
  assert.equal(r.errors.length, 0, 'no "no JD read" error in search-only mode');
});

test('skipSearch skips searches already done; a search stopped by a fatal error is recorded with its error', async () => {
  const db = await setup();
  const searched = [];
  const stopAt = Object.assign(new Error('page budget: 2 page(s) left'), { fatal: true, budget: true });
  const r = await run(db, {
    search: async (kw) => { searched.push(kw.keyword); if (kw.keyword === 'LLM Engineer') throw stopAt; return []; },
    readJob: async () => ({}),
  }, { searchOnly: true, runKind: 'search' });
  assert.deepEqual(searched, ['AI Engineer', 'LLM Engineer']);
  const rows = db.prepare('SELECT k.keyword, kr.error FROM keyword_runs kr JOIN keywords k ON k.id = kr.keyword_id ORDER BY k.keyword').all();
  assert.deepEqual(rows.map((x) => [x.keyword, x.error]), [['AI Engineer', null], ['LLM Engineer', 'page budget: 2 page(s) left']]);
  assert.equal(r.errors.length, 1);

  const again = [];
  const r2 = await run(db, { search: async (kw) => { again.push(kw.keyword); return []; }, readJob: async () => ({}) },
    { searchOnly: true, runKind: 'search', skipSearch: (kw) => kw.keyword === 'AI Engineer' });
  assert.deepEqual(again, ['LLM Engineer']);
  assert.equal(r2.searchesSkipped, 1);
});

test('search only: a stop after some searches still stores the jobs those searches found', async () => {
  const db = await setup();
  const stopAt = Object.assign(new Error('page budget: 0 page(s) left'), { fatal: true, budget: true });
  const r = await run(db, {
    search: async (kw) => {
      if (kw.keyword === 'LLM Engineer') throw stopAt;
      return [card(301, 'Acme GmbH', 'AI Engineer'), card(302, 'Beta AG', 'ML Engineer')];
    },
    readJob: async () => { throw new Error('search only must not open a job page'); },
  }, { searchOnly: true, runKind: 'search' });
  assert.equal(r.inserted.length, 2);
  assert.equal(r.deferred.length, 0);
  assert.equal(r.errors.length, 1);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE stage = 'new'`).get().n, 2);
});
