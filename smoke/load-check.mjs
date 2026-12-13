// 用最小 stub 加载插件入口，确认 apply() 不抛错、能注册工具与提示段。
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const target = process.argv[2]
const base = mkdtempSync(path.join(os.tmpdir(), 'memex-load-'))
const root = path.join(base, 'memory')
const dataDir = path.join(base, 'data')
for (const branch of ['01-人', '02-事', '03-物', '04-我', '05-话', '06-梗', '07-技能']) mkdirSync(path.join(root, branch), { recursive: true })

const tools = []
const prompts = []
const routes = []
const connection = { connection: { fetch: { register: (route) => { routes.push(route) } } } }
const ctx = {
  tools: { register: (tool) => { tools.push(tool) } },
  systemPrompt: { context: (entry) => { prompts.push(entry) } },
  llm: { listProviders: () => [], listModels: () => [] },
  logger: { info: () => {}, warn: () => {}, error: () => {} },
  on: () => () => {},
  effect: (fn) => { const out = fn && fn(); return out },
  inject: (names, callback) => callback(connection),
}
const mod = await import(pathToFileURL(path.resolve(target)).href)
console.log('name =', mod.name)
console.log('inject =', JSON.stringify(mod.inject))
mod.apply(ctx, { root, dataDir, captureEnabled: true, organizeEnabled: false, autoDecay: false, dailySummary: true })
console.log('tools =', tools.map((t) => t.name).join(', '))
console.log('prompts =', prompts.map((p) => p.name).join(', '))
console.log('routes =', routes.length)
rmSync(base, { recursive: true })
