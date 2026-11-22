/**
 * jobs-db.mjs — the job database (data/jobs/jobs.db), entry point of the
 * low-token job funnel (fork-only, feature/linkedin-scan).
 *
 * Every job a scanner fetches gets one row here, with its JD, before anything
 * else may look at it. Every later level (Haiku screen, evaluation)
 * reads from and writes back to this database, so a daily run never scans or
 * evaluates the same position twice. Search keywords and locations live here
 * too. Design: .claude/plans/linkedin-static-funnel.md.
 *
 * All functions are synchronous over a node:sqlite DatabaseSync; only
 * openJobsDb() is async (it loads node:sqlite).
 */

import { mkdirSync, readFileSync } from 'fs';
import { dirname, join } from 'path';
import { loadDatabaseSync } from './sqlite.mjs';
import { normalizeCompanyName } from '../invite-match.mjs';
import { normalizeUrl } from '../url-key.mjs';

export const SCHEMA_VERSION = 5;
export const DEFAULT_DEDUP_DAYS = 30;
export const STAGES = Object.freeze(['new', 'duplicate', 'screened', 'evaluated', 'skipped']);

/** Known platforms; a scanner for any other source calls ensureSource() itself. */
export const KNOWN_SOURCES = Object.freeze({
  linkedin: { kind: 'aggregator', needsLogin: true },
});

const SCHEMA_V1 = `
CREATE TABLE sources (
  name        TEXT PRIMARY KEY,
  kind        TEXT NOT NULL,
  needs_login INTEGER NOT NULL DEFAULT 0,
  enabled     INTEGER NOT NULL DEFAULT 1,
  last_run_at TEXT
);

CREATE TABLE jobs (
  id            INTEGER PRIMARY KEY,
  source        TEXT NOT NULL REFERENCES sources(name),
  source_job_id TEXT NOT NULL,
  url           TEXT NOT NULL,
  url_key       TEXT NOT NULL,
  employer_url  TEXT,
  company       TEXT, title TEXT, location TEXT, workplace TEXT,
  company_norm  TEXT NOT NULL,
  title_norm    TEXT NOT NULL,
  location_norm TEXT,
  posted_at     TEXT,
  applicants    TEXT,
  first_seen    TEXT NOT NULL, last_seen TEXT NOT NULL,
  live          TEXT,
  live_checked_at TEXT,
  stage         TEXT NOT NULL,
  dup_of        INTEGER REFERENCES jobs(id),
  dup_reason    TEXT,
  skip_reason   TEXT,
  promoted_at   TEXT,
  report        TEXT, eval_score REAL, eval_at TEXT,
  UNIQUE (source, source_job_id)
);
CREATE UNIQUE INDEX jobs_url_key ON jobs(url_key);
CREATE INDEX jobs_company_title ON jobs(company_norm, title_norm, posted_at);
CREATE INDEX jobs_stage ON jobs(stage);
CREATE INDEX jobs_source ON jobs(source);

CREATE TABLE jd (
  job_id     INTEGER PRIMARY KEY REFERENCES jobs(id),
  text       TEXT NOT NULL,
  fetched_at TEXT NOT NULL
);

CREATE TABLE screens (
  id INTEGER PRIMARY KEY,
  job_id INTEGER NOT NULL REFERENCES jobs(id),
  level TEXT NOT NULL,
  model TEXT, score REAL, verdict TEXT, reason TEXT,
  flags TEXT,
  details TEXT,
  input_tokens INTEGER, output_tokens INTEGER, cost_usd REAL,
  created_at TEXT NOT NULL
);
CREATE INDEX screens_job ON screens(job_id, level, id);

CREATE VIEW latest_screen AS
  SELECT s.* FROM screens s
  WHERE s.id = (SELECT MAX(id) FROM screens t WHERE t.job_id = s.job_id AND t.level = s.level);

CREATE TABLE runs (
  id INTEGER PRIMARY KEY,
  source TEXT REFERENCES sources(name),
  kind TEXT, started_at TEXT, finished_at TEXT,
  window_hours REAL, cards INTEGER, new_jobs INTEGER, duplicates INTEGER,
  pages_opened INTEGER, llm_calls INTEGER, cost_usd REAL, errors TEXT
);

CREATE TABLE keywords (
  id       INTEGER PRIMARY KEY,
  keyword  TEXT NOT NULL,
  source   TEXT REFERENCES sources(name),
  enabled  INTEGER NOT NULL DEFAULT 1,
  priority INTEGER NOT NULL DEFAULT 100,
  origin   TEXT,
  note     TEXT,
  added_at TEXT NOT NULL
);
CREATE UNIQUE INDEX keywords_unique ON keywords(keyword COLLATE NOCASE, IFNULL(source, '*'));

CREATE TABLE locations (
  id          INTEGER PRIMARY KEY,
  name        TEXT NOT NULL,
  source      TEXT REFERENCES sources(name),
  geo_id      TEXT,
  distance_km INTEGER,
  enabled     INTEGER NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX locations_unique ON locations(name COLLATE NOCASE, IFNULL(source, '*'));

CREATE TABLE keyword_runs (
  run_id INTEGER NOT NULL REFERENCES runs(id),
  keyword_id INTEGER NOT NULL REFERENCES keywords(id),
  location_id INTEGER NOT NULL REFERENCES locations(id),
  pages INTEGER, cards INTEGER, new_jobs INTEGER, duplicates INTEGER,
  filtered INTEGER, error TEXT,
  PRIMARY KEY (run_id, keyword_id, location_id)
);

CREATE TABLE job_keywords (
  job_id INTEGER NOT NULL REFERENCES jobs(id),
  keyword_id INTEGER NOT NULL REFERENCES keywords(id),
  first_found TEXT NOT NULL,
  PRIMARY KEY (job_id, keyword_id)
);
`;

// ── Open + migrate ───────────────────────────────────────────────────

/** Default location of the database under a data root. */
export function jobsDbPath(dataRoot) {
  return join(dataRoot, 'data', 'jobs', 'jobs.db');
}

/** `lastSuccessfulRunAt` from data/.linkedin/last-run.json, or null. */
export function readLinkedinLastRun(dataRoot) {
  try {
    const raw = JSON.parse(readFileSync(join(dataRoot, 'data', '.linkedin', 'last-run.json'), 'utf-8'));
    const at = raw?.lastSuccessfulRunAt;
    return typeof at === 'string' && Number.isFinite(Date.parse(at)) ? at : null;
  } catch {
    return null;
  }
}

/**
 * Open (and create or migrate) the job database.
 *
 * @param {{path?: string, dataRoot: string}} options - `path` may be ':memory:'
 *   (tests). `dataRoot` is where data/.linkedin/last-run.json is read from on
 *   first open, to seed the LinkedIn date window.
 */
export async function openJobsDb({ path, dataRoot }) {
  const DatabaseSync = await loadDatabaseSync();
  if (!DatabaseSync) {
    throw new Error(`node:sqlite is not available. The job database needs Node >= 22.13 (you are on ${process.version}).`);
  }
  const file = path || jobsDbPath(dataRoot);
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  migrate(db, { dataRoot });
  return db;
}

/** Apply schema migrations by PRAGMA user_version. Idempotent. */
export function migrate(db, { dataRoot } = {}) {
  const version = db.prepare('PRAGMA user_version').get().user_version;
  if (version > SCHEMA_VERSION) {
    throw new Error(`jobs.db schema v${version} is newer than this code (v${SCHEMA_VERSION}). Update career-ops.`);
  }
  if (version < 1) {
    transaction(db, () => {
      db.exec(SCHEMA_V1);
      // Start empty, but carry the LinkedIn date window over from the
      // pre-database scanner, so the first run does not re-search a fresh
      // window full of jobs the old workflow already has.
      ensureSource(db, 'linkedin', { lastRunAt: dataRoot ? readLinkedinLastRun(dataRoot) : null });
      db.exec('PRAGMA user_version = 1');
    });
  }
  if (version < 2) {
    // v2: the static L1 prescore was dropped (Haiku screens every new job).
    // Its jobs go back to `new`; their `prescore` screens rows stay as history.
    transaction(db, () => {
      db.exec(`UPDATE jobs SET stage = 'new' WHERE stage = 'prescored'`);
      db.exec('PRAGMA user_version = 2');
    });
  }
  if (version < 3) {
    // v3: the company's industry from the source (LinkedIn "About the company"),
    // read during the JD fetch; "Staffing and Recruiting" marks an agency.
    transaction(db, () => {
      const cols = db.prepare('PRAGMA table_info(jobs)').all().map((c) => c.name);
      if (!cols.includes('company_industry')) db.exec('ALTER TABLE jobs ADD COLUMN company_industry TEXT');
      db.exec('PRAGMA user_version = 3');
    });
  }
  if (version < 4) {
    // v4: company size from the same "About the company" box ("51-200").
    transaction(db, () => {
      const cols = db.prepare('PRAGMA table_info(jobs)').all().map((c) => c.name);
      if (!cols.includes('company_size')) db.exec('ALTER TABLE jobs ADD COLUMN company_size TEXT');
      db.exec('PRAGMA user_version = 4');
    });
  }
  if (version < 5) {
    // v5: the LinkedIn page budget. Every page load is logged (page_loads), so
    // per-hour / per-day caps hold across separate runs; a source can be put on
    // cool-down (sources.cooldown_until) after LinkedIn ends the session.
    transaction(db, () => {
      db.exec(`CREATE TABLE IF NOT EXISTS page_loads (
        id INTEGER PRIMARY KEY,
        source TEXT NOT NULL,
        at TEXT NOT NULL,
        kind TEXT
      )`);
      db.exec('CREATE INDEX IF NOT EXISTS page_loads_source_at ON page_loads(source, at)');
      const cols = db.prepare('PRAGMA table_info(sources)').all().map((c) => c.name);
      if (!cols.includes('cooldown_until')) db.exec('ALTER TABLE sources ADD COLUMN cooldown_until TEXT');
      if (!cols.includes('cooldown_reason')) db.exec('ALTER TABLE sources ADD COLUMN cooldown_reason TEXT');
      db.exec('PRAGMA user_version = 5');
    });
  }
}

// ── Page budget (v5) ──

/** Log one page load of a source (search page, job page, login page). */
export function recordPageLoad(db, source, kind, { now = Date.now() } = {}) {
  db.prepare('INSERT INTO page_loads (source, at, kind) VALUES (?, ?, ?)').run(source, nowIso(now), kind || null);
}

/** Page loads of a source at or after `sinceMs`. */
export function pageLoadsSince(db, source, sinceMs) {
  return db.prepare('SELECT COUNT(*) AS n FROM page_loads WHERE source = ? AND at >= ?').get(source, nowIso(sinceMs)).n;
}

/** Page loads of a source after `sinceMs`, oldest first (ISO strings). */
export function pageLoadTimesSince(db, source, sinceMs) {
  return db.prepare('SELECT at FROM page_loads WHERE source = ? AND at >= ? ORDER BY at').all(source, nowIso(sinceMs)).map((r) => r.at);
}

/** Time (ms) of the source's last page load, or null. */
export function lastPageLoadAt(db, source) {
  const row = db.prepare('SELECT MAX(at) AS at FROM page_loads WHERE source = ?').get(source);
  return row?.at ? Date.parse(row.at) : null;
}

/** Put a source on cool-down until `untilMs` (null clears it). */
export function setCooldown(db, source, untilMs, reason = null) {
  db.prepare('UPDATE sources SET cooldown_until = ?, cooldown_reason = ? WHERE name = ?')
    .run(untilMs == null ? null : nowIso(untilMs), untilMs == null ? null : reason, source);
}

/** { until (ms), reason } while the source is on cool-down at `now`, else null. */
export function activeCooldown(db, source, { now = Date.now() } = {}) {
  const row = db.prepare('SELECT cooldown_until, cooldown_reason FROM sources WHERE name = ?').get(source);
  const until = row?.cooldown_until ? Date.parse(row.cooldown_until) : NaN;
  return Number.isFinite(until) && until > now ? { until, reason: row.cooldown_reason || null } : null;
}

/**
 * Keyword × location searches of a source that finished without an error in a
 * `search` run started at or after `sinceMs`, as a Set of "keywordId:locationId".
 * The daily search resumes from what is not in it.
 */
export function searchesDoneSince(db, source, sinceMs) {
  const rows = db.prepare(`SELECT kr.keyword_id, kr.location_id FROM keyword_runs kr JOIN runs r ON r.id = kr.run_id
    WHERE r.source = ? AND r.kind = 'search' AND r.started_at >= ? AND kr.error IS NULL`).all(source, nowIso(sinceMs));
  return new Set(rows.map((r) => `${r.keyword_id}:${r.location_id}`));
}

/**
 * Searches of a source that failed in a `search` run since `sinceMs`, as a Map
 * "keywordId:locationId" → count. A stop for the page budget or a cool-down is
 * not a failure of that search (BudgetError messages; see scan-linkedin.mjs).
 */
export function searchFailuresSince(db, source, sinceMs) {
  const rows = db.prepare(`SELECT kr.keyword_id, kr.location_id, COUNT(*) AS n FROM keyword_runs kr JOIN runs r ON r.id = kr.run_id
    WHERE r.source = ? AND r.kind = 'search' AND r.started_at >= ? AND kr.error IS NOT NULL
      AND kr.error NOT LIKE 'page budget:%' AND kr.error NOT LIKE '%cool-down%' AND kr.error NOT LIKE '%page cap reached%'
      AND kr.error NOT LIKE 'LinkedIn ended the session%'
    GROUP BY kr.keyword_id, kr.location_id`).all(source, nowIso(sinceMs));
  return new Map(rows.map((r) => [`${r.keyword_id}:${r.location_id}`, r.n]));
}

/** Earliest start of a `search` run of a source at or after `sinceMs` (ISO), or null. */
export function firstSearchRunSince(db, source, sinceMs) {
  return db.prepare(`SELECT MIN(started_at) AS at FROM runs WHERE source = ? AND kind = 'search' AND started_at >= ?`)
    .get(source, nowIso(sinceMs))?.at || null;
}

/** Fill header facts read from the job page where still empty. */
export function setJobDetails(db, id, { workplace = null, applicants = null, postedAt = null } = {}) {
  db.prepare(`UPDATE jobs SET workplace = COALESCE(workplace, ?), applicants = COALESCE(NULLIF(applicants, ''), ?),
    posted_at = COALESCE(posted_at, ?) WHERE id = ?`).run(workplace || null, applicants || null, isoDate(postedAt), Number(id));
}

/** Fill industry / size on every job of one company where missing. Returns the rows changed. */
export function setCompanyFacts(db, companyNormValue, { industry = null, size = null } = {}) {
  if (!industry && !size) return 0;
  return Number(db.prepare(`UPDATE jobs SET company_industry = COALESCE(company_industry, ?), company_size = COALESCE(company_size, ?)
    WHERE company_norm = ? AND ((? IS NOT NULL AND company_industry IS NULL) OR (? IS NOT NULL AND company_size IS NULL))`)
    .run(industry || null, size || null, companyNormValue, industry || null, size || null).changes);
}

/** Run fn inside BEGIN/COMMIT; ROLLBACK and rethrow on error. Nested calls join the outer one. */
export function transaction(db, fn) {
  if (db.isTransaction) return fn();
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// ── Small helpers ────────────────────────────────────────────────────

const nowIso = (now = Date.now()) => new Date(now).toISOString();

/** epoch ms | Date | ISO string → 'YYYY-MM-DD', else null. */
export function isoDate(value) {
  if (value == null || value === '') return null;
  const ms = typeof value === 'number' ? value : Date.parse(value instanceof Date ? value.toISOString() : String(value));
  return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : null;
}

const cleanSpaces = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

// ── Normalizers (dedup keys) ─────────────────────────────────────────

/**
 * Company dedup key: lowercase, punctuation dropped, legal forms removed
 * ("Acme GmbH & Co. KG", "ACME GmbH" and "Acme" are one key). Same
 * normalization invite-match.mjs and scan.mjs use for company names.
 */
export function companyNorm(name) {
  let key = normalizeCompanyName(name);
  // German partnership forms the shared suffix list does not chain: "… gmbh and co kg".
  key = key.replace(/(?:\s(?:gmbh|ag|se|ug|mbh))?(?:\s(?:and|und))?\sco\s?kg(?:aa)?$/, '').replace(/\s(?:kg|ohg|gbr|ev)$/, '').trim();
  // Second pass strips a legal form the partnership suffix was hiding ("acme gmbh").
  return normalizeCompanyName(key) || key;
}

// Gender tags in German/EU titles: (m/w/d), (w/m/d), (f/m/x), (m/f/d), (all genders), (gn*)…
const GENDER_PAREN = /\(\s*(?:[mwfdxi*]\s*[/|,]\s*){1,3}[mwfdxi*]\s*\)|\(\s*(?:all\s+genders?|alle\s+geschlechter|gn\*?|d\/f\/m)\s*\)/gi;
const GENDER_BARE = /(?:^|\s|-|–)\s*(?:[mwfdx]\s*\/\s*){2}[mwfdx](?=\s|$)/gi;

/** Title dedup key: lowercase, gender tags removed, punctuation (except + and #) to spaces. */
export function titleNorm(title) {
  return String(title ?? '')
    .normalize('NFKC')
    .replace(GENDER_PAREN, ' ')
    .replace(GENDER_BARE, ' ')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}+# ]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Location key (display / later filters only, not part of dedup). */
export function locationNorm(location) {
  return cleanSpaces(location).toLowerCase() || null;
}

/** URL key: the same normalization merge-tracker and the scanners use. */
export function urlKey(url) {
  return normalizeUrl(url) || String(url || '');
}

// ── Sources ──────────────────────────────────────────────────────────

/** Insert the source row if missing (never overwrites an existing row). */
export function ensureSource(db, name, { kind, needsLogin, lastRunAt = null } = {}) {
  const known = KNOWN_SOURCES[name] || {};
  db.prepare(`INSERT OR IGNORE INTO sources (name, kind, needs_login, last_run_at) VALUES (?, ?, ?, ?)`)
    .run(name, kind || known.kind || 'other', (needsLogin ?? known.needsLogin) ? 1 : 0, lastRunAt);
  return getSource(db, name);
}

export function getSource(db, name) {
  return db.prepare('SELECT * FROM sources WHERE name = ?').get(name) || null;
}

export function setSourceLastRun(db, name, isoTime) {
  db.prepare('UPDATE sources SET last_run_at = ? WHERE name = ?').run(isoTime, name);
}

// ── Jobs: known / duplicate / insert ─────────────────────────────────

/** A job already in the DB under the same platform id or the same URL, else null. */
export function findKnown(db, { source, sourceJobId, url }) {
  return db.prepare('SELECT * FROM jobs WHERE (source = ? AND source_job_id = ?) OR url_key = ? LIMIT 1')
    .get(source, String(sourceJobId), urlKey(url)) || null;
}

/**
 * Same company + same title already in the DB from the past `days` days (any
 * platform) → that job (the original, never a duplicate of it), else null.
 *
 * "Past month" is measured from the new card's posting date (today when the
 * card has none) back to the existing job's posting date (its first_seen when
 * it has none).
 */
export function findDuplicate(db, { company, title, postedAt }, { days = DEFAULT_DEDUP_DAYS, today = Date.now() } = {}) {
  const c = companyNorm(company);
  const t = titleNorm(title);
  if (!c || !t) return null; // no company or no title: never call it a duplicate
  const ref = isoDate(postedAt) || isoDate(today);
  const span = Number.isInteger(days) && days > 0 ? days : DEFAULT_DEDUP_DAYS;
  const row = db.prepare(`
    SELECT * FROM jobs
    WHERE company_norm = ? AND title_norm = ?
      AND COALESCE(posted_at, first_seen) >= date(?, '-' || ? || ' days')
    ORDER BY (dup_of IS NULL) DESC, id ASC
    LIMIT 1`).get(c, t, ref, span);
  if (!row) return null;
  return row.dup_of ? db.prepare('SELECT * FROM jobs WHERE id = ?').get(row.dup_of) : row;
}

/**
 * Insert one job (and its JD when given) in one transaction. Returns the new id.
 *
 * @param {object} job - { source, sourceJobId, url, company, title, location,
 *   workplace?, postedAt?, applicants?, employerUrl?, live?, stage, dupOf?,
 *   dupReason?, skipReason?, jdText?, companyIndustry?, companySize? }
 */
export function insertJob(db, job, { now = Date.now() } = {}) {
  const at = nowIso(now);
  if (!STAGES.includes(job.stage)) throw new Error(`insertJob: unknown stage "${job.stage}"`);
  return transaction(db, () => {
    ensureSource(db, job.source);
    const res = db.prepare(`
      INSERT INTO jobs (source, source_job_id, url, url_key, employer_url, company, title, location, workplace,
        company_norm, title_norm, location_norm, posted_at, applicants, first_seen, last_seen,
        live, live_checked_at, stage, dup_of, dup_reason, skip_reason, company_industry, company_size)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      job.source, String(job.sourceJobId), job.url, urlKey(job.url), job.employerUrl || null,
      cleanSpaces(job.company) || null, cleanSpaces(job.title) || null, cleanSpaces(job.location) || null, job.workplace || null,
      companyNorm(job.company), titleNorm(job.title), locationNorm(job.location),
      isoDate(job.postedAt), job.applicants || null, at, at,
      job.live || null, job.live ? at : null, job.stage, job.dupOf ?? null, job.dupReason || null, job.skipReason || null,
      job.companyIndustry || null, job.companySize || null,
    );
    const id = Number(res.lastInsertRowid);
    if (job.jdText) db.prepare('INSERT INTO jd (job_id, text, fetched_at) VALUES (?, ?, ?)').run(id, job.jdText, at);
    return id;
  });
}

/** An already-known job was seen again: move last_seen forward. */
export function touchJob(db, id, { now = Date.now() } = {}) {
  db.prepare('UPDATE jobs SET last_seen = ? WHERE id = ?').run(nowIso(now), id);
}

/** Record that a keyword found a job (first time only). */
export function linkJobKeyword(db, jobId, keywordId, { now = Date.now() } = {}) {
  if (keywordId == null) return;
  db.prepare('INSERT OR IGNORE INTO job_keywords (job_id, keyword_id, first_found) VALUES (?, ?, ?)').run(jobId, keywordId, nowIso(now));
}

export function getJob(db, id) {
  return db.prepare('SELECT * FROM jobs WHERE id = ?').get(Number(id)) || null;
}

export function getJd(db, id) {
  return db.prepare('SELECT * FROM jd WHERE job_id = ?').get(Number(id)) || null;
}

/** Store the JD of a job stored without one (a later re-read). Never overwrites. */
export function setJd(db, id, text, { now = Date.now() } = {}) {
  if (!text || getJd(db, id)) return false;
  db.prepare('INSERT INTO jd (job_id, text, fetched_at) VALUES (?, ?, ?)').run(Number(id), text, nowIso(now));
  return true;
}

/** Jobs of a source at stage `new` with no JD stored (a page that did not render). */
export function jobsWithoutJd(db, source) {
  return db.prepare(`SELECT j.* FROM jobs j LEFT JOIN jd ON jd.job_id = j.id
    WHERE j.source = ? AND j.stage = 'new' AND jd.job_id IS NULL ORDER BY j.id`).all(source);
}

// ── Live check ──

/** A live check younger than this is reused by `promote` (plan, phase 3). */
export const LIVE_REUSE_HOURS = 48;

/** Is the stored live verdict `active` and recent enough to reuse? */
export function liveCheckReusable(job, { now = Date.now(), hours = LIVE_REUSE_HOURS } = {}) {
  if (job?.live !== 'active' || !job.live_checked_at) return false;
  const age = now - Date.parse(job.live_checked_at);
  return Number.isFinite(age) && age >= 0 && age < hours * 3600_000;
}

/** Store a live verdict (active / expired / uncertain) and when it was taken. */
export function setLive(db, id, result, { now = Date.now() } = {}) {
  return db.prepare('UPDATE jobs SET live = ?, live_checked_at = ? WHERE id = ?').run(result, nowIso(now), Number(id)).changes > 0;
}

/** The stored job for a posting URL (any spelling of it), or null. */
export function findJobByUrl(db, url) {
  return db.prepare('SELECT * FROM jobs WHERE url_key = ? ORDER BY id LIMIT 1').get(urlKey(url)) || null;
}

/** Mark a job skipped by hand (never screened or evaluated). */
export function skipJob(db, id, reason) {
  const res = db.prepare(`UPDATE jobs SET stage = 'skipped', skip_reason = ? WHERE id = ?`).run(reason || 'user', Number(id));
  return res.changes > 0;
}

/**
 * Promote a job to full evaluation (L3): clears a duplicate mark (the dedup
 * rule was wrong for this one) and stamps promoted_at. Returns
 * { job, alreadyPromoted }. Writing the pipeline line and the JD file is the
 * caller's job (jobs-db.mjs promote).
 */
export function promoteJob(db, id, { now = Date.now() } = {}) {
  const job = getJob(db, id);
  if (!job) return { job: null, alreadyPromoted: false };
  if (job.promoted_at) return { job, alreadyPromoted: true };
  transaction(db, () => {
    if (job.stage === 'duplicate' || job.stage === 'skipped') {
      db.prepare(`UPDATE jobs SET stage = 'new', dup_of = NULL, dup_reason = NULL, skip_reason = NULL WHERE id = ?`).run(job.id);
    }
    db.prepare('UPDATE jobs SET promoted_at = ? WHERE id = ?').run(nowIso(now), job.id);
  });
  return { job: getJob(db, id), alreadyPromoted: false };
}

/** Undo promoted_at (used when writing the pipeline line failed). */
export function unpromoteJob(db, id) {
  db.prepare('UPDATE jobs SET promoted_at = NULL WHERE id = ?').run(Number(id));
}

/** Counts per source and stage, plus totals. */
export function jobStats(db, { source = null } = {}) {
  const rows = db.prepare(`
    SELECT source, stage, COUNT(*) AS n FROM jobs
    WHERE (? IS NULL OR source = ?) GROUP BY source, stage ORDER BY source, stage`).all(source, source);
  const promoted = db.prepare('SELECT COUNT(*) AS n FROM jobs WHERE promoted_at IS NOT NULL AND (? IS NULL OR source = ?)').get(source, source).n;
  const withJd = db.prepare('SELECT COUNT(*) AS n FROM jobs j JOIN jd ON jd.job_id = j.id WHERE (? IS NULL OR j.source = ?)').get(source, source).n;
  const total = rows.reduce((sum, r) => sum + r.n, 0);
  return { total, withJd, promoted, byStage: rows };
}

/** Every job row for export, oldest first. */
export function listJobs(db, { source = null, stage = null } = {}) {
  return db.prepare(`
    SELECT * FROM jobs WHERE (? IS NULL OR source = ?) AND (? IS NULL OR stage = ?) ORDER BY id`).all(source, source, stage, stage);
}

// ── Runs ─────────────────────────────────────────────────────────────

export function startRun(db, { source = null, kind = 'scan', windowHours = null, now = Date.now() } = {}) {
  if (source) ensureSource(db, source);
  const res = db.prepare('INSERT INTO runs (source, kind, started_at, window_hours) VALUES (?, ?, ?, ?)').run(source, kind, nowIso(now), windowHours);
  return Number(res.lastInsertRowid);
}

export function finishRun(db, runId, { cards = 0, newJobs = 0, duplicates = 0, pagesOpened = 0, llmCalls = 0, costUsd = 0, errors = [] } = {}, { now = Date.now() } = {}) {
  db.prepare(`UPDATE runs SET finished_at = ?, cards = ?, new_jobs = ?, duplicates = ?, pages_opened = ?, llm_calls = ?, cost_usd = ?, errors = ? WHERE id = ?`)
    .run(nowIso(now), cards, newJobs, duplicates, pagesOpened, llmCalls, costUsd, errors.length ? JSON.stringify(errors) : null, runId);
}

export function recordKeywordRun(db, { runId, keywordId, locationId, pages = 0, cards = 0, newJobs = 0, duplicates = 0, filtered = 0, error = null }) {
  db.prepare(`INSERT OR REPLACE INTO keyword_runs (run_id, keyword_id, location_id, pages, cards, new_jobs, duplicates, filtered, error)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(runId, keywordId, locationId, pages, cards, newJobs, duplicates, filtered, error);
}

// ── Keywords ─────────────────────────────────────────────────────────

/** Add a keyword. Returns { id, added } — added=false when it already exists (case-insensitive). */
export function addKeyword(db, { keyword, source = null, priority = 100, origin = 'user', note = null }, { now = Date.now() } = {}) {
  const kw = cleanSpaces(keyword);
  if (!kw) throw new Error('keyword is empty');
  if (source) ensureSource(db, source);
  const existing = db.prepare(`SELECT id FROM keywords WHERE keyword = ? COLLATE NOCASE AND IFNULL(source, '*') = IFNULL(?, '*')`).get(kw, source);
  if (existing) return { id: existing.id, added: false };
  const res = db.prepare('INSERT INTO keywords (keyword, source, priority, origin, note, added_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(kw, source, priority, origin, note, nowIso(now));
  return { id: Number(res.lastInsertRowid), added: true };
}

export function listKeywords(db, { source = null } = {}) {
  return db.prepare(`SELECT * FROM keywords WHERE (? IS NULL OR source IS NULL OR source = ?) ORDER BY priority, id`).all(source, source);
}

/** A keyword by numeric id or by text (case-insensitive; must be unambiguous). */
export function findKeyword(db, idOrText) {
  const s = cleanSpaces(idOrText);
  if (/^\d+$/.test(s)) return db.prepare('SELECT * FROM keywords WHERE id = ?').get(Number(s)) || null;
  const rows = db.prepare('SELECT * FROM keywords WHERE keyword = ? COLLATE NOCASE').all(s);
  if (rows.length > 1) throw new Error(`"${s}" matches ${rows.length} keywords (different sources); use the id`);
  return rows[0] || null;
}

export function setKeywordEnabled(db, id, enabled) {
  return db.prepare('UPDATE keywords SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id).changes > 0;
}

/** Delete a keyword that has no history. With history, disable it instead (stats stay). */
export function removeKeyword(db, id) {
  const used = db.prepare('SELECT (SELECT COUNT(*) FROM keyword_runs WHERE keyword_id = ?) + (SELECT COUNT(*) FROM job_keywords WHERE keyword_id = ?) AS n').get(id, id).n;
  if (used > 0) return { removed: false, reason: 'has search history; use `keywords disable` so its stats stay' };
  return { removed: db.prepare('DELETE FROM keywords WHERE id = ?').run(id).changes > 0 };
}

/** Enabled keywords for a source (its own rows + shared NULL rows), in priority order, capped at `max`. */
export function enabledKeywords(db, source, { max = null } = {}) {
  const rows = db.prepare(`SELECT * FROM keywords WHERE enabled = 1 AND (source IS NULL OR source = ?) ORDER BY priority, id`).all(source);
  return Number.isInteger(max) && max > 0 ? rows.slice(0, max) : rows;
}

// ── Locations ────────────────────────────────────────────────────────

export function addLocation(db, { name, source = null, geoId = null, distanceKm = null }) {
  const n = cleanSpaces(name);
  if (!n) throw new Error('location is empty');
  if (source) ensureSource(db, source);
  const existing = db.prepare(`SELECT id FROM locations WHERE name = ? COLLATE NOCASE AND IFNULL(source, '*') = IFNULL(?, '*')`).get(n, source);
  if (existing) return { id: existing.id, added: false };
  const res = db.prepare('INSERT INTO locations (name, source, geo_id, distance_km) VALUES (?, ?, ?, ?)')
    .run(n, source, geoId ? String(geoId) : null, Number.isFinite(Number(distanceKm)) && distanceKm != null ? Math.round(Number(distanceKm)) : null);
  return { id: Number(res.lastInsertRowid), added: true };
}

export function listLocations(db, { source = null } = {}) {
  return db.prepare(`SELECT * FROM locations WHERE (? IS NULL OR source IS NULL OR source = ?) ORDER BY id`).all(source, source);
}

export function findLocation(db, idOrName) {
  const s = cleanSpaces(idOrName);
  if (/^\d+$/.test(s)) return db.prepare('SELECT * FROM locations WHERE id = ?').get(Number(s)) || null;
  const rows = db.prepare('SELECT * FROM locations WHERE name = ? COLLATE NOCASE').all(s);
  if (rows.length > 1) throw new Error(`"${s}" matches ${rows.length} locations (different sources); use the id`);
  return rows[0] || null;
}

export function setLocationEnabled(db, id, enabled) {
  return db.prepare('UPDATE locations SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id).changes > 0;
}

export function enabledLocations(db, source) {
  return db.prepare(`SELECT * FROM locations WHERE enabled = 1 AND (source IS NULL OR source = ?) ORDER BY id`).all(source);
}

// ── Seed from today's config ─────────────────────────────────────────

/**
 * Copy the keywords and locations the scanner used before the database
 * (resolveLinkedinConfig() over portals.yml + config/profile.yml) into the DB.
 * Running it again adds only what is missing. Keywords are shared by every
 * platform (source NULL); LinkedIn geoIds ride along on the location rows and
 * other platforms ignore them.
 *
 * @param {{keywords: string[], keywordSource: string, locations: Array<{name, geoId, distanceKm}>}} cfg
 */
export function seedFromConfig(db, cfg, { now = Date.now() } = {}) {
  const origin = /portals/i.test(cfg.keywordSource || '') ? 'seed:portals' : 'seed:profile';
  return transaction(db, () => {
    const out = { keywordsAdded: [], keywordsKept: [], locationsAdded: [], locationsKept: [] };
    (cfg.keywords || []).forEach((keyword, i) => {
      const { added } = addKeyword(db, { keyword, priority: (i + 1) * 10, origin }, { now });
      (added ? out.keywordsAdded : out.keywordsKept).push(keyword);
    });
    for (const loc of cfg.locations || []) {
      const { added } = addLocation(db, { name: loc.name, geoId: loc.geoId, distanceKm: loc.distanceKm });
      (added ? out.locationsAdded : out.locationsKept).push(loc.name);
    }
    return out;
  });
}


// ── Screens (Haiku results) ───────────────────────────────

/** Jobs at a stage, with their JD text (null when none), oldest first. */
export function jobsAtStage(db, stage, { source = null, limit = null } = {}) {
  const rows = db.prepare(`
    SELECT j.*, jd.text AS jd_text FROM jobs j LEFT JOIN jd ON jd.job_id = j.id
    WHERE j.stage = ? AND (? IS NULL OR j.source = ?) ORDER BY j.id`).all(stage, source, source);
  return Number.isInteger(limit) && limit > 0 ? rows.slice(0, limit) : rows;
}

/**
 * Store one screen result and move the job to `nextStage`, in one transaction.
 * The stage moves only if the job is still at `fromStage` (another run did not
 * get there first); returns false otherwise.
 */
export function recordScreen(db, jobId, { level, model = null, score = null, verdict = null, reason = null, flags = [], details = {}, inputTokens = null, outputTokens = null, costUsd = null }, { fromStage, nextStage, now = Date.now() }) {
  return transaction(db, () => {
    const moved = db.prepare('UPDATE jobs SET stage = ? WHERE id = ? AND stage = ?').run(nextStage, jobId, fromStage).changes > 0;
    if (!moved) return false;
    db.prepare(`INSERT INTO screens (job_id, level, model, score, verdict, reason, flags, details, input_tokens, output_tokens, cost_usd, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      jobId, level, model, score, verdict, reason, JSON.stringify(flags || []), JSON.stringify(details || {}),
      inputTokens, outputTokens, costUsd, nowIso(now),
    );
    return true;
  });
}

/** Rewrite a screen's derived fields (score, flags, reason, details) in place; used by a zero-token rescore. */
export function updateScreen(db, screenId, { score, flags, reason, details }) {
  return db.prepare('UPDATE screens SET score = ?, flags = ?, reason = ?, details = ? WHERE id = ?')
    .run(score, JSON.stringify(flags || []), reason, JSON.stringify(details || {}), screenId).changes > 0;
}

/** Latest accepted Haiku screen of every job, with the job's industry and JD. */
export function latestHaikuScreens(db) {
  return db.prepare(`
    SELECT s.id AS screen_id, s.details, j.id, j.company, j.title, j.company_industry, jd.text AS jd_text
    FROM latest_screen s JOIN jobs j ON j.id = s.job_id LEFT JOIN jd ON jd.job_id = j.id
    WHERE s.level = 'haiku' AND s.verdict IS NULL ORDER BY j.id`).all();
}

/** started_at of the latest finished scan run (for 🆕 marks), or null. */
export function latestScanStart(db, { source = null } = {}) {
  return db.prepare(`SELECT started_at FROM runs WHERE kind = 'scan' AND finished_at IS NOT NULL AND (? IS NULL OR source = ?)
    ORDER BY id DESC LIMIT 1`).get(source, source)?.started_at || null;
}

/**
 * Shortlist rows: jobs not duplicate / skipped / evaluated, with their latest
 * Haiku screen, best first (screen score, then unscreened, oldest first).
 */
export function shortlistRows(db, { source = null, minScore = null, onlyNewSince = null, onlyScreenedSince = null, eligibleOnly = false } = {}) {
  const rows = db.prepare(`
    SELECT j.*, h.score AS screen_score, h.flags AS screen_flags, h.reason AS screen_reason,
      h.verdict AS screen_verdict, h.details AS screen_details
    FROM jobs j
    LEFT JOIN latest_screen h ON h.job_id = j.id AND h.level = 'haiku'
    WHERE j.stage NOT IN ('duplicate', 'skipped', 'evaluated')
      AND (? IS NULL OR j.source = ?)
      AND (? IS NULL OR j.first_seen >= ?)
      AND (? IS NULL OR h.created_at >= ?)
    ORDER BY (h.score IS NULL), h.score DESC, j.id`).all(source, source, onlyNewSince, onlyNewSince, onlyScreenedSince, onlyScreenedSince);
  return rows
    .filter((r) => minScore == null || (r.screen_score ?? -1) >= minScore)
    .map((r) => {
      const row = { ...r, screen_flags: safeJson(r.screen_flags, []) };
      const e = screenEligibility({ verdict: r.screen_verdict, flags: r.screen_flags, details: r.screen_details });
      delete row.screen_details;
      return { ...row, eligible: e.eligible, ineligible_reason: e.reason };
    })
    .filter((r) => !eligibleOnly || r.eligible);
}

// ── Eligibility for full evaluation (plan decision 21) ──

/**
 * Can a job go to full evaluation? Only with an accepted Haiku screen whose
 * flags are neither German required nor agency (agency also covers an agency
 * company industry). `screen` is the latest haiku screens row, or null.
 * Returns { eligible, reason, quote }.
 */
export function screenEligibility(screen) {
  if (!screen || (screen.flags == null && screen.verdict == null && screen.details == null)) {
    return { eligible: false, reason: 'not screened yet', quote: '' };
  }
  if (screen.verdict) return { eligible: false, reason: `screen ${screen.verdict.replace(/_/g, ' ')}`, quote: '' };
  const flags = Array.isArray(screen.flags) ? screen.flags : safeJson(screen.flags, []);
  const d = typeof screen.details === 'string' ? safeJson(screen.details, {}) : (screen.details || {});
  if (flags.includes('german-required')) return { eligible: false, reason: 'German required', quote: d.german_evidence || '' };
  if (flags.includes('agency')) {
    const byIndustry = d.agency_by_industry && !d.agency;
    return { eligible: false, reason: byIndustry ? `agency (industry: ${d.company_industry})` : 'agency', quote: byIndustry ? '' : (d.agency_evidence || '') };
  }
  return { eligible: true, reason: '', quote: '' };
}

/** Eligibility of one job by id (its latest Haiku screen). */
export function jobEligibility(db, id) {
  const screen = db.prepare(`SELECT * FROM latest_screen WHERE job_id = ? AND level = 'haiku'`).get(Number(id)) || null;
  return screenEligibility(screen);
}

/** Record a finished full evaluation: stage `evaluated`, report number, score. */
export function markEvaluated(db, id, { report, score = null, now = Date.now() } = {}) {
  return db.prepare(`UPDATE jobs SET stage = 'evaluated', report = ?, eval_score = ?, eval_at = ? WHERE id = ?`)
    .run(String(report), score, nowIso(now), Number(id)).changes > 0;
}

function safeJson(text, fallback) {
  try {
    return text == null ? fallback : JSON.parse(text);
  } catch {
    return fallback;
  }
}

/**
 * Per-keyword performance: searches, cards, new jobs, duplicates (from
 * keyword_runs), and for the jobs it found (job_keywords): how many were
 * screened by Haiku, their average score, and how many were German-required or agency.
 */
export function keywordStats(db, { sinceIso = null } = {}) {
  const searches = db.prepare(`
    SELECT kr.keyword_id, COUNT(*) AS searches, SUM(kr.cards) AS cards, SUM(kr.new_jobs) AS new_jobs,
           SUM(kr.duplicates) AS duplicates, SUM(kr.filtered) AS filtered, SUM(kr.error IS NOT NULL) AS errors
    FROM keyword_runs kr JOIN runs r ON r.id = kr.run_id
    WHERE (? IS NULL OR r.started_at >= ?) GROUP BY kr.keyword_id`).all(sinceIso, sinceIso);
  const jobs = db.prepare(`
    SELECT jk.keyword_id, COUNT(*) AS jobs, SUM(h.id IS NOT NULL AND h.verdict IS NULL) AS screened, AVG(CASE WHEN h.verdict IS NULL THEN h.score END) AS avg_score,
           SUM(h.flags LIKE '%"german-required"%') AS german_required, SUM(h.flags LIKE '%"agency"%') AS agency
    FROM job_keywords jk JOIN jobs j ON j.id = jk.job_id
    LEFT JOIN latest_screen h ON h.job_id = j.id AND h.level = 'haiku'
    WHERE j.stage != 'duplicate' AND (? IS NULL OR jk.first_found >= ?) GROUP BY jk.keyword_id`).all(sinceIso, sinceIso);
  const s = new Map(searches.map((r) => [r.keyword_id, r]));
  const j = new Map(jobs.map((r) => [r.keyword_id, r]));
  return db.prepare('SELECT * FROM keywords ORDER BY priority, id').all().map((k) => ({
    id: k.id, keyword: k.keyword, enabled: !!k.enabled, source: k.source,
    searches: s.get(k.id)?.searches || 0, cards: s.get(k.id)?.cards || 0, newJobs: s.get(k.id)?.new_jobs || 0,
    duplicates: s.get(k.id)?.duplicates || 0, filtered: s.get(k.id)?.filtered || 0, errors: s.get(k.id)?.errors || 0,
    jobs: j.get(k.id)?.jobs || 0, screened: j.get(k.id)?.screened || 0,
    avgScore: j.get(k.id)?.avg_score == null ? null : Math.round(j.get(k.id).avg_score * 10) / 10,
    germanRequired: j.get(k.id)?.german_required || 0, agency: j.get(k.id)?.agency || 0,
  }));
}
