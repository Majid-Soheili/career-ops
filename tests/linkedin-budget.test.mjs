// LinkedIn page budget (fork-only, feature/linkedin-scan): pure logic and the
// page-load log / cool-down / daily-search bookkeeping in the job DB.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  resolveBudget, parseActiveHours, activeWindow, pagesLeft, chunkAllowed, localDayStart, BUDGET_DEFAULTS,
} from '../lib/linkedin-budget.mjs';
import {
  openJobsDb, recordPageLoad, pageLoadsSince, pageLoadTimesSince, lastPageLoadAt, setCooldown, activeCooldown,
  addKeyword, addLocation, startRun, finishRun, recordKeywordRun, searchesDoneSince, searchFailuresSince, firstSearchRunSince,
} from '../lib/jobs-db.mjs';

// A local time on a fixed day: tests do not depend on the machine's timezone.
const at = (h, m = 0) => { const d = new Date(2026, 10, 23, h, m, 0, 0); return d.getTime(); };
const iso = (ms) => new Date(ms).toISOString();
const budget = resolveBudget({ linkedin_search: { budget: { per_hour: 5, per_day: 8, chunk_gap_minutes: 30 } } });

test('budget config: defaults, overrides, bad values fall back', () => {
  const d = resolveBudget({});
  assert.equal(d.perHour, BUDGET_DEFAULTS.perHour);
  assert.equal(d.perDay, BUDGET_DEFAULTS.perDay);
  assert.equal(d.activeHours, '08:00-21:00');
  const b = resolveBudget({ linkedin_search: { budget: { per_hour: 0, active_hours: 'nonsense', pause_job_page: [20, 5], chunk_gap_minutes: 0 } } });
  assert.equal(b.perHour, BUDGET_DEFAULTS.perHour);
  assert.equal(b.activeHours, '08:00-21:00');
  assert.deepEqual(b.pauseJobPage, BUDGET_DEFAULTS.pauseJobPage);
  assert.equal(b.chunkGapMinutes, 0);
  assert.equal(resolveBudget({ linkedin_search: { budget: { active_hours: 'any' } } }).activeHours, null);
});

test('active hours', () => {
  assert.deepEqual(parseActiveHours('08:00-21:00'), { start: 480, end: 1260 });
  assert.equal(parseActiveHours('21:00-08:00'), null);
  assert.deepEqual(activeWindow('08:00-21:00', at(10)), { active: true, nextAt: null });
  assert.deepEqual(activeWindow('08:00-21:00', at(6)), { active: false, nextAt: at(8) });
  const late = activeWindow('08:00-21:00', at(22));
  assert.equal(late.active, false);
  assert.equal(late.nextAt, new Date(2026, 10, 24, 8, 0).getTime());
  assert.equal(activeWindow(null, at(3)).active, true);
});

test('caps: rolling hour, local day; when pages free up', () => {
  const now = at(12);
  const lastHour = [at(11, 10), at(11, 20), at(11, 30), at(11, 40), at(11, 50)].map(iso);
  const left = pagesLeft({ loadsToday: [...lastHour, iso(at(9))], loadsLastHour: lastHour, budget, now });
  assert.equal(left.hourLeft, 0);
  assert.equal(left.dayLeft, 2);
  assert.equal(left.hourFreesAt, at(12, 10));
  const r = chunkAllowed({ budget, now, loadsToday: [...lastHour, iso(at(9))], loadsLastHour: lastHour });
  assert.equal(r.ok, false);
  assert.match(r.reason, /hourly cap/);
  assert.equal(r.nextAt, at(12, 10));

  const full = Array.from({ length: 8 }, (_, i) => iso(at(9, i)));
  const d = chunkAllowed({ budget, now, loadsToday: full, loadsLastHour: [] });
  assert.match(d.reason, /daily cap/);
  assert.equal(d.nextAt, localDayStart(now) + 86400e3);
});

test('chunk gate order: cool-down, hours, gap; --search/--details skip only the gap', () => {
  const now = at(12);
  assert.match(chunkAllowed({ budget, now, cooldown: { until: at(20), reason: 'x' } }).reason, /cool-down/);
  assert.match(chunkAllowed({ budget, now: at(23) }).reason, /active hours/);
  const gap = chunkAllowed({ budget, now, lastLoadAt: at(11, 50) });
  assert.match(gap.reason, /gap between chunks/);
  assert.equal(gap.nextAt, at(12, 20));
  assert.equal(chunkAllowed({ budget, now, lastLoadAt: at(11, 50), ignoreGap: true }).ok, true);
  assert.equal(chunkAllowed({ budget, now, lastLoadAt: at(11, 20) }).ok, true);
});

test('DB: page-load log, cool-down, and the daily search checkpoint', async () => {
  const db = await openJobsDb({ path: ':memory:', dataRoot: mkdtempSync(join(tmpdir(), 'budget-')) });
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 5);
  recordPageLoad(db, 'linkedin', 'search', { now: at(9) });
  recordPageLoad(db, 'linkedin', 'job', { now: at(11, 30) });
  assert.equal(pageLoadsSince(db, 'linkedin', at(10)), 1);
  assert.equal(pageLoadTimesSince(db, 'linkedin', at(0)).length, 2);
  assert.equal(lastPageLoadAt(db, 'linkedin'), at(11, 30));

  setCooldown(db, 'linkedin', at(20), 'LinkedIn ended the session');
  assert.deepEqual(activeCooldown(db, 'linkedin', { now: at(12) }), { until: at(20), reason: 'LinkedIn ended the session' });
  assert.equal(activeCooldown(db, 'linkedin', { now: at(21) }), null);
  setCooldown(db, 'linkedin', null);
  assert.equal(activeCooldown(db, 'linkedin', { now: at(12) }), null);

  const k1 = addKeyword(db, { keyword: 'AI Engineer' });
  const k2 = addKeyword(db, { keyword: 'Data Scientist' });
  const loc = addLocation(db, { name: 'Germany', geoId: '101282230' });
  const ids = [k1, k2].map((k) => (typeof k === 'object' ? k.id : k));
  const locId = typeof loc === 'object' ? loc.id : loc;
  const run1 = startRun(db, { source: 'linkedin', kind: 'search', now: at(9) });
  recordKeywordRun(db, { runId: run1, keywordId: ids[0], locationId: locId });
  recordKeywordRun(db, { runId: run1, keywordId: ids[1], locationId: locId, error: 'page budget: 3 page(s) left' });
  finishRun(db, run1, {}, { now: at(9, 5) });
  const run2 = startRun(db, { source: 'linkedin', kind: 'search', now: at(10) });
  recordKeywordRun(db, { runId: run2, keywordId: ids[1], locationId: locId, error: 'navigation timeout' });
  assert.deepEqual([...searchesDoneSince(db, 'linkedin', localDayStart(at(12)))], [`${ids[0]}:${locId}`]);
  assert.deepEqual([...searchFailuresSince(db, 'linkedin', localDayStart(at(12)))], [[`${ids[1]}:${locId}`, 1]], 'a budget stop is not a failure');
  assert.equal(firstSearchRunSince(db, 'linkedin', localDayStart(at(12))), iso(at(9)));
  assert.equal(searchesDoneSince(db, 'linkedin', localDayStart(at(12)) + 86400e3).size, 0, 'tomorrow starts fresh');
});
