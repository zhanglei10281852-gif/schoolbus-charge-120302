// 证据核销（纯函数）：
// 1. 枪口连接代次 (device/port + gun key + epoch + bus) 与充电量区间关联；
// 2. 车载电量快照与枪侧电量互相印证，得到“可证充入区间”；
// 3. 来源表 replaces 链只保留最新一份，绝不重复计量；
// 4. 来源区间按时间重叠归属到具体充电代次，保留车型/班次归属所需的全部键。

import {
  EPS,
  addIntervals,
  correctionDelta,
  energyToPowerKw,
  intersectIntervals,
  overlapMinutes,
  prorateEnergy,
  subtractIntervals
} from './interval.mjs'

/** 设备名 -> 车库（PV-west / GRID-west / yard-west / 端口 GW1 等）。 */
export function garageFromDevice(device, site) {
  if (!device) return null
  for (const [garageId, garage] of Object.entries(site.garages ?? {})) {
    if (Array.isArray(garage.ports) && garage.ports.includes(device)) return garageId
  }
  const match = String(device).match(/(?:^|[-_])(west|east)$/i)
  return match ? match[1].toLowerCase() : null
}

/** 设备/载荷 -> 电源分量。 */
export function componentFromDevice(device, payload = {}) {
  if (payload.component === 'pv' || payload.component === 'grid') return payload.component
  const name = String(device ?? '').toUpperCase()
  if (name.startsWith('PV')) return 'pv'
  if (name.startsWith('GRID')) return 'grid'
  return null
}

/**
 * 展开 replaces 链：没有被任何更新记录指向的来源为“当前有效”，
 * 被替换的旧记录全部留存但不参与计量。
 */
export function resolveEffectiveSources(sources) {
  const all = sources instanceof Map ? [...sources.values()] : [...sources]
  const replacedBy = new Map() // 旧 id -> 新 id
  for (const rec of all) {
    if (rec.replaces) replacedBy.set(rec.replaces, rec.id)
  }
  const effective = new Map()
  const superseded = new Map()
  for (const rec of all) {
    if (replacedBy.has(rec.id)) superseded.set(rec.id, { record: rec, replacedBy: replacedBy.get(rec.id) })
    else effective.set(rec.id, rec)
  }
  return { effective, superseded, replacedBy }
}

function generationIdOf(bind) {
  return `${bind.portId}/${bind.gunKey}/${bind.epoch}/${bind.bus}`
}

/**
 * 识别迟到重送的旧插枪回执。
 * 典型陷阱：GW1 先上报 B1/cp9/b4 的新代次（观察 98，收件 99），
 * 随后才补来 B2/cp6/b2 的旧代次（观察 61，收件 143），且没有任何
 * 对应的枪侧电量或车载 chargeKey 反馈。它只能留痕，不能占用枪口、
 * 不能证明 B2 正在充电，更不能把能量记到 B2 头上。
 */
export function classifyGenerations(binds, chunks, batteries) {
  const result = new Map()
  const chunkKeys = new Set(chunks.map((c) => `${c.portId}|${c.gunKey}|${c.bus}`))
  const feedbackKeys = new Set(
    batteries.filter((b) => b.chargeKey).map((b) => `${b.bus}|${b.chargeKey}`)
  )

  for (const gen of binds) {
    const id = generationIdOf(gen)
    const reasons = []
    const hasChunk = chunkKeys.has(`${gen.portId}|${gen.gunKey}|${gen.bus}`)
    const hasVehicleFeedback = feedbackKeys.has(`${gen.bus}|${gen.gunKey}`)

    const olderObservationReportedLate = binds.some((other) => {
      if (other === gen || other.portId !== gen.portId) return false
      if (other.connectedAt == null || gen.connectedAt == null) return false
      return other.connectedAt > gen.connectedAt && other.firstReceivedAt < gen.firstReceivedAt
    })

    if (olderObservationReportedLate) reasons.push('late-replay-of-older-generation')
    if (!hasChunk && !hasVehicleFeedback) reasons.push('no-correlated-energy-feedback')

    const staleReplay = olderObservationReportedLate && !hasChunk && !hasVehicleFeedback
    result.set(id, {
      generationId: id,
      staleReplay,
      backfilled: olderObservationReportedLate && !staleReplay,
      reasons
    })
  }
  return result
}

/** 把一条连接代次下的枪侧电量块与车载快照对账。 */
export function reconcileSession(gen, genChunks, busBatteries) {
  const notes = []
  let gunInterval = { lo: 0, hi: 0 }
  for (const chunk of genChunks) gunInterval = addIntervals(gunInterval, chunk.interval)
  const hasGunEnergy = genChunks.length > 0 && gunInterval.hi > 0

  // 基线：连接之前最近的车载电量快照；反馈：本次代次生命周期内、带同一 chargeKey 的最晚快照。
  // 时间窗必须按代次封闭，否则下一次充电的快照会污染上一代次的对账。
  const before = busBatteries
    .filter((b) => gen.connectedAt == null || b.at <= gen.connectedAt)
    .sort((a, b) => a.at - b.at)
  const baseline = before.length > 0 ? before[before.length - 1] : null
  const sessionEnd = gen.disconnectedAt ?? null
  const feedbacks = busBatteries
    .filter((b) => b.chargeKey === gen.gunKey)
    .filter((b) => gen.connectedAt == null || b.at >= gen.connectedAt)
    .filter((b) => sessionEnd == null || b.at <= sessionEnd)
    .sort((a, b) => a.at - b.at)
  const feedback = feedbacks.length > 0 ? feedbacks[feedbacks.length - 1] : null

  let vehicle = null
  let effectiveInterval = null
  let status = 'no-energy'

  if (baseline && feedback) {
    const delta = subtractIntervals(feedback.interval, baseline.interval)
    const vehicleDelta = { lo: Math.max(0, delta.lo), hi: Math.max(0, delta.hi) }
    vehicle = {
      baselineAt: baseline.at,
      baselineInterval: baseline.interval,
      feedbackAt: feedback.at,
      feedbackInterval: feedback.interval,
      deltaInterval: vehicleDelta
    }
    if (hasGunEnergy) {
      const overlap = intersectIntervals(gunInterval, vehicleDelta)
      if (overlap) {
        effectiveInterval = overlap
        status = 'corroborated'
      } else {
        status = 'conflict'
        notes.push('车载电量增量区间与枪侧充电区间不相交，不能形成可证充入量')
      }
    } else {
      effectiveInterval = vehicleDelta
      status = 'vehicle-only'
      notes.push('缺少枪侧电量块，仅有车载反馈')
    }
  } else if (hasGunEnergy) {
    effectiveInterval = gunInterval
    status = 'gun-only'
    notes.push('缺少可配对的车载前后电量快照，按枪侧代次证据入账但未获车载印证')
  }

  return { gunInterval: hasGunEnergy ? gunInterval : null, vehicle, effectiveInterval, status, notes }
}

function sourceLinesForSession(gen, chunks, effectiveSources, allSources, site) {
  const garage = garageFromDevice(gen.portId, site)
  const lines = []
  for (const source of effectiveSources.values()) {
    if (source.garage !== garage) continue
    const component = componentFromDevice(source.device, source.payload ?? {}) || source.component
    if (component !== 'pv' && component !== 'grid') continue

    let interval = { lo: 0, hi: 0 }
    const segments = []
    for (const chunk of chunks) {
      const time = { from: chunk.from, to: chunk.to }
      if (overlapMinutes(source, time) <= 0) continue
      const part = prorateEnergy(source.interval, source, time)
      if (!part) continue
      interval = addIntervals(interval, part)
      segments.push({ chunkId: chunk.id, overlapMinutes: overlapMinutes(source, time), interval: part })
    }
    if (interval.hi <= 0) continue

    const predecessor = source.replaces ? allSources.get(source.replaces) : null
    let adjustment = null
    if (predecessor) {
      const delta = correctionDelta(source.interval, predecessor.interval)
      adjustment = {
        replacedId: predecessor.id,
        replacementId: source.id,
        deltaInterval: delta,
        direction: delta.hi < -EPS ? 'correction-down' : delta.lo > EPS ? 'correction-up' : 'unchanged'
      }
    }
    lines.push({
      sourceId: source.id,
      device: source.device,
      component,
      garage,
      from: source.from,
      to: source.to,
      sourceInterval: source.interval,
      attributedInterval: interval,
      segments,
      replacement: adjustment
    })
  }
  return lines
}

/** 电量块与连接代次的时间窗重叠分钟（代次窗口 [connectedAt, disconnectedAt?]）。 */
function chunkGenerationOverlap(chunk, gen) {
  if (chunk.portId !== gen.portId || chunk.gunKey !== gen.gunKey || chunk.bus !== gen.bus) return 0
  if (gen.connectedAt == null) return 0
  const windowEnd = gen.disconnectedAt ?? Number.MAX_SAFE_INTEGER
  const start = Math.max(chunk.from, gen.connectedAt)
  const end = Math.min(chunk.to, windowEnd)
  return Math.max(0, end - start)
}

/**
 * 生成全部连接代次的对账视图（报告、查询、碳结算共用）。
 * 枪侧电量块本身不带 epoch，必须用“同枪口/同车 + 落在连接代次时间窗内”
 * 把块唯一归到代次，否则换车/换代次后会把前后两段电量重复挂到同一代次。
 */
export function buildSessionViews(store, site) {
  const classifications = classifyGenerations(
    [...store.binds.values()],
    [...store.chunks.values()],
    store.battery
  )
  const { effective } = resolveEffectiveSources(store.sources)
  const portGarage = new Map()
  for (const [garageId, garage] of Object.entries(site.garages ?? {})) {
    for (const portId of garage.ports ?? []) portGarage.set(portId, garageId)
  }

  // 每个电量块归到重叠最大的连接代次（唯一归属，防止跨代次重复计量）。
  const chunkOwner = new Map()
  for (const chunk of store.chunks.values()) {
    let best = null
    let bestOverlap = 0
    for (const gen of store.binds.values()) {
      const overlap = chunkGenerationOverlap(chunk, gen)
      if (overlap > bestOverlap || (overlap === bestOverlap && overlap > 0 && best == null)) {
        bestOverlap = overlap
        best = gen
      }
    }
    if (best && bestOverlap > 0) chunkOwner.set(chunk.id, best.generationId)
  }

  const views = []
  for (const gen of store.binds.values()) {
    const classification = classifications.get(generationIdOf(gen))
    const genChunks = [...store.chunks.values()].filter(
      (c) => chunkOwner.get(c.id) === gen.generationId
    )
    const busBatteries = store.battery.filter((b) => b.bus === gen.bus)
    const reconciliation = reconcileSession(gen, genChunks, busBatteries)

    const chunkViews = genChunks.map((chunk) => {
      const minutes = chunk.to - chunk.from
      const powerKw = minutes > 0 ? energyToPowerKw(chunk.interval, minutes) : null
      const port = site.ports?.[gen.portId]
      const powerWithinPort = !powerKw || !port || powerKw.hi <= port.maxKw + EPS
      return {
        id: chunk.id,
        from: chunk.from,
        to: chunk.to,
        interval: chunk.interval,
        powerKw,
        portMaxKw: port?.maxKw ?? null,
        powerWithinPort
      }
    })

    const lines = sourceLinesForSession(gen, genChunks, effective, store.sources, site)
    const pvLines = lines.filter((l) => l.component === 'pv')
    const gridLines = lines.filter((l) => l.component === 'grid')

    let evidenceStatus
    if (classification.staleReplay) evidenceStatus = 'staleReplay'
    else if (gen.disconnectedAt != null) evidenceStatus = 'closed'
    else evidenceStatus = 'open'

    views.push({
      generationId: generationIdOf(gen),
      portId: gen.portId,
      gunKey: gen.gunKey,
      bus: gen.bus,
      epoch: gen.epoch,
      connectedAt: gen.connectedAt,
      disconnectedAt: gen.disconnectedAt,
      firstReceivedAt: gen.firstReceivedAt,
      lastReceivedAt: gen.lastReceivedAt,
      evidenceStatus,
      staleReplay: classification.staleReplay,
      classificationReasons: classification.reasons,
      chunks: chunkViews,
      ...reconciliation,
      pvLines,
      gridLines,
      garage: portGarage.get(gen.portId) ?? garageFromDevice(gen.portId, site)
    })
  }

  return views.sort((a, b) => (a.connectedAt ?? 0) - (b.connectedAt ?? 0))
}

/** 代次在给定时刻是否真实占用枪口（排除陈旧重送回执）。 */
export function generationActiveAt(view, at) {
  if (view.staleReplay) return false
  if (view.connectedAt == null || view.connectedAt > at) return false
  if (view.disconnectedAt != null && view.disconnectedAt <= at) return false
  return true
}
