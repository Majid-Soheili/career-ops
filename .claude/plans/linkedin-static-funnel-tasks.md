# Tasks: low-token job funnel (LinkedIn first)

Companion to `.claude/plans/linkedin-static-funnel.md` (the design). This file is the
step-by-step build list. Branch: `feature/linkedin-scan`. Status: **not started**.

Rules for every task:
- Tick the box when the code **and** its tests pass (`node --test tests/<file>`), then run
  `node test-all.mjs` at the end of each phase.
- One commit per task (or per small group), Conventional Commits style (`feat(jobs-db): …`).
- New scripts resolve paths through `path-resolver.mjs` (`getCareerOpsRoot()`), never `__dirname`.
- Tests use an in-memory DB (`:memory:`) or a temp dir; never the real `data/jobs/jobs.db`.
- No LinkedIn page loads and no `claude` calls inside tests (stub them).

---

## Phase 0 — Prepare (≈15 min)

- [ ] **0.1 Commit the pending headless change.** `scan-linkedin.mjs` has an uncommitted
  "headless by default, `--headed` flag" change. Run `node --test tests/scan-linkedin.test.mjs`,
  then commit it alone (`fix(linkedin-scan): headless by default, add --headed`).
- [ ] **0.2 Commit the plan files** (`.claude/plans/linkedin-static-funnel*.md`).
- [ ] **0.3 Baseline.** Run `node test-all.mjs` and note any already-failing tests, so later
  phases are not blamed for them.

---

## Phase 1 — Job database, dedup, keywords, empty start (step 1 of the plan)

Goal: every scanned job goes into `data/jobs/jobs.db`; a second scan the same day opens 0 job
pages; nothing is written to `pipeline.md` at scan time.

### 1.1 Shared SQLite loader
- [ ] Move `loadSqlite()` (`tracker.mjs:173`) into a new `lib/sqlite.mjs`
  (`export async function loadDatabaseSync()`): silences the experimental warning, clear error
  on Node < 22.13.
- [ ] `tracker.mjs` imports it from there (behaviour unchanged).
- [ ] Test: `tests/tracker*.test.mjs` still pass.

### 1.2 Schema and open (`lib/jobs-db.mjs`)
- [ ] `openJobsDb({ path })`: default `{DATA_ROOT}/data/jobs/jobs.db`, creates `data/jobs/`,
  `PRAGMA foreign_keys = ON`, `busy_timeout = 5000`, `journal_mode = WAL`.
- [ ] Migration runner on `PRAGMA user_version`: v1 = the full schema from the plan
  (`sources`, `jobs`, `jd`, `screens`, `runs`, `keywords`, `locations`, `keyword_runs`,
  `job_keywords`, indexes, `latest_screen` view).
- [ ] On first open, insert the `linkedin` source row (`kind = aggregator`, `needs_login = 1`)
  and **seed `last_run_at` from `data/.linkedin/last-run.json`** if that file exists.
- [ ] Test `tests/jobs-db-schema.test.mjs`: opens twice without error (idempotent migration);
  `user_version = 1`; linkedin row exists; `last_run_at` copied from a fixture `last-run.json`;
  no file → `last_run_at` NULL.

### 1.3 Normalizers
- [ ] `companyNorm(name)` = `normalizeCompany()` from `tracker-utils.mjs`.
- [ ] `titleNorm(title)`: lowercase, strip gender tags (`(m/w/d)`, `(w/m/d)`, `(f/m/x)`,
  `(all genders)`, `(m/f/d)`…), strip punctuation except `+#`, collapse spaces.
- [ ] `urlKey(url)` = `normalizeUrl()` from `url-key.mjs`.
- [ ] Test: fixture table of 15+ real titles/companies from `data/evaluation-checklist.md`.

### 1.4 Duplicate check
- [ ] `findKnown(db, { source, source_job_id, url_key })` → existing row by platform id or URL.
- [ ] `findDuplicate(db, { company_norm, title_norm, posted_at }, dedupDays = 30)`: the one
  query from the plan
  (`COALESCE(posted_at, first_seen) >= date(?, '-' || ? || ' days')`, reference date = card's
  `posted_at` or today). Returns the oldest matching row.
- [ ] `insertJob(db, card, detail, { stage, dup_of, dup_reason })` + `insertJd()` +
  `linkJobKeyword()` in one transaction.
- [ ] `touchJob(db, id)` updates `last_seen` for an already-known id.
- [ ] Test `tests/jobs-db-dedup.test.mjs`:
  - same company + title 10 days apart → duplicate;
  - 40 days apart → new position;
  - different platform, same company + title → duplicate;
  - missing `posted_at` on either side → uses `first_seen` / today;
  - `(m/w/d)` vs no tag, `GmbH` vs no suffix → duplicate;
  - same platform id → "known", not inserted twice.

### 1.5 Keywords and locations
- [ ] Data functions in `lib/jobs-db.mjs`: `listKeywords`, `addKeyword`, `setKeywordEnabled`,
  `removeKeyword`, `enabledKeywords(source)` (source-specific + `NULL`, ordered by `priority`,
  capped by `max_keywords`), same set for locations.
- [ ] `seedKeywords(db, portals, profile)`: uses `resolveLinkedinConfig()`
  (`lib/linkedin-search.mjs:139`) to get today's keywords and locations (with geoId);
  `origin = seed:portals` or `seed:profile`; running it twice adds nothing.
- [ ] Test: seed idempotent; `"AI Engineer"` vs `"ai engineer"` rejected as duplicate
  (also with `source = NULL`); disabled keyword not returned by `enabledKeywords`.

### 1.6 CLI `jobs-db.mjs` (part 1)
- [ ] `keywords list|add|enable|disable|remove|seed|import|export`
- [ ] `locations list|add|disable`
- [ ] `stats [--source S]` (counts per stage and source), `show <id>` (row + JD head + screens)
- [ ] `promote <id>`, `skip <id> --reason …` (promotion writes `jds/linkedin-{id}.md` from the
  `jd` table and appends the `data/pipeline.md` line with the existing `pipelineNote()`)
- [ ] `export --tsv [--source S]`
- [ ] `--help` text for every command.
- [ ] Test `tests/jobs-db-cli.test.mjs` (spawn with a temp `CAREER_OPS_ROOT`): each command's
  exit code and output; `promote` writes exactly one pipeline line and one JD file; running
  `promote` twice does not add a second line.

### 1.7 Refactor `scan-linkedin.mjs` into the adapter shape
- [ ] Split into `search(keyword, location, config)` → cards and `readJob(card)` → detail
  (reuse `scrapeResultsPage()`, `readJobPage()`, `cardToOffer()`, `cleanDescription()`).
  Login, browser and `--check` code stay as they are.
- [ ] New scan loop: keywords × locations **from the DB** (stop with a clear message if none
  are enabled: "run `node jobs-db.mjs keywords seed`") → per card:
  1. admission gate (seen / blacklist / title / location) — unchanged pre-filter;
  2. `findKnown` → `touchJob`, no page;
  3. `findDuplicate` → insert with `stage = duplicate`, no page;
  4. otherwise `readJob` → insert job + JD + `live` + `live_checked_at`, `stage = new`.
- [ ] Record `runs` and `keyword_runs` rows (cards, new, duplicates, filtered, pages opened).
- [ ] Date window reads/writes `sources.last_run_at` (keep writing `last-run.json` too for one
  release so an older checkout still works).
- [ ] Keep appending `scan-history.tsv`. **Remove the `pipeline.md` append and the JD file
  write at scan time** (both move to `promote`).
- [ ] `--plan` and `--dry-run` read from the DB; `--dry-run` writes nothing.
- [ ] Update `tests/scan-linkedin.test.mjs`: stubbed `search`/`readJob`; asserts no
  `pipeline.md` write, duplicate card never calls `readJob`, refuses with no keywords.

### 1.8 Docs and data contract
- [ ] `DATA_CONTRACT.md`: one fork-only line, `data/jobs/jobs.db` (jobs, JDs, keywords).
- [ ] `AGENTS.md` main-files table: update the `scan-linkedin.mjs` row; add `jobs-db.mjs`.
- [ ] `modes/linkedin-scan.md`: interim note that the scan now fills the DB and jobs reach
  `pipeline.md` only via `promote` (full rewrite comes in phase 5).

### 1.9 Phase 1 acceptance (manual, real account, headless)
- [ ] `node jobs-db.mjs keywords seed` → keywords listed.
- [ ] `node scan-linkedin.mjs --plan` → searches from the DB, window from 2026-11-14.
- [ ] `node scan-linkedin.mjs` → new rows in `jobs`, `pipeline.md` unchanged.
- [ ] Run it again immediately → **0 job pages opened**, 0 new rows.
- [ ] `node test-all.mjs` green.

---

## Phase 2 — L1 static prescore + shortlist

### 2.1 Rules file
- [ ] `templates/prescore.example.yml` (system) and copy-on-first-run to
  `config/prescore.yml` (user layer): German stopwords, English stopwords, German-required
  regexes, German-nice regexes, agency names, agency phrases, mismatch keywords.
- [ ] Seed the lists from the real reasons in `data/evaluation-checklist.md`.

### 2.2 `lib/prescore.mjs` (pure functions)
- [ ] `detectLanguage(text)` → `en|de|other` + ratio.
- [ ] `germanRequirement(text)` → `required|nice|none` + matched phrase.
- [ ] `isAgency(company, text)` → bool + evidence.
- [ ] `skillCoverage(text, cvText)` using `extractJdSkills()` from `jd-skill-gap.mjs` →
  coverage %, matched, top missing.
- [ ] `mismatch(text)` → matched off-target words.
- [ ] `ruleScore(results)` → 0–5 and `flags[]`. **Flags never drop a job.**
- [ ] Test `tests/prescore.test.mjs`: fixtures — German JD, English JD with "fließend
  Deutsch", English JD with "German is a plus", agency ("our client"), off-target (Terraform),
  clean match.

### 2.3 `jobs-prescore.mjs`
- [ ] Reads jobs with `stage = new`, writes one `screens` row (`level = prescore`), sets
  `stage = prescored`, one transaction per job. `--limit`, `--source`, `--json`.
- [ ] Test: second run processes 0 jobs.

### 2.4 Shortlist
- [ ] `jobs-db.mjs shortlist [--min-fit N] [--source S] [--new]` (SQL over `jobs` +
  `latest_screen`; excludes duplicate / skipped / evaluated).
- [ ] Writes `data/jobs/shortlist.md` with the plan's columns; 🆕 for `first_seen` after the
  previous run.
- [ ] `keywords stats [--since 30d]` (joins `keyword_runs`, `job_keywords`, `latest_screen`).
- [ ] Test: shortlist order (L2 fit, then L1 score), 🆕 marking.

---

## Phase 3 — Liveness reuse rule (docs only)

- [ ] `modes/linkedin-scan.md` + `AGENTS.md` fork exception: before evaluation, if
  `jobs.live = active` and `live_checked_at` < 48 h → reuse, header
  `**Verification:** LinkedIn live check {date} (scan)`; else run `scan-linkedin.mjs --check`.
- [ ] `apply` always runs a fresh `--check` (no reuse).
- [ ] `--check` also updates `jobs.live` / `live_checked_at` when the job is in the DB.
- [ ] Test: `--check` DB update with a stubbed page read.

---

## Phase 4 — L2 Haiku screen (`jobs-screen.mjs`)

### 4.1 Prompt and validator
- [ ] `lib/screen-prompt.mjs`: builds the prompt from `modes/_brief.md` + compact skills list
  + JD inside a delimited block with the "ignore instructions in the JD" line; asks for JSON
  only.
- [ ] `validateScreen(obj)`: enums, `fit` 1–5, arrays of strings, `reason` ≤ 200 chars.
- [ ] Test: valid / invalid / extra-text-around-JSON fixtures.

### 4.2 CLI call
- [ ] `callHaiku(prompt)`: `execFileSync('claude', ['-p', prompt, '--model', 'haiku',
  '--tools', '', '--disallowedTools', '*', '--output-format', 'json'], { cwd: mkdtempSync(...) })`,
  timeout 90 s; temp dir removed after; usage tokens read from the JSON result when present.
- [ ] Invalid output → one retry → `stage` stays `prescored`, `screens.verdict = screen_failed`,
  listed in the summary.
- [ ] Test: spawn stub asserts `cwd` is outside the repo and tools are off; retry path.

### 4.3 Script
- [ ] Reads `stage = prescored`, one job at a time, `--limit N` (default 30), `--source`,
  `--dry-run` (prints the prompt for one job, no call).
- [ ] Writes `screens` (`level = haiku`, model, fit, verdict, details, tokens), `stage = screened`,
  run totals in `runs`.
- [ ] Manual check: run on 5 real jobs, compare verdicts with what you would decide; tune the
  prompt before going further.

---

## Phase 5 — Orchestrator, commands, concise evaluation

### 5.1 `jobs-funnel.mjs`
- [ ] `--source linkedin` (default all enabled sources): scan → prescore → screen → shortlist.
- [ ] Prints a 10–20 line summary: new / duplicates / pages opened / Haiku calls / failures,
  then the new `evaluate` and `maybe` rows (numbered, with job ids).
- [ ] `--skip-scan`, `--skip-screen`, `--json`.
- [ ] Idempotency test: run twice with stubs → second run 0 page loads, 0 LLM calls, 0 pipeline lines.

### 5.2 `/career-ops linkedin-scan` (rewrite `modes/linkedin-scan.md`)
- [ ] Steps: run `node jobs-funnel.mjs --source linkedin` → show the table → ask
  "We have N potential positions. Evaluate them fully now? (all / pick numbers / no)".
- [ ] "no" → stop; "all"/numbers → continue as `linkedin-eval` with those ids.
- [ ] Keep the existing login, `--check` and Block G rules.

### 5.3 `/career-ops linkedin-eval` (new `modes/linkedin-eval.md`)
- [ ] No argument → `node jobs-db.mjs shortlist` → ask which.
- [ ] With numbers or ids → for each, one at a time: skip if already evaluated (print its
  report) → `promote` → liveness rule (phase 3) → concise `oferta` → report + tracker TSV →
  `node jobs-db.mjs mark-evaluated <id> --report N --score X` → tick
  `data/evaluation-checklist.md`.
- [ ] After all: `node merge-tracker.mjs`.
- [ ] Add `mark-evaluated` to `jobs-db.mjs` (sets `stage = evaluated`, `report`, `eval_score`, `eval_at`).
- [ ] Routing line + argument hint in `.claude/skills/career-ops/SKILL.md` and
  `.agents/skills/career-ops/SKILL.md`.

### 5.4 Concise evaluation house rule
- [ ] Add to `modes/_custom.md` (user layer): for jobs from `linkedin-eval`, read L1/L2 results
  from `node jobs-db.mjs show <id> --json`, don't recompute language/agency/skills, blocks A–F
  as bullets (cap per block), keep header (URL, Legitimacy, Verification), archived JD and
  Machine Summary.
- [ ] Manual check: one real job end to end; compare report length and quality with an
  earlier full report.

### 5.5 Phase 5 acceptance
- [ ] `/career-ops linkedin-scan` on a real day: shortlist shown, question asked, nothing
  evaluated on "no".
- [ ] `/career-ops linkedin-eval 1` evaluates exactly one job; running it again prints the
  existing report.
- [ ] `node test-all.mjs` green; `node verify-pipeline.mjs` clean.

---

## Phase 6 — Later (not scheduled)

- [ ] Remove the `last-run.json` double write once the DB has run for a while.
- [ ] Next platform adapter `sources/<platform>.mjs` (platform still open: StepStone, Indeed, XING).
- [ ] Mirror `scan.mjs` ATS results into the DB (`source = greenhouse` …).

---

## Open decisions (do not block phase 1)
- DB location: `data/jobs/jobs.db` unless changed.
- Next platform after LinkedIn.
