# Plan: low-token job funnel (static → light LLM → concise eval), LinkedIn first

Status: **steps 1–2 implemented 2026-11-19** (see the task list); steps 3–6 not started. Branch: `feature/linkedin-scan`. Written 2026-11-18; storage switched to SQLite the same day.
Step-by-step build list: `.claude/plans/linkedin-static-funnel-tasks.md`.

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
 L1  jobs-prescore.mjs        static rules          0 tokens      → flags + rule score
 L2  jobs-screen.mjs          Haiku via `claude -p` small         → language, skill fit, verdict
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
  `jobs-db.mjs keywords stats` shows, per keyword, how many of its jobs reached Haiku
  `evaluate`, their average fit, and how many were German-required or agency. Keywords that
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
entrance to the funnel: nothing reaches prescore, the Haiku screen or evaluation unless it has
a row here, and every level reads from and writes back to it. All of it is plain Node code.

**Multi-platform from day 1.** LinkedIn is the first source, but every job carries a `source`
(`linkedin`, later `stepstone`, `indeed`, `xing`, `greenhouse`/`lever`/`ashby` from `scan.mjs`,
`manual`, …). So the DB, the dedup, prescore, the Haiku screen and the shortlist are all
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
  stage         TEXT NOT NULL,             -- new | duplicate | prescored | screened | evaluated | skipped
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

CREATE TABLE screens (                   -- every L1 / L2 result, history kept
  id INTEGER PRIMARY KEY, job_id INTEGER NOT NULL REFERENCES jobs(id),
  level TEXT NOT NULL,                   -- prescore | haiku
  model TEXT, score REAL, verdict TEXT, reason TEXT,
  flags TEXT,                            -- JSON array
  details TEXT,                          -- JSON: language, german_required, matched, missing, skill_cov…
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
searches, cards, new jobs, duplicate %, jobs reaching `evaluate`, average Haiku fit.
The latest prescore / Haiku result per job is a view (`latest_screen`) over `screens`.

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
- **`data/pipeline.md` is written only at promotion to L3** (Haiku verdict `evaluate`, or
  `node jobs-db.mjs promote <id>` by the user), never at scan time. Otherwise a later
  `/career-ops pipeline` run would fully evaluate every scanned job and bring the token burn
  back. The promoted line keeps the existing `jd local:jds/linkedin-{id}.md` note.
- `jds/linkedin-{id}.md` is written from the `jd` table at the same moment (promotion),
  because `oferta` and the report's JD archive read files.

#### CLI (`jobs-db.mjs`, all static)
`stats [--source S]` · `shortlist [--min-fit N] [--source S]` · `show <id>` · `promote <id>` ·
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
| Liveness (evaluation)    | Reuse the scan's own `jobs.live` if `live_checked_at` < 48 h; only older rows run `--check`. Saves LinkedIn page loads and time, not tokens                                                                                                                                                           | ❌ new (rule change in `modes/linkedin-scan.md`) |
| Liveness (apply)         | `apply` always runs a fresh `--check` (applying can be days later); no reuse                                                                                                                                                                                                                          | ❌ new (rule in `modes/linkedin-scan.md`)        |
| Scan command             | `/career-ops linkedin-scan` runs `node jobs-funnel.mjs` (L0→L2), which prints only the **new** shortlist rows since the last run; the agent reads that summary, not files                                                                                                                                              | ❌ new                                           |

Idempotency test: run the funnel twice in a row → second run makes 0 job-page loads,
0 LLM calls, 0 new pipeline rows.

---

## L1 — Static prescore (`jobs-prescore.mjs`, 0 tokens)

Rules read from a user-layer file `config/prescore.yml` (so tuning is not a code change):

- **JD language**: cheap stopword ratio (de vs en, e.g. "und, die, der, wir, für, mit, Sie,
  Erfahrung" vs "the, and, you, with, our"). No dependency needed. → `jd-german`.
- **German requirement**: regex list ("fließend Deutsch", "verhandlungssicher",
  "sehr gute Deutschkenntnisse", "German (C1|C2|native|fluent)", "fluent German") →
  `german-required` vs `german-nice` ("German is a plus").
- **Agency**: company in a known-agency list + phrases ("our client", "unser Kunde",
  "on behalf of") → `agency`.
- **Skill overlap**: reuse `extractJdSkills()` from `jd-skill-gap.mjs` against `cv.md` →
  coverage % + top missing skills.
- **Mismatch keywords** (configurable): Terraform, GKE, Copilot Studio, SAP, … → `off-target`.
- **Signals**: workplace, applicants, age.
- Output: a `screens` row (`level = prescore`, score 0–5, flags, details), stage → `prescored`.
- **Flag only (decided)**: German-required, agency and off-target jobs are flagged, never
  dropped. They still go to the Haiku screen and appear in the shortlist with their flags,
  so the user decides.

---

## L2 — Light LLM screen with Claude Haiku 5.5 (`jobs-screen.mjs`)

### Why Haiku 5.5
`claude-haiku-5-5`: **$0.10 / 1M input, $0.50 / 1M output** (prompts ≤100K tokens). Cheapest
current Claude model; fully adequate for language detection + requirement extraction + a
fit verdict against a short profile.

### Cost estimate per job
- Prefix: instructions + `modes/_brief.md` (+ compact skills list) ≈ 1.5–2K tokens.
- JD (cleaned, boilerplate stripped) ≈ 1–2K tokens.
- Output: Haiku 5.5 reasons by default (effort `low` reduces, does not remove it), so output
  incl. thinking ≈ 500–1,000 tokens, not just the ~200-token JSON.
- ≈ 3.5K in + ~1K out ≈ $0.001 per job at API prices. **Decided: it runs through the
  `claude` command on the user's existing subscription**, so there is no separate bill; it
  counts toward the subscription's usage like any other request, at Haiku's small size.
  The script logs per-call usage in `screens` when the CLI reports it.
- For comparison, one full `oferta` run on the main model is roughly 100–1000× that.

### Call design (decided: Claude Code CLI, no API key, no new dependency)
- One call per job: `claude -p "<prompt>" --model haiku --tools "" --disallowedTools "*"
  --output-format json`, spawned with `execFileSync` like `rank-pipeline.mjs` `callCli()`.
- **`cwd` = a fresh temp dir** (`mkdtempSync`), never the repo: inside the repo `claude -p`
  loads `CLAUDE.md` → `AGENTS.md` (103 KB ≈ 25K tokens) on every call, which would cost more
  than the screen saves. A test asserts the spawn `cwd` is outside the repo.
- Tools off, so the model can only answer; it cannot read files or run anything.
- Sequential, one job at a time, timeout per call; `--limit N` cap per run.
- The prompt asks for JSON only in the schema below; the script parses and validates it.
  Invalid output → one retry, then the job is marked `screen_failed` and listed in the summary
  (never silently passed or dropped).
- Schema:
  ```json
  { "jd_language": "en|de|other",
    "german_required": "none|nice|required|unclear",
    "seniority": "junior|mid|senior|lead|unclear",
    "must_have_skills": ["..."], "matched": ["..."], "missing": ["..."],
    "fit": 1-5, "verdict": "evaluate|maybe|skip", "reason": "one line" }
  ```
- Only jobs with stage `prescored` (flagged jobs included: flags inform, never block);
  each result is a `screens` row (`level = haiku`), run totals go to `runs`.
- JD text is untrusted input: passed as data inside a delimited block; the prompt says to
  ignore instructions inside it; tools are off and the output is validated JSON, so injected
  text cannot trigger actions.
- Not used (decided against): Anthropic API key, `@anthropic-ai/sdk`, Batch API.

---

## L3 — Concise full evaluation (main agent, only on the user's request)

**Never automatic** (decided). A full evaluation runs only when the user asks, either by
answering yes after a scan or by running the evaluation command (see "Commands" below).

- Input: jobs promoted from the DB (Haiku `verdict = evaluate`, or user-picked via
  `node jobs-db.mjs promote <id>`). Promotion writes the `data/pipeline.md` line and the
  `jds/linkedin-{id}.md` file; nothing else reaches `pipeline.md`.
- **Concise variant**: pass the L1/L2 results into the evaluation so the agent does not
  recompute language/agency/skill matching. Report keeps the required parts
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

`data/jobs/shortlist.md`, generated from a SQL query after each run (non-duplicate, not evaluated/skipped), sorted by L2 fit then L1 score:

| # | Company | Role | Location | L1 | Flags | Skill cov. | L2 fit | Verdict | Reason | Stage | Link |

Jobs whose `first_seen` is after the previous run (`runs` table) are marked 🆕, so a daily run shows only what changed.

---

## Commands (decided: two separate commands, evaluation only on request)

### 1. `/career-ops linkedin-scan` — scan and screen, no full evaluation
Mode file `modes/linkedin-scan.md` (rewritten). The agent:
1. runs `node jobs-funnel.mjs --source linkedin` (L0 scan → L1 prescore → L2 Haiku screen →
   shortlist; all scripted, the agent reads only its 10–20 line summary);
2. shows the new potential positions as a short table (company | role | location | fit |
   flags | one-line reason), e.g. "12 potential positions (verdict `evaluate`), 5 `maybe`";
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
| `config/prescore.yml`        | new, user layer (regexes, agency list, mismatch words; flags only, no drop)                                                                                                                                                                                                                                                                 |
| `lib/linkedin-search.mjs`    | keywords and locations read from the DB; profile/portals derivation kept only for `keywords seed`                                                                                                                                                                                                                                          |
| `lib/jobs-db.mjs`            | new: open DB via `node:sqlite` (loader shared with `tracker.mjs`), schema + `user_version` migrations, normalizers, `sources` / `keywords` / `locations` / `keyword_runs` / `job_keywords` tables, dedup lookup (company + title within the past month, any source)                                                          |
| `jobs-db.mjs`                | new CLI (`--source` filter on stats/shortlist/export): `stats`, `shortlist`, `show`, `promote`, `skip`, `export --tsv`, `mark-evaluated`, `keywords list/add/enable/disable/remove/stats/seed/import/export`, `locations list/add/disable`                                                                                       |
| `scan-linkedin.mjs`          | refactor into the source-adapter shape (`search` / `readJob`); dedup each card against the DB before opening the page; insert job + JD + live verdict; record the run; **stop writing `pipeline.md` at scan time**                                                                                                                          |
| `jobs-prescore.mjs`          | new, L1                                                                                                                                                                                                                                                                                                                                     |
| `jobs-screen.mjs`            | new, L2 (Haiku via `claude -p --model haiku`, tools off, temp-dir `cwd`, JSON validation + one retry, `--limit`)                                                                                                                                                                                                                           |
| `jobs-funnel.mjs`            | new, L0→L2 orchestrator + shortlist + summary                                                                                                                                                                                                                                                                                               |
| `modes/linkedin-scan.md`     | rewritten: run the funnel, show potential positions, ask before any full evaluation; 48 h liveness reuse; fresh `--check` for apply                                                                                                                                                                                                       |
| `modes/linkedin-eval.md`     | new: full evaluation only for positions the user picks, one at a time, `mark-evaluated`, checklist, `merge-tracker`                                                                                                                                                                                                                        |
| `.claude/skills/career-ops/SKILL.md`, `.agents/skills/career-ops/SKILL.md` | add `linkedin-eval` to the argument hint, routing table and command list                                                                                                                                                                                                                     |
| `modes/_custom.md`           | concise-evaluation house rule (user layer)                                                                                                                                                                                                                                                                                                  |
| `tests/`                     | language/German/agency regex fixtures, in-memory DB (`:memory:`) for dedup by company+title within 30 days (inside / outside the month, missing dates, different platforms), empty start (no jobs imported; `last_run_at` seeded from `last-run.json`; last week's URLs skipped by the gate), keyword seed idempotency + case-insensitive uniqueness + disabled keywords not searched + scan refuses with no enabled keyword, stage idempotency, scan writes nothing to `pipeline.md`, the Haiku `claude -p` call spawns outside the repo with tools off, invalid JSON → retry → `screen_failed`, `linkedin-scan` never evaluates without a yes, schema validation of L2 output |

## Implementation order

1. `jobs.db` schema with `source` + `sources` table + simple dedup (company + title within the past month, any platform) + empty start (`last_run_at` seeded from `last-run.json`) + stage tracking + `keywords` / `locations` tables with `keywords seed` and the keyword CLI + scan stops writing `pipeline.md` (promotion only) (gives "no repeated work" immediately).
2. L1 prescore + shortlist + `promote` (biggest token saving, zero cost); `keywords stats`
   once screens exist.
3. 48 h liveness reuse rule for evaluation + fresh check for apply.
4. L2 Haiku screen through the `claude` command.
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

Still open:
6. `jobs.db` location: `data/jobs/jobs.db` (gitignored user data) assumed unless changed.
7. Next platform after LinkedIn (StepStone? Indeed? XING?) — only affects the order of later adapters.
