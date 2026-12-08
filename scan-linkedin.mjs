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
 * The daily rhythm (one chunk per call; run it every hour or so):
 *   1. Search, once per local day: result pages only. Keywords and locations
 *      come from the job database (data/jobs/jobs.db). Jobs already in the
 *      database, what the admission gate drops (seen, blacklist, title,
 *      location), what max_posting_age_days drops are skipped; same company +
 *      title from the past month is stored as a duplicate; every other job is
 *      stored at stage `new` with title, company and location, without a JD.
 *      A search day cut short by the page budget resumes with the searches not
 *      yet done today.
 *   2. Details, the rest of the day: small chunks that open the job pages of
 *      jobs stored without a JD and store the JD, the live verdict and the
 *      company industry / size. A closed job is marked skipped.
 *   Every page load is logged in the database and counted against the page
 *   budget (portals.yml → linkedin_search.budget, lib/linkedin-budget.mjs):
 *   a rolling per-hour cap, a per-day cap, active hours, a gap between chunks
 *   and a wait between any two page loads. When LinkedIn ends the session the
 *   source goes on cool-down for hours and every LinkedIn command refuses.
 *   It appends data/scan-history.tsv (source: linkedin) and does NOT write
 *   data/pipeline.md: a job goes to evaluation only via `jobs-db.mjs promote`.
 *
 * Usage:
 *   node scan-linkedin.mjs                 # one chunk: today's search if not done, else job pages
 *   node scan-linkedin.mjs --search        # the search part only (resumes today's search)
 *   node scan-linkedin.mjs --details [--limit N]   # one chunk of job pages (JD + company)
 *   node scan-linkedin.mjs --plan          # keywords × locations, window and budget, no LinkedIn request
 *   node scan-linkedin.mjs --dry-run       # search, but write nothing
 *   node scan-linkedin.mjs --login         # only sign in and save the session
 *   node scan-linkedin.mjs --check <url>   # is this LinkedIn job still open? (JSON)
 *   node scan-linkedin.mjs --backfill-industry [--limit N]   # company industry + size: one page per company
 */

import { chromium } from './lib/hardened-chromium.mjs';
import {
  resolveBudget, chunkAllowed, pagesLeft, localDayStart, formatWhen, randomMs,
} from './lib/linkedin-budget.mjs';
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
  recordPageLoad, pageLoadTimesSince, lastPageLoadAt, setCooldown, activeCooldown,
  searchesDoneSince, searchFailuresSince, firstSearchRunSince, setJobDetails, startRun, finishRun,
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

const KNOWN_FLAGS = ['--dry-run', '--plan', '--login', '--check', '--no-record', '--backfill-industry', '--refetch-jd', '--search', '--details', '--limit', '--days', '--max-pages', '--headless', '--headed', '--help', '-h'];
const VALUE_FLAGS = ['--check', '--days', '--max-pages', '--limit'];

const USAGE = `Usage:
  node scan-linkedin.mjs                   # one chunk: today's search if not done yet, else job pages (JD + company)
  node scan-linkedin.mjs --search          # the daily search only (result pages; resumes where it stopped today)
  node scan-linkedin.mjs --details [--limit N]  # one chunk of job pages for jobs stored without a JD
  node scan-linkedin.mjs --plan            # keywords × locations, date window and page budget; no LinkedIn request
  node scan-linkedin.mjs --dry-run         # search, but write nothing
  node scan-linkedin.mjs --login           # sign in (solve any checkpoint in the window) and save the session
  node scan-linkedin.mjs --check <url>     # live check of one LinkedIn job (JSON); --no-record skips scan-history
  node scan-linkedin.mjs --backfill-industry [--limit N]  # company industry and size for stored jobs (one page per company)
  Options: --days N (force the date window) --max-pages N
           --headed (show the browser window; default is headless, --login is always headed)
  Every page load counts against portals.yml → linkedin_search.budget (per hour, per day,
  active hours, gap between chunks). --search / --details skip only the gap.`;

const args = process.argv.slice(2);

// ── Small helpers ────────────────────────────────────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pause = (lowS, highS) => sleep((lowS + Math.random() * (highS - lowS)) * 1000);
const pauseIn = (range) => sleep(randomMs(range));

// ── Page budget guard ────────────────────────────────────────────────
//
// Every LinkedIn page load goes through go(): it refuses during a cool-down or
// over the per-hour / per-day cap, waits out the minimum gap since the last
// load (also one made by another process), and logs the load in jobs.db.

/** The page budget is used up (or the source is on cool-down). Fatal: the chunk stops cleanly. */
export class BudgetError extends Error {
  constructor(message, nextAt = null) {
    super(message);
    this.name = 'BudgetError';
    this.fatal = true;
    this.budget = true;
    this.nextAt = nextAt;
  }
}

let guard = null; // { db, budget, ignoreCooldown }

async function openGuard({ ignoreCooldown = false } = {}) {
  if (guard) return guard;
  const db = await openJobsDb({ path: jobsDbPath(DATA_ROOT), dataRoot: DATA_ROOT });
  guard = { db, budget: resolveBudget(readYamlIfExists(PORTALS_PATH)), ignoreCooldown };
  return guard;
}

function closeGuard() {
  guard?.db.close();
  guard = null;
}

/** Page loads left right now, from the log. */
function budgetLeft(now = Date.now()) {
  const { db, budget } = guard;
  return pagesLeft({
    loadsToday: pageLoadTimesSince(db, 'linkedin', localDayStart(now)),
    loadsLastHour: pageLoadTimesSince(db, 'linkedin', now - 3600_000),
    budget, now,
  });
}

/** May a chunk start? (cool-down, active hours, caps, gap) */
function chunkCheck({ ignoreGap = false } = {}) {
  const { db, budget } = guard;
  const now = Date.now();
  return chunkAllowed({
    budget, now, ignoreGap,
    cooldown: activeCooldown(db, 'linkedin', { now }),
    lastLoadAt: lastPageLoadAt(db, 'linkedin'),
    loadsToday: pageLoadTimesSince(db, 'linkedin', localDayStart(now)),
    loadsLastHour: pageLoadTimesSince(db, 'linkedin', now - 3600_000),
  });
}

async function go(page, url, kind, options = { waitUntil: 'domcontentloaded' }) {
  if (guard) {
    const { db, budget } = guard;
    const now = Date.now();
    const cd = activeCooldown(db, 'linkedin', { now });
    if (cd && !guard.ignoreCooldown) throw new BudgetError(`LinkedIn is on cool-down until ${formatWhen(cd.until, now)}${cd.reason ? ` (${cd.reason})` : ''}`, cd.until);
    const left = budgetLeft(now);
    if (left.dayLeft <= 0) throw new BudgetError(`daily page cap reached (${left.dayUsed}/${budget.perDay})`, left.dayFreesAt);
    if (left.hourLeft <= 0) throw new BudgetError(`hourly page cap reached (${left.hourUsed}/${budget.perHour})`, left.hourFreesAt);
    const last = lastPageLoadAt(db, 'linkedin');
    const wait = last == null ? 0 : last + budget.minGapSeconds * 1000 - now;
    if (wait > 0) await sleep(wait + Math.random() * 1000);
    recordPageLoad(db, 'linkedin', kind);
  }
  return page.goto(url, options);
}

/** Put LinkedIn on cool-down (no page loads) for budget.cooldownHours. */
function startCooldown(reason) {
  if (!guard) return null;
  const until = Date.now() + guard.budget.cooldownHours * 3600_000;
  const current = activeCooldown(guard.db, 'linkedin');
  if (!current || current.until < until) setCooldown(guard.db, 'linkedin', until, reason);
  return until;
}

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
    const until = startCooldown('LinkedIn ended the session');
    throw new SessionLostError(`LinkedIn ended the session (logged out or a bot check). Stopped; no LinkedIn page loads until ${until ? formatWhen(until) : 'later'}, then run \`node scan-linkedin.mjs --login\`.`);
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
      await go(page, FEED_URL, 'feed');
    } catch (err) {
      if (err.budget) throw err;
      await pause(2, 4);
      await go(page, FEED_URL, 'feed');
    }
    await pause(0.6, 1.6);
    if (await isLoggedIn(page)) {
      console.log('  LinkedIn: using the saved session.');
      return;
    }
    console.log('  LinkedIn: saved session expired, signing in again.');
  }

  await go(page, LOGIN_URL, 'login');
  await pause(0.6, 1.6);
  const username = process.env.LINKEDIN_USERNAME?.trim();
  const password = process.env.LINKEDIN_PASSWORD;

  // LinkedIn sometimes shows a sign-in page without the email field (a
  // "Welcome back" / saved-account page). Then the credentials can't be typed:
  // fall back to the user signing in by hand instead of failing.
  const user = page.locator('input[type=email]:visible, input#username:visible').first();
  const hasForm = username && password
    ? await user.waitFor({ state: 'visible', timeout: 8_000 }).then(() => true, () => false)
    : false;

  if (username && password && !hasForm) {
    if (headless) { holdForLogin(); throw new Error('LinkedIn sign-in page has no email field to fill. Run `node scan-linkedin.mjs --login` (headed) and sign in there.'); }
    console.log(`  LinkedIn: sign-in form not found — sign in yourself in the browser window (waiting up to ${CHECKPOINT_TIMEOUT_MS / 1000}s).`);
  } else if (username && password) {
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
    holdForLogin();
    throw new Error('No saved LinkedIn session and no LINKEDIN_USERNAME / LINKEDIN_PASSWORD in .env. Run `node scan-linkedin.mjs --login` (headed) once.');
  } else {
    console.log(`  LinkedIn: no credentials in .env — sign in yourself in the browser window (waiting up to ${CHECKPOINT_TIMEOUT_MS / 1000}s).`);
  }

  if (!(await isLoggedIn(page))) {
    if (headless) { holdForLogin(); throw new Error('LinkedIn asked for verification. Run `node scan-linkedin.mjs --login` (headed) and complete it there.'); }
    if (!username || !password || hasForm) console.log(`  LinkedIn: verification needed — complete it in the browser window (waiting up to ${CHECKPOINT_TIMEOUT_MS / 1000}s).`);
    const ok = await waitFor(() => isLoggedIn(page), CHECKPOINT_TIMEOUT_MS, 2000);
    if (!ok) throw new Error('LinkedIn sign-in did not complete (bad credentials, or the checkpoint timed out).');
  }

  await saveSession(page);
  // A hold that only waited for this sign-in is over; a cool-down after LinkedIn ended the session is not.
  if (guard) {
    const cd = activeCooldown(guard.db, 'linkedin');
    if (cd?.reason === SIGN_IN_NEEDED) setCooldown(guard.db, 'linkedin', null);
  }
  console.log(`  LinkedIn: signed in, session saved to ${STATE_FILE}`);
}

async function saveSession(page) {
  await page.context().storageState({ path: STATE_FILE });
  chmodSync(STATE_FILE, 0o600); // session cookies: owner-only
}

const SIGN_IN_NEEDED = 'sign-in needed: run node scan-linkedin.mjs --login';

/** A headless run cannot sign in: no further chunk until the user runs --login (which lifts this hold). */
function holdForLogin() {
  if (!guard) return;
  const cd = activeCooldown(guard.db, 'linkedin');
  if (!cd) setCooldown(guard.db, 'linkedin', Date.now() + 7 * 24 * 3600_000, SIGN_IN_NEEDED);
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

async function searchOne(page, { keyword, location, geoId, distanceKm, windowS, jobTypes, maxPages, pageWait = [5, 12] }) {
  const found = new Map();
  let total = null;
  let pages = 0;
  for (let p = 0; p < maxPages; p++) {
    await go(page, buildSearchUrl({ keyword, location, geoId, distanceKm, windowS, jobTypes, page: p }), 'search');
    await pause(2, 4);
    await assertSession(page);
    if (p === 0) total = await totalResults(page);
    const cards = await scrapeResultsPage(page);
    const fresh = cards.filter((c) => c.job_id && !found.has(c.job_id));
    for (const c of fresh) found.set(c.job_id, c);
    if (fresh.length === 0 || cards.length < PAGE_SIZE || (total != null && found.size >= total)) { pages = p + 1; break; }
    pages = p + 1;
    await pauseIn(pageWait);
  }
  return { cards: [...found.values()], pages };
}

// ── Job page (port of mslinked/details.py) ──────────────────────────

const ABOUT_JOB = '[componentkey^="JobDetails_AboutTheJob_"]';
// "About the company" below the JD: name, followers, industry, size.
const ABOUT_COMPANY = '[componentkey^="JobDetails_AboutTheCompany_"]';

// Finds the "About the job" box: by its componentkey, or, when LinkedIn
// renames that, by the "About the job" heading, walking up to the smallest
// container that holds real text but not the "About the company" box.
// Runs in the page; passed in as source text (see inPage below).
const findAboutJob = (sel) => {
  const byKey = document.querySelector(sel);
  if (byKey) return byKey;
  const head = [...document.querySelectorAll('h1, h2, h3, h4, strong, span, div')]
    .find((e) => /^\s*About the job\s*$/i.test(e.textContent || ''));
  if (!head) return null;
  // Stop below the real "About the company" box (or its own heading), never on
  // the phrase inside JD prose: a JD can open with "About The Company …".
  const companyBox = document.querySelector('[componentkey^="JobDetails_AboutTheCompany_"]');
  const companyHeads = [...document.querySelectorAll('h1, h2, h3, h4')]
    .filter((e) => /^\s*About the company\s*$/i.test(e.textContent || ''));
  let box = head;
  while (box.parentElement && box.parentElement !== document.body) {
    const parent = box.parentElement;
    if ((companyBox && parent.contains(companyBox)) || companyHeads.some((h) => parent.contains(h))) break;
    box = parent;
    if ((box.innerText || '').replace(/About the job/i, '').trim().length > 300) break;
  }
  return box;
};

// Clicks the "… more" / "Show more" / "See more" expander of the JD, when the
// description is shown collapsed. Only controls inside the JD box or right
// around it, never ones after "About the company". Returns how many it clicked.
const expandAboutJob = ([sel, companySel]) => {
  const about = findAboutJob(sel);
  if (!about) return 0;
  const company = document.querySelector(companySel);
  const scope = about.parentElement?.parentElement || about;
  let clicked = 0;
  for (const el of scope.querySelectorAll('button, a, [role="button"]')) {
    if (company && (company.contains(el) || (el.compareDocumentPosition(company) & Node.DOCUMENT_POSITION_PRECEDING))) continue;
    const text = (el.innerText || '').replace(/\s+/g, ' ').trim();
    const aria = el.getAttribute('aria-label') || '';
    if (/^(?:…|\.\.\.)?\s*(?:show|see)?\s*more$/i.test(text) || /(?:show|see) more|more description/i.test(aria)) {
      el.click();
      clicked++;
    }
  }
  return clicked;
};

// Text length of the JD box without its heading (0 when not found).
const aboutJobLength = (sel) => {
  const about = findAboutJob(sel);
  return about ? (about.textContent || '').replace(/About the job/i, '').trim().length : 0;
};

// page.evaluate / waitForFunction take one function; this sends `fn` as source
// with findAboutJob and aboutJobLength in scope, so the in-page helpers share
// one finder. A string expression also runs under LinkedIn's CSP (no eval in
// the page: Playwright sends it through the DevTools protocol).
const inPage = (fn, arg) => `(() => { const findAboutJob = ${findAboutJob}; const aboutJobLength = ${aboutJobLength}; return (${fn})(${JSON.stringify(arg)}); })()`;

// Reads only this job: the header above "About the job" and the JD itself.
// Apply controls are taken from before the JD in document order, so the
// "similar jobs" cards further down cannot make a closed job look open.
const extractJobPage = ([aboutSelector, companySelector]) => {
  const about = findAboutJob(aboutSelector);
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
// A job page whose JD did not render: keep its HTML (first 3 per run) in
// data/jobs/logs/, so a new LinkedIn layout can be fixed from the file
// instead of opening more pages. No extra page load.
let missedPagesSaved = 0;
async function saveMissedPage(page, url) {
  if (missedPagesSaved >= 3) return;
  try {
    const dir = join(DATA_ROOT, 'data', 'jobs', 'logs');
    mkdirSync(dir, { recursive: true });
    const id = linkedinJobId(url) || 'page';
    const file = join(dir, `jd-miss-${id}-${new Date().toISOString().replace(/[:.]/g, '-')}.html`);
    writeFileSync(file, await page.content());
    missedPagesSaved++;
    console.log(`    (no JD on the page: HTML saved to ${file})`);
  } catch { /* diagnostics only */ }
}

async function readJobPage(page, url) {
  let status = 0;
  try {
    const response = await go(page, url, 'job');
    status = response?.status() ?? 0;
  } catch (err) {
    if (err.budget) throw err;
    return { verdict: { result: 'uncertain', code: 'navigation_failed', reason: err.message } };
  }
  await assertSession(page);
  let loaded = true;
  try {
    // The box (or, after a rename, its heading) appears first and fills in later.
    await page.waitForFunction(inPage((sel) => !!findAboutJob(sel), ABOUT_JOB), null, { timeout: 15_000 });
    await page.waitForTimeout(800 + Math.random() * 500);
    // A collapsed JD shows a few lines and a "… more" link: open it first.
    if (await page.evaluate(inPage(expandAboutJob, [ABOUT_JOB, ABOUT_COMPANY]))) {
      await page.waitForTimeout(600 + Math.random() * 400);
    }
    // Wait for real text.
    await page.waitForFunction(inPage((sel) => aboutJobLength(sel) > 100, ABOUT_JOB), null, { timeout: 15_000 });
  } catch {
    loaded = false;
  }
  if (!loaded) await saveMissedPage(page, url);
  if (loaded) {
    // The company box sits below the JD and renders late; one short wait, no retry.
    try {
      await page.mouse.wheel(0, 3000);
      await page.waitForFunction((sel) => /employees/i.test(document.querySelector(sel)?.innerText || ''), ABOUT_COMPANY, { timeout: 6_000 });
    } catch { /* no industry: the job is still stored */ }
  }
  const raw = await page.evaluate(inPage(extractJobPage, [ABOUT_JOB, ABOUT_COMPANY]));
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
 * not a LinkedIn job, or one left over when the page budget runs out, comes
 * back `uncertain`. Used by --check and by `jobs-db.mjs promote`.
 */
export async function checkLinkedinJobs(urls, { headless = true } = {}) {
  const out = [];
  const ownGuard = !guard;
  await openGuard();
  let browser; let context; let page;
  try {
    ({ browser, context, page } = await openBrowser({ headless }));
    await ensureLoggedIn(page, { headless });
    let opened = 0;
    for (const raw of urls) {
      const jobId = linkedinJobId(raw);
      if (!jobId) { out.push({ url: raw, result: 'uncertain', code: 'not_linkedin', reason: 'not a LinkedIn job URL' }); continue; }
      if (opened++ > 0) await pauseIn(guard.budget.pauseJobPage);
      try {
        const { verdict } = await readJobPage(page, jobUrl(jobId));
        out.push({ url: raw, ...verdict });
      } catch (err) {
        if (!err.budget && !(err instanceof SessionLostError)) throw err;
        out.push({ url: raw, result: 'uncertain', code: err.budget ? 'page_budget' : 'session_lost', reason: err.message });
        for (const rest of urls.slice(out.length)) out.push({ url: rest, result: 'uncertain', code: err.budget ? 'page_budget' : 'session_lost', reason: err.message });
        break;
      }
    }
  } catch (err) {
    if (!err.budget) throw err;
    for (const rest of urls.slice(out.length)) out.push({ url: rest, result: 'uncertain', code: 'page_budget', reason: err.message });
  } finally {
    if (page) await saveSession(page).catch(() => {});
    await context?.close();
    await browser?.close();
    if (ownGuard) closeGuard();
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
    if (job && result.code !== 'page_budget') setLive(db, job.id, result.result);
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
  await openGuard();
  const { db, budget } = guard;
  const companies = db.prepare(`
    SELECT company_norm, company, url FROM jobs j
    WHERE source = 'linkedin' AND (company_industry IS NULL OR company_size IS NULL)
      AND id = (SELECT MAX(id) FROM jobs k WHERE k.company_norm = j.company_norm AND k.source = 'linkedin'
                AND (k.company_industry IS NULL OR k.company_size IS NULL))
    ORDER BY id`).all();
  const cap = Number.isInteger(limit) && limit > 0 ? limit : budget.detailsPerChunk;
  const todo = companies.slice(0, cap);
  console.log(`Company industry / size: ${companies.length} compan${companies.length === 1 ? 'y' : 'ies'} without one; opening up to ${todo.length} page(s).`);
  if (!todo.length) { closeGuard(); return; }
  const gate = chunkCheck({ ignoreGap: true });
  if (!gate.ok) { console.log(`  Not now: ${gate.reason}; next allowed ${formatWhen(gate.nextAt)}.`); closeGuard(); return; }
  const { browser, context, page } = await openBrowser({ headless });
  let found = 0;
  let emptyInARow = 0;
  try {
    await ensureLoggedIn(page, { headless });
    for (const [i, c] of todo.entries()) {
      if (i > 0) await pauseIn(budget.pauseJobPage);
      let read;
      try {
        read = await readJobPage(page, c.url);
      } catch (err) {
        if (err.budget || err instanceof SessionLostError) { console.log(`  Stopped: ${err.message}`); break; }
        throw err;
      }
      const { industry, size } = read;
      const n = setCompanyFacts(db, c.company_norm, { industry, size });
      if (industry) found++;
      emptyInARow = industry || size ? 0 : emptyInARow + 1;
      console.log(`  [${i + 1}/${todo.length}] ${c.company}: ${industry || '(no industry)'} · ${size ? `${size} employees` : '(no size)'}${n > 1 ? ` (${n} jobs)` : ''}`);
      // Many empty pages in a row = LinkedIn is throttling, not missing boxes: stop, run again later.
      if (emptyInARow >= BACKFILL_MAX_EMPTY_IN_A_ROW) {
        console.log(`  Stopped: ${emptyInARow} pages in a row without the company box (LinkedIn may be throttling). Run again later.`);
        break;
      }
    }
  } finally {
    await saveSession(page).catch(() => {});
    await context.close();
    await browser.close();
    closeGuard();
  }
  console.log(`Found ${found}/${todo.length}. Next: node jobs-screen.mjs --rescore`);
}

// ── Details chunk: job pages for jobs stored without a JD ───────────

/**
 * One chunk of job pages: jobs at stage `new` without a JD (stored by the
 * daily search, or a page that did not render). Stores the JD, the live
 * verdict, header facts and the company industry / size; a closed job is
 * marked skipped. At most budget.detailsPerChunk pages (or --limit), and never
 * more than the hour / day budget has left. Returns a result object.
 */
async function runDetailsChunk({ headless, limit = null }) {
  const { db, budget } = guard;
  const all = jobsWithoutJd(db, 'linkedin');
  const left = budgetLeft();
  const cap = Math.min(Number.isInteger(limit) && limit > 0 ? limit : budget.detailsPerChunk, left.hourLeft, left.dayLeft);
  const todo = all.slice(0, Math.max(0, cap - 1)); // one page goes to the session check (feed)
  const res = { phase: 'details', waiting: all.length, opened: 0, jd: 0, closed: 0, noJd: 0, stopped: null };
  console.log(`  Job pages: ${all.length} job(s) without a JD; this chunk opens ${todo.length} (budget left: ${left.hourLeft} this hour, ${left.dayLeft} today).`);
  if (!todo.length) return res;
  const runId = startRun(db, { source: 'linkedin', kind: 'details' });
  const errors = [];
  const expired = [];
  const { browser, context, page } = await openBrowser({ headless });
  try {
    await ensureLoggedIn(page, { headless });
    for (const [i, job] of todo.entries()) {
      if (i > 0) await pauseIn(budget.pauseJobPage);
      let read;
      try {
        read = await readJobPage(page, job.url);
      } catch (err) {
        if (err.budget || err instanceof SessionLostError) {
          res.stopped = err.message;
          errors.push({ keyword: '*', location: '*', error: err.message });
          console.log(`  STOPPED: ${err.message}`);
          break;
        }
        throw err;
      }
      res.opened++;
      const { description, header, industry, size, verdict } = read;
      setLive(db, job.id, verdict.result);
      setCompanyFacts(db, job.company_norm, { industry, size });
      setJobDetails(db, job.id, {
        workplace: parseWorkplaceType(header),
        applicants: (String(header || '').match(/[^·\n]*\b(?:applicants?|clicked apply)\b[^·\n]*/i)?.[0] || '').trim(),
        postedAt: parsePostedAgo(header, Date.now()),
      });
      let note;
      if (verdict.result === 'expired') { skipJob(db, job.id, 'expired'); res.closed++; expired.push(job); note = 'closed, skipped'; }
      else if (setJd(db, job.id, description)) { res.jd++; note = 'JD stored'; }
      else { res.noJd++; note = `no JD (${verdict.result})`; }
      console.log(`    Job ${i + 1}/${todo.length}: #${job.id} ${job.company} — ${job.title}: ${note}`);
    }
  } catch (err) {
    if (!err.budget) throw err;
    res.stopped = err.message;
    errors.push({ keyword: '*', location: '*', error: err.message });
    console.log(`  STOPPED: ${err.message}`);
  } finally {
    await saveSession(page).catch(() => {});
    await context.close();
    await browser.close();
    finishRun(db, runId, { newJobs: res.jd, pagesOpened: res.opened, errors });
  }
  if (expired.length) await appendUnrecordedToScanHistory(expired, localToday(), 'skipped_expired');
  // Several pages without a JD and none with one: logged out or a new layout, not "no JD".
  if (res.opened >= 3 && res.jd === 0 && res.closed === 0) {
    console.log(`  ERROR: no job description read from any of ${res.opened} pages (logged out, or a LinkedIn page layout this scanner does not know).`);
    res.stopped = res.stopped || 'no JD read';
  }
  console.log(`  Job pages: ${res.opened} opened · ${res.jd} JD stored · ${res.closed} closed · ${res.noJd} without JD · ${Math.max(0, all.length - res.jd - res.closed)} still waiting.`);
  return res;
}

// ── Daily search: result pages only ──────────────────────────────────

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
  console.log(`  Searches: ${keywords.length * locations.length} (keyword × location), up to ${cfg.maxPages} page(s) each, once a day`);
  console.log(`  Window: jobs posted in the last ${(windowS / 3600).toFixed(1)} h${lastRunAt ? ` (last complete search ${lastRunAt})` : ' (first run)'}`);
  console.log(`  Job types: ${cfg.jobTypes || 'any'}`);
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

/** A search that failed this many times today counts as done for the day (it no longer blocks the job pages). */
const SEARCH_TRIES_PER_DAY = 2;

/** Today's searches still to do: [{kw, loc}] for locations LinkedIn can search. */
function searchesLeftToday(db, plan, now = Date.now()) {
  const dayStart = localDayStart(now);
  const done = searchesDoneSince(db, 'linkedin', dayStart);
  const failed = searchFailuresSince(db, 'linkedin', dayStart);
  const left = [];
  for (const loc of plan.locations) {
    if (!loc.geo_id) continue;
    for (const kw of plan.keywords) {
      const key = `${kw.id}:${loc.id}`;
      if (!done.has(key) && (failed.get(key) || 0) < SEARCH_TRIES_PER_DAY) left.push({ kw, loc, key });
    }
  }
  return left;
}

/** LinkedIn search as a source adapter for lib/jobs-scan.mjs (search only: no job pages). */
function linkedinAdapter(page, { windowS, cfg, now, budget }) {
  let searched = 0;
  return {
    locationError: (loc) => (loc.geo_id
      ? null
      : `no LinkedIn geoId (LinkedIn would silently search the account's own location) — set one: node jobs-db.mjs locations add "${loc.name}" --geo-id N --source linkedin`),
    async search(kw, loc) {
      // Start a search only when the budget can carry all its pages; else it waits for the next chunk.
      const left = budgetLeft();
      if (left.hourLeft < cfg.maxPages || left.dayLeft < cfg.maxPages) {
        throw new BudgetError(`page budget: ${Math.min(left.hourLeft, left.dayLeft)} page(s) left, a search needs up to ${cfg.maxPages}; it continues in the next chunk`, left.hourFreesAt || left.dayFreesAt);
      }
      if (searched++ > 0) await pauseIn(budget.pauseBetweenSearches);
      const { cards, pages } = await searchOne(page, {
        keyword: kw.keyword, location: loc.name, geoId: loc.geo_id, distanceKm: loc.distance_km,
        windowS, jobTypes: cfg.jobTypes, maxPages: cfg.maxPages, pageWait: budget.pauseSearchPage,
      });
      const offers = cards.map((c) => cardToOffer(c, now)).filter(Boolean).map((o) => ({ ...o, sourceJobId: o.jobId }));
      return { cards: offers, pages };
    },
    async readJob() {
      throw new Error('the daily search opens no job page');
    },
  };
}

async function runSearchPhase(cfg, portals, { headless, dryRun, days }) {
  const { db, budget } = guard;
  const startedAt = new Date();
  const { maxKeywords, dedupDays } = scanLimits(portals);
  const plan = searchPlan(db, maxKeywords);
  if (!plan) return { phase: 'search', fatal: 'nothing to search' };
  const left = searchesLeftToday(db, plan, startedAt.getTime());
  const res = { phase: 'search', left: left.length, complete: left.length === 0, inserted: 0, duplicates: 0, stopped: null };
  if (!left.length) { console.log('  Search: today\'s search is already done.'); return res; }

  const lastRunAt = getSource(db, 'linkedin')?.last_run_at || null;
  const windowS = windowSeconds({ lastRunAt, now: startedAt.getTime(), firstRunDays: cfg.firstRunDays, days });
  printPlan({ ...plan, cfg, windowS, lastRunAt, maxKeywords });
  const leftKeys = new Set(left.map((x) => x.key));
  console.log(`  Search: ${left.length} of today's search(es) left; result pages only, no job page is opened.`);

  const gate = createAdmissionGate({ config: portals });
  const ageFilter = buildPostingAgeFilter(portals.max_posting_age_days, startedAt.getTime());
  const date = localToday();

  const { browser, context, page } = await openBrowser({ headless });
  let r;
  try {
    try {
      await ensureLoggedIn(page, { headless });
    } catch (err) {
      if (!err.budget) throw err;
      res.stopped = err.message;
      console.log(`  STOPPED: ${err.message}`);
      return res;
    }
    r = await runSourceScan({
      db, source: 'linkedin', adapter: linkedinAdapter(page, { windowS, cfg, now: startedAt.getTime(), budget }),
      keywords: plan.keywords, locations: plan.locations.filter((l) => l.geo_id), gate, ageFilter,
      dedupDays, dryRun, windowHours: windowS / 3600,
      searchOnly: true, runKind: 'search', skipSearch: (kw, loc) => !leftKeys.has(`${kw.id}:${loc.id}`),
    });
  } finally {
    await saveSession(page).catch(() => {});
    await context.close();
    await browser.close();
  }

  res.inserted = r.inserted.length;
  res.duplicates = r.duplicates.length;
  const fatal = r.errors.find((e) => e.keyword === '*');
  if (fatal) res.stopped = fatal.error;
  if (!dryRun) {
    if (r.inserted.length) await appendToScanHistory(r.inserted, date, 'added');
    await appendUnrecordedToScanHistory(r.skipped.title, date, 'skipped_title');
    await appendUnrecordedToScanHistory(r.skipped.location, date, 'skipped_location');
    await appendUnrecordedToScanHistory(r.skipped.age, date, 'skipped_age');
    await appendUnrecordedToScanHistory(r.skipped.seen, date, 'skipped_dup');
    await appendUnrecordedToScanHistory(r.duplicates.map((d) => d.card), date, 'skipped_dup');
    // The date window moves forward only when every one of today's searches is done.
    const stillLeft = searchesLeftToday(db, plan);
    res.left = stillLeft.length;
    res.complete = stillLeft.length === 0;
    if (res.complete) {
      const from = firstSearchRunSince(db, 'linkedin', localDayStart(startedAt.getTime())) || startedAt.toISOString();
      setSourceLastRun(db, 'linkedin', from);
      writeLastRunFile(from);
    }
  }

  printScanSummaryHeader('LinkedIn Search', date);
  console.log(`Searches:           ${r.searches}${r.searchesSkipped ? ` (${r.searchesSkipped} already done today)` : ''}`);
  console.log(`Result cards:       ${r.cards} (${r.distinct} distinct jobs)`);
  console.log(`Already in DB:      ${r.known}`);
  console.log(`Already seen:       ${r.skipped.seen.length}`);
  console.log(`Filtered by title:  ${r.skipped.title.length}`);
  console.log(`Filtered location:  ${r.skipped.location.length}`);
  console.log(`Blacklisted:        ${r.skipped.blacklisted.length}`);
  console.log(`Too old:            ${r.skipped.age.length}`);
  console.log(`Duplicates:         ${r.duplicates.length} (same company + title in the past ${dedupDays} days)`);
  console.log(`New jobs:           ${r.inserted.length} (stored without JD; job pages follow in later chunks)`);
  if (r.errors.length) {
    console.log(`\nErrors (${r.errors.length}):`);
    for (const e of r.errors) console.log(`  ✗ "${e.keyword}" in ${e.location}: ${e.error}`);
  }
  if (!dryRun) console.log(res.complete ? '\nToday\'s search is complete.' : `\nToday's search: ${res.left} search(es) left for the next chunk.`);
  if (r.inserted.length) {
    console.log('\nNew jobs:');
    for (const o of r.inserted) console.log(`  + #${o.id ?? '-'} ${o.company} | ${o.title} | ${o.location || 'N/A'}`);
  }
  console.log(dryRun ? '\n(dry run — nothing saved)' : '\nSaved to data/jobs/jobs.db (nothing written to data/pipeline.md).');
  return res;
}

// ── One chunk ────────────────────────────────────────────────────────

function printBudget(prefix = '  ') {
  const { budget } = guard;
  const left = budgetLeft();
  const cd = activeCooldown(guard.db, 'linkedin');
  console.log(`${prefix}Page budget: ${left.hourUsed}/${budget.perHour} in the past hour · ${left.dayUsed}/${budget.perDay} today · active ${budget.activeHours || 'any time'} · ${budget.detailsPerChunk} job pages per chunk, ${budget.chunkGapMinutes} min between chunks`);
  if (cd) console.log(`${prefix}Cool-down until ${formatWhen(cd.until)}${cd.reason ? ` (${cd.reason})` : ''}`);
}

/**
 * One chunk: the daily search while today's is not complete, else a chunk of
 * job pages, else nothing. `force` = 'search' | 'details' picks the part and
 * skips the gap between chunks (caps, active hours and cool-down still apply).
 * Exit code: 0 done or nothing to do, 1 error, 3 not allowed now (budget / hours / cool-down).
 */
async function runChunk(cfg, portals, { headless, dryRun, days, force = null, limit = null }) {
  const gateCheck = chunkCheck({ ignoreGap: Boolean(force) || dryRun });
  printBudget();
  if (!gateCheck.ok) {
    console.log(`  Not now: ${gateCheck.reason}. Next allowed: ${formatWhen(gateCheck.nextAt)}.`);
    return 3;
  }
  const { maxKeywords } = scanLimits(portals);
  const plan = searchPlan(guard.db, maxKeywords);
  if (!plan && force !== 'details') return 1;
  const searchLeft = plan ? searchesLeftToday(guard.db, plan).length : 0;

  let res;
  if (force === 'search' || dryRun) {
    res = await runSearchPhase(cfg, portals, { headless, dryRun, days });
  } else if (force === 'details') {
    res = await runDetailsChunk({ headless, limit });
  } else {
    // A run started by hand, now and then, continues where the last one stopped:
    // first the jobs still waiting for their page (they can close), then today's
    // searches with what the budget has left. Either part may be empty.
    const waiting = jobsWithoutJd(guard.db, 'linkedin').length;
    if (!waiting && !searchLeft) {
      console.log('  Nothing to do: today\'s search is done and every job has its JD.');
      return 0;
    }
    if (waiting) res = await runDetailsChunk({ headless, limit });
    if (searchLeft && !res?.stopped && !res?.fatal) {
      if (res) await pauseIn(guard.budget.pauseBetweenSearches);
      res = await runSearchPhase(cfg, portals, { headless, dryRun, days });
    }
  }
  printBudget();
  if (res.fatal) return 1;
  if (res.stopped) {
    const cd = activeCooldown(guard.db, 'linkedin');
    if (cd) console.log(`  Stopped; LinkedIn is on hold until ${formatWhen(cd.until)}.`);
    return /page budget|page cap|cool-down/.test(res.stopped) ? 3 : 1;
  }
  return 0;
}

// ── Main ─────────────────────────────────────────────────────────────

async function main() {
  await loadEnv();
  // Headless (invisible) by default so scans and checks don't open windows
  // over the user's work. --headed shows the browser; --login is always
  // headed because the user may have to solve a checkpoint there.
  const headless = !hasFlag(args, '--headed') && !hasFlag(args, '--login');
  const limit = hasFlag(args, '--limit') ? safeIntFlag(flagValue(args, '--limit'), null) : null;

  if (hasFlag(args, '--check')) {
    const url = flagValue(args, '--check');
    if (!url || url.startsWith('--')) {
      console.error('Error: --check requires a LinkedIn job URL');
      process.exit(2);
    }
    return runCheck(url, { headless, record: !hasFlag(args, '--no-record') });
  }

  if (hasFlag(args, '--backfill-industry')) return runIndustryBackfill({ headless, limit });

  if (hasFlag(args, '--login')) {
    // Signing in is allowed during a cool-down (it is the way out of a sign-in hold), with a warning.
    await openGuard({ ignoreCooldown: true });
    const cd = activeCooldown(guard.db, 'linkedin');
    if (cd && cd.reason !== SIGN_IN_NEEDED) console.log(`  Warning: LinkedIn is on cool-down until ${formatWhen(cd.until)} (${cd.reason}). Signing in now; scans stay paused until then.`);
    const { browser, context, page } = await openBrowser({ headless });
    try {
      await ensureLoggedIn(page, { headless });
    } finally {
      await context.close();
      await browser.close();
      closeGuard();
    }
    return;
  }

  const portals = readYamlIfExists(PORTALS_PATH);
  const profile = readYamlIfExists(getProfilePath());
  const cfg = resolveLinkedinConfig(portals, profile);
  if (hasFlag(args, '--max-pages')) cfg.maxPages = safeIntFlag(flagValue(args, '--max-pages'), cfg.maxPages);
  const days = hasFlag(args, '--days') ? safeIntFlag(flagValue(args, '--days'), null) : null;

  if (!cfg.enabled) {
    console.log('LinkedIn scan is off: add `linkedin_search:` (enabled: true) to portals.yml.');
    return;
  }

  await openGuard();
  try {
    if (hasFlag(args, '--plan')) {
      const { maxKeywords } = scanLimits(portals);
      const plan = searchPlan(guard.db, maxKeywords);
      if (!plan) process.exit(1);
      const lastRunAt = getSource(guard.db, 'linkedin')?.last_run_at || null;
      printPlan({ ...plan, cfg, windowS: windowSeconds({ lastRunAt, firstRunDays: cfg.firstRunDays, days }), lastRunAt, maxKeywords });
      console.log(`  Today: ${searchesLeftToday(guard.db, plan).length} search(es) left · ${jobsWithoutJd(guard.db, 'linkedin').length} job(s) waiting for their page`);
      printBudget();
      const g = chunkCheck();
      console.log(g.ok ? '  Next chunk: allowed now' : `  Next chunk: ${formatWhen(g.nextAt)} (${g.reason})`);
      return;
    }
    const force = hasFlag(args, '--search') ? 'search' : (hasFlag(args, '--details') || hasFlag(args, '--refetch-jd')) ? 'details' : null;
    process.exitCode = await runChunk(cfg, portals, { headless, dryRun: hasFlag(args, '--dry-run'), days, force, limit });
  } finally {
    closeGuard();
  }
}

if (isMainModule(import.meta.url)) {
  validateFlags(args, KNOWN_FLAGS, USAGE, { valueFlags: VALUE_FLAGS, requireOperand: true });
  main().catch((err) => {
    console.error('Fatal:', err.message);
    process.exit(1);
  });
}
