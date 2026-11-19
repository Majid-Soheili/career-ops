# Plan: low-token job funnel (static → light LLM → concise eval), LinkedIn first

Status: **steps 1–4 implemented 2026-11-19** (see the task list); L1 code removed the same day; steps 5, 6 not started. Branch: `feature/linkedin-scan`. Written 2026-11-18; storage switched to SQLite the same day.
**2026-11-19: L1 static prescore dropped and its code removed** — Haiku (L2) reads every content fact from the posting; ranking is computed in code from those facts (decisions 7, 15; open question 16).
Step-by-step build list: `.claude/plans/linkedin-static-funnel-tasks.md`. Haiku prompt draft: `.claude/plans/linkedin-haiku-screen-prompt.md`.

## Problem

`scan-linkedin.mjs` (search, collect, archive JD) is already static and costs ~0 tokens.
The token burn is downstream:

1. Every scanned job gets a **full A–G evaluation** (`cv.md` + `_shared.md` + `_profile.md`
   + 604-line `oferta.md` + report writing) — tens of thousands of tokens each.
2. Many of those end as "fluent German required", "agency, employer not named",
   "German-only posting" (see `data/evaluation-checklist.md`) — decidable without a big model.
3. Each job is opened on LinkedIn **twice**: once in the scan (`readJobPage()` already
   archives the JD and runs `classifyLiveness()`, but the verdict is not stored), then again
   via `scan-linkedin.mjs --check` at evaluation time (`modes/linkedin-scan.md` step 2: new
   browser, feed load for the login check, same job page). This costs few tokens; the real
   cost is **extra LinkedIn page loads on the user's account** (restriction risk) and
   ~10–20 s per job.
4. Past runs had the agent drive the browser itself and fan out parallel evaluators
   (memory: 2026-11-15, 93 URLs re-opened).

## Target design: a 4-level funnel

```
 L0  scan-linkedin.mjs        static Playwright     0 tokens      → data/jobs/jobs.db (entry DB + dedup)
 L1  (removed 2026-11-19; was static rules — see L1 section)
 L2  jobs-screen.mjs          Haiku via `claude -p` small         → facts: language, German, agency, seniority, must-have skills
                                                                  (score computed in code from these facts)
 L3  oferta (concise)         main agent            only on request → report + tracker
     ↑ only jobs promoted here are written to data/pipeline.md
```

Each level only reads jobs (from `jobs.db`) the previous level passed **and that are not already done**
(see "No repeated work" below). Nothing is deleted; every row keeps its flags so the user
can disagree and promote a row by hand.

---

## L0 — Search keywords + static scan + job index

### Search keywords and locations live in the DB
Keywords and locations are rows in `jobs.db` (tables `keywords`, `locations`, `keyword_runs`,
`job_keywords`, see the schema below), not a text file. Reasons:
- **One place** for everything the funnel uses; no file + DB to keep in sync.
- **Per platform**: a keyword can apply to all sources (`source = NULL`) or to one.
- **Keyword performance is measurable**: every search records cards, new jobs and duplicates
  per keyword, and `job_keywords` links each job to the keyword(s) that found it. So
  `jobs-db.mjs keywords stats` shows, per keyword, how many of its jobs were screened,
  their average score, and how many were German-required or agency. Keywords that
  only bring noise can be disabled with evidence, and each one disabled saves LinkedIn
  page loads on every future run.
- **Enable/disable without deleting**: history and stats stay.

Editing (static CLI, no editor needed):
```
node jobs-db.mjs keywords list [--source linkedin]
node jobs-db.mjs keywords add "AI Engineer" [--source linkedin] [--note "…"]
node jobs-db.mjs keywords disable <id|text>   /  enable <id|text>  /  remove <id|text>
node jobs-db.mjs keywords stats [--since 30d]
node jobs-db.mjs keywords seed                 # one-time, see below
node jobs-db.mjs keywords export > keywords.txt   /  import keywords.txt
node jobs-db.mjs locations list | add "Frankfurt am Main" --geo-id … --distance-km 50 | disable …
```

**Seeding (first run only):** `keywords seed` copies today's list into the DB:
`portals.yml linkedin_search.keywords` if set, else the profile-derived archetype keywords
from `resolveLinkedinConfig()` (with `exclude_keywords` already applied); locations from
`linkedin_search.locations` or `config/profile.yml → location` (with the geoId lookup that
exists today). After that **the DB is authoritative**; `portals.yml` keeps only run limits
(`max_pages`, `max_details`, `max_keywords` as a per-run safety cap on page loads,
`first_run_days`, `job_types`). If the DB has no enabled keyword for a source, the scan stops
with a message telling the user to run `keywords seed` or `keywords add`.

- `--plan` prints the enabled keywords × locations from the DB and the number of searches.
- `jobs.db` is under `data/`, already user layer in `DATA_CONTRACT.md`; add a one-line
  fork-only note there that it also holds search keywords.

### JD database = the entry point (static code, 0 tokens)

Every fetched JD lives in **one SQLite database**, `data/jobs/jobs.db`. It is the only
entrance to the funnel: nothing reaches the Haiku screen or evaluation unless it has
a row here, and every level reads from and writes back to it. All of it is plain Node code.

**Multi-platform from day 1.** LinkedIn is the first source, but every job carries a `source`
(`linkedin`, later `stepstone`, `indeed`, `xing`, `greenhouse`/`lever`/`ashby` from `scan.mjs`,
`manual`, …). So the DB, the dedup, the Haiku screen and the shortlist are all
platform-neutral; a new platform only needs a scanner adapter (see "Source adapters").

#### Why SQLite
- **No new dependency**: built-in `node:sqlite` (Node ≥ 22.13, already the repo's engine floor
  in `package.json`). `tracker.mjs` already uses it; reuse its loader, which silences the
  "experimental" warning, plus `PRAGMA busy_timeout` and `PRAGMA foreign_keys = ON`.
- **Safe partial updates**: each level updates single rows in a transaction. No full-file
  rewrite, no lock file, and an interrupted run leaves a consistent DB to resume from.
- **Fast dedup**: indexes on job id and on (normalized company, normalized title), so each
  card is checked with one indexed lookup.
- **Queryable**: the shortlist and the daily report are SQL queries.
- **Readable views are generated**: `data/jobs/shortlist.md` after every run, plus
  `node jobs-db.mjs export --tsv` for a full dump. `sqlite3 data/jobs/jobs.db`
  or DB Browser for SQLite also works directly.
- `data/` is gitignored user data; back up = copy one file.

#### Schema (`lib/jobs-db.mjs`, `PRAGMA user_version` for migrations)
```sql
CREATE TABLE sources (                   -- one row per platform
  name        TEXT PRIMARY KEY,          -- linkedin | stepstone | indeed | xing | greenhouse | manual …
  kind        TEXT NOT NULL,             -- aggregator | ats | employer | manual
  needs_login INTEGER NOT NULL DEFAULT 0,
  enabled     INTEGER NOT NULL DEFAULT 1,
  last_run_at TEXT                       -- replaces data/.linkedin/last-run.json per source
);

CREATE TABLE jobs (
  id            INTEGER PRIMARY KEY,       -- internal id, used by every other table
  source        TEXT NOT NULL REFERENCES sources(name),
  source_job_id TEXT NOT NULL,             -- the platform's own id (LinkedIn job id, StepStone id…)
  url           TEXT NOT NULL,
  url_key       TEXT NOT NULL,             -- normalized URL (url-key.mjs), extra exact-match guard
  employer_url  TEXT,                      -- employer/ATS URL if found; canonical when present
  company       TEXT, title TEXT, location TEXT, workplace TEXT,
  company_norm  TEXT NOT NULL,             -- dedup keys (see below)
  title_norm    TEXT NOT NULL,
  location_norm TEXT,
  posted_at     TEXT,                      -- publish date (YYYY-MM-DD), estimated from "3 days ago" on LinkedIn
  applicants    TEXT,
  first_seen    TEXT NOT NULL, last_seen TEXT NOT NULL,
  live          TEXT,                      -- active | expired | uncertain
  live_checked_at TEXT,
  stage         TEXT NOT NULL,             -- new | duplicate | screened | evaluated | skipped  (prescored removed, schema v2)
  dup_of        INTEGER REFERENCES jobs(id),
  dup_reason    TEXT,                      -- id | company+title+date
  skip_reason   TEXT,                      -- expired | the user's reason (stage = skipped)
  promoted_at   TEXT,                      -- set by `promote`; makes it idempotent
  report        TEXT, eval_score REAL, eval_at TEXT,
  UNIQUE (source, source_job_id)
);
CREATE UNIQUE INDEX jobs_url_key ON jobs(url_key);
CREATE INDEX jobs_company_title ON jobs(company_norm, title_norm, posted_at);
CREATE INDEX jobs_stage ON jobs(stage);
CREATE INDEX jobs_source ON jobs(source);

CREATE TABLE jd (
  job_id     INTEGER PRIMARY KEY REFERENCES jobs(id),
  text       TEXT NOT NULL,              -- cleaned JD as read in the scan
  fetched_at TEXT NOT NULL
);

CREATE TABLE screens (                   -- every screen result, history kept
  id INTEGER PRIMARY KEY, job_id INTEGER NOT NULL REFERENCES jobs(id),
  level TEXT NOT NULL,                   -- haiku  (old prescore rows kept as the eval baseline)
  model TEXT, score REAL, verdict TEXT, reason TEXT,
  flags TEXT,                            -- JSON array
  details TEXT,                          -- JSON: the 9 Haiku fields + score inputs (matched / total skills)
  input_tokens INTEGER, output_tokens INTEGER, cost_usd REAL,
  created_at TEXT NOT NULL
);

CREATE TABLE runs (                      -- one row per scan / funnel run
  id INTEGER PRIMARY KEY, source TEXT REFERENCES sources(name), -- NULL for a funnel-wide run
  kind TEXT, started_at TEXT, finished_at TEXT,
  window_hours REAL, cards INTEGER, new_jobs INTEGER, duplicates INTEGER,
  pages_opened INTEGER, llm_calls INTEGER, cost_usd REAL, errors TEXT
);

CREATE TABLE keywords (                  -- search terms; replaces a keywords text file
  id       INTEGER PRIMARY KEY,
  keyword  TEXT NOT NULL,
  source   TEXT REFERENCES sources(name), -- NULL = every platform
  enabled  INTEGER NOT NULL DEFAULT 1,
  priority INTEGER NOT NULL DEFAULT 100, -- order of searches; max_keywords cap keeps the first N
  origin   TEXT,                          -- seed:profile | seed:portals | user
  note     TEXT,
  added_at TEXT NOT NULL
);
-- NULL-safe uniqueness (plain UNIQUE treats NULL sources as distinct; tested with node:sqlite)
CREATE UNIQUE INDEX keywords_unique ON keywords(keyword COLLATE NOCASE, IFNULL(source, '*'));

CREATE TABLE locations (
  id          INTEGER PRIMARY KEY,
  name        TEXT NOT NULL,              -- "Germany", "Frankfurt am Main"
  source      TEXT REFERENCES sources(name), -- NULL = every platform
  geo_id      TEXT,                       -- LinkedIn geoId (other platforms ignore it)
  distance_km INTEGER,
  enabled     INTEGER NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX locations_unique ON locations(name COLLATE NOCASE, IFNULL(source, '*'));

CREATE TABLE keyword_runs (              -- one row per keyword × location search in a run
  run_id INTEGER NOT NULL REFERENCES runs(id),
  keyword_id INTEGER NOT NULL REFERENCES keywords(id),
  location_id INTEGER NOT NULL REFERENCES locations(id),
  pages INTEGER, cards INTEGER, new_jobs INTEGER, duplicates INTEGER,
  filtered INTEGER, error TEXT,
  PRIMARY KEY (run_id, keyword_id, location_id)
);

CREATE TABLE job_keywords (              -- which search found which job (many-to-many)
  job_id INTEGER NOT NULL REFERENCES jobs(id),
  keyword_id INTEGER NOT NULL REFERENCES keywords(id),
  first_found TEXT NOT NULL,
  PRIMARY KEY (job_id, keyword_id)
);
```
`keywords stats` joins `keyword_runs`, `job_keywords` and `latest_screen` to show per keyword:
searches, cards, new jobs, duplicates, jobs screened, German-required, agency (average score once phase 4 adds it).
The latest Haiku result per job is a view (`latest_screen`) over `screens`.

#### Duplicate check (simple, static)
Run on each search-result card **before the job page is opened** (the card already has
title, company and posting date), so a duplicate costs no page load.

**Rule: same company + same title, already in the DB from the past month = duplicate;
otherwise it is a new position.** The platform is ignored, so the same job on LinkedIn and
StepStone is caught.

- company and title are compared after a light cleanup: lowercase, legal suffixes
  (GmbH, AG, SE, Inc…) and gender tags (`(m/w/d)`, `(all genders)`…) removed, extra spaces
  collapsed (`normalizeCompany()` from `tracker-utils.mjs` for the company).
- **Past month**: the existing job's posting date (or, if it has none, the date it was first
  seen) is within 30 days of the new card's posting date (or today, if the card has none).
  One query:
  `WHERE company_norm = ? AND title_norm = ? AND COALESCE(posted_at, first_seen) >= date(?, '-30 days')`.
- Same company + title older than a month = a new position (the company is hiring again).
- The 30 days is one setting, `job_db.dedup_days` in `portals.yml`.
- A job already in the DB under the same platform ID is simply "already known"
  (`last_seen` updated); that is the same check, only by ID.

A duplicate is stored with `stage = duplicate` and `dup_of = <original id>`, and is never
screened or evaluated. It stays visible; `node jobs-db.mjs promote <id>` turns it back into a
new position if the rule was wrong. The row seen first stays the original.

#### Source adapters (how a new platform plugs in)
Each platform is one static scanner module that returns plain objects; it never touches
the DB directly. Shared code does dedup, insert and recording.
```
search(keyword, location, config) → cards: { source, source_job_id, url, company, title, location, posted_at }
readJob(card)   → detail: { jd_text, workplace, applicants, live, employer_url? }
```
Flow for every source: shared code reads the enabled `keywords` × `locations` for that
source (`source = <name>` or `NULL`) from the DB → `search` per pair → dedup each card in the
DB (no page opened for a duplicate) → `readJob` only for new cards → insert job + JD +
`job_keywords` link → record `keyword_runs` and the run under its `source`.
- `linkedin`: `scan-linkedin.mjs`, refactored into this shape (first adapter).
- `stepstone`, `indeed`, `xing`…: later, one file each under `sources/` plus a config block
  in `portals.yml` for run limits; keywords and locations come from the DB (shared rows with
  `source = NULL`, or rows added for that platform only).
- `scan.mjs` ATS results can be mirrored into the DB later (`source = greenhouse` etc.), so the
  same company + title found on an ATS and on LinkedIn is caught as one job.
- Each source keeps its own date window in `sources.last_run_at`.
- Prescore, the Haiku screen and the shortlist never look at `source` except to display it.

#### Start empty (decided: no import)
The DB starts with **no jobs**. The 93 positions fetched last week (2026-11-14 scan) stay
where they are (`jds/`, `pipeline.md`, reports, tracker, checklist) and are finished with the
current workflow; they are not copied into the DB.

They still cannot come back as "new", because two existing guards run before a card reaches
the DB:
- the **date window**: the first DB scan starts from the last LinkedIn run. On first open,
  `sources.last_run_at` for `linkedin` is set from `data/.linkedin/last-run.json`
  (currently 2026-11-14), so LinkedIn only returns jobs posted after that, not a fresh
  7-day window;
- the **admission gate's seen check** (`scan-history.tsv`, `pipeline.md`, tracker URLs),
  which `scan-linkedin.mjs` already applies to every card. It stays, so a job from last week
  that still shows up in results is skipped before its page is opened.

#### Source of truth and what the rest of career-ops still sees
- **`jobs.db` is authoritative** for stage and dedup of every job it holds. The admission
  gate's seen check (above) stays as a cheap pre-filter, and `scan-history.tsv` is still
  appended so `scan.mjs`, `stats.mjs` and the gate keep working.
- **`data/pipeline.md` is written only at promotion to L3** (`node jobs-db.mjs promote <id>`,
  for jobs the user picks), never at scan time. Otherwise a later
  `/career-ops pipeline` run would fully evaluate every scanned job and bring the token burn
  back. The promoted line keeps the existing `jd local:jds/linkedin-{id}.md` note.
- `jds/linkedin-{id}.md` is written from the `jd` table at the same moment (promotion),
  because `oferta` and the report's JD archive read files.

#### CLI (`jobs-db.mjs`, all static)
`stats [--source S]` · `shortlist [--min-score N] [--new] [--source S]` · `show <id>` · `promote <id>` ·
`skip <id> --reason …` · `export --tsv [--source S]` · `mark-evaluated <id> --report N --score X`.

---

## No repeated work across daily runs (core requirement)

Layered guards, each one cheap:

| Layer                    | Guard                                                                                                                                                                                                                                                                                                 | Already exists?                                  |
|--------------------------|-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|--------------------------------------------------|
| Search                   | Date window `f_TPR` = since last successful run (today `data/.linkedin/last-run.json`, moving to `sources.last_run_at`) → LinkedIn mostly returns only new postings                                                                                                                                   | ✅ yes                                           |
| Entry DB (authoritative) | `data/jobs/jobs.db` indexed lookup on each card **before the page is opened**: same company + title already in the DB from the past month (any platform) = duplicate, otherwise a new position. A match is stored as `stage = duplicate`, `dup_of`, and never screened or evaluated again (see L0) | ❌ new                                           |
| Pre-filter               | The admission gate's seen check (`scan-history.tsv`, `pipeline.md`, tracker) still skips already-known URLs before a page is opened; covers last week's jobs, which are not in the DB                                                                                                                                                                               | ✅ kept                                          |
| Pipeline                 | `data/pipeline.md` only receives jobs promoted to L3, so `/career-ops pipeline` never mass-evaluates scanned jobs                                                                                                                                                                                     | ❌ new                                           |
| Funnel                   | Each script processes only rows whose `stage` is below its level; updates `stage` in a transaction after each job (resumable if interrupted)                                                                                                                                                          | ❌ new                                           |
| Eval                     | Before L3: skip if `jobs.report` is set, or a tracker row / report already exists for the URL (`precheck-duplicate.mjs`, `merge-tracker` URL key)                                                                                                                                                     | partly                                           |
| Liveness (evaluation)    | Reuse the scan's own `jobs.live` if `live_checked_at` < 48 h; only older rows run `--check`. Saves LinkedIn page loads and time, not tokens                                                                                                                                                           | ✅ done 2026-11-19, in `jobs-db.mjs promote` (not the agent) |
| Liveness (apply)         | `apply` always runs a fresh `--check` (applying can be days later); no reuse                                                                                                                                                                                                                          | ❌ new (rule in `modes/linkedin-scan.md`)        |
| Scan command             | `/career-ops linkedin-scan` runs `node jobs-funnel.mjs` (L0→L2), which prints only the **new** shortlist rows since the last run; the agent reads that summary, not files                                                                                                                                              | ❌ new                                           |

Idempotency test: run the funnel twice in a row → second run makes 0 job-page loads,
0 LLM calls, 0 new pipeline rows.

---

## L1 — Static prescore — REMOVED 2026-11-19

Built in phase 2, then dropped (decision 7): the regex rules misread German ("von Vorteil"
scope, "Germany", a consultancy's "für unsere Kunden"), and every fix was another special case.
Haiku reads the sentence instead.
- Kept static (not judgments): duplicate check, admission gate (seen / title / location),
  both before a page is opened.
- Removed: `jobs-prescore.mjs`, `lib/prescore.mjs`, `templates/prescore.example.yml`, their
  tests, the `prescored` stage (schema v2 moves those jobs back to `new`).
- Kept as data: the 135 `screens` rows with `level = prescore` stay in `jobs.db`; task 4.5
  compares Haiku against them. The code is in git history (commit `8a60d3d`) if ever needed.

---

## L2 — Light LLM screen with Claude Haiku 5.5 (`jobs-screen.mjs`)

### Why Haiku 5.5
`claude-haiku-5-5`: **$0.10 / 1M input, $0.50 / 1M output** (prompts ≤100K tokens). Cheapest
current Claude model; fully adequate for language detection and requirement extraction.

### Measured fixed cost per `claude -p` call (2026-11-19, Haiku, temp dir outside repo, tools off)
| Flags | Fixed tokens / call |
|---|---|
| temp dir only | 6,441 |
| + `--safe-mode` (drops user plugins / skills / MCP) | 3,447 |
| + `--safe-mode` + `--system-prompt` (replaces Claude Code's own prompt) | 1,005 |

With all three, fixed cost is small; the JD text itself dominates. 100 jobs in 20 calls of 5 ≈ 200–230K tokens.
Measured on the real run (2026-11-19): 135 jobs, 27 calls, ~2,600 tokens per job (in + out), 0 failed checks.
`--bare` not usable: needs an API key.

### Call design (decided: Claude Code CLI on the user's subscription, no API key, no new dependency)
Full prompt, schema and checks: `linkedin-haiku-screen-prompt.md`.
- **5 jobs per call.** Each job wrapped in `===== JOB id=<jobs.id> =====` … `===== END JOB id=<jobs.id> =====`.
- Flags: `--model haiku --effort low --system-prompt <short instructions> --json-schema <schema> --tools "" --safe-mode --output-format json`; temp-dir `cwd`. **Not `--disallowedTools "*"`** (found when building, 2026-11-19): `--json-schema` answers through a built-in `StructuredOutput` tool, which the blanket deny also blocks; `--tools ""` removes every real tool and keeps it. The answer is the result's `structured_output`.
- `--safe-mode` rejected → retry once without it.
- **No brief / CV sent** (decision 15): Haiku only extracts facts from the posting.
- Per job out (9 fields): `id`, `jd_language`, `german_required` (bool), `german_nice` (bool), `german_evidence` (verbatim quote), `agency`, `agency_evidence`, `seniority`, `must_have_skills`.
- No fit / verdict / matched / missing from the model. The score is computed in code from these fields (open question 16).
- Code checks (model never trusted): ids sent = ids returned; each evidence quote found in **that job's** JD (catches invented quotes and quotes from the neighbouring job); not both German flags; a true German flag has a quote. A failing job is retried alone, then `screen_failed` (stays at `new`, listed in the summary, never dropped).
- Reads `stage = new`; writes one `screens` row per job (`level = haiku`, the 9 fields in `details`, flags `jd-german` / `german-required` / `german-nice` / `agency`, the code score, tokens), stage → `screened`.
- **`cwd` = a fresh temp dir** (`mkdtempSync`), never the repo: inside the repo `claude -p` loads `CLAUDE.md` → `AGENTS.md` (≈ 25K tokens) on every call. A test asserts the spawn `cwd` is outside the repo.
- Tools off, so the model can only answer. JD text is untrusted: passed as data between the separator lines, the system prompt says to ignore instructions inside it, and the output is schema-checked JSON, so injected text cannot trigger actions.
- Not used (decided against): Anthropic API key, `@anthropic-ai/sdk`, Batch API.



---

## L3 — Concise full evaluation (main agent, only on the user's request)

**Never automatic** (decided). A full evaluation runs only when the user asks, either by
answering yes after a scan or by running the evaluation command (see "Commands" below).

- Input: jobs the user picked, promoted with `node jobs-db.mjs promote <id>`. Promotion writes the `data/pipeline.md` line and the
  `jds/linkedin-{id}.md` file; nothing else reaches `pipeline.md`.
- **Eligibility gate (decision 21, in code):** only jobs whose latest Haiku screen has
  `german_required = false` **and** `agency = false` can be evaluated. `promote` refuses the
  rest (prints the flag and its quote) unless `--force`; `shortlist --eligible` lists only
  eligible ones, and `linkedin-eval` offers only those. Unscreened / `screen_failed` jobs are
  not eligible until screened.
- **JD from the DB, 0 tokens to fetch:** `promote` writes `jd.text` from SQLite to
  `jds/linkedin-{id}.md`; the evaluation reads that file — no LinkedIn page, no WebFetch.
  (The agent still reads the JD itself to evaluate it; that part cannot be zero.)
- **Concise variant**: pass the L2 facts (language, German, agency, must-have skills) into the
  evaluation so the agent does not recompute them. Report keeps the required parts
  (header with URL + Legitimacy + Verification, archived JD, Machine Summary) but blocks
  A–F are shortened (bullet form, cap per block). Implemented as a house rule in
  `modes/_custom.md` (user layer), not by editing `oferta.md`.
- One job at a time, headless, `data/evaluation-checklist.md` updated after each
  (existing user preference).
- Liveness: reuse scan verdict if < 48 h (see guard table). The `apply` step always
  re-checks with `--check`.
- After the report: `node jobs-db.mjs mark-evaluated <id> --report N --score X` sets
  `stage = evaluated`, so the job is never evaluated again.

---

## Shortlist output

`data/jobs/shortlist.md`, generated from a SQL query after each run (non-duplicate, not evaluated/skipped), sorted by the code score (unscreened jobs last):

| # | ID | Company | Role | Location | Score | Flags | Reason | Stage | Link |

Implemented that way 2026-11-19; until phase 4 the Score / Flags columns are empty.

Jobs whose `first_seen` is after the previous run (`runs` table) are marked 🆕, so a daily run shows only what changed.

---

## Commands (decided: two separate commands, evaluation only on request)

### 1. `/career-ops linkedin-scan` — scan and screen, no full evaluation
Mode file `modes/linkedin-scan.md` (rewritten). The agent:
1. runs `node jobs-funnel.mjs --source linkedin` (L0 scan → L2 Haiku screen → shortlist; all
   scripted, the agent reads only its 10–20 line summary);
2. shows the new potential positions as a short table (company | role | location | score |
   flags), e.g. "12 potential positions, 4 of them German-required";
3. **asks**: "We have 12 potential positions. Evaluate them fully now? (all / pick numbers /
   no)". Nothing else happens without an answer.
   - **all** or **numbers** → the agent promotes those jobs and continues exactly as command 2.
   - **no** → stop. The jobs stay in the DB as screened; command 2 picks them up later.

Static equivalent without the agent (0 tokens apart from Haiku): `node jobs-funnel.mjs`.

### 2. `/career-ops linkedin-eval` — full evaluation, only when asked
New mode file `modes/linkedin-eval.md`, plus one routing line in the `career-ops` skill
(`.claude/skills/career-ops/SKILL.md` and `.agents/skills/career-ops/SKILL.md`, next to
`linkedin-scan`). Forms:
- `/career-ops linkedin-eval` → lists screened, not yet evaluated positions from the DB
  (`node jobs-db.mjs shortlist`) and asks which ones (all / numbers / none);
- `/career-ops linkedin-eval 3,5,8` or `… <job id>` → evaluates exactly those.
Then for each chosen job, **one at a time**: promote → write JD file → concise `oferta`
→ report + tracker TSV → `mark-evaluated` → tick `data/evaluation-checklist.md`. After the
batch: `node merge-tracker.mjs`. A job already evaluated is never evaluated again; asking for
it again prints its existing report instead.

### No scheduled evaluation
A schedule (if the user ever sets one) may only run command 1's static part
(`node jobs-funnel.mjs`); it never runs command 2.

---

## Files

| File                         | Change                                                                                                                                                                                                                                                                                                                                      |
|------------------------------|---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `lib/linkedin-search.mjs`    | keywords and locations read from the DB; profile/portals derivation kept only for `keywords seed`                                                                                                                                                                                                                                          |
| `lib/jobs-db.mjs`            | new: open DB via `node:sqlite` (loader shared with `tracker.mjs`), schema + `user_version` migrations, normalizers, `sources` / `keywords` / `locations` / `keyword_runs` / `job_keywords` tables, dedup lookup (company + title within the past month, any source)                                                          |
| `jobs-db.mjs`                | new CLI (`--source` filter on stats/shortlist/export): `stats`, `shortlist`, `show`, `promote`, `skip`, `export --tsv`, `mark-evaluated`, `keywords list/add/enable/disable/remove/stats/seed/import/export`, `locations list/add/disable`                                                                                       |
| `scan-linkedin.mjs`          | refactor into the source-adapter shape (`search` / `readJob`); dedup each card against the DB before opening the page; insert job + JD + live verdict; record the run; **stop writing `pipeline.md` at scan time**                                                                                                                          |
| `jobs-prescore.mjs`, `lib/prescore.mjs`, `templates/prescore.example.yml` | built in phase 2, **removed 2026-11-19** (decision 7) |
| `jobs-screen.mjs`            | new, L2 (Haiku via `claude -p --model haiku`, 5 jobs per call, own system prompt, `--json-schema`, `--safe-mode`, tools off, temp-dir `cwd`, evidence check + retry alone, score computed in code, `--limit`)                                                                                                                                                                                                                           |
| `jobs-funnel.mjs`            | new, L0→L2 orchestrator + shortlist + summary                                                                                                                                                                                                                                                                                               |
| `modes/linkedin-scan.md`     | rewritten: run the funnel, show potential positions, ask before any full evaluation; 48 h liveness reuse; fresh `--check` for apply                                                                                                                                                                                                       |
| `modes/linkedin-eval.md`     | new: full evaluation only for positions the user picks, one at a time, `mark-evaluated`, checklist, `merge-tracker`                                                                                                                                                                                                                        |
| `.claude/skills/career-ops/SKILL.md`, `.agents/skills/career-ops/SKILL.md` | add `linkedin-eval` to the argument hint, routing table and command list                                                                                                                                                                                                                     |
| `modes/_custom.md`           | concise-evaluation house rule (user layer)                                                                                                                                                                                                                                                                                                  |
| `tests/`                     | in-memory DB (`:memory:`) for dedup by company+title within 30 days (inside / outside the month, missing dates, different platforms), empty start (no jobs imported; `last_run_at` seeded from `last-run.json`; last week's URLs skipped by the gate), keyword seed idempotency + case-insensitive uniqueness + disabled keywords not searched + scan refuses with no enabled keyword, stage idempotency, scan writes nothing to `pipeline.md`, the Haiku `claude -p` call spawns outside the repo with tools off, batch id / evidence-quote checks → retry alone → `screen_failed`, `linkedin-scan` never evaluates without a yes; labelled-set eval for German / agency (task 4.5) |

## Implementation order

1. `jobs.db` schema with `source` + `sources` table + simple dedup (company + title within the past month, any platform) + empty start (`last_run_at` seeded from `last-run.json`) + stage tracking + `keywords` / `locations` tables with `keywords seed` and the keyword CLI + scan stops writing `pipeline.md` (promotion only) (gives "no repeated work" immediately).
2. Shortlist + `promote` + `keywords stats` (done). The L1 prescore built here was removed
   the same day (decision 7).
3. Live check in `promote` (48 h reuse, closed → skipped, uncertain → held) + fresh check for apply. Done 2026-11-19.
4. L2 Haiku screen through the `claude` command (5 jobs per call), code score, eval against a labelled set (done: 35/35 on German and agency).
5. `jobs-funnel.mjs` + rewritten `linkedin-scan` mode (scan → screen → ask) + new
   `linkedin-eval` mode + concise L3 house rule.
6. Later: more source adapters (`sources/stepstone.mjs` …), mirror `scan.mjs` ATS results into the DB.

## Decisions

Decided 2026-11-18:
1. Haiku screen runs through the `claude` command (subscription), not an API key.
2. German-required / agency / off-target: flag only, never dropped.
3. Full evaluation is never automatic: only via `/career-ops linkedin-eval` or a "yes" to the
   question asked at the end of `/career-ops linkedin-scan`.
4. Duplicates: same company + title already in the DB from the past month, any platform.
5. The DB starts empty: last week's 93 positions are not imported (the date window and the admission gate keep them out).

Decided 2026-11-19:
7. L1 static prescore dropped and its code removed; Haiku extracts every content fact (language, German, agency, seniority, must-have skills). Dedup and the admission gate stay static. The 135 stored L1 results stay in `screens` as the eval baseline.
8. Haiku batch = 5 jobs per call, id = `jobs.id`, start/end separator lines per job.
9. Per job: German required yes/no, German a plus yes/no, verbatim evidence quote from that job's text.
10. Call flags: temp dir + `--safe-mode` + own `--system-prompt` + `--json-schema` + `--effort low`; still no API key.
11. L1 code removed now, not after the eval: the eval compares against the stored L1 rows, so it does not need the code (git history keeps it).
15. Prompt slimmed: no brief / CV sent; output only the 9 extraction fields; no fit, verdict or skill matching from Haiku.
17. `german_required` = explicit level stated only (fluent / very good / good / business / native, or a CEFR level B1–C2; B2 added by decision 19). A posting written in German with no stated level is **not** required; it shows as `jd_language = de`, a separate fact. A true German flag needs a non-empty quote.
21. L3 only for eligible jobs: latest screen `german_required = false` and `agency = false`; enforced in `promote` (override `--force`), `shortlist --eligible`, `linkedin-eval`. JD comes from the DB via the `jds/` file, never re-fetched.

Still open (recommendation in brackets):
6. `jobs.db` location: `data/jobs/jobs.db` (gitignored user data) assumed unless changed. [keep]
12. Off-target jobs (Terraform / SAP heavy): a separate `off_target` field, or only the score? [only the score: off-target must-have skills are not in the CV, so they already lower it]
13. Very long JDs: cap the text sent or send whole? [cap at 12,000 chars, marked `[cut]`; German / agency statements sit early or in the requirements block, and a cut quote still passes the evidence check]
14. Default jobs per run (`--limit`)? [100 = 20 calls]
16. Score without a model fit? [in code, 0–5: `1 + 4 × (matched + 1) / (total + 2)` where total = `must_have_skills` and matched = those also in `extractSkills(cv.md)` (both through the `skill-extract.mjs` vocabulary, so "LLMs" and "LLM" match); minus 1.5 for `german_required`, minus 1.0 for `agency`; `german_nice` and `jd_language = de` shown as flags only]
19. ~~Does "German B2 minimum" count as `german_required`?~~ **Decided 2026-11-19: yes** (the user does not have B2 German). The prompt rule now names CEFR levels B1–C2; DHL #11 and SIV.AG #36 re-screened as required; eval 38/38.
20. ~~Agencies known by name but not by text: a name list?~~ **Decided 2026-11-19: no name list.** The LinkedIn job page's "About the company" box shows the company's industry; the scan reads it during the JD fetch (no extra page) into `jobs.company_industry` (schema v3). Industry "Staffing and Recruiting" or "Human Resources Services" sets the `agency` flag and the −1.0 in code (`AGENCY_INDUSTRIES` in `lib/screen-check.mjs`), alongside Haiku's text-based agency. Stored jobs: `scan-linkedin.mjs --backfill-industry` (one page per company), then `jobs-screen.mjs --rescore` (zero tokens).
18. Next platform after LinkedIn (StepStone? Indeed? XING?) — only affects the order of later adapters.
