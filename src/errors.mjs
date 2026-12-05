// 值班服务统一错误类型与错误码。HTTP 层和 CLI 据此选择退出码/状态码。

export const ErrorCode = Object.freeze({
  INPUT_INVALID: 'INPUT_INVALID', // 来件或命令载荷格式错误
  NOT_FOUND: 'NOT_FOUND', // 车辆/班次/枪口/来源不存在
  STATE_CONFLICT: 'STATE_CONFLICT', // 重复办理、状态不允许
  POLICY_DENIED: 'POLICY_DENIED', // 学校允许条件不满足（如 gridAllowed=false）
  DEADLINE_EXCEEDED: 'DEADLINE_EXCEEDED', // 超过时限才换电源/交接
  EVIDENCE_INSUFFICIENT: 'EVIDENCE_INSUFFICIENT', // 可证电量/见证不足
  EVIDENCE_CONFLICT: 'EVIDENCE_CONFLICT', // 车载与枪侧反馈互相矛盾
  CAPACITY_EXCEEDED: 'CAPACITY_EXCEEDED', // 枪口功率/车库并发/来源容量超限
  CONTENTION: 'CONTENTION' // 新请求与已受理占用争用同一车型/资源
})

const HTTP_STATUS = Object.freeze({
  INPUT_INVALID: 400,
  NOT_FOUND: 404,
  STATE_CONFLICT: 409,
  POLICY_DENIED: 422,
  DEADLINE_EXCEEDED: 422,
  EVIDENCE_INSUFFICIENT: 422,
  EVIDENCE_CONFLICT: 422,
  CAPACITY_EXCEEDED: 422,
  CONTENTION: 409
})

export class DutyError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'DutyError'
    this.code = code
    this.details = details
  }

  get httpStatus() {
    return HTTP_STATUS[this.code] ?? 400
  }

  toJSON() {
    return { code: this.code, message: this.message, details: this.details }
  }
}

export function fail(code, message, details) {
  throw new DutyError(code, message, details)
}
