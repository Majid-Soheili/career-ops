// Static prescore, level 1 of the job funnel (fork-only, feature/linkedin-scan).
// Fixtures are sentences taken from real LinkedIn JDs (2026-11-19 scan).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { loadYaml } from '../lib/yaml-document.mjs';
import {
  compileRules, TEMPLATE_RULES_PATH, rulesPath, detectLanguage, germanRequirement, agencySignal,
  offTargetWords, skillCoverage, prescore,
} from '../lib/prescore.mjs';
import { openJobsDb, insertJob, addKeyword, linkJobKeyword, startRun, recordKeywordRun, keywordStats, getJob, shortlistRows } from '../lib/jobs-db.mjs';
import { renderShortlist } from '../lib/shortlist.mjs';
import { runPrescore } from '../jobs-prescore.mjs';
import { extractSkills } from '../skill-extract.mjs';

const rules = compileRules(loadYaml(readFileSync(TEMPLATE_RULES_PATH, 'utf-8')));
const CV_SKILLS = extractSkills('Python, PyTorch, RAG, LLMs, FastAPI, Docker, AWS, SQL, LangChain');

const EN_JD = 'We are looking for an engineer who will build our platform. You will work with the team and our customers on agents. This is a role for you if you are curious and you have experience with Python and RAG.';
const DE_JD = 'Wir suchen dich für unser Team. Du entwickelst mit uns die Plattform und bist für die Qualität der Modelle verantwortlich. Deine Erfahrung mit Python ist ein Muss und du bist sicher im Umgang mit Daten.';

test('JD language by stopwords', () => {
  assert.equal(detectLanguage(EN_JD, rules).lang, 'en');
  assert.equal(detectLanguage(DE_JD, rules).lang, 'de');
  assert.equal(detectLanguage('Python RAG', rules).lang, 'other');
});

test('German required vs nice-to-have (real wording)', () => {
  const required = [
    'Reisebereitschaft sowie Deutsch (C1) und Englisch sehr gut in Wort und Schrift',
    'Verhandlungssichere Deutsch- und gute Englischkenntnisse',
    'Sehr gute Deutsch- und Englischkenntnisse',
    'Verhandlungssicher in Deutsch und Englisch',
    'Fluent English and German (C1 or above)',
    'German from C1 for confident client communication',
    'If applying for Germany- it is a requirement that you are able to speak business level or fluent German',
    'Fluent in English and at least C1-level German.',
    'Proficiency in German and English (written and spoken).',
    'Language: English - Fluent (C1), German - Fluent (C1)',
    'Exzellente Englischkenntnisse sowie Deutschkenntnisse mindestens auf B2- Niveau',
    'Sehr gute Deutschkenntnisse, gute Englischkenntnisse von Vorteil.',
    'Sprachen: Fließende Deutschkenntnisse (C1+), gute Englischkenntnisse sind ein Plus.',
  ];
  for (const s of required) assert.equal(germanRequirement(s, rules).level, 'required', s);
  const nice = [
    'Languages: Fluent English is required; German is an advantage',
    'Proficiency in English; German would be a plus',
    'Fluency in English, German language skills are a plus.',
    'German helps for customer calls but isn\'t required',
    'German language skills are advantageous but not required.',
    'Language: German - Conversational (B1-B2), English - Fluent (C1)',
  ];
  for (const s of nice) assert.equal(germanRequirement(s, rules).level, 'nice', s);
  const none = [
    'Please be advised that a valid work permit for Germany is required for non-EU citizens',
    'Germany // Can be remote from Germany // 80-110K EUR plus shares',
    'Sehr gute Deutsch- oder Englischkenntnisse',
    'We provide a fully costed Deutschland Ticket',
  ];
  for (const s of none) assert.equal(germanRequirement(s, rules).level, 'none', s);
});

test('agency by company list or by a phrase that hides the employer', () => {
  assert.equal(agencySignal('Jobgether', EN_JD, rules).agency, true);
  assert.equal(agencySignal('Randstad Deutschland GmbH', EN_JD, rules).agency, false, 'list entries match the whole normalized name');
  assert.equal(agencySignal('Randstad', EN_JD, rules).agency, true);
  assert.equal(agencySignal('AI Futures', 'Our client is a Munich-based Physical AI startup.', rules).agency, true);
  assert.equal(agencySignal('X', 'Für unseren Kunden, ein Mittelständler, suchen wir', rules).agency, true);
  // consultancies talk about their customers: not an agency
  assert.equal(agencySignal('Deloitte', 'Du quantifizierst ihren Mehrwert für unsere Kunden.', rules).agency, false);
  assert.equal(agencySignal('Reply', 'Guide our client through the entire lifecycle.', rules).agency, false);
});

test('off-target words match whole words only', () => {
  assert.deepEqual(offTargetWords('Infrastructure as code with Terraform and GKE.', rules), ['Terraform', 'GKE']);
  assert.deepEqual(offTargetWords('We use SAPIENS and a sapling.', rules), []);
});

test('skill coverage uses the shared vocabulary', () => {
  const s = skillCoverage('You know Python, PyTorch and Kubernetes.', CV_SKILLS);
  assert.deepEqual(s.matched.sort(), ['PyTorch', 'Python']);
  assert.deepEqual(s.missing, ['Kubernetes']);
});

test('prescore: flags lower the score but never drop; no JD → no score', () => {
  const clean = prescore({ company: 'Acme', jdText: EN_JD }, rules, CV_SKILLS);
  assert.deepEqual(clean.flags, []);
  const german = prescore({ company: 'Acme', jdText: `${DE_JD}\nSehr gute Deutschkenntnisse (C1).` }, rules, CV_SKILLS);
  assert.deepEqual(german.flags, ['jd-german', 'german-required']);
  assert.ok(german.score < clean.score);
  assert.ok(german.score >= 0);
  const agency = prescore({ company: 'Jobgether', jdText: `${EN_JD} Terraform.` }, rules, CV_SKILLS);
  assert.deepEqual(agency.flags, ['agency', 'off-target']);
  assert.deepEqual(prescore({ company: 'X', jdText: '' }, rules, CV_SKILLS), { score: null, flags: ['no-jd'], reason: 'no JD stored', details: {} });
  // a JD with one recognised skill does not score 5
  assert.ok(prescore({ company: 'X', jdText: 'We use Python.' }, rules, CV_SKILLS).score < 4);
});

test('rules: config/prescore.yml wins over the template; bad pattern is named', () => {
  const root = mkdtempSync(join(tmpdir(), 'prescore-'));
  assert.equal(rulesPath(root), TEMPLATE_RULES_PATH);
  mkdirSync(join(root, 'config'));
  writeFileSync(join(root, 'config', 'prescore.yml'), 'off_target: [Cobol]\n');
  assert.equal(rulesPath(root), join(root, 'config', 'prescore.yml'));
  assert.throws(() => compileRules({ german: { required: ['(unclosed'] } }), /german\.required.*\(unclosed/);
});

// ── over the DB ──

async function dbWithJobs() {
  const db = await openJobsDb({ path: ':memory:', dataRoot: mkdtempSync(join(tmpdir(), 'prescore-db-')) });
  const T = Date.parse('2026-11-19T10:00:00Z');
  const a = insertJob(db, { source: 'linkedin', sourceJobId: '1', url: 'https://www.linkedin.com/jobs/view/1/', company: 'Acme', title: 'AI Engineer', stage: 'new', jdText: EN_JD }, { now: T });
  const b = insertJob(db, { source: 'linkedin', sourceJobId: '2', url: 'https://www.linkedin.com/jobs/view/2/', company: 'Beta', title: 'KI Engineer', stage: 'new', jdText: `${DE_JD} Deutsch (C1).` }, { now: T });
  const c = insertJob(db, { source: 'linkedin', sourceJobId: '3', url: 'https://www.linkedin.com/jobs/view/3/', company: 'Acme', title: 'AI Engineer', stage: 'duplicate', dupOf: a }, { now: T });
  const d = insertJob(db, { source: 'linkedin', sourceJobId: '4', url: 'https://www.linkedin.com/jobs/view/4/', company: 'Gamma', title: 'ML Engineer', stage: 'new' }, { now: T });
  return { db, ids: { a, b, c, d } };
}

test('runPrescore: only new jobs, once; dry run writes nothing; --rescore re-scores', async () => {
  const { db, ids } = await dbWithJobs();
  const dry = runPrescore(db, { rules, cvSkills: CV_SKILLS, dryRun: true });
  assert.equal(dry.processed, 3);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM screens').get().n, 0);
  assert.equal(getJob(db, ids.a).stage, 'new');

  const first = runPrescore(db, { rules, cvSkills: CV_SKILLS });
  assert.equal(first.processed, 3);
  assert.equal(getJob(db, ids.a).stage, 'prescored');
  assert.equal(getJob(db, ids.c).stage, 'duplicate', 'duplicates are never screened');
  assert.equal(runPrescore(db, { rules, cvSkills: CV_SKILLS }).processed, 0, 'second run does nothing');

  const again = runPrescore(db, { rules, cvSkills: CV_SKILLS, rescore: true });
  assert.equal(again.processed, 3);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM screens').get().n, 6, 'history is kept');
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM latest_screen WHERE level = 'prescore'`).get().n, 3);
});

test('shortlist: best first, flags shown, duplicates left out, 🆕 for the latest scan', async () => {
  const { db, ids } = await dbWithJobs();
  runPrescore(db, { rules, cvSkills: CV_SKILLS });
  const rows = shortlistRows(db);
  assert.deepEqual(rows.map((r) => r.id), [ids.a, ids.b, ids.d], 'scored best first, no-JD last, duplicate absent');
  assert.deepEqual(rows[1].l1_flags, ['jd-german', 'german-required']);
  assert.equal(shortlistRows(db, { minScore: 4.5 }).length, 0);
  const md = renderShortlist(rows, { newSince: '2026-11-19T00:00:00Z' });
  assert.match(md, new RegExp(`\\| 1 \\| ${ids.a} 🆕 \\| Acme \\| AI Engineer \\|`));
  assert.match(md, /DE JD, DE req/);
  assert.doesNotMatch(renderShortlist(rows, { newSince: '2027-01-01' }), /\| \d+ 🆕 \|/);
});

test('keyword stats join searches, found jobs and their prescore flags', async () => {
  const { db, ids } = await dbWithJobs();
  const { id: kw } = addKeyword(db, { keyword: 'AI Engineer' });
  const { id: kw2 } = addKeyword(db, { keyword: 'Unused' });
  db.exec(`INSERT INTO locations (name) VALUES ('Germany')`);
  const run = startRun(db, { source: 'linkedin' });
  recordKeywordRun(db, { runId: run, keywordId: kw, locationId: 1, cards: 25, newJobs: 2, duplicates: 1 });
  for (const id of [ids.a, ids.b, ids.c]) linkJobKeyword(db, id, kw);
  runPrescore(db, { rules, cvSkills: CV_SKILLS });
  const [k, unused] = keywordStats(db);
  assert.equal(k.cards, 25);
  assert.equal(k.jobs, 2, 'the duplicate is not counted');
  assert.equal(k.prescored, 2);
  assert.equal(k.germanRequired, 1);
  assert.equal(unused.id, kw2);
  assert.equal(unused.searches, 0);
});
