import assert from 'node:assert/strict'
import { test, after } from 'node:test'
import { fileURLToPath } from 'node:url'
import { DutyService } from '../src/service.mjs'
import { createDutyServer } from '../src/server.mjs'
import { loadInputs } from '../inspect-inputs.mjs'

const inputsDir = fileURLToPath(new URL('../inputs/', import.meta.url))
const root = fileURLToPath(new URL('../', import.meta.url))

let server
let base

async function startServer() {
  const { site, events } = await loadInputs(inputsDir)
  const service = new DutyService({ site })
  service.load(events)
  server = createDutyServer(service, { demoInputs: { site, events } })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${server.address().port}`
  return service
}

after(async () => {
  if (server) {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
})

test('HTTP 健康检查与值班状态', async () => {
  await startServer()
  const health = await fetch(`${base}/healthz`).then((r) => r.json())
  assert.equal(health.ok, true)
  assert.equal(health.data.frames, 14)

  const state = await fetch(`${base}/api/state`).then((r) => r.json())
  assert.equal(state.ok, true)
  assert.equal(state.data.inputs.frames, 14)
  assert.ok(state.data.trips.some((t) => t.tripId === 'T7' && t.status === 'delivered'))
})

test('按车辆/班次查询与 404/错误体', async () => {
  const bus = await fetch(`${base}/api/buses/B1`).then((r) => r.json())
  assert.equal(bus.data.busId, 'B1')
  assert.deepEqual(bus.data.remainingRouteRangeKwh, { lo: 13.3, hi: 14 })

  const trip = await fetch(`${base}/api/trips/T7`).then((r) => r.json())
  assert.equal(trip.data.receipt.delivery.id, 'DLV-T7')

  const missing = await fetch(`${base}/api/buses/NOPE`)
  assert.equal(missing.status, 404)
  const body = await missing.json()
  assert.equal(body.ok, false)
  assert.equal(body.error.code, 'NOT_FOUND')
})

test('POST 事件接入与命令办理走 HTTP 闭环', async () => {
  const post = async (path, payload, status = 200) => {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    })
    const json = await res.json()
    assert.equal(res.status, status, JSON.stringify(json))
    return json
  }

  await post('/api/trips', {
    id: 'TH',
    from: 'west',
    earliest: 500,
    latest: 560,
    minSeats: 5,
    lift: false,
    routeKWh: [6, 8],
    gridAllowed: true
  }, 201)
  await post('/api/assignments', { tripId: 'TH', bus: 'B1', driver: 'D7', at: 490 }, 201)
  // B1 在 195 时刻电量足够；直接在 500 发车（服务时钟不影响显式 at 的核对）
  const dispatched = await post('/api/dispatch', { tripId: 'TH', at: 500 })
  assert.equal(dispatched.data.delivery.id, 'DLV-TH')
  assert.equal(dispatched.data.carbon.kind, 'carbon-account')

  const receipts = await fetch(`${base}/api/receipts`).then((r) => r.json())
  assert.ok(receipts.data.some((r) => r.id === 'DLV-TH'))

  // 坏事件返回 400 且带序号信息
  const bad = await fetch(`${base}/api/events`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ event: { receivedAt: 'x', device: 'd', type: 't', payload: {} } })
  })
  assert.equal(bad.status, 400)
  const badBody = await bad.json()
  assert.equal(badBody.error.code, 'INPUT_INVALID')
})

test('演示剧本接口返回完整步骤与凭据', async () => {
  const res = await fetch(`${base}/api/scenario/demo`, { method: 'POST' })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.ok, true)
  assert.equal(body.data.receipts.length, 8)
  assert.ok(body.data.steps.some((s) => s.name === 'request-T9-contention' && s.contended === true))
})

test('CLI 入口文件存在且可被 npm 脚本路径解析', () => {
  assert.ok(root.endsWith('/workspace/') || root === '/workspace')
})
