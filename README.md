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
