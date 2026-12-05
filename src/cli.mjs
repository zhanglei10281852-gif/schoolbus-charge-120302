// 命令行值班入口：
//   node bin/duty.mjs replay [资料目录] [--json] [--as-of N]
//   node bin/duty.mjs demo   [资料目录] [--out 报告目录] [--no-write] [--json]
//   node bin/duty.mjs serve  [--port 4173] [--host 127.0.0.1] [--dir 资料目录]
//   node bin/duty.mjs query bus <B1> [资料目录] [--json]
//   node bin/duty.mjs query trip <T7> [资料目录]
//   node bin/duty.mjs inspect [资料目录]

import { writeFile, mkdir } from 'node:fs/promises'
import { resolve, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { loadInputs } from '../inspect-inputs.mjs'
import { DutyService } from './service.mjs'
import { buildReport, renderTextReport } from './report.mjs'
import { runDemoScenario } from './simulator.mjs'
import { createDutyServer } from './server.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const defaultInputs = resolve(here, '../inputs')
const defaultReportDir = resolve(here, '../reports')

const HELP = `校车出车与光伏补电核销 · 本地值班服务

用法:
  duty replay [目录] [--json] [--as-of 分钟]   回放来源表+设备来件，输出值班看板与凭据
  duty demo   [目录] [--out 目录] [--no-write] [--json]
                                             运行完整处置剧本（含临时争用/交接/两车库循环）并写出凭据
  duty serve  [--port 4173] [--host 127.0.0.1] [--dir 目录]
                                             启动本地 HTTP 值班服务
  duty query bus <车辆> [目录]               按车辆查实际充电、班次与剩余可接驳范围
  duty query trip <班次> [目录]               按班次查资格核对与凭据
  duty inspect [目录]                         显示资料段、来件数与设备
  duty help                                   显示本帮助

默认资料目录: ${defaultInputs}
`

function parseArgs(argv) {
  const positional = []
  const flags = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token.startsWith('--')) {
      const key = token.slice(2)
      const next = argv[i + 1]
      if (next != null && !next.startsWith('--')) {
        flags[key] = next
        i += 1
      } else {
        flags[key] = true
      }
    } else {
      positional.push(token)
    }
  }
  return { positional, flags }
}

function jsonDump(value) {
  return JSON.stringify(value, null, 2)
}

async function loadService(directory) {
  const dir = resolve(directory ?? defaultInputs)
  const { site, events } = await loadInputs(dir)
  const service = new DutyService({ site })
  service.load(events)
  return { service, dir, site, events }
}

async function cmdReplay({ positional, flags }) {
  const directory = positional[0]
  const { service } = await loadService(directory)
  const asOf = flags['as-of'] != null ? Number(flags['as-of']) : undefined
  const report = buildReport(service, Number.isFinite(asOf) ? { asOf } : {})
  if (flags.json) {
    process.stdout.write(jsonDump(report) + '\n')
  } else {
    process.stdout.write(renderTextReport(report) + '\n')
  }
  return 0
}

async function cmdInspect({ positional }) {
  const dir = resolve(positional[0] ?? defaultInputs)
  const { site, events } = await loadInputs(dir)
  process.stdout.write(JSON.stringify({
    directory: dir,
    sections: Object.keys(site),
    frames: events.length,
    devices: [...new Set(events.map((event) => event.device))].sort()
  }, null, 2) + '\n')
  return 0
}

async function writeDemoArtifacts(result, outDir) {
  await mkdir(resolve(outDir, 'receipts'), { recursive: true })
  const payload = {
    title: '校车值班全流程剧本报告',
    seedReport: result.seedReport,
    finalReport: result.finalReport,
    steps: result.steps,
    receipts: result.receipts
  }
  await writeFile(resolve(outDir, 'duty-report.json'), jsonDump(payload), 'utf8')
  await writeFile(resolve(outDir, 'seed-board.txt'), renderTextReport(result.seedReport), 'utf8')
  await writeFile(resolve(outDir, 'duty-board.txt'), renderTextReport(result.finalReport), 'utf8')
  for (const receipt of result.receipts) {
    await writeFile(resolve(outDir, 'receipts', `${receipt.id}.json`), jsonDump(receipt), 'utf8')
  }
  return payload
}

function demoSummary(result, artifactPath) {
  const lines = []
  lines.push('值班处置剧本完成，步骤：')
  for (const step of result.steps) {
    const mark = step.ok === false ? '✗' : '✓'
    lines.push(`  ${String(step.seq).padStart(2)}. [t=${step.at}] ${mark} ${step.name} — ${step.summary}`)
  }
  lines.push('')
  lines.push('出具凭据：')
  for (const r of result.receipts) {
    if (r.kind === 'trip-delivery') {
      lines.push(`  ${r.id} 班次交付 ${r.tripId} ${r.busId}/${r.driverId} t=${r.departedAt}`)
    } else {
      lines.push(`  ${r.id} 碳账户 ${r.tripId}/${r.busId} 光伏=${JSON.stringify(r.pv.interval)} 更正凭证=${r.adjustmentVouchers.length}`)
    }
  }
  if (artifactPath) lines.push(`\n报告与凭据已写入: ${artifactPath}`)
  return lines.join('\n')
}

async function cmdDemo({ positional, flags }) {
  const directory = positional[0]
  const result = await runDemoScenario(directory ? { directory: resolve(directory) } : { directory: defaultInputs })
  const outDir = resolve(flags.out ?? defaultReportDir)
  let artifactPath = null
  if (!flags['no-write']) {
    await writeDemoArtifacts(result, outDir)
    artifactPath = outDir
  }
  if (flags.json) {
    process.stdout.write(jsonDump({
      steps: result.steps,
      seedReport: result.seedReport,
      finalReport: result.finalReport,
      receipts: result.receipts,
      artifacts: artifactPath
    }) + '\n')
  } else {
    process.stdout.write(demoSummary(result, artifactPath) + '\n\n')
    process.stdout.write(renderTextReport(result.finalReport) + '\n')
  }
  return 0
}

async function cmdServe({ flags }) {
  const port = Number(flags.port ?? process.env.PORT ?? 4173)
  const host = String(flags.host ?? '127.0.0.1')
  const directory = resolve(flags.dir ?? defaultInputs)
  const { site, events } = await loadInputs(directory)
  const service = new DutyService({ site })
  service.load(events)
  const server = createDutyServer(service, { demoInputs: { site, events } })
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(port, host, resolveListen)
  })
  const address = server.address()
  process.stdout.write(`本地值班服务已启动: http://${address.address}:${address.port}（资料目录 ${directory}，来件 ${service.frames.length} 条）\n`)
  process.stdout.write('接口: GET /api/state · GET /api/buses/:id · GET /api/trips/:id · POST /api/events · POST /api/dispatch 等；Ctrl+C 退出\n')
  const shutdown = () => {
    server.close(() => process.exit(0))
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  return new Promise(() => {}) // 保持运行
}

async function cmdQuery({ positional, flags }) {
  const [kind, id, directory] = positional
  if (kind === 'bus' && id) {
    const { service } = await loadService(directory)
    process.stdout.write(jsonDump(service.busView(id, Number(flags['as-of'] ?? service.clock))) + '\n')
    return 0
  }
  if (kind === 'trip' && id) {
    const { service } = await loadService(directory)
    const report = buildReport(service)
    const entry = report.trips.find((t) => t.tripId === id)
    if (!entry) {
      process.stderr.write(`未知班次 ${id}\n`)
      return 1
    }
    process.stdout.write(jsonDump({
      evaluation: entry.evaluation,
      contention: entry.contention,
      receipt: service.receipt(id)
    }) + '\n')
    return 0
  }
  process.stdout.write(HELP)
  return 1
}

export async function main(argv = process.argv.slice(2)) {
  const { positional, flags } = parseArgs(argv)
  const command = positional[0] ?? 'help'
  try {
    switch (command) {
      case 'replay':
        return await cmdReplay({ positional: positional.slice(1), flags })
      case 'demo':
        return await cmdDemo({ positional: positional.slice(1), flags })
      case 'serve':
        return await cmdServe({ positional: positional.slice(1), flags })
      case 'query':
        return await cmdQuery({ positional: positional.slice(1), flags })
      case 'inspect':
        return await cmdInspect({ positional: positional.slice(1) })
      case 'help':
      case '--help':
      case '-h':
        process.stdout.write(HELP)
        return 0
      default:
        process.stderr.write(`未知命令: ${command}\n\n${HELP}`)
        return 1
    }
  } catch (error) {
    process.stderr.write(`值班服务错误: ${error?.message ?? error}\n`)
    if (flags.debug && error?.stack) process.stderr.write(error.stack + '\n')
    return 1
  }
}

// 直接执行 src/cli.mjs 时运行（bin/duty.mjs 与根 duty.mjs 也会调用 main）。
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().then((code) => {
    if (code !== 0) process.exitCode = code
  })
}
