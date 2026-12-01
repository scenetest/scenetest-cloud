# The pipeline file

`scenetest/pipeline.json`, in **your** repo (the app being tested). It tells
scenetest-cloud what it takes to make a test machine ready for your app, and
— more importantly — what it *doesn't* have to redo when you push.

This page is written to be handed directly to a person or an LLM setting up
a repo. The system design behind it is in
[architecture.md](./architecture.md) ("The build pipeline").

## The mental model (read this even if you read nothing else)

Your PR gets one warm machine (a "box"). Every push, scenetest decides what
work the box actually needs by hashing the files each stage *watches*:

- Stage hashes chain: a stage's identity includes its parent's, so a change
  early in the list re-runs everything after it.
- If no watched file changed (docs, README, a rebase), **nothing runs** —
  scenes execute against the already-ready box in seconds.
- If `pnpm-lock.yaml` alone changed, only `deps` and the stages after it
  run. Your database doesn't reset because you added a dependency — unless
  you ordered it after `deps`, which you did on purpose (schema → types →
  build).

The stages are a **flat list that runs in order**. There are no triggers, no
conditionals, no DAG, no expressions. If you need those, you have a build
tool — call it from a `run` line.

## Schema (version 1)

```json
{
  "version": 1,
  "stages": [
    { "name": "deps",  "watch": ["pnpm-lock.yaml"],            "run": "pnpm install --frozen-lockfile" },
    { "name": "db",    "watch": ["supabase/**"],               "run": "supabase start && supabase db reset" },
    { "name": "build", "watch": ["src/**", "*.config.*"],      "run": "pnpm build" },
    { "name": "serve", "watch": [],                            "run": "(pnpm preview --port 4173 &) && sleep 2" }
  ],
  "scenes": "pnpm exec scenetest"
}
```

Top-level `scenes` is **how one batch of scenes executes** — deliberately
not a stage: stages are content-addressed and skipped when nothing changed,
while scene batches run on dispatch (every push, every manual re-run,
subsets, different teams). It still lives in this file, so there is exactly
one repo-side contract; editing it re-runs the pipeline like any other edit
to this file. When omitted it falls back to the legacy hook,
`bash scenetest/box-run.sh`.

The box runs this command at the repo root as the `scenetest-run` user. Its
environment is the stage environment (below) plus these:

| Variable | Meaning |
|---|---|
| `SCENETEST_RUN_ID` | id of this batch |
| `SCENETEST_REPORT_URL` | where the scenes CLI streams its events — already wired to the box's live relay, so `pnpm exec scenetest` reports to the dashboard with no flags |
| `SCENETEST_SUBSET` | JSON array of scene ids this batch wants, empty = all (advisory; the CLI has no `--subset`, so a command that subsets expands this to positional scene paths) |
| `SCENETEST_LOCAL_INGEST` | base of the local relay (same body as the cloud API), for commands that POST events themselves |

`@scenetest/scenes` ≥ 0.15 reads `SCENETEST_REPORT_URL` (or `--report-url
<url>`) and POSTs its protocol events there as the run executes — so the
command is just `pnpm exec scenetest`, no HTTP plumbing of your own. A
non-zero exit marks the run failed; otherwise the `run:end` event the CLI
emits settles passed/failed from its summary.

Per stage:

| Field | Required | Meaning |
|---|---|---|
| `name` | yes | `[a-z0-9_-]`, max 32 chars, unique in the file |
| `watch` | no (default `["**"]`) | globs over repo paths; a change in any matched file re-runs this stage and everything after it. `[]` = re-runs only when an earlier stage does (or this file / the toolchain changes) |
| `run` | no | one shell line, executed at the repo root on the box. Multi-step? Point at a script in your repo: `"bash scenetest/db.sh"` |

Reserved for future versions, accepted and ignored today: `save`, `restore`
(per-stage artifact caching), `toolchain` (per-project machine image).
Writing them now is harmless.

## Reports (optional)

A top-level `reports` array adds **static-analysis reports** to a PR — lines
of code, lint findings, and (more types coming) — shown as a base-vs-head
comparison on the PR page. Each report is content-addressed like a stage: it
declares the files it `watch`es, and scenetest only re-runs it when those
change. Identical inputs share one report across runs and PRs, so a rebase or
an unrelated PR never recomputes it.

```json
{
  "version": 1,
  "stages": [ /* … */ ],
  "reports": [
    { "name": "loc",       "type": "loc",       "watch": ["src/**"], "exclude": ["**/*.test.ts"] },
    { "name": "lint",      "type": "lint",      "watch": ["src/**"], "run": "pnpm exec oxlint --format=json src", "after": "build" },
    { "name": "typecheck", "type": "typecheck", "watch": ["src/**", "tsconfig*.json"], "run": "pnpm exec tsc --noEmit", "after": "build" },
    { "name": "bundle",    "type": "bundle",    "watch": ["src/**"], "after": "build", "dist": "dist" }
  ],
  "scenes": "pnpm exec scenetest"
}
```

| Field | Required | Meaning |
|---|---|---|
| `name` | yes | `[a-z0-9_-]`, max 32, unique among reports |
| `type` | yes | `loc`, `lint`, `typecheck`, or `bundle` (the worker-side parser to apply) |
| `watch` | yes | globs whose content keys the report (same glob rules as stages) |
| `run` | for `lint`/`typecheck` | command emitting the tool's output on stdout (see types below) |
| `exclude` | no | (`loc`) paths matched by `watch` but not counted |
| `dist` | no | (`bundle`) the built output dir to measure, default `dist` |
| `after` | no | a stage name whose hash folds in as a parent — set it to the build stage so a **toolchain** change (a new linter/tsc version in the lockfile, or just a rebuild) re-runs the report, not just a source change |

Types today:

- **`loc`** — built in, no tool. Counts lines of the files matched by `watch`
  minus `exclude`.
- **`lint`** — `run` emits JSON: ESLint `-f json` or oxlint `--format=json`
  (auto-detected). Reports findings with severities.
- **`typecheck`** — `run` emits `tsc`'s default (non-pretty) output, i.e. plain
  `pnpm exec tsc --noEmit`. Reports `TS####` diagnostics.
- **`bundle`** — built in, no tool (point `after` at the build stage). Measures
  the eager-load JS of the `dist` dir — the entry chunk plus every
  `modulepreload` chunk in `index.html`, raw and gzipped — and the per-vendor
  chunk sizes, so the comparison shows what a first paint downloads.

How it works: the box runs/collects each report after the build is ready and
ships the raw output up; scenetest-cloud owns the parser for each `type`, so
you don't normalize anything yourself. A malformed report entry is dropped and
ignored — it never disables stage caching or blocks a run.

Keep reports small. A report whose output is over 4 MiB isn't shipped, and
the box log says so. If a report hits the limit, report errors only. If the
errors alone don't fit, fix those before adding the report. More types
(formatter, unit tests, bundle size) are landing behind the same shape.

The PR comparison is base-vs-head per report. For issue lists (lint,
typecheck) it distinguishes genuinely **new** and **resolved** findings from
ones that merely **shifted** line because an unrelated edit moved them — a
finding with the same file, column, and message within ±10 lines is the same
finding, not a regression.

Glob rules (deliberately minimal): `**` crosses directories, `*` stays
within one path segment, everything else is literal. `supabase/**` matches
files under `supabase/`; `*.md` matches `README.md` but **not**
`docs/notes.md`. No negation, no braces.

## Rules of thumb

1. **Order by cost and dependency, expensive first**: deps → db → build →
   serve. The schema generates types your build consumes, so db sits before
   build.
2. **Watch inputs, not outputs.** Watch `pnpm-lock.yaml`, never
   `node_modules`; watch `src/**`, never `dist/**`. (Outputs aren't in git,
   so watching them does nothing — listed here because everyone tries.)
3. **Too coarse is slow; too narrow is wrong.** A glob that over-matches
   wastes minutes; one that under-matches ships a stale box that lies to
   you. When unsure, widen. The system's own failures degrade the same
   direction: if it can't compute hashes at all, it rebuilds everything.
4. **Editing `pipeline.json` re-runs every stage.** The file is one of its
   own inputs. This is also the lever: pushing a whitespace change to it is
   a full rebuild on demand.
5. **The machine itself is not yours to define (yet).** Node, pnpm, the
   supabase CLI, and Playwright system libraries are preinstalled in the
   box image. Commands run without root, so `apt-get install` and
   `playwright install --with-deps` fail. Docker is the run user's
   rootless daemon (`DOCKER_HOST` points at it), so `docker compose` and
   `supabase start` work; a container's root is not the box's root
   ([threat-model.md](./threat-model.md)). The `toolchain` field is the
   planned way to ask for more.
6. **No file = everything coarse.** Without `pipeline.json`, every push
   rebuilds the whole box (running `scenetest/box-setup.sh` if present).
   Correct, just slower — adding the file is pure optimization.

What stages can rely on: repo checked out at the PR's head commit (cwd =
repo root, public repos only for now), previous stages' effects present
(warm box) or freshly re-run, and a non-zero exit failing the box — the
next push provisions a fresh one. Stages run as the unprivileged
`scenetest-run` user, which owns the checkout and has its own `HOME`. Their
environment is exactly `PATH`, `HOME`, `USER`, `LOGNAME`, `DOCKER_HOST`,
`SCENETEST_BOX_ID`, `SCENETEST_REPO`, `SCENETEST_HEAD_SHA` (the sha the
checkout is at), `SCENETEST_BASE_SHA`, `SCENETEST_BASE_REF`,
`SCENETEST_STAGE`, `SCENETEST_STAGE_HASH`, `SCENETEST_REPORT_URL` (the
stage's report endpoint), and `LANG`, `LC_ALL`, `TZ`, `TERM` when the box
sets them; nothing else is passed in. Report commands run the same way.
Ports you serve on are reachable on the box only: it accepts no inbound
connections, so point your scenes at `localhost`.
PRs from forks don't run at all. Scene batches arrive separately after
the pipeline is ready, via the top-level `scenes` command above (the box
sets `SCENETEST_REPORT_URL` so the CLI streams results back).

## For LLMs setting up a repo

Do this, in order:

1. Find the lockfile (`pnpm-lock.yaml` / `package-lock.json` /
   `yarn.lock`) → that's the `deps` stage's `watch`, and the matching
   frozen-lockfile install is its `run`.
2. Find the database directory (`supabase/`, `prisma/`, `drizzle/`,
   `migrations/`) → the `db` stage: watch the whole directory, `run` the
   project's reset command (for supabase: `supabase start && supabase db
   reset` — `start` is idempotent).
3. Find the build (`package.json` scripts: `build`, plus typegen if the
   project runs one) → the `build` stage: watch source dirs and config
   files (`src/**`, `*.config.*`, `tsconfig*.json`, `public/**` if used).
4. Add a `serve` stage that starts the app on a port in the background and
   returns (the run line must exit; `(cmd &)` + a readiness sleep or
   wait-on is fine).
5. Set top-level `scenes`: run the scenes CLI (`pnpm exec scenetest`). The
   box sets `SCENETEST_REPORT_URL`, so the CLI (`@scenetest/scenes` ≥ 0.15)
   streams events to the dashboard automatically — no flag, no event file.
   Point the scenes at the served app via your Playwright/scene config, not
   a CLI flag.
6. Do **not**: watch generated/output paths; combine unrelated concerns
   into one stage; write conditionals into `run` lines to simulate
   branching (the watch globs are the conditional); invent stages the repo
   doesn't need.
7. Validate: the file is strict JSON, `version` is the number 1, stage
   names are unique `[a-z0-9_-]`. A file that fails validation is ignored
   (the repo silently gets the coarse default), so prefer fewer, simpler
   stages over clever ones.
8. Sanity-check your globs against the repo tree: for each stage ask "which
   files, when edited, should re-run this?" and confirm the globs match
   exactly those files. Then check the cascade reads sensibly: a lockfile
   change should hit `deps`+`db`+`build`+`serve`; a `src/` change only
   `build`+`serve`; a docs change nothing.

## Troubleshooting

- **Run started but scenes see stale code** → some source path isn't
  watched by `build` (or anything). Widen the glob; rule 3.
- **Everything rebuilds every push** → either no/invalid `pipeline.json`
  (check it parses, `version: 1`), or stage hashing fell back to coarse —
  the operator can set `GITHUB_API_TOKEN` on the deployment to lift GitHub
  API rate limits (see [setup.md](./setup.md)).
- **Force a full rebuild** → push any edit to `pipeline.json`.
- **A stage failed** → the box is retired and the run cancelled; fix the
  command and push. Stage output appears in the worker logs today (in-run
  build logs are planned).
