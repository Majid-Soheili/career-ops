/**
 * linkedin-budget.mjs — how much LinkedIn traffic is allowed, and when
 * (fork-only, feature/linkedin-scan). Pure logic, no browser, no database:
 * scan-linkedin.mjs feeds it the page-load log from data/jobs/jobs.db.
 *
 * The daily rhythm it supports:
 *   - once per local day, the search: result pages only (title, company,
 *     location); new jobs go into the database without a JD;
 *   - the rest of the day, small chunks that open job pages (JD + company
 *     facts), with a gap between chunks;
 *   - every page load counts against a rolling per-hour cap and a per-day cap
 *     (local calendar day), outside active hours nothing loads, and after
 *     LinkedIn ends the session the source is on cool-down for hours.
 *
 * Config: portals.yml → linkedin_search.budget (every key optional).
 */

export const BUDGET_DEFAULTS = Object.freeze({
  perHour: 30,
  perDay: 120,
  activeHours: '08:00-21:00',
  minGapSeconds: 8,
  detailsPerChunk: 10,
  chunkGapMinutes: 45,
  cooldownHours: 12,
  // Random waits, seconds [min, max].
  pauseSearchPage: [5, 12],
  pauseBetweenSearches: [30, 90],
  pauseJobPage: [8, 20],
});

const HOUR = 3600_000;

function posInt(v, fallback) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function range(v, fallback) {
  if (Array.isArray(v) && v.length === 2) {
    const [a, b] = v.map(Number);
    if (Number.isFinite(a) && Number.isFinite(b) && a >= 0 && b >= a) return [a, b];
  }
  return fallback;
}

/** "08:00-21:00" → { start, end } in minutes after midnight, or null (always active). */
export function parseActiveHours(text) {
  const m = String(text ?? '').trim().match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const start = Number(m[1]) * 60 + Number(m[2]);
  const end = Number(m[3]) * 60 + Number(m[4]);
  if (start >= end || end > 24 * 60) return null;
  return { start, end };
}

/** The budget from portals.yml (`linkedin_search.budget`), defaults filled in. */
export function resolveBudget(portals = {}) {
  const raw = portals?.linkedin_search?.budget || {};
  const d = BUDGET_DEFAULTS;
  const activeText = raw.active_hours === null || raw.active_hours === 'any' ? null : (raw.active_hours ?? d.activeHours);
  return {
    perHour: posInt(raw.per_hour, d.perHour),
    perDay: posInt(raw.per_day, d.perDay),
    activeHours: activeText == null ? null : (parseActiveHours(activeText) ? activeText : d.activeHours),
    minGapSeconds: posInt(raw.min_gap_seconds, d.minGapSeconds),
    detailsPerChunk: posInt(raw.details_per_chunk, d.detailsPerChunk),
    chunkGapMinutes: Number.isFinite(Number(raw.chunk_gap_minutes)) && Number(raw.chunk_gap_minutes) >= 0 ? Number(raw.chunk_gap_minutes) : d.chunkGapMinutes,
    cooldownHours: posInt(raw.cooldown_hours, d.cooldownHours),
    pauseSearchPage: range(raw.pause_search_page, d.pauseSearchPage),
    pauseBetweenSearches: range(raw.pause_between_searches, d.pauseBetweenSearches),
    pauseJobPage: range(raw.pause_job_page, d.pauseJobPage),
  };
}

/** Local midnight (ms) of the day containing `now`. */
export function localDayStart(now) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** ms at local `minutes` after midnight on the day containing `now`. */
function atLocalMinutes(now, minutes) {
  return localDayStart(now) + minutes * 60_000;
}

/**
 * Is `now` inside the active hours? Returns { active, nextAt } — nextAt is when
 * they next start (only when not active).
 */
export function activeWindow(activeHours, now) {
  const w = parseActiveHours(activeHours);
  if (!w) return { active: true, nextAt: null };
  const start = atLocalMinutes(now, w.start);
  const end = atLocalMinutes(now, w.end);
  if (now >= start && now < end) return { active: true, nextAt: null };
  if (now < start) return { active: false, nextAt: start };
  const tomorrow = new Date(localDayStart(now));
  tomorrow.setDate(tomorrow.getDate() + 1);
  return { active: false, nextAt: atLocalMinutes(tomorrow.getTime(), w.start) };
}

/**
 * Page loads left now, from the load log.
 * @param {object} o
 * @param {string[]} o.loadsToday - ISO times of today's page loads (local day), any order
 * @param {string[]} o.loadsLastHour - ISO times of the page loads in the past 60 min
 * @returns {{hourUsed, dayUsed, hourLeft, dayLeft, hourFreesAt, dayFreesAt}}
 */
export function pagesLeft({ loadsToday = [], loadsLastHour = [], budget, now }) {
  const hourUsed = loadsLastHour.length;
  const dayUsed = loadsToday.length;
  const oldestHour = loadsLastHour.map(Date.parse).sort((a, b) => a - b)[0];
  const tomorrow = new Date(localDayStart(now));
  tomorrow.setDate(tomorrow.getDate() + 1);
  return {
    hourUsed,
    dayUsed,
    hourLeft: Math.max(0, budget.perHour - hourUsed),
    dayLeft: Math.max(0, budget.perDay - dayUsed),
    // When at least one page frees up again.
    hourFreesAt: hourUsed >= budget.perHour && Number.isFinite(oldestHour) ? oldestHour + HOUR : null,
    dayFreesAt: dayUsed >= budget.perDay ? tomorrow.getTime() : null,
  };
}

/**
 * May a new chunk start now? Checks, in order: cool-down, active hours,
 * per-day cap, per-hour cap, gap since the last page load.
 *
 * @returns {{ok: boolean, reason: string|null, nextAt: number|null, left: object}}
 */
export function chunkAllowed({ budget, now, cooldown = null, lastLoadAt = null, loadsToday = [], loadsLastHour = [], ignoreGap = false }) {
  const left = pagesLeft({ loadsToday, loadsLastHour, budget, now });
  if (cooldown && cooldown.until > now) {
    return { ok: false, reason: `cool-down after LinkedIn ended the session${cooldown.reason ? ` (${cooldown.reason})` : ''}`, nextAt: cooldown.until, left };
  }
  const win = activeWindow(budget.activeHours, now);
  if (!win.active) return { ok: false, reason: `outside active hours ${budget.activeHours}`, nextAt: win.nextAt, left };
  if (left.dayLeft <= 0) return { ok: false, reason: `daily cap reached (${left.dayUsed}/${budget.perDay} pages today)`, nextAt: left.dayFreesAt, left };
  if (left.hourLeft <= 0) return { ok: false, reason: `hourly cap reached (${left.hourUsed}/${budget.perHour} pages in the past hour)`, nextAt: left.hourFreesAt, left };
  if (!ignoreGap && lastLoadAt != null && budget.chunkGapMinutes > 0) {
    const gapEnds = lastLoadAt + budget.chunkGapMinutes * 60_000;
    if (now < gapEnds) return { ok: false, reason: `gap between chunks (${budget.chunkGapMinutes} min since the last page)`, nextAt: gapEnds, left };
  }
  return { ok: true, reason: null, nextAt: null, left };
}

/** "14:20" today, or "Mon 08:00" on another day (local time). */
export function formatWhen(ms, now = Date.now()) {
  if (ms == null) return '—';
  const d = new Date(ms);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return localDayStart(ms) === localDayStart(now) ? hm : `${d.toLocaleDateString('en-GB', { weekday: 'short' })} ${hm}`;
}

/** A random number of ms within a [min, max] seconds range. */
export function randomMs([lo, hi]) {
  return Math.round((lo + Math.random() * (hi - lo)) * 1000);
}
