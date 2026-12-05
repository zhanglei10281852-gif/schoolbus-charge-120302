// 根入口：既可作为库导入（export * from './src/index.mjs'），
// 也可直接 `node duty.mjs replay|demo|serve|query ...` 运行值班服务。
export * from './src/index.mjs'

import { main } from './src/cli.mjs'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).then((code) => {
    if (code !== 0) process.exitCode = code
  })
}
