/**
 * linkedin-search.mjs — the parts of the LinkedIn scan that need no browser.
 *
 * scan-linkedin.mjs drives a logged-in LinkedIn session; everything it decides
 * before or after touching a page lives here so it can be tested offline:
 * which keywords and locations to search, the search URL, the date window,
 * turning a result card into a posting, and the archived JD file.
 *
 * Ported from the user's msLinked project (mslinked/jobs.py, details.py).
 */

// LinkedIn redirects /jobs/search/ here and drops the text `location`, `sortBy` and `f_JT`
// parameters on the way (seen 2026-11-14). Only `geoId` keeps the location.
export const SEARCH_URL = 'https://www.linkedin.com/jobs/search-results/';

/** LinkedIn geoIds for location names, used when portals.yml gives no `geo_id`. Verified entries only. */
export const KNOWN_GEO_IDS = { germany: '101282230', deutschland: '101282230' };

export function geoIdFor(name) {
  return KNOWN_GEO_IDS[cleanSpaces(name).toLowerCase()] || null;
}
export const JOB_URL_PREFIX = 'https://www.linkedin.com/jobs/view/';
export const PAGE_SIZE = 25;
/** LinkedIn's radius filter only accepts these values, in miles. */
export const LINKEDIN_DISTANCES_MI = [5, 10, 25, 50, 100];
/** Overlap with the previous run so jobs posted while it was running are not missed. */
export const WINDOW_OVERLAP_S = 3600;

export const DEFAULTS = Object.freeze({
  enabled: true,
  maxKeywords: 8,
  firstRunDays: 7,
  maxPages: 5,
  maxDetails: 100,
  jobTypes: 'F',
});

const FIT_ORDER = ['primary', 'secondary', 'adjacent'];
const LEVEL_WORDS = /^(?:senior|sr\.?|lead|staff|principal|junior|jr\.?|mid(?:-level)?)\s+/i;
const ROLE_NOUNS = /\b(?:engineer|scientist|developer|architect|manager|analyst|researcher|consultant|specialist|lead)$/i;

function cleanSpaces(s) {
  return String(s ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * Turn one archetype name into LinkedIn search keywords.
 *
 *   "AI / LLM Engineer"             → ["AI Engineer", "LLM Engineer"]
 *   "ML / Data Engineer (Big Data)" → ["ML Engineer", "Data Engineer"]
 *   "AI Platform / LLMOps"          → ["AI Platform Engineer", "LLMOps"]
 *   "Senior Data Scientist"         → ["Data Scientist"]
 *
 * A part without a role noun borrows the role noun of a sibling part
 * ("AI" → "AI Engineer"), or "Engineer" when no sibling has one. A single
 * "...Ops" token (LLMOps, MLOps) is a discipline name and is kept as it is.
 *
 * @param {string} name
 * @returns {string[]}
 */
export function keywordsFromArchetypeName(name) {
  const base = cleanSpaces(String(name ?? '').replace(/\([^)]*\)/g, ' '));
  if (!base) return [];
  const parts = base.split('/').map((p) => cleanSpaces(p).replace(LEVEL_WORDS, '')).filter(Boolean);
  const siblingNoun = parts.map((p) => p.match(ROLE_NOUNS)?.[0]).find(Boolean) || 'Engineer';
  return parts.map((part) => {
    if (ROLE_NOUNS.test(part)) return part;
    if (/^\S+ops$/i.test(part)) return part;
    return `${part} ${siblingNoun}`;
  });
}

/**
 * Keywords for the scan, in archetype order (primary, secondary, adjacent;
 * file order within each), deduplicated case-insensitively, minus
 * `exclude`, capped at `max`.
 *
 * @param {Array<{name: string, fit?: string}>} archetypes
 * @param {{exclude?: string[], max?: number}} [options]
 * @returns {string[]}
 */
export function deriveKeywords(archetypes, { exclude = [], max = DEFAULTS.maxKeywords } = {}) {
  const list = Array.isArray(archetypes) ? archetypes.filter((a) => a && a.name) : [];
  const rank = (a) => {
    const i = FIT_ORDER.indexOf(String(a.fit || '').toLowerCase());
    return i === -1 ? FIT_ORDER.length : i;
  };
  const ordered = list.map((a, i) => ({ a, i })).sort((x, y) => rank(x.a) - rank(y.a) || x.i - y.i).map((x) => x.a);
  return finalizeKeywords(ordered.flatMap((a) => keywordsFromArchetypeName(a.name)), { exclude, max });
}

/** Dedupe (case-insensitive), drop excluded, cap. Shared by derived and explicit lists. */
export function finalizeKeywords(keywords, { exclude = [], max = DEFAULTS.maxKeywords } = {}) {
  const excluded = new Set((exclude || []).map((k) => cleanSpaces(k).toLowerCase()));
  const seen = new Set();
  const out = [];
  for (const raw of keywords || []) {
    const kw = cleanSpaces(raw);
    const key = kw.toLowerCase();
    if (!kw || excluded.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push(kw);
  }
  const cap = Number.isInteger(max) && max > 0 ? max : out.length;
  return out.slice(0, cap);
}

/**
 * Locations to search: `linkedin_search.locations` when given, otherwise the
 * profile's country (which already covers its cities), otherwise its city.
 *
 * @returns {Array<{name: string, distanceKm: number|null}>}
 */
export function deriveLocations(configured, profileLocation = {}) {
  const geo = (l) => (l.geo_id != null && /^\d+$/.test(String(l.geo_id).trim()) ? String(l.geo_id).trim() : geoIdFor(l.name));
  const fromConfig = (Array.isArray(configured) ? configured : [])
    .map((l) => (typeof l === 'string' ? { name: l } : l))
    .filter((l) => l && cleanSpaces(l.name))
    .map((l) => ({ name: cleanSpaces(l.name), geoId: geo(l), distanceKm: Number.isFinite(Number(l.distance_km)) && l.distance_km != null ? Number(l.distance_km) : null }));
  if (fromConfig.length) return fromConfig;
  const country = cleanSpaces(profileLocation?.country);
  if (country) return [{ name: country, geoId: geoIdFor(country), distanceKm: null }];
  const city = cleanSpaces(profileLocation?.city);
  if (city) return [{ name: city, geoId: geoIdFor(city), distanceKm: 25 }];
  return [];
}

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/**
 * Resolve the full scan settings from portals.yml and config/profile.yml.
 *
 * @param {object} portalsConfig - parsed portals.yml
 * @param {object} profile - parsed config/profile.yml
 */
export function resolveLinkedinConfig(portalsConfig = {}, profile = {}) {
  const raw = portalsConfig?.linkedin_search || {};
  const max = positiveInt(raw.max_keywords, DEFAULTS.maxKeywords);
  const exclude = Array.isArray(raw.exclude_keywords) ? raw.exclude_keywords : [];
  const explicit = Array.isArray(raw.keywords) && raw.keywords.length > 0;
  const keywords = explicit
    ? finalizeKeywords(raw.keywords, { exclude, max })
    : deriveKeywords(profile?.target_roles?.archetypes, { exclude, max });
  return {
    enabled: raw.enabled !== false && Object.keys(raw).length > 0,
    keywordSource: explicit ? 'portals.yml' : 'config/profile.yml archetypes',
    keywords,
    locations: deriveLocations(raw.locations, profile?.location),
    firstRunDays: positiveInt(raw.first_run_days, DEFAULTS.firstRunDays),
    maxPages: positiveInt(raw.max_pages, DEFAULTS.maxPages),
    maxDetails: positiveInt(raw.max_details, DEFAULTS.maxDetails),
    jobTypes: typeof raw.job_types === 'string' ? raw.job_types.replace(/\s+/g, '') : DEFAULTS.jobTypes,
  };
}

/** Nearest LinkedIn radius option, in miles, for a distance in km. */
export function kmToLinkedinDistance(km) {
  const miles = Number(km) / 1.609;
  return LINKEDIN_DISTANCES_MI.reduce((best, d) => (Math.abs(d - miles) < Math.abs(best - miles) ? d : best));
}

/**
 * Seconds of posting history to ask for. A forced `days` wins; otherwise the
 * time since the last successful run plus an hour of overlap; on a first run
 * `firstRunDays`.
 */
export function windowSeconds({ lastRunAt = null, now = Date.now(), firstRunDays = DEFAULTS.firstRunDays, days = null } = {}) {
  if (Number.isFinite(days) && days > 0) return Math.round(days * 86400);
  const last = lastRunAt ? Date.parse(lastRunAt) : NaN;
  if (!Number.isFinite(last) || last > now) return firstRunDays * 86400;
  return Math.round((now - last) / 1000) + WINDOW_OVERLAP_S;
}

/** LinkedIn search URL for one keyword × location × result page. */
export function buildSearchUrl({ keyword, location, geoId = null, distanceKm = null, windowS, jobTypes = '', page = 0 }) {
  const params = new URLSearchParams();
  params.set('keywords', keyword);
  if (geoId) params.set('geoId', String(geoId));
  else params.set('location', location);
  if (distanceKm != null) params.set('distance', String(kmToLinkedinDistance(distanceKm)));
  params.set('f_TPR', `r${Math.max(1, Math.round(windowS))}`);
  params.set('sortBy', 'DD');
  if (jobTypes) params.set('f_JT', jobTypes);
  if (page > 0) params.set('start', String(page * PAGE_SIZE));
  return `${SEARCH_URL}?${params.toString()}`;
}

export function jobUrl(jobId) {
  return `${JOB_URL_PREFIX}${jobId}/`;
}

/** LinkedIn job id from a /jobs/view/<id> URL or a ?currentJobId= URL, else null. */
export function linkedinJobId(url) {
  const s = String(url || '');
  const view = s.match(/linkedin\.com\/jobs\/view\/(?:[^/?#]*-)?(\d{6,})/i);
  if (view) return view[1];
  const current = s.match(/[?&]currentJobId=(\d{6,})/i);
  return current ? current[1] : null;
}

/**
 * One result card (as read by the page script) → posting for the admission
 * gate and the pipeline. Returns null for a card without a job id or title.
 */
export function cardToOffer(card, now = Date.now()) {
  if (!card || !/^\d+$/.test(String(card.job_id || '')) || !cleanSpaces(card.title)) return null;
  let posted = card.posted_at ? Date.parse(card.posted_at) : NaN;
  if (!Number.isFinite(posted) && card.posted_text) posted = parsePostedAgo(card.posted_text, now) ?? NaN;
  return {
    jobId: String(card.job_id),
    url: jobUrl(card.job_id),
    title: cleanSpaces(String(card.title).replace(/\s*\(Verified job\)\s*$/i, '')),
    company: cleanSpaces(card.company),
    location: cleanSpaces(card.location),
    postedAt: Number.isFinite(posted) ? posted : undefined,
    source: 'linkedin',
  };
}

/** Strip the "About the job" heading and the "show more" tail; collapse blank runs. */
export function cleanDescription(text) {
  if (!text) return '';
  return String(text)
    .replace(/^\s*About the job\s*/i, '')
    .replace(/\s*(?:…\s*)?(?:show|see) more\s*$/i, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const AGO_RE = /(\d+)\s+(minute|hour|day|week|month|year)s?\s+ago/i;
const AGO_MS = { minute: 60e3, hour: 3600e3, day: 86400e3, week: 7 * 86400e3, month: 30 * 86400e3, year: 365 * 86400e3 };

/** "3 days ago" → epoch ms, else undefined. */
export function parsePostedAgo(text, now = Date.now()) {
  const m = String(text || '').match(AGO_RE);
  if (!m) return undefined;
  return now - Number(m[1]) * AGO_MS[m[2].toLowerCase()];
}

/** Workplace type ("Remote" / "Hybrid" / "On-site") named in the job header, or ''. */
export function parseWorkplaceType(headerText) {
  const m = String(headerText || '').match(/\b(Remote|Hybrid|On-site)\b/i);
  return m ? m[1] : '';
}

/**
 * The company's LinkedIn industry from the job page's "About the company" box:
 * "About the company / Instaffo / 28,845 followers / Follow / Staffing and
 * Recruiting / • / 51-200 employees / …" → "Staffing and Recruiting".
 * '' when the box is missing or has no industry line.
 */
export function parseCompanyIndustry(aboutCompanyText) {
  const lines = String(aboutCompanyText || '').split('\n').map((l) => l.trim()).filter((l) => l && l !== '•');
  const follow = lines.findIndex((l) => /^follow(ing)?$/i.test(l));
  const sizeAt = lines.findIndex((l) => /\bemployees$/i.test(l));
  let at = -1;
  if (follow >= 0 && follow + 1 < lines.length && follow + 1 !== sizeAt) at = follow + 1;
  else if (sizeAt > 0) at = sizeAt - 1;
  const line = at >= 0 ? lines[at] : '';
  if (!line || /followers$|on linkedin$|^follow/i.test(line) || line.length > 80) return '';
  return line;
}

/** Company size from the same box: "51-200 employees" → "51-200"; '' when not shown. */
export function parseCompanySize(aboutCompanyText) {
  const m = String(aboutCompanyText || '').match(/(?:^|\n)\s*([\d,]+(?:\s*-\s*[\d,]+|\+))\s+employees\s*(?:\n|$)/i);
  return m ? m[1].replace(/\s+/g, '') : '';
}

/** Repo-relative path of the archived JD for a LinkedIn job. */
export function jdRelativePath(jobId) {
  return `jds/linkedin-${jobId}.md`;
}

/** Markdown body of the archived JD file. */
export function formatJdFile(offer, description, fetchedDate) {
  const lines = [
    `# ${offer.title} — ${offer.company || 'Unknown company'}`,
    '',
    `**URL:** ${offer.url}`,
    `**Source:** LinkedIn (scan-linkedin.mjs, logged-in session)`,
    `**Location:** ${offer.location || '—'}`,
  ];
  if (offer.workplaceType) lines.push(`**Workplace:** ${offer.workplaceType}`);
  if (Number.isFinite(offer.postedAt)) lines.push(`**Posted:** ${new Date(offer.postedAt).toISOString().slice(0, 10)}`);
  if (offer.applicants) lines.push(`**Applicants:** ${offer.applicants}`);
  lines.push(`**Fetched:** ${fetchedDate}`, '', '## Job Description', '', description || '(description not available)', '');
  return lines.join('\n');
}

/** The `note:` text the pipeline line carries, pointing evaluation at the archived JD. */
export function pipelineNote(jobId, { checkedAt = null } = {}) {
  // Checked by `jobs-db.mjs promote` → the evaluation reuses it, no second check.
  if (checkedAt) return `jd local:${jdRelativePath(jobId)}; LinkedIn live check ${String(checkedAt).slice(0, 10)}`;
  return `jd local:${jdRelativePath(jobId)}; confirm with scan-linkedin --check`;
}
