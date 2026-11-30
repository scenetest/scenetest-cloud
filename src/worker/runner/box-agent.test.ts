import { describe, expect, it } from 'vitest'
import { LogShipper, commandEnv, isSafeRunId } from '../../../infra/box/agent.mjs'

// What systemd hands the agent: run.env (EnvironmentFile) plus the unit's
// Environment= lines and its defaults.
const agentEnv = {
  PATH: '/usr/local/bin:/usr/bin:/bin',
  LANG: 'C.UTF-8',
  DOCKER_HOST: 'unix:///run/scenetest-docker/docker.sock',
  HOME: '/root',
  USER: 'root',
  LOGNAME: 'root',
  INVOCATION_ID: 'abc',
  JOURNAL_STREAM: '8:1234',
  SCENETEST_BOX_ID: 'box-1',
  SCENETEST_REPO: 'acme/app',
  SCENETEST_HEAD_SHA: 'a'.repeat(40),
  SCENETEST_BASE_SHA: 'b'.repeat(40),
  SCENETEST_BASE_REF: 'main',
  SCENETEST_INGEST_URL: 'https://ci.example.com',
  SCENETEST_BEARER_TOKEN: 'secret-token',
  SCENETEST_RUN_AS: 'scenetest-run',
  SCENETEST_BLOCK_METADATA: '1',
}

const runUser = { name: 'scenetest-run', uid: 999, gid: 999, home: '/home/scenetest-run' }

describe('commandEnv', () => {
  it('passes nothing that names the agent, the deployment, or its credential', () => {
    const env = commandEnv(agentEnv, runUser)
    expect(Object.values(env)).not.toContain('secret-token')
    expect(Object.keys(env).filter((k) => k.startsWith('SCENETEST_'))).toEqual([])
  })

  it('is exactly the allowlist plus the run user identity', () => {
    expect(commandEnv(agentEnv, runUser)).toEqual({
      PATH: '/usr/local/bin:/usr/bin:/bin',
      LANG: 'C.UTF-8',
      DOCKER_HOST: 'unix:///run/scenetest-docker/docker.sock',
      HOME: '/home/scenetest-run',
      USER: 'scenetest-run',
      LOGNAME: 'scenetest-run',
    })
  })

  it('adds the caller extras on top', () => {
    const env = commandEnv(agentEnv, runUser, {
      SCENETEST_RUN_ID: 'r1',
      SCENETEST_REPORT_URL: 'http://127.0.0.1:4999/events/r1',
    })
    expect(env.SCENETEST_RUN_ID).toBe('r1')
    expect(env.SCENETEST_REPORT_URL).toBe('http://127.0.0.1:4999/events/r1')
    expect(env.SCENETEST_BEARER_TOKEN).toBeUndefined()
  })

  it('keeps the agent user identity when there is no run user', () => {
    const env = commandEnv({ HOME: '/home/dev', USER: 'dev', SCENETEST_BEARER_TOKEN: 't' }, null)
    expect(env).toEqual({ PATH: expect.any(String), HOME: '/home/dev', USER: 'dev' })
  })

  it('falls back to a system PATH when the agent has none', () => {
    expect(commandEnv({}, runUser).PATH).toBe('/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin')
  })
})

describe('isSafeRunId', () => {
  it('accepts uuids and the e2e fixture ids', () => {
    expect(isSafeRunId('3f1c2a9e-8b7d-4c6e-9a1b-2c3d4e5f6a7b')).toBe(true)
    expect(isSafeRunId('e2e-agent-run')).toBe(true)
  })

  it('rejects anything that could leave the work directory', () => {
    for (const id of ['../etc/cron.d/x', '..', '.', 'a/b', 'a\\b', '/etc/passwd', '-rf', '', 'a b', 'a\nb']) {
      expect(isSafeRunId(id), JSON.stringify(id)).toBe(false)
    }
  })

  it('rejects non-strings and overlong ids', () => {
    expect(isSafeRunId(undefined)).toBe(false)
    expect(isSafeRunId(42)).toBe(false)
    expect(isSafeRunId('a'.repeat(129))).toBe(false)
  })
})

describe('LogShipper', () => {
  const clock = () => {
    let t = 0
    return { now: () => t, advance: (ms: number) => { t += ms } }
  }

  it('ships repo output up to the burst, then counts what it held back', () => {
    const c = clock()
    const shipper = new LogShipper({ now: c.now, ratePerSec: 10, burst: 5 })
    for (let i = 0; i < 8; i++) shipper.ship('stage:build', `line ${i}`)
    const lines = shipper.drain().flat()
    expect(lines.map((l) => l.line)).toEqual([
      "log rate limit: 3 line(s) not shipped; the box's journal has them",
      'line 0', 'line 1', 'line 2', 'line 3', 'line 4',
    ])
  })

  it('refills at the sustained rate', () => {
    const c = clock()
    const shipper = new LogShipper({ now: c.now, ratePerSec: 10, burst: 5 })
    for (let i = 0; i < 5; i++) shipper.ship('stage:build', 'x')
    shipper.drain()
    c.advance(200) // 0.2 s at 10/s → 2 lines
    for (let i = 0; i < 5; i++) shipper.ship('stage:build', 'y')
    const shipped = shipper.drain().flat().filter((l) => l.line === 'y')
    expect(shipped).toHaveLength(2)
  })

  it("never rate-limits the agent's own lines", () => {
    const c = clock()
    const shipper = new LogShipper({ now: c.now, ratePerSec: 1, burst: 1 })
    shipper.ship('stage:build', 'flood')
    shipper.ship('stage:build', 'flood')
    shipper.ship('agent', 'update failed at stage build')
    const lines = shipper.drain().flat().map((l) => l.line)
    expect(lines).toContain('update failed at stage build')
  })

  it('keeps each message under the byte cap', () => {
    const shipper = new LogShipper({ messageBytes: 10_000, burst: 1000, lineMax: 4096 })
    for (let i = 0; i < 20; i++) shipper.ship('stage:build', 'z'.repeat(3000))
    const batches = shipper.drain()
    expect(batches.flat()).toHaveLength(20)
    for (const batch of batches) {
      expect(JSON.stringify({ kind: 'log', lines: batch }).length).toBeLessThanOrEqual(10_000)
    }
  })

  it('clamps long lines and notes buffer overflow', () => {
    const shipper = new LogShipper({ bufferMax: 2, lineMax: 4, burst: 100 })
    shipper.ship('agent', 'abcdefgh')
    shipper.ship('agent', 'b')
    shipper.ship('agent', 'c')
    const lines = shipper.drain().flat().map((l) => l.line)
    expect(lines).toEqual(['log buffer full: dropped 1 older line(s)', 'b', 'c'])
    const clamp = new LogShipper({ lineMax: 4 })
    clamp.ship('agent', 'abcdefgh')
    expect(clamp.drain().flat()[0]!.line).toBe('abcd…')
  })
})
