/**
 * screen-check.mjs — checks on Haiku's answer and the score computed in code
 * (fork-only, feature/linkedin-scan). Pure; no I/O.
 *
 * The model is never trusted: every id must come back once, and every quote
 * it gives as evidence must be found in that job's own posting (which catches
 * invented quotes and quotes taken from the neighbouring job in the batch).
 * The 0–5 score is computed here from the extracted facts and the CV, never
 * asked of the model.
 */

import { extractSkills } from '../skill-extract.mjs';

const LANGS = new Set(['en', 'de', 'other']);
const SENIORITY = new Set(['junior', 'mid', 'senior', 'lead', 'unclear']);

/** Score weights (plan, open question 16). */
export const SCORE = Object.freeze({ germanRequired: 1.5, agency: 1.0 });

// ── evidence quotes ──

/** Text normalised for quote matching: quote marks, dashes, bullets, markdown emphasis, spacing, case. */
export function normalizeQuoteText(text) {
  return String(text || '')
    .normalize('NFKC')
    .replace(/[‘’‚‛′`´]/g, "'")
    .replace(/[“”„‟″«»]/g, '"')
    .replace(/[‐-―−]/g, '-')
    .replace(/[*_]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * Is the quote in the JD? Leading bullets and a trailing period are ignored,
 * and a quote the model shortened with "…" / "..." must match part by part.
 * An empty quote is "found" (the caller decides whether empty is allowed).
 */
export function evidenceFound(quote, jdText) {
  const parts = String(quote || '')
    .split(/…|\.{3}/)
    .map((p) => normalizeQuoteText(p).replace(/^[-•·▪●◦>"'\s]+/, '').replace(/[."'\s]+$/, ''))
    .filter((p) => p.length);
  if (!parts.length) return true;
  const jd = normalizeQuoteText(jdText);
  return parts.every((p) => jd.includes(p));
}

/** Does the posting mention German at all? ("Germany" / "Deutschland" do not count.) */
export function germanMention(jdText) {
  return /\bdeutsch(?!land)|\bgerman\b/i.test(String(jdText || ''));
}

// ── one job's answer ──

/** Problems with one job's extracted fields (empty array = accepted). */
export function checkJob(item, jdText) {
  const problems = [];
  if (!LANGS.has(item.jd_language)) problems.push(`jd_language "${item.jd_language}"`);
  if (!SENIORITY.has(item.seniority)) problems.push(`seniority "${item.seniority}"`);
  for (const k of ['german_required', 'german_nice', 'agency']) {
    if (typeof item[k] !== 'boolean') problems.push(`${k} is not true/false`);
  }
  for (const k of ['german_evidence', 'agency_evidence']) {
    if (typeof item[k] !== 'string') problems.push(`${k} is not text`);
  }
  if (!Array.isArray(item.must_have_skills) || item.must_have_skills.some((s) => typeof s !== 'string')) {
    problems.push('must_have_skills is not a list of text');
  }
  if (problems.length) return problems;

  if (item.german_required && item.german_nice) problems.push('both German flags are true');
  if ((item.german_required || item.german_nice) && !item.german_evidence.trim()) problems.push('German flag without a quote');
  if (!evidenceFound(item.german_evidence, jdText)) problems.push(`german_evidence not in this posting: "${item.german_evidence.slice(0, 80)}"`);
  if (!evidenceFound(item.agency_evidence, jdText)) problems.push(`agency_evidence not in this posting: "${item.agency_evidence.slice(0, 80)}"`);
  return problems;
}

/**
 * Check one call's answer against the jobs sent.
 * @param {{id:number, jdText:string}[]} sent
 * @param {unknown} output - the structured output ({jobs: [...]})
 * @returns {{accepted: Map<number, object>, failed: Map<number, string[]>, extraIds: number[]}}
 */
export function checkBatch(sent, output) {
  const accepted = new Map();
  const failed = new Map();
  const items = Array.isArray(output?.jobs) ? output.jobs : null;
  if (!items) {
    for (const j of sent) failed.set(j.id, ['answer has no jobs list']);
    return { accepted, failed, extraIds: [] };
  }
  const byId = new Map();
  const extraIds = [];
  const sentIds = new Set(sent.map((j) => j.id));
  for (const item of items) {
    const id = Number(item?.id);
    if (!sentIds.has(id)) { extraIds.push(item?.id); continue; }
    byId.set(id, [...(byId.get(id) || []), item]);
  }
  for (const j of sent) {
    const got = byId.get(j.id) || [];
    if (!got.length) { failed.set(j.id, ['id missing from the answer']); continue; }
    if (got.length > 1) { failed.set(j.id, [`id returned ${got.length} times`]); continue; }
    const problems = checkJob(got[0], j.jdText);
    if (problems.length) failed.set(j.id, problems);
    else accepted.set(j.id, { ...got[0], id: j.id });
  }
  return { accepted, failed, extraIds };
}

// ── score (code, never the model) ──

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** CV facts the score needs: the skill vocabulary hits and the raw text. */
export function cvProfile(cvText) {
  return { skills: extractSkills(cvText), text: String(cvText || '') };
}

/**
 * Is one must-have skill in the CV? Through the shared vocabulary when it
 * knows the skill ("LLMs" = "LLM", "Retrieval-Augmented Generation" = "RAG"),
 * else the skill's name as a whole word in cv.md.
 */
export function skillInCv(skill, cv) {
  const canon = extractSkills(skill);
  if (canon.size) return [...canon].some((s) => cv.skills.has(s));
  const name = String(skill).trim();
  if (!name) return false;
  return new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(name)}(?![\\p{L}\\p{N}])`, 'iu').test(cv.text);
}

/**
 * 0–5 score: smoothed skill overlap 1 + 4 × (matched + 1) / (total + 2),
 * minus 1.5 for German required and 1.0 for an agency. "German a plus" and a
 * German-written posting are flags only.
 */
export function screenScore(fields, cv) {
  const seen = new Set();
  const skills = [];
  for (const s of fields.must_have_skills || []) {
    const k = String(s).trim().toLowerCase();
    if (k && !seen.has(k)) { seen.add(k); skills.push(String(s).trim()); }
  }
  const matched = skills.filter((s) => skillInCv(s, cv));
  const missing = skills.filter((s) => !matched.includes(s));
  let score = 1 + 4 * (matched.length + 1) / (skills.length + 2);
  if (fields.german_required) score -= SCORE.germanRequired;
  if (fields.agency) score -= SCORE.agency;
  score = Math.round(Math.max(0, Math.min(5, score)) * 10) / 10;
  return { score, matched, missing, total: skills.length };
}

/** Flags shown in the shortlist. They inform; they never drop a job. */
export function screenFlags(fields, jdText) {
  const flags = [];
  if (fields.jd_language === 'de') flags.push('jd-german');
  if (fields.german_required) flags.push('german-required');
  if (fields.german_nice) flags.push('german-nice');
  if (fields.agency) flags.push('agency');
  if (!fields.german_required && !fields.german_nice && !fields.german_evidence.trim() && germanMention(jdText)) {
    flags.push('german-unchecked');
  }
  return flags;
}

/** The `screens` row content for one accepted job. */
export function screenRow(fields, jdText, cv) {
  const s = screenScore(fields, cv);
  const parts = [fields.seniority, `skills ${s.matched.length}/${s.total}`];
  if (fields.german_required) parts.push('German required');
  else if (fields.german_nice) parts.push('German a plus');
  if (fields.agency) parts.push('agency');
  if (s.missing.length) parts.push(`missing: ${s.missing.slice(0, 4).join(', ')}`);
  const { id, ...facts } = fields;
  return {
    score: s.score,
    flags: screenFlags(fields, jdText),
    reason: parts.join(' · '),
    details: { ...facts, matched: s.matched, missing: s.missing },
  };
}
