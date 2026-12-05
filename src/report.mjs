// 值班看板与凭据报告：把服务状态组装成可 JSON 序列化的值班交接视图，
// 并提供终端可读的中文摘要。交班人可按车辆与班次查到实际充电、开班与剩余可接驳范围。

import { buildSessionViews, resolveEffectiveSources } from './evidence.mjs'
import { formatInterval, toInterval } from './interval.mjs'

export function formatKwhPair(pair) {
  return formatInterval(toInterval(pair))
}

/** 由对账结果派生的提示（陈旧回执、证据冲突、功率越限），与原始来件提示合并展示。 */
function derivedNotices(service, sessions) {
  const notices = []
  for (const session of sessions) {
    if (session.staleReplay) {
      notices.push({
        code: 'stale-bind-replay',
        message: `迟到重送的旧插枪回执 ${session.generationId}（观察 ${session.connectedAt}，收件 ${session.firstReceivedAt}）无对应电量/车载反馈，已排除出当前占用与计量`,
        details: { generationId: session.generationId, reasons: session.classificationReasons }
      })
    }
    if (session.reconciliationStatus === 'conflict') {
      notices.push({
        code: 'evidence-conflict',
        message: `充电代次 ${session.generationId} 车载与枪侧区间无法互证，暂不形成可证充入量`,
        details: { generationId: session.generationId, notes: session.notes }
      })
    }
    for (const chunk of session.chunks) {
      if (chunk.powerKw && !chunk.powerWithinPort) {
        notices.push({
          code: 'power-over-port-limit',
          message: `电量块 ${chunk.id} 折算功率上限 ${chunk.powerKw?.hi}kW 超过枪口 ${chunk.portMaxKw}kW`,
          details: { chunkId: chunk.id }
        })
      }
    }
  }
  const { superseded } = resolveEffectiveSources(service.store.sources)
  for (const { record, replacedBy } of superseded.values()) {
    if (!service.notices.some((n) => n.code === 'source-replacement' && n.details?.sourceId === record.id)) {
      notices.push({
        code: 'source-superseded',
        message: `来源 ${record.id} 已被 ${replacedBy} 替换，计量时排除旧记录`,
        details: { sourceId: record.id, replacedBy }
      })
    }
  }
  return notices
}

export function buildReport(service, { asOf } = {}) {
  const at = asOf ?? service.clock
  const tripIds = new Set([...Object.keys(service.site.trips), ...service.tripOverrides.keys()])

  const trips = [...tripIds].map((tripId) => {
    const trip = service.tripDef(tripId)
    const deliveryRecord = service.deliveryByTrip.get(tripId) ?? null
    // 已出库班次按实际出库时刻做 dispatch 核对，看板保留当时的资格快照。
    const evaluation = deliveryRecord
      ? service.evaluateTrip(tripId, { at: deliveryRecord.at, phase: 'dispatch' })
      : service.evaluateTrip(tripId, { at, phase: 'plan' })
    const receipt = service.receipt(tripId)
    const contention = service.checkContention(trip, at)
    return {
      tripId,
      trip,
      at,
      status: deliveryRecord ? 'delivered' : service.assignments.has(tripId) ? 'accepted' : 'defined',
      evaluation,
      contention: {
        contended: contention.contended,
        eligibleBuses: contention.eligibleBuses,
        candidates: contention.candidates
      },
      deliveryReceipt: receipt?.delivery ?? null,
      carbonReceipt: receipt?.carbon ?? null
    }
  })

  const buses = Object.keys(service.site.buses).map((busId) => service.busView(busId, at))
  const ports = Object.keys(service.site.ports).map((portId) => service.portView(portId, at))
  const sessions = buildSessionViews(service.store, service.site).map((v) => ({
    generationId: v.generationId,
    portId: v.portId,
    gunKey: v.gunKey,
    bus: v.bus,
    epoch: v.epoch,
    connectedAt: v.connectedAt,
    disconnectedAt: v.disconnectedAt,
    firstReceivedAt: v.firstReceivedAt,
    lastReceivedAt: v.lastReceivedAt,
    evidenceStatus: v.evidenceStatus,
    staleReplay: v.staleReplay,
    reconciliationStatus: v.status,
    effectiveInterval: v.effectiveInterval,
    gunInterval: v.gunInterval,
    notes: v.notes,
    chunks: v.chunks,
    pvLines: v.pvLines,
    gridLines: v.gridLines,
    classificationReasons: v.classificationReasons
  }))
  const sources = service.sourceLedger()
  const notices = [...service.notices, ...derivedNotices(service, sessions)]

  return {
    title: '校车接驳值班服务报告',
    asOf: at,
    generatedAt: service.clock,
    inputs: {
      buses: Object.keys(service.site.buses).length,
      garages: Object.keys(service.site.garages).length,
      ports: Object.keys(service.site.ports).length,
      trips: tripIds.size,
      frames: service.frames.length
    },
    notices,
    trips,
    buses,
    ports,
    sessions,
    sources,
    powerDecisions: [...service.powerDecisions.values()],
    handovers: service.handovers,
    receipts: service.receipts,
    actions: service.actions
  }
}

function checkMark(ok) {
  return ok ? '✓' : '✗'
}

function renderChecks(checks) {
  return checks.map((c) => `    ${checkMark(c.ok)} ${c.code}${c.ok ? '' : '  <- 未满足'}`).join('\n')
}

export function renderTextReport(report) {
  const lines = []
  lines.push('════════════════════ 校车接驳值班看板 ════════════════════')
  lines.push(`时间轴时刻 t=${report.asOf} 分钟｜来件 ${report.inputs.frames} 条｜车辆 ${report.inputs.buses}｜枪口 ${report.inputs.ports}｜班次 ${report.inputs.trips}`)
  lines.push('')

  if (report.notices.length > 0) {
    lines.push('【数据核对提示】')
    for (const n of report.notices) {
      lines.push(`  ! [${n.code}] ${n.message}`)
    }
    lines.push('')
  }

  lines.push('【班次办理】')
  for (const t of report.trips) {
    const tr = t.trip
    const e = t.evaluation
    const reserve = e.bus?.reserveKWh ?? (e.assignment ? serviceSiteReserve(report, e.assignment.bus) : '-')
    lines.push(
      `● ${t.tripId} ${tr.from}库 窗口[${tr.earliest},${tr.latest}] 路线用能${formatKwhPair(tr.routeKWh)} ` +
        `回库保底${reserve} 升降${tr.lift ? '要求' : '不要求'} 最少座位${tr.minSeats} 市电${tr.gridAllowed ? '允许补齐' : '不允许'}`
    )
    if (e.assignment) {
      lines.push(`  受理: ${e.assignment.bus} / 司机 ${e.assignment.driver ?? '未指定'}（${e.assignment.source ?? 'explicit'}）→ ${e.ok ? '可发车' : '暂缓'}`)
    } else {
      lines.push('  受理: 尚未指定车辆与司机 → 暂缓')
    }
    lines.push(renderChecks(e.checks))
    if (t.status === 'delivered' && t.deliveryReceipt) {
      const d = t.deliveryReceipt
      lines.push(`  凭据 ${d.id}: ${d.busId}/${d.driverId} 于 t=${d.departedAt} 出库`)
      const c = t.carbonReceipt
      lines.push(
        `  碳凭据 ${c.id}: 光伏归属 ${formatInterval(c.pv.interval)}` +
          (c.adjustmentVouchers.length ? `，更正凭证 ${c.adjustmentVouchers.map((a) => `${a.voucherId}(${a.direction} ${formatInterval(a.deltaInterval)})`).join('、')}` : '，无来源更正')
      )
    } else if (t.contention.contended) {
      lines.push(`  争用: 无符合条件的空闲同型车（候选 ${t.contention.candidates.map((c) => `${c.busId}:${c.eligible ? '可' : c.failures.join('/')}`).join('；')}）`)
    }
    lines.push('')
  }

  lines.push('【车辆交班视图】')
  for (const b of report.buses) {
    const m = b.model
    lines.push(
      `○ ${b.busId}（${m.garage}库，${m.lift ? '有升降设施' : '无升降'}，${m.places}座，回库保底${m.reserveKWh}kWh）` +
        (b.presence.inGarage
          ? ` 在库:是(最近在场 t=${b.presence.lastPresenceAt})`
          : b.presence.lastLeaveAt != null
            ? ` 在库:否(最近离场 t=${b.presence.lastLeaveAt})`
            : ' 在库:无到库见证')
    )
    if (b.latestEnergy) {
      lines.push(`  最新可证电量 t=${b.latestEnergy.at}(${b.latestEnergy.epoch ?? '-'}) ${formatInterval(b.latestEnergy.interval)}；扣除保底后可接驳路线余量 ${formatInterval(b.remainingRouteRangeKwh)}`)
    } else {
      lines.push('  最新可证电量: 无车载反馈')
    }
    lines.push(`  可覆盖班次: ${b.compatibleTrips.length ? b.compatibleTrips.join(', ') : '无'}`)
    for (const s of b.sessions) {
      const pv = s.pv.map((l) => `${l.sourceId}:${formatInterval(l.interval)}`).join(' ')
      const grid = s.grid.map((l) => `${l.sourceId}:${formatInterval(l.interval)}`).join(' ')
      lines.push(
        `  充电代次 ${s.generationId} [${s.connectedAt}→${s.disconnectedAt ?? '未关闭'}] 状态=${s.evidenceStatus}/${s.reconciliationStatus} ` +
          `可证充入=${formatInterval(s.effectiveInterval)}` +
          (pv ? ` 光伏归属 ${pv}` : '') + (grid ? ` 市电 ${grid}` : '')
      )
    }
    const shiftText = b.shifts.map((s) => `${s.tripId}(${s.role}${s.driver ? '/' + s.driver : ''}@${s.departedAt ?? s.assignedAt})`).join('；')
    if (shiftText) lines.push(`  班次记录: ${shiftText}`)
  }
  lines.push('')

  lines.push('【枪口/枪位】')
  for (const p of report.ports) {
    lines.push(`◆ ${p.portId}（${p.garage}库，上限${p.port.maxKw}kW${p.port.requiresLiftBay ? '，升降专用位' : ''}）设施:${p.facility.available === false ? '隔离/停用' : '可用'}`)
    for (const h of p.history) {
      lines.push(`    - ${h.generationId}: ${h.evidenceStatus}/${h.reconciliationStatus} 可证=${formatInterval(h.effectiveInterval)} 活跃=${p.activeGenerations.some((g) => g.generationId === h.generationId)}`)
    }
  }
  lines.push('')
  lines.push('【凭据清单】')
  for (const r of report.receipts) {
    if (r.kind === 'trip-delivery') {
      lines.push(`  ${r.id} 班次交付 ${r.tripId} ${r.busId}/${r.driverId} 出库t=${r.departedAt}`)
    } else {
      lines.push(`  ${r.id} 碳账户 ${r.tripId}/${r.busId} 光伏${formatInterval(r.pv.interval)} 市电${formatInterval(r.grid.interval)} 更正${r.adjustmentVouchers.length}份`)
    }
  }
  lines.push('══════════════════════════════════════════════════════════')
  return lines.join('\n')
}

function serviceSiteReserve(report, busId) {
  return report.buses.find((b) => b.busId === busId)?.model?.reserveKWh ?? '-'
}
