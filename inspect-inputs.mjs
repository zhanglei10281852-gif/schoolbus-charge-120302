import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const defaultDirectory = fileURLToPath(new URL('./inputs/', import.meta.url))
const decoder = new TextDecoder('utf-8', { fatal: true })

async function readJson(file) {
  try {
    const value = JSON.parse(decoder.decode(await readFile(file)))
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('应为 JSON 对象')
    }
    return value
  } catch (error) {
    throw new Error(file + '：' + error.message, { cause: error })
  }
}

export async function loadInputs(directory = defaultDirectory) {
  const site = await readJson(resolve(directory, 'site.json'))
  const traceFile = resolve(directory, 'telemetry.json')
  const trace = await readJson(traceFile)
  if (!Array.isArray(trace.events) || trace.events.length === 0) {
    throw new Error(traceFile + '：缺少设备记录')
  }
  for (const [index, event] of trace.events.entries()) {
    const { receivedAt, device, type, payload } = event ?? {}
    if (!Number.isSafeInteger(receivedAt) || receivedAt < 0 || typeof device !== 'string' ||
        !device || typeof type !== 'string' || !type || !payload || typeof payload !== 'object' ||
        Array.isArray(payload)) {
      throw new Error(traceFile + '：第 ' + (index + 1) + ' 条设备记录格式错误')
    }
  }
  return { site, events: trace.events }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const { site, events } = await loadInputs(process.argv[2])
    console.log(JSON.stringify({
      sections: Object.keys(site),
      frames: events.length,
      devices: [...new Set(events.map(event => event.device))].sort()
    }, null, 2))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
