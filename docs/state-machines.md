# State machines

This is our theoretical set of state machines: the ones scenetest-cloud needs,
and the parts of scenetest-js that the box drives. It describes the target
design, not every line of today's code.

> It's not quite like this right now; we're working on it in
> [#67](https://github.com/scenetest/scenetest-cloud/issues/67). Remove this
> note when #67 closes.

The principles come from [architecture.md](./architecture.md), "The log and
its projections". This page applies them to every piece of state the system
holds.

## Four kinds of state

Each piece of state belongs to exactly one kind. The kind decides who may
write it.

| Kind | What it is | Who writes it | Can it be rebuilt? |
|---|---|---|---|
| Fact | An event in the PR's log | The box, or the PR coordinator for facts it mints | No. It is the source. |
| State machine | Control-plane state the log does not hold | The one component that owns it | No |
| Projection | A pure fold of facts, or of state machines | Nobody. It is computed, and stored only as a cache. | Yes |
| Effect | A side effect fired by a transition | The transition, whoever caused it | Not applicable |

Three rules follow from the table:

1. If a value can be computed from facts or state machines, it is a
   projection. Nothing writes it directly.
2. A projection has one fold. The browser, the worker and D1 run the same
   functions from `@scenetest/dashboard/collections`.
3. An effect hangs on a projection's transition, never on one of the paths
   that cause it. Every path that ends a run therefore fires the same effects.

## Inventory

| Name | Kind | State lives in |
|---|---|---|
| [The log](#the-log) | facts | PR coordinator SQLite, R2 archive |
| [Box](#box) | state machine | D1 `boxes` |
| [Runner instance](#runner-instance) | state machine | D1 `runner_instances` |
| [Runner image build](#runner-image-build) | state machine | D1, one row per image hash |
| [Direction](#direction) | state machine | PR coordinator storage |
| [Box channel and idle alarm](#box-channel-and-idle-alarm) | state machine | PR coordinator sockets, storage and alarm |
| [Box agent](#box-agent) | state machine | agent process |
| [CLI run controller](#cli-run-controller) | state machine | scenes CLI process (scenetest-js) |
| [Pull request](#pull-request) | state machine (GitHub mirror) | D1 `prs` |
| [Webhook delivery](#webhook-delivery) | state machine | D1 `webhook_deliveries` |
| [Run](#run) | projection | D1 `runs` (cache), widget `runs` collection |
| [Scene execution](#scene-execution) | projection | D1 `scene_executions` (cache), widget `scenes` collection |
| [PR verdict](#pr-verdict) | projection | computed on read |
| [Waiting reason](#waiting-reason) | projection | computed on read |
| [Home tile](#home-tile) | projection | HomeCoordinator memory (cache) |
| [Onboarding checklist](#onboarding-checklist) | projection | computed on read |
| [Effects](#effects) | effects | GitHub, R2, HomeCoordinator, DigitalOcean |

Three things hold state but are not state machines in this sense: the viewer's
socket, the HomeCoordinator's cache-loaded flag, and the OAuth state cookie.
They are plumbing. No feature reads them.

---

## The log

The log is not a state machine. It is the ordered list of facts that the
projections fold.

- Each row is `(id, run_id, source, seq, payload)`. `id` is the PR-global
  order, minted by the PR coordinator. `(run_id, source, seq)` is unique and
  is the idempotency key.
- `source` is `box` for events the box relays, and `cloud` for facts the PR
  coordinator mints. The two never share a `seq` space. (The column name and
  shape are an open decision in #67.)
- The coordinator mints two kinds of fact:
  - **Cancellation**: the run was superseded by a newer push, or its box was
    retired. It carries a summary folded from the run's log so far.
  - **Crash**: the box reports that the batch exited without `run:end`.

  How these are spelled on the wire is an open decision in #67.
- The box keeps every event it has not seen acknowledged, and resends it on
  reconnect. A resend is a no-op, so the log is complete.
- A run's log is archived to R2 when the run becomes terminal. Archiving
  copies rows. It does not delete them.

---

## State machines

### Box

One per PR at a time. The box stores four facts, and its status is derived
from them.

| Fact | Meaning | Written when |
|---|---|---|
| `retired_at` | The decision to tear the box down | See the transitions below |
| `runner_instance_id` | A droplet backs the box | A droplet is created |
| `desired_vector` | The stage vector of the latest queued update | A push queues an update |
| `realized_vector` | The stage vector the box reported building | The agent reports `ready` |

```mermaid
stateDiagram-v2
    [*] --> pending: push, no live box
    pending --> building: droplet created
    building --> ready: agent reports realized = desired
    ready --> ready: push, no stage diverges
    ready --> building: push, a stage diverges
    building --> building: push (desired changes again)
    pending --> pending: push (desired changes, still no droplet)
    pending --> destroyed: retire
    building --> destroyed: retire
    ready --> destroyed: retire
    destroyed --> [*]
```

Derived status, checked in this order:

1. `destroyed` if `retired_at` is set.
2. `pending` if `runner_instance_id` is unset.
3. `building` if `realized_vector` differs from `desired_vector`.
4. `ready` otherwise.

Because the status is computed, a push can never move a box out of `pending`
without a droplet. The cron job provisions every box that is not retired and
has no instance.

A push diffs the new stage vector against `realized_vector`. The box then gets
an update from the first divergent stage. When a push changes the vector, the
coordinator also mints a cancellation fact for every open run on the box, and
sends each one a `run:stop`. That is the "latest wins" rule.

The box is retired when any of these happens:

- the agent reports that a stage failed
- the PR closes
- the idle alarm fires with no open run
- the instance passes the age cap

Retiring mints a cancellation fact for every open run, and closes the box
channel with `box retired`.

### Runner instance

The droplet behind a box. The box's `retired_at` is the decision. This
machine records whether the decision has been carried out.

```mermaid
stateDiagram-v2
    [*] --> alive: droplet created
    alive --> destroyed: reaper, box retired or age cap, delete ok
    alive --> lost: reaper, delete failed
    lost --> destroyed: reaper retries, delete ok
```

### Runner image build

The snapshot boxes boot from, keyed by a hash of the image inputs (toolchain
config, builder script, agent source).

```mermaid
stateDiagram-v2
    [*] --> building: first box needs this hash
    building --> snapshotting: builder droplet powered off
    building --> failed: builder vanished, or no power-off in 40 min
    snapshotting --> ready: snapshot action completed
    snapshotting --> failed: snapshot action errored
    failed --> building: next need, fewer than 3 attempts
    failed --> exhausted: 3 attempts
    ready --> [*]
```

`exhausted` stays until an operator pins `RUNNER_IMAGE` or clears the row.
Boxes waiting on it show it as their [waiting reason](#waiting-reason).

### Direction

A direction is an instruction from a viewer: `run:stop`, `run:pause`,
`run:resume` or `run:replay`. It is never a fact. Its lifecycle lives in the
PR coordinator's storage.

```mermaid
stateDiagram-v2
    [*] --> queued: viewer sends a command
    queued --> sent: box channel open
    queued --> expired: target run already terminal at flush
    sent --> enacted: matching fact appears in the log
    sent --> expired: no matching fact within the timeout
    enacted --> [*]
    expired --> [*]
```

`enacted` is detected from the log, not reported separately:

| Direction | Matching fact |
|---|---|
| `run:pause` | `run:paused` |
| `run:resume` | `run:resumed` |
| `run:stop` | `run:end` for that run |
| `run:replay` | `run:start` of the new run it created |

The UI shows `queued` and `sent` as in progress ("Stopping…"). It shows
`expired` as a failure the viewer can retry.

### Box channel and idle alarm

The PR coordinator holds at most one box socket. A new connection replaces the
old one.

```mermaid
stateDiagram-v2
    state "No box connected" as NoBox
    state "Box connected" as Box
    [*] --> NoBox
    NoBox --> NoBox: direction, update or dispatch → enqueue
    NoBox --> Box: box connects (flush the queue in order)
    Box --> Box: direction, update or dispatch → send now
    Box --> Box: box connects again (close the old socket)
    Box --> NoBox: socket drops
    Box --> NoBox: box retired (close with 'box retired', clear the queue)
```

The idle alarm is armed while the PR has a live box, from creation, not from
first connection. Every box connect, viewer connect, ingested batch and queued
message pushes it out by `RUNNER_IDLE_TIMEOUT_MINUTES`. When it fires:

- If the box has an open run (a run whose projection is not terminal), the
  alarm re-arms.
- Otherwise, the box is retired.

### Box agent

One process per droplet, the outbound end of the box channel.

```mermaid
stateDiagram-v2
    [*] --> connecting: start, local ingest listening
    connecting --> connected: socket open
    connected --> connecting: socket closed, backoff up to 30 s
    connected --> powered_off: closed with 'box retired'
    powered_off --> [*]
```

Updates and batches share one FIFO work queue. A batch never starts while an
update is running, and never starts after an update failed. Stages and reports
run asynchronously, so the local ingest always answers the CLI.

```mermaid
stateDiagram-v2
    [*] --> stages: update dequeued
    stages --> reported_ready: every stage passed
    stages --> reported_failed: a stage failed (box will be retired)
    reported_ready --> reports: run cache-miss reports
    reports --> [*]
    reported_failed --> [*]
```

```mermaid
stateDiagram-v2
    [*] --> running: dispatch dequeued, scenes command spawned
    running --> stopping: run:stop received (written to the CLI's command file)
    running --> exited: process exits
    stopping --> exited: process exits
    stopping --> exited: grace period over, process killed
    exited --> [*]
```

On `exited`, the agent reports a crash fact if the run's log has no `run:end`.
Otherwise it reports nothing. The verdict is the run projection's job.

### CLI run controller

Lives in the scenetest-js scenes CLI. It exists when the agent passes
`SCENETEST_COMMAND_FILE`, which it does for every batch.

```mermaid
stateDiagram-v2
    [*] --> running
    running --> paused: run:pause (emits run:paused)
    paused --> running: run:resume (emits run:resumed)
    running --> stopped: run:stop
    paused --> stopped: run:stop
    stopped --> [*]
```

The runner checks the controller before each scene. A stop still emits
`run:end`, with the partial summary and `cancelled: true`.

### Pull request

Mirrors GitHub. Pushes and closes arrive by webhook.

```mermaid
stateDiagram-v2
    [*] --> open: opened
    open --> open: synchronize (new head commit, new run)
    open --> closed: closed or merged (box retired)
    closed --> open: reopened (new run)
```

### Webhook delivery

One row per GitHub delivery id, for idempotency.

```mermaid
stateDiagram-v2
    [*] --> received: new delivery id
    received --> handled: handler succeeded (result recorded)
    received --> failed: handler threw
    failed --> received: GitHub redelivers the same id
    handled --> handled: GitHub redelivers (acknowledged, no work)
```

---

## Projections

Each projection below is one fold. The widget runs it over live events, and
the worker runs the same function over stored ones.

### Run

Folded from the run's facts in log order.

```mermaid
stateDiagram-v2
    [*] --> queued: run dispatched (no facts yet)
    queued --> running: run:start
    running --> running: run:paused / run:resumed (paused flag)
    queued --> cancelled: cancellation fact
    running --> cancelled: run:end with cancelled, or cancellation fact
    running --> failed: run:end with failed > 0, or crash fact
    queued --> failed: crash fact
    running --> passed: run:end with failed = 0
    passed --> [*]
    failed --> [*]
    cancelled --> [*]
```

The first terminal fact wins. Later terminal facts for the same run are
ignored, which is what lets the coordinator's cancellation and the box's own
`run:end` both reach the log without conflict.

The `runs` row in D1 is created at dispatch, so the run exists while it is
`queued`. Everything after that is this fold, cached.

### Scene execution

Keyed by run, team and scene name. Folded from `scene:start` and `scene:end`.

```mermaid
stateDiagram-v2
    [*] --> running: scene:start
    running --> passed: scene:end completed
    running --> skipped: scene:end skipped
    running --> failed: scene:end, any other status
    running --> interrupted: the run became terminal first
```

`failed` covers every status the CLI reports that is not `completed` or
`skipped`, including `timeout`.

### PR verdict

What scenetest thinks of the PR's head commit. Folded from the latest run
created for the PR, in creation order.

| Latest run | Verdict |
|---|---|
| none | `none` |
| `queued` or `running` | `pending` |
| `passed` | `passed` |
| `failed` | `failed` |
| `cancelled` | `stopped` |

A run cancelled because a newer push superseded it is never the latest run,
so it never decides the verdict. The home tile, the overview and the commit
status all read this one projection.

### Waiting reason

Why a `queued` run has not started. Folded from its box and the image build.

| Condition | Reason |
|---|---|
| box `pending`, image `building` or `snapshotting` | Building the runner image |
| box `pending`, image `exhausted` | Runner image failed; needs an operator |
| box `pending`, image `ready` | Creating the droplet |
| box `building`, box never connected | Droplet is booting |
| box `building`, box connected | Running pipeline stages |
| box `ready` | Starting the scenes command |

### Home tile

One tile per open PR: its [PR verdict](#pr-verdict), plus progress from the
latest run. Progress is settled scenes over the run's `sceneCount`, computed
in one place. The HomeCoordinator holds tiles as a last-write-wins cache and
rebuilds them from D1 after eviction.

### Onboarding checklist

Four independent checks, computed on read for the add-a-project wizard:

1. The repo is registered.
2. A webhook delivery arrived for it.
3. A pipeline is in use: the latest box realized real stages, or GitHub has
   the file.
4. A run exists.

---

## Effects

| Effect | Fires on | Idempotent because |
|---|---|---|
| Commit status `pending` | Run created | GitHub keeps the last status per context |
| Commit status `success`, `failure` or `error` | Run becomes terminal | Same |
| Archive the run's log to R2 | Run becomes terminal | `artifact_key` is set once; the cron backstop retries |
| Home rollup | Run or scene projection changes (progress throttled to 2 s) | Last write wins on `updatedAt` |
| Delete the droplet | Box retired | Runner instance records `destroyed` or `lost` |

A cancelled run's commit status is `error`, so a superseded run never leaves
`pending` on its commit.

---

## How they interact

### A push makes a stage diverge

1. The webhook updates the [pull request](#pull-request) and computes the new
   stage vector.
2. For each open run on the box, the coordinator mints a cancellation fact
   and queues a `run:stop` [direction](#direction).
3. The box's `desired_vector` changes, so it derives `building`. The
   coordinator queues an update from the first divergent stage.
4. The coordinator records the new run and queues its dispatch behind the
   update.
5. The agent stops the old batch, runs the stages, reports `ready`, then
   starts the new batch.
6. The old runs' terminal transition fires `error` commit statuses and their
   archives. The new run's facts drive the [PR verdict](#pr-verdict).

### A viewer stops a run

1. The viewer sends `run:stop`. The direction is `queued`, then `sent`.
2. The agent writes it to the CLI's command file. The run controller stops
   at the next scene boundary.
3. The CLI emits `run:end` with `cancelled: true`. The direction becomes
   `enacted`. The run becomes `cancelled`, and its effects fire.

### The scenes command crashes

1. The process exits with no `run:end` in the run's log.
2. The agent reports it. The coordinator mints a crash fact.
3. The run becomes `failed`, and its effects fire.

### The PR goes quiet

1. No activity for `RUNNER_IDLE_TIMEOUT_MINUTES`, and no open run.
2. The idle alarm retires the box. The agent powers off.
3. The reaper deletes the droplet on its next pass.
