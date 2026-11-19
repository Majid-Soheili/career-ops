#!/usr/bin/env node

/**
 * scan-linkedin.mjs — LinkedIn job search with the user's own logged-in session.
 *
 * Fork-only feature (branch feature/linkedin-scan). Upstream career-ops does not
 * read behind a login (CONTRIBUTING.md); this script exists because the user
 * chose to search LinkedIn with their own account. Automated use of a logged-in
 * account is against LinkedIn's terms and can get the account restricted, so it
 * keeps page loads low: few keywords, capped pages, random pauses, no stealth
 * tricks and no CAPTCHA solving (a checkpoint waits for the user).
 *
 * Ported from the user's msLinked project (mslinked/auth.py, jobs.py, details.py).
 *
 * What it does (the LinkedIn adapter of the job database, lib/jobs-scan.mjs):
 *   1. Keywords and locations come from the job database (data/jobs/jobs.db),
 *      seeded once with `node jobs-db.mjs keywords seed`.
 *   2. Searches LinkedIn for jobs posted since the last run (first run: N days).
 *   3. Before opening any job page, skips jobs already in the database, what the
 *      shared admission gate drops (seen, blacklist, title, location), what
 *      max_posting_age_days drops, and stores same company + title from the
 *      past month as a duplicate.
 *   4. Opens each remaining job once: stores the JD and the live verdict
 *      (classifyLiveness on the job's own top card) in the database.
 *   5. Appends data/scan-history.tsv (source: linkedin). It does NOT write
 *      data/pipeline.md: a job goes to evaluation only via `jobs-db.mjs promote`.
 *
 * Usage:
 *   node scan-linkedin.mjs                 # scan into data/jobs/jobs.db
 *   node scan-linkedin.mjs --plan          # print keywords × locations and the window, no LinkedIn request
 *   node scan-linkedin.mjs --dry-run       # scan, but write nothing
 *   node scan-linkedin.mjs --login         # only sign in and save the session
 *   node scan-linkedin.mjs --check <url>   # is this LinkedIn job still open? (JSON)
 *   node scan-linkedin.mjs --backfill-industry [--limit N]
 *   node scan-linkedin.mjs --refetch-jd [--limit N]   # JD for new jobs stored without one
 *                                          # company industry + size for stored jobs: one page per company
 */

import { chromium } from 'playwright';
import { readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync } from 'fs';
import { join } from 'path';
import { loadYaml } from './lib/yaml-document.mjs';
import {
  appendToScanHistory,
  appendUnrecordedToScanHistory,
  buildPostingAgeFilter,
  BROWSER_PROCESS_ENV,
  DATA_ROOT as SCAN_DATA_ROOT,
  PORTALS_PATH,
} from './scan.mjs';
import { createAdmissionGate } from './lib/admission-gate.mjs';
import { getCareerOpsRoot, getProfilePath } from './path-resolver.mjs';
import { localToday } from './lib/local-today.mjs';
import { printScanSummaryHeader } from './lib/scan-summary-marker.mjs';
import { isMainModule } from './lib/is-main-module.mjs';
import { flagValue, hasFlag, validateFlags, safeIntFlag } from './lib/cli-flags.mjs';
import { browserLaunchOptions } from './lib/browser-launch.mjs';
import { classifyLiveness } from './liveness-core.mjs';
import {
  resolveLinkedinConfig,
  windowSeconds,
  buildSearchUrl,
  cardToOffer,
  cleanDescription,
  parsePostedAgo,
  parseWorkplaceType,
  parseCompanyIndustry,
  parseCompanySize,
  linkedinJobId,
  jobUrl,
  PAGE_SIZE,
  DEFAULTS,
} from './lib/linkedin-search.mjs';
import {
  openJobsDb, jobsDbPath, getSource, setSourceLastRun, enabledKeywords, enabledLocations, DEFAULT_DEDUP_DAYS,
  setCompanyFacts, findJobByUrl, setLive, setJd, jobsWithoutJd, skipJob,
} from './lib/jobs-db.mjs';
import { runSourceScan } from './lib/jobs-scan.mjs';

// ── Paths ────────────────────────────────────────────────────────────

const DATA_ROOT = getCareerOpsRoot();
const STATE_DIR = join(DATA_ROOT, 'data', '.linkedin');
const STATE_FILE = join(STATE_DIR, 'state.json');
const LAST_RUN_FILE = join(STATE_DIR, 'last-run.json');

const LOGIN_URL = 'https://www.linkedin.com/login';
const FEED_URL = 'https://www.linkedin.com/feed/';
const CHECKPOINT_TIMEOUT_MS = 180_000;

// ── Args ─────────────────────────────────────────────────────────────

const KNOWN_FLAGS = ['--dry-run', '--plan', '--login', '--check', '--no-record', '--backfill-industry', '--refetch-jd', '--limit', '--days', '--max-pages', '--max-details', '--headless', '--headed', '--help', '-h'];
const VALUE_FLAGS = ['--check', '--days', '--max-pages', '--max-details', '--limit'];

const USAGE = `Usage:
  node scan-linkedin.mjs                   # scan LinkedIn into the job database (data/jobs/jobs.db)
  node scan-linkedin.mjs --plan            # print keywords × locations and date window, no LinkedIn request
  node scan-linkedin.mjs --dry-run         # scan, but write nothing
  node scan-linkedin.mjs --login           # sign in (solve any checkpoint in the window) and save the session
  node scan-linkedin.mjs --check <url>     # live check of one LinkedIn job (JSON); --no-record skips scan-history
  node scan-linkedin.mjs --backfill-industry [--limit N]  # company industry and size for stored jobs (one page per company)
  node scan-linkedin.mjs --refetch-jd [--limit N]         # read the JD again for new jobs stored without one
  Options: --days N (force the date window) --max-pages N --max-details N
           --headed (show the browser window; default is headless, --login is always headed)`;

const args = process.argv.slice(2);

// ── Small helpers ────────────────────────────────────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pause = (lowS, highS) => sleep((lowS + Math.random() * (highS - lowS)) * 1000);

function readYamlIfExists(path) {
  return existsSync(path) ? loadYaml(readFileSync(path, 'utf-8')) || {} : {};
}

async function loadEnv() {
  try {
    const { config } = await import('dotenv');
    config({ path: join(DATA_ROOT, '.env'), quiet: true });
  } catch {
    // dotenv optional: fall back to exported variables.
  }
}

// The date window lives in jobs.db (sources.last_run_at, seeded from
// last-run.json on first open). last-run.json is still written so an older
// checkout of the scanner keeps the same window.
function writeLastRunFile(isoTime) {
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(LAST_RUN_FILE, JSON.stringify({ lastSuccessfulRunAt: isoTime }, null, 2) + '\n');
}

// ── Browser session (port of mslinked/auth.py) ──────────────────────

async function openBrowser({ headless }) {
  mkdirSync(STATE_DIR, { recursive: true });
  const browser = await chromium.launch(browserLaunchOptions(
    { headless, slowMo: 50 },
    { projectRoot: SCAN_DATA_ROOT, processEnv: BROWSER_PROCESS_ENV },
  ));
  const context = await browser.newContext({
    storageState: existsSync(STATE_FILE) ? STATE_FILE : undefined,
    locale: 'en-US',
    viewport: { width: 1280, height: 860 },
  });
  const page = await context.newPage();
  return { browser, context, page };
}

async function isLoggedIn(page) {
  // LinkedIn sets li_at only for an authenticated session; the URL alone is not reliable.
  const cookies = await page.context().cookies('https://www.linkedin.com');
  return cookies.some((c) => c.name === 'li_at');
}

const isCheckpoint = (page) => /\/checkpoint|\/challenge/.test(page.url());

/** The session ended mid-run (logged out, bot check). Fatal: the scan stops, the window stays. */
export class SessionLostError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionLostError';
    this.fatal = true;
  }
}

/**
 * After every page load: still logged in? LinkedIn can end the session in the
 * middle of a run and then serve its public pages, which look like empty
 * searches and jobs without a description.
 */
async function assertSession(page) {
  const url = page.url();
  const title = await page.title().catch(() => '');
  if (/\/(uas\/login|login|authwall|checkpoint|challenge)\b/.test(new URL(url).pathname) || /just a moment/i.test(title) || !(await isLoggedIn(page))) {
    throw new SessionLostError('LinkedIn ended the session (logged out or a bot check). Stopped; wait a while, then run `node scan-linkedin.mjs --login`.');
  }
}

async function waitFor(predicate, timeoutMs, stepMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(stepMs);
  }
  return predicate();
}

/**
 * Make sure the page carries a logged-in session, then save it.
 * Order: saved session → .env credentials → the user signing in by hand in the
 * window. A checkpoint (2FA, captcha, email code) is always left to the user.
 */
async function ensureLoggedIn(page, { headless }) {
  if (existsSync(STATE_FILE)) {
    try {
      await page.goto(FEED_URL, { waitUntil: 'domcontentloaded' });
    } catch {
      await pause(2, 4);
      await page.goto(FEED_URL, { waitUntil: 'domcontentloaded' });
    }
    await pause(0.6, 1.6);
    if (await isLoggedIn(page)) {
      console.log('  LinkedIn: using the saved session.');
      return;
    }
    console.log('  LinkedIn: saved session expired, signing in again.');
  }

  await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded' });
  await pause(0.6, 1.6);
  const username = process.env.LINKEDIN_USERNAME?.trim();
  const password = process.env.LINKEDIN_PASSWORD;

  if (username && password) {
    const user = page.locator('input[type=email]:visible, input#username:visible').first();
    const pass = page.locator('input[type=password]:visible').first();
    await user.click();
    await user.pressSequentially(username, { delay: 40 + Math.random() * 70 });
    await pause(0.3, 0.8);
    await pass.click();
    await pass.pressSequentially(password, { delay: 40 + Math.random() * 70 });
    await pause(0.3, 0.8);
    await pass.press('Enter');
    await waitFor(async () => (await isLoggedIn(page)) || isCheckpoint(page), 20_000);
  } else if (headless) {
    throw new Error('No saved LinkedIn session and no LINKEDIN_USERNAME / LINKEDIN_PASSWORD in .env. Run `node scan-linkedin.mjs --login` (headed) once.');
  } else {
    console.log(`  LinkedIn: no credentials in .env — sign in yourself in the browser window (waiting up to ${CHECKPOINT_TIMEOUT_MS / 1000}s).`);
  }

  if (!(await isLoggedIn(page))) {
    if (headless) throw new Error('LinkedIn asked for verification. Run `node scan-linkedin.mjs --login` (headed) and complete it there.');
    console.log(`  LinkedIn: verification needed — complete it in the browser window (waiting up to ${CHECKPOINT_TIMEOUT_MS / 1000}s).`);
    const ok = await waitFor(() => isLoggedIn(page), CHECKPOINT_TIMEOUT_MS, 2000);
    if (!ok) throw new Error('LinkedIn sign-in did not complete (bad credentials, or the checkpoint timed out).');
  }

  await page.context().storageState({ path: STATE_FILE });
  chmodSync(STATE_FILE, 0o600); // session cookies: owner-only
  console.log(`  LinkedIn: signed in, session saved to ${STATE_FILE}`);
}

// ── Search (port of mslinked/jobs.py) ───────────────────────────────

// New LinkedIn jobs UI (seen 2026-11-14): each result card is a
// <div componentkey="job-card-component-ref-{jobId}"> holding <p> lines in this order:
// title, company, location, (salary), then a footer such as "Posted 3 days ago" / "Promoted".
const CARD_SELECTOR = '[componentkey^="job-card-component-ref-"]';

// textContent, not innerText: cards scrolled out of view are hidden and have no innerText.
const extractCards = (els) => {
  const byId = new Map();
  for (const el of els) {
    const jobId = (el.getAttribute('componentkey') || '').replace('job-card-component-ref-', '');
    if (!/^\d+$/.test(jobId) || byId.get(jobId)?.title) continue;
    const clean = (n) => (n ? n.textContent.replace(/\s+/g, ' ').trim() : '');
    const ps = [...el.querySelectorAll('p')];
    // The visible title is the aria-hidden copy; the other copy adds " (Verified job)".
    const titleP = el.querySelector('p span[aria-hidden="true"]')?.closest('p') || ps[0];
    const i = ps.indexOf(titleP);
    const titleSpan = titleP?.querySelector(':scope > span[aria-hidden="true"]');
    byId.set(jobId, {
      job_id: jobId,
      title: clean(titleSpan) || clean(titleP),
      company: i >= 0 ? clean(ps[i + 1]) : '',
      location: i >= 0 ? clean(ps[i + 2]) : '',
      posted_text: ps.map(clean).find((t) => /\bago\b/i.test(t)) || '',
    });
  }
  return [...byId.values()];
};

async function totalResults(page) {
  const text = await page.locator('[componentkey="searchResultsHeaderComponent"]').first().textContent({ timeout: 3000 }).catch(() => '');
  const m = String(text || '').match(/([\d.,]+)(\+?)\s+results?/i);
  if (!m || m[2]) return null; // "99+ results" says nothing exact
  return Number(m[1].replace(/[.,]/g, ''));
}

async function scrapeResultsPage(page) {
  try {
    await page.locator(CARD_SELECTOR).first().waitFor({ timeout: 15_000 });
  } catch {
    return []; // no results, or the page did not load
  }
  // Cards load as the results list scrolls; scroll it until the count stops growing.
  let count = -1;
  for (let round = 0; round < 15; round++) {
    await page.evaluate((sel) => {
      let box = document.querySelector(sel);
      while (box && box.scrollHeight <= box.clientHeight + 5) box = box.parentElement;
      (box || document.scrollingElement).scrollBy(0, 1200);
    }, CARD_SELECTOR);
    await page.waitForTimeout(500 + Math.random() * 400);
    const current = await page.evaluate((sel) => new Set([...document.querySelectorAll(sel)].map((e) => e.getAttribute('componentkey'))).size, CARD_SELECTOR);
    if (current === count && round >= 3) break;
    count = current;
  }
  return page.locator(CARD_SELECTOR).evaluateAll(extractCards);
}

async function searchOne(page, { keyword, location, geoId, distanceKm, windowS, jobTypes, maxPages }) {
  const found = new Map();
  let total = null;
  let pages = 0;
  for (let p = 0; p < maxPages; p++) {
    await page.goto(buildSearchUrl({ keyword, location, geoId, distanceKm, windowS, jobTypes, page: p }), { waitUntil: 'domcontentloaded' });
    await pause(2, 4);
    await assertSession(page);
    if (p === 0) total = await totalResults(page);
    const cards = await scrapeResultsPage(page);
    const fresh = cards.filter((c) => c.job_id && !found.has(c.job_id));
    for (const c of fresh) found.set(c.job_id, c);
    if (fresh.length === 0 || cards.length < PAGE_SIZE || (total != null && found.size >= total)) { pages = p + 1; break; }
    pages = p + 1;
    await pause(3, 6);
  }
  return { cards: [...found.values()], pages };
}

// ── Job page (port of mslinked/details.py) ──────────────────────────

const ABOUT_JOB = '[componentkey^="JobDetails_AboutTheJob_"]';
// "About the company" below the JD: name, followers, industry, size.
const ABOUT_COMPANY = '[componentkey^="JobDetails_AboutTheCompany_"]';

// Reads only this job: the header above "About the job" and the JD itself.
// Apply controls are taken from before the JD in document order, so the
// "similar jobs" cards further down cannot make a closed job look open.
const extractJobPage = ([aboutSelector, companySelector]) => {
  const about = document.querySelector(aboutSelector);
  const company = document.querySelector(companySelector);
  const main = document.querySelector('main') || document.body;
  const mainText = main.innerText || '';
  const cut = mainText.indexOf('About the job');
  const header = cut > 0 ? mainText.slice(0, cut) : mainText.slice(0, 1500);
  const applyControls = [];
  for (const el of main.querySelectorAll('button, a')) {
    if (about && !(el.compareDocumentPosition(about) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
    const label = `${el.innerText || ''} ${el.getAttribute('aria-label') || ''}`.replace(/\s+/g, ' ').trim();
    if (/apply/i.test(label)) applyControls.push(label);
  }
  return {
    header,
    description: about ? (about.innerText || about.textContent) : null,
    applyControls,
    aboutCompany: company ? company.innerText : '',
    finalUrl: location.href,
  };
};

/**
 * Open one job page and read it. Returns the JD, header facts and a liveness
 * verdict from classifyLiveness on this job's own header + JD.
 */
async function readJobPage(page, url) {
  let status = 0;
  try {
    const response = await page.goto(url, { waitUntil: 'domcontentloaded' });
    status = response?.status() ?? 0;
  } catch (err) {
    return { verdict: { result: 'uncertain', code: 'navigation_failed', reason: err.message } };
  }
  await assertSession(page);
  let loaded = true;
  try {
    await page.locator(ABOUT_JOB).first().waitFor({ timeout: 15_000 });
    // The box renders empty and fills in about a second later; wait for real text.
    await page.waitForFunction(
      (sel) => (document.querySelector(sel)?.textContent || '').replace(/About the job/i, '').trim().length > 100,
      ABOUT_JOB, { timeout: 15_000 },
    );
  } catch {
    loaded = false;
  }
  if (loaded) {
    // The company box sits below the JD and renders late; one short wait, no retry.
    try {
      await page.mouse.wheel(0, 3000);
      await page.waitForFunction((sel) => /employees/i.test(document.querySelector(sel)?.innerText || ''), ABOUT_COMPANY, { timeout: 6_000 });
    } catch { /* no industry: the job is still stored */ }
  }
  const raw = await page.evaluate(extractJobPage, [ABOUT_JOB, ABOUT_COMPANY]);
  const description = cleanDescription(raw.description);
  const verdict = classifyLiveness({
    status,
    requestedUrl: url,
    finalUrl: raw.finalUrl,
    bodyText: `${raw.header}\n${description}`,
    applyControls: raw.applyControls,
  });
  // A login wall or an unrendered page is unconfirmed, never closed (AGENTS.md).
  if (!loaded && verdict.result === 'expired' && verdict.code !== 'expired_body' && verdict.code !== 'http_gone') {
    return { description: '', header: raw.header, verdict: { result: 'uncertain', code: 'jd_not_loaded', reason: 'job description did not render' } };
  }
  return { description, header: raw.header, industry: parseCompanyIndustry(raw.aboutCompany), size: parseCompanySize(raw.aboutCompany), verdict };
}

// ── --check <url> ────────────────────────────────────────────────────

/**
 * Live check of LinkedIn job URLs in one browser session (no model, one page
 * each). Returns [{ url, result, code, reason }] in input order; a URL that is
 * not a LinkedIn job comes back `uncertain`. Used by --check and by
 * `jobs-db.mjs promote`.
 */
export async function checkLinkedinJobs(urls, { headless = true } = {}) {
  const out = [];
  const { browser, context, page } = await openBrowser({ headless });
  try {
    await ensureLoggedIn(page, { headless });
    for (const [i, raw] of urls.entries()) {
      const jobId = linkedinJobId(raw);
      if (!jobId) { out.push({ url: raw, result: 'uncertain', code: 'not_linkedin', reason: 'not a LinkedIn job URL' }); continue; }
      if (i > 0) await pause(2.5, 5);
      const { verdict } = await readJobPage(page, jobUrl(jobId));
      out.push({ url: raw, ...verdict });
    }
  } finally {
    await context.close();
    await browser.close();
  }
  return out;
}

async function runCheck(rawUrl, { headless, record }) {
  const jobId = linkedinJobId(rawUrl);
  if (!jobId) {
    console.error(`Not a LinkedIn job URL: ${rawUrl}`);
    process.exit(2);
  }
  const url = jobUrl(jobId);
  const [checked] = await checkLinkedinJobs([url], { headless });
  const result = { ...checked, url };
  // Keep the job database current, so `promote` can reuse this check.
  let db = null;
  try {
    db = await openJobsDb({ path: jobsDbPath(DATA_ROOT), dataRoot: DATA_ROOT });
    const job = findJobByUrl(db, url);
    if (job) setLive(db, job.id, result.result);
  } catch { /* the database is optional for a one-off check */ } finally {
    db?.close();
  }
  let recorded = 0;
  if (record && result.result === 'expired') {
    const { recordExpiredVerdicts } = await import('./check-liveness.mjs');
    recorded = await recordExpiredVerdicts([{ url, result: 'expired' }]);
  }
  console.log(JSON.stringify({ ...result, recorded }, null, 2));
  process.exit(result.result === 'active' ? 0 : 1);
}

// ── --backfill-industry ──────────────────────────────────────────────

/**
 * Company industry and size for jobs stored before they were read during the
 * scan: opens the newest job page of each company missing either (one page per
 * company) and sets them on all that company's jobs. Run `jobs-screen.mjs --rescore` after.
 */
const BACKFILL_MAX_EMPTY_IN_A_ROW = 5;

async function runIndustryBackfill({ headless, limit }) {
  const db = await openJobsDb({ path: jobsDbPath(DATA_ROOT), dataRoot: DATA_ROOT });
  const companies = db.prepare(`
    SELECT company_norm, company, url FROM jobs j
    WHERE source = 'linkedin' AND (company_industry IS NULL OR company_size IS NULL)
      AND id = (SELECT MAX(id) FROM jobs k WHERE k.company_norm = j.company_norm AND k.source = 'linkedin'
                AND (k.company_industry IS NULL OR k.company_size IS NULL))
    ORDER BY id`).all();
  const todo = Number.isInteger(limit) && limit > 0 ? companies.slice(0, limit) : companies;
  console.log(`Company industry / size: ${companies.length} compan${companies.length === 1 ? 'y' : 'ies'} without one; opening ${todo.length} page(s).`);
  if (!todo.length) { db.close(); return; }
  const { browser, context, page } = await openBrowser({ headless });
  let found = 0;
  let emptyInARow = 0;
  try {
    await ensureLoggedIn(page, { headless });
    for (const [i, c] of todo.entries()) {
      const { industry, size } = await readJobPage(page, c.url);
      const n = setCompanyFacts(db, c.company_norm, { industry, size });
      if (industry) found++;
      emptyInARow = industry || size ? 0 : emptyInARow + 1;
      console.log(`  [${i + 1}/${todo.length}] ${c.company}: ${industry || '(no industry)'} · ${size ? `${size} employees` : '(no size)'}${n > 1 ? ` (${n} jobs)` : ''}`);
      // Many empty pages in a row = LinkedIn is throttling, not missing boxes: stop, run again later.
      if (emptyInARow >= BACKFILL_MAX_EMPTY_IN_A_ROW) {
        console.log(`  Stopped: ${emptyInARow} pages in a row without the company box (LinkedIn may be throttling). Run again later.`);
        break;
      }
      await pause(2.5, 5);
    }
  } finally {
    await context.close();
    await browser.close();
    db.close();
  }
  console.log(`Found ${found}/${todo.length}. Next: node jobs-screen.mjs --rescore`);
}

// ── --refetch-jd ─────────────────────────────────────────────────────

/**
 * Jobs stored at stage `new` without a JD (the page did not render, or the
 * session ended mid-scan): open each page again and store the JD, the live
 * verdict and the company facts. A closed job is marked skipped.
 */
async function runRefetchJd({ headless, limit }) {
  const db = await openJobsDb({ path: jobsDbPath(DATA_ROOT), dataRoot: DATA_ROOT });
  const all = jobsWithoutJd(db, 'linkedin');
  const todo = Number.isInteger(limit) && limit > 0 ? all.slice(0, limit) : all;
  console.log(`Jobs without a JD: ${all.length}; opening ${todo.length} page(s).`);
  if (!todo.length) { db.close(); return; }
  const { browser, context, page } = await openBrowser({ headless });
  let got = 0;
  try {
    await ensureLoggedIn(page, { headless });
    for (const [i, job] of todo.entries()) {
      if (i > 0) await pause(2.5, 5);
      const { description, industry, size, verdict } = await readJobPage(page, job.url);
      setLive(db, job.id, verdict.result);
      setCompanyFacts(db, job.company_norm, { industry, size });
      let note;
      if (verdict.result === 'expired') { skipJob(db, job.id, 'expired'); note = 'closed, skipped'; }
      else if (setJd(db, job.id, description)) { got++; note = 'JD stored'; }
      else note = `no JD (${verdict.result})`;
      console.log(`  [${i + 1}/${todo.length}] #${job.id} ${job.company} — ${job.title}: ${note}`);
    }
  } finally {
    await context.close();
    await browser.close();
    db.close();
  }
  console.log(`JD stored for ${got}/${todo.length}. Next: node jobs-screen.mjs`);
}

// ── Scan ─────────────────────────────────────────────────────────────

function scanLimits(portals) {
  const raw = portals?.linkedin_search || {};
  const n = Number(raw.max_keywords);
  const d = Number(portals?.job_db?.dedup_days);
  return {
    maxKeywords: Number.isInteger(n) && n > 0 ? n : DEFAULTS.maxKeywords,
    dedupDays: Number.isInteger(d) && d > 0 ? d : DEFAULT_DEDUP_DAYS,
  };
}

function printPlan({ keywords, locations, cfg, windowS, lastRunAt, maxKeywords, totalKeywords }) {
  console.log(`  Keywords (${keywords.length}${totalKeywords > keywords.length ? ` of ${totalKeywords} enabled, max_keywords ${maxKeywords}` : ''}, from data/jobs/jobs.db): ${keywords.map((k) => k.keyword).join(', ') || '(none)'}`);
  console.log(`  Locations: ${locations.map((l) => l.name + (l.geo_id ? ` [geoId ${l.geo_id}]` : ' [NO geoId — will be skipped]') + (l.distance_km != null ? ` (${l.distance_km} km)` : '')).join(', ') || '(none)'}`);
  console.log(`  Searches: ${keywords.length * locations.length} (keyword × location), up to ${cfg.maxPages} page(s) each`);
  console.log(`  Window: jobs posted in the last ${(windowS / 3600).toFixed(1)} h${lastRunAt ? ` (last run ${lastRunAt})` : ' (first run)'}`);
  console.log(`  Job pages opened: at most ${cfg.maxDetails}; job types: ${cfg.jobTypes || 'any'}`);
}

/** Keywords and locations for this run from the DB, or null (with a message) when there is nothing to search. */
function searchPlan(db, maxKeywords) {
  const all = enabledKeywords(db, 'linkedin');
  const keywords = all.slice(0, maxKeywords);
  const locations = enabledLocations(db, 'linkedin');
  if (!all.length || !locations.length) {
    console.error(`\nNothing to search: ${!all.length ? 'no enabled keywords' : 'no enabled locations'} in data/jobs/jobs.db.`);
    console.error('Run `node jobs-db.mjs keywords seed` once (copies them from portals.yml / config/profile.yml),');
    console.error('or add them: `node jobs-db.mjs keywords add "AI Engineer"`, `node jobs-db.mjs locations add "Germany" --geo-id 101282230`.');
    return null;
  }
  return { keywords, locations, totalKeywords: all.length };
}

/** LinkedIn as a source adapter for lib/jobs-scan.mjs. */
function linkedinAdapter(page, { windowS, cfg, now }) {
  return {
    locationError: (loc) => (loc.geo_id
      ? null
      : `no LinkedIn geoId (LinkedIn would silently search the account's own location) — set one: node jobs-db.mjs locations add "${loc.name}" --geo-id N --source linkedin`),
    async search(kw, loc) {
      const { cards, pages } = await searchOne(page, {
        keyword: kw.keyword, location: loc.name, geoId: loc.geo_id, distanceKm: loc.distance_km,
        windowS, jobTypes: cfg.jobTypes, maxPages: cfg.maxPages,
      });
      await pause(3, 6);
      const offers = cards.map((c) => cardToOffer(c, now)).filter(Boolean).map((o) => ({ ...o, sourceJobId: o.jobId }));
      return { cards: offers, pages };
    },
    async readJob(card) {
      const { description, header, industry, size, verdict } = await readJobPage(page, card.url);
      await pause(2.5, 5);
      return {
        live: verdict.result,
        companyIndustry: industry || null,
        companySize: size || null,
        jdText: description || null,
        workplace: parseWorkplaceType(header),
        applicants: (String(header || '').match(/[^·\n]*\b(?:applicants?|clicked apply)\b[^·\n]*/i)?.[0] || '').trim(),
        postedAt: parsePostedAgo(header, now),
      };
    },
  };
}

async function runScan(cfg, portals, { headless, dryRun, days }) {
  const startedAt = new Date();
  const { maxKeywords, dedupDays } = scanLimits(portals);
  const db = await openJobsDb({ path: jobsDbPath(DATA_ROOT), dataRoot: DATA_ROOT });
  try {
    const plan = searchPlan(db, maxKeywords);
    const lastRunAt = getSource(db, 'linkedin')?.last_run_at || null;
    const windowS = windowSeconds({ lastRunAt, now: startedAt.getTime(), firstRunDays: cfg.firstRunDays, days });
    if (!plan) process.exit(1);
    printPlan({ ...plan, cfg, windowS, lastRunAt, maxKeywords });

    const gate = createAdmissionGate({ config: portals });
    const ageFilter = buildPostingAgeFilter(portals.max_posting_age_days, startedAt.getTime());
    const date = localToday();

    const { browser, context, page } = await openBrowser({ headless });
    let r;
    try {
      await ensureLoggedIn(page, { headless });
      r = await runSourceScan({
        db, source: 'linkedin', adapter: linkedinAdapter(page, { windowS, cfg, now: startedAt.getTime() }),
        keywords: plan.keywords, locations: plan.locations, gate, ageFilter,
        maxDetails: cfg.maxDetails, dedupDays, dryRun, windowHours: windowS / 3600,
      });
    } finally {
      await context.close();
      await browser.close();
    }

    const complete = r.errors.length === 0 && r.deferred.length === 0;
    if (!dryRun) {
      if (r.inserted.length) await appendToScanHistory(r.inserted, date, 'added');
      await appendUnrecordedToScanHistory(r.skipped.title, date, 'skipped_title');
      await appendUnrecordedToScanHistory(r.skipped.location, date, 'skipped_location');
      await appendUnrecordedToScanHistory(r.skipped.age, date, 'skipped_age');
      await appendUnrecordedToScanHistory(r.skipped.seen, date, 'skipped_dup');
      await appendUnrecordedToScanHistory(r.duplicates.map((d) => d.card), date, 'skipped_dup');
      await appendUnrecordedToScanHistory(r.expired, date, 'skipped_expired');
      // Only a run that searched everything and opened every candidate moves the window forward.
      if (complete) {
        setSourceLastRun(db, 'linkedin', startedAt.toISOString());
        writeLastRunFile(startedAt.toISOString());
      }
    }

    printScanSummaryHeader('LinkedIn Scan', date);
    console.log(`Searches:           ${r.searches}`);
    console.log(`Result cards:       ${r.cards} (${r.distinct} distinct jobs)`);
    console.log(`Already in DB:      ${r.known}`);
    console.log(`Already seen:       ${r.skipped.seen.length}`);
    console.log(`Filtered by title:  ${r.skipped.title.length}`);
    console.log(`Filtered location:  ${r.skipped.location.length}`);
    console.log(`Blacklisted:        ${r.skipped.blacklisted.length}`);
    console.log(`Too old:            ${r.skipped.age.length}`);
    console.log(`Duplicates:         ${r.duplicates.length} (same company + title in the past ${dedupDays} days)`);
    console.log(`Job pages opened:   ${r.pagesOpened}`);
    console.log(`Closed on LinkedIn: ${r.expired.length}`);
    console.log(`New jobs:           ${r.inserted.length}${r.noJd ? ` (${r.noJd} without JD)` : ''}`);
    if (r.deferred.length) console.log(`Not opened (cap):   ${r.deferred.length} — over max_details ${cfg.maxDetails}; the next run picks them up`);

    if (r.errors.length) {
      console.log(`\nErrors (${r.errors.length}):`);
      for (const e of r.errors) console.log(`  ✗ "${e.keyword}" in ${e.location}: ${e.error}`);
    }
    if (!complete && !dryRun) console.log('\nThe date window was not moved forward (errors or jobs over the page cap).');
    if (r.inserted.length) {
      console.log('\nNew jobs:');
      for (const o of r.inserted) console.log(`  + #${o.id ?? '-'} ${o.company} | ${o.title} | ${o.location || 'N/A'}${o.workplace && !(o.location || '').includes(o.workplace) ? ` (${o.workplace})` : ''}`);
    }
    console.log(dryRun ? '\n(dry run — nothing saved)' : '\nSaved to data/jobs/jobs.db (nothing written to data/pipeline.md).');
    console.log('→ `node jobs-db.mjs shortlist` lists them; `node jobs-db.mjs show <id>` to read one;');
    console.log('  `node jobs-db.mjs promote <id>` sends it to evaluation.');
  } finally {
    db.close();
  }
}

// ── Main ─────────────────────────────────────────────────────────────

async function main() {
  await loadEnv();
  // Headless (invisible) by default so scans and checks don't open windows
  // over the user's work. --headed shows the browser; --login is always
  // headed because the user may have to solve a checkpoint there.
  const headless = !hasFlag(args, '--headed') && !hasFlag(args, '--login');

  if (hasFlag(args, '--check')) {
    const url = flagValue(args, '--check');
    if (!url || url.startsWith('--')) {
      console.error('Error: --check requires a LinkedIn job URL');
      process.exit(2);
    }
    return runCheck(url, { headless, record: !hasFlag(args, '--no-record') });
  }

  if (hasFlag(args, '--refetch-jd')) {
    const limit = hasFlag(args, '--limit') ? safeIntFlag(flagValue(args, '--limit'), null) : null;
    return runRefetchJd({ headless, limit });
  }

  if (hasFlag(args, '--backfill-industry')) {
    const limit = hasFlag(args, '--limit') ? safeIntFlag(flagValue(args, '--limit'), null) : null;
    return runIndustryBackfill({ headless, limit });
  }

  if (hasFlag(args, '--login')) {
    const { browser, context, page } = await openBrowser({ headless });
    try {
      await ensureLoggedIn(page, { headless });
    } finally {
      await context.close();
      await browser.close();
    }
    return;
  }

  const portals = readYamlIfExists(PORTALS_PATH);
  const profile = readYamlIfExists(getProfilePath());
  const cfg = resolveLinkedinConfig(portals, profile);
  if (hasFlag(args, '--max-pages')) cfg.maxPages = safeIntFlag(flagValue(args, '--max-pages'), cfg.maxPages);
  if (hasFlag(args, '--max-details')) cfg.maxDetails = safeIntFlag(flagValue(args, '--max-details'), cfg.maxDetails);
  const days = hasFlag(args, '--days') ? safeIntFlag(flagValue(args, '--days'), null) : null;

  if (!cfg.enabled) {
    console.log('LinkedIn scan is off: add `linkedin_search:` (enabled: true) to portals.yml.');
    return;
  }

  if (hasFlag(args, '--plan')) {
    const { maxKeywords } = scanLimits(portals);
    const db = await openJobsDb({ path: jobsDbPath(DATA_ROOT), dataRoot: DATA_ROOT });
    try {
      const plan = searchPlan(db, maxKeywords);
      if (!plan) process.exit(1);
      const lastRunAt = getSource(db, 'linkedin')?.last_run_at || null;
      printPlan({ ...plan, cfg, windowS: windowSeconds({ lastRunAt, firstRunDays: cfg.firstRunDays, days }), lastRunAt, maxKeywords });
    } finally {
      db.close();
    }
    return;
  }

  await runScan(cfg, portals, { headless, dryRun: hasFlag(args, '--dry-run'), days });
}

if (isMainModule(import.meta.url)) {
  validateFlags(args, KNOWN_FLAGS, USAGE, { valueFlags: VALUE_FLAGS, requireOperand: true });
  main().catch((err) => {
    console.error('Fatal:', err.message);
    process.exit(1);
  });
}
