// Offline tests for the LinkedIn scan (fork-only, feature/linkedin-scan).
// No LinkedIn request is made: only the pure logic in lib/linkedin-search.mjs
// and the liveness classification the scanner feeds with a job page's text.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  keywordsFromArchetypeName,
  deriveKeywords,
  finalizeKeywords,
  deriveLocations,
  resolveLinkedinConfig,
  kmToLinkedinDistance,
  windowSeconds,
  buildSearchUrl,
  linkedinJobId,
  cardToOffer,
  cleanDescription,
  parsePostedAgo,
  parseWorkplaceType,
  jdRelativePath,
  formatJdFile,
  pipelineNote,
  WINDOW_OVERLAP_S,
} from '../lib/linkedin-search.mjs';
import { classifyLiveness } from '../liveness-core.mjs';
import { formatPipelineOffer } from '../scan.mjs';

const ARCHETYPES = [
  { name: 'AI / LLM Engineer', fit: 'primary' },
  { name: 'Applied ML Engineer / Data Scientist', fit: 'primary' },
  { name: 'ML / Data Engineer (Big Data)', fit: 'secondary' },
  { name: 'Full-stack AI Engineer', fit: 'secondary' },
  { name: 'AI Automation Engineer', fit: 'adjacent' },
  { name: 'ML Research Scientist', fit: 'primary' },
  { name: 'AI Platform / LLMOps', fit: 'primary' },
  { name: 'Data Scientist', fit: 'primary' },
  { name: 'Machine Learning Engineer', fit: 'primary' },
];

test('archetype names become search keywords', () => {
  assert.deepEqual(keywordsFromArchetypeName('AI / LLM Engineer'), ['AI Engineer', 'LLM Engineer']);
  assert.deepEqual(keywordsFromArchetypeName('ML / Data Engineer (Big Data)'), ['ML Engineer', 'Data Engineer']);
  assert.deepEqual(keywordsFromArchetypeName('AI Platform / LLMOps'), ['AI Platform Engineer', 'LLMOps']);
  assert.deepEqual(keywordsFromArchetypeName('Applied ML Engineer / Data Scientist'), ['Applied ML Engineer', 'Data Scientist']);
  assert.deepEqual(keywordsFromArchetypeName('Senior Data Scientist'), ['Data Scientist']);
  assert.deepEqual(keywordsFromArchetypeName('Full-stack AI Engineer'), ['Full-stack AI Engineer']);
  assert.deepEqual(keywordsFromArchetypeName(''), []);
});

test('keywords follow fit order, dedupe, exclude and cap', () => {
  const kws = deriveKeywords(ARCHETYPES, { exclude: ['Data Engineer', 'applied ml engineer'], max: 8 });
  assert.deepEqual(kws, [
    'AI Engineer', 'LLM Engineer', 'Data Scientist', 'ML Research Scientist',
    'AI Platform Engineer', 'LLMOps', 'Machine Learning Engineer', 'ML Engineer',
  ]);
  assert.equal(deriveKeywords(ARCHETYPES, { max: 100 }).filter((k) => k === 'Data Scientist').length, 1);
  assert.deepEqual(deriveKeywords(undefined), []);
  assert.deepEqual(finalizeKeywords([' AI  Engineer ', 'ai engineer', 'LLMOps'], { max: 0 }), ['AI Engineer', 'LLMOps']);
});

test('locations: config wins, else profile country, else city', () => {
  assert.deepEqual(deriveLocations([{ name: 'Frankfurt am Main', distance_km: 50 }, 'Germany'], { country: 'X' }), [
    { name: 'Frankfurt am Main', geoId: null, distanceKm: 50 },
    { name: 'Germany', geoId: '101282230', distanceKm: null },
  ]);
  assert.deepEqual(deriveLocations([{ name: 'Frankfurt am Main', geo_id: 106772406 }]), [{ name: 'Frankfurt am Main', geoId: '106772406', distanceKm: null }]);
  assert.deepEqual(deriveLocations(undefined, { country: 'Germany', city: 'Frankfurt am Main' }), [{ name: 'Germany', geoId: '101282230', distanceKm: null }]);
  assert.deepEqual(deriveLocations([], { city: 'Leipzig' }), [{ name: 'Leipzig', geoId: null, distanceKm: 25 }]);
  assert.deepEqual(deriveLocations(null, {}), []);
});

test('config resolution: explicit keywords replace derived ones; absent section is off', () => {
  const profile = { target_roles: { archetypes: ARCHETYPES }, location: { country: 'Germany' } };
  const derived = resolveLinkedinConfig({ linkedin_search: { enabled: true, max_keywords: 3 } }, profile);
  assert.equal(derived.enabled, true);
  assert.deepEqual(derived.keywords, ['AI Engineer', 'LLM Engineer', 'Applied ML Engineer']);
  assert.equal(derived.maxPages, 5);
  assert.equal(derived.jobTypes, 'F');
  const explicit = resolveLinkedinConfig({ linkedin_search: { keywords: ['Data Scientist', 'LLMOps'], max_pages: 2, job_types: 'F, C' } }, profile);
  assert.deepEqual(explicit.keywords, ['Data Scientist', 'LLMOps']);
  assert.equal(explicit.keywordSource, 'portals.yml');
  assert.equal(explicit.maxPages, 2);
  assert.equal(explicit.jobTypes, 'F,C');
  assert.equal(resolveLinkedinConfig({}, profile).enabled, false);
  assert.equal(resolveLinkedinConfig({ linkedin_search: { enabled: false } }, profile).enabled, false);
});

test('distance km → nearest LinkedIn mile option', () => {
  assert.equal(kmToLinkedinDistance(50), 25);
  assert.equal(kmToLinkedinDistance(10), 5);
  assert.equal(kmToLinkedinDistance(150), 100);
  assert.equal(kmToLinkedinDistance(500), 100);
});

test('date window: forced days, first run, since last run + overlap', () => {
  const now = Date.parse('2026-11-14T12:00:00Z');
  assert.equal(windowSeconds({ now, firstRunDays: 7 }), 7 * 86400);
  assert.equal(windowSeconds({ now, days: 2, lastRunAt: '2026-11-14T11:00:00Z' }), 2 * 86400);
  assert.equal(windowSeconds({ now, lastRunAt: '2026-11-13T12:00:00Z' }), 86400 + WINDOW_OVERLAP_S);
  assert.equal(windowSeconds({ now, lastRunAt: 'garbage', firstRunDays: 3 }), 3 * 86400);
  assert.equal(windowSeconds({ now, lastRunAt: '2027-01-01T00:00:00Z', firstRunDays: 3 }), 3 * 86400);
});

test('search URL carries every filter', () => {
  const url = new URL(buildSearchUrl({ keyword: 'AI Engineer', location: 'Frankfurt am Main', geoId: '106772406', distanceKm: 50, windowS: 3600, jobTypes: 'F', page: 2 }));
  assert.equal(url.origin + url.pathname, 'https://www.linkedin.com/jobs/search-results/');
  assert.equal(url.searchParams.get('keywords'), 'AI Engineer');
  assert.equal(url.searchParams.get('geoId'), '106772406');
  assert.equal(url.searchParams.has('location'), false);
  assert.equal(url.searchParams.get('distance'), '25');
  assert.equal(url.searchParams.get('f_TPR'), 'r3600');
  assert.equal(url.searchParams.get('sortBy'), 'DD');
  assert.equal(url.searchParams.get('f_JT'), 'F');
  assert.equal(url.searchParams.get('start'), '50');
  const first = new URL(buildSearchUrl({ keyword: 'LLMOps', location: 'Germany', windowS: 60 }));
  assert.equal(first.searchParams.has('start'), false);
  assert.equal(first.searchParams.has('distance'), false);
  assert.equal(first.searchParams.has('f_JT'), false);
  assert.equal(first.searchParams.get('location'), 'Germany'); // no geoId → text fallback
});

test('job ids from LinkedIn URLs', () => {
  assert.equal(linkedinJobId('https://www.linkedin.com/jobs/view/4012345678/'), '4012345678');
  assert.equal(linkedinJobId('https://de.linkedin.com/jobs/view/ai-engineer-at-acme-4012345678?trk=x'), '4012345678');
  assert.equal(linkedinJobId('https://www.linkedin.com/jobs/search/?currentJobId=4012345678&keywords=x'), '4012345678');
  assert.equal(linkedinJobId('https://example.com/jobs/view/4012345678'), null);
});

test('result card → posting', () => {
  const offer = cardToOffer({ job_id: '4012345678', title: '  AI  Engineer ', company: 'Acme GmbH', location: 'Berlin, Germany (Hybrid)', posted_at: '2026-11-12' });
  assert.deepEqual(offer, {
    jobId: '4012345678',
    url: 'https://www.linkedin.com/jobs/view/4012345678/',
    title: 'AI Engineer',
    company: 'Acme GmbH',
    location: 'Berlin, Germany (Hybrid)',
    postedAt: Date.parse('2026-11-12'),
    source: 'linkedin',
  });
  const now = Date.parse('2026-11-14T00:00:00Z');
  const fresh = cardToOffer({ job_id: '4465324803', title: 'AI Engineer (m/w/d) (Verified job)', company: 'CGI', location: 'Eschborn', posted_text: 'Posted 5 days ago5 days ago' }, now);
  assert.equal(fresh.title, 'AI Engineer (m/w/d)');
  assert.equal(fresh.postedAt, now - 5 * 86400e3);
  assert.equal(cardToOffer({ job_id: '123', title: '' }), null);
  assert.equal(cardToOffer({ job_id: null, title: 'x' }), null);
  assert.equal(cardToOffer({ job_id: '4012345678', title: 'x', posted_at: 'nope' }).postedAt, undefined);
});

test('job page text helpers', () => {
  assert.equal(cleanDescription('About the job\nWe build things.\n\n\n\nApply now.\n… show more'), 'We build things.\n\nApply now.');
  assert.equal(cleanDescription(null), '');
  const now = Date.parse('2026-11-14T00:00:00Z');
  assert.equal(parsePostedAgo('Berlin · 3 days ago · 45 applicants', now), now - 3 * 86400e3);
  assert.equal(parsePostedAgo('Reposted 2 weeks ago', now), now - 14 * 86400e3);
  assert.equal(parsePostedAgo('no date', now), undefined);
  assert.equal(parseWorkplaceType('Acme\nAI Engineer\nHybrid  Full-time'), 'Hybrid');
  assert.equal(parseWorkplaceType('nothing'), '');
});

test('archived JD file and pipeline line', () => {
  assert.equal(jdRelativePath('4012345678'), 'jds/linkedin-4012345678.md');
  const offer = { jobId: '4012345678', url: 'https://www.linkedin.com/jobs/view/4012345678/', title: 'AI Engineer', company: 'Acme', location: 'Berlin', postedAt: Date.parse('2026-11-12'), workplaceType: 'Hybrid' };
  const md = formatJdFile(offer, 'We build agents.', '2026-11-14');
  assert.match(md, /^# AI Engineer — Acme$/m);
  assert.match(md, /^\*\*URL:\*\* https:\/\/www\.linkedin\.com\/jobs\/view\/4012345678\/$/m);
  assert.match(md, /^\*\*Posted:\*\* 2026-11-12$/m);
  assert.match(md, /^## Job Description\n\nWe build agents\.$/m);
  const line = formatPipelineOffer({ ...offer, note: pipelineNote(offer.jobId) });
  assert.equal(line, '- [ ] https://www.linkedin.com/jobs/view/4012345678/ | Acme | AI Engineer | Berlin | posted: 2026-11-12 | note: jd local:jds/linkedin-4012345678.md; confirm with scan-linkedin --check');
});

test('live check: LinkedIn job page text is classified on the job itself', () => {
  const jd = 'We are looking for an AI Engineer to build retrieval systems. '.repeat(10);
  const url = 'https://www.linkedin.com/jobs/view/4012345678/';
  const closed = classifyLiveness({ status: 200, requestedUrl: url, finalUrl: url, bodyText: `Acme\nAI Engineer\nBerlin · 3 weeks ago\nNo longer accepting applications\n${jd}`, applyControls: [] });
  assert.equal(closed.result, 'expired');
  const open = classifyLiveness({ status: 200, requestedUrl: url, finalUrl: url, bodyText: `Acme\nAI Engineer\nBerlin · 2 days ago\n${jd}`, applyControls: ['Easy Apply Easy Apply to AI Engineer at Acme'] });
  assert.equal(open.result, 'active');
  const wall = classifyLiveness({ status: 200, requestedUrl: url, finalUrl: 'https://www.linkedin.com/login', bodyText: 'Sign in', applyControls: [] });
  assert.equal(wall.result, 'uncertain'); // a login wall is unconfirmed, never closed
});

// ── job database wiring (no LinkedIn request: --plan only reads the DB) ──

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync as readFileSyncFs, existsSync as existsSyncFs } from 'fs';
import { tmpdir } from 'os';
import { join as joinPath, dirname as dirnamePath } from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';

const REPO = dirnamePath(dirnamePath(fileURLToPath(import.meta.url)));

function scanRoot() {
  const root = mkdtempSync(joinPath(tmpdir(), 'scan-linkedin-db-'));
  mkdirSync(joinPath(root, 'config'), { recursive: true });
  mkdirSync(joinPath(root, 'data', '.linkedin'), { recursive: true });
  writeFileSync(joinPath(root, 'portals.yml'), 'linkedin_search:\n  enabled: true\n  keywords: ["AI Engineer"]\n  locations:\n    - name: Germany\n');
  writeFileSync(joinPath(root, 'config', 'profile.yml'), 'location:\n  country: Germany\n');
  writeFileSync(joinPath(root, 'data', '.linkedin', 'last-run.json'), JSON.stringify({ lastSuccessfulRunAt: '2026-11-14T21:22:30.013Z' }));
  return root;
}

function run(root, script, ...args) {
  const env = { ...process.env, CAREER_OPS_ROOT: root };
  for (const k of ['CAREER_OPS_DATA_DIR', 'CAREER_OPS_PORTALS', 'CAREER_OPS_PIPELINE', 'CAREER_OPS_JOBS_DB', 'CAREER_OPS_PROFILE']) delete env[k];
  return spawnSync(process.execPath, [joinPath(REPO, script), ...args], { cwd: root, env, encoding: 'utf-8' });
}

test('scan refuses to run with no keywords in the job DB, and says how to seed', () => {
  const root = scanRoot();
  const r = run(root, 'scan-linkedin.mjs', '--plan');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /keywords seed/);
});

test('--plan reads keywords from the DB; the window starts at the last pre-DB run', () => {
  const root = scanRoot();
  assert.equal(run(root, 'jobs-db.mjs', 'keywords', 'seed').status, 0);
  run(root, 'jobs-db.mjs', 'keywords', 'add', 'LLMOps');
  run(root, 'jobs-db.mjs', 'keywords', 'disable', 'AI Engineer');
  const r = run(root, 'scan-linkedin.mjs', '--plan');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Keywords \(1, from data\/jobs\/jobs\.db\): LLMOps/);
  assert.match(r.stdout, /last complete search 2026-11-14T21:22:30\.013Z/);
  assert.equal(existsSyncFs(joinPath(root, 'data', 'pipeline.md')), false);
});

test('the scanner no longer writes data/pipeline.md or JD files at scan time', () => {
  const src = readFileSyncFs(joinPath(REPO, 'scan-linkedin.mjs'), 'utf-8');
  assert.doesNotMatch(src, /appendToPipeline|formatJdFile|jdRelativePath/);
  assert.match(src, /runSourceScan/);
});
