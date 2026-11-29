# LinkedIn scan — configuration

> **Fork-only.** How to give the LinkedIn scanner access to your account, and how to set what it searches and how fast it reads LinkedIn (the page budget and the gaps between pages). The commands are in [JOB_FUNNEL.md](JOB_FUNNEL.md).
>
> Automated use of a logged-in LinkedIn account is against LinkedIn's terms and can get the account restricted. The defaults below are deliberately slow; don't raise them much.

Settings live in four places:

| What | Where | In git? |
|---|---|---|
| LinkedIn login (email, password) | `.env` in the data root | No (gitignored) |
| Saved browser session | `data/.linkedin/state.json` | No (gitignored, owner-only `0600`) |
| Search settings and page budget | `portals.yml` → `linkedin_search:` | No (gitignored) |
| Search keywords and locations | `data/jobs/jobs.db` (managed with `node jobs-db.mjs`) | No (gitignored) |

---

## 1. Access to your LinkedIn account

The scanner signs in in this order:

1. **Saved session:** `data/.linkedin/state.json`. This is the normal case, with no password needed.
2. **`.env` credentials:** used only when the saved session has expired. The scanner fills in the sign-in form, then saves a new session.
3. **You, by hand:** in a visible browser window (`--login`), for example when LinkedIn asks for a verification code.

### Option A: sign in by hand once (recommended, no password stored)

```
node scan-linkedin.mjs --login
```

A browser window opens. Sign in, complete any checkpoint (code, captcha), and the session is saved to `data/.linkedin/state.json`. Later runs are headless and reuse it. Run `--login` again whenever a run says `sign-in needed: run node scan-linkedin.mjs --login`.

### Option B: credentials in `.env` (automatic re-login)

Add these lines to `.env` in the data root (copy from `.env.example`):

```dotenv
# ── LinkedIn scan (scan-linkedin.mjs, /career-ops linkedin-scan) ──
LINKEDIN_USERNAME=you@example.com
LINKEDIN_PASSWORD=your-password
```

- `.env` is gitignored and never committed. Keep it that way, and never paste the password into a chat or a doc.
- If LinkedIn asks for verification during a headless run, the run stops and holds further runs until you run `node scan-linkedin.mjs --login` and complete the check in the window.
- Exported shell variables with the same names work too, if you'd rather not have a file.

### Session lost and cool-down

If LinkedIn ends the session mid-run (logged out or a bot check), the scanner stops, puts LinkedIn on **cool-down** for `cooldown_hours` (12 by default), and every LinkedIn command refuses until then. After the cool-down, run `node scan-linkedin.mjs --login`.

---

## 2. What is searched

### Keywords and locations: in the job database

The first time, copy them from your profile:

```
node jobs-db.mjs keywords seed        # keywords + locations, from portals.yml linkedin_search, else config/profile.yml
```

Then manage them directly:

```
node jobs-db.mjs keywords list
node jobs-db.mjs keywords add "AI Engineer"
node jobs-db.mjs keywords disable <id>       # or enable / remove
node jobs-db.mjs keywords stats              # which keywords bring useful jobs
node jobs-db.mjs locations list
node jobs-db.mjs locations add "Germany" --geo-id 101282230
node jobs-db.mjs locations disable <id>
```

A location needs a LinkedIn **geoId**; a location without one is skipped. Each search is one keyword × one location. Keywords are taken in priority order, up to `max_keywords`.

### `portals.yml` → `linkedin_search`

| Key | Meaning | Default |
|---|---|---|
| `enabled` | Turns the LinkedIn scan on or off | on when the block exists |
| `max_keywords` | Enabled keywords used per daily search (highest priority first) | `8` |
| `exclude_keywords` | Titles never used as search keywords (also when seeding) | `[]` |
| `keywords` | Seed list for `keywords seed`; when absent, the profile archetypes are used | — |
| `locations` | Seed list for locations; when absent, `config/profile.yml` country, else city | — |
| `max_pages` | Result pages read per search (about 25 jobs per page) | `5` |
| `first_run_days` | How many days back the very first search looks | `7` |
| `job_types` | LinkedIn job-type filter: `F` full-time, `P` part-time, `C` contract, `T` temporary, `I` internship; combine as `F,C` | `F` |
| `max_details` | Upper limit on job pages a `--details` call may open | `100` |

Other related keys in `portals.yml`:

| Key | Meaning | Default |
|---|---|---|
| `job_db.dedup_days` | Same company and title seen within this many days counts as a duplicate, caught before any job page is opened | `30` |
| `max_posting_age_days` | Postings older than this are dropped | `45` |

After the first search, each search looks back only to the last complete search, plus one hour of overlap.

---

## 3. The page budget and the gaps

Every page load (result page or job page) is logged in `data/jobs/jobs.db`, so the limits hold across separate runs. Set them in `portals.yml` → `linkedin_search.budget`. Every key is optional; a missing or invalid value falls back to the default.

| Key | Meaning | Default |
|---|---|---|
| `per_hour` | Max page loads in any rolling 60 minutes | `30` |
| `per_day` | Max page loads per local calendar day | `120` |
| `active_hours` | Local time window in which LinkedIn is touched (`"HH:MM-HH:MM"`; `any` = no limit) | `"08:00-21:00"` |
| `details_per_chunk` | Job pages opened in one run (chunk) | `10` |
| `chunk_gap_minutes` | Minimum wait between two chunks | `45` |
| `min_gap_seconds` | Minimum wait between any two page loads | `8` |
| `pause_search_page` | Random wait between result pages of one search, seconds `[min, max]` | `[5, 12]` |
| `pause_between_searches` | Random wait between two searches, seconds `[min, max]` | `[30, 90]` |
| `pause_job_page` | Random wait between two job pages, seconds `[min, max]` | `[8, 20]` |
| `cooldown_hours` | No LinkedIn page loads for this long after LinkedIn ends the session | `12` |

What a run does: it opens up to `details_per_chunk` job pages for jobs stored without a JD, then, once a day, runs the search with what the budget has left. A run that isn't allowed yet (outside active hours, cap reached, inside the chunk gap or a cool-down) exits immediately with "Not now: … Next allowed: HH:MM" and loads nothing.

### Example: slower and safer

```yaml
linkedin_search:
  budget:
    per_hour: 20
    per_day: 80
    active_hours: "09:00-19:00"
    details_per_chunk: 8
    chunk_gap_minutes: 60
    pause_job_page: [12, 30]
```

### Checking the effect

```
node scan-linkedin.mjs --plan
```

This shows keywords, locations, the search window, the budget used this hour and today, the searches left today, the jobs waiting for their page, and when the next chunk may run. It makes no LinkedIn request.

---

## 4. Current configuration (as of 2026-11-29)

**Access**
- `.env`: `LINKEDIN_USERNAME` and `LINKEDIN_PASSWORD` are set (values not shown here).
- Saved session: `data/.linkedin/state.json` exists (last used 2026-11-29).

**`portals.yml`**

```yaml
linkedin_search:
  enabled: true
  exclude_keywords: ["Data Engineer", "Applied ML Engineer"]
  max_keywords: 8
  first_run_days: 7
  max_pages: 5
  job_types: "F"            # full-time only
  budget:
    per_hour: 30
    per_day: 120
    active_hours: "08:00-21:00"
    details_per_chunk: 10
    chunk_gap_minutes: 45
    min_gap_seconds: 8
    cooldown_hours: 12
    pause_search_page: [5, 12]
    pause_between_searches: [30, 90]
    pause_job_page: [8, 20]
max_posting_age_days: 45
# job_db.dedup_days not set → 30
```

All budget values equal the defaults.

**Keywords** (`data/jobs/jobs.db`): 10 enabled. The daily search uses the first 8 (`max_keywords`):

| Priority | Keyword | Used in the daily search |
|---|---|---|
| 10 | AI Engineer | yes |
| 20 | LLM Engineer | yes |
| 30 | Data Scientist | yes |
| 40 | ML Research Scientist | yes |
| 50 | AI Platform Engineer | yes |
| 60 | LLMOps | yes |
| 70 | Machine Learning Engineer | yes |
| 80 | ML Engineer | yes |
| 90 | Full-stack AI Engineer | no (beyond `max_keywords`) |
| 100 | AI Automation Engineer | no (beyond `max_keywords`) |

**Locations:** Germany (geoId `101282230`).

**What that means per day:** 8 searches × up to 5 result pages, so at most 40 result pages for the search. The remaining daily budget (about 80 of 120) goes to job pages, at most 10 per run, at least 45 minutes apart, between 08:00 and 21:00.

To use all 10 keywords, set `max_keywords: 10`. That adds up to 10 result pages a day and leaves fewer for job pages.
