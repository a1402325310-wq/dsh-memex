/**
 * 用真实宿主服务加载插件并逐个执行工具，验证 DSH 0.3.0 兼容性。
 *
 * 与 smoke.mjs 不同，这里不 mock 任何一遍宿主 API：它直接引用目标版本的
 * `@deepseek-ai/cordis`、`@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-system-prompt`，
 * 按 ToolDefinition 契约执行 `execute()` 与 `output.render()`。
 *
 * 用法（在装好目标版本宿主包的环境里）：
 *   node smoke/host-compat.mjs
 *
 * 切换验证版本只需切换这些包的版本：
 *   npm i @deepseek-ai/dsh-tools@0.3.0-rc.1 @deepseek-ai/dsh-system-prompt@0.3.0-rc.1
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const base = mkdtempSync(path.join(os.tmpdir(), 'memex-compat-'))
const root = path.join(base, 'memory')
const dataDir = path.join(base, 'data')
const cleanup = () => rmSync(base, { recursive: true })
for (const branch of ['01-人', '02-事', '03-物', '04-我', '05-话', '06-梗', '07-技能']) {
  mkdirSync(path.join(root, branch), { recursive: true })
}
writeFileSync(path.join(root, '01-人', '咖喱饭.md'),
  '---\ntitle: 咖喱饭\nkind: fact\ntags: [人]\nimportance: 0.6\ncreated: 2026-11-29\nstatus: active\nlinks: []\n---\n\n# 咖喱饭\n\n用户说今天吃咖喱饭。\n')

const { Context, Service } = await import('@deepseek-ai/cordis')
const { default: ToolsService } = await import('@deepseek-ai/dsh-tools')
const { default: SystemPrompt } = await import('@deepseek-ai/dsh-system-prompt')

// SystemPrompt 在 0.3.0 需要 sessionProjections.register() 才能初始化。
// 这里给一个最小的可满足实现，避免为了跑兼容检查而拉起整套持久化栈。
class Projections extends Service {
  constructor(ctx) { super(ctx, 'sessionProjections') }
  register() { return () => {} }
  get() { return undefined }
  getProjectionsFromCache() { return undefined }
  list() { return [] }
}

const app = new Context()
await app.plugin(Projections)
await app.plugin(SystemPrompt)
await app.plugin(ToolsService)

assert.equal(typeof app.tools?.register, 'function', '宿主提供了 ctx.tools.register')
assert.equal(typeof app.systemPrompt?.context, 'function', '宿主提供了 ctx.systemPrompt.context')

const mod = await import('../lib/index.js')
assert.equal(typeof mod.apply, 'function', '插件导出了 apply')

const definitions = new Map()
const promptNames = []
const registerTool = app.tools.register.bind(app.tools)
const registerContext = app.systemPrompt.context.bind(app.systemPrompt)

mod.apply({
  tools: { register: (tool) => { definitions.set(tool.name, tool); return registerTool(tool) } },
  systemPrompt: { context: (entry) => { promptNames.push(entry.name); return registerContext(entry) } },
  llm: { stream: async function* () {} },
  logger: { info() {}, warn() {}, error() {} },
  on: () => () => {},
  effect: (fn) => fn(),
  inject: (_names, callback) => callback({ connection: { fetch: { register: () => {} } } }),
}, { root, dataDir, captureEnabled: true, organizeEnabled: false, dailySummary: true })

const names = [...definitions.keys()].sort()
assert.equal(names.length, 3, '注册了三个工具')
assert.ok(names.some((name) => name.endsWith('_search')), '其中一个工具是检索')
assert.equal(promptNames.length, 2, '注册了两段系统提示')

// 0.3.0 会把 execute() 的返回值按 output.schema 校验，再交给 output.render 生成内容块。
// 只加载不执行的话，返回了非法值的工具在上线后才会暴露，所以这里逐个真跑一次。
for (const [name, definition] of definitions) {
  assert.equal(typeof definition.output?.render, 'function', `${name} 带 output.render`)
  const args = name.endsWith('_search') ? { query: '咖喱饭' } : {}
  const value = await definition.execute(args, { signal: new AbortController().signal, callId: `compat-${name}` })
  assert.equal(typeof value, 'object', `${name} 返回规范对象`)
  const blocks = definition.output.render(args, value)
  assert.ok(Array.isArray(blocks) && blocks.length > 0, `${name} render 出非空内容块`)
  assert.equal(blocks[0].type, 'text', `${name} 首块是 text`)
  console.log(`✓ ${name}`)
}

const search = definitions.get(names.find((name) => name.endsWith('_search')))
const hit = await search.execute({ query: '咖喱饭' }, { signal: new AbortController().signal, callId: 'compat-hit' })
assert.ok(hit.ok === true && Array.isArray(hit.hits) && hit.hits.length > 0, '检索能在合成节点上命中')

console.log(`宿主版本兼容检查通过：3 个工具、2 段提示`)
cleanup()
