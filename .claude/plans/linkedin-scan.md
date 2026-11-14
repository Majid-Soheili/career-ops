# Plan: `/career-ops linkedin-scan` — LinkedIn search built into career-ops

## Context
career-ops scans ATS boards (Greenhouse, Lever, Ashby…) but never LinkedIn. The user's separate
Python project `~/Research/msLinked` already searches LinkedIn with their logged-in account
(keywords × locations, date window, full JD per job). Decisions made with the user:
- Work happens on a new branch **`feature/linkedin-scan`** (created first, from current HEAD 9170fed).
- **Port** the LinkedIn search into career-ops (Node + Playwright). career-ops does *not* read
  msLinked's DB; msLinked stays untouched.
- **No employer-site confirmation** for these jobs. Instead, a **live check on LinkedIn itself**
  (posting still open, not "No longer accepting applications").
- It is a real mode/option: `/career-ops linkedin-scan`.

Accepted trade-offs: automated logged-in use breaks LinkedIn's ToS (account-restriction risk, same
as msLinked today), and this can never go upstream (CONTRIBUTING.md forbids login-based sources).
Because system files are edited, future `update-system.mjs apply` runs will need a merge on this branch.

## Step 0 — branch
`git switch -c feature/linkedin-scan` (repo is on detached HEAD at 9170fed, tree clean).

## Step 1 — `scan-linkedin.mjs` (new, repo root; port of msLinked `auth.py` + `jobs.py` + `details.py`)
Follow the standalone-scanner pattern of `scan-interamt.mjs` / `scan-dayforce.mjs`:
- **Session/auth** (port of `msLinked/mslinked/auth.py`): Playwright Chromium, headed by default,
  `storageState` saved to `{DATA_ROOT}/data/.linkedin/state.json` (`data/*` is gitignored).
  Logged-in check = `li_at` cookie. If expired: log in with `LINKEDIN_USERNAME` / `LINKEDIN_PASSWORD`
  from `.env`; on `/checkpoint` or `/challenge` wait up to 180 s for the user to solve it by hand.
  A separate `--login` flag does only this step. No stealth plugins, no CAPTCHA solving.
- **Search** (port of `jobs.py` `search()`): `linkedin.com/jobs/search/?keywords&location&distance&f_TPR=r<sec>&sortBy=DD&f_JT&start`,
  card selector `li[data-occludable-job-id]`, same extraction JS, 25/page, `max_pages`, random 3–6 s pauses.
  Date window: first run `days` from config, afterwards "since last successful run + 1 h"
  (last run time kept in `data/.linkedin/last-run.json`).
- **Details** (port of `details.py` `fetch_job_details()`): open `/jobs/view/<id>/`, read
  `[componentkey^="JobDetails_AboutTheJob_"]` for the JD, header for workplace type / posted-ago /
  applicants. Skip jobs already seen (see Step 2) **before** opening them, to keep page loads low.
- **Admission + writes** — reuse, don't rewrite:
  - `createAdmissionGate({ config })` from `lib/admission-gate.mjs` (seen / blacklist / title / location).
  - `buildPostingAgeFilter` from `scan.mjs` (the gate does not apply `max_posting_age_days`).
  - `appendToPipeline`, `appendToScanHistory`, `appendUnrecordedToScanHistory` from `scan.mjs`
    with `source: "linkedin"`; LinkedIn job-id dedup already handled by `url-key.mjs`.
  - Paths via `getCareerOpsRoot()` (`path-resolver.mjs`); launch options via `lib/browser-launch.mjs`.
- **JD archive**: write each admitted JD to `jds/linkedin-{jobId}.md` and reference it as
  `local:jds/linkedin-{jobId}.md` in the pipeline line, so evaluation reuses the text and never
  re-opens LinkedIn just to read the JD (complies with the LinkedIn JD loading guard).
- **`--check <url>`**: live check using the logged-in session — open the job page, classify with the
  existing `classifyLiveness()` in `liveness-core.mjs` (its expired patterns already include `/no longer accepting applications/i`),
  print `active | expired | uncertain` JSON. `expired` is recorded like `check-liveness.mjs` does
  (`skipped_expired` in scan-history).
- Flags: `--dry-run`, `--login`, `--check <url>`, `--days N`, `--max-pages N`, `--max-details N`, `--headless`.
- `package.json`: add `"scan:linkedin": "node scan-linkedin.mjs"`.

## Step 2 — keywords from the profile, settings in `portals.yml` (user files)

**Keywords are derived from `config/profile.yml` → `target_roles.archetypes`** (primary first, then
secondary, then adjacent), so targeting lives in one place:
- Split on `/`, drop parentheticals like `(Big Data)`, give a bare part the role noun of its sibling
  (`AI / LLM Engineer` → `AI Engineer`, `LLM Engineer`; `AI Platform / LLMOps` → `AI Platform Engineer`, `LLMOps`).
- No "Senior" prefix (it would hide Lead / Staff / Principal titles; seniority is judged at evaluation).
- Case-insensitive dedupe, minus `exclude_keywords`, then capped at `max_keywords` to limit page loads.
- Current profile, after `exclude_keywords` and the cap of 8, searches: AI Engineer, LLM Engineer,
  Data Scientist, ML Engineer, ML Research Scientist, AI Platform Engineer, LLMOps, Machine Learning Engineer.
  Dropped by the cap: Full-stack AI Engineer, AI Automation Engineer.
  Excluded: `Data Engineer` (too broad, mostly ETL) and `Applied ML Engineer` (LinkedIn matches words,
  so `ML Engineer` already returns those jobs).

**Default locations** come from `config/profile.yml` → `location` (country / city).

**`portals.yml` holds only the scan settings and optional overrides**, read only by `scan-linkedin.mjs`:
```yaml
linkedin_search:
  enabled: true
  # keywords: [...]                 # optional: replaces the profile-derived list entirely
  exclude_keywords: ["Data Engineer", "Applied ML Engineer"] # too broad / covered by "ML Engineer"
  max_keywords: 8                   # cap, in archetype order
  # locations: [{ name: "Germany" }, { name: "Frankfurt am Main", distance_km: 50 }]  # optional override
  first_run_days: 7
  max_pages: 5
  max_details: 100
  job_types: "F"          # full-time
```
`--dry-run` prints the final keyword × location list before any LinkedIn request.
Existing `title_filter`, `location_filter`, `max_posting_age_days` and blacklist still apply on top.

## Step 3 — mode + router
- `modes/linkedin-scan.md` (new): run `node scan-linkedin.mjs`, report counts (found / admitted / skipped
  by reason), then offer `/career-ops pipeline` on the new entries. States the confirmation rule below.
- `.claude/skills/career-ops/SKILL.md`: add `linkedin-scan` to `argument-hint`, the mode table, the
  discovery menu, and the "requires `_shared.md`" loading list (same as `scan`).
- Optional: `modes/scan.md` Level-0 note "if `linkedin_search.enabled`, also run `node scan-linkedin.mjs`".

## Step 4 — confirmation rule change
- `AGENTS.md` → "Aggregator Listings — Confirm at the Employer": add an exception — a LinkedIn posting
  that came from `scan-linkedin.mjs` is confirmed by `node scan-linkedin.mjs --check <url>` instead of
  the employer lookup. `active` → evaluate with the LinkedIn URL as canonical; `expired` → Discarded /
  skipped_expired; `uncertain` → stays unconfirmed (header `**Verification:** unconfirmed`), never "closed".
- Mirror the same sentence in `modes/pipeline.md` / `modes/oferta.md` where the aggregator check is applied.

## Step 5 — docs & tests
- `AGENTS.md` script table row for `scan-linkedin.mjs`; `.env.example` gets the two LinkedIn variables (empty).
- `tests/scan-linkedin.test.mjs`: unit-test the pure parts with fixture HTML/JSON — card extraction
  mapping, date-window math, distance km→mi, config parsing, keyword derivation from archetypes
  (split / exclude / dedupe / cap), admission (title/location/age/dedup),
  pipeline line + JD file naming, `--check` classification. No live LinkedIn calls in tests.

## Verification
1. `node test-all.mjs` (full suite, incl. `check-jd-archive`, headless-permission test) passes.
2. `node scan-linkedin.mjs --login` → session file created after manual checkpoint if any.
3. `node scan-linkedin.mjs --dry-run --max-pages 1 --max-details 5` → counts printed, nothing written.
4. Real run → new `- [ ]` lines in `data/pipeline.md` with `local:jds/linkedin-*.md`, rows in
   `data/scan-history.tsv` with portal `linkedin`; second run adds 0 duplicates.
5. `node scan-linkedin.mjs --check <live url>` → `active`; on a closed job → `expired`.
6. `/career-ops linkedin-scan` end to end, then `/career-ops pipeline` evaluates one job without
   any employer-site lookup; `node verify-pipeline.mjs` clean.

## Out of scope
StepStone (separate decision later), Gmail/applications features of msLinked, LLM tailoring.
