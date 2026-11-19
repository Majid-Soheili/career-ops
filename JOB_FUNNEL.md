# Job funnel — command guide

> **Fork-only** (branch `feature/linkedin-scan`). It searches LinkedIn with your own logged-in account. Automated use of a logged-in account is against LinkedIn's terms and can get the account restricted, so keep runs small and don't raise the limits.

The funnel finds new LinkedIn jobs, has Haiku read them, ranks them, and evaluates fully only the jobs you pick.

```
L0  Scan       scan-linkedin.mjs   LinkedIn → data/jobs/jobs.db      no model
L2  Screen     jobs-screen.mjs     Haiku reads each new job          ~2,600 tokens per job
    Shortlist  jobs-db.mjs         data/jobs/shortlist.md            no model
L3  Evaluate   /career-ops linkedin-eval   full report, only for jobs you pick
```

`jobs-funnel.mjs` runs the first three steps in one go. Nothing is ever evaluated, and nothing reaches `data/pipeline.md`, unless you ask.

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

It prints progress while it runs (one line per search, per job page, per Haiku call), then a short summary. The full scan output goes to `data/jobs/logs/`. Running it twice in a row costs nothing the second time: known jobs are skipped before any page opens, and only `new` jobs are screened.

### `scan-linkedin.mjs` — L0, LinkedIn into the database

```
node scan-linkedin.mjs --plan          # keywords × locations and date window; no LinkedIn request
node scan-linkedin.mjs                 # scan (headless)
node scan-linkedin.mjs --dry-run --max-pages 1 --max-details 5   # small test, writes nothing
node scan-linkedin.mjs --login         # sign in once in a visible window, save the session
node scan-linkedin.mjs --check <url>   # is this LinkedIn job still open? (JSON)
node scan-linkedin.mjs --backfill-industry [--limit N]   # company industry + size for older jobs
node scan-linkedin.mjs --refetch-jd [--limit N]          # read the JD again for new jobs stored without one
```

- Searches only jobs posted since the last complete run.
- Skips jobs already in the database, and stores same company + title within 30 days as a duplicate, both before opening a page.
- From each job page it stores the JD, whether the job is open, and the company's industry and size.
- Options: `--days N` (force the window), `--max-pages N`, `--max-details N`, `--headed`.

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
| `STOPPED: LinkedIn ended the session` | LinkedIn logged you out mid-run (often with a bot check). Wait a few hours, then `node scan-linkedin.mjs --login`, then `node scan-linkedin.mjs --refetch-jd` and `node jobs-screen.mjs`. The date window does not move, so the next scan covers the same period |
| `no job description read from any of N pages` | the run counts as incomplete (window not moved); usually the same logout, or a new LinkedIn layout |
| `Stopped early` (screen) | Haiku calls failed; the jobs stay `new` and the next run retries them |
| Backfill `Stopped: 5 pages in a row without the company box` | LinkedIn is slowing you down; run again later |
| `not eligible — …` on promote | the reason and quote are shown; `--force` only if you really want it |
