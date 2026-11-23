/**
 * jobs-scan.mjs — the platform-neutral scan loop over the job database
 * (fork-only, feature/linkedin-scan; design in .claude/plans/linkedin-static-funnel.md).
 *
 * A platform plugs in as an adapter with two functions:
 *   search(keyword, location) → cards:  { sourceJobId, url, company, title, location, postedAt? }
 *   readJob(card)             → detail: { jdText, workplace?, applicants?, postedAt?, live, employerUrl?, companyIndustry?, companySize? }
 * (`keyword` is a keywords row, `location` a locations row.) An optional
 * locationError(location) returns a reason to skip a location up front.
 * An error with `fatal: true` from search or readJob (e.g. the login session
 * ended) stops the whole run; it is recorded as an error, so the caller does
 * not move the date window forward.
 *
 * For every card, cheapest check first, and no job page is opened unless all pass:
 *   1. already in the DB (same platform id or URL) → last_seen updated;
 *   2. admission gate (seen / blacklist / title / location) and posting age;
 *   3. same company + title already in the DB from the past month → stored as a duplicate;
 *   4. otherwise the job page is read once and the job + JD + live verdict are stored.
 * Nothing here writes data/pipeline.md: a job reaches evaluation only when it
 * is promoted (jobs-db.mjs promote).
 *
 * searchOnly (the daily LinkedIn search): step 4 opens no page — a new job is
 * stored at stage `new` without a JD, and a later details chunk reads its page.
 * skipSearch(keyword, location) → true skips a search already done today, so a
 * search day interrupted by the page budget resumes where it stopped.
 */

import {
  findKnown, findDuplicate, insertJob, touchJob, linkJobKeyword,
  startRun, finishRun, recordKeywordRun, companyNorm, titleNorm, DEFAULT_DEDUP_DAYS,
} from './jobs-db.mjs';

const GATE_BUCKETS = ['seen', 'blacklisted', 'title', 'location'];

/**
 * @param {object} o
 * @param {import('node:sqlite').DatabaseSync} o.db
 * @param {string} o.source - platform name (sources.name)
 * @param {{search: Function, readJob: Function, locationError?: Function}} o.adapter
 * @param {Array<{id:number, keyword:string}>} o.keywords
 * @param {Array<{id:number, name:string}>} o.locations
 * @param {{check: Function}} [o.gate] - createAdmissionGate() instance
 * @param {Function} [o.ageFilter] - postedAt → keep?
 * @param {number} [o.maxDetails] - cap on job pages opened this run
 * @param {number} [o.dedupDays]
 * @param {boolean} [o.dryRun] - read and decide, but write nothing to the DB
 * @param {boolean} [o.searchOnly] - store new jobs without opening their page
 * @param {Function} [o.skipSearch] - (keyword, location) → true to skip that search
 * @param {string} [o.runKind] - kind of the runs row (default 'scan')
 * @param {number} [o.windowHours] - recorded on the run row
 * @param {() => number} [o.clock]
 * @param {Function} [o.log]
 */
export async function runSourceScan({
  db, source, adapter, keywords, locations, gate = null, ageFilter = null,
  maxDetails = Infinity, dedupDays = DEFAULT_DEDUP_DAYS, dryRun = false,
  windowHours = null, clock = Date.now, log = console.log,
  searchOnly = false, skipSearch = null, runKind = 'scan',
}) {
  const result = {
    runId: null, searches: 0, cards: 0, distinct: 0, known: 0, pagesOpened: 0,
    inserted: [], duplicates: [], expired: [], deferred: [], noJd: 0,
    skipped: { seen: [], blacklisted: [], title: [], location: [], age: [] },
    errors: [], searchesSkipped: 0,
  };
  if (!dryRun) result.runId = startRun(db, { source, kind: runKind, windowHours, now: clock() });

  const handled = new Map(); // sourceJobId → DB job id (or null when not stored yet)
  const alsoFoundBy = new Map(); // sourceJobId → keyword ids that found a still-queued card again
  const queue = [];
  const perSearch = new Map(); // `${keywordId}:${locationId}` → counters

  let stopped = null; // fatal adapter error: stop everything, keep what was stored
  const stop = (err) => {
    stopped = err.message;
    log(`  STOPPED: ${err.message}`);
    result.errors.push({ keyword: '*', location: '*', error: err.message });
  };

  // ── 1. search, and decide per card without opening pages ──
  const totalSearches = keywords.length * locations.length;
  log(`  ${totalSearches} search(es): ${keywords.length} keyword(s) × ${locations.length} location(s)`);
  for (const loc of locations) {
    if (stopped) break;
    const locError = adapter.locationError?.(loc);
    if (locError) {
      log(`  SKIPPED location ${loc.name}: ${locError}`);
      result.errors.push({ keyword: '*', location: loc.name, error: locError });
      continue;
    }
    for (const kw of keywords) {
      if (stopped) break;
      if (skipSearch?.(kw, loc)) { result.searchesSkipped++; continue; }
      const stats = { pages: 0, cards: 0, newJobs: 0, duplicates: 0, filtered: 0, error: null };
      perSearch.set(`${kw.id}:${loc.id}`, { kw, loc, stats });
      result.searches++;
      log(`  Search ${result.searches}/${totalSearches}: "${kw.keyword}" in ${loc.name}`);
      const queuedBefore = queue.length;
      let cards;
      try {
        const found = await adapter.search(kw, loc);
        cards = Array.isArray(found) ? found : found.cards;
        stats.pages = found.pages ?? 0;
      } catch (err) {
        // Recorded on the search either way: a stopped search is not done.
        stats.error = err.message;
        if (err.fatal) { stop(err); break; }
        log(`    ERROR: ${err.message}`);
        result.errors.push({ keyword: kw.keyword, location: loc.name, error: err.message });
        continue;
      }
      for (const card of cards) {
        if (!card?.sourceJobId) continue;
        result.cards++;
        stats.cards++;
        const id = String(card.sourceJobId);
        if (handled.has(id)) {
          const jobId = handled.get(id);
          if (jobId && !dryRun) linkJobKeyword(db, jobId, kw.id, { now: clock() });
          else if (!jobId) alsoFoundBy.set(id, [...(alsoFoundBy.get(id) || []), kw.id]);
          continue;
        }
        handled.set(id, null);

        const known = findKnown(db, { source, sourceJobId: id, url: card.url });
        if (known) {
          result.known++;
          handled.set(id, known.id);
          if (!dryRun) {
            touchJob(db, known.id, { now: clock() });
            linkJobKeyword(db, known.id, kw.id, { now: clock() });
          }
          continue;
        }
        const reason = gate?.check(card);
        if (reason && GATE_BUCKETS.includes(reason)) {
          result.skipped[reason].push(card);
          stats.filtered++;
          continue;
        }
        if (ageFilter && !ageFilter(card.postedAt)) {
          result.skipped.age.push(card);
          stats.filtered++;
          continue;
        }
        queue.push({ card, kw, stats });
      }
      log(`    → ${stats.cards} card(s), ${queue.length - queuedBefore} new to check`);
    }
  }
  result.distinct = handled.size;

  // ── 2. duplicates (no page) and job pages (once each) ──
  const pendingKeys = new Set(); // company+title keys taken in this run (needed for dry runs)
  log(queue.length
    ? (searchOnly
      ? `  ${queue.length} new job(s) after the filters; storing them without opening their pages`
      : `  ${queue.length} new job(s) after the filters; reading their pages (at most ${Number.isFinite(maxDetails) ? maxDetails : 'all'})`)
    : '  No new jobs after the filters; no page to open');
  const linkAll = (jobId, c, kw) => {
    for (const kwId of [kw.id, ...(alsoFoundBy.get(String(c.sourceJobId)) || [])]) linkJobKeyword(db, jobId, kwId, { now: clock() });
  };
  for (const { card, kw, stats } of queue) {
    // Search-only stores cards without opening a page, so a stop (budget, session)
    // must not drop what the finished searches found: they already count as done today.
    if (stopped && !searchOnly) { result.deferred.push(card); continue; }
    const dup = findDuplicate(db, card, { days: dedupDays, today: clock() });
    const key = `${companyNorm(card.company)}\u0000${titleNorm(card.title)}`;
    const dupInRun = !dup && companyNorm(card.company) && titleNorm(card.title) && pendingKeys.has(key);
    if (dup || dupInRun) {
      stats.duplicates++;
      result.duplicates.push({ card, of: dup || null });
      if (!dryRun) {
        const jobId = insertJob(db, {
          ...card, source, stage: 'duplicate', dupOf: dup?.id ?? null, dupReason: 'company+title+date',
        }, { now: clock() });
        handled.set(String(card.sourceJobId), jobId);
        linkAll(jobId, card, kw);
      }
      continue;
    }
    if (searchOnly) {
      // The daily search: store it without a JD; a details chunk reads the page later.
      const row = { ...card, source, live: null, jdText: null, stage: 'new' };
      stats.newJobs++;
      result.inserted.push(row);
      pendingKeys.add(key);
      log(`    New: ${card.company} — ${card.title}`);
      if (!dryRun) {
        const jobId = insertJob(db, row, { now: clock() });
        row.id = jobId;
        handled.set(String(card.sourceJobId), jobId);
        linkAll(jobId, card, kw);
      }
      continue;
    }
    if (result.pagesOpened >= maxDetails) {
      result.deferred.push(card);
      continue;
    }
    let detail;
    try {
      detail = (await adapter.readJob(card)) || {};
    } catch (err) {
      if (err.fatal) { stop(err); result.deferred.push(card); continue; }
      detail = { live: 'uncertain' };
    }
    result.pagesOpened++;
    const live = detail.live || 'uncertain';
    const expired = live === 'expired';
    const row = {
      ...card, source,
      postedAt: Number.isFinite(card.postedAt) ? card.postedAt : detail.postedAt,
      workplace: detail.workplace, applicants: detail.applicants, employerUrl: detail.employerUrl, companyIndustry: detail.companyIndustry, companySize: detail.companySize,
      live, jdText: expired ? null : detail.jdText || null,
      stage: expired ? 'skipped' : 'new', skipReason: expired ? 'expired' : null,
    };
    if (expired) result.expired.push(row);
    else {
      stats.newJobs++;
      if (!row.jdText) result.noJd++;
      result.inserted.push(row);
      pendingKeys.add(key);
    }
    log(`    Job ${result.pagesOpened}: ${card.company} — ${card.title}: ${expired ? 'closed' : live}${expired || row.jdText ? '' : ' (no JD)'}`);
    if (!dryRun) {
      const jobId = insertJob(db, row, { now: clock() });
      row.id = jobId;
      handled.set(String(card.sourceJobId), jobId);
      linkAll(jobId, card, kw);
    }
  }

  // Pages that opened but never gave a JD mean the page was not the one we know
  // (logged out, new layout): not a complete run.
  if (result.inserted.length >= 3 && result.noJd === result.inserted.length) {
    const msg = `no job description read from any of ${result.pagesOpened} pages (logged out, or a LinkedIn page layout this scanner does not know)`;
    log(`  ERROR: ${msg}`);
    result.errors.push({ keyword: '*', location: '*', error: msg });
  }

  if (!dryRun) {
    for (const { kw, loc, stats } of perSearch.values()) {
      recordKeywordRun(db, { runId: result.runId, keywordId: kw.id, locationId: loc.id, ...stats });
    }
    finishRun(db, result.runId, {
      cards: result.cards, newJobs: result.inserted.length, duplicates: result.duplicates.length,
      pagesOpened: result.pagesOpened, errors: result.errors,
    }, { now: clock() });
  }
  return result;
}
