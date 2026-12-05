// 本地值班服务核心：把场地资料、设备来件与值班员操作接成一条可反复办理的业务链。
//
// 设计要点（与 README / 任务说明对应）：
// - frames 原样保留每一条设备来件（补报、重送都在），派生状态按业务键幂等归并；
// - 所有能否出车的判断都基于“可证区间”的保守下界；
// - 充电约束同时检查枪口代次、实际功率、车在库、升降/隔离专用位与车库并发；
// - 来源表 replaces 不重复计量，光伏份额必须沿“来源区间 -> 充电代次 -> 车辆 -> 班次”追溯；
// - 出库后分别出具班次交付凭据与碳账户凭据（含少记/补记更正凭证）。

import {
  EPS,
  addIntervals,
  round3,
  toInterval
} from './interval.mjs'
import { DutyError, ErrorCode, fail } from './errors.mjs'
import {
  buildSessionViews,
  componentFromDevice,
  garageFromDevice,
  resolveEffectiveSources
} from './evidence.mjs'

function validateFrame(event, index) {
  const where = `第 ${index + 1} 条设备记录`
  const { receivedAt, device, type, payload } = event ?? {}
  if (!Number.isSafeInteger(receivedAt) || receivedAt < 0) {
    throw new DutyError(ErrorCode.INPUT_INVALID, `${where}：receivedAt 必须是非负安全整数`)
  }
  if (typeof device !== 'string' || !device) {
    throw new DutyError(ErrorCode.INPUT_INVALID, `${where}：device 不能为空`)
  }
  if (typeof type !== 'string' || !type) {
    throw new DutyError(ErrorCode.INPUT_INVALID, `${where}：type 不能为空`)
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new DutyError(ErrorCode.INPUT_INVALID, `${where}：payload 必须是对象`)
  }
}

export class DutyService {
  constructor({ site, now = 0 } = {}) {
    if (!site || typeof site !== 'object') {
      throw new DutyError(ErrorCode.INPUT_INVALID, '缺少场地资料 site')
    }
    for (const key of ['buses', 'garages', 'ports', 'trips']) {
      if (!site[key] || typeof site[key] !== 'object') {
        throw new DutyError(ErrorCode.INPUT_INVALID, `site.${key} 必须是对象`)
      }
    }
    this.site = structuredClone(site)
    // 资料里的班次/车辆以映射键给出，对象本身不带 id；统一补齐，
    // 这样把班次对象传给争用/筛查函数时不会丢失主键。
    for (const [id, def] of Object.entries(this.site.trips)) {
      if (def && typeof def === 'object' && def.id == null) def.id = id
    }
    for (const [id, def] of Object.entries(this.site.buses)) {
      if (def && typeof def === 'object' && def.id == null) def.id = id
    }
    this.clock = Number.isFinite(now) ? now : 0

    /** @type {Array<{seq:number,receivedAt:number,device:string,type:string,payload:object,raw:object}>} */
    this.frames = []
    this._frameSeq = 0
    this._logicalSeen = new Set()

    this.store = {
      arrivals: [], // 到库/读头记录（读头可能只报车牌，driver 为 null）
      departures: [], // 设备 dispatch：真正出库
      links: new Map(), // bus -> 最新 link 状态
      battery: [], // 车载电量快照
      binds: new Map(), // 连接代次 genId -> bind 聚合
      chunks: new Map(), // 枪侧电量块 chunkId -> record
      sources: new Map(), // 来源表记录 id -> record（含被 replaces 的旧记录）
      seats: [] // 现场乘客席/升降见证
    }

    this.tripOverrides = new Map() // 值班员新增班次
    this.busOverrides = new Map() // 值班员新增车辆
    this.assignments = new Map() // tripId -> 受理分配
    this.handovers = [] // 司机交接
    this.powerDecisions = new Map() // tripId -> 换电源决定
    this.tripSessions = new Map() // tripId -> Set(generationId) 显式归属
    this.sessionOwner = new Map() // generationId -> tripId（已结算归属，防重复计碳）
    this.facility = new Map() // portId -> { available, reason }

    this.actions = [] // 值班员操作流水
    this.deliveryRecords = [] // 值班员 dispatch 产生的交付记录
    this.deliveryByTrip = new Map()
    this.receipts = []
    this.receiptByTrip = new Map() // tripId -> { delivery, carbon }
    this.notices = []
  }

  setClock(at) {
    if (!Number.isFinite(at)) fail(ErrorCode.INPUT_INVALID, '时钟必须是数字分钟')
    this.clock = at
    return this
  }

  // ---------------------------------------------------------------- 来件接入

  /** 接入一条设备来件；原始帧永久保留，派生状态按业务键幂等归并。 */
  ingest(event) {
    validateFrame(event, this._frameSeq)
    const seq = ++this._frameSeq
    const frame = {
      seq,
      receivedAt: event.receivedAt,
      device: event.device,
      type: event.type,
      payload: event.payload,
      raw: event
    }
    this.frames.push(frame)
    if (event.receivedAt > this.clock) this.clock = event.receivedAt

    switch (event.type) {
      case 'arrive':
        this._applyArrive(frame)
        break
      case 'dispatch':
        this._applyDispatch(frame)
        break
      case 'seat':
        this._applySeat(frame)
        break
      case 'link':
        this._applyLink(frame)
        break
      case 'energy':
        this._applyEnergy(frame)
        break
      case 'bind':
        this._applyBind(frame)
        break
      case 'source':
        this._applySource(frame)
        break
      default:
        this._notice('unknown-frame-type', `未识别的来件类型 ${event.type}，已原样留存`, {
          seq,
          device: event.device
        })
    }
    return frame
  }

  /** 按收件顺序批量回放（loadInputs 得到的 events）。 */
  load(events) {
    if (!Array.isArray(events) || events.length === 0) {
      throw new DutyError(ErrorCode.INPUT_INVALID, '缺少设备记录 events')
    }
    events.forEach((event, index) => {
      try {
        this.ingest(event)
      } catch (error) {
        if (error instanceof DutyError && error.code === ErrorCode.INPUT_INVALID) {
          throw new DutyError(
            ErrorCode.INPUT_INVALID,
            `telemetry 第 ${index + 1} 条设备记录格式错误：${error.message}`,
            { index }
          )
        }
        throw error
      }
    })
    this.autoSettleDelivered()
    return this
  }

  _dedupe(key, apply) {
    if (this._logicalSeen.has(key)) return false
    this._logicalSeen.add(key)
    apply()
    return true
  }

  _notice(code, message, details = {}) {
    const notice = { code, message, details, at: this.clock }
    this.notices.push(notice)
    return notice
  }

  _applyArrive(frame) {
    const p = frame.payload
    const at = p.at ?? p.observedAt ?? p.sampleAt ?? p.readingAt
    if (!Number.isInteger(at)) {
      this._notice('arrive-missing-time', `到库来件缺少观测时间：${frame.seq}`, { seq: frame.seq })
      return
    }
    const garage = p.garage ?? garageFromDevice(frame.device, this.site)
    const plateOnly = p.driver == null || p.driver === ''
    this._dedupe(`arrive:${p.bus}:${at}:${p.driver ?? ''}:${frame.device}`, () => {
      this.store.arrivals.push({
        bus: p.bus,
        driver: p.driver ?? null,
        at,
        garage,
        reader: frame.device,
        seq: frame.seq,
        plateOnly,
        source: 'device'
      })
      if (plateOnly) {
        this._notice('plate-only-read', `读头 ${frame.device} 只报告车牌 ${p.bus}，司机交接需另行核对`, {
          bus: p.bus,
          at,
          seq: frame.seq
        })
      }
    })
  }

  _applyDispatch(frame) {
    const p = frame.payload
    const at = p.at ?? p.observedAt
    this._dedupe(`dispatch:${p.bus}:${p.trip}:${at}`, () => {
      this.store.departures.push({
        bus: p.bus,
        trip: p.trip,
        driver: p.driver ?? null,
        at,
        reader: frame.device,
        seq: frame.seq,
        source: 'device'
      })
    })
  }

  _applySeat(frame) {
    const p = frame.payload
    const at = p.at ?? p.observedAt ?? p.readingAt
    this._dedupe(`seat:${p.bus}:${p.trip}:${at}:${p.lift ?? ''}`, () => {
      this.store.seats.push({
        bus: p.bus,
        trip: p.trip,
        lift: p.lift ?? null,
        driver: p.driver ?? null,
        at,
        reader: frame.device,
        seq: frame.seq,
        seats: Number.isFinite(p.seats) ? p.seats : null,
        available: Number.isFinite(p.available) ? p.available : null,
        source: 'device'
      })
    })
  }

  _applyLink(frame) {
    const p = frame.payload
    const bus = p.bus ?? frame.device
    this.store.links.set(bus, { stage: p.stage, at: p.at ?? null, seq: frame.seq })
    if (p.stage === 'offline') {
      this._notice('gateway-offline', `车载网关 ${bus} 于 ${p.at} 分钟失联，补报回执需按代次核对`, {
        bus,
        at: p.at,
        seq: frame.seq
      })
    }
  }

  _applyEnergy(frame) {
    const p = frame.payload
    if (p.from != null && p.to != null && p.key) {
      const id = `${frame.device}/${p.key}/${p.bus}/${p.from}-${p.to}`
      const interval = toInterval(p.kWh, `energy#${frame.seq} kWh`)
      const existing = this.store.chunks.get(id)
      if (existing) {
        existing.interval = interval
        existing.seq = frame.seq
        return
      }
      this.store.chunks.set(id, {
        id,
        portId: frame.device,
        gunKey: p.key,
        bus: p.bus,
        from: p.from,
        to: p.to,
        interval,
        seq: frame.seq
      })
      return
    }
    if (p.at != null) {
      const bus = p.bus ?? frame.device
      const interval = toInterval(p.kWh, `battery#${frame.seq} kWh`)
      const key = `battery:${bus}:${p.epoch ?? ''}:${p.at}`
      this._dedupe(key, () => {
        this.store.battery.push({
          bus,
          at: p.at,
          epoch: p.epoch ?? null,
          interval,
          chargeKey: p.chargeKey ?? null,
          seq: frame.seq
        })
      })
      return
    }
    this._notice('energy-unrecognized', `energy 来件缺少区间或时刻字段：seq ${frame.seq}`, {
      seq: frame.seq
    })
  }

  _applyBind(frame) {
    const p = frame.payload
    const genId = `${frame.device}/${p.key}/${p.epoch}/${p.bus}`
    const existing = this.store.binds.get(genId)
    if (existing) {
      if (!existing.seqs.includes(frame.seq)) existing.seqs.push(frame.seq)
      existing.lastReceivedAt = frame.receivedAt
      if (p.stage === 'connected' && existing.connectedAt == null) existing.connectedAt = p.at
      if (p.stage === 'disconnected') existing.disconnectedAt = p.at
      return
    }
    this.store.binds.set(genId, {
      generationId: genId,
      portId: frame.device,
      gunKey: p.key,
      bus: p.bus,
      epoch: p.epoch,
      stage: p.stage,
      connectedAt: p.stage === 'connected' ? p.at : null,
      disconnectedAt: p.stage === 'disconnected' ? p.at : null,
      at: p.at ?? null,
      firstReceivedAt: frame.receivedAt,
      lastReceivedAt: frame.receivedAt,
      seqs: [frame.seq]
    })
  }

  _applySource(frame) {
    const p = frame.payload
    if (!p.id) {
      this._notice('source-missing-id', `来源表记录缺少 id：seq ${frame.seq}`, { seq: frame.seq })
      return
    }
    const interval = toInterval(p.kWh, `source ${p.id} kWh`)
    this.store.sources.set(p.id, {
      id: p.id,
      replaces: p.replaces ?? null,
      device: frame.device,
      garage: p.garage ?? garageFromDevice(frame.device, this.site),
      component: componentFromDevice(frame.device, p) ?? p.component ?? null,
      from: p.from,
      to: p.to,
      interval,
      seq: frame.seq
    })
    if (p.replaces) {
      this._notice(
        'source-replacement',
        `来源 ${p.id} 替换 ${p.replaces}（${p.from}-${p.to}），旧记录不重复计量`,
        {
          sourceId: p.id,
          replaces: p.replaces,
          interval,
          seq: frame.seq
        }
      )
    }
  }

  // ---------------------------------------------------------------- 资料接入（值班员/新资源）

  /** 登记一辆新实车（新班次循环可反复调用）。 */
  registerBus(bus) {
    const required = ['id', 'garage']
    for (const key of required) {
      if (bus?.[key] == null) fail(ErrorCode.INPUT_INVALID, `登记车辆缺少 ${key}`)
    }
    if (!this.site.garages[bus.garage]) {
      fail(ErrorCode.NOT_FOUND, `车库 ${bus.garage} 不存在`, { garage: bus.garage })
    }
    const record = {
      lift: false,
      places: 0,
      reserveKWh: 0,
      ...bus
    }
    this.site.buses[record.id] = record
    this.busOverrides.set(record.id, record)
    this.actions.push({ kind: 'register-bus', at: this.clock, bus: record.id })
    return record
  }

  /** 新增临时班次/接驳请求。 */
  addTrip(trip) {
    const required = ['id', 'from', 'earliest', 'latest', 'minSeats', 'routeKWh']
    for (const key of required) {
      if (trip?.[key] == null) fail(ErrorCode.INPUT_INVALID, `新增班次缺少 ${key}`)
    }
    if (this.site.trips[trip.id] || this.tripOverrides.has(trip.id)) {
      fail(ErrorCode.STATE_CONFLICT, `班次 ${trip.id} 已存在`, { tripId: trip.id })
    }
    if (!this.site.garages[trip.from]) {
      fail(ErrorCode.NOT_FOUND, `班次始发车库 ${trip.from} 不存在`, { garage: trip.from })
    }
    const record = {
      lift: false,
      gridAllowed: false,
      ...trip
    }
    toInterval(record.routeKWh, `trip ${record.id} routeKWh`)
    this.tripOverrides.set(record.id, record)
    this.actions.push({ kind: 'add-trip', at: this.clock, tripId: record.id })
    return record
  }

  tripDef(tripId) {
    return this.tripOverrides.get(tripId) ?? this.site.trips[tripId] ?? null
  }

  /** 值班员登记到库（读头只报车牌时 driver 可空）。 */
  arriveBus({ bus, driver = null, at, garage = null, reader = 'duty-operator' }) {
    if (!this.site.buses[bus]) fail(ErrorCode.NOT_FOUND, `车辆 ${bus} 未登记`, { bus })
    const when = at ?? this.clock
    const record = {
      bus,
      driver: driver ?? null,
      at: when,
      garage: garage ?? this.site.buses[bus].garage,
      reader,
      seq: null,
      plateOnly: driver == null,
      source: 'operator'
    }
    this.store.arrivals.push(record)
    this.actions.push({ kind: 'arrive', ...record })
    return record
  }

  /** 现场见证：乘客席数与轮椅升降资格（以现场见证为准）。 */
  recordWitness({ bus, trip, lift = 'ready', driver = null, at, seats = null, available = null, by = '现场见证' }) {
    if (!this.site.buses[bus]) fail(ErrorCode.NOT_FOUND, `车辆 ${bus} 未登记`, { bus })
    if (!this.tripDef(trip)) fail(ErrorCode.NOT_FOUND, `班次 ${trip} 不存在`, { trip })
    const when = at ?? this.clock
    const record = {
      bus,
      trip,
      lift,
      driver: driver ?? null,
      at: when,
      reader: by,
      seq: null,
      seats,
      available,
      source: 'operator'
    }
    this.store.seats.push(record)
    this.actions.push({ kind: 'seat-witness', ...record })
    return record
  }

  /** 受理班次并指定实车与司机；可同时把开班前的充电代次显式归属到本班次。 */
  assignTrip({ tripId, bus, driver = null, at, by = '值班员', chargeGenerations = [] }) {
    const trip = this.tripDef(tripId)
    if (!trip) fail(ErrorCode.NOT_FOUND, `班次 ${tripId} 不存在`, { tripId })
    if (!this.site.buses[bus]) fail(ErrorCode.NOT_FOUND, `车辆 ${bus} 未登记`, { bus })
    const when = at ?? this.clock
    const assignment = { tripId, bus, driver: driver ?? null, assignedAt: when, by }
    this.assignments.set(tripId, assignment)
    for (const generationId of chargeGenerations) {
      this.attributeSession({ tripId, generationId, at: when, by })
    }
    this.actions.push({ kind: 'assign', ...assignment })
    return this.evaluateTrip(tripId, { at: when, phase: 'plan' })
  }

  /** 司机交接记录（含读头只报车牌、网关带回旧回执后的司机核对）。 */
  recordHandover({ bus, fromDriver = null, toDriver, at, tripId = null, reason = '司机交接', by = '值班员' }) {
    if (!this.site.buses[bus]) fail(ErrorCode.NOT_FOUND, `车辆 ${bus} 未登记`, { bus })
    if (!toDriver) fail(ErrorCode.INPUT_INVALID, '交接必须给出接班干部 toDriver')
    const record = { bus, fromDriver, toDriver, at: at ?? this.clock, tripId, reason, by }
    this.handovers.push(record)
    this.actions.push({ kind: 'handover', ...record })
    return record
  }

  /** 显式把某充电代次的可追溯电源份额归属到指定班次（保留车型/班次键）。 */
  attributeSession({ tripId, generationId, at, by = '值班员' }) {
    if (!this.tripDef(tripId)) fail(ErrorCode.NOT_FOUND, `班次 ${tripId} 不存在`, { tripId })
    if (!this.store.binds.has(generationId)) {
      fail(ErrorCode.NOT_FOUND, `充电连接代次 ${generationId} 不存在`, { generationId })
    }
    if (this.sessionOwner.has(generationId) && this.sessionOwner.get(generationId) !== tripId) {
      fail(ErrorCode.STATE_CONFLICT, `充电代次 ${generationId} 已归属班次 ${this.sessionOwner.get(generationId)}，不得重复计碳`, {
        generationId,
        owner: this.sessionOwner.get(generationId)
      })
    }
    if (!this.tripSessions.has(tripId)) this.tripSessions.set(tripId, new Set())
    this.tripSessions.get(tripId).add(generationId)
    this.actions.push({ kind: 'attribute-session', tripId, generationId, at: at ?? this.clock, by })
    return true
  }

  /** 枪口/升降隔离专用位可用状态（维修、隔离时置为不可用）。 */
  setFacilityStatus(portId, { available, reason = '', at, by = '值班员' }) {
    if (!this.site.ports[portId]) fail(ErrorCode.NOT_FOUND, `枪口/端口 ${portId} 不存在`, { portId })
    const record = { portId, available: !!available, reason, at: at ?? this.clock, by }
    this.facility.set(portId, record)
    this.actions.push({ kind: 'facility-status', ...record })
    return record
  }

  /**
   * 时限内把不足的光伏份额换为符合学校允许条件的市电补齐。
   * 硬规则：目标为 grid 时班次必须 gridAllowed；决定时刻不得晚于班次最早发车。
   */
  switchPowerSource({ tripId, bus = null, at, target = 'grid', sourceId = null, reason = '光伏实供不足，按学校允许条件市电补齐', by = '值班员' }) {
    const trip = this.tripDef(tripId)
    if (!trip) fail(ErrorCode.NOT_FOUND, `班次 ${tripId} 不存在`, { tripId })
    const assignment = this.assignments.get(tripId) ?? this.resolveAssignment(tripId, at ?? this.clock)
    if (!assignment) {
      fail(ErrorCode.EVIDENCE_INSUFFICIENT, `班次 ${tripId} 尚未受理指定车辆与司机，不能办理换电源`, { tripId })
    }
    if (bus && assignment.bus !== bus) {
      fail(ErrorCode.STATE_CONFLICT, `换电源车辆 ${bus} 与受理车辆 ${assignment.bus} 不一致`, {
        tripId,
        assignmentBus: assignment.bus
      })
    }
    const when = at ?? this.clock
    if (when > trip.earliest + EPS) {
      fail(ErrorCode.DEADLINE_EXCEEDED, `已超过班次 ${tripId} 最早发车时刻 ${trip.earliest}，不能再换电源`, {
        at: when,
        deadline: trip.earliest
      })
    }
    if (target === 'grid' && trip.gridAllowed !== true) {
      fail(ErrorCode.POLICY_DENIED, `班次 ${tripId} 不允许市电补齐（gridAllowed=false）`, { tripId })
    }
    if (sourceId && !this.store.sources.has(sourceId)) {
      fail(ErrorCode.NOT_FOUND, `来源记录 ${sourceId} 不存在`, { sourceId })
    }
    const decision = {
      id: `PSW-${tripId}-${this.actions.length + 1}`,
      tripId,
      bus: assignment.bus,
      driver: assignment.driver,
      at: when,
      target,
      sourceId,
      reason,
      by,
      status: 'decided'
    }
    this.powerDecisions.set(tripId, decision)
    this.actions.push({ kind: 'power-switch', ...decision })
    this._notice('power-source-switched', `班次 ${tripId}（${assignment.bus}）于 ${when} 分钟换用 ${target} 电源：${reason}`, decision)
    return decision
  }

  // ---------------------------------------------------------------- 状态查询

  /** 车辆在某时刻是否在库及所在车库。离场以 dispatch/交付记录为准。 */
  presenceState(busId, at = this.clock, { strictLeaves = false } = {}) {
    const presenceEvents = [
      ...this.store.arrivals.filter((e) => e.bus === busId && e.at <= at),
      ...this.store.seats.filter((e) => e.bus === busId && e.at <= at)
    ]
    const leaveEvents = [
      ...this.store.departures.filter((e) => e.bus === busId && (strictLeaves ? e.at < at : e.at <= at)),
      ...this.deliveryRecords.filter((e) => e.bus === busId && (strictLeaves ? e.at < at : e.at <= at))
    ]
    const lastPresence = presenceEvents.reduce((m, e) => Math.max(m, e.at), -Infinity)
    const lastLeave = leaveEvents.reduce((m, e) => Math.max(m, e.at), -Infinity)
    const inGarage = Number.isFinite(lastPresence) && lastPresence > lastLeave
    const latestPresence = presenceEvents.sort((a, b) => b.at - a.at)[0] ?? null
    return {
      inGarage,
      sinceAt: Number.isFinite(lastPresence) ? lastPresence : null,
      garage: latestPresence?.garage ?? this.site.buses[busId]?.garage ?? null,
      lastPresenceAt: Number.isFinite(lastPresence) ? lastPresence : null,
      lastLeaveAt: Number.isFinite(lastLeave) ? lastLeave : null
    }
  }

  latestBattery(busId, at = this.clock) {
    const snapshots = this.store.battery.filter((b) => b.bus === busId && b.at <= at)
    return snapshots.sort((a, b) => b.at - a.at)[0] ?? null
  }

  /** 从现场见证/设备 dispatch 反推班次受理（资料里 T7 即由见证+出库共同确立）。 */
  resolveAssignment(tripId, at = this.clock) {
    const explicit = this.assignments.get(tripId)
    if (explicit && explicit.assignedAt <= at) return { ...explicit, source: 'assignment' }

    const witnesses = this.store.seats
      .filter((e) => e.trip === tripId && e.at <= at)
      .sort((a, b) => b.at - a.at)
    if (witnesses.length > 0) {
      const w = witnesses[0]
      return { tripId, bus: w.bus, driver: w.driver, assignedAt: w.at, source: 'witness', by: w.reader }
    }
    const dispatches = this.store.departures
      .filter((e) => e.trip === tripId && e.at <= at)
      .sort((a, b) => b.at - a.at)
    if (dispatches.length > 0) {
      const d = dispatches[0]
      return { tripId, bus: d.bus, driver: d.driver, assignedAt: d.at, source: 'dispatch', by: d.reader }
    }
    const delivered = this.deliveryByTrip.get(tripId)
    if (delivered) return { tripId, bus: delivered.bus, driver: delivered.driver, assignedAt: delivered.at, source: 'delivery' }
    return null
  }

  /** 单车对班次的车型/资格/电量/在库筛查（不含司机受理，用于争用分析）。 */
  screenBus(busId, trip, at = this.clock) {
    const bus = this.site.buses[busId]
    const checks = []
    const add = (code, ok, detail) => checks.push({ code, ok: !!ok, detail })
    if (!bus) return { busId, eligible: false, checks: [{ code: 'unknown-bus', ok: false }], failures: ['unknown-bus'] }

    const presence = this.presenceState(busId, at)
    add('in-garage', presence.inGarage, { presence })

    const garageOk = bus.garage === trip.from || presence.garage === trip.from
    add('garage-match', garageOk, { busGarage: bus.garage, tripFrom: trip.from, presenceGarage: presence.garage })

    add('lift-capability', trip.lift !== true || bus.lift === true, { busLift: bus.lift, tripLift: trip.lift })

    if (trip.lift === true) {
      const witnesses = this.store.seats
        .filter((e) => e.trip === trip.id && e.bus === busId && e.at <= at)
        .sort((a, b) => b.at - a.at)
      const w = witnesses[0]
      add('lift-witness', !!w && w.lift === 'ready', { witness: w ? { at: w.at, lift: w.lift, driver: w.driver } : null })
    }

    const seatLimit = this._observedSeatLimit(busId, trip.id, at)
    add('seat-capacity', bus.places >= trip.minSeats && seatLimit >= trip.minSeats, {
      places: bus.places,
      observedAvailable: seatLimit,
      minSeats: trip.minSeats
    })

    const snap = this.latestBattery(busId, at)
    const requiredHi = trip.routeKWh[1] + bus.reserveKWh
    const provable = snap ? snap.interval.lo : null
    const energyOk = !!snap && provable + EPS >= requiredHi
    add('energy-sufficiency', energyOk, {
      snapshotAt: snap?.at ?? null,
      energyInterval: snap?.interval ?? null,
      provableKwh: provable,
      requiredKwh: { lo: round3(trip.routeKWh[0] + bus.reserveKWh), hi: requiredHi },
      marginKwh: snap ? round3(snap.interval.lo - requiredHi) : null,
      reserveKWh: bus.reserveKWh
    })

    const overlap = this._occupancyOverlap(busId, trip, at)
    add('occupancy-window', overlap.length === 0, { overlaps: overlap })

    const failures = checks.filter((c) => !c.ok).map((c) => c.code)
    return { busId, eligible: failures.length === 0, checks, failures, presence, latestEnergy: snap }
  }

  _observedSeatLimit(busId, tripId, at) {
    const witnesses = this.store.seats
      .filter((e) => e.bus === busId && e.trip === tripId && e.at <= at)
      .sort((a, b) => b.at - a.at)
    const w = witnesses[0]
    if (w && Number.isFinite(w.available)) return w.available
    if (w && Number.isFinite(w.seats)) return w.seats
    return this.site.buses[busId]?.places ?? 0
  }

  /** 同车已受理/已交付班次与候选班次的时间窗重叠。 */
  _occupancyOverlap(busId, trip, at) {
    const others = []
    for (const [tripId, assignment] of this.assignments) {
      if (assignment.bus !== busId || tripId === trip.id) continue
      const def = this.tripDef(tripId)
      if (!def) continue
      others.push({ tripId, from: def.earliest, to: def.latest, status: 'accepted', at: assignment.assignedAt })
    }
    for (const dep of this.store.departures) {
      if (dep.bus !== busId || dep.trip === trip.id) continue
      const def = this.tripDef(dep.trip)
      if (!def) continue
      others.push({ tripId: dep.trip, from: def.earliest, to: def.latest, status: 'dispatched', at: dep.at })
    }
    for (const rec of this.deliveryRecords) {
      if (rec.bus !== busId || rec.tripId === trip.id) continue
      const def = this.tripDef(rec.tripId)
      if (!def) continue
      others.push({ tripId: rec.tripId, from: def.earliest, to: def.latest, status: 'delivered', at: rec.at })
    }
    return others.filter((o) => Math.max(o.from, trip.earliest) <= Math.min(o.to, trip.latest) + EPS)
  }

  /** 班次发车资格完整核对（含司机交接）。 */
  evaluateTrip(tripId, opts = {}) {
    const at = opts.at ?? this.clock
    const phase = opts.phase === 'dispatch' ? 'dispatch' : 'plan'
    const trip = opts.trip ?? this.tripDef(tripId)
    if (!trip) fail(ErrorCode.NOT_FOUND, `班次 ${tripId} 不存在`, { tripId })

    const assignment = opts.assignment ?? this.resolveAssignment(tripId, at)
    const checks = []
    const add = (code, ok, detail) => checks.push({ code, ok: !!ok, detail: detail ?? {} })

    const windowState = at < trip.earliest ? 'before-earliest' : at > trip.latest ? 'past-latest' : 'in-window'
    const windowOk = phase === 'dispatch' ? windowState === 'in-window' : at <= trip.latest + EPS
    add('time-window', windowOk, {
      at,
      earliest: trip.earliest,
      latest: trip.latest,
      state: windowState,
      phase
    })

    if (!assignment || !assignment.bus) {
      add('assignment', false, { reason: 'no-assignment' })
      return {
        tripId,
        trip,
        at,
        phase,
        assignment: null,
        ok: false,
        blockers: ['assignment'],
        checks
      }
    }
    add('assignment', true, { assignment })

    const bus = this.site.buses[assignment.bus]
    if (!bus) {
      add('unknown-bus', false, { bus: assignment.bus })
      return { tripId, trip, at, phase, assignment, ok: false, blockers: ['unknown-bus'], checks }
    }

    const presence = this.presenceState(assignment.bus, at, { strictLeaves: phase === 'dispatch' })
    add('in-garage', presence.inGarage, presence)

    const garageOk = bus.garage === trip.from || presence.garage === trip.from
    add('garage-match', garageOk, { busGarage: bus.garage, tripFrom: trip.from, presenceGarage: presence.garage })

    add('lift-capability', trip.lift !== true || bus.lift === true, { busLift: bus.lift, tripLift: trip.lift })

    if (trip.lift === true) {
      const witnesses = this.store.seats
        .filter((e) => e.trip === tripId && e.bus === assignment.bus && e.at <= at)
        .sort((a, b) => b.at - a.at)
      const w = witnesses[0]
      add('lift-witness', !!w && w.lift === 'ready', {
        witness: w ? { at: w.at, lift: w.lift, driver: w.driver, reader: w.reader } : null
      })
    }

    const seatLimit = this._observedSeatLimit(assignment.bus, tripId, at)
    add('seat-capacity', bus.places >= trip.minSeats && seatLimit >= trip.minSeats, {
      places: bus.places,
      observedAvailable: seatLimit,
      minSeats: trip.minSeats
    })

    add('driver-assignment', typeof assignment.driver === 'string' && assignment.driver.length > 0, {
      driver: assignment.driver ?? null,
      source: assignment.source ?? 'explicit'
    })

    // 司机交接一致性：见证/出库署名与受理司机不同时，必须有覆盖该时刻的交接记录。
    const attestations = [
      ...this.store.seats.filter((e) => e.trip === tripId && e.bus === assignment.bus && e.at <= at),
      ...this.store.departures.filter((e) => e.trip === tripId && e.bus === assignment.bus && e.at <= at)
    ]
      .map((e) => ({ driver: e.driver, at: e.at }))
      .filter((e) => e.driver)
      .sort((a, b) => b.at - a.at)
    const latestAttestation = attestations[0] ?? null
    let driverConsistent = true
    let driverDetail = { latestAttestation }
    if (latestAttestation && assignment.driver && latestAttestation.driver !== assignment.driver) {
      const handedOver = this.handovers.some(
        (h) =>
          h.bus === assignment.bus &&
          h.toDriver === assignment.driver &&
          h.at <= at &&
          (h.tripId == null || h.tripId === tripId)
      )
      driverConsistent = handedOver
      driverDetail = { ...driverDetail, mismatch: true, handoverCovered: handedOver }
    }
    add('driver-consistency', driverConsistent, driverDetail)

    const snap = this.latestBattery(assignment.bus, at)
    const required = { lo: round3(trip.routeKWh[0] + bus.reserveKWh), hi: round3(trip.routeKWh[1] + bus.reserveKWh) }
    const provable = snap ? snap.interval.lo : null
    const energyOk = !!snap && provable + EPS >= required.hi
    add('energy-sufficiency', energyOk, {
      snapshotAt: snap?.at ?? null,
      energyInterval: snap?.interval ?? null,
      provableKwh: provable,
      requiredKwh: required,
      marginKwh: snap ? round3(snap.interval.lo - required.hi) : null,
      routeInterval: trip.routeKWh,
      reserveKWh: bus.reserveKWh
    })

    const overlap = this._occupancyOverlap(assignment.bus, trip, at)
    add('occupancy-window', overlap.length === 0, { overlaps: overlap })

    const blockers = checks.filter((c) => !c.ok).map((c) => c.code)
    return {
      tripId,
      trip,
      at,
      phase,
      assignment,
      bus: { id: bus.id, lift: bus.lift, places: bus.places, reserveKWh: bus.reserveKWh, garage: bus.garage },
      checks,
      blockers,
      ok: blockers.length === 0
    }
  }

  /** 临时请求的争用分析：给出每辆同型车的筛查结果与已受理占用。 */
  checkContention(tripOrId, at = this.clock) {
    const trip = typeof tripOrId === 'string' ? this.tripDef(tripOrId) : tripOrId
    if (!trip) fail(ErrorCode.NOT_FOUND, `班次 ${tripOrId} 不存在`)
    const candidates = Object.keys(this.site.buses).map((busId) => {
      const screen = this.screenBus(busId, trip, at)
      const bus = this.site.buses[busId]
      return {
        busId,
        garage: bus.garage,
        lift: bus.lift,
        places: bus.places,
        eligible: screen.eligible,
        failures: screen.failures,
        checks: screen.checks
      }
    })
    const eligible = candidates.filter((c) => c.eligible).map((c) => c.busId)
    return {
      trip: { id: trip.id ?? '(draft)', from: trip.from, earliest: trip.earliest, latest: trip.latest, lift: trip.lift, minSeats: trip.minSeats },
      at,
      eligibleBuses: eligible,
      contended: eligible.length === 0,
      candidates
    }
  }

  // ---------------------------------------------------------------- 充电资源约束

  /**
   * 充电可行性：枪口/代次、实际功率上限、车在库、升降专用位与隔离设施、
   * 同枪/同 bay 占用、车库并发、来源容量。
   */
  evaluateCharging({ portId, gunKey = null, busId, at = this.clock, powerKw = null, pvKw = null, gridKw = null }) {
    const checks = []
    const add = (code, ok, detail) => checks.push({ code, ok: !!ok, detail: detail ?? {} })
    const port = this.site.ports[portId]
    add('port-exists', !!port, { portId })
    if (!port) return { ok: false, checks, blockers: ['port-exists'] }

    const garageId = Object.entries(this.site.garages).find(([, g]) => (g.ports ?? []).includes(portId))?.[0] ?? null
    const garage = garageId ? this.site.garages[garageId] : null
    add('port-in-garage', !!garage, { portId, garageId })

    const bus = this.site.buses[busId]
    add('bus-exists', !!bus, { busId })

    const presence = this.presenceState(busId, at)
    add('bus-in-garage', presence.inGarage, presence)

    const facility = this.facility.get(portId)
    add('facility-available', !facility || facility.available !== false, { facility: facility ?? { available: true } })

    if (port.requiresLiftBay) {
      add('lift-bay-qualification', bus?.lift === true, { requiresLiftBay: true, busLift: bus?.lift ?? null })
    }

    const views = buildSessionViews(this.store, this.site)
    const activeHere = views.filter((v) => v.portId === portId &&
      (v.connectedAt != null && v.connectedAt <= at) &&
      (v.disconnectedAt == null || v.disconnectedAt > at) &&
      !v.staleReplay)

    const sameGun = gunKey ? activeHere.filter((v) => v.gunKey === gunKey) : []
    add('gun-free', sameGun.length === 0, { gunKey, active: sameGun.map((v) => v.generationId) })

    // GW1 这类 requiresLiftBay 的专用位按一个物理 bay 计：同端口任意未关闭代次都占用该位。
    const bayOccupants = port.requiresLiftBay ? activeHere : sameGun
    add('bay-free', bayOccupants.length === 0, {
      requiresLiftBay: !!port.requiresLiftBay,
      occupants: bayOccupants.map((v) => ({ generationId: v.generationId, bus: v.bus, gunKey: v.gunKey }))
    })

    const garageActive = garage ? views.filter((v) =>
      v.garage === garageId &&
      v.connectedAt != null && v.connectedAt <= at &&
      (v.disconnectedAt == null || v.disconnectedAt > at) &&
      !v.staleReplay) : []
    add('garage-concurrency', garage && garageActive.length < garage.maxConcurrent, {
      garageId,
      active: garageActive.length,
      maxConcurrent: garage?.maxConcurrent ?? null
    })

    if (powerKw != null) {
      add('port-power-limit', powerKw <= port.maxKw + EPS, { powerKw, maxKw: port.maxKw })
    }
    if (garage && pvKw != null) {
      add('pv-capacity', pvKw <= garage.pvKw + EPS, { pvKw, pvKwLimit: garage.pvKw })
    }
    if (garage && gridKw != null) {
      add('grid-capacity', gridKw <= garage.gridKw + EPS, { gridKw, gridKwLimit: garage.gridKw })
    }

    const blockers = checks.filter((c) => !c.ok).map((c) => c.code)
    return {
      ok: blockers.length === 0,
      blockers,
      checks,
      port: { id: portId, ...port },
      garage: garageId ? { id: garageId, ...garage } : null,
      activeSessions: activeHere.map((v) => v.generationId)
    }
  }

  // ---------------------------------------------------------------- 出库与凭据

  /** 值班员办理真正出库：完整核对通过后才出具交付与碳凭据。 */
  dispatchTrip(input) {
    const { tripId, at, driver = null, by = '值班员' } = input
    const when = at ?? this.clock
    const existing = this.receiptByTrip.get(tripId)
    if (existing) {
      return { ...existing, alreadyIssued: true }
    }
    const evaluation = this.evaluateTrip(tripId, { at: when, phase: 'dispatch', ...(driver ? { assignment: { ...this.resolveAssignment(tripId, when), driver } } : {}) })
    if (!evaluation.ok) {
      throw new DutyError(
        ErrorCode.EVIDENCE_INSUFFICIENT,
        `班次 ${tripId} 发车条件不满足，不能出库`,
        { tripId, blockers: evaluation.blockers, checks: evaluation.checks }
      )
    }
    const assignment = evaluation.assignment
    const record = {
      tripId,
      bus: assignment.bus,
      driver: assignment.driver,
      at: when,
      source: 'operator-dispatch',
      by,
      evaluation
    }
    this.deliveryRecords.push(record)
    this.deliveryByTrip.set(tripId, record)
    this.actions.push({ kind: 'dispatch', tripId, bus: record.bus, driver: record.driver, at: when, by })
    const receipts = this._issueReceipts(record)
    this.clock = Math.max(this.clock, when)
    return { delivery: receipts.delivery, carbon: receipts.carbon, evaluation, alreadyIssued: false }
  }

  /** 回放时对 telemetry 中已经出现的 dispatch 帧自动核销出凭据（幂等）。 */
  autoSettleDelivered() {
    for (const dep of this.store.departures) {
      if (this.receiptByTrip.has(dep.trip)) continue
      const evaluation = this.evaluateTrip(dep.trip, {
        at: dep.at,
        phase: 'dispatch',
        assignment: { tripId: dep.trip, bus: dep.bus, driver: dep.driver, assignedAt: dep.at, source: 'dispatch' }
      })
      if (!evaluation.ok) {
        this._notice('dispatch-not-settled', `设备出库 ${dep.trip}/${dep.bus} 未通过发车核对，暂不出凭据`, {
          tripId: dep.trip,
          bus: dep.bus,
          at: dep.at,
          blockers: evaluation.blockers
        })
        continue
      }
      const record = {
        tripId: dep.trip,
        bus: dep.bus,
        driver: dep.driver,
        at: dep.at,
        source: 'device-dispatch',
        reader: dep.reader,
        seq: dep.seq,
        evaluation
      }
      this.deliveryRecords.push(record)
      this.deliveryByTrip.set(dep.trip, record)
      this._issueReceipts(record)
    }
  }

  _sessionsForTrip(record) {
    const views = buildSessionViews(this.store, this.site)
    const explicit = this.tripSessions.get(record.tripId) ?? new Set()
    const assignment = this.assignments.get(record.tripId)
    const selected = []
    const skipped = []
    for (const view of views) {
      if (view.bus !== record.bus || view.staleReplay) continue
      const owner = this.sessionOwner.get(view.generationId)
      if (owner && owner !== record.tripId) {
        skipped.push({ generationId: view.generationId, owner })
        continue
      }
      const explicitly = explicit.has(view.generationId)
      const afterAccept = assignment && view.connectedAt != null && view.connectedAt >= assignment.assignedAt
      if (explicitly || afterAccept) selected.push(view)
    }
    return { selected, skipped }
  }

  _issueReceipts(record) {
    const trip = this.tripDef(record.tripId)
    const bus = this.site.buses[record.bus]
    const snap = this.latestBattery(record.bus, record.at)
    const checks = record.evaluation?.checks ?? []

    const delivery = {
      id: `DLV-${record.tripId}`,
      kind: 'trip-delivery',
      title: '班次交付凭据',
      tripId: record.tripId,
      busId: record.bus,
      busModel: { lift: bus?.lift ?? null, places: bus?.places ?? null, garage: bus?.garage ?? null },
      driverId: record.driver,
      departedAt: record.at,
      window: { earliest: trip.earliest, latest: trip.latest },
      routeKWh: trip.routeKWh,
      reserveKWh: bus?.reserveKWh ?? null,
      energyEvidence: snap
        ? { at: snap.at, epoch: snap.epoch, interval: snap.interval, provableKwh: snap.interval.lo }
        : null,
      requiredKwh: {
        lo: round3(trip.routeKWh[0] + (bus?.reserveKWh ?? 0)),
        hi: round3(trip.routeKWh[1] + (bus?.reserveKWh ?? 0))
      },
      checks: checks.map((c) => ({ code: c.code, ok: c.ok })),
      source: record.source,
      issuedAt: record.at,
      issuedBy: record.by ?? record.reader ?? 'duty-service'
    }

    const { selected, skipped } = this._sessionsForTrip(record)
    const pvEntries = []
    const gridEntries = []
    const adjustments = []
    const adjustmentKeys = new Set()
    let pvTotal = { lo: 0, hi: 0 }
    let gridTotal = { lo: 0, hi: 0 }

    for (const session of selected) {
      this.sessionOwner.set(session.generationId, record.tripId)
      for (const line of session.pvLines) {
        pvTotal = addIntervals(pvTotal, line.attributedInterval)
        pvEntries.push({
          sourceId: line.sourceId,
          device: line.device,
          generationId: session.generationId,
          gunKey: session.gunKey,
          portId: session.portId,
          time: { from: line.from, to: line.to },
          sourceInterval: line.sourceInterval,
          attributedInterval: line.attributedInterval,
          replacement: line.replacement ?? null
        })
        if (line.replacement && !adjustmentKeys.has(line.replacement.replacementId)) {
          adjustmentKeys.add(line.replacement.replacementId)
          adjustments.push({
            kind: 'carbon-source-correction',
            voucherId: `CRJ-${line.replacement.replacementId}`,
            ...line.replacement,
            tripId: record.tripId,
            busId: record.bus
          })
        }
      }
      for (const line of session.gridLines) {
        gridTotal = addIntervals(gridTotal, line.attributedInterval)
        gridEntries.push({
          sourceId: line.sourceId,
          device: line.device,
          generationId: session.generationId,
          gunKey: session.gunKey,
          portId: session.portId,
          time: { from: line.from, to: line.to },
          sourceInterval: line.sourceInterval,
          attributedInterval: line.attributedInterval
        })
      }
    }

    const carbon = {
      id: `CRB-${record.tripId}`,
      kind: 'carbon-account',
      title: '碳账户核销凭据',
      tripId: record.tripId,
      busId: record.bus,
      driverId: record.driver,
      issuedAt: record.at,
      convention: '仅把沿 来源区间→充电代次(枪口/代次/车/时间)→本班次 可追溯链核销的光伏计入活动账户；replaces 以最新更正为准，旧记录不重复计量；市电补齐只记电源分量，不生成光伏份额。',
      pv: { interval: pvTotal, lines: pvEntries },
      grid: { interval: gridTotal, lines: gridEntries },
      adjustmentVouchers: adjustments,
      underRecorded: adjustments.some((a) => a.direction === 'correction-up'),
      overRecordedCorrected: adjustments.some((a) => a.direction === 'correction-down'),
      skippedSessions: skipped
    }

    this.receipts.push(delivery, carbon)
    this.receiptByTrip.set(record.tripId, { delivery, carbon })
    return { delivery, carbon }
  }

  // ---------------------------------------------------------------- 交班查询

  busView(busId, at = this.clock) {
    const bus = this.site.buses[busId]
    if (!bus) fail(ErrorCode.NOT_FOUND, `车辆 ${busId} 未登记`, { busId })
    const presence = this.presenceState(busId, at)
    const snap = this.latestBattery(busId, at)
    const routeRange = snap
      ? { lo: round3(Math.max(0, snap.interval.lo - bus.reserveKWh)), hi: round3(Math.max(0, snap.interval.hi - bus.reserveKWh)) }
      : null

    const sessions = buildSessionViews(this.store, this.site)
      .filter((v) => v.bus === busId)
      .map((v) => ({
        generationId: v.generationId,
        portId: v.portId,
        gunKey: v.gunKey,
        epoch: v.epoch,
        connectedAt: v.connectedAt,
        disconnectedAt: v.disconnectedAt,
        evidenceStatus: v.evidenceStatus,
        effectiveInterval: v.effectiveInterval,
        reconciliationStatus: v.status,
        gunInterval: v.gunInterval,
        pv: v.pvLines.map((l) => ({ sourceId: l.sourceId, interval: l.attributedInterval, replacement: l.replacement })),
        grid: v.gridLines.map((l) => ({ sourceId: l.sourceId, interval: l.attributedInterval })),
        chunks: v.chunks.map((c) => ({ id: c.id, from: c.from, to: c.to, interval: c.interval, powerKw: c.powerKw, powerWithinPort: c.powerWithinPort }))
      }))

    const shifts = []
    for (const a of this.assignments.values()) {
      if (a.bus !== busId) continue
      const def = this.tripDef(a.tripId)
      shifts.push({ tripId: a.tripId, role: 'accepted', driver: a.driver, assignedAt: a.assignedAt, window: def ? [def.earliest, def.latest] : null })
    }
    for (const d of this.store.departures.filter((e) => e.bus === busId)) {
      shifts.push({ tripId: d.trip, role: 'dispatched-device', driver: d.driver, departedAt: d.at, reader: d.reader })
    }
    for (const d of this.deliveryRecords.filter((e) => e.bus === busId)) {
      shifts.push({ tripId: d.tripId, role: 'delivered', driver: d.driver, departedAt: d.at, source: d.source })
    }

    const compatibleTrips = Object.values({ ...this.site.trips, ...Object.fromEntries(this.tripOverrides) })
      .filter((t) => t.from === bus.garage || presence.garage === t.from)
      .filter((t) => t.lift !== true || bus.lift === true)
      .filter((t) => bus.places >= t.minSeats)
      .filter((t) => !routeRange || routeRange.lo + EPS >= t.routeKWh[1])
      .map((t) => t.id)

    return {
      busId,
      model: bus,
      at,
      presence,
      latestEnergy: snap ? { at: snap.at, epoch: snap.epoch, interval: snap.interval } : null,
      reserveKWh: bus.reserveKWh,
      remainingRouteRangeKwh: routeRange,
      compatibleTrips,
      sessions,
      shifts,
      driverHandovers: this.handovers.filter((h) => h.bus === busId),
      receipts: this.receipts.filter((r) => r.busId === busId).map((r) => ({ id: r.id, kind: r.kind, tripId: r.tripId, issuedAt: r.issuedAt }))
    }
  }

  portView(portId, at = this.clock) {
    const port = this.site.ports[portId]
    if (!port) fail(ErrorCode.NOT_FOUND, `端口 ${portId} 不存在`, { portId })
    const garageEntry = Object.entries(this.site.garages).find(([, g]) => (g.ports ?? []).includes(portId))
    const views = buildSessionViews(this.store, this.site).filter((v) => v.portId === portId)
    const active = views.filter((v) =>
      !v.staleReplay && v.connectedAt != null && v.connectedAt <= at &&
      (v.disconnectedAt == null || v.disconnectedAt > at))
    return {
      portId,
      port,
      garage: garageEntry?.[0] ?? null,
      facility: this.facility.get(portId) ?? { portId, available: true },
      at,
      activeGenerations: active.map((v) => ({ generationId: v.generationId, bus: v.bus, gunKey: v.gunKey, epoch: v.epoch, connectedAt: v.connectedAt })),
      history: views.map((v) => ({
        generationId: v.generationId,
        bus: v.bus,
        gunKey: v.gunKey,
        connectedAt: v.connectedAt,
        disconnectedAt: v.disconnectedAt,
        evidenceStatus: v.evidenceStatus,
        effectiveInterval: v.effectiveInterval,
        reconciliationStatus: v.status
      }))
    }
  }

  sourceLedger() {
    const { effective, superseded } = resolveEffectiveSources(this.store.sources)
    return {
      effective: [...effective.values()].map((s) => ({ ...s })),
      superseded: [...superseded.values()].map(({ record, replacedBy }) => ({ ...record, replacedBy }))
    }
  }

  receipt(tripId) {
    return this.receiptByTrip.get(tripId) ?? null
  }
}

export { DutyError, ErrorCode }
