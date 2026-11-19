// jobs-db.mjs command line (fork-only, feature/linkedin-scan), run against a temp data root.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { openJobsDb, jobsDbPath, insertJob } from '../lib/jobs-db.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CLI = join(ROOT, 'jobs-db.mjs');

function tempRoot() {
  const root = mkdtempSync(join(tmpdir(), 'jobs-db-cli-'));
  mkdirSync(join(root, 'config'), { recursive: true });
  mkdirSync(join(root, 'data'), { recursive: true });
  writeFileSync(join(root, 'portals.yml'), 'linkedin_search:\n  enabled: true\n  max_keywords: 1\n  keywords: ["AI Engineer", "LLMOps"]\n  locations:\n    - name: Germany\n');
  writeFileSync(join(root, 'config', 'profile.yml'), 'location:\n  country: Germany\n');
  return root;
}

function cli(root, ...args) {
  const env = { ...process.env, CAREER_OPS_ROOT: root };
  for (const k of ['CAREER_OPS_DATA_DIR', 'CAREER_OPS_PORTALS', 'CAREER_OPS_PIPELINE', 'CAREER_OPS_JOBS_DB', 'CAREER_OPS_PROFILE']) delete env[k];
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: root, env, encoding: 'utf-8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test('help and usage errors', () => {
  const root = tempRoot();
  assert.equal(cli(root, '--help').code, 0);
  assert.equal(cli(root).code, 2);
  assert.equal(cli(root, 'bogus').code, 2);
  assert.equal(cli(root, 'stats', '--nope').code, 2);
  assert.equal(cli(root, 'skip', '1').code, 2, 'skip without --reason');
  assert.equal(cli(root, 'show', '99').code, 2);
});

test('keywords: seed copies all keywords (ignoring max_keywords) once; add / disable / remove / export', () => {
  const root = tempRoot();
  const s1 = cli(root, 'keywords', 'seed');
  assert.equal(s1.code, 0, s1.err);
  assert.match(s1.out, /2 added/);
  assert.match(cli(root, 'keywords', 'seed').out, /0 added, 2 already there/);
  assert.match(cli(root, 'keywords', 'add', 'Data Scientist', '--priority', '5').out, /added keyword #3/);
  assert.match(cli(root, 'keywords', 'add', 'data scientist').out, /already exists/);
  assert.equal(cli(root, 'keywords', 'disable', 'LLMOps').code, 0);
  assert.deepEqual(cli(root, 'keywords', 'export').out.trim().split('\n'), ['Data Scientist', 'AI Engineer']);
  assert.match(cli(root, 'keywords', 'remove', 'Data Scientist').out, /removed/);
  assert.match(cli(root, 'locations', 'list').out, /Germany\s+geoId 101282230/);
  assert.match(cli(root, 'locations', 'add', 'Frankfurt am Main', '--geo-id', '106772406', '--distance-km', '50').out, /added location/);
  assert.equal(cli(root, 'locations', 'add', 'X', '--geo-id', 'abc').code, 2);
});

test('promote writes the JD file and one pipeline line, once; stats / show / export / skip', async () => {
  const root = tempRoot();
  const db = await openJobsDb({ path: jobsDbPath(root), dataRoot: root });
  const id = insertJob(db, {
    source: 'linkedin', sourceJobId: '4300000001', url: 'https://www.linkedin.com/jobs/view/4300000001/',
    company: 'Acme GmbH', title: 'AI Engineer (m/w/d)', location: 'Berlin', stage: 'new', live: 'active',
    postedAt: Date.parse('2026-11-18'), jdText: 'We build LLM agents in Python.',
  });
  const other = insertJob(db, {
    source: 'linkedin', sourceJobId: '4300000002', url: 'https://www.linkedin.com/jobs/view/4300000002/',
    company: 'Beta', title: 'Data Engineer', stage: 'new',
  });
  db.prepare(`INSERT INTO screens (job_id, level, score, flags, details, created_at) VALUES (?, 'haiku', 4, '[]', '{}', ?)`).run(id, new Date().toISOString());
  db.close();

  const p1 = cli(root, 'promote', String(id));
  assert.equal(p1.code, 0, p1.err + p1.out);
  const jdFile = join(root, 'jds', 'linkedin-4300000001.md');
  assert.ok(existsSync(jdFile));
  assert.match(readFileSync(jdFile, 'utf-8'), /We build LLM agents/);
  const pipeline = readFileSync(join(root, 'data', 'pipeline.md'), 'utf-8');
  const lines = pipeline.split('\n').filter((l) => l.includes('4300000001'));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /jd local:jds\/linkedin-4300000001\.md/);

  const p2 = cli(root, 'promote', String(id));
  assert.match(p2.out, /already promoted/);
  assert.equal(readFileSync(join(root, 'data', 'pipeline.md'), 'utf-8'), pipeline, 'second promote changes nothing');

  assert.match(cli(root, 'stats').out, /Jobs: 2 \(with JD: 1, promoted: 1\)/);
  assert.match(cli(root, 'show', String(id)).out, /We build LLM agents/);
  assert.equal(JSON.parse(cli(root, 'show', String(id), '--json').out).job.company, 'Acme GmbH');
  assert.match(cli(root, 'skip', String(other), '--reason', 'data engineering').out, /skipped/);
  const tsv = cli(root, 'export', '--tsv').out.trim().split('\n');
  assert.equal(tsv.length, 3);
  assert.match(tsv[2], /\tskipped\t/);
  assert.equal(cli(root, 'promote', '999').code, 1);
});

test('shortlist and keywords stats from the command line', async () => {
  const root = tempRoot();
  const db = await openJobsDb({ path: jobsDbPath(root), dataRoot: root });
  insertJob(db, {
    source: 'linkedin', sourceJobId: '4400000001', url: 'https://www.linkedin.com/jobs/view/4400000001/',
    company: 'Acme', title: 'AI Engineer', stage: 'new', jdText: 'You will build RAG systems in Python.',
  });
  db.close();
  const list = cli(root, 'shortlist', '--json');
  assert.equal(list.code, 0, list.err);
  const rows = JSON.parse(list.out);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].n, 1);
  assert.equal(rows[0].score, null, 'not screened yet');
  assert.ok(existsSync(join(root, 'data', 'jobs', 'shortlist.md')));
  assert.equal(cli(root, 'shortlist', '--min-score', 'x').code, 2);
  assert.equal(cli(root, 'keywords', 'stats').code, 0);
  assert.equal(cli(root, 'keywords', 'stats', '--since', 'week').code, 2);
});

test('mark-evaluated: needs --report, takes "4.2/5", shows in show; --eligible filters the shortlist', async () => {
  const root = tempRoot();
  const db = await openJobsDb({ path: jobsDbPath(root), dataRoot: root });
  const id = insertJob(db, {
    source: 'linkedin', sourceJobId: '4300000101', url: 'https://www.linkedin.com/jobs/view/4300000101/',
    company: 'Gamma', title: 'ML Engineer', stage: 'screened', jdText: 'x',
  });
  const agency = insertJob(db, {
    source: 'linkedin', sourceJobId: '4300000102', url: 'https://www.linkedin.com/jobs/view/4300000102/',
    company: 'Delta Recruiting', title: 'AI Engineer', stage: 'screened', jdText: 'x',
  });
  const at = new Date().toISOString();
  db.prepare(`INSERT INTO screens (job_id, level, score, flags, details, created_at) VALUES (?, 'haiku', 4, '[]', '{}', ?)`).run(id, at);
  db.prepare(`INSERT INTO screens (job_id, level, score, flags, details, created_at) VALUES (?, 'haiku', 3, '["agency"]', '{"agency":true,"agency_evidence":"our client"}', ?)`).run(agency, at);
  db.close();
  const elig = JSON.parse(cli(root, 'shortlist', '--eligible', '--json').out);
  assert.deepEqual(elig.map((r) => r.id), [id]);
  assert.match(cli(root, 'show', String(agency)).out, /not eligible — agency: "our client"/);
  assert.equal(cli(root, 'mark-evaluated', String(id)).code, 2);
  assert.equal(cli(root, 'mark-evaluated', String(id), '--report', '52', '--score', '9').code, 2);
  const r = cli(root, 'mark-evaluated', String(id), '--report', '52', '--score', '4.2/5');
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /report 052, 4\.2\/5/);
  assert.match(cli(root, 'show', String(id)).out, /evaluated: report 052 · 4\.2\/5/);
  assert.deepEqual(JSON.parse(cli(root, 'shortlist', '--json').out).map((x) => x.id), [agency]);
});
