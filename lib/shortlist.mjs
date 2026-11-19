/**
 * shortlist.mjs — data/jobs/shortlist.md, the readable view of the job
 * database (fork-only, feature/linkedin-scan). Generated, never edited by hand.
 */

import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { shortlistRows, latestScanStart } from './jobs-db.mjs';

const FLAG_LABELS = {
  'jd-german': 'DE JD', 'german-required': 'DE req', 'german-nice': 'DE nice', agency: 'agency',
  'german-unchecked': 'DE? (check)', 'screen-failed': 'screen failed',
};

const cell = (v) => String(v ?? '').replace(/\|/g, '/').replace(/\s+/g, ' ').trim();

export function shortlistPath(dataRoot) {
  return join(dataRoot, 'data', 'jobs', 'shortlist.md');
}

const HEADER = [
  '| # | ID | Company | Industry | Size | Role | Location | Score | Flags | Reason | Stage | Link |',
  '|---|---|---|---|---|---|---|---|---|---|---|---|',
];

function rowLine(r, i, newSince) {
  const isNew = newSince && r.first_seen >= newSince;
  const why = r.eligible === false && r.ineligible_reason ? `**${r.ineligible_reason}** · ` : '';
  return `| ${i + 1} | ${r.id}${isNew ? ' 🆕' : ''} | ${cell(r.company)} | ${cell(r.company_industry) || '—'} | ${cell(r.company_size) || '—'} | ${cell(r.title)} | ${cell(r.location)}${r.workplace && !String(r.location || '').includes(r.workplace) ? ` (${r.workplace})` : ''} | ${r.screen_score ?? '—'} | ${cell((r.screen_flags || []).map((f) => FLAG_LABELS[f] || f).join(', '))} | ${cell(why + (r.screen_reason || (r.stage === 'new' ? 'not screened yet' : '')))} | ${r.stage}${r.promoted_at ? ' ✓promoted' : ''} | [${r.source}](${r.url}) |`;
}

/**
 * Markdown for shortlist rows, in two tables: eligible for full evaluation
 * (plan decision 21) and not eligible (German required, agency, not screened).
 * `newSince` (ISO) marks rows first seen at or after it with 🆕.
 */
export function renderShortlist(rows, { newSince = null, generatedAt = new Date().toISOString(), title = 'Job shortlist' } = {}) {
  const eligible = rows.filter((r) => r.eligible !== false);
  const other = rows.filter((r) => r.eligible === false);
  const lines = [
    `# ${title}`,
    '',
    `Generated ${generatedAt.slice(0, 16).replace('T', ' ')} UTC from data/jobs/jobs.db — do not edit; run \`node jobs-db.mjs shortlist\` to refresh.`,
    `${rows.length} position(s), best first. Duplicates, skipped and evaluated jobs are left out. 🆕 = found by the latest scan. Each funnel run's new positions are kept in data/jobs/shortlists/{date}_{time}.md.`,
    'Evaluate: `/career-ops linkedin-eval <ID> …` (or `node jobs-db.mjs promote <ID>`). Look first: `node jobs-db.mjs show <ID>`.',
    '',
    `## Eligible for full evaluation (${eligible.length})`,
    '',
    ...(eligible.length ? [...HEADER, ...eligible.map((r, i) => rowLine(r, i, newSince))] : ['(none)']),
    '',
    `## Not eligible (${other.length}) — German required, agency, or not screened yet`,
    '',
    'Kept for the record; `promote --force` overrides.',
    '',
    ...(other.length ? [...HEADER, ...other.map((r, i) => rowLine(r, i, newSince))] : ['(none)']),
  ];
  return lines.join('\n') + '\n';
}

/** Regenerate data/jobs/shortlist.md. Returns { path, rows }. */
export function writeShortlist(db, dataRoot, { source = null } = {}) {
  const rows = shortlistRows(db, { source });
  const path = shortlistPath(dataRoot);
  mkdirSync(join(dataRoot, 'data', 'jobs'), { recursive: true });
  writeFileSync(path, renderShortlist(rows, { newSince: latestScanStart(db, { source }) }));
  return { path, rows };
}
