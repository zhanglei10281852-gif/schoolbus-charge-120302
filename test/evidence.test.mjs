import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  buildSessionViews,
  classifyGenerations,
  resolveEffectiveSources
} from '../src/evidence.mjs'
import { DutyService } from '../src/service.mjs'
import { loadInputs } from '../inspect-inputs.mjs'
import { fileURLToPath } from 'node:url'

const inputsDir = fileURLToPath(new URL('../inputs/', import.meta.url))

test('replaces 链只保留最新来源，旧记录进入 superseded 不参与计量', () => {
  const sources = new Map([
    ['s7', { id: 's7', replaces: null, interval: { lo: 1.1, hi: 1.5 } }],
    ['s7r', { id: 's7r', replaces: 's7', interval: { lo: 0.2, hi: 0.6 } }],
    ['s8', { id: 's8', replaces: null, interval: { lo: 2.5, hi: 3.1 } }]
  ])
  const { effective, superseded } = resolveEffectiveSources(sources)
  assert.deepEqual([...effective.keys()].sort(), ['s7r', 's8'])
  assert.equal(superseded.get('s7').replacedBy, 's7r')
  assert.equal(effective.get('s7r').interval.lo, 0.2)
})

test('种子数据：B2/cp6/b2 是迟到重送的旧代次，被判定 staleReplay', async () => {
  const { site, events } = await loadInputs(inputsDir)
  const service = new DutyService({ site })
  service.load(events)
  const views = buildSessionViews(service.store, site)
  const stale = views.find((v) => v.generationId === 'GW1/cp6/b2/B2')
  assert.ok(stale, '应保留该代次留痕')
  assert.equal(stale.staleReplay, true)
  assert.ok(stale.classificationReasons.includes('late-replay-of-older-generation'))
  assert.equal(stale.evidenceStatus, 'staleReplay')

  const b4 = views.find((v) => v.generationId === 'GW1/cp9/b4/B1')
  assert.equal(b4.status, 'corroborated')
  assert.deepEqual(b4.effectiveInterval, { lo: 1.2, hi: 1.5 })
  assert.equal(b4.chunks.length, 1) // 块没有被跨代次重复挂载
  assert.deepEqual(b4.pvLines.map((l) => l.sourceId), ['s7r'])
  assert.deepEqual(b4.pvLines[0].attributedInterval, { lo: 0.2, hi: 0.6 })
  assert.equal(b4.pvLines[0].replacement.deltaInterval.hi, -0.9)
  // s8 与 99-110 仅端点相接，不计入 b4 的来源分量
  assert.deepEqual(b4.gridLines, [])
})

test('classifyGenerations 对有电量印证的迟到补报不误伤', () => {
  const binds = [
    { generationId: 'P/g/a/B', portId: 'P', gunKey: 'g', bus: 'B', epoch: 'a', connectedAt: 100, firstReceivedAt: 101 },
    { generationId: 'P/g/old/B', portId: 'P', gunKey: 'g', bus: 'B', epoch: 'old', connectedAt: 50, firstReceivedAt: 200 }
  ]
  const chunks = [{ portId: 'P', gunKey: 'g', bus: 'B' }]
  const batteries = []
  const result = classifyGenerations(binds, chunks, batteries)
  assert.equal(result.get('P/g/old/B').staleReplay, false)
  assert.equal(result.get('P/g/old/B').backfilled, true)
})
