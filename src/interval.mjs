// 区间与时间轴基础运算。
// 现场资料里的 kWh 一律是证据区间 [lo, hi]（车载/枪侧/来源表的两端反馈），
// 时间轴为从场景起点按分钟计算的整数轴。所有浮点结果统一保留三位小数，
// 避免 18.3 - 17.4 之类的二进制噪声进入核销凭据。

export const EPS = 1e-9

export function round3(value) {
  return Math.round((value + Number.EPSILON) * 1000) / 1000
}

export function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

/** 把载荷里的 [a, b] 读数归一为 { lo, hi }；顺序颠倒时按区间处理。 */
export function toInterval(pair, label = 'kWh') {
  if (!Array.isArray(pair) || pair.length !== 2) {
    throw new TypeError(`${label} 应为两元素区间数组`)
  }
  const [a, b] = pair
  if (!isFiniteNumber(a) || !isFiniteNumber(b)) {
    throw new TypeError(`${label} 区间端点必须是有限数字`)
  }
  return { lo: round3(Math.min(a, b)), hi: round3(Math.max(a, b)) }
}

export const pointInterval = (value) => ({ lo: round3(value), hi: round3(value) })

/** 区间相加（独立证据区间的保守累加）。 */
export function addIntervals(a, b) {
  return { lo: round3(a.lo + b.lo), hi: round3(a.hi + b.hi) }
}

/** a - b 的区间差，用于两段电量快照之间的增量范围。 */
export function subtractIntervals(a, b) {
  return { lo: round3(a.lo - b.hi), hi: round3(a.hi - b.lo) }
}

/** 区间交集；不相交返回 null（端点相接视为零宽相交）。 */
export function intersectIntervals(a, b) {
  const lo = Math.max(a.lo, b.lo)
  const hi = Math.min(a.hi, b.hi)
  if (lo > hi + EPS) return null
  return { lo: round3(lo), hi: round3(hi) }
}

export function intervalContains(interval, value) {
  return value >= interval.lo - EPS && value <= interval.hi + EPS
}

/** 两段来源区间更正时，各端点的平移量（如 [1.1,1.5] -> [0.2,0.6] 得 [-0.9,-0.9]）。 */
export function correctionDelta(replacement, original) {
  return { lo: round3(replacement.lo - original.lo), hi: round3(replacement.hi - original.hi) }
}

/** 电量区间除以分钟数，得到平均功率区间 kW。 */
export function energyToPowerKw(energy, minutes) {
  if (!Number.isFinite(minutes) || minutes <= 0) {
    throw new RangeError('时间区间长度必须为正分钟')
  }
  const hours = minutes / 60
  return { lo: round3(energy.lo / hours), hi: round3(energy.hi / hours) }
}

/** 两个时间区间 { from, to } 的重叠分钟数（半开区间 [from, to)）。 */
export function overlapMinutes(a, b) {
  const start = Math.max(a.from, b.from)
  const end = Math.min(a.to, b.to)
  return Math.max(0, end - start)
}

export function durationMinutes(t) {
  return Math.max(0, t.to - t.from)
}

/**
 * 来源表按时间重叠比例分摊电量区间。
 * 来源表只证明该时段的电源分量；只与充电区间部分重叠时按分钟比例切分。
 */
export function prorateEnergy(sourceEnergy, sourceTime, targetTime) {
  const sourceMinutes = durationMinutes(sourceTime)
  const overlap = overlapMinutes(sourceTime, targetTime)
  if (sourceMinutes <= 0 || overlap <= 0) return null
  const fraction = overlap / sourceMinutes
  return {
    lo: round3(sourceEnergy.lo * fraction),
    hi: round3(sourceEnergy.hi * fraction)
  }
}

export function formatInterval(interval, unit = 'kWh') {
  if (!interval) return '无证据'
  if (Math.abs(interval.hi - interval.lo) < EPS) return `${interval.lo}${unit}`
  return `[${interval.lo}, ${interval.hi}]${unit}`
}
