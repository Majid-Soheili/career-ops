/**
 * shortlist.mjs — data/jobs/shortlist.md, the readable view of the job
 * database (fork-only, feature/linkedin-scan). Generated, never edited by hand.
 */

import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { shortlistRows, latestScanStart } from './jobs-db.mjs';

const FLAG_LABELS = {
  'no-jd': 'no JD', 'jd-german': 'DE JD', 'german-required': 'DE req', 'german-nice': 'DE nice',
  agency: 'agency', 'off-target': 'off-target',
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
    '| # | ID | Company | Role | Location | L1 | Flags | Skill cov. | L2 fit | Verdict | Reason | Stage | Link |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|',
  ];
  rows.forEach((r, i) => {
    const cov = r.l1_details?.skills?.coverage;
    const isNew = newSince && r.first_seen >= newSince;
    lines.push(`| ${i + 1} | ${r.id}${isNew ? ' 🆕' : ''} | ${cell(r.company)} | ${cell(r.title)} | ${cell(r.location)}${r.workplace && !String(r.location || '').includes(r.workplace) ? ` (${r.workplace})` : ''} | ${r.l1_score ?? '—'} | ${cell((r.l1_flags || []).map((f) => FLAG_LABELS[f] || f).join(', '))} | ${cov == null ? '—' : `${Math.round(cov * 100)}%`} | ${r.l2_fit ?? '—'} | ${cell(r.l2_verdict || '—')} | ${cell(r.l2_reason || r.l1_reason)} | ${r.stage}${r.promoted_at ? ' ✓promoted' : ''} | [${r.source}](${r.url}) |`);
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
