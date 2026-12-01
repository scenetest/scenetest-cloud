# Runner provisioning

How a PR goes from "GitHub said there's a new sha" to "an ephemeral
DigitalOcean box is executing scenes and reporting back," and how that box is
guaranteed to die. One box per PR; runs are batches dispatched to it.
Background in [architecture.md](./architecture.md); setup steps in
[setup.md](./setup.md).

## Lifecycle

1. GitHub POSTs a `pull_request` event to `/webhook/github`
   (`src/worker/routes/webhook-github.ts`). The handler verifies the HMAC
   signature, drops duplicate deliveries (`webhook_deliveries` table), checks
   the repo against `watched_repo`, ignores PRs whose head lives in a fork
   (`ignored:fork-pr`), and upserts `prs`.
2. For `opened` / `synchronize` / `reopened`, `createRun()`
   (`src/worker/runner/create-run.ts`) calls `ensureBox()`, which computes
   the push's stage vector from the repo's pipeline file and git tree
   hashes ([pipeline.md](./pipeline.md)) and diffs it against what the live
   box has realized: no divergence reuses the box untouched; divergence at
   stage k cancels in-flight runs (latest wins) and sends the warm box an
   `update` to re-run stages k..end at the new sha; no live box provisions
   fresh hardware, minting the box's bearer token (stored only as a SHA-256
   hash).
3. The DigitalOcean provider (`src/worker/runner/digitalocean.ts`) creates
   one droplet from the `RUNNER_IMAGE` snapshot, passing box-level
   parameters via `user_data`, and records it in `runner_instances`. The
   droplet is named `pr-<number>-owner-name`; its `st-box-<boxId>` tag
   carries the identity the name drops. The run
   itself is dispatched through the PR's Durable Object
   (`src/worker/do/pr-coordinator.ts`) — queued until the box connects.
4. On the box, the image's `scenetest-runner` service runs the agent
   (`infra/box/agent.mjs`) as root: it reads `/etc/scenetest/run.env`,
   blocks the metadata endpoint for the `scenetest-run` user, clones the
   repo at `SCENETEST_HEAD_SHA` as that user, and connects out to the box
   channel. Every repo command runs as `scenetest-run` with an allowlisted
   environment ([threat-model.md](./threat-model.md)). The
   queued pipeline `update` arrives first (FIFO) and the agent runs its
   stages — app, database, seeds, the same code path as a developer's
   laptop — then reports the realized vector via
   `POST /api/boxes/:boxId/ready`.
5. The box holds one outbound WebSocket to
   `GET /api/boxes/:boxId/channel` (bearer-authed; header or `?token=`).
   Down it come `{ kind: 'dispatch', run }` batches and
   `{ kind: 'command', runId, command }` protocol commands; up it go
   `{ kind: 'events', runId, events: [{ seq, payload }] }` envelopes, which
   the coordinator appends to its SQLite log, fans out to viewers, and
   derives the D1 projections from (runs.status, scene_executions — at run
   boundaries, not per event). The box no longer reports scene_executions
   itself; `POST /api/runs/:runId/complete` remains as the terminal-state
   backstop (a non-zero exit with no `run:end` event).
6. An idle box is retired by the PR coordinator's Durable Object alarm
   (`PrCoordinator.alarm`), reset on every activity signal and firing
   `RUNNER_IDLE_TIMEOUT_MINUTES` (default 5) after the last one with the PR's
   runs settled — it marks the box `destroyed` (an in-flight run re-arms
   instead). The reaper (cron, every 10 minutes — `reapRunners()`) then
   destroys the droplet of any retired box, and hard-kills anything older than
   `RUNNER_MAX_AGE_MINUTES` (default 30) regardless of run state — the hung-box
   backstop for boxes the alarm never retired (a crashed object, a run that
   never settled). It marks droplets `destroyed` (or `lost` if the API call
   fails) and cancels any runs that never completed.

## The image builds itself

The runner image is the env-image stage of the build pipeline
(architecture.md), and it is self-building: there is no manual snapshot
step. `ensureImage()` (`src/worker/runner/image.ts`) keys the image by a
content hash of its inputs — the toolchain config (base Ubuntu slug, node
major, supabase CLI version), the builder cloud-init script, and the box
agent source — and looks it up in the global `stage_cache` table.

- **Hit:** boxes provision from the cached snapshot immediately.
- **Miss** (first run ever, or any input changed): the worker boots a
  builder droplet from stock `ubuntu-24-04-x64` whose cloud-init installs
  the toolchain — node + pnpm, git, Docker from Docker's apt repo (run
  rootless, as the `scenetest-docker` unit for `scenetest-run`), the
  supabase CLI, Playwright
  *system* deps (browsers are version-coupled to the project's playwright,
  so the project installs its own at box-setup time) — bakes in the agent
  and its systemd unit, neutralizes machine identity, and powers off.
  Power-off is the "done" signal; nothing ever SSHes in. The cron tick
  walks the build forward (off → snapshot → ready, builder destroyed),
  then provisions every box that was waiting and re-mints their tokens.
  ~10–15 minutes, once per toolchain change; meanwhile dispatched runs
  queue in the PR coordinator, so the first PR after a toolchain change is
  slow, not lost. Three failed attempts mark the hash `failed` and stop.

`RUNNER_IMAGE` remains as an escape hatch: setting it pins a snapshot id
and bypasses the self-built image entirely. To force a rebuild, delete the
image's `stage_cache` row.

The `scenetest-runner` unit is installed but deliberately **disabled** in
the image: `run.env` doesn't exist yet, so an enabled unit would crash-loop
at first boot. Provision-time `user_data` (written by
`src/worker/runner/digitalocean.ts`) creates `run.env` and starts it.

Nothing else crosses the boundary: the image has no sshd, ufw drops all
unsolicited inbound traffic, the box only ever connects outbound, and the
bearer token it holds dies with the box. Debugging a box means reading what
it reports; there is no way in.

### The box log

The agent ships its own log lines, the output of every repo command (git,
each stage, each scenes batch), and the journal of the units in
`SCENETEST_LOG_UNITS` (the image sets `scenetest-docker.service`) up the
channel as `{ kind: 'log', lines }`. Lines wait in the agent until the
channel is connected, so a clone that fails at boot still arrives. Repo
output ships at up to 200 lines per second, in bursts of up to 2,000; the
rest stays in the box's journal, and the log says how many lines were held
back. The agent's own lines are never held back. Each log message
carries at most 256 KB of lines. No message of any kind goes up the
channel over 8 MiB (Cloudflare closes a socket on one over 32 MiB): report
output over 4 MiB isn't shipped, and the local ingest answers 413 to a
body over 4 MiB. The PR coordinator keeps the newest 50,000
lines per PR in its SQLite (`box_log`), outside the event log. Signed-in
users read them as plain text, a page at a time:

```
GET /api/cloud/repos/:owner/:name/pr/:number/box-log[?box=<boxId>&since=<id>&limit=<n>]
```

Without `since`, a page is the newest lines; with it, the lines after that
id. `limit` defaults to and caps at 2,000. The `x-box-log-last-id` response
header is the `since` for the next page.

Each line reads `<time> <box id prefix> [<source>] <text>`, where source is
`agent`, `git`, `stage:<name>`, `scenes:<runId>` or `unit:<unit>`. Log
traffic doesn't count as activity, so a chatty background server can't hold
off the idle teardown.

Stages, report commands and scenes batches run as child processes, as
`scenetest-run`, one queued update or dispatch at a time, in arrival order.
The builtin `loc` and `bundle` reports read files the stages built, so they
run as `scenetest-run` too (`agent.mjs --collect`), never inside the root
agent. The agent keeps
serving its local ingest and channel while a stage runs.

### Project hooks

Box setup is driven by the repo's pipeline file (`scenetest/pipeline.json`,
spec in [pipeline.md](./pipeline.md)): the worker computes which stages a
push invalidated and sends them down the channel as an `update`; the agent
checks out the sha, runs them in order, and reports the realized stage
vector through `/api/boxes/:boxId/ready` (a failed stage retires the box).
Repos without a pipeline file get the coarse default, which runs
`scenetest/box-setup.sh` if present — the legacy hook keeps working.

The `update` also carries the **report plan** (#25): the cache-miss subset of
the pipeline's `reports`, each resolved to its input hash. After reporting
ready, the agent runs each one — built-in `loc` walks the watched files and
counts lines; a tool report (`lint`) runs its command and captures stdout —
and ships the raw output up its channel as `{kind:'report-raw', name, type,
inputHash, raw, root}`. The worker parses `raw` with the type's adapter and
upserts the `overview_*` tables, keyed by `(name, input_hash)` so identical
inputs share one report across runs and PRs. The box stays format-agnostic:
scenetest-cloud owns the parsers, so a parser fix never re-bakes the image.
Reports are best-effort — a failed report never blocks runs. (A stage may also
emit pre-normalized items directly to the agent's local `/reports/:stage`
ingest, relayed as `{kind:'report', …}`; the plan-driven path above is the
norm.) See architecture.md, "The build pipeline".

Scene batches run the pipeline file's top-level `scenes` command (default:
the legacy `bash scenetest/box-run.sh` hook), delivered to the agent with
every update. It receives `SCENETEST_RUN_ID`, `SCENETEST_SUBSET` (advisory;
the CLI has no `--subset`), `SCENETEST_LOCAL_INGEST` (base of the agent's
local relay), and `SCENETEST_REPORT_URL` — `@scenetest/scenes` ≥ 0.15 POSTs
its event batches there (`{events:[{seq,payload}]}`), the agent relays them
live, and a `run:end` event settles the verdict from its summary. A
non-zero exit marks the run failed, so no batch is left dangling.

### run.env variables

| Variable | Meaning |
|---|---|
| `SCENETEST_BOX_ID` | id of the `boxes` row; names the channel URL |
| `SCENETEST_REPO` | `owner/name` |
| `SCENETEST_HEAD_SHA` / `SCENETEST_BASE_SHA` / `SCENETEST_BASE_REF` | what to build |
| `SCENETEST_INGEST_URL` | origin of this deployment (`PUBLIC_BASE_URL`) |
| `SCENETEST_BEARER_TOKEN` | the box's credential (channel + ingest API); agent-only, never passed to repo commands |

The unit adds `SCENETEST_RUN_AS=scenetest-run`,
`SCENETEST_BLOCK_METADATA=1`, and `DOCKER_HOST` for the run user's
rootless daemon, which it starts first (`Wants=`/`After=scenetest-docker`).
As root without `SCENETEST_RUN_AS`, the agent refuses to start.

Scene subsets are not box-level: they arrive per run inside `dispatch`
batches.

Private repo cloning is unresolved: the box currently has no git credential.
Options, in rough order of preference: a GitHub App installation token
minted per box and added to `run.env`; a read-only deploy key baked per
watched repo. Public repos work without either.

## Configuration

| Name | Kind | Notes |
|---|---|---|
| `RUNNER_PROVIDER` | var | `stub` (default) or `digitalocean` |
| `RUNNER_REGION`, `RUNNER_SIZE` | var | droplet parameters |
| `RUNNER_IMAGE` | var | optional pin; normally unset (image self-builds) |
| `PUBLIC_BASE_URL` | var | this deployment's origin, for `SCENETEST_INGEST_URL` |
| `RUNNER_IDLE_TIMEOUT_MINUTES` | var | idle teardown window, default 5 |
| `RUNNER_MAX_AGE_MINUTES` | var | hung-box backstop hard cap, default 30 |
| `DO_API_TOKEN` | secret | droplet read/write + snapshot scope |

The stub provider (`runner/stub.ts`) fabricates a plausible run in-worker
and needs none of these; it is the default so a fresh deployment works
end-to-end before any DigitalOcean setup.

## Invariants

- User code executes only on the disposable box, never in the worker.
- The bearer token's plaintext exists in three places: the box's `run.env`,
  the droplet's `user_data` (served by the metadata endpoint, which repo
  commands can't reach), and the provision request that wrote it. D1 holds
  only the hash.
- Repo commands never run as root and never see the bearer token.
- A box accepts no inbound connections.
- A box reports events only for runs dispatched to it (the coordinator's
  `box_runs` table, written by `POST /dispatch`).
- At most one live box per PR (unique partial index), and at most one
  connected box channel per coordinator (a new connection replaces the old).
- Every `runner_instances` row reaches `destroyed` or `lost`; `lost` rows
  are a signal to go look at the DigitalOcean console, not a steady state.
- Webhook handling is idempotent per `X-GitHub-Delivery` id.

## Not built yet / untested

- **Nothing DigitalOcean-side has touched the live API yet.** The agent's
  channel behavior (ready, queue flush, command files, event relay) is
  covered by `pnpm e2e`, which spawns it in test mode against the real
  worker — but the self-building image (builder droplet, snapshot, tick
  state machine), droplet boot, checkout, and `box-setup.sh` runs are
  exercised only by the first real PR after `RUNNER_PROVIDER` flips.
- Viewer WebSockets from the coordinator (viewers currently read D1-backed
  SSE; the coordinator already writes through to D1, so this is a fan-out
  optimization, not a correctness gap).
- `.jsonl` artifact upload to R2 at end of run (the agent already writes
  `<runId>.jsonl` locally).
- The content-addressed stage cache (`stage_cache` table exists; `ensureBox`
  still rebuilds on any sha change).
- Richer command hand-off on the box: the agent appends commands to
  `<runId>.commands.jsonl` for the run script to consume; wiring them into
  the scenes CLI live comes with the receiver-core integration.
- Queued-command TTL: commands for a box that never connects sit in the
  coordinator's queue until the box is retired (retiring clears the queue).
