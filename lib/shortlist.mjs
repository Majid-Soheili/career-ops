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

/** Markdown table for shortlist rows. `newSince` (ISO) marks rows first seen at or after it with 🆕. */
export function renderShortlist(rows, { newSince = null, generatedAt = new Date().toISOString(), title = 'Job shortlist' } = {}) {
  const lines = [
    `# ${title}`,
    '',
    `Generated ${generatedAt.slice(0, 16).replace('T', ' ')} UTC from data/jobs/jobs.db — do not edit; run \`node jobs-db.mjs shortlist\` to refresh.`,
    `${rows.length} position(s), best first. Duplicates, skipped and evaluated jobs are left out. 🆕 = found by the latest scan.`,
    'Send one to evaluation: `node jobs-db.mjs promote <ID>`. Look first: `node jobs-db.mjs show <ID>`.',
    '',
    '| # | ID | Company | Industry | Size | Role | Location | Score | Flags | Reason | Stage | Link |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|',
  ];
  rows.forEach((r, i) => {
    const isNew = newSince && r.first_seen >= newSince;
    lines.push(`| ${i + 1} | ${r.id}${isNew ? ' 🆕' : ''} | ${cell(r.company)} | ${cell(r.company_industry) || '—'} | ${cell(r.company_size) || '—'} | ${cell(r.title)} | ${cell(r.location)}${r.workplace && !String(r.location || '').includes(r.workplace) ? ` (${r.workplace})` : ''} | ${r.screen_score ?? '—'} | ${cell((r.screen_flags || []).map((f) => FLAG_LABELS[f] || f).join(', '))} | ${cell(r.screen_reason || (r.stage === 'new' ? 'not screened yet' : ''))} | ${r.stage}${r.promoted_at ? ' ✓promoted' : ''} | [${r.source}](${r.url}) |`);
  });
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
