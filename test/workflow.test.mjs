import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { DutyService } from '../src/service.mjs'
import { runDemoScenario, simulateCharge, emitFrame } from '../src/simulator.mjs'
import { loadInputs } from '../inspect-inputs.mjs'
import { DutyError } from '../src/errors.mjs'

const inputsDir = fileURLToPath(new URL('../inputs/', import.meta.url))

async function freshService() {
  const { site, events } = await loadInputs(inputsDir)
  const service = new DutyService({ site })
  service.load(events)
  return service
}

test('完整剧本：光伏更正→时限换源→争用→见证交接→释放枪位→两车库出库凭据', async () => {
  const demo = await runDemoScenario({ directory: inputsDir })
  const { service, steps, receipts } = demo

  // 关键步骤都发生且符合预期
  const byName = Object.fromEntries(steps.map((s) => [s.name, s]))
  assert.equal(byName['dispatch-T8-B1'].ok !== false, true)
  assert.equal(byName['request-T9-contention'].contended, true)
  assert.deepEqual(byName['request-T9-contention'].eligibleBuses, [])
  assert.equal(byName['T10-grid-denied'].denied.code, 'POLICY_DENIED')
  assert.equal(byName['dispatch-T9-B2'].deliveryId, 'DLV-T9')
  assert.equal(byName['dispatch-T10-B3'].deliveryId, 'DLV-T10')

  // 四份交付 + 四份碳凭据
  assert.equal(receipts.length, 8)
  const carbon = Object.fromEntries(receipts.filter((r) => r.kind === 'carbon-account').map((r) => [r.tripId, r]))
  assert.deepEqual(carbon.T7.pv.interval, { lo: 0, hi: 0 }) // T7/B2 无可追溯光伏
  assert.deepEqual(carbon.T8.pv.interval, { lo: 0.8, hi: 1.5 }) // s7r 0.2-0.6 + s10r 0.6-0.9
  assert.deepEqual(carbon.T8.grid.interval, { lo: 1.6, hi: 1.9 })
  assert.deepEqual(carbon.T8.adjustmentVouchers.map((a) => a.voucherId).sort(), ['CRJ-s10r', 'CRJ-s7r'])
  assert.ok(carbon.T8.overRecordedCorrected === true)
  assert.deepEqual(carbon.T9.pv.interval, { lo: 1.2, hi: 1.5 }) // s12 -> 交接后的 B2
  assert.deepEqual(carbon.T10.pv.interval, { lo: 1.5, hi: 1.8 }) // 东车库 s20

  // 所有实充代次均与车载反馈互证，唯陈旧回执被排除
  const finalSessions = demo.finalReport.sessions
  for (const id of ['GW1/cp9/b4/B1', 'GW1/cp9/b5/B1', 'GW1/cp9/b6/B2', 'GE1/cp11/b7/B3']) {
    const s = finalSessions.find((x) => x.generationId === id)
    assert.equal(s.reconciliationStatus, 'corroborated', `${id} 应互证`)
  }
  assert.equal(finalSessions.find((s) => s.generationId === 'GW1/cp6/b2/B2').staleReplay, true)

  // 交班视图可按车查到班次与剩余范围
  const b2 = service.busView('B2', 292)
  assert.ok(b2.shifts.some((s) => s.tripId === 'T9' && s.role === 'delivered'))
  assert.ok(b2.sessions.some((s) => s.generationId === 'GW1/cp9/b6/B2' && s.pv[0].sourceId === 's12'))
})

test('换电源时限：晚于最早发车被拒绝；政策不允许市电被拒绝', async () => {
  const service = await freshService()
  service.assignTrip({ tripId: 'T8', bus: 'B1', driver: 'D7', at: 196 })
  service.recordWitness({ bus: 'B1', trip: 'T8', lift: 'ready', driver: 'D7', at: 197 })

  assert.throws(
    () => service.switchPowerSource({ tripId: 'T8', at: 213, target: 'grid' }),
    (error) => error instanceof DutyError && error.code === 'DEADLINE_EXCEEDED'
  )
  // 时限内且 gridAllowed=true 可以办理
  const decision = service.switchPowerSource({ tripId: 'T8', at: 211, target: 'grid', sourceId: 's7r' })
  assert.equal(decision.status, 'decided')

  service.addTrip({ id: 'TX', from: 'west', earliest: 300, latest: 340, minSeats: 4, lift: false, routeKWh: [5, 7], gridAllowed: false })
  service.assignTrip({ tripId: 'TX', bus: 'B1', driver: 'D7', at: 290 })
  assert.throws(
    () => service.switchPowerSource({ tripId: 'TX', at: 295, target: 'grid' }),
    (error) => error.code === 'POLICY_DENIED'
  )
})

test('临时请求争用：资源未到位时 contended；车牌到库+电量+见证后交接出库', async () => {
  const service = await freshService()
  service.addTrip({ id: 'TN', from: 'west', earliest: 230, latest: 270, minSeats: 6, lift: true, routeKWh: [10, 12], gridAllowed: true })
  const before = service.checkContention('TN', 214)
  assert.equal(before.contended, true)
  assert.deepEqual(before.eligibleBuses, [])
  const b1 = before.candidates.find((c) => c.busId === 'B1')
  // 种子回放后的 B1 在库、电量合格，仅缺 TN 的现场升降见证
  assert.deepEqual(b1.failures, ['lift-witness'])
  const b2 = before.candidates.find((c) => c.busId === 'B2')
  assert.ok(b2.failures.includes('in-garage'))
  assert.ok(b2.failures.includes('lift-witness'))

  // 另一车 B2 凭只报车牌的读头回库
  service.arriveBus({ bus: 'B2', at: 219 })
  const plateArrival = service.store.arrivals.at(-1)
  assert.equal(plateArrival.plateOnly, true)
  emitFrame(service, 222, 'B2', 'energy', { kWh: [23.5, 24.5], epoch: 'g7', at: 221 })
  service.recordWitness({ bus: 'B2', trip: 'TN', lift: 'ready', driver: 'D8', at: 224 })
  const assignment = service.assignTrip({ tripId: 'TN', bus: 'B2', driver: 'D8', at: 225 })
  assert.equal(assignment.ok, true, JSON.stringify(assignment.blockers))

  const result = service.dispatchTrip({ tripId: 'TN', at: 238 })
  assert.equal(result.delivery.id, 'DLV-TN')
  assert.equal(result.carbon.pv.interval.lo, 0) // 本次未充电，无光伏归属
  // 重复办理幂等
  const again = service.dispatchTrip({ tripId: 'TN', at: 238 })
  assert.equal(again.alreadyIssued, true)
  assert.equal(service.receipts.filter((r) => r.tripId === 'TN').length, 2)
})

test('司机交接：见证司机与受理司机不一致且无交接记录时阻断，交接后放行', async () => {
  const service = await freshService()
  service.registerBus({ id: 'B4', garage: 'west', lift: true, places: 8, reserveKWh: 5 })
  service.addTrip({ id: 'T12', from: 'west', earliest: 170, latest: 220, minSeats: 6, lift: true, routeKWh: [8, 10], gridAllowed: true })
  service.arriveBus({ bus: 'B4', at: 120 }) // 读头只报车牌
  emitFrame(service, 121, 'B4', 'energy', { kWh: [18, 19], epoch: 'x1', at: 121 })
  service.recordWitness({ bus: 'B4', trip: 'T12', lift: 'ready', driver: 'D9', at: 150 })

  const blocked = service.assignTrip({ tripId: 'T12', bus: 'B4', driver: 'D10', at: 160 })
  assert.ok(blocked.blockers.includes('driver-consistency'))

  service.recordHandover({ bus: 'B4', fromDriver: 'D9', toDriver: 'D10', at: 165, tripId: 'T12' })
  const ready = service.evaluateTrip('T12', { at: 170, phase: 'dispatch' })
  assert.equal(ready.ok, true, JSON.stringify(ready.blockers))
  const out = service.dispatchTrip({ tripId: 'T12', at: 170 })
  assert.equal(out.delivery.driverId, 'D10')
})

test('模拟车桩可反复接入新班次：simulateCharge 生成自洽帧并完成碳归属', async () => {
  const service = await freshService()
  service.addTrip({ id: 'T11', from: 'west', earliest: 205, latest: 250, minSeats: 5, lift: false, routeKWh: [5, 7], gridAllowed: true })
  service.assignTrip({ tripId: 'T11', bus: 'B1', driver: 'D7', at: 200 })
  const check = service.evaluateCharging({ portId: 'GW2', gunKey: 'cp10', busId: 'B1', at: 201, powerKw: 17 })
  assert.equal(check.ok, true, JSON.stringify(check.blockers))

  const sim = simulateCharge(service, {
    portId: 'GW2',
    gunKey: 'cp10',
    bus: 'B1',
    epoch: 'b9',
    batteryEpoch: 'e9',
    connectedAt: 201,
    chunkFrom: 201,
    chunkTo: 207,
    energy: [1.5, 1.7], // 6 分钟 -> 15~17 kW，低于 GW2 的 24kW
    pv: { id: 's30', kWh: [1.0, 1.2] },
    batteryAfter: { at: 207, kWh: [19.6, 20.2] },
    disconnectedAt: 208
  })
  assert.equal(sim.frames.length, 5) // 连接 + 枪能量 + PV 来源 + 车载反馈 + 断开
  const view = service.busView('B1', 209).sessions.find((s) => s.generationId === sim.generationId)
  assert.equal(view.reconciliationStatus, 'corroborated')
  assert.deepEqual(view.effectiveInterval, { lo: 1.5, hi: 1.7 })

  const out = service.dispatchTrip({ tripId: 'T11', at: 210 })
  assert.deepEqual(out.carbon.pv.interval, { lo: 1, hi: 1.2 })
  assert.equal(out.delivery.id, 'DLV-T11')
})

test('充电资源约束：隔离设施停用与东车库单枪并发均被拦截', async () => {
  const service = await freshService()
  service.setFacilityStatus('GW2', { available: false, reason: '升降/隔离设施检修', at: 200 })
  const isolated = service.evaluateCharging({ portId: 'GW2', gunKey: 'cp1', busId: 'B1', at: 201 })
  assert.ok(isolated.blockers.includes('facility-available'))

  // GE1 唯一并发：先有一个未关闭代次占用车库并发名额
  emitFrame(service, 301, 'GE1', 'bind', { bus: 'B3', key: 'cp1', stage: 'connected', epoch: 'bX', at: 300 })
  const concurrent = service.evaluateCharging({ portId: 'GE1', gunKey: 'cp2', busId: 'B3', at: 301 })
  assert.ok(concurrent.blockers.includes('garage-concurrency'), JSON.stringify(concurrent.checks))
})

test('光伏补报偏高/偏低两个方向都生成碳更正凭证：少记补记为 correction-up', async () => {
  const service = await freshService()
  service.addTrip({ id: 'TU', from: 'west', earliest: 400, latest: 460, minSeats: 4, lift: false, routeKWh: [5, 7], gridAllowed: true })
  service.assignTrip({ tripId: 'TU', bus: 'B1', driver: 'D7', at: 390 })

  emitFrame(service, 396, 'GW2', 'bind', { bus: 'B1', key: 'cp12', stage: 'connected', epoch: 'b10', at: 395 })
  emitFrame(service, 402, 'GW2', 'energy', { bus: 'B1', key: 'cp12', from: 395, to: 401, kWh: [1.6, 1.8] })
  emitFrame(service, 403, 'PV-west', 'source', { id: 's40', from: 395, to: 401, kWh: [0.8, 1.0] })
  emitFrame(service, 404, 'B1', 'energy', { kWh: [19.8, 20.4], epoch: 'e9', at: 401, chargeKey: 'cp12' })
  // 光伏电表事后补到更高实供：原报告少记，需要补记凭证
  emitFrame(service, 406, 'PV-west', 'source', { id: 's40r', replaces: 's40', from: 395, to: 401, kWh: [1.7, 1.9] })
  emitFrame(service, 407, 'GW2', 'bind', { bus: 'B1', key: 'cp12', stage: 'disconnected', epoch: 'b10', at: 402 })

  const out = service.dispatchTrip({ tripId: 'TU', at: 405 })
  assert.deepEqual(out.carbon.pv.interval, { lo: 1.7, hi: 1.9 })
  assert.equal(out.carbon.adjustmentVouchers.length, 1)
  const voucher = out.carbon.adjustmentVouchers[0]
  assert.equal(voucher.voucherId, 'CRJ-s40r')
  assert.equal(voucher.direction, 'correction-up')
  assert.deepEqual(voucher.deltaInterval, { lo: 0.9, hi: 0.9 })
  assert.equal(out.carbon.underRecorded, true)
  assert.equal(out.carbon.overRecordedCorrected, false)
})

test('全流程剧本可在新服务上重复执行且结果一致', async () => {
  const first = await runDemoScenario({ directory: inputsDir })
  const second = await runDemoScenario({ directory: inputsDir })
  assert.equal(first.receipts.length, second.receipts.length)
  const pv8 = (demo) => demo.receipts.find((r) => r.id === 'CRB-T8').pv.interval
  assert.deepEqual(pv8(first), pv8(second))
  assert.deepEqual(second.finalReport.inputs.frames, first.finalReport.inputs.frames)
})
