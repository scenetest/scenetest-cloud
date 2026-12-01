#!/usr/bin/env node
// The box agent: the droplet-side counterpart of the PR coordinator's box
// channel. Baked into the runner image at /opt/scenetest/agent.mjs and
// started by the scenetest-runner systemd unit after provision user_data
// writes /etc/scenetest/run.env.
//
// Responsibilities (see docs/runner-provisioning.md):
//   1. Clone SCENETEST_REPO at SCENETEST_HEAD_SHA, then hold one outbound
//      WebSocket to SCENETEST_INGEST_URL/api/boxes/:id/channel (reconnect
//      with backoff).
//   2. On {kind:'update'}: checkout the sha, run the pipeline stages, report
//      the realized vector via /ready (failure retires the box). The update
//      also carries the pipeline's scenes command.
//   3. On {kind:'dispatch'}: run the scenes command with the batch's env
//      (incl. SCENETEST_REPORT_URL → the local ingest). The scenes CLI POSTs
//      its event batches there; a run:end event settles the verdict, and a
//      non-zero exit is the failed backstop.
//   4. Relay events: the local HTTP ingest on 127.0.0.1:4999 accepts the
//      scenes CLI's report body (POST /events/:runId, the same
//      {events:[{seq,payload}]} shape as the cloud ingest); envelopes go up
//      the socket and into runs/<runId>.jsonl (debug trail + future R2
//      artifact).
//   5. On {kind:'command'}: append to runs/<runId>.commands.jsonl where the
//      scenes command can consume it. (v0 — a richer hand-off to the CLI
//      comes with the receiver-core integration.)
//   6. Power off when the channel closes with "box retired".
//   7. Ship its own log lines, every repo command's output, and the journal
//      of the units in SCENETEST_LOG_UNITS up the channel as {kind:'log'}.
//
// Privilege split (docs/threat-model.md): the agent runs as root and holds
// the bearer token. Every repo-supplied command — git operations on the
// checkout, pipeline stages, the scenes command — runs as SCENETEST_RUN_AS
// with commandEnv()'s allowlisted environment, in a checkout that user owns.
// The agent's own files (run logs, command files) live in WORK_DIR, which
// that user can read but not write.
//
// Zero dependencies: node >= 22 builtins only (global WebSocket included).
// Test hooks: SCENETEST_SKIP_CHECKOUT=1 skips clone/setup,
// SCENETEST_NO_POWEROFF=1 logs instead of powering off.

import { spawn, execFileSync } from 'node:child_process'
import { appendFileSync, chownSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { createServer } from 'node:http'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { format } from 'node:util'
import { gzipSync } from 'node:zlib'

const AGENT_PATH = fileURLToPath(import.meta.url)

// ---------- pure helpers (exported for tests) ---------------------------------

// Run ids name files in WORK_DIR, and the local ingest takes them from a URL
// any repo command can POST to: nothing that can climb out of the directory.
export function isSafeRunId(runId) {
  return typeof runId === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(runId)
}

const INHERITED_ENV = ['PATH', 'LANG', 'LC_ALL', 'TZ', 'TERM', 'DOCKER_HOST']
const DEFAULT_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'

// The complete environment a repo command sees: a few locale/path keys from
// the agent's own environment, the identity of the user it runs as, and the
// caller's extras. Nothing else from agentEnv crosses over — the agent's
// environment carries the bearer token (systemd loads run.env into it).
export function commandEnv(agentEnv, identity, extra = {}) {
  const out = {}
  for (const k of INHERITED_ENV) if (agentEnv[k] !== undefined) out[k] = agentEnv[k]
  out.PATH ??= DEFAULT_PATH
  if (identity) {
    out.HOME = identity.home
    out.USER = identity.name
    out.LOGNAME = identity.name
  } else {
    for (const k of ['HOME', 'USER', 'LOGNAME']) if (agentEnv[k] !== undefined) out[k] = agentEnv[k]
  }
  return { ...out, ...extra }
}

// ---------- configuration ------------------------------------------------------

let BOX_ID, REPO, HEAD_SHA, BASE_SHA, BASE_REF, INGEST_URL, TOKEN, WORK_DIR, LOCAL_PORT, AUTH
// The sha the checkout is at: HEAD_SHA at boot, then each update's headSha.
let currentSha
// { name, uid, gid, home } of SCENETEST_RUN_AS, or null to run repo
// commands as the agent's own user (only allowed when that isn't root).
let runAs = null

function loadConfig() {
  const env = (k, fallback) => {
    const v = process.env[k] ?? fallback
    if (v === undefined) {
      console.error(`agent: missing required env ${k}`)
      process.exit(1)
    }
    return v
  }
  BOX_ID = env('SCENETEST_BOX_ID')
  REPO = env('SCENETEST_REPO')
  HEAD_SHA = env('SCENETEST_HEAD_SHA')
  BASE_SHA = env('SCENETEST_BASE_SHA', '')
  BASE_REF = env('SCENETEST_BASE_REF', '')
  currentSha = HEAD_SHA
  INGEST_URL = env('SCENETEST_INGEST_URL').replace(/\/+$/, '')
  TOKEN = env('SCENETEST_BEARER_TOKEN')
  WORK_DIR = env('SCENETEST_WORK_DIR', '/opt/scenetest/work')
  LOCAL_PORT = Number(env('SCENETEST_LOCAL_PORT', '4999'))
  AUTH = { authorization: `Bearer ${TOKEN}` }

  const name = process.env.SCENETEST_RUN_AS
  if (name) {
    runAs = lookupUser(name)
  } else if (process.getuid?.() === 0) {
    console.error('agent: refusing to run repo commands as root; set SCENETEST_RUN_AS')
    process.exit(1)
  }
}

function lookupUser(name) {
  const line = execFileSync('getent', ['passwd', name], { encoding: 'utf8' }).trim()
  const [, , uid, gid, , home] = line.split(':')
  return { name, uid: Number(uid), gid: Number(gid), home }
}

// ---------- log shipping ------------------------------------------------------

// Holds log lines until the channel takes them, within bounds repo output
// can't push past. Each shipped line is a row write in the PR's coordinator,
// so repo output passes a token bucket (`ratePerSec` sustained, `burst` at
// once); the agent's own lines skip it, so a flood can't hide the agent's
// errors. Lines over the limit stay in the journal only. drain() splits the
// buffer into channel messages of at most `messageBytes` of lines each.
export class LogShipper {
  constructor({
    now = Date.now,
    bufferMax = 5000,
    lineMax = 4096,
    ratePerSec = 200,
    burst = 2000,
    messageBytes = 256 * 1024,
    batchMax = 500,
  } = {}) {
    Object.assign(this, { now, bufferMax, lineMax, ratePerSec, burst, messageBytes, batchMax })
    this.buffer = [] // { ts, source, line }, oldest first
    this.tokens = burst
    this.refilledAt = now()
    this.overRate = 0
    this.overflowed = 0
  }

  ship(source, line) {
    const ts = this.now()
    if (source !== 'agent') {
      this.tokens = Math.min(this.burst, this.tokens + ((ts - this.refilledAt) / 1000) * this.ratePerSec)
      this.refilledAt = ts
      if (this.tokens < 1) {
        this.overRate++
        return
      }
      this.tokens--
    }
    if (this.buffer.length >= this.bufferMax) {
      this.buffer.shift()
      this.overflowed++
    }
    const clamped = line.length > this.lineMax ? `${line.slice(0, this.lineMax)}…` : line
    this.buffer.push({ ts, source, line: clamped })
  }

  // Empties the buffer into batches of lines, one channel message each.
  drain() {
    const ts = this.now()
    if (this.overRate > 0) {
      this.buffer.unshift({ ts, source: 'agent', line: `log rate limit: ${this.overRate} line(s) not shipped; the box's journal has them` })
      this.overRate = 0
    }
    if (this.overflowed > 0) {
      this.buffer.unshift({ ts, source: 'agent', line: `log buffer full: dropped ${this.overflowed} older line(s)` })
      this.overflowed = 0
    }
    const batches = []
    while (this.buffer.length > 0) {
      const batch = []
      let bytes = 0
      while (this.buffer.length > 0 && batch.length < this.batchMax) {
        const next = this.buffer[0]
        // JSON escaping can grow a line; 2x plus the envelope keys bounds it.
        const size = 2 * Buffer.byteLength(next.line) + Buffer.byteLength(next.source) + 64
        if (batch.length > 0 && bytes + size > this.messageBytes) break
        batch.push(this.buffer.shift())
        bytes += size
      }
      batches.push(batch)
    }
    return batches
  }
}

const shipper = new LogShipper()

// The cloud closes the socket on a message over 32 MiB, and everything queued
// on it is lost with it. FRAME_MAX keeps every frame well under that; the
// caps below keep report output and local-ingest bodies under FRAME_MAX.
const FRAME_MAX = 8 * 1024 * 1024
const REPORT_OUTPUT_MAX = 4 * 1024 * 1024
const INGEST_BODY_MAX = 4 * 1024 * 1024

// The one way a message goes up the channel. Refuses a frame over FRAME_MAX
// (logged, not sent) rather than lose the socket to it.
function sendFrame(message) {
  if (ws?.readyState !== WebSocket.OPEN) return false
  const frame = JSON.stringify(message)
  const bytes = Buffer.byteLength(frame)
  if (bytes > FRAME_MAX) {
    log(`not sending a ${message.kind} message of ${bytes} bytes; the limit is ${FRAME_MAX}`)
    return false
  }
  ws.send(frame)
  return true
}

function shipLine(source, line) {
  shipper.ship(source, line)
}

function flushLog() {
  if (ws?.readyState !== WebSocket.OPEN) return
  for (const lines of shipper.drain()) sendFrame({ kind: 'log', lines })
}

const log = (...args) => {
  const line = format(...args)
  console.log(new Date().toISOString(), line)
  shipLine('agent', line)
}

// Ship a child's output line by line under `source`, copying it to `out`
// (the agent's stdout/stderr, so the journal keeps it too) when given.
function pipeLines(stream, out, source) {
  let partial = ''
  stream.setEncoding('utf8')
  stream.on('data', (chunk) => {
    out?.write(chunk)
    const lines = (partial + chunk).split('\n')
    partial = lines.pop()
    for (const line of lines) shipLine(source, line)
  })
  stream.on('end', () => {
    if (partial) shipLine(source, partial)
  })
}

// Ship the journal of other units on the box (the run user's rootless
// Docker), from the start of this boot: their failures happen before and
// outside the agent.
function tailUnits(units) {
  for (const unit of units) {
    const child = spawn('journalctl', ['--follow', '--boot', '--output=cat', '--no-pager', '--unit', unit], {
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    pipeLines(child.stdout, null, `unit:${unit}`)
    child.on('error', (err) => log(`journal tail for ${unit} failed: ${err.message}`))
    child.on('exit', (code) => log(`journal tail for ${unit} exited ${code}`))
  }
}

// ---------- running repo commands ----------------------------------------------

// spawn options that run a child as the repo-command user.
// Setting uid/gid makes libuv call setgroups(0) first, so the child gets no
// supplementary groups: adding that user to a group (docker, sudo, ...) has
// no effect on repo commands.
function asRunUser(extraEnv = {}) {
  return {
    env: commandEnv(process.env, runAs, { ...boxEnv(), ...extraEnv }),
    ...(runAs ? { uid: runAs.uid, gid: runAs.gid } : {}),
  }
}

// What a repo command may know about the box and the commit. Not secret.
function boxEnv() {
  return {
    SCENETEST_BOX_ID: BOX_ID,
    SCENETEST_REPO: REPO,
    SCENETEST_HEAD_SHA: currentSha,
    SCENETEST_BASE_SHA: BASE_SHA,
    SCENETEST_BASE_REF: BASE_REF,
  }
}

// Run a repo command to completion as the run user, shipping its output.
// Resolves on the process's exit, not on its output closing: a stage that
// starts a background server leaves the pipes open for the box's lifetime.
function runRepo(file, args, { source, env, ...opts } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'], ...asRunUser(env), ...opts })
    pipeLines(child.stdout, process.stdout, source ?? file)
    pipeLines(child.stderr, process.stderr, source ?? file)
    child.on('error', reject)
    child.on('exit', (code, signal) => {
      if (code === 0) resolve()
      else reject(new Error(`${source ?? file} exited ${signal ?? code}`))
    })
  })
}

// Run a repo command as the run user and collect its stdout and exit code.
// Past maxBytes, stdout is no longer kept and `overflow` is true. stderr is shipped like runRepo's
// output. Settles once the process has exited and its stdout has ended, or
// 5 s after exit if a background child still holds stdout open.
function captureRepo(file, args, { source, maxBytes = REPORT_OUTPUT_MAX, ...opts } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'], ...asRunUser(), ...opts })
    const chunks = []
    let bytes = 0
    let overflow = false
    let exitCode = null
    let ended = false
    let settled = false
    const settle = () => {
      if (settled) return
      settled = true
      resolve({ stdout: overflow ? '' : Buffer.concat(chunks).toString('utf8'), code: exitCode, overflow, bytes })
    }
    child.stdout.on('data', (c) => {
      bytes += c.length
      if (overflow) return
      if (bytes > maxBytes) {
        overflow = true
        chunks.length = 0
        return
      }
      chunks.push(c)
    })
    child.stdout.on('end', () => {
      ended = true
      if (exitCode !== null) settle()
    })
    pipeLines(child.stderr, process.stderr, source ?? file)
    child.on('error', reject)
    child.on('exit', (code, signal) => {
      exitCode = code ?? (signal ? 1 : 0)
      if (ended) settle()
      else setTimeout(settle, 5000)
    })
  })
}

// The cloud metadata endpoint serves this droplet's user_data, which carries
// the bearer token in plaintext. Reject the repo-command user's traffic to
// all of link-local before any repo command runs; if the rule can't be
// installed, the agent exits rather than run commands without it.
function blockMetadata() {
  const rule = ['OUTPUT', '-d', '169.254.0.0/16', '-m', 'owner', '--uid-owner', String(runAs.uid), '-j', 'REJECT']
  try {
    execFileSync('iptables', ['-w', '-C', ...rule], { stdio: 'ignore' })
  } catch {
    execFileSync('iptables', ['-w', '-I', ...rule])
  }
  log(`blocked link-local (metadata) for uid ${runAs.uid}`)
}

let ws = null
let currentScenes = null // from the latest pipeline update
let currentVector = {} // stage -> input_hash, from the latest pipeline update (#25)
const seqByRun = new Map()
const runEndByRun = new Map() // runId -> run:end payload (settles the verdict)

// ---------- checkout + project setup -----------------------------------------

// The checkout directory, owned by the repo-command user. Created empty in
// test mode (SCENETEST_SKIP_CHECKOUT=1) so commands still get a cwd of their own.
async function prepareRepoDir(dir) {
  const fresh = !existsSync(dir)
  if (fresh) {
    mkdirSync(dir)
    if (runAs) chownSync(dir, runAs.uid, runAs.gid)
  }
  if (fresh && process.env.SCENETEST_SKIP_CHECKOUT !== '1') {
    log(`cloning ${REPO} @ ${HEAD_SHA}`)
    // Public repos only for now (docs/runner-provisioning.md tracks the
    // credential question). Fetch the single sha, shallow. Project setup
    // arrives as pipeline stages in an 'update' message (the default
    // pipeline's stage runs scenetest/box-setup.sh, so hook-era repos behave
    // the same).
    await runRepo('git', ['init', '-q', dir])
    await runRepo('git', ['-C', dir, 'remote', 'add', 'origin', `https://github.com/${REPO}.git`])
    await checkoutSha(dir, HEAD_SHA)
  }
  return dir
}

// Move the checkout to a new sha (warm-box pipeline update). Runs as the
// repo-command user like everything else touching the checkout: earlier
// stages could have written .git/config (core.fsmonitor, hooks), and git
// executes what it finds there.
async function checkoutSha(repoDir, sha) {
  await runRepo('git', ['-C', repoDir, 'fetch', '-q', '--depth', '1', 'origin', sha])
  await runRepo('git', ['-C', repoDir, 'checkout', '-q', 'FETCH_HEAD'])
}

// ---------- pipeline updates --------------------------------------------------

// { kind: 'update', update: { headSha, vector, stages: [{name, run}] } }:
// checkout the sha, run the stages in order, and report the realized vector
// back through /api/boxes/:id/ready. The vector is computed worker-side; the
// agent just echoes it after the work succeeds. A failed stage reports
// ok:false — the worker retires this box and the next push starts fresh.
async function applyUpdate(update, repoDir) {
  const { headSha, vector, stages, scenes } = update ?? {}
  if (typeof scenes === 'string') currentScenes = scenes
  if (vector && typeof vector === 'object') currentVector = vector
  if (!Array.isArray(stages)) return
  log(`update: ${stages.length} stage(s) at ${headSha}`)
  let current = 'checkout'
  try {
    if (headSha && process.env.SCENETEST_SKIP_CHECKOUT !== '1') {
      await checkoutSha(repoDir, headSha)
    }
    if (headSha) currentSha = headSha
    for (const stage of stages) {
      current = stage.name
      if (!stage.run) continue
      log(`stage ${stage.name}: ${stage.run}`)
      // The stage owns whether it emits reports (#25): static-analysis stages
      // (lint/typecheck/bundle) POST report items to SCENETEST_REPORT_URL, the
      // agent's local /reports ingest, which tags them with the ambient stage
      // and its input hash (currentVector) and relays them upstream.
      await runRepo('bash', ['-c', stage.run], {
        cwd: repoDir,
        source: `stage:${stage.name}`,
        env: {
          SCENETEST_STAGE: stage.name,
          SCENETEST_STAGE_HASH: (vector ?? {})[stage.name] ?? '',
          SCENETEST_REPORT_URL: `http://127.0.0.1:${LOCAL_PORT}/reports/${encodeURIComponent(stage.name)}`,
        },
      })
    }
    await fetch(`${INGEST_URL}/api/boxes/${BOX_ID}/ready`, {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ ok: true, realized: vector ?? null, head_sha: headSha ?? null }),
    })
    log('update complete; reported ready')
    // Static-analysis reports (#25) run after the box is ready — best-effort, so
    // a report failure never blocks runs. Each ships its raw output up; the
    // worker parses it. Only cache-miss reports are sent (the worker filtered).
    if (Array.isArray(update?.reports)) {
      for (const r of update.reports) await runReport(r, repoDir)
    }
  } catch (err) {
    log(`update failed at stage '${current}': ${err.message}`)
    await fetch(`${INGEST_URL}/api/boxes/${BOX_ID}/ready`, {
      method: 'POST',
      headers: { ...AUTH, 'content-type': 'application/json' },
      body: JSON.stringify({ ok: false, failed_stage: current }),
    }).catch(() => {})
  }
}

// ---------- event relay -------------------------------------------------------

// Assign sequence numbers (preserving any the caller provided), note any
// run:end (it settles the batch's verdict), and relay. The only event entry
// point now — the scenes CLI POSTs its batches here via --report-url.
function ingestEvents(runId, rawEvents) {
  let seq = seqByRun.get(runId) ?? 0
  const numbered = rawEvents.map((e) =>
    typeof e.seq === 'number' ? ((seq = Math.max(seq, e.seq)), e) : { seq: ++seq, payload: e.payload ?? e },
  )
  seqByRun.set(runId, seq)
  for (const e of numbered) {
    const p = e.payload ?? e
    if (p && p.type === 'run:end') runEndByRun.set(runId, p)
  }
  return relayEvents(runId, numbered)
}

function relayEvents(runId, events) {
  for (const e of events) {
    appendFileSync(join(WORK_DIR, `${runId}.jsonl`), JSON.stringify(e.payload ?? e) + '\n')
  }
  return sendFrame({ kind: 'events', runId, events })
}

// Relay a stage's report batch upstream (#25). Stage-scoped, not run-scoped:
// keyed by the stage's input hash from the agent's own vector. Never take a
// hash from the request: the overview_* tables are global and keyed only by
// (stage, hash), so a chosen hash would let one repo's stage write reports
// another repo's PR page shows. A stage outside the vector relays nothing.
function relayReport(stage, reports) {
  const inputHash = currentVector[stage] ?? ''
  appendFileSync(join(WORK_DIR, `reports.jsonl`), JSON.stringify({ stage, inputHash, reports }) + '\n')
  return inputHash ? sendFrame({ kind: 'report', stage, inputHash, reports }) : false
}

// Ship a report's raw output up the channel (#25). The worker parses it with
// the type's adapter — the box stays format-agnostic. `root` lets the worker
// relativize file paths so an issue's identity is stable across base/head.
function relayReportRaw(name, type, inputHash, raw, root, tool, exitCode) {
  appendFileSync(join(WORK_DIR, `reports.jsonl`), JSON.stringify({ name, type, inputHash, exitCode }) + '\n')
  return inputHash ? sendFrame({ kind: 'report-raw', name, type, inputHash, raw, root, tool, exitCode }) : false
}

// Run one report from the update's plan. Builtin `loc` is pure IO (walk +
// count); tool reports run their command and capture stdout. Either way the
// agent only collects raw output and relays it — the worker owns parsing.
async function runReport(item, cwd) {
  if (!item || typeof item.name !== 'string' || typeof item.inputHash !== 'string') return
  const source = `report:${item.name}`
  try {
    if (item.type === 'loc' || item.type === 'bundle') {
      // The builtin collectors read files the repo's stages built, so they run
      // as the run user too (agent.mjs --collect), never in the root agent.
      const spec = item.type === 'loc'
        ? { type: 'loc', cwd, watch: item.watch ?? [], exclude: item.exclude ?? [] }
        : { type: 'bundle', cwd, dist: item.dist || 'dist' }
      const { stdout, code, overflow, bytes } = await captureRepo(process.execPath, [AGENT_PATH, '--collect', JSON.stringify(spec)], { cwd, source })
      if (overflow) return logOversizeReport(item.name, bytes)
      if (code !== 0) throw new Error(`collector exited ${code}`)
      relayReportRaw(item.name, item.type, item.inputHash, stdout, cwd, undefined, 0)
      return
    }
    if (typeof item.run !== 'string') return
    // Linters exit non-zero when they find problems — that's not a failure,
    // the findings are on stdout. Capture them and pass the code along.
    const { stdout, code, overflow, bytes } = await captureRepo('bash', ['-c', item.run], { cwd, source })
    if (overflow) return logOversizeReport(item.name, bytes)
    relayReportRaw(item.name, item.type, item.inputHash, stdout, cwd, item.tool, code)
  } catch (err) {
    log(`report ${item.name} failed: ${err.message}`)
  }
}

// A report's output over REPORT_OUTPUT_MAX isn't shipped: cut short, it
// wouldn't parse, and whole, it could close the channel.
function logOversizeReport(name, bytes) {
  log(`report ${name} not shipped: its output was ${bytes} bytes, over the ${REPORT_OUTPUT_MAX}-byte limit`)
}

// `node agent.mjs --collect <spec>`: run one builtin collector and print its
// JSON. runReport starts this as the run user.
function runCollector(spec) {
  const out = spec.type === 'loc'
    ? collectLoc(spec.cwd, spec.watch, spec.exclude)
    : collectBundle(spec.cwd, spec.dist)
  process.stdout.write(JSON.stringify(out))
}

// Minimal glob match, mirroring the worker's globToRegExp: '**' crosses
// directories, '*' stays in a segment. Kept tiny and dependency-free.
function globToRe(glob) {
  let out = '^'
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === '*') {
      if (glob[i + 1] === '*') {
        out += '.*'
        i++
        if (glob[i + 1] === '/') i++
        if (glob[i] === '/') out += '/?'
      } else out += '[^/]*'
    } else if ('\\^$.|?+()[]{}'.includes(c)) out += '\\' + c
    else out += c
  }
  return new RegExp(out + '$')
}

// Walk `cwd`, count lines of every file matching a `watch` glob and no `exclude`
// glob. Skips the usual heavy dirs so a repo's node_modules never gets counted.
function collectLoc(cwd, watch, exclude) {
  const inc = watch.map(globToRe)
  const exc = exclude.map(globToRe)
  const files = []
  const skip = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'coverage'])
  const walk = (dir) => {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (e.name.startsWith('.') && e.name !== '.') {
        if (skip.has(e.name)) continue
      }
      const abs = join(dir, e.name)
      if (e.isDirectory()) {
        if (skip.has(e.name)) continue
        walk(abs)
        continue
      }
      if (!e.isFile()) continue
      const rel = relative(cwd, abs)
      if (!inc.some((g) => g.test(rel))) continue
      if (exc.some((g) => g.test(rel))) continue
      try {
        const text = readFileSync(abs, 'utf8')
        const lines = text.length === 0 ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
        files.push({ path: rel, lines })
      } catch { /* unreadable/binary — skip */ }
    }
  }
  walk(cwd)
  return { files }
}

// Measure the eager-load JS of a built dist dir: the entry chunk plus every
// modulepreload chunk listed in index.html (what a first paint downloads), each
// with raw + gzipped size. Classify index vs vendor chunks and strip Vite's
// 8-char content hash for a stable logical name. Mirrors the reference CI's
// measure(); the worker's bundle adapter turns this into metrics.
function collectBundle(cwd, dist) {
  const dir = join(cwd, dist)
  let html
  try { html = readFileSync(join(dir, 'index.html'), 'utf8') } catch { return { eagerRaw: 0, eagerGz: 0, chunks: [] } }
  const refs = [...new Set([...html.matchAll(/assets\/[A-Za-z0-9._-]+\.js/g)].map((m) => m[0]))]
  let eagerRaw = 0
  let eagerGz = 0
  const chunks = []
  for (const rel of refs) {
    let buf
    try { buf = readFileSync(join(dir, rel)) } catch { continue }
    const raw = buf.length
    const gz = gzipSync(buf).length
    eagerRaw += raw
    eagerGz += gz
    const name = rel.slice('assets/'.length)
    if (name.includes('-vendor-')) {
      chunks.push({ logical: name.replace(/-[A-Za-z0-9_-]{8}\.js$/, ''), kind: 'vendor', raw, gz })
    } else if (name.startsWith('index-')) {
      chunks.push({ logical: 'index', kind: 'index', raw, gz })
    } else {
      chunks.push({ logical: name.replace(/-[A-Za-z0-9_-]{8}\.js$/, ''), kind: 'other', raw, gz })
    }
  }
  return { eagerRaw, eagerGz, chunks }
}

// Local ingest: same body shape as the cloud's POST /api/events/:runId, so
// the scenes CLI on this box reports as if to the dev middleware. Events the
// caller didn't number get box-assigned sequence numbers.
function startLocalIngest() {
  const server = createServer((req, res) => {
    const eventsMatch = /^\/events\/([^/]+)$/.exec(req.url ?? '')
    const reportsMatch = /^\/reports\/([^/]+)$/.exec(req.url ?? '')
    if (req.method !== 'POST' || (!eventsMatch && !reportsMatch)) {
      res.writeHead(404).end()
      return
    }
    // A malformed %-escape throws, and a throw here would take the agent down.
    let key
    try {
      key = decodeURIComponent((eventsMatch ?? reportsMatch)[1])
    } catch {
      key = null
    }
    if (eventsMatch ? !isSafeRunId(key) : key === null) {
      res.writeHead(400).end(eventsMatch ? 'bad run id' : 'bad stage')
      return
    }
    let body = ''
    let received = 0
    let tooLarge = false
    req.on('data', (c) => {
      if (tooLarge) return
      received += c.length
      body += c
      if (received > INGEST_BODY_MAX) {
        tooLarge = true
        body = ''
      }
    })
    req.on('end', () => {
      if (tooLarge) {
        res.writeHead(413).end(`body over ${INGEST_BODY_MAX} bytes`)
        return
      }
      let parsed
      try {
        parsed = JSON.parse(body)
      } catch {
        res.writeHead(400).end('bad json')
        return
      }
      // Static-analysis report batch from a build stage (#25): POST /reports/:stage
      // with { reports: ReportItem[] }. The agent tags it with the stage's input
      // hash from the latest update vector and relays it upstream.
      if (reportsMatch) {
        const stage = key
        const reports = parsed.reports
        if (!Array.isArray(reports) || reports.length === 0) {
          res.writeHead(400).end('no reports')
          return
        }
        const sent = relayReport(stage, reports)
        res.writeHead(202, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, relayed: sent, count: reports.length }))
        return
      }
      const runId = key
      const events = parsed.events
      if (!Array.isArray(events) || events.length === 0) {
        res.writeHead(400).end('no events')
        return
      }
      const sent = ingestEvents(runId, events)
      res.writeHead(202, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, relayed: sent, count: events.length }))
    })
  })
  server.listen(LOCAL_PORT, '127.0.0.1', () => log(`local ingest on 127.0.0.1:${LOCAL_PORT}`))
}

// ---------- batch execution ---------------------------------------------------

async function completeRun(runId, status) {
  await fetch(`${INGEST_URL}/api/runs/${runId}/complete`, {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json' },
    body: JSON.stringify({ status }),
  }).catch((err) => log(`complete(${runId}) failed:`, err.message))
}

// The scenes command comes from the pipeline file via the latest update
// (default: the legacy box-run.sh hook). The scenes CLI streams its events
// to SCENETEST_REPORT_URL (@scenetest/scenes >=0.15 --report-url), which
// points at this agent's local ingest; a run:end event settles the
// verdict, so the command never has to call /complete itself.
function runBatch(run, repoDir) {
  const command = currentScenes ?? 'bash scenetest/box-run.sh'
  log(`running batch ${run.runId} (subset: ${run.subset ? run.subset.length : 'all'}): ${command}`)
  const localIngest = `http://127.0.0.1:${LOCAL_PORT}`

  const child = spawn('bash', ['-c', command], {
    cwd: repoDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    ...asRunUser({
      SCENETEST_RUN_ID: run.runId,
      // Carries dispatch intent (run all / a subset of scene ids). The CLI
      // has no --subset flag; a scenes command that wants subsetting expands
      // this to positional scene paths itself.
      SCENETEST_SUBSET: run.subset ? JSON.stringify(run.subset) : '',
      SCENETEST_LOCAL_INGEST: localIngest,
      // Where the scenes CLI POSTs its event batches; the box wires it so a
      // bare `scenetest` reports to the dashboard.
      SCENETEST_REPORT_URL: `${localIngest}/events/${run.runId}`,
    }),
  })
  pipeLines(child.stdout, process.stdout, `scenes:${run.runId}`)
  pipeLines(child.stderr, process.stderr, `scenes:${run.runId}`)

  child.on('exit', (code) => {
    log(`batch ${run.runId} exited ${code}`)
    const end = runEndByRun.get(run.runId)
    runEndByRun.delete(run.runId)
    if (code !== 0) {
      // Backstop: no batch is left dangling.
      void completeRun(run.runId, 'failed')
    } else if (end) {
      // The verdict comes from the run's own summary when it reported one.
      const failed = end.summary?.failed ?? 0
      void completeRun(run.runId, failed > 0 ? 'failed' : 'passed')
    }
    // Exit 0 with no run:end seen here: leave it be. The command holds no
    // token, so it can't call /complete itself.
  })
  // Without a listener, a failed spawn (e.g. a bad SCENETEST_RUN_AS uid) is
  // an uncaught error that takes the whole agent down.
  child.on('error', (err) => {
    log(`batch ${run.runId} failed to start: ${err.message}`)
    runEndByRun.delete(run.runId)
    void completeRun(run.runId, 'failed')
  })
}

// ---------- the channel -------------------------------------------------------

// Updates and dispatches run in arrival order: a dispatch must not start
// while the stages queued before it are still running. Commands skip the
// queue.
let workQueue = Promise.resolve()
function enqueue(task) {
  workQueue = workQueue.then(task).catch((err) => log(`work item failed: ${err.message}`))
}

function connectChannel(repoDir, attempt = 0) {
  const url = `${INGEST_URL.replace(/^http/, 'ws')}/api/boxes/${BOX_ID}/channel?token=${encodeURIComponent(TOKEN)}`
  ws = new WebSocket(url)

  ws.addEventListener('open', () => {
    attempt = 0
    log('channel connected')
    flushLog()
  })

  ws.addEventListener('message', (e) => {
    let msg
    try {
      msg = JSON.parse(e.data)
    } catch {
      return
    }
    if (msg.kind === 'dispatch' && isSafeRunId(msg.run?.runId)) enqueue(() => runBatch(msg.run, repoDir))
    else if (msg.kind === 'update') enqueue(() => applyUpdate(msg.update, repoDir))
    else if (msg.kind === 'command' && isSafeRunId(msg.runId)) {
      appendFileSync(
        join(WORK_DIR, `${msg.runId}.commands.jsonl`),
        JSON.stringify(msg.command) + '\n',
      )
      log(`command for ${msg.runId}: ${msg.command?.type}`)
    } else if (msg.kind === 'error') log('channel error message:', msg.message)
  })

  ws.addEventListener('close', (e) => {
    if (e.reason === 'box retired') {
      log('box retired; shutting down')
      if (process.env.SCENETEST_NO_POWEROFF === '1') process.exit(0)
      execFileSync('systemctl', ['poweroff'])
      return
    }
    const delayMs = Math.min(1000 * 2 ** attempt, 30_000)
    log(`channel closed (${e.code} ${e.reason || 'no reason'}); reconnecting in ${delayMs}ms`)
    setTimeout(() => connectChannel(repoDir, attempt + 1), delayMs)
  })

  ws.addEventListener('error', () => {
    // close fires after error; reconnect is handled there.
  })
}

// ---------- main --------------------------------------------------------------

function main() {
  loadConfig()
  setInterval(flushLog, 1000)
  const units = (process.env.SCENETEST_LOG_UNITS ?? '').split(/\s+/).filter(Boolean)
  if (units.length > 0) tailUnits(units)
  if (runAs && process.env.SCENETEST_BLOCK_METADATA === '1') blockMetadata()
  mkdirSync(WORK_DIR, { recursive: true })
  const repoDir = join(WORK_DIR, 'repo')
  // The clone is the first work item, not a step before connecting: a failed
  // clone reaches the shipped log, and the update queued behind it fails and
  // retires the box.
  enqueue(() => prepareRepoDir(repoDir))
  startLocalIngest()

  // No bare "ready" on boot: readiness is the outcome of the queued pipeline
  // update, which arrives the moment the channel connects (FIFO, ahead of any
  // dispatches) and reports through /ready with the realized stage vector.
  connectChannel(repoDir)
}

// Imported by unit tests for the helpers above; only `node agent.mjs` boots.
if (process.argv[1] && realpathSync(process.argv[1]) === AGENT_PATH) {
  if (process.argv[2] === '--collect') runCollector(JSON.parse(process.argv[3]))
  else main()
}
