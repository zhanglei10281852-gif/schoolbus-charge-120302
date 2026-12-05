import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const root = fileURLToPath(new URL('../', import.meta.url))
const cli = join(root, 'bin', 'duty.mjs')
const inputs = join(root, 'inputs')

function run(args, options = {}) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60000,
    ...options
  })
}

test('replay 默认资料输出中文看板、T7 交付凭据与陈旧回执提示', () => {
  const result = run(['replay'])
  assert.equal(result.status, 0, result.stderr)
  assert.ok(result.stdout.includes('DLV-T7'), result.stdout.slice(0, 500))
  assert.ok(result.stdout.includes('CRB-T7'))
  assert.ok(result.stdout.includes('stale-bind-replay') || result.stdout.includes('迟到重送'))
  assert.ok(result.stdout.includes('[0.2, 0.6]'))
})

test('replay 可传入另一份资料目录并支持 --json', () => {
  const result = run(['replay', inputs, '--json'])
  assert.equal(result.status, 0, result.stderr)
  const report = JSON.parse(result.stdout)
  assert.equal(report.inputs.frames, 14)
  assert.ok(report.trips.some((t) => t.tripId === 'T8' && t.status === 'defined'))
})

test('demo --no-write --json 跑通完整剧本并返回 8 份凭据', () => {
  const result = run(['demo', inputs, '--no-write', '--json'])
  assert.equal(result.status, 0, result.stderr)
  const payload = JSON.parse(result.stdout)
  assert.equal(payload.receipts.length, 8)
  const crbT8 = payload.receipts.find((r) => r.id === 'CRB-T8')
  assert.deepEqual(crbT8.pv.interval, { lo: 0.8, hi: 1.5 })
  assert.ok(payload.steps.some((s) => s.name === 'request-T9-contention' && s.contended))
})

test('query bus 输出交班视图 JSON', () => {
  const result = run(['query', 'bus', 'B2', inputs])
  assert.equal(result.status, 0, result.stderr)
  const view = JSON.parse(result.stdout)
  assert.equal(view.busId, 'B2')
  assert.ok(view.sessions.some((s) => s.generationId === 'GW1/cp6/b2/B2' && s.evidenceStatus === 'staleReplay'))
})

test('坏资料目录报告错误并以非零退出', () => {
  const result = run(['replay', '/nonexistent/school-inputs'])
  assert.notEqual(result.status, 0)
  assert.ok(result.stderr.includes('site.json'), result.stderr)
})

test('根入口 duty.mjs 与 bin 入口等价', () => {
  const result = spawnSync(process.execPath, [join(root, 'duty.mjs'), 'inspect', inputs], {
    cwd: root,
    encoding: 'utf8'
  })
  assert.equal(result.status, 0, result.stderr)
  const summary = JSON.parse(result.stdout)
  assert.equal(summary.frames, 14)
})
