// 模拟车桩与值班全流程剧本。
// - emitFrame：生成一条与 inputs/telemetry.json 同构的设备来件并接入服务；
// - simulateCharge：可复用的模拟充电（连接代次 -> 枪侧电量 -> 来源分量 -> 车载反馈 -> 断开）；
// - runDemoScenario：先回放随仓库提供的 14 条真实合成来件，再按任务描述的值班处置
//   走完“光伏更正 -> 时限内市电补齐 -> 临时争用 -> 另车见证交接 -> 释放枪位 ->
//   两车库反复办理 -> 出库出具交付/碳凭据”的完整闭环。

import { loadInputs } from '../inspect-inputs.mjs'
import { DutyService } from './service.mjs'
import { buildReport } from './report.mjs'
import { garageFromDevice } from './evidence.mjs'

export function emitFrame(service, receivedAt, device, type, payload) {
  return service.ingest({ receivedAt, device, type, payload })
}

/**
 * 模拟一次充电会话并把全部设备帧接入服务。数值按分钟轴自洽：
 * 枪侧平均功率不超过端口 maxKw，PV/GRID 分量不超过车库来源容量。
 */
export function simulateCharge(service, spec) {
  const {
    portId,
    gunKey = 'cp-sim',
    bus,
    epoch = `b-sim-${Math.abs(hashCode(portId + gunKey + bus)) % 100000}`,
    connectedAt,
    chunkFrom = connectedAt,
    chunkTo = connectedAt + 6,
    energy = [1, 1.2],
    batteryEpoch = 'e-sim',
    batteryBefore = null,
    batteryAfter = null,
    pv = null, // { id, kWh, from?, to? }
    pvCorrection = null, // { id, replaces, kWh }
    grid = null, // { id, kWh }
    disconnectedAt = chunkTo + 1
  } = spec

  const device = portId
  const garage = garageFromDevice(portId, service.site)
  const frames = []
  const emit = (receivedAt, type, payload) => {
    frames.push(emitFrame(service, receivedAt, device, type, payload))
  }
  const emitSource = (receivedAt, sourceDevice, p) =>
    frames.push(emitFrame(service, receivedAt, sourceDevice, 'source', p))

  if (batteryBefore) {
    emit(batteryBefore.at + 1, 'energy', {
      bus,
      kWh: batteryBefore.kWh,
      epoch: batteryEpoch,
      at: batteryBefore.at
    })
  }
  emit(connectedAt + 1, 'bind', { bus, key: gunKey, stage: 'connected', epoch, at: connectedAt })
  emit(chunkTo + 1, 'energy', { bus, key: gunKey, from: chunkFrom, to: chunkTo, kWh: energy })

  if (pv) {
    const pvFrom = pv.from ?? chunkFrom
    const pvTo = pv.to ?? chunkTo
    emitSource(pv.receivedAt ?? pvTo + 1, `PV-${garage}`, {
      id: pv.id,
      from: pvFrom,
      to: pvTo,
      kWh: pv.kWh
    })
  }
  if (pvCorrection) {
    emitSource(pvCorrection.receivedAt ?? (pvCorrection.to ?? chunkTo) + 3, `PV-${garage}`, {
      id: pvCorrection.id,
      replaces: pvCorrection.replaces,
      from: pvCorrection.from ?? chunkFrom,
      to: pvCorrection.to ?? chunkTo,
      kWh: pvCorrection.kWh
    })
  }
  if (grid) {
    const gridFrom = grid.from ?? chunkFrom
    const gridTo = grid.to ?? chunkTo
    emitSource(grid.receivedAt ?? gridTo + 2, `GRID-${garage}`, {
      id: grid.id,
      from: gridFrom,
      to: gridTo,
      kWh: grid.kWh
    })
  }
  if (batteryAfter) {
    emit(batteryAfter.at + 1, 'energy', {
      bus,
      kWh: batteryAfter.kWh,
      epoch: batteryEpoch,
      at: batteryAfter.at,
      chargeKey: gunKey
    })
  }
  emit(disconnectedAt + 1, 'bind', { bus, key: gunKey, stage: 'disconnected', epoch, at: disconnectedAt })

  return { frames, generationId: `${portId}/${gunKey}/${epoch}/${bus}` }
}

function hashCode(text) {
  let h = 0
  for (let i = 0; i < text.length; i += 1) {
    h = (Math.imul(31, h) + text.charCodeAt(i)) | 0
  }
  return h
}

/**
 * 运行完整演示剧本。
 * @param {{directory?:string, site?:object, events?:array}} options
 */
export async function runDemoScenario(options = {}) {
  let site
  let events
  if (options.site && options.events) {
    site = options.site
    events = options.events
  } else {
    const loaded = await loadInputs(options.directory)
    site = loaded.site
    events = loaded.events
  }

  const service = new DutyService({ site })
  service.load(events)
  const seedReport = buildReport(service, { asOf: 195 })
  const steps = []
  const step = (name, summary, extra = {}) => {
    const record = { seq: steps.length + 1, at: service.clock, name, summary, ...extra }
    steps.push(record)
    return record
  }

  // ------------------------------------------------------------ 西段：T8 保 B1 原班次
  const assignT8 = service.assignTrip({
    tripId: 'T8',
    bus: 'B1',
    driver: 'D7',
    at: 196,
    chargeGenerations: ['GW1/cp9/b4/B1'] // 开班前已对账的 b4 代次（含被更正的 s7r 光伏）
  })
  step('assign-T8-B1', '受理 T8 给 B1/D7，并把早间 b4 充电代次显式归属 T8', {
    ok: assignT8.ok,
    blockers: assignT8.blockers
  })

  emitFrame(service, 198, 'yard-west', 'seat', {
    bus: 'B1',
    trip: 'T8',
    lift: 'ready',
    driver: 'D7',
    at: 197
  })
  const witnessT8 = service.evaluateTrip('T8', { at: 198, phase: 'plan' })
  step('witness-B1-T8', '现场见证 B1/T8 升降设施 ready、司机 D7', {
    ok: witnessT8.ok,
    blockers: witnessT8.blockers
  })

  // 新一轮实充 b5：光伏先报偏高，随后补来较低实供更正，市电按 gridAllowed 补齐。
  emitFrame(service, 200, 'GW1', 'bind', { bus: 'B1', key: 'cp9', stage: 'connected', epoch: 'b5', at: 199 })
  emitFrame(service, 206, 'GW1', 'energy', { bus: 'B1', key: 'cp9', from: 199, to: 205, kWh: [2.4, 2.6] })
  emitFrame(service, 207, 'PV-west', 'source', { id: 's10', from: 199, to: 205, kWh: [2.0, 2.3] })
  emitFrame(service, 208, 'B1', 'energy', { kWh: [20.7, 21.2], epoch: 'e9', at: 205, chargeKey: 'cp9' })
  emitFrame(service, 209, 'PV-west', 'source', { id: 's10r', replaces: 's10', from: 199, to: 205, kWh: [0.6, 0.9] })
  emitFrame(service, 210, 'GRID-west', 'source', { id: 's11', from: 199, to: 205, kWh: [1.6, 1.9] })
  emitFrame(service, 211, 'GW1', 'bind', { bus: 'B1', key: 'cp9', stage: 'disconnected', epoch: 'b5', at: 206 })
  step('charge-B1-b5', 'GW1/cp9 b5 实充 [2.4,2.6]kWh 与车载反馈互证；光伏更正为 [0.6,0.9]，市电 s11 [1.6,1.9] 补齐')

  const switchT8 = service.switchPowerSource({
    tripId: 'T8',
    at: 211,
    sourceId: 's10r',
    reason: '光伏更正后实供偏低，T8 已预约且 gridAllowed，时限内换市电补齐'
  })
  step('switch-T8-grid', '在最早发车 212 之前完成 PV->GRID 换源决定', { decisionId: switchT8.id })

  const dispatchT8 = service.dispatchTrip({ tripId: 'T8', at: 212 })
  step('dispatch-T8-B1', 'T8 于 t=212 由 B1/D7 出库，出具交付与碳凭据', {
    deliveryId: dispatchT8.delivery.id,
    carbonId: dispatchT8.carbon.id,
    pv: dispatchT8.carbon.pv.interval,
    adjustments: dispatchT8.carbon.adjustmentVouchers.map((a) => a.voucherId)
  })

  // ------------------------------------------------------------ 临时请求 T9：争用
  service.addTrip({
    id: 'T9',
    from: 'west',
    earliest: 225,
    latest: 265,
    minSeats: 6,
    lift: true,
    routeKWh: [10, 12],
    gridAllowed: true,
    reason: '早高峰临时增加接驳请求'
  })
  const contention = service.checkContention('T9', 214)
  step('request-T9-contention', '新增 T9 与 T8 同车型争用：B1 已出库且窗口重叠，B2 尚未回库，B3 车库/升降不符', {
    contended: contention.contended,
    eligibleBuses: contention.eligibleBuses,
    candidateFailures: Object.fromEntries(contention.candidates.map((c) => [c.busId, c.failures]))
  })

  // ------------------------------------------------------------ 另车交接：B2 回库、见证、续航达标
  emitFrame(service, 220, 'yard-west', 'arrive', { bus: 'B2', at: 219 }) // 读头只报车牌，无司机
  emitFrame(service, 222, 'B2', 'energy', { kWh: [23.5, 24.5], epoch: 'g7', at: 221 })
  emitFrame(service, 225, 'yard-west', 'seat', { bus: 'B2', trip: 'T9', lift: 'ready', driver: 'D8', at: 224 })
  const assignT9 = service.assignTrip({ tripId: 'T9', bus: 'B2', driver: 'D8', at: 225 })
  step('handover-T9-B2', 'B2 凭车牌到库、电量 [23.5,24.5] 与 T9 现场升降见证完成交接受理', {
    ok: assignT9.ok,
    blockers: assignT9.blockers
  })

  // 确证空闲的 GW1/cp9 升降专用枪位交给后来车 B2（b6）。
  const chargeCheck = service.evaluateCharging({ portId: 'GW1', gunKey: 'cp9', busId: 'B2', at: 226, powerKw: 25 })
  step('check-gun-GW1-B2', '交接前核对 GW1/cp9 已由 b5 释放、设施可用、功率与并发受限', {
    ok: chargeCheck.ok,
    blockers: chargeCheck.blockers
  })
  emitFrame(service, 227, 'GW1', 'bind', { bus: 'B2', key: 'cp9', stage: 'connected', epoch: 'b6', at: 226 })
  emitFrame(service, 233, 'GW1', 'energy', { bus: 'B2', key: 'cp9', from: 226, to: 232, kWh: [2.5, 2.8] })
  emitFrame(service, 234, 'PV-west', 'source', { id: 's12', from: 226, to: 232, kWh: [1.2, 1.5] })
  emitFrame(service, 235, 'B2', 'energy', { kWh: [26.5, 27.2], epoch: 'g7', at: 232, chargeKey: 'cp9' })
  emitFrame(service, 236, 'GW1', 'bind', { bus: 'B2', key: 'cp9', stage: 'disconnected', epoch: 'b6', at: 233 })
  step('charge-B2-b6', 'B2 在释放后的 cp9 枪位实充 [2.5,2.8]kWh，车载互证，光伏 s12 [1.2,1.5] 可追溯归属 T9')

  const dispatchT9 = service.dispatchTrip({ tripId: 'T9', at: 238 })
  step('dispatch-T9-B2', 'T9 于 t=238 由交接后的 B2/D8 出库并出具凭据', {
    deliveryId: dispatchT9.delivery.id,
    carbonId: dispatchT9.carbon.id,
    pv: dispatchT9.carbon.pv.interval
  })

  // ------------------------------------------------------------ 东车库循环：B3 / GE1，不允许市电补齐
  service.setClock(270)
  service.addTrip({
    id: 'T10',
    from: 'east',
    earliest: 290,
    latest: 330,
    minSeats: 4,
    lift: false,
    routeKWh: [7, 9],
    gridAllowed: false,
    reason: '东车库常规接驳循环'
  })
  emitFrame(service, 276, 'yard-east', 'arrive', { bus: 'B3', driver: 'D9', at: 275 })
  emitFrame(service, 277, 'B3', 'energy', { kWh: [12.0, 13.0], epoch: 'h1', at: 276 })
  const beforeCharge = service.evaluateTrip('T10', { at: 277, phase: 'plan', assignment: { tripId: 'T10', bus: 'B3', driver: 'D9', assignedAt: 275 } })
  step('T10-energy-before', 'B3 初始可证下界 12.0 < 需用 13.0（路线上界9+保底4），必须补电', {
    ok: beforeCharge.ok,
    energyCheck: beforeCharge.checks.find((c) => c.code === 'energy-sufficiency')
  })

  const eastCheck = service.evaluateCharging({ portId: 'GE1', gunKey: 'cp11', busId: 'B3', at: 278, powerKw: 21 })
  step('check-GE1-B3', '东车库 GE1 单枪并发与 22kW 枪口上限核对', { ok: eastCheck.ok, blockers: eastCheck.blockers })
  emitFrame(service, 279, 'GE1', 'bind', { bus: 'B3', key: 'cp11', stage: 'connected', epoch: 'b7', at: 278 })
  emitFrame(service, 285, 'GE1', 'energy', { bus: 'B3', key: 'cp11', from: 278, to: 284, kWh: [2.0, 2.2] })
  emitFrame(service, 286, 'PV-east', 'source', { id: 's20', from: 278, to: 284, kWh: [1.5, 1.8] })
  emitFrame(service, 287, 'B3', 'energy', { kWh: [14.2, 15.0], epoch: 'h1', at: 284, chargeKey: 'cp11' })
  emitFrame(service, 288, 'GE1', 'bind', { bus: 'B3', key: 'cp11', stage: 'disconnected', epoch: 'b7', at: 285 })
  step('charge-B3-b7', 'B3 在东车库 GE1 由光伏 s20 补电 [1.5,1.8] 分量，枪侧 [2.0,2.2] 与车载互证')

  service.assignTrip({
    tripId: 'T10',
    bus: 'B3',
    driver: 'D9',
    at: 289,
    chargeGenerations: ['GE1/cp11/b7/B3'] // 开班前在 GE1 的光伏补电显式归属 T10
  })
  let gridDenied = null
  try {
    service.switchPowerSource({ tripId: 'T10', at: 289, target: 'grid' })
  } catch (error) {
    gridDenied = { code: error.code, message: error.message }
  }
  step('T10-grid-denied', 'T10 gridAllowed=false，市电补齐请求被学校政策拒绝', { denied: gridDenied })

  const dispatchT10 = service.dispatchTrip({ tripId: 'T10', at: 292 })
  step('dispatch-T10-B3', 'T10 于 t=292 由 B3/D9 在东车库出库，光伏份额归属 T10', {
    deliveryId: dispatchT10.delivery.id,
    carbonId: dispatchT10.carbon.id,
    pv: dispatchT10.carbon.pv.interval
  })

  const finalReport = buildReport(service)
  return {
    service,
    seedReport,
    finalReport,
    steps,
    receipts: service.receipts.map((r) => structuredClone(r))
  }
}
