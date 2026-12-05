import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { DutyService } from '../src/service.mjs'
import { buildReport } from '../src/report.mjs'
import { loadInputs } from '../inspect-inputs.mjs'

const inputsDir = fileURLToPath(new URL('../inputs/', import.meta.url))

async function replaySeed() {
  const { site, events } = await loadInputs(inputsDir)
  const service = new DutyService({ site })
  service.load(events)
  return { service, site, events, report: buildReport(service, { asOf: 195 }) }
}

test('14 条来件原样保留且收件顺序不变，服务帧序号连续', async () => {
  const { service, events } = await replaySeed()
  assert.equal(service.frames.length, 14)
  assert.deepEqual(service.frames.map((f) => f.receivedAt), [78, 91, 99, 111, 115, 127, 138, 143, 152, 167, 171, 181, 185, 195])
  assert.deepEqual(events.map((e) => e.receivedAt), service.frames.map((f) => f.receivedAt))
  // 原始载荷可追溯
  assert.equal(service.frames[0].raw.payload.driver, 'D7')
})

test('T7/B2 按实际到库见证、电量、座位与司机交接通过 dispatch 时刻核对并自动出凭据', async () => {
  const { service } = await replaySeed()
  const evaluation = service.evaluateTrip('T7', { at: 193, phase: 'dispatch' })
  assert.equal(evaluation.ok, true, JSON.stringify(evaluation.blockers))
  assert.equal(evaluation.assignment.bus, 'B2')
  assert.equal(evaluation.assignment.driver, 'D8')
  const energyCheck = evaluation.checks.find((c) => c.code === 'energy-sufficiency')
  assert.equal(energyCheck.ok, true)
  assert.equal(energyCheck.detail.provableKwh, 20)
  assert.deepEqual(energyCheck.detail.requiredKwh, { lo: 16, hi: 18 })
  assert.equal(energyCheck.detail.marginKwh, 2)

  const receipt = service.receipt('T7')
  assert.ok(receipt, '回放设备 dispatch 后应自动核销凭据')
  assert.equal(receipt.delivery.id, 'DLV-T7')
  assert.equal(receipt.delivery.departedAt, 193)
  assert.equal(receipt.delivery.busId, 'B2')
  assert.equal(receipt.carbon.id, 'CRB-T7')
  assert.deepEqual(receipt.carbon.pv.interval, { lo: 0, hi: 0 })
  assert.equal(receipt.carbon.pv.lines.length, 0)
})

test('T8/B1 电量与车型合格但缺少现场升降见证与受理，看板给出明确阻断', async () => {
  const { service } = await replaySeed()
  const plan = service.evaluateTrip('T8', { at: 198, phase: 'plan' })
  assert.equal(plan.assignment, null) // 尚无值班受理
  const candidate = service.screenBus('B1', service.tripDef('T8'), 198)
  assert.equal(candidate.eligible, false)
  assert.deepEqual(candidate.failures, ['lift-witness'])
  const energy = candidate.checks.find((c) => c.code === 'energy-sufficiency')
  assert.equal(energy.ok, true)
  assert.equal(energy.detail.provableKwh, 18.3) // [18.3,19] 保守下界
  assert.deepEqual(energy.detail.requiredKwh, { lo: 14, hi: 16 }) // 路线 [9,11]+保底5
})

test('PV 更正 s7->s7r 以最新低实供 [0.2,0.6] 为准，旧 s7 不重复计量', async () => {
  const { service } = await replaySeed()
  const ledger = service.sourceLedger()
  assert.deepEqual(ledger.effective.map((s) => s.id).sort(), ['s7r', 's8'])
  const supersededS7 = ledger.superseded.find((s) => s.id === 's7')
  assert.equal(supersededS7.replacedBy, 's7r')
  assert.equal(ledger.effective.find((s) => s.id === 's7r').interval.lo, 0.2)
  const b1View = service.busView('B1', 195)
  const b4 = b1View.sessions.find((s) => s.generationId === 'GW1/cp9/b4/B1')
  assert.equal(b4.reconciliationStatus, 'corroborated')
  assert.deepEqual(b4.effectiveInterval, { lo: 1.2, hi: 1.5 })
  assert.deepEqual(b4.pv[0].interval, { lo: 0.2, hi: 0.6 })
  assert.deepEqual(b4.pv[0].replacement.deltaInterval, { lo: -0.9, hi: -0.9 })
})

test('交班查询按车辆给出实际充电、班次与扣除保底后的可接驳范围', async () => {
  const { service } = await replaySeed()
  const b1 = service.busView('B1', 195)
  assert.equal(b1.presence.inGarage, true)
  assert.deepEqual(b1.remainingRouteRangeKwh, { lo: 13.3, hi: 14 }) // 18.3-5 / 19-5
  assert.deepEqual(b1.compatibleTrips.sort(), ['T7', 'T8'])
  const b2 = service.busView('B2', 195)
  assert.equal(b2.presence.inGarage, false)
  assert.equal(b2.presence.lastLeaveAt, 193)
  assert.deepEqual(b2.remainingRouteRangeKwh, { lo: 15, hi: 16 })
  assert.ok(b2.shifts.some((s) => s.tripId === 'T7' && s.role === 'delivered'))
})

test('充电可行性：陈旧 cp6 不占枪，b4 断开后 GW1/cp9 空闲，升降专用位要求升降车', async () => {
  const { service } = await replaySeed()
  const afterClose = service.evaluateCharging({ portId: 'GW1', gunKey: 'cp9', busId: 'B1', at: 195, powerKw: 10 })
  assert.equal(afterClose.ok, true, JSON.stringify(afterClose.blockers))
  const staleOccupancy = service.portView('GW1', 195)
  assert.equal(staleOccupancy.activeGenerations.length, 0)
  // 非升降车不能使用 requiresLiftBay 的 GW1
  const wrongBus = service.evaluateCharging({ portId: 'GW1', gunKey: 'cp9', busId: 'B3', at: 195 })
  assert.ok(wrongBus.blockers.includes('lift-bay-qualification'))
  // 功率超枪口上限
  const overPower = service.evaluateCharging({ portId: 'GW1', gunKey: 'cp9', busId: 'B1', at: 195, powerKw: 29 })
  assert.ok(overPower.blockers.includes('port-power-limit'))
})

test('报告 JSON 可序列化且包含提示、班次、车辆、凭据', async () => {
  const { report } = await replaySeed()
  const text = JSON.stringify(report)
  assert.ok(text.includes('stale-bind-replay'))
  const staleNotice = report.notices.find((n) => n.code === 'stale-bind-replay')
  assert.ok(staleNotice.message.includes('收件 143'), staleNotice.message)
  assert.ok(!staleNotice.message.includes('undefined'))
  assert.ok(text.includes('DLV-T7'))
  assert.ok(report.notices.some((n) => n.code === 'source-replacement' && n.details.sourceId === 's7r'))
  const t7 = report.trips.find((t) => t.tripId === 'T7')
  assert.equal(t7.status, 'delivered')
  assert.equal(t7.deliveryReceipt.busId, 'B2')
})
