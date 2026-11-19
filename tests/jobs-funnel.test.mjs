// Phase 5.1: jobs-funnel.mjs — scan → screen → shortlist, idempotent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { openJobsDb, jobsDbPath, insertJob, startRun, finishRun } from '../lib/jobs-db.mjs';
import { cvProfile } from '../lib/screen-check.mjs';
import { runFunnel, renderSummary, funnelSources } from '../jobs-funnel.mjs';

const T0 = Date.parse('2026-11-20T08:00:00Z');

/** A fake LinkedIn: first call finds 2 new jobs (2 pages); later calls find them already in the DB. */
function fakeScanner(db, counter) {
  const seen = new Set();
  return async (source) => {
    const run = startRun(db, { source, kind: 'scan', now: T0 + 1000 * ++counter.scans });
    let pages = 0;
    let added = 0;
    for (const n of [1, 2]) {
      const sourceJobId = `45000000${n}`;
      if (seen.has(sourceJobId)) continue; // the real scan skips known ids before opening a page
      seen.add(sourceJobId);
      pages++;
      insertJob(db, {
        source, sourceJobId, url: `https://www.linkedin.com/jobs/view/${sourceJobId}/`,
        company: n === 1 ? 'Acme AI' : 'Recruit Co', title: `AI Engineer ${n}`, location: 'Berlin', stage: 'new', live: 'active',
        jdText: n === 1 ? 'We need Python and RAG. English only.' : 'Für unseren Kunden suchen wir: Python. Fließend Deutsch (C1).',
        companyIndustry: n === 1 ? 'Software Development' : 'Staffing and Recruiting',
      }, { now: T0 + 1000 * counter.scans + n });
      added++;
    }
    counter.pages += pages;
    finishRun(db, run, { cards: 2, newJobs: added, pagesOpened: pages }, { now: T0 + 1000 * counter.scans + 500 });
    return { code: 0 };
  };
}

function fakeHaiku(counter) {
  return ({ message }) => {
    counter.calls++;
    const ids = [...message.matchAll(/===== JOB id=(\d+) =====/g)].map((m) => Number(m[1]));
    return {
      output: {
        jobs: ids.map((id) => {
          const german = /Fließend Deutsch/.test(message.split(`===== JOB id=${id} =====`)[1].split('===== END JOB')[0]);
          return {
            id, jd_language: german ? 'de' : 'en', german_required: german, german_nice: false,
            german_evidence: german ? 'Fließend Deutsch (C1)' : '', agency: false, agency_evidence: '',
            seniority: 'mid', must_have_skills: ['Python'],
          };
        }),
      },
      inputTokens: 1000, outputTokens: 200, costUsd: 0, model: 'haiku',
    };
  };
}

test('funnel: scan → screen → shortlist; a second run opens 0 pages, makes 0 calls, writes no pipeline line', async () => {
  const root = mkdtempSync(join(tmpdir(), 'career-ops-funnel-'));
  const db = await openJobsDb({ path: jobsDbPath(root), dataRoot: root });
  const counter = { scans: 0, pages: 0, calls: 0 };
  const opts = { source: 'linkedin', scan: fakeScanner(db, counter), call: fakeHaiku(counter), cv: cvProfile('Python, RAG'), now: () => T0 };

  const first = await runFunnel(db, root, opts);
  assert.equal(counter.pages, 2);
  assert.equal(counter.calls, 1);
  assert.equal(first.scans[0].newJobs, 2);
  assert.equal(first.screen.screened, 2);
  assert.deepEqual(first.newRows.map((r) => r.eligible), [true, false], 'eligible first');
  assert.match(first.newRows[1].ineligibleReason, /German required/);
  const text = renderSummary(first, root);
  assert.match(text, /New positions: 2 \(1 eligible for full evaluation\)/);
  assert.match(text, /Acme AI \(Software Development\)/);
  assert.match(text, /Not eligible: 1 \(German required 1\)/);
  assert.doesNotMatch(text, /Recruit Co/);
  assert.ok(text.split('\n').length <= 20);
  assert.ok(existsSync(join(root, 'data', 'jobs', 'shortlist.md')));
  assert.match(readFileSync(join(root, 'data', 'jobs', 'shortlist.md'), 'utf-8'), /## Eligible for full evaluation \(1\)/);

  const second = await runFunnel(db, root, { ...opts, now: () => T0 + 60_000 });
  assert.equal(counter.pages, 2, 'second run opens no page');
  assert.equal(counter.calls, 1, 'second run makes no Haiku call');
  assert.equal(second.scans[0].newJobs, 0);
  assert.equal(second.screen.screened, 0);
  assert.equal(second.newRows.length, 0);
  assert.equal(existsSync(join(root, 'data', 'pipeline.md')), false, 'the funnel never writes pipeline.md');
  // One dated snapshot per run: the first holds the 2 new positions, the second none; both kept.
  assert.match(first.snapshot.path, /data\/jobs\/shortlists\/2026-11-20_0800\.md$/);
  assert.equal(first.snapshot.rows, 2);
  assert.match(readFileSync(first.snapshot.path, 'utf-8'), /New positions — run of 2026-11-20 08:00 UTC[\s\S]*Acme AI[\s\S]*Recruit Co/);
  assert.match(second.snapshot.path, /2026-11-20_0801\.md$/);
  assert.equal(second.snapshot.rows, 0);
  assert.ok(existsSync(first.snapshot.path), 'earlier snapshot not overwritten');
  db.close();
});

test('funnel: --skip-scan / --skip-screen, unknown source, failed scan reported', async () => {
  const root = mkdtempSync(join(tmpdir(), 'career-ops-funnel-'));
  const db = await openJobsDb({ path: jobsDbPath(root), dataRoot: root });
  assert.deepEqual(funnelSources(db), ['linkedin']);
  assert.deepEqual(funnelSources(db, 'indeed'), []);
  let scanned = 0;
  const s1 = await runFunnel(db, root, { skipScan: true, skipScreen: true, scan: async () => { scanned++; return { code: 0 }; } });
  assert.equal(scanned, 0);
  assert.equal(s1.screen, null);
  const s2 = await runFunnel(db, root, { source: 'indeed', skipScreen: true });
  assert.match(s2.problems.join(), /no scanner for source "indeed"/);
  const s3 = await runFunnel(db, root, { skipScreen: true, scan: async () => ({ code: 1, tail: ['No saved LinkedIn session'] }) });
  assert.match(renderSummary(s3), /⚠️ {2}linkedin scan exited 1:\n {4}No saved LinkedIn session/);
  db.close();
});

test('progress: step headers, and only the light scanner lines are shown', async () => {
  const { scanProgressLine } = await import('../jobs-funnel.mjs');
  assert.equal(scanProgressLine('  Search 3/12: "AI Engineer" in Germany'), 'Search 3/12: "AI Engineer" in Germany');
  assert.equal(scanProgressLine('    → 25 card(s), 4 new to check'), '→ 25 card(s), 4 new to check');
  assert.equal(scanProgressLine('    Job 2: Acme — AI Engineer: active'), 'Job 2: Acme — AI Engineer: active');
  assert.equal(scanProgressLine('  LinkedIn: using the saved session.'), 'LinkedIn: using the saved session.');
  assert.equal(scanProgressLine('Result cards:       120 (80 distinct jobs)'), null);
  assert.equal(scanProgressLine(''), null);

  const root = mkdtempSync(join(tmpdir(), 'career-ops-funnel-'));
  const db = await openJobsDb({ path: jobsDbPath(root), dataRoot: root });
  const lines = [];
  const counter = { scans: 0, pages: 0, calls: 0 };
  await runFunnel(db, root, { scan: fakeScanner(db, counter), call: fakeHaiku(counter), cv: cvProfile('Python'), now: () => T0, progress: (l) => lines.push(l) });
  assert.match(lines[0], /^\[1\/3\] Scan linkedin — no model/);
  assert.ok(lines.some((l) => /^\[2\/3\] Screen 2 new job\(s\) with Haiku — 5 per call, 1 call\(s\)/.test(l)), lines.join('\n'));
  assert.ok(lines.some((l) => /^ {2}Call 1\/1: 2\/2 screened/.test(l)), lines.join('\n'));
  assert.ok(lines.some((l) => /^\[3\/3\] Shortlist/.test(l)));
  assert.match(lines.at(-1), /^Done \(\d+s\)$/);
  db.close();
});
