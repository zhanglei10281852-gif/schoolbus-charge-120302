import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  addIntervals,
  correctionDelta,
  energyToPowerKw,
  intersectIntervals,
  overlapMinutes,
  prorateEnergy,
  subtractIntervals,
  toInterval
} from '../src/interval.mjs'

test('kWh 对归一为区间并容忍颠倒顺序', () => {
  assert.deepEqual(toInterval([1.1, 1.5]), { lo: 1.1, hi: 1.5 })
  assert.deepEqual(toInterval([0.6, 0.2]), { lo: 0.2, hi: 0.6 })
  assert.throws(() => toInterval([1]), /两元素/)
  assert.throws(() => toInterval(['a', 1]), /有限数字/)
})

test('区间加减与交集', () => {
  assert.deepEqual(addIntervals({ lo: 1.2, hi: 1.5 }, { lo: 0.2, hi: 0.6 }), { lo: 1.4, hi: 2.1 })
  // 两段 B1 电量快照 [17.4,18.3] -> [18.3,19] 的增量范围
  assert.deepEqual(subtractIntervals({ lo: 18.3, hi: 19 }, { lo: 17.4, hi: 18.3 }), { lo: 0, hi: 1.6 })
  assert.deepEqual(intersectIntervals({ lo: 1.2, hi: 1.5 }, { lo: 0, hi: 1.6 }), { lo: 1.2, hi: 1.5 })
  assert.equal(intersectIntervals({ lo: 2, hi: 3 }, { lo: 4, hi: 5 }), null)
})

test('更正两端平移量恰好是 -0.9 / -1.4 的设计值', () => {
  assert.deepEqual(correctionDelta({ lo: 0.2, hi: 0.6 }, { lo: 1.1, hi: 1.5 }), { lo: -0.9, hi: -0.9 })
  assert.deepEqual(correctionDelta({ lo: 0.6, hi: 0.9 }, { lo: 2.0, hi: 2.3 }), { lo: -1.4, hi: -1.4 })
})

test('电量区间折算平均功率 kW 并检查枪口上限', () => {
  const power = energyToPowerKw({ lo: 2.5, hi: 2.8 }, 6)
  assert.deepEqual(power, { lo: 25, hi: 28 })
  assert.ok(power.hi <= 28 + 1e-9)
  assert.throws(() => energyToPowerKw({ lo: 1, hi: 2 }, 0), /正分钟/)
})

test('时间重叠按半开区间计算，端点相接不计重叠', () => {
  assert.equal(overlapMinutes({ from: 99, to: 110 }, { from: 99, to: 110 }), 11)
  assert.equal(overlapMinutes({ from: 99, to: 110 }, { from: 110, to: 165 }), 0)
  assert.equal(overlapMinutes({ from: 100, to: 120 }, { from: 110, to: 130 }), 10)
})

test('来源电量按重叠时长比例分摊', () => {
  const full = prorateEnergy({ lo: 10, hi: 12 }, { from: 0, to: 60 }, { from: 0, to: 30 })
  assert.deepEqual(full, { lo: 5, hi: 6 })
  assert.equal(prorateEnergy({ lo: 1, hi: 2 }, { from: 0, to: 10 }, { from: 20, to: 30 }), null)
})
