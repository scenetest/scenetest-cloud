# State machines

This page lists every state machine in scenetest-cloud, and the ones in
scenetest-js that the box drives. Some are explicit: a `status` column with
named values. Others are implicit: a nullable column used as a latch, a
socket's presence, a key in Durable Object storage. Each section names where
the state lives, who writes it, and every transition with its source line.

The last two sections show how the machines interact on the common paths, and
list the gaps found while tracing them. Line numbers are as of commit
`a0208ce` (scenetest-cloud) and `d0a6dd8` (scenetest-js).

The design behind these machines is in [architecture.md](./architecture.md).
This page describes what the code does today, including where it differs from
that design.

## Inventory

| # | Machine | State lives in | Writers |
|---|---|---|---|
| 1 | [Pull request](#1-pull-request) | D1 `prs.state` | webhook handler |
| 2 | [Webhook delivery](#2-webhook-delivery) | D1 `webhook_deliveries` | webhook handler |
| 3 | [Runner image build](#3-runner-image-build) | D1 `stage_cache` row `stage='image'` | `ensureImage`, cron `advanceImageBuilds` |
| 4 | [Box](#4-box) | D1 `boxes.status` + `runner_instance_id` + `realized_stages` | `ensureBox`, `/ready`, `retireBox`, idle alarm, reaper |
| 5 | [Runner instance](#5-runner-instance) | D1 `runner_instances.status` | `provisionDroplet`, reaper |
| 6 | [Run](#6-run) | D1 `runs.status` + `ended_at` latch | `createRun`, PR coordinator projection, `/complete`, three cancel paths |
| 7 | [Run archive](#7-run-archive) | D1 `runs.artifact_key` | PR coordinator `/archive` |
| 8 | [Commit status](#8-github-commit-status) | GitHub (`scenetest` context) | `createRun`, `/complete` |
| 9 | [Scene execution](#9-scene-execution) | D1 `scene_executions.status` | PR coordinator projection |
| 10 | [PR coordinator](#10-pr-coordinator-durable-object) | DO storage + sockets + alarm + SQLite `log` | the DO itself |
| 11 | [Box agent](#11-box-agent) | agent process memory | `infra/box/agent.mjs` |
| 12 | [CLI run controller](#12-cli-run-controller-scenetest-js) | `RunController.state` | scenetest-js CLI |
| 13 | [Viewer stream](#13-viewer-stream-and-widget-run-rows) | browser: partysocket + cursor + TanStack DB rows | `cloudTransport`, dashboard projections |
| 14 | [Home coordinator](#14-home-coordinator) | DO memory: `loaded` flag + tile map | the DO itself |
| 15 | [Onboarding checklist](#15-onboarding-checklist) | derived on read, not stored | `repoStatus`, `getOverview` |
| 16 | [OAuth sign-in](#16-oauth-sign-in) | signed `oauth_state` cookie | `/auth/github/*` |

---

## 1. Pull request

`prs.state` holds `'open'` or `'closed'`. A merged PR is `'closed'`; the
code does not distinguish merged from closed.

```mermaid
stateDiagram-v2
    [*] --> open: opened / synchronize / reopened
    open --> open: synchronize (head_sha, title updated)
    open --> closed: closed (merged or not)
    closed --> open: reopened
```

- Upsert to `open` on `opened`, `synchronize`, `reopened`:
  `src/worker/routes/webhook-github.ts:173`. Each of these also creates a run.
- `closed` sets the state and retires the live box:
  `src/worker/routes/webhook-github.ts:145-166`.
- Both paths poke the home coordinator (`/refresh`), which adds or removes
  the PR's tile.

`prs.next_push_filter` is a one-shot latch: the next push consumes it as the
run's scene subset and clears it (`webhook-github.ts:185-198`). No code path
sets it today, so it is always `NULL`.

## 2. Webhook delivery

`webhook_deliveries` gives each GitHub delivery a two-step life: inserted
with no `result`, then updated with one.

```mermaid
stateDiagram-v2
    [*] --> received: INSERT OR IGNORE (new delivery_id)
    [*] --> duplicate: INSERT ignored (seen delivery_id)
    received --> settled: UPDATE result
    note right of settled
      result = run-created:<id>
        | pr-closed[:retired]
        | ignored:<reason>
    end note
```

- Dedupe: `webhook-github.ts:48-56`. A duplicate returns 200 and does nothing.
- Classification is a pure function, `classifyWebhook` (`webhook-github.ts:86`).
- If `handleEvent` throws, the row stays `received` with a `NULL` result, and
  GitHub sees a 500. A GitHub redelivery reuses the same `delivery_id`, so it
  is dropped as a duplicate. The failed event is never retried.

## 3. Runner image build

One `stage_cache` row per image input hash. The hash covers `IMAGE_CONFIG`,
the builder script, and the agent source (`src/worker/runner/image.ts:42`),
so editing `agent.mjs` triggers a new image. Builder bookkeeping
(`builderId`, `attempts`, `snapshotActionId`) lives in `report_json`.

```mermaid
stateDiagram-v2
    [*] --> building: ensureImage miss (create builder droplet, attempt 1)
    building --> snapshotting: tick sees builder 'off' (start snapshot action)
    building --> failed: builder vanished / not off after 40 min
    snapshotting --> ready: tick sees action 'completed' (artifact_ref = snapshot id)
    snapshotting --> failed: action 'errored' / no snapshot found
    failed --> building: ensureImage, attempts < 3
    failed --> exhausted: ensureImage, attempts >= 3 (throws)
    ready --> [*]
```

`snapshotting` is not a stored status. It is `status='building'` with
`snapshotActionId` set in `report_json`.

- `ensureImage`: `image.ts:62`. `RUNNER_IMAGE` set bypasses the machine.
- `advanceOne`: `image.ts:125`. Runs once per cron tick (every 10 minutes,
  `wrangler.toml`), so a build takes at least two ticks.
- `exhausted` is terminal until an operator deletes the row or pins
  `RUNNER_IMAGE`. See [gap 9](#gaps).

## 4. Box

The box is the central machine. One live row per PR (unique index on
`(repo, pr_number) WHERE status != 'destroyed'`). Three columns carry its
state together: `status`, `runner_instance_id` (is a droplet backing it?),
and `realized_stages` (which stage vector the droplet embodies).

Schema values: `provisioning | ready | rebuilding | idle | destroyed`.
Nothing writes `idle`.

### DigitalOcean provider

```mermaid
stateDiagram-v2
    [*] --> pending: provisionBox, image still building (no droplet)
    [*] --> provisioning: provisionBox, image ready (droplet created)
    pending --> provisioning: tick provisionPendingBoxes (new token, droplet)
    provisioning --> ready: POST /ready ok:true (realized vector)
    rebuilding --> ready: POST /ready ok:true
    ready --> ready: push, no stage diverges (head_sha updated)
    ready --> rebuilding: push, stage k diverges (cancel runs, queue update)
    provisioning --> rebuilding: push (realized is null → diverges at 0)
    pending --> rebuilding: push (stuck: see gap 1)
    provisioning --> destroyed: /ready ok:false, PR closed, idle alarm, reaper
    rebuilding --> destroyed: /ready ok:false, PR closed, idle alarm, reaper
    ready --> destroyed: /ready ok:false, PR closed, idle alarm, reaper
    destroyed --> [*]
```

`pending` is not a stored status. It is `status='provisioning'` with
`runner_instance_id IS NULL`.

| Transition | Trigger | Code |
|---|---|---|
| create | push with no live box | `src/worker/runner/box.ts:93`, `provisionBox` `:133` |
| pending → provisioning | cron tick once the image is ready | `src/worker/runner/tick.ts:51-90` |
| reuse | push, `firstDivergentStage` returns `null` | `box.ts:66-74` |
| → rebuilding | push, divergence at stage k | `box.ts:76-90` |
| → ready | agent `POST /api/boxes/:id/ready` `ok:true` | `src/worker/routes/box-channel.ts:73-85` |
| → destroyed (stage failed) | agent `/ready` `ok:false` → `retireBox` | `box-channel.ts:67-71`, `box.ts:189` |
| → destroyed (PR closed) | webhook `closed` → `retireBox` | `webhook-github.ts:158-163` |
| → destroyed (idle) | DO alarm with no unfinished run | `src/worker/do/pr-coordinator.ts:406-424` |
| → destroyed (reaper) | instance past `RUNNER_MAX_AGE_MINUTES` | `src/worker/runner/digitalocean.ts:142-180` |

The `→ rebuilding` transition and `retireBox` both cancel the box's unfinished
runs in the same D1 batch. That is the "latest wins" rule.

`ready` means "the last update the agent finished succeeded". It does not mean
"the last update queued has run". If two updates are queued, the box passes
through `ready` with the older vector in between. A push in that window diffs
against the older vector and over-rebuilds, which is safe.

Nothing gates dispatch on `ready`. Ordering is the PR coordinator's FIFO queue
plus the agent running stages synchronously (see [machine 11](#11-box-agent)).

### Stub provider

The stub path skips the stage diff and compares `head_sha` only
(`box.ts:47-56`).

```mermaid
stateDiagram-v2
    [*] --> ready: provisionBox (no machine)
    ready --> ready: push, same head_sha
    ready --> destroyed: push, new head_sha (retireBox, then a new box)
    ready --> destroyed: PR closed, idle alarm
```

### The stage plan feeding the box

`computeStagePlan` (`src/worker/runner/pipeline.ts:316`) produces either a
fine plan (one hash per stage in `scenetest/pipeline.json`) or a coarse plan
(one pseudo-stage `*coarse*` keyed by the commit sha). Any failure falls back
to coarse. `firstDivergentStage` (`pipeline.ts:364`) returns `0` when the
realized vector is `null` or came from a different stage list, so a
coarse ↔ fine switch always rebuilds from stage 0.

## 5. Runner instance

`runner_instances.status`, schema values
`provisioning | active | destroyed | lost`. Nothing writes `active`.

```mermaid
stateDiagram-v2
    [*] --> provisioning: provisionDroplet
    provisioning --> destroyed: reaper, DO API delete ok
    provisioning --> lost: reaper, DO API delete failed
```

- Insert: `digitalocean.ts:100-105`.
- Reaper: `digitalocean.ts:142-180`. It selects instances whose box is
  `destroyed` or whose age exceeds the cap. A `lost` instance is never
  retried, so a droplet whose delete failed keeps billing until someone
  removes it by hand.

## 6. Run

`runs.status` with `ended_at` as a one-way latch. Once `ended_at` is set,
every later writer is a no-op, because every terminal `UPDATE` carries
`WHERE ended_at IS NULL`.

```mermaid
stateDiagram-v2
    [*] --> queued: createRun
    queued --> running: run:start event (projection)
    queued --> cancelled: latest wins / retire / reaper
    running --> passed: run:end summary.failed = 0, or /complete passed
    running --> failed: run:end summary.failed > 0, or /complete failed
    running --> cancelled: latest wins / retire / reaper
    queued --> failed: /complete failed (exit ≠ 0 before run:start)
    passed --> [*]
    failed --> [*]
    cancelled --> [*]
```

| Writer | Effect | Code |
|---|---|---|
| `createRun` | insert `queued` | `src/worker/runner/create-run.ts:39-58` |
| projection, `run:start` | `running`, `started_at`, `scene_count` | `pr-coordinator.ts:501-511` |
| projection, `run:end` | `passed`/`failed` from `summary.failed` | `pr-coordinator.ts:552-564` |
| `POST /api/runs/:id/complete` | the status the agent sends | `src/worker/routes/runner-ingest.ts:36-65` |
| `ensureBox` latest wins | `cancelled` | `box.ts:80-84` |
| `retireBox` | `cancelled` | `box.ts:195-203` |
| reaper | `cancelled` | `digitalocean.ts:172-178` |

The `run:start` update also carries the `ended_at IS NULL` guard, so a late
`run:start` cannot revive a cancelled run.

Two things sit outside the machine. First, `cancelled` is written to D1
directly and never enters the event log, so the log and D1 disagree about a
cancelled run (see [gap 3](#gaps)). Second, the agent's `/complete` and the
projection's `run:end` race for the latch. Whichever lands first wins, and
only `/complete` triggers the archive and the commit status
(see [gap 2](#gaps)).

`runs.trigger` is `push` or `auto-filter` from webhooks. `manual` comes only
from the dev-only `POST /api/debug/stub-run`.

## 7. Run archive

`runs.artifact_key` is a latch: `NULL` means the run's log has not been
flushed to R2.

```mermaid
stateDiagram-v2
    [*] --> unarchived: run created
    unarchived --> archived: PR coordinator /archive (R2 put, key recorded)
    archived --> archived: /archive again (no-op)
```

Three callers request `/archive`:

1. `/complete`, when it won the `ended_at` latch (`runner-ingest.ts:50-58`).
2. The stub, after its `run:end` (`src/worker/runner/stub.ts:177-181`).
3. The cron backstop, for any terminal run with no key
   (`tick.ts:28-45`).

The projection writing `run:end` does not archive. For a real box, the
backstop is often the path that archives (up to one cron interval late).

Archiving copies the log; it does not delete it. The DO's `/reset`
(`pr-coordinator.ts:275-281`) is the only delete, and only the dev-only
`/api/debug/reset-pr-log` calls it. The comment at `pr-coordinator.ts:28`
describes a teardown reset that production never performs.

## 8. GitHub commit status

The `scenetest` context on the PR's head sha. GitHub holds the state;
`src/worker/github.ts:22-28` maps run status to commit state.

```mermaid
stateDiagram-v2
    [*] --> pending: createRun (status 'queued')
    pending --> success: /complete passed (if it won the latch)
    pending --> failure: /complete failed (if it won the latch)
    pending --> error: /complete cancelled (if it won the latch)
```

- `createRun` posts `pending`: `create-run.ts:68-76`.
- `/complete` posts the verdict: `runner-ingest.ts:62`, `reportVerdict`.
- No other path posts. The three cancel paths, the projection's `run:end`,
  and the stub all leave the status at `pending`. See [gap 2](#gaps).
- Without `GITHUB_API_TOKEN`, every post is skipped and logged.

## 9. Scene execution

`scene_executions.status`, keyed by `runId:teamIndex:name`
(`pr-coordinator.ts:153`). Written only by the PR coordinator's projection.

```mermaid
stateDiagram-v2
    [*] --> running: scene:start
    running --> passed: scene:end, any other status
    running --> failed: scene:end status 'failed'
    running --> skipped: scene:end status 'skipped'
```

- `scene:start` upsert: `pr-coordinator.ts:512-536`.
- `scene:end` update: `pr-coordinator.ts:537-551`. The mapping at line 541
  treats every status except `failed` and `skipped` as `passed`. The
  scenetest-js CLI emits `completed | failed | timeout`
  (`packages/scenes/src/types.ts:455`), so a timed-out scene lands as
  `passed` (see [gap 5](#gaps)).
- The schema lists `queued`. Nothing writes it.
- A scene in a cancelled run stays `running` forever: no `scene:end`
  arrives, and no cancel path touches this table.

## 10. PR coordinator Durable Object

One instance per PR (`idFromName('owner/name#N')`). Its state is spread over
four places, which together form one machine.

| Piece | Where | Values |
|---|---|---|
| box channel | hibernated sockets tagged `box`, `<boxId>` | none / one connected socket |
| tracked box | `storage['boxId']` | unset / a box id |
| outbound queue | `storage['q:<ts>:<rand>']` | FIFO of `update`, `dispatch`, `command` messages |
| idle alarm | `storage.setAlarm` | unarmed / armed at now + `RUNNER_IDLE_TIMEOUT_MINUTES` |
| viewers | hibernated sockets tagged `viewer`, `prv` | zero or more |
| log | SQLite `log`, `UNIQUE(run_id, seq)` | append-only rows, `id` autoincrement |

```mermaid
stateDiagram-v2
    state "No box connected" as NoBox
    state "Box connected" as Box
    [*] --> NoBox
    NoBox --> NoBox: /update, /dispatch, /command → enqueue
    NoBox --> Box: /box-connect (store boxId, arm alarm, flush queue)
    Box --> Box: /update, /dispatch, /command → send now
    Box --> Box: /box-connect again (close old socket 1012 'replaced')
    Box --> NoBox: socket drops (queue resumes)
    Box --> NoBox: /retire or idle alarm (close 1001 'box retired', clear queue, forget boxId, disarm)
    NoBox --> NoBox: /retire (clear queue)
```

- `/box-connect`: `pr-coordinator.ts:213-231`.
- `sendOrQueue` / `flushQueue`: `pr-coordinator.ts:796-818`.
- `retireBoxLocally`: `pr-coordinator.ts:440-447`.

**Idle alarm.** These events re-arm it: box connect, viewer connect, every
ingested batch, every `/update`, `/dispatch`, `/command`. When it fires:

```mermaid
stateDiagram-v2
    [*] --> unarmed
    unarmed --> armed: first activity after a box connect
    armed --> armed: any activity (pushed out one window)
    armed --> armed: fires, a run on this box has ended_at NULL
    armed --> unarmed: fires, all runs settled → box destroyed
    armed --> unarmed: fires, no tracked boxId (no-op)
```

`alarm()`: `pr-coordinator.ts:406-424`. A box that never connects has no
tracked id, so the alarm never retires it.

**Log ingest.** `ingestAndFanout` (`pr-coordinator.ts:449-480`) runs the
same steps for every batch, in order:

1. `INSERT OR IGNORE` each event on `(run_id, seq)`. Only new rows continue.
2. Fan out new rows to every viewer socket.
3. Project boundary events (`run:start`, `scene:start`, `scene:end`,
   `run:end`) into D1 (machines 6 and 9).
4. Push a home tile to the home coordinator. Progress-only batches are
   throttled to one per 2 s per run; `run:start` and `run:end` always push.

**Viewer connect.** `rehydrateArchived` folds archived runs back into the log
under their original ids, then the socket registers, then replay runs from
`sinceId` (`pr-coordinator.ts:233-258`). Registering before replay, with no
`await` between them, means a frame can arrive twice but never out of order.
The client dedupes on `id`.

## 11. Box agent

`infra/box/agent.mjs` is one Node process per droplet. Its state is in memory
and resets on restart.

```mermaid
stateDiagram-v2
    [*] --> cloning: start (systemd)
    cloning --> connecting: checkout done, local ingest listening on :4999
    connecting --> connected: ws open (attempt = 0)
    connected --> reconnecting: ws close, any other reason
    reconnecting --> connecting: after min(2^n s, 30 s)
    connected --> poweroff: ws close reason 'box retired'
    poweroff --> [*]
```

Inside `connected`, messages drive two more machines.

**Update.** `applyUpdate` (`agent.mjs:96-146`):

```mermaid
stateDiagram-v2
    [*] --> checkout: kind 'update'
    checkout --> stage_i: git fetch + checkout sha
    stage_i --> stage_i: next stage (execFileSync)
    stage_i --> reported_ready: all stages ok → POST /ready ok:true
    checkout --> reported_failed: throw → POST /ready ok:false
    stage_i --> reported_failed: throw → POST /ready ok:false
    reported_ready --> reports: run cache-miss reports (execFileSync)
    reports --> [*]
    reported_failed --> [*]
```

Stages run with `execFileSync`, which blocks the agent's event loop. That
blocking is what keeps a queued `dispatch` from starting before the stages
finish: the next socket message is only read at the first `await`, the
`/ready` POST.

**Batch.** `runBatch` (`agent.mjs:387-424`), one per `dispatch`:

```mermaid
stateDiagram-v2
    [*] --> running: kind 'dispatch' (spawn scenes command)
    running --> completed_failed: exit ≠ 0 → /complete failed
    running --> completed_verdict: exit 0, saw run:end → /complete from summary.failed
    running --> left_alone: exit 0, no run:end
```

The agent never kills a running batch. Cancelling a run in D1 does not reach
the box.

**Events.** `ingestEvents` (`agent.mjs:153-164`) keeps a per-run `seq`
high-water mark and remembers the run's `run:end`. `relayEvents`
(`agent.mjs:166-175`) appends to `<runId>.jsonl` and sends up the socket only
if it is open. If the socket is down, the event goes to the file only.

**Commands.** A `command` message with a `runId` is appended to
`<runId>.commands.jsonl` (`agent.mjs:446-451`). One without a `runId` is
dropped. No reader exists today (see [gap 4](#gaps)).

## 12. CLI run controller (scenetest-js)

`packages/scenes/src/run-controller.ts` in scenetest-js. This is what a
`run:pause`, `run:resume` or `run:stop` would steer on the box.

```mermaid
stateDiagram-v2
    [*] --> running
    running --> paused: run:pause (emits run:paused)
    paused --> running: run:resume (emits run:resumed)
    running --> stopped: run:stop
    paused --> stopped: run:stop (releases the gate)
    stopped --> [*]
```

- The runner checks `gate()` and `isStopped` before each scene
  (`packages/scenes/src/runner.ts:359-366`).
- A stop still emits `run:end`, with the partial summary and
  `cancelled: true` (`runner.ts:566-573`).
- `run:replay` is a no-op in the controller. Relaunching is the supervisor's
  job.
- The controller exists only when the CLI gets `--command-file` or
  `SCENETEST_COMMAND_FILE` (`packages/scenes/src/cli.ts:159-176`).

The CLI's event reporter (`report-url-reporter.ts`) numbers events from
`seq = 0` per process and never retries a failed POST.

## 13. Viewer stream and widget run rows

**Socket.** `createCloudPrTransport` (`src/dashboard/lib/cloudTransport.ts`)
wraps a partysocket.

```mermaid
stateDiagram-v2
    [*] --> connecting
    connecting --> connected: open
    connected --> disconnected: close (not unsubscribed)
    disconnected --> connecting: partysocket backoff (0.5–10 s), url uses current cursor
    connected --> [*]: unsubscribe
```

The cursor is the highest frame `id` applied. `decodeFrame`
(`cloudTransport.ts:72`) drops frames at or below it. Each frame's `runId`
overwrites the payload's, so the widget partitions by the cloud's run id.

**Widget run row.** The scenetest-js dashboard folds the stream into a `runs`
collection (`packages/dashboard/src/collections/projections.ts:283`):

```mermaid
stateDiagram-v2
    [*] --> running: run:start
    running --> running: run:paused / run:resumed (paused flag)
    running --> finished: run:end (cancelled flag from the event)
```

A run cancelled by the cloud has no `run:end` in the log, so its widget row
stays `running` (see [gap 3](#gaps)).

## 14. Home coordinator

Singleton `HomeCoordinator` (`src/worker/do/home-coordinator.ts`). It owns no
canonical state.

```mermaid
stateDiagram-v2
    [*] --> unloaded
    unloaded --> loading: first connect, /rollup or /refresh
    loading --> loaded: rebuild from D1 ok
    loading --> unloaded: rebuild threw
    loaded --> unloaded: eviction (memory lost)
```

- `ensureLoaded`: `home-coordinator.ts:52-61`. Concurrent callers share one
  `loading` promise.
- Each tile is last-write-wins on `updatedAt` (`applyTile`, `:103-110`). The
  browser applies the same rule (`src/dashboard/hooks/useHomeLive.ts`).
- `/refresh` removes the tile when the PR is no longer open (`:115-128`).

## 15. Onboarding checklist

Derived on every request, never stored. The add-a-project wizard polls
`GET /api/admin/repos/:owner/:name/status` (`src/worker/routes/admin.ts`).

```mermaid
stateDiagram-v2
    [*] --> registered: watched_repo row exists
    registered --> webhook_seen: any webhook_deliveries row for the repo
    webhook_seen --> pipeline_known: latest box realized real stages, or GitHub has the file
    pipeline_known --> first_run: any runs row
```

Each step is checked independently, so the steps can light up out of order.
`pipeline` reports `active` (box ran real stages), `present` (file exists,
no box yet), `absent`, or `unknown` (GitHub unreachable). The overview's
`ready` flag is `first_run` alone.

## 16. OAuth sign-in

A short-lived machine carried in a signed `oauth_state` cookie
(`src/worker/auth/github-oauth.ts`): `/auth/github/login` sets it with a
nonce and expiry; `/auth/github/callback` checks signature, expiry and nonce,
then swaps it for the session cookie and clears it. Sessions themselves are
stateless signed cookies; authorization is a lookup in `allowed_user`.

---

## How the machines interact

### First push on a PR (DigitalOcean)

```mermaid
sequenceDiagram
    participant GH as GitHub
    participant W as Worker
    participant D1
    participant DO as PrCoordinator
    participant A as Box agent
    participant CLI as scenes CLI
    GH->>W: pull_request opened
    W->>D1: prs open, webhook_deliveries
    W->>W: computeStagePlan (GitHub trees API)
    W->>D1: boxes provisioning (+ droplet or pending)
    W->>DO: /update (queued, from stage 0)
    W->>D1: runs queued
    W->>GH: commit status pending
    W->>DO: /dispatch (queued)
    Note over A: droplet boots, clones
    A->>W: /api/boxes/:id/channel
    W->>DO: /box-connect
    DO->>A: flush: update, then dispatch
    A->>A: run stages (blocking)
    A->>W: /ready ok:true
    W->>D1: boxes ready, realized_stages
    A->>CLI: spawn scenes command
    CLI->>A: POST :4999/events/:runId
    A->>DO: {kind:'events'}
    DO->>D1: runs running, scene_executions, runs passed/failed
    CLI-->>A: exit
    A->>W: /api/runs/:id/complete
    W->>D1: no-op if run:end already latched
```

### Push to a warm box where a stage diverges

1. `ensureBox` cancels the box's unfinished runs in D1 and sets the box to
   `rebuilding`.
2. `/update` reaches the agent from the first divergent stage.
3. The new run's `/dispatch` follows it in FIFO order.
4. The agent does not stop the old batch. It runs the new stages on the same
   checkout while the old batch may still be executing.

### PR closed

`retireBox` cancels runs, marks the box `destroyed`, and calls the DO's
`/retire`. The DO closes the box socket with `'box retired'`, and the agent
powers off. The next cron tick's reaper deletes the droplet and marks the
instance `destroyed`.

### Idle

The DO's alarm fires after `RUNNER_IDLE_TIMEOUT_MINUTES` with no activity.
If every run on the box has `ended_at` set, the box goes `destroyed` and the
same `'box retired'` close follows.

### Who is allowed to end a run

| Ender | Writes `ended_at` | Archives | Posts commit status | Enters the log |
|---|---|---|---|---|
| projection of `run:end` | yes | no | no | yes (the event) |
| `/complete` from the agent | yes, if first | yes, if first | yes, if first | no |
| `ensureBox` latest wins | yes | backstop | no | no |
| `retireBox` | yes | backstop | no | no |
| reaper | yes | backstop | no | no |
| stub | via its `run:end` | yes | no | yes |

---

## Gaps

These come from reading the code, not from running it against DigitalOcean.
Each names the evidence. The ones marked *likely* depend on timing I did not
reproduce.

1. **A push during pending provisioning strands the box.** The image is still
   building, so the box is `provisioning` with no droplet. A second push finds
   `realized_stages = NULL`, diverges at stage 0, and sets `rebuilding`
   (`box.ts:76-90`). `provisionPendingBoxes` selects only
   `status = 'provisioning'` (`tick.ts:58-62`), so the box never gets a
   droplet. No alarm is armed (the box never connected) and no instance
   exists for the reaper. The PR has no box until it is closed.

2. **The verdict rarely reaches GitHub; *likely*.** The CLI drains its events
   before it exits, so `run:end` usually reaches the DO before the agent's
   `/complete` reaches the worker. The projection then latches `ended_at`,
   `/complete` updates zero rows, and it skips the archive and the commit
   status (`runner-ingest.ts:50`). The status stays `pending`. The cancel
   paths never post `error`, although `github.ts:17-21` says a retired box
   should not leave `pending`. The archive still happens through the cron
   backstop.

3. **Cancellation is not in the log.** The three cancel paths write `runs`
   directly. The log gets no `run:end`, so the widget shows the run as
   `running`, and its scene rows stay `running`. This breaks the rule in
   architecture.md that every projection is a pure function of the log. One
   fix is for the coordinator to append a synthetic `run:end` with
   `cancelled: true` when it cancels.

4. **The directions path ends before the CLI.** Three breaks, any one of which
   is enough:
   - `cloudTransport.sendCommand` throws (`cloudTransport.ts:64`), so the UI
     sends nothing.
   - The agent drops commands with no `runId` (`agent.mjs:446`).
   - The agent writes `<runId>.commands.jsonl` but does not set
     `SCENETEST_COMMAND_FILE` for the batch (`agent.mjs:395-406`), so the CLI
     never builds a `RunController`.

   Commands queued while no box is connected are also flushed on the next
   connect, however stale.

5. **A timed-out scene is recorded as passed.** The projection maps any
   `scene:end` status other than `failed`/`skipped` to `passed`
   (`pr-coordinator.ts:541`). The CLI emits `timeout`. The run verdict stays
   correct (the CLI counts timeouts in `summary.failed`), but the home tile's
   `failing` count and the commit-status description undercount.

6. **A stopped run would be recorded as passed.** `run:end` carries
   `cancelled: true` after a `run:stop`. The projection reads only
   `summary.failed` (`pr-coordinator.ts:557`), and the agent's `/complete`
   does the same (`agent.mjs:417-419`). This is latent until gap 4 is fixed.

7. **Events sent while the box socket is down are lost upstream.**
   `relayEvents` writes the local `.jsonl` and returns `false`
   (`agent.mjs:166-175`). Nothing resends. The DO's comments describe
   resend dedup on `(run_id, seq)`, but no producer resends today.

8. **Batches overlap updates; reports can stall the relay; *likely*.**
   - After latest-wins, the old batch keeps running while the agent checks
     out a new sha and runs stages in the same directory.
   - Reports run with `execFileSync` after `/ready`, while the new batch is
     already running. During that time the agent's local ingest cannot answer.
     The CLI's POST times out after 5 s and is not retried, so those events
     are lost.
   - If an update fails, the queued dispatch still starts at the `/ready`
     `await`, on a box that is about to power off.

9. **Declared states that nothing writes, and dead ends.**
   - `boxes.status = 'idle'`, `runner_instances.status = 'active'`,
     `scene_executions.status = 'queued'`, and `stage_cache` rows for any
     stage other than `image` are never written.
   - `prs.next_push_filter` is read and cleared but never set.
   - If the image build fails three times, `ensureImage` throws on every tick
     and boxes wait in `provisioning` with no droplet. Nothing times them out.
   - A `lost` runner instance is never retried.

10. **The box token outlives the box for run ingest.** `verifyBoxToken`
    (`src/worker/middleware/bearer.ts:22`) joins run → box but does not check
    `boxes.status`. A retired box can still post events for its runs.
    `verifyBox` on the channel and `/ready` does check it.

11. **`seq` restarts per CLI process.** If a run id is ever relaunched (a
    future `run:replay`), the new process starts at `seq = 0` and
    `INSERT OR IGNORE` drops its events as duplicates.

12. **The DO log is never reset in production.** Only the dev debug route
    calls `/reset`. The log grows for the life of the PR. That is bounded by
    the PR, but it contradicts the teardown described at
    `pr-coordinator.ts:28`.
