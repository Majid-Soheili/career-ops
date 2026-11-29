# Job funnel — command guide

> **Fork-only** (branch `feature/linkedin-scan`). It searches LinkedIn with your own logged-in account. Automated use of a logged-in account is against LinkedIn's terms and can get the account restricted, so keep runs small and don't raise the limits.

The funnel finds new LinkedIn jobs, has Haiku read them, ranks them, and evaluates fully only the jobs you pick.

Setup (LinkedIn login, keywords, page budget and gaps, current values): [LINKEDIN_CONFIG.md](LINKEDIN_CONFIG.md).

```
L0  Scan       scan-linkedin.mjs   LinkedIn → data/jobs/jobs.db      no model, page budget
L2  Screen     jobs-screen.mjs     Haiku reads each new job          ~2,600 tokens per job
    Shortlist  jobs-db.mjs         data/jobs/shortlist.md            no model
L3  Evaluate   /career-ops linkedin-eval   full report, only for jobs you pick
```

`jobs-funnel.mjs` runs the first three steps in one go. Nothing is ever evaluated, and nothing reaches `data/pipeline.md`, unless you ask.

## The daily rhythm and the page budget

LinkedIn is read in small chunks, never in one long run. You start a run whenever you like (`/career-ops linkedin-scan`); each run continues where the last one stopped:

1. **Job pages first.** Up to 10 job pages of jobs stored without a JD: the JD, whether the job is open, and the company's industry and size. Haiku screens a job once its JD is in.
2. **Then the search, once a day,** with what the budget has left: result pages only (8 keywords × up to 5 pages). Every new job is stored with title, company and location, without its JD; the next run reads its page. Duplicates (same company + title within 30 days) are caught here, before any job page. A search day cut short continues with the searches not yet done today.
3. **Limits** (`portals.yml` → `linkedin_search.budget`): 30 page loads per rolling hour, 120 per day, only 08:00–21:00, at least 45 minutes between chunks, 8–20 s between job pages, 30–90 s between searches. Every page load is logged in `data/jobs/jobs.db`, so the limits hold across separate runs.
4. **Checkpoints.** A chunk that hits a limit stops cleanly. The next chunk picks up where it stopped: today's searches not yet done, then the jobs still without a JD. The date window moves forward only when all of the day's searches are done.
5. **Cool-down.** If LinkedIn ends the session, nothing touches LinkedIn for 12 hours. If a headless chunk cannot sign in, nothing runs until you run `node scan-linkedin.mjs --login`.

Run `/career-ops linkedin-scan` (or `node jobs-funnel.mjs`) as often as you like. A run that isn't allowed yet exits at once with "Not now: … Next allowed: 14:20" and loads nothing. `node scan-linkedin.mjs --plan` shows the budget used, today's searches left, the jobs waiting for their page, and when the next chunk may run.

## Daily use

| You want to…                           | Run                                                            |
|----------------------------------------|----------------------------------------------------------------|
| Find, screen and rank today's new jobs | `/career-ops linkedin-scan` (or `node jobs-funnel.mjs`)        |
| See what is open right now             | `node jobs-db.mjs shortlist`, or open `data/jobs/shortlist.md` |
| See what one run found                 | `data/jobs/shortlists/{date}_{time}.md`                        |
| Look at one job                        | `node jobs-db.mjs show <id>`                                   |
| Fully evaluate jobs you picked         | `/career-ops linkedin-eval <id> <id> …`                        |
| Pick from a list first                 | `/career-ops linkedin-eval` (no ids)                           |
| Never see a job again                  | `node jobs-db.mjs skip <id> --reason "…"`                      |

`<id>` is the job's number in the database (the ID column in the shortlist), not its LinkedIn number.

## Agent commands

### `/career-ops linkedin-scan`

1. Shows the plan: keywords, locations, date window.
2. Runs `node jobs-funnel.mjs --source linkedin`: scan → screen → shortlist.
3. Shows the new eligible positions and one line counting the rest.
4. Asks: "Evaluate them fully now? (all / pick ids / no)". On "no" it stops.

### `/career-ops linkedin-eval [ids | top N]`

For each job, one at a time:

1. If the job was already evaluated, prints its report and moves on.
2. `promote`: checks it is eligible, checks it is still open on LinkedIn, writes `jds/linkedin-{id}.md` and a `data/pipeline.md` line.
3. Evaluates it in short form (house rule in `modes/_custom.md`) and writes the report and tracker entry.
4. `mark-evaluated`, ticks `data/evaluation-checklist.md`.

At the end it runs `node merge-tracker.mjs`. It never generates a CV unless you ask.

## Command reference

### `jobs-funnel.mjs` — the whole funnel

```
node jobs-funnel.mjs                  # all enabled sources: scan → screen → shortlist
node jobs-funnel.mjs --source linkedin
node jobs-funnel.mjs --skip-scan      # screen + shortlist only (no LinkedIn)
node jobs-funnel.mjs --skip-screen    # scan + shortlist only (no Haiku)
node jobs-funnel.mjs --headed         # show the scan's browser window
node jobs-funnel.mjs --json
```

Each call runs one scan chunk (the daily search, or a chunk of job pages, or nothing when the budget says not now), then screens the jobs whose JD is in, then rewrites the shortlist. "New positions" in the summary are the jobs screened in this run. It prints progress while it runs, then a short summary. The full scan output goes to `data/jobs/logs/`.

### `scan-linkedin.mjs` — L0, LinkedIn into the database

```
node scan-linkedin.mjs --plan          # keywords, window, budget, what is left today; no LinkedIn request
node scan-linkedin.mjs                 # one chunk: today's search if not done, else job pages (headless)
node scan-linkedin.mjs --search        # the daily search only (resumes today's search)
node scan-linkedin.mjs --details [--limit N]   # one chunk of job pages (JD + company facts)
node scan-linkedin.mjs --dry-run --max-pages 1   # small search test, writes nothing (pages still count)
node scan-linkedin.mjs --login         # sign in once in a visible window, save the session
node scan-linkedin.mjs --check <url>   # is this LinkedIn job still open? (JSON)
node scan-linkedin.mjs --backfill-industry [--limit N]   # company industry + size for older jobs
```

- The search covers jobs posted since the last complete search day.
- Skips jobs already in the database, and stores same company + title within 30 days as a duplicate, both before opening a page.
- From each job page it stores the JD, whether the job is open, and the company's industry and size.
- `--search` / `--details` skip only the gap between chunks; the caps, active hours and cool-down still apply. Exit code 3 = not allowed now.
- Options: `--days N` (force the window), `--max-pages N`, `--headed`.

### `jobs-screen.mjs` — L2, Haiku screen

```
node jobs-screen.mjs                   # screen new jobs (at most 100 per run)
node jobs-screen.mjs --limit 20
node jobs-screen.mjs --dry-run         # print the prompt and one batch; no call
node jobs-screen.mjs --rescore         # recompute scores from stored answers; no call
node jobs-screen.mjs --eval data/jobs/screen-eval.jsonl [--shuffle]   # accuracy vs your hand labels
```

- Sends 5 postings per `claude -p --model haiku` call, on your own Claude login (no API key).
- Haiku returns facts only: JD language, German required / a plus, agency, seniority, must-have skills, with exact quotes.
- Code checks every quote against the posting and computes the 0–5 score. The score is quick and rough, meant for ordering the list; the full evaluation decides fit.
- Run `--rescore` after editing `cv.md`.

### `jobs-db.mjs` — the database

```
node jobs-db.mjs stats
node jobs-db.mjs shortlist [--new] [--eligible] [--min-score N] [--json]
node jobs-db.mjs show <id> [--json]
node jobs-db.mjs promote <id> … [--force] [--no-check]
node jobs-db.mjs mark-evaluated <id> --report N [--score X]
node jobs-db.mjs skip <id> --reason "…"
node jobs-db.mjs export --tsv
```

Search terms:

```
node jobs-db.mjs keywords list | stats [--since 30d] | seed
node jobs-db.mjs keywords add "AI Engineer" [--priority N]
node jobs-db.mjs keywords enable|disable|remove <id|text>
node jobs-db.mjs locations list
node jobs-db.mjs locations add "Germany" --geo-id 101282230 [--distance-km N]
```

`keywords stats` shows how many new jobs and duplicates each keyword found, to prune the weak ones.

## Flags and eligibility

| Flag in the shortlist | Meaning | Effect |
|---|---|---|
| `DE req` | Posting asks for German at a stated level (B1 and up, fluent, business…) | not eligible, score −1.5 |
| `agency` | Agency wording ("our client") or company industry Staffing and Recruiting / Human Resources Services | not eligible, score −1.0 |
| `DE nice` | German "a plus" | none |
| `DE JD` | Posting written in German | none |
| `DE? (check)` | German mentioned but not classified; look yourself | none |
| `screen failed` | Haiku's answer failed the checks twice; retried next run | not eligible until screened |

**Eligible** = screened, not German required, not an agency. `promote` refuses the rest and shows why, with the quote; `promote --force` overrides.

**Live check:** `promote` reuses a check under 48 hours old. Otherwise it opens the job page once, with no model. Closed → the job is marked skipped; unclear → not promoted (try later, or `--no-check`).

## Files

| File | What |
|---|---|
| `data/jobs/jobs.db` | the database: jobs, JDs, screens, runs, keywords, locations |
| `data/jobs/shortlist.md` | current state: every open job, eligible first |
| `data/jobs/shortlists/{date}_{time}.md` | one funnel run's new jobs, never overwritten |
| `data/jobs/logs/` | full scan output of each funnel run |
| `data/.linkedin/state.json` | your LinkedIn session (owner-only) |
| `jds/linkedin-{linkedin id}.md` | a promoted job's JD |

## When something goes wrong

| Message | Do |
|---|---|
| `No saved LinkedIn session` | `node scan-linkedin.mjs --login` once |
| `LinkedIn asked for verification` | `node scan-linkedin.mjs --login`, complete it in the window |
| `STOPPED: LinkedIn ended the session` | LinkedIn logged you out mid-run (often with a bot check). LinkedIn is now on a 12-hour cool-down; every LinkedIn command refuses until then. After it, `node scan-linkedin.mjs --login`; the next chunks continue where they stopped |
| `Not now: … Next allowed: …` | a limit (hour, day, active hours, gap, cool-down) says wait; nothing was loaded. Normal |
| `sign-in needed: run node scan-linkedin.mjs --login` | a headless chunk could not sign in; chunks stay paused until you sign in |
| `no job description read from any of N pages` | usually a logout, or a new LinkedIn layout; the jobs stay waiting for their page |
| `Stopped early` (screen) | Haiku calls failed; the jobs stay `new` and the next run retries them |
| Backfill `Stopped: 5 pages in a row without the company box` | LinkedIn is slowing you down; run again later |
| `not eligible — …` on promote | the reason and quote are shown; `--force` only if you really want it |
