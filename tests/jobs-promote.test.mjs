// Phase 3: the live check runs in `promote`, not in the evaluating agent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { openJobsDb, jobsDbPath, insertJob, getJob, liveCheckReusable, setLive, findJobByUrl } from '../lib/jobs-db.mjs';

process.env.CAREER_OPS_ROOT = mkdtempSync(join(tmpdir(), 'career-ops-promote-'));
const ROOT = process.env.CAREER_OPS_ROOT;
const { promoteJobs } = await import('../jobs-db.mjs');

const H = 3600_000;
const NOW = Date.parse('2026-11-19T12:00:00Z');
let n = 0;
function screen(db, id, { flags = [], details = {}, verdict = null } = {}) {
  db.prepare(`INSERT INTO screens (job_id, level, score, verdict, flags, details, created_at) VALUES (?, 'haiku', 3.5, ?, ?, ?, ?)`)
    .run(id, verdict, JSON.stringify(flags), JSON.stringify(details), new Date(NOW - H).toISOString());
}
function add(db, over = {}, scr = {}) {
  n++;
  const id = insertJob(db, {
    source: 'linkedin', sourceJobId: String(4400000000 + n), url: `https://www.linkedin.com/jobs/view/${4400000000 + n}/`,
    company: `Co ${n}`, title: `AI Engineer ${n}`, location: 'Berlin', stage: 'screened', live: 'active', jdText: 'Python and LLM agents.',
    ...over,
  }, { now: over.at ?? NOW - 2 * H });
  if (scr !== null) screen(db, id, scr);
  return id;
}

test('liveCheckReusable: active and younger than 48 h only', () => {
  const at = new Date(NOW - 10 * H).toISOString();
  assert.equal(liveCheckReusable({ live: 'active', live_checked_at: at }, { now: NOW }), true);
  assert.equal(liveCheckReusable({ live: 'active', live_checked_at: new Date(NOW - 49 * H).toISOString() }, { now: NOW }), false);
  assert.equal(liveCheckReusable({ live: 'uncertain', live_checked_at: at }, { now: NOW }), false);
  assert.equal(liveCheckReusable({ live: 'active', live_checked_at: null }, { now: NOW }), false);
});

test('promote: recent check reused (no page); old ones checked once; expired skipped; uncertain held', async () => {
  const db = await openJobsDb({ path: jobsDbPath(ROOT), dataRoot: ROOT });
  const fresh = add(db);                                   // checked 2 h ago → reused
  const stale = add(db, { at: NOW - 72 * H });             // 3 days → check → active
  const closed = add(db, { at: NOW - 72 * H });            // → expired
  const unsure = add(db, { at: NOW - 72 * H });            // → uncertain
  const asked = [];
  const verdict = { [getJob(db, stale).url]: 'active', [getJob(db, closed).url]: 'expired', [getJob(db, unsure).url]: 'uncertain' };
  const recorded = [];
  const lines = [];
  const failed = await promoteJobs(db, ROOT, [fresh, stale, closed, unsure], {
    now: () => NOW, log: (l) => lines.push(l),
    checkLive: async (urls) => { asked.push(...urls); return urls.map((url) => ({ url, result: verdict[url], reason: 'stub' })); },
    recordExpired: async (v) => { recorded.push(...v); return v.length; },
  });
  assert.equal(failed, 2);
  assert.deepEqual(asked, [getJob(db, stale).url, getJob(db, closed).url, getJob(db, unsure).url], 'one batch, fresh job not re-checked');
  assert.ok(getJob(db, fresh).promoted_at && getJob(db, stale).promoted_at);
  assert.equal(getJob(db, closed).promoted_at, null);
  assert.equal(getJob(db, closed).stage, 'skipped');
  assert.equal(getJob(db, closed).skip_reason, 'expired');
  assert.deepEqual(recorded.map((r) => r.url), [getJob(db, closed).url]);
  assert.equal(getJob(db, unsure).promoted_at, null);
  assert.equal(getJob(db, unsure).live, 'uncertain');
  assert.equal(getJob(db, stale).live_checked_at, new Date(NOW).toISOString());
  const pipeline = readFileSync(join(ROOT, 'data', 'pipeline.md'), 'utf-8');
  assert.match(pipeline, new RegExp(`linkedin-${getJob(db, fresh).source_job_id}\\.md; LinkedIn live check 2026-11-19`));
  assert.match(pipeline, new RegExp(`linkedin-${getJob(db, stale).source_job_id}\\.md; LinkedIn live check 2026-11-19`));
  assert.doesNotMatch(pipeline, new RegExp(getJob(db, closed).source_job_id));
  assert.ok(lines.some((l) => /closed on LinkedIn/.test(l)) && lines.some((l) => /--no-check/.test(l)));
  db.close();
});

test('promote --no-check: no page, old note so the evaluation confirms', async () => {
  const db = await openJobsDb({ path: jobsDbPath(ROOT), dataRoot: ROOT });
  const id = add(db, { at: NOW - 72 * H });
  const failed = await promoteJobs(db, ROOT, [id], {
    noCheck: true, now: () => NOW, log: () => {},
    checkLive: async () => { throw new Error('must not be called'); },
  });
  assert.equal(failed, 0);
  const pipeline = readFileSync(join(ROOT, 'data', 'pipeline.md'), 'utf-8');
  assert.match(pipeline, new RegExp(`linkedin-${getJob(db, id).source_job_id}\\.md; confirm with scan-linkedin --check`));
  db.close();
});

test('a failing checker holds the jobs as uncertain instead of crashing', async () => {
  const db = await openJobsDb({ path: jobsDbPath(ROOT), dataRoot: ROOT });
  const id = add(db, { at: NOW - 72 * H });
  const failed = await promoteJobs(db, ROOT, [id], { now: () => NOW, log: () => {}, checkLive: async () => { throw new Error('browser gone'); } });
  assert.equal(failed, 1);
  assert.equal(getJob(db, id).promoted_at, null);
  assert.equal(getJob(db, id).live, 'uncertain');
  db.close();
});

test('setLive / findJobByUrl (used by scan-linkedin --check)', async () => {
  const db = await openJobsDb({ path: jobsDbPath(ROOT), dataRoot: ROOT });
  const id = add(db);
  const job = findJobByUrl(db, `${getJob(db, id).url}?trk=x`);
  assert.equal(job?.id, id);
  setLive(db, id, 'expired', { now: NOW });
  assert.equal(getJob(db, id).live, 'expired');
  assert.equal(findJobByUrl(db, 'https://www.linkedin.com/jobs/view/1/'), null);
  db.close();
});

test('gate: unscreened, screen failed, German required and agency are refused; --force passes', async () => {
  const db = await openJobsDb({ path: jobsDbPath(ROOT), dataRoot: ROOT });
  const unscreened = add(db, {}, null);
  const failedScreen = add(db, {}, { verdict: 'screen_failed', flags: ['screen-failed'] });
  const german = add(db, {}, { flags: ['german-required'], details: { german_evidence: 'Fließend Deutsch (C1)' } });
  const agency = add(db, {}, { flags: ['agency'], details: { agency: false, agency_by_industry: true, company_industry: 'Staffing and Recruiting' } });
  const ok = add(db, {}, { flags: ['german-nice'] });
  const lines = [];
  const opts = { now: () => NOW, log: (l) => lines.push(l), checkLive: async (u) => u.map((url) => ({ url, result: 'active' })) };
  const failed = await promoteJobs(db, ROOT, [unscreened, failedScreen, german, agency, ok], opts);
  assert.equal(failed, 4);
  for (const id of [unscreened, failedScreen, german, agency]) assert.equal(getJob(db, id).promoted_at, null);
  assert.ok(getJob(db, ok).promoted_at);
  const text = lines.join('\n');
  assert.match(text, new RegExp(`#${unscreened}: not eligible — not screened yet`));
  assert.match(text, new RegExp(`#${failedScreen}: not eligible — screen screen failed`));
  assert.match(text, /German required: "Fließend Deutsch \(C1\)"/);
  assert.match(text, /agency \(industry: Staffing and Recruiting\)/);
  assert.equal(await promoteJobs(db, ROOT, [german], { ...opts, force: true }), 0);
  assert.ok(getJob(db, german).promoted_at);
  db.close();
});

test('screenEligibility / shortlist --eligible / markEvaluated', async () => {
  const { screenEligibility, shortlistRows, markEvaluated } = await import('../lib/jobs-db.mjs');
  assert.equal(screenEligibility(null).eligible, false);
  assert.equal(screenEligibility({ verdict: null, flags: '["jd-german"]', details: '{}' }).eligible, true);
  assert.equal(screenEligibility({ verdict: null, flags: null, details: null }).reason, 'not screened yet');
  const db = await openJobsDb({ path: jobsDbPath(ROOT), dataRoot: ROOT });
  const good = add(db, {}, { flags: [] });
  const bad = add(db, {}, { flags: ['agency'], details: { agency: true, agency_evidence: 'für unseren Kunden' } });
  const rows = shortlistRows(db, { eligibleOnly: true });
  assert.ok(rows.some((r) => r.id === good) && !rows.some((r) => r.id === bad));
  assert.equal(shortlistRows(db).find((r) => r.id === bad).ineligible_reason, 'agency');
  assert.ok(markEvaluated(db, good, { report: '051', score: 4.1, now: NOW }));
  const j = getJob(db, good);
  assert.equal(j.stage, 'evaluated'); assert.equal(j.report, '051'); assert.equal(j.eval_score, 4.1);
  assert.ok(!shortlistRows(db).some((r) => r.id === good), 'evaluated jobs leave the shortlist');
  db.close();
});
