# Tasks: low-token job funnel (LinkedIn first)

Companion to `.claude/plans/linkedin-static-funnel.md` (the design). This file is the
step-by-step build list. Branch: `feature/linkedin-scan`. Status: **phases 0–2 done 2026-11-19** (phase 1 verified with two real LinkedIn runs, phase 2 on the 135 stored jobs); **L1 prescore removed the same day** (task 4.6, done early).

Rules for every task:
- Tick the box when the code **and** its tests pass (`node --test tests/<file>`), then run
  `node test-all.mjs` at the end of each phase.
- One commit per task (or per small group), Conventional Commits style (`feat(jobs-db): …`).
- New scripts resolve paths through `path-resolver.mjs` (`getCareerOpsRoot()`), never `__dirname`.
- Tests use an in-memory DB (`:memory:`) or a temp dir; never the real `data/jobs/jobs.db`.
- No LinkedIn page loads and no `claude` calls inside tests (stub them).

---

## Phase 0 — Prepare (≈15 min)

- [x] **0.1 Commit the pending headless change.** `scan-linkedin.mjs` has an uncommitted
  "headless by default, `--headed` flag" change. Run `node --test tests/scan-linkedin.test.mjs`,
  then commit it alone (`fix(linkedin-scan): headless by default, add --headed`).
- [x] **0.2 Commit the plan files** (`.claude/plans/linkedin-static-funnel*.md`).
- [x] **0.3 Baseline.** Run `node test-all.mjs` and note any already-failing tests, so later
  phases are not blamed for them. → 22489 passed, 1 failed: `tests/audit-portals-exit.test.mjs`
  (pre-existing; it prints a warning because `.env` sits in the code folder).

---

## Phase 1 — Job database, dedup, keywords, empty start (step 1 of the plan)

Goal: every scanned job goes into `data/jobs/jobs.db`; a second scan the same day opens 0 job
pages; nothing is written to `pipeline.md` at scan time.

### 1.1 Shared SQLite loader
- [x] Move `loadSqlite()` (`tracker.mjs:173`) into a new `lib/sqlite.mjs`
  (`export async function loadDatabaseSync()`): silences the experimental warning, clear error
  on Node < 22.13.
- [x] `tracker.mjs` imports it from there (behaviour unchanged).
- Built: `lib/sqlite.mjs` returns `null` instead of throwing; each caller prints its own message.
- [x] Test: `tests/tracker*.test.mjs` still pass.

### 1.2 Schema and open (`lib/jobs-db.mjs`)
- [x] `openJobsDb({ path })`: default `{DATA_ROOT}/data/jobs/jobs.db`, creates `data/jobs/`,
  `PRAGMA foreign_keys = ON`, `busy_timeout = 5000`, `journal_mode = WAL`.
- [x] Migration runner on `PRAGMA user_version`: v1 = the full schema from the plan
  (`sources`, `jobs`, `jd`, `screens`, `runs`, `keywords`, `locations`, `keyword_runs`,
  `job_keywords`, indexes, `latest_screen` view).
- [x] On first open, insert the `linkedin` source row (`kind = aggregator`, `needs_login = 1`)
  and **seed `last_run_at` from `data/.linkedin/last-run.json`** if that file exists.
- [x] Test `tests/jobs-db-schema.test.mjs`: opens twice without error (idempotent migration);
  `user_version = 1`; linkedin row exists; `last_run_at` copied from a fixture `last-run.json`;
  no file → `last_run_at` NULL.

### 1.3 Normalizers
- [x] `companyNorm(name)` = `normalizeCompany()` from `tracker-utils.mjs`.
- [x] `titleNorm(title)`: lowercase, strip gender tags (`(m/w/d)`, `(w/m/d)`, `(f/m/x)`,
  `(all genders)`, `(m/f/d)`…), strip punctuation except `+#`, collapse spaces.
- [x] `urlKey(url)` = `normalizeUrl()` from `url-key.mjs`.
- [x] Test: fixture table of 15+ real titles/companies from `data/evaluation-checklist.md`.

### 1.4 Duplicate check
- [x] `findKnown(db, { source, source_job_id, url_key })` → existing row by platform id or URL.
- [x] `findDuplicate(db, { company_norm, title_norm, posted_at }, dedupDays = 30)`: the one
  query from the plan
  (`COALESCE(posted_at, first_seen) >= date(?, '-' || ? || ' days')`, reference date = card's
  `posted_at` or today). Returns the oldest matching row.
- [x] `insertJob(db, card, detail, { stage, dup_of, dup_reason })` + `insertJd()` +
  `linkJobKeyword()` in one transaction.
- [x] `touchJob(db, id)` updates `last_seen` for an already-known id.
- [x] Test `tests/jobs-db-dedup.test.mjs`:
  - same company + title 10 days apart → duplicate;
  - 40 days apart → new position;
  - different platform, same company + title → duplicate;
  - missing `posted_at` on either side → uses `first_seen` / today;
  - `(m/w/d)` vs no tag, `GmbH` vs no suffix → duplicate;
  - same platform id → "known", not inserted twice.

### 1.5 Keywords and locations
- [x] Data functions in `lib/jobs-db.mjs`: `listKeywords`, `addKeyword`, `setKeywordEnabled`,
  `removeKeyword`, `enabledKeywords(source)` (source-specific + `NULL`, ordered by `priority`,
  capped by `max_keywords`), same set for locations.
- [x] `seedKeywords(db, portals, profile)`: uses `resolveLinkedinConfig()`
  (`lib/linkedin-search.mjs:139`) to get today's keywords and locations (with geoId);
  `origin = seed:portals` or `seed:profile`; running it twice adds nothing.
- [x] Test: seed idempotent; `"AI Engineer"` vs `"ai engineer"` rejected as duplicate
  (also with `source = NULL`); disabled keyword not returned by `enabledKeywords`.

### 1.6 CLI `jobs-db.mjs` (part 1)
- [x] `keywords list|add|enable|disable|remove|seed|import|export`
- [x] `locations list|add|disable`
- [x] `stats [--source S]` (counts per stage and source), `show <id>` (row + JD head + screens)
- [x] `promote <id>`, `skip <id> --reason …` (promotion writes `jds/linkedin-{id}.md` from the
  `jd` table and appends the `data/pipeline.md` line with the existing `pipelineNote()`)
- [x] `export --tsv [--source S]`
- [x] `--help` text for every command.
- [x] Test `tests/jobs-db-cli.test.mjs` (spawn with a temp `CAREER_OPS_ROOT`): each command's
  exit code and output; `promote` writes exactly one pipeline line and one JD file; running
  `promote` twice does not add a second line.

### 1.7 Refactor `scan-linkedin.mjs` into the adapter shape
- [x] Split into `search(keyword, location, config)` → cards and `readJob(card)` → detail
  (reuse `scrapeResultsPage()`, `readJobPage()`, `cardToOffer()`, `cleanDescription()`).
  Login, browser and `--check` code stay as they are.
- [x] New scan loop: keywords × locations **from the DB** (stop with a clear message if none
  are enabled: "run `node jobs-db.mjs keywords seed`") → per card:
  1. admission gate (seen / blacklist / title / location) — unchanged pre-filter;
  2. `findKnown` → `touchJob`, no page;
  3. `findDuplicate` → insert with `stage = duplicate`, no page;
  4. otherwise `readJob` → insert job + JD + `live` + `live_checked_at`, `stage = new`.
- [x] Record `runs` and `keyword_runs` rows (cards, new, duplicates, filtered, pages opened).
- [x] Date window reads/writes `sources.last_run_at` (keep writing `last-run.json` too for one
  release so an older checkout still works).
- [x] Keep appending `scan-history.tsv`. **Remove the `pipeline.md` append and the JD file
  write at scan time** (both move to `promote`).
- [x] `--plan` and `--dry-run` read from the DB; `--dry-run` writes nothing.
- [x] Update `tests/scan-linkedin.test.mjs`: stubbed `search`/`readJob`; asserts no
  `pipeline.md` write, duplicate card never calls `readJob`, refuses with no keywords.

### 1.8 Docs and data contract
- [x] `DATA_CONTRACT.md`: one fork-only line, `data/jobs/jobs.db` (jobs, JDs, keywords).
- [x] `AGENTS.md` main-files table: update the `scan-linkedin.mjs` row; add `jobs-db.mjs`.
- [x] `modes/linkedin-scan.md`: interim note that the scan now fills the DB and jobs reach
  `pipeline.md` only via `promote` (full rewrite comes in phase 5).

### Built differently from the plan (phase 1)
- `jobs` has two extra columns: `skip_reason` (why a job is `skipped`: `expired` or the
  user's reason) and `promoted_at` (makes `promote` idempotent).
- The scan loop is platform-neutral in `lib/jobs-scan.mjs` (`runSourceScan`);
  `scan-linkedin.mjs` only supplies the LinkedIn adapter. Tests: `tests/jobs-scan.test.mjs`.
- Duplicate check runs after the gate and the age filter (filtered cards are never stored),
  and also catches two new cards with the same company + title in one run.
- Expired jobs are stored with `stage = skipped`, `skip_reason = expired`, so they are not
  reopened. Jobs over `max_details` are not stored, and then the date window is not moved
  forward, so the next run picks them up.
- `keywords seed` copies every keyword (ignoring `max_keywords`); `max_keywords` caps the
  searches per run, in priority order.
- `promote` also clears a `duplicate` or `skipped` mark. `mark-evaluated` stays in phase 5.
- Interim `modes/linkedin-scan.md`: after the scan the agent asks which #ids to evaluate and
  promotes only those (full rewrite in phase 5).
- Tests: `tests/jobs-db.test.mjs`, `tests/jobs-scan.test.mjs`, `tests/jobs-db-cli.test.mjs`,
  and new cases in `tests/scan-linkedin.test.mjs`.

### 1.9 Phase 1 acceptance (manual, real account, headless)
- [x] `node jobs-db.mjs keywords seed` → keywords listed.
- [x] `node scan-linkedin.mjs --plan` → searches from the DB, window from 2026-11-14.
- [x] `node scan-linkedin.mjs` → new rows in `jobs`, `pipeline.md` unchanged.
- [x] Run it again immediately → **0 job pages opened**, 0 new rows.
- [x] `node test-all.mjs`: all new tests pass; only the pre-existing `audit-portals-exit` failure remains (see 0.3).
- Result 2026-11-19, run 1: 1,000 cards / 395 distinct, 29 duplicates (no page), 100 pages →
  100 new jobs with JD, 46 over the cap, window kept at 2026-11-14. Run 2: 128 already in DB
  (0 pages), 11 duplicates, 35 pages → 35 new; window moved to 2026-11-19. `pipeline.md`
  untouched both times.

---

## Phase 2 — L1 static prescore + shortlist

> **Superseded 2026-11-19:** L1 is replaced by the Haiku screen (plan decision 7) and its code is removed (task 4.6). Its 135 stored results stay in `screens` (`level = prescore`) as the baseline for task 4.5. The shortlist and `keywords stats` stay, now over Haiku screens.

### 2.1 Rules file
- [x] `templates/prescore.example.yml` (system) and copy-on-first-run to
  `config/prescore.yml` (user layer): German stopwords, English stopwords, German-required
  regexes, German-nice regexes, agency names, agency phrases, mismatch keywords.
- [x] Seed the lists from the real reasons in `data/evaluation-checklist.md`.

### 2.2 `lib/prescore.mjs` (pure functions)
- [x] `detectLanguage(text)` → `en|de|other` + ratio.
- [x] `germanRequirement(text)` → `required|nice|none` + matched phrase.
- [x] `isAgency(company, text)` → bool + evidence.
- [x] `skillCoverage(text, cvText)` using `extractJdSkills()` from `jd-skill-gap.mjs` →
  coverage %, matched, top missing.
- [x] `mismatch(text)` → matched off-target words.
- [x] `ruleScore(results)` → 0–5 and `flags[]`. **Flags never drop a job.**
- [x] Test `tests/prescore.test.mjs`: fixtures — German JD, English JD with "fließend
  Deutsch", English JD with "German is a plus", agency ("our client"), off-target (Terraform),
  clean match.

### 2.3 `jobs-prescore.mjs`
- [x] Reads jobs with `stage = new`, writes one `screens` row (`level = prescore`), sets
  `stage = prescored`, one transaction per job. `--limit`, `--source`, `--json`.
- [x] Test: second run processes 0 jobs.

### 2.4 Shortlist
- [x] `jobs-db.mjs shortlist [--min-fit N] [--source S] [--new]` (SQL over `jobs` +
  `latest_screen`; excludes duplicate / skipped / evaluated).
- [x] Writes `data/jobs/shortlist.md` with the plan's columns; 🆕 for `first_seen` after the
  previous run.
- [x] `keywords stats [--since 30d]` (joins `keyword_runs`, `job_keywords`, `latest_screen`).
- [x] Test: shortlist order (L2 fit, then L1 score), 🆕 marking.

### Built differently from the plan (phase 2)
- **No copy-on-first-run.** `jobs-prescore.mjs` reads `config/prescore.yml` if it exists,
  else `templates/prescore.example.yml` directly, so nothing is written to the user layer
  automatically. Copy the template to change the rules; `--rescore` re-scores after an edit.
- **Skill overlap uses `extractSkills()` from `skill-extract.mjs`**, not `extractJdSkills()`:
  on the real LinkedIn JDs `extractJdSkills()` found nothing in 82 of 135 (it needs a
  requirements heading); the shared vocabulary found skills in 132 of 135.
- **Smoothed coverage** `(matched + 1) / (total + 2)`: a JD with 1 recognised skill out of 1
  no longer scores 5.
- Rules tuned on the real data: a sentence matching "nice" is not "required", but the nice
  pattern must not reach across "Englisch" ("Sehr gute Deutschkenntnisse, gute
  Englischkenntnisse von Vorteil" is required); `german\b` so "Germany" never counts;
  agency phrases only where the employer is hidden ("our client is", "für unseren Kunden"),
  not a consultancy's "für unsere Kunden".
- `--min-fit` is `--min-score` (applies to L1 or L2). `--dry-run` and `--rescore` added.
- `modes/linkedin-scan.md`: the agent runs `jobs-prescore.mjs` after the scan and shows the
  new rows of the shortlist before asking.
- Tests: `tests/jobs-prescore.test.mjs` (real JD sentences as fixtures), CLI case in
  `tests/jobs-db-cli.test.mjs`.
- Result 2026-11-19 on the 135 stored jobs: jd-german 55, german-required 54, agency 19,
  off-target 23, german-nice 11. All 13 English-JD German-required flags checked by hand: correct.

---

## Phase 3 — Liveness reuse rule (docs only)

- [ ] `modes/linkedin-scan.md` + `AGENTS.md` fork exception: before evaluation, if
  `jobs.live = active` and `live_checked_at` < 48 h → reuse, header
  `**Verification:** LinkedIn live check {date} (scan)`; else run `scan-linkedin.mjs --check`.
- [ ] `apply` always runs a fresh `--check` (no reuse).
- [ ] `--check` also updates `jobs.live` / `live_checked_at` when the job is in the DB.
- [ ] Test: `--check` DB update with a stubbed page read.

---

## Phase 4 — L2 Haiku screen (`jobs-screen.mjs`) — rewritten 2026-11-19

Decisions 7–11, 15, 17 and open questions 12–14, 16 in the plan. Prompt, schema and checks: `.claude/plans/linkedin-haiku-screen-prompt.md`.

### 4.1 Prompt builder (`lib/screen-prompt.mjs`, pure)
- [ ] `SYSTEM_PROMPT`: short fixed instructions only (no brief / CV, decision 15).
- [ ] `batchMessage(jobs)`: ≤ 5 jobs, each `===== JOB id=<id> =====` / title / company / location / JD / `===== END JOB id=<id> =====`.
- [ ] `SCREEN_SCHEMA` (JSON schema from the draft).
- [ ] Test: 5 jobs → 5 start + 5 end lines with the right ids; JD containing `=====` does not break the format; system prompt stable byte-for-byte across calls.

### 4.2 Result checks (`lib/screen-check.mjs`, pure)
- [ ] `checkBatch(sent, result)`: ids returned = ids sent, each once.
- [ ] "JD has no German mention" = no match for `\bdeutsch|\bgerman\b` (so "Germany" does not count). Both flags false but a mention found → the job is still accepted, with a `german-unchecked` flag so the shortlist shows it (a missed German requirement is the costly error).
- [ ] `evidenceFound(quote, jd)`: whitespace / quote-mark normalised substring; `""` allowed only when the matching flag is false and the JD has no German mention.
- [ ] Not both German flags; a true German flag needs a non-empty `german_evidence` (decision 17).
- [ ] `screenScore(fields, cvSkills)`: the code score (open question 16), never from the model. JD text capped at 12,000 chars with `[cut]` (open question 13).
- [ ] Test fixtures: valid batch; missing id; extra id; repeated id; quote from the neighbouring job (must fail); invented quote; both German flags true.

### 4.3 CLI call (`callHaiku(system, message)`)
- [ ] `execFileSync('claude', ['-p', message, '--model', 'haiku', '--effort', 'low', '--system-prompt', system, '--json-schema', schema, '--tools', '', '--disallowedTools', '*', '--safe-mode', '--output-format', 'json'], { cwd: mkdtempSync(...) })`, timeout 120 s, temp dir removed in `finally`.
- [ ] Unknown-flag error on `--safe-mode` → same call once without it.
- [ ] Answer read from the result's `structured_output` field (confirm the field name on the first real call); usage tokens stored per call.
- [ ] Test (stubbed spawn): `cwd` outside the repo; tools off; safe-mode fallback; timeout → jobs stay `new`.

### 4.4 Script `jobs-screen.mjs`
- [ ] Reads `stage = new`, batches of 5, `--limit N` (default 100), `--source`, `--dry-run` (prints system prompt + one batch message, no call), `--json`.
- [ ] Per job: `screens` row (`level = haiku`, model, the 9 fields in `details`, flags `jd-german` / `german-required` / `german-nice` / `agency` / `german-unchecked`, code score in `score`, one-line `reason`, tokens), `stage = screened`, one transaction per batch.
- [ ] Rewrites `data/jobs/shortlist.md` (already sorts by `score`); `keywords stats` gains the average score.
- [ ] Failed checks → that job retried alone once → else `screen_failed`, listed in the summary. Never dropped.
- [ ] Test: second run screens 0 jobs; a failed job stays retryable.

### 4.5 Eval on real jobs
- [ ] Labelled set `data/jobs/screen-eval.jsonl` (user data, gitignored, because it holds full JDs; never under `tests/`): ~30 jobs from `jobs.db`, hand labels for `german_required`, `german_nice`, `agency`. Must include the known traps: "Sehr gute Deutschkenntnisse, gute Englischkenntnisse von Vorteil", a consultancy "für unsere Kunden", "Germany" in the location, an English JD with "fließend Deutsch", "German is a plus", a German-written JD with no stated German level (expected: not required, `jd_language = de`).
- [ ] `node jobs-screen.mjs --eval <file>`: runs the batches, prints accuracy per field, every disagreement with its quote, tokens per job. Writes nothing to the DB.
- [ ] Target: 0 errors on `german_required` (the costly mistake), ≤ 1 on `german_nice` / `agency`.
- [ ] Stability: run twice, and once with the batch order shuffled → same labels.
- [ ] Compare with the stored L1 results (`screens.level = prescore`) on all 135 jobs: list jobs where Haiku and L1 disagree on German / agency; check each by hand.

### 4.6 Remove L1 — done 2026-11-19 (early: 4.5 compares against stored rows, not the code)
- [x] Deleted `jobs-prescore.mjs`, `lib/prescore.mjs`, `templates/prescore.example.yml`, `tests/jobs-prescore.test.mjs`.
- [x] Schema v2: `prescored` stage removed; the migration moved the 135 real jobs back to `new`; their `prescore` screens rows kept.
- [x] Shortlist and `keywords stats` read only Haiku screens (score / flags / reason columns; screened, DE-req, agency counts). Tests moved to `tests/jobs-db.test.mjs` / `tests/jobs-db-cli.test.mjs`.
- [x] `config/local-paths.txt`, `AGENTS.md`, `DATA_CONTRACT.md`, `modes/linkedin-scan.md` (step 4 = shortlist, no flags until phase 4), scan closing hint.
- [x] `node test-all.mjs`: only the pre-existing `audit-portals-exit` failure.

---

## Phase 5 — Orchestrator, commands, concise evaluation

### 5.1 `jobs-funnel.mjs`
- [ ] `--source linkedin` (default all enabled sources): scan → screen → shortlist.
- [ ] Prints a 10–20 line summary: new / duplicates / pages opened / Haiku calls / failures,
  then the new rows best score first (numbered, with job ids and flags).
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
- [ ] Add to `modes/_custom.md` (user layer): for jobs from `linkedin-eval`, read the Haiku facts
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
