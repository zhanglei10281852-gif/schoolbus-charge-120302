// 公共 API 出口。隐藏测试或外部集成可直接从这里导入值班服务能力。

export { loadInputs } from '../inspect-inputs.mjs'
export { DutyService, DutyError, ErrorCode } from './service.mjs'
export { buildReport, renderTextReport } from './report.mjs'
export { runDemoScenario, simulateCharge, emitFrame } from './simulator.mjs'
export { createDutyServer } from './server.mjs'
export { main } from './cli.mjs'
export * from './interval.mjs'
export {
  buildSessionViews,
  classifyGenerations,
  resolveEffectiveSources,
  garageFromDevice,
  componentFromDevice,
  generationActiveAt
} from './evidence.mjs'
