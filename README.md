# 校车出车与光伏补电核销

两处模拟车库的车辆、枪口与来源表只输出合成观测。

## 现场资料

- inputs/site.json 是设备能力、场地图和现场登记资料，字段按所在设备的单位读。
- inputs/telemetry.json 是设备观测来件。receivedAt 是网关收件时间，device 标识发送端，type 标识消息，payload 内的 at、readingAt、observedAt、sampleAt 或区间起止是设备观测时间。时间从场景起点按分钟计算，各资料使用同一时间轴。原样保留补报与重送。

功率为 kW，电量 kWh，路线的用电区间不含回库保底。实际充电量对应枪口连接代次、车和 at/from/to；充入有效范围须考虑车载与枪侧反馈。车库内来源表也是区间，replaces 不重复计量。光伏核销按真正发生的车次与可归属的来源，市电能满足出车而不生成光伏份额。乘客席和升降资格以现场见证为准。

## 本地检查

使用 Node.js 22。读取工具会显示资料段、设备和来件数，可传入另一份包含两种 JSON 的目录。

```sh
npm ci --offline --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

现有测试检查载荷读取、备用目录及坏记录提示。设备动作由本地合成数据和仿真定义。

## 本地值班服务（`src/`）

在资料读取器之上实现了一个零依赖的 Node.js 22 值班服务，把**新班次、实车、模拟车桩、车库来源表**接成同一条可反复办理的业务链。所有时间沿用从场景起点按分钟计算的同一时间轴；`receivedAt` 只决定收件顺序，业务判断按载荷内的观测时刻（`at/from/to`）。

### 一条命令看结果

```sh
npm test                         # 原有 3 个读取测试 + 34 个业务/接口/CLI 测试
node bin/duty.mjs replay         # 回放 inputs/ 14 条来件，打印值班看板与已出具凭据
node bin/duty.mjs demo          # 完整处置剧本，并写 reports/duty-report.json 与 reports/receipts/*.json
node bin/duty.mjs serve --port 4173   # 启动本地 HTTP 值班服务
node bin/duty.mjs query bus B1   # 交班查询：实际充电、班次、扣除回库保底后的可接驳范围
node bin/duty.mjs query trip T7
node duty.mjs replay --json      # 根入口 duty.mjs 与 bin/duty.mjs 等价
```

`replay|demo|query|inspect` 都接受可选资料目录参数（目录需含 `site.json` 与 `telemetry.json`），便于用另一份合成场景核对。

### 模块地图

| 文件 | 职责 |
| --- | --- |
| `src/interval.mjs` | 证据区间运算、功率折算、时间重叠与按比例分摊、更正平移量 |
| `src/evidence.mjs` | 连接代次关联、车载/枪侧区间对账、`replaces` 链去重、陈旧回执识别、来源→代次归属 |
| `src/service.mjs` | `DutyService`：来件接入、班次/车辆/见证/交接/换源/出库命令、资格与充电约束核对、凭据与碳核销 |
| `src/simulator.mjs` | `emitFrame`/`simulateCharge` 模拟车桩动作；`runDemoScenario` 端到端剧本 |
| `src/report.mjs` | `buildReport` 结构化看板与 `renderTextReport` 中文摘要 |
| `src/server.mjs` | 内置 `node:http` JSON API（无外部依赖） |
| `src/cli.mjs`、`bin/duty.mjs`、`duty.mjs` | 命令行入口 |
| `test/*.test.mjs` | 区间、证据核销、种子回放、工作流、HTTP、CLI 测试 |

### 业务规则（与现场资料一一对应）

1. **证据是区间**：载荷里的 `kWh:[a,b]` 一律视为 `[lo,hi]` 证据区间；出车判断用保守下界，路线用能取区间上界。
2. **出车公式**：`车载可证下界 ≥ 路线用能上界 + 该车 reserveKWh（回库保底，路线区间本身不含保底）`。例如 T7/B2：`20 ≥ 13 + 5 = 18`，余量 2 kWh；T8/B1：`18.3 ≥ 11 + 5 = 16`。
3. **资格四件事**：车型/车库匹配（班次 `from` 车库）、`trip.lift` 时车辆 `lift=true` 且有现场 `seat` 见证 `lift:"ready"`（升降资格以现场见证为准）、`bus.places ≥ trip.minSeats`、司机受理与见证/出库署名一致（不一致必须有 `handover` 交接记录覆盖）。
4. **数据陷阱处理**：
   - 读头只报车牌的 `arrive`（无 `driver`）只确立在库，司机须经受理/见证/交接补齐；
   - `GW1` 迟到补来的 `B2/cp6/b2`（观察 61、收件 143、旧 epoch、无电量与车载反馈）被判为 `staleReplay`，原样留痕但**不占枪、不计量、不证明 B2 在充**；
   - 枪侧电量块不带 epoch，按 `(端口, 枪口 key, 车)` + 落在连接代次 `[connectedAt, disconnectedAt]` 时间窗内**唯一归代次**，杜绝换车/换代次后重复挂账；
   - 充电有效区间取枪侧区间与车载前后快照增量区间的**交集**（如 B1/b4：枪侧 `[1.2,1.5]` 与车载增量 `[0,1.6]` 互证为 `[1.2,1.5]`）；矛盾则标 `conflict`，不形成可证充入量。
5. **充电共同限制**：端口存在且属于车库、车在库、设施可用（`setFacilityStatus` 可置隔离/检修；`requiresLiftBay` 端口还要求升降车且专用 bay 空闲）、同枪/同 bay 无未关闭代次、车库 `maxConcurrent`、折算功率不超 `port.maxKw`、PV/GRID 分量不超 `garage.pvKw/gridKw`。
6. **来源表与碳核销**：`replaces` 链只保留最新记录（`s7→s7r` 后 PV 实供由 `[1.1,1.5]` 更正为 `[0.2,0.6]`，两端各 −0.9；旧表不重复计量）。来源表只证明时段与电源分量，必须经“来源区间重叠 → 充电代次 → 车辆 → 已受理/显式归属的班次”才能计入活动账户；市电补齐只记 grid 分量，**不生成光伏份额**。归属幂等：一个充电代次结算给一个班次后不可再计。
7. **电源换用时限与政策**：`switchPowerSource` 要求班次已受理、决定时刻不晚于 `trip.earliest`，目标为市电时必须 `trip.gridAllowed===true`，否则分别抛 `DEADLINE_EXCEEDED` / `POLICY_DENIED`。
8. **争用与交接**：`addTrip` 后 `checkContention` 对全部同型车做筛查并列出 `in-garage/lift-witness/energy-sufficiency/occupancy-window` 等阻断；同车班次时间窗重叠计入已受理占用。值班员可保原车原班次换源，或在另一车具备见证+续航后 `assignTrip`/`dispatchTrip` 交接，旧代次断开后枪口自然释放给后来车。
9. **出库凭据**：`dispatchTrip`（或回放中已出现的设备 `dispatch` 帧自动核销）在全部核对通过后，分别出具 `DLV-<班次>` 班次交付凭据与 `CRB-<班次>` 碳账户凭据；碳凭据内含光伏/市电归属行与 `CRJ-<来源id>` 少记/补记（更正）凭证，重复办理幂等。

### 随仓库资料的剧本结论（`node duty.mjs demo`）

- **T7 → B2/D8**：165 分钟现场升降见证、151 分钟电量 `[20,21]`、193 分钟出库落在窗口 `[182,209]`；出具 `DLV-T7`、`CRB-T7`（无可追溯光伏，PV=0；GRID `s8` 仅为车库级区间，不归属具体车次）。
- **T8 → B1/D7**：早间 b4 代次 `[1.2,1.5]` 互证，PV 被 `s7r` 更正为 `[0.2,0.6]`；197 分钟补升降见证；新一轮 b5 实充 `[2.4,2.6]`，PV `s10→s10r` 更正到 `[0.6,0.9]`（−1.4），211 分钟在最早发车 212 前按 `gridAllowed` 决定市电 `s11 [1.6,1.9]` 补齐；212 出库。`CRB-T8` 光伏合计 `[0.8,1.5]`，附两份更正凭证。
- **临时 T9 争用**：214 分钟时 B1 已出 T8 且窗口重叠、B2 未回库、B3 在东库且无升降，`contended=true`；B2 于 219 分钟被只报车牌的读头接回、221 分钟电量 `[23.5,24.5]`、224 分钟 T9 升降见证后交接受理，226–232 在已释放的 GW1/cp9 枪位（b6）补电 `[2.5,2.8]` 并由 PV `s12 [1.2,1.5]` 归属，238 出库。
- **东车库 T10 → B3/D9**：GE1/cp11（b7）光伏 `s20 [1.5,1.8]` 补电使可证下界从 12.0 升到 14.2（需求 13）；`gridAllowed=false` 时市电补齐被拒绝；292 出库，`CRB-T10` 光伏 `[1.5,1.8]`。

### HTTP API（`node bin/duty.mjs serve`）

`GET /healthz`、`GET /api/state?asOf=`、`GET /api/inputs`、`GET /api/receipts`、`GET /api/trips/:id`、`GET /api/buses/:id`、`GET /api/ports/:id`；
`POST /api/events`（`{event}` 或 `{events:[]}`）、`POST /api/buses`、`POST /api/trips`、`POST /api/arrivals`、`POST /api/witnesses`、`POST /api/assignments`、`POST /api/handovers`、`POST /api/facility`、`POST /api/attribute`、`POST /api/power-switch`、`POST /api/dispatch`、`POST /api/simulate/charge`、`POST /api/scenario/demo`。
成功响应 `{ok:true,data}`；业务错误 `{ok:false,error:{code,message,details}}`，并映射 400/404/409/422 状态码。

### 作为库使用

```js
import { DutyService, loadInputs, buildReport, runDemoScenario } from './src/index.mjs'

const { site, events } = await loadInputs('./inputs')
const duty = new DutyService({ site })
duty.load(events)                 // 原样保留 14 条来件并自动核销 T7
const board = buildReport(duty)    // 结构化值班看板
duty.assignTrip({ tripId: 'T8', bus: 'B1', driver: 'D7', at: 196 })
duty.recordWitness({ bus: 'B1', trip: 'T8', lift: 'ready', driver: 'D7', at: 197 })
duty.dispatchTrip({ tripId: 'T8', at: 212 }) // 条件不足会抛 DutyError(EVIDENCE_INSUFFICIENT)
```

`reports/` 下的 `duty-report.json`、`duty-board.txt`、`seed-board.txt` 与 `receipts/*.json` 是 `demo` 命令生成的凭据样例；删除后可随时用 `npm run demo` 重建。
