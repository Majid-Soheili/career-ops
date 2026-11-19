/**
 * prescore.mjs — level 1 of the job funnel: static rules, zero tokens
 * (fork-only, feature/linkedin-scan; design in .claude/plans/linkedin-static-funnel.md).
 *
 * Pure functions over a JD's text. Rules come from config/prescore.yml (or
 * templates/prescore.example.yml). Flags NEVER drop a job; they lower the
 * rule score and are shown in the shortlist so the user decides.
 */

import { existsSync, readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { loadYaml } from './yaml-document.mjs';
import { extractSkills } from '../skill-extract.mjs';
import { companyNorm } from './jobs-db.mjs';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const TEMPLATE_RULES_PATH = join(REPO_ROOT, 'templates', 'prescore.example.yml');

export const FLAGS = Object.freeze(['no-jd', 'jd-german', 'german-required', 'german-nice', 'agency', 'off-target']);

/** Path of the rules in use: config/prescore.yml in the data root, else the template. */
export function rulesPath(dataRoot) {
  const user = join(dataRoot, 'config', 'prescore.yml');
  return existsSync(user) ? user : TEMPLATE_RULES_PATH;
}

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()) : []);
const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);

/** Parse + compile a rules object (from YAML). Throws with the bad pattern named. */
export function compileRules(raw = {}) {
  const compile = (src, where) => {
    try {
      return new RegExp(src, 'i');
    } catch (err) {
      throw new Error(`prescore rules: bad pattern in ${where}: ${src} (${err.message})`);
    }
  };
  const lang = raw.language || {};
  const german = raw.german || {};
  const agency = raw.agency || {};
  const score = raw.score || {};
  return {
    deStop: new Set(list(lang.german_stopwords).map((w) => w.toLowerCase())),
    enStop: new Set(list(lang.english_stopwords).map((w) => w.toLowerCase())),
    minRatio: num(lang.min_ratio, 1.5),
    germanNice: list(german.nice).map((p) => compile(p, 'german.nice')),
    germanRequired: list(german.required).map((p) => compile(p, 'german.required')),
    agencyCompanies: new Set(list(agency.companies).map((c) => companyNorm(c)).filter(Boolean)),
    agencyPhrases: list(agency.phrases).map((p) => compile(`\\b(?:${p})\\b`, 'agency.phrases')),
    offTarget: list(raw.off_target).map((w) => ({ word: w, re: new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(w)}(?![\\p{L}\\p{N}])`, 'iu') })),
    score: {
      germanRequired: num(score.german_required, 1.5),
      jdGerman: num(score.jd_german, 1.0),
      maxGerman: num(score.max_german, 2.0),
      agency: num(score.agency, 1.0),
      offTargetEach: num(score.off_target_each, 0.3),
      offTargetMax: num(score.off_target_max, 1.0),
    },
  };
}

/** Load and compile the rules for a data root. */
export function loadRules(dataRoot) {
  const path = rulesPath(dataRoot);
  return { path, rules: compileRules(loadYaml(readFileSync(path, 'utf-8')) || {}) };
}

// ── checks ──

/** Sentences / lines, the unit every pattern is matched against. */
export function sentences(text) {
  return String(text || '').split(/\n+|(?<=[.!?;])\s+/).map((s) => s.trim()).filter(Boolean);
}

/** 'de' | 'en' | 'other' by stopword counts. */
export function detectLanguage(text, rules) {
  let de = 0;
  let en = 0;
  for (const w of String(text || '').toLowerCase().match(/\p{L}+/gu) || []) {
    if (rules.deStop.has(w)) de++;
    if (rules.enStop.has(w)) en++;
  }
  let lang = 'other';
  if (de + en >= 10) lang = de >= en * rules.minRatio ? 'de' : en >= de ? 'en' : 'mixed';
  return { lang, de, en };
}

/** German requirement: 'required' | 'nice' | 'none', with the sentence that decided it. */
export function germanRequirement(text, rules) {
  let nice = null;
  for (const s of sentences(text)) {
    if (rules.germanNice.some((re) => re.test(s))) {
      nice ??= s;
      continue;
    }
    if (rules.germanRequired.some((re) => re.test(s))) return { level: 'required', evidence: s.slice(0, 200) };
  }
  return nice ? { level: 'nice', evidence: nice.slice(0, 200) } : { level: 'none', evidence: null };
}

/** Staffing agency / talent marketplace: by company name or by phrase. */
export function agencySignal(company, text, rules) {
  const c = companyNorm(company);
  if (c && rules.agencyCompanies.has(c)) return { agency: true, evidence: `company: ${company}` };
  for (const s of sentences(text)) {
    if (rules.agencyPhrases.some((re) => re.test(s))) return { agency: true, evidence: s.slice(0, 200) };
  }
  return { agency: false, evidence: null };
}

/** Skill overlap with the CV, using the shared vocabulary in skill-extract.mjs. */
export function skillCoverage(text, cvSkills) {
  const jd = [...extractSkills(text)];
  const matched = jd.filter((s) => cvSkills.has(s));
  const missing = jd.filter((s) => !cvSkills.has(s));
  return { total: jd.length, matched, missing, coverage: jd.length ? matched.length / jd.length : null };
}

/** Off-target words found in the JD. */
export function offTargetWords(text, rules) {
  return rules.offTarget.filter(({ re }) => re.test(text)).map(({ word }) => word);
}

/**
 * Score one job. Returns the `screens` row content: score 0–5 (null without
 * a JD), flags, one-line reason, details.
 *
 * @param {{company?: string, jdText?: string|null}} job
 * @param {ReturnType<typeof compileRules>} rules
 * @param {Set<string>} cvSkills - extractSkills(cv.md)
 */
export function prescore(job, rules, cvSkills) {
  const text = job.jdText || '';
  if (!text.trim()) {
    return { score: null, flags: ['no-jd'], reason: 'no JD stored', details: {} };
  }
  const language = detectLanguage(text, rules);
  const german = germanRequirement(text, rules);
  const agency = agencySignal(job.company, text, rules);
  const skills = skillCoverage(text, cvSkills);
  const off = offTargetWords(text, rules);

  const flags = [];
  if (language.lang === 'de') flags.push('jd-german');
  if (german.level === 'required') flags.push('german-required');
  if (german.level === 'nice') flags.push('german-nice');
  if (agency.agency) flags.push('agency');
  if (off.length) flags.push('off-target');

  const s = rules.score;
  // Smoothed coverage: (matched + 1) / (total + 2). A JD where the vocabulary
  // found 1 skill out of 1 says little, so it scores near the middle, not 5;
  // no skills found at all scores 0.5.
  const cov = (skills.matched.length + 1) / (skills.total + 2);
  let germanPenalty = 0;
  if (german.level === 'required') germanPenalty += s.germanRequired;
  if (language.lang === 'de') germanPenalty += s.jdGerman;
  let score = 1 + 4 * cov
    - Math.min(germanPenalty, s.maxGerman)
    - (agency.agency ? s.agency : 0)
    - Math.min(off.length * s.offTargetEach, s.offTargetMax);
  score = Math.round(Math.max(0, Math.min(5, score)) * 10) / 10;

  const parts = [`skills ${skills.matched.length}/${skills.total}`];
  if (german.level === 'required') parts.push('German required');
  else if (language.lang === 'de') parts.push('German JD');
  if (agency.agency) parts.push('agency');
  if (off.length) parts.push(`off-target: ${off.join(', ')}`);
  if (skills.missing.length) parts.push(`missing: ${skills.missing.slice(0, 4).join(', ')}`);

  return {
    score,
    flags,
    reason: parts.join(' · '),
    details: {
      language,
      german,
      agency,
      skills: { coverage: skills.coverage == null ? null : Math.round(skills.coverage * 100) / 100, matched: skills.matched, missing: skills.missing },
      off_target: off,
    },
  };
}
