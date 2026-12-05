// 本地值班 HTTP 服务（仅用 Node 内置 http，无外部依赖）。
// 所有接口返回 JSON：成功 { ok:true, data }，失败 { ok:false, error:{code,message,details} }。

import http from 'node:http'
import { DutyError } from './errors.mjs'
import { buildReport } from './report.mjs'
import { simulateCharge, runDemoScenario } from './simulator.mjs'

const MAX_BODY_BYTES = 2 * 1024 * 1024

async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) {
      throw new DutyError('INPUT_INVALID', '请求体超过 2MB 限制')
    }
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8')
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new DutyError('INPUT_INVALID', `请求体不是合法 JSON：${error.message}`)
  }
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload)
  })
  res.end(payload)
}

function ok(res, data, status = 200) {
  sendJson(res, status, { ok: true, data })
}

function failResponse(res, error) {
  if (error instanceof DutyError) {
    sendJson(res, error.httpStatus, { ok: false, error: error.toJSON() })
    return
  }
  sendJson(res, 500, { ok: false, error: { code: 'INTERNAL', message: error?.message ?? String(error) } })
}

export function createDutyServer(service, { demoInputs = null } = {}) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1')
      const path = url.pathname.replace(/\/+$/, '') || '/'
      const method = req.method ?? 'GET'

      if (method === 'GET' && path === '/healthz') {
        ok(res, { status: 'up', clock: service.clock, frames: service.frames.length })
        return
      }

      if (method === 'GET' && path === '/api/state') {
        const asOf = url.searchParams.has('asOf') ? Number(url.searchParams.get('asOf')) : undefined
        ok(res, buildReport(service, Number.isFinite(asOf) ? { asOf } : {}))
        return
      }

      if (method === 'GET' && path === '/api/inputs') {
        ok(res, {
          sections: Object.keys(service.site),
          frames: service.frames.length,
          devices: [...new Set(service.frames.map((f) => f.device))].sort(),
          clock: service.clock
        })
        return
      }

      if (method === 'GET' && path === '/api/receipts') {
        ok(res, service.receipts)
        return
      }

      let match
      if (method === 'GET' && (match = path.match(/^\/api\/trips\/([^/]+)$/))) {
        const tripId = decodeURIComponent(match[1])
        ok(res, {
          evaluation: service.evaluateTrip(tripId, { phase: 'plan' }),
          receipt: service.receipt(tripId),
          contention: service.checkContention(tripId)
        })
        return
      }
      if (method === 'GET' && (match = path.match(/^\/api\/buses\/([^/]+)$/))) {
        ok(res, service.busView(decodeURIComponent(match[1])))
        return
      }
      if (method === 'GET' && (match = path.match(/^\/api\/ports\/([^/]+)$/))) {
        ok(res, service.portView(decodeURIComponent(match[1])))
        return
      }

      if (method === 'POST') {
        const body = await readJsonBody(req)
        switch (path) {
          case '/api/events': {
            if (Array.isArray(body.events)) {
              service.load(body.events)
              ok(res, { ingested: body.events.length, frames: service.frames.length })
            } else if (body.event) {
              const frame = service.ingest(body.event)
              ok(res, { seq: frame.seq, frames: service.frames.length }, 201)
            } else {
              throw new DutyError('INPUT_INVALID', '需要 {event} 或 {events:[]}')
            }
            return
          }
          case '/api/buses':
            ok(res, service.registerBus(body), 201)
            return
          case '/api/trips':
            ok(res, { trip: service.addTrip(body), contention: service.checkContention(body.id ?? body.tripId) }, 201)
            return
          case '/api/arrivals':
            ok(res, service.arriveBus(body), 201)
            return
          case '/api/witnesses':
            ok(res, service.recordWitness(body), 201)
            return
          case '/api/assignments':
            ok(res, service.assignTrip(body), 201)
            return
          case '/api/handovers':
            ok(res, service.recordHandover(body), 201)
            return
          case '/api/facility':
            ok(res, service.setFacilityStatus(body.portId, body), 201)
            return
          case '/api/attribute':
            ok(res, { attributed: service.attributeSession(body) })
            return
          case '/api/power-switch':
            ok(res, service.switchPowerSource(body), 201)
            return
          case '/api/dispatch':
            ok(res, service.dispatchTrip(body), 200)
            return
          case '/api/simulate/charge':
            ok(res, simulateCharge(service, body), 201)
            return
          case '/api/scenario/demo': {
            const input = demoInputs ?? { site: service.site, events: service.frames.map((f) => f.raw) }
            const demo = await runDemoScenario(input)
            ok(res, { steps: demo.steps, seedReport: demo.seedReport, finalReport: demo.finalReport, receipts: demo.receipts })
            return
          }
          default:
            throw new DutyError('NOT_FOUND', `未知接口 ${path}`)
        }
      }

      sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: `${method} ${path} 不支持` } })
    } catch (error) {
      failResponse(res, error)
    }
  })

  return server
}
