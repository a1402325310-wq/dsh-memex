import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { atomicWrite } from './paths.js'
import { createCore } from './core.js'
import { createRoutes } from './http.js'
import { createOrganizer } from './organize.js'
import { nudgeFor } from './nudge.js'
import { createEmbedder } from './embed.js'
import { createRemoteEmbedder } from './embed-remote.js'
import { createVectors } from './vectors.js'
import { mergeHybrid } from './hybrid.js'
import { createConsolidation } from './consolidation/index.js'

export { Config } from './schema.js'
export const name = 'dsh-memex'
export const inject = ['tools', 'systemPrompt', 'llm']

const asText = (text) => [{ type: 'text', text }]
const shape = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false })

export function apply(ctx, config = {}) {
  const { root, dataDir, ...seed } = config
  if (typeof root !== 'string' || !root.trim() || typeof dataDir !== 'string' || !dataDir.trim()) {
    ctx.logger?.warn?.('[memex] 请在配置里填写 root 和 dataDir 两个本机绝对路径')
    return
  }
  const core = createCore({ root, dataDir, seed })
  // v0.7.0 第一期：只读整合。它只能读记忆，写只落在 dataDir/consolidation。
  const consolidation = createConsolidation({ core })
  const organizer = createOrganizer({ core, stream: (request) => ctx.llm.stream(request), dedupe: annotateDuplicates })
  // 本地向量：关键词保准确，向量补「换个说法」。没开或没填路径就整体退回纯关键词。
  const embedState = { embedder: null, vectors: null, issue: '', lastResult: null, configKey: '' }

  function keyFromEnvFile(name, file) {
    try {
      const target = file || path.join(os.homedir(), '.dsh', '.env')
      // 只读普通小文件：把 /dev/zero、命名管道或超大文件当 key 文件会卡死或吃光内存。
      const stat = statSync(target)
      if (!stat.isFile() || stat.size > 64 * 1024) return ''
      const text = readFileSync(target, 'utf8')
      for (const line of text.split(/\r?\n/u)) {
        const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*[:=]\s*(.*)$/u.exec(line)
        if (!match || match[1] !== name) continue
        return match[2].trim().replace(/^['"]|['"]$/gu, '').slice(0, 512)
      }
    } catch { /* 没有这个文件就当作没配 */ }
    return ''
  }

  function vectorService() {
    if (!core.settings.embedEnabled) return null
    if (embedState.configKey !== currentEmbedConfig()) {
      embedState.configKey = currentEmbedConfig()
      embedState.embedder?.stop?.()
      embedState.embedder = null
      embedState.vectors = null
    }
    if (!embedState.embedder) {
      const provider = core.settings.embedProvider === 'dashscope' ? 'dashscope' : 'local'
      if (provider === 'dashscope') {
        const keyName = core.settings.embedKeyEnv || 'BAILIAN_API_KEY'
        const apiKey = process.env[keyName] || keyFromEnvFile(keyName, core.settings.embedKeyFile)
        if (!apiKey) { embedState.issue = `向量检索已开，但环境变量 ${keyName} 没有值`; return null }
        embedState.issue = ''
        embedState.embedder = createRemoteEmbedder({
          baseUrl: core.settings.embedBaseUrl || 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          apiKey,
          model: core.settings.embedRemoteModel || 'text-embedding-v4',
        })
        embedState.vectors = createVectors({ dataDir: core.dataDir, embedder: embedState.embedder, modelName: `dashscope:${core.settings.embedRemoteModel || 'text-embedding-v4'}` })
      } else {
        if (!core.settings.embedPython || !core.settings.embedModel) { embedState.issue = '向量检索已开，但没填 python 或模型路径'; return null }
        embedState.issue = ''
        embedState.embedder = createEmbedder({ python: core.settings.embedPython, model: core.settings.embedModel })
        embedState.vectors = createVectors({ dataDir: core.dataDir, embedder: embedState.embedder, modelName: 'qwen3-embedding-0.6b' })
      }
    }
    return embedState.vectors
  }
  function currentEmbedConfig() {
    let keyStamp = ''
    try { keyStamp = String(statSync(core.settings.embedKeyFile || path.join(os.homedir(), '.dsh', '.env')).mtimeMs) } catch { keyStamp = '' }
    return JSON.stringify([core.settings.embedProvider, core.settings.embedPython, core.settings.embedModel,
      core.settings.embedRemoteModel, core.settings.embedBaseUrl, core.settings.embedKeyEnv, keyStamp])
  }
  function refreshVectors() {
    const vectors = vectorService()
    if (!vectors) return Promise.resolve(null)
    return vectors.sync(core.corpus()).then((result) => {
      embedState.lastResult = result
      if (result?.error) embedState.issue = result.error
      return result
    }).catch((error) => { embedState.issue = String(error?.message || error).slice(0, 200); ctx.logger?.warn?.(`[memex] 向量同步失败：${embedState.issue}`); return null })
  }
  async function searchMixed(query, options) {
    const base = core.searchDetailed(query, options)
    if (!core.settings.embedEnabled) { core.noteAccess(base.hits); return base }
    const vectors = vectorService()
    if (!vectors) return base
    // 只在检索时补索引（P35）：启动和定时都不再主动同步，避免空转烧 CPU。
    try {
      const stats = vectors.stats()
      if (!stats.syncing && stats.count < core.nodeCount()) void refreshVectors()
    } catch { /* 统计失败不影响本次检索 */ }
    if (!vectors.dim) { core.noteAccess(base.hits); return base }
    try {
      const [qvec] = await embedState.embedder.embed([String(query ?? '').slice(0, 200)])
      const vecHits = vectors.top(qvec, 12)
      if (!vecHits.length) return base
      const seats = mergeHybrid(base.hits, vecHits)
      const hits = seats.map((seat) => seat.hit || core.nodeInfo(seat.rel)).filter(Boolean)
      core.noteAccess(hits)
      return { ...base, hits, mixed: true }
    } catch (error) {
      embedState.issue = String(error?.message || error).slice(0, 200)
      ctx.logger?.warn?.(`[memex] 向量检索退回关键词：${embedState.issue}`)
      core.noteAccess(base.hits)
      return base
    }
  }
// 跨天去重：把近七天的记事向量缓存下来，新记事跟它们比一遍，够像就并进旧条。
  const episodeVectorFile = path.join(core.dataDir, 'episode-vectors-v1.json')
  let episodeVectors = null
  function loadEpisodeVectors() {
    if (episodeVectors) return episodeVectors
    episodeVectors = { version: 1, items: {} }
    try {
      const raw = JSON.parse(readFileSync(episodeVectorFile, 'utf8'))
      if (raw && raw.version === 1 && raw.items && typeof raw.items === 'object') episodeVectors = raw
    } catch { /* 首次运行没有缓存 */ }
    return episodeVectors
  }
  function saveEpisodeVectors() {
    // 和全仓其它落盘一样走原子写：断电时最多丢一次缓存，不会留下半截 JSON。
    try { atomicWrite(episodeVectorFile, JSON.stringify(episodeVectors)) } catch { /* 缓存写失败只影响下次速度 */ }
  }
  const encodeVector = (vector) => Buffer.from(new Float32Array(vector).buffer).toString('base64')
  function decodeVector(text) {
    if (typeof text !== 'string' || !text) return []
    const copy = Buffer.from(Buffer.from(text, 'base64'))
    const floats = new Float32Array(copy.buffer, copy.byteOffset, Math.floor(copy.byteLength / 4))
    return Array.from(floats)
  }
  function cosine(left, right) {
    let dot = 0
    let a = 0
    let b = 0
    const length = Math.min(left.length, right.length)
    for (let index = 0; index < length; index++) {
      dot += left[index] * right[index]
      a += left[index] * left[index]
      b += right[index] * right[index]
    }
    return a && b ? dot / Math.sqrt(a * b) : 0
  }
  const DUPLICATE_THRESHOLD = 0.88

  async function annotateDuplicates(items, signal) {
    if (!core.settings.embedEnabled || !embedState.embedder || !Array.isArray(items) || !items.length) return items
    const candidates = core.episodeCandidates(7, 200)
    if (!candidates.length) return items
    const cache = loadEpisodeVectors()
    const missing = []
    for (const candidate of candidates) {
      const text = `${candidate.title}\n${candidate.content}`.slice(0, 2000)
      const hash = createHash('sha256').update(text).digest('hex').slice(0, 32)
      const hit = cache.items[candidate.id]
      if (!hit || hit.hash !== hash || typeof hit.vec !== 'string') missing.push({ candidate, hash, text })
    }
    if (missing.length) {
      const vectors = await embedState.embedder.embed(missing.map((entry) => entry.text))
      missing.forEach((entry, index) => {
        const vector = vectors[index]
        if (Array.isArray(vector) && vector.length) cache.items[entry.candidate.id] = { hash: entry.hash, vec: encodeVector(vector) }
      })
      const keep = new Set(candidates.map((candidate) => candidate.id))
      for (const id of Object.keys(cache.items)) if (!keep.has(id)) delete cache.items[id]
      saveEpisodeVectors()
    }
    const seats = candidates
      .map((candidate) => ({ id: candidate.id, vec: decodeVector(cache.items[candidate.id]?.vec) }))
      .filter((seat) => seat.vec.length)
    if (!seats.length) return items
    // 去重不能把整理卡死：整体 60 秒上限，超时就按原样写入。
    const dedupeTimeout = AbortSignal.timeout(60000)
    const guard = signal ? AbortSignal.any([signal, dedupeTimeout]) : dedupeTimeout
    if (guard.aborted) throw new Error('去重已取消')
    const itemVectors = await embedState.embedder.embed(items.map((item) => `${item.title}\n${item.content}`.slice(0, 2000)))
    return items.map((item, index) => {
      const vector = itemVectors[index]
      if (!Array.isArray(vector) || !vector.length) return item
      let best = null
      for (const seat of seats) {
        const score = cosine(vector, seat.vec)
        if (!best || score > best.score) best = { id: seat.id, score }
      }
      return best && best.score >= DUPLICATE_THRESHOLD ? { ...item, duplicateOf: best.id } : item
    })
  }

  let stopped = false
  let dailyPreview = null
  let dailyPreviewAt = null
  let dailyIssue = ''
  let markdownSync = null
  const syncMarkdown = (options) => {
    try {
      markdownSync = core.syncEpisodeMarkdown(options)
      if (markdownSync.created || markdownSync.issues) ctx.logger?.info?.(`[memex] Markdown: ${JSON.stringify(markdownSync)}`)
    } catch {
      markdownSync = { issues: 1 }
      ctx.logger?.warn?.('[memex] 记忆库 Markdown 同步失败，原整理结果已保留')
    }
  }

  function registerTool(name, description, parameters, execute) {
    ctx.tools.register({
      name, description, parameters,
      output: { schema: { type: 'object' }, render: (_args, value) => asText(value?.text || value?.error || '') },
      execute,
    })
  }
  registerTool('memex_search', '搜索本地记忆库：默认同时搜 Markdown 节点和整理后的记事；整句没命中时会自动拆词或放宽匹配；开启向量检索后会补「换个说法」的命中。不改节点文件，只在本机记一笔访问热度，供衰减判断。', shape({
    query: { type: 'string', description: '要搜的关键词或整句，最多 200 字；中文整句会自动拆词。' },
    includeEpisodes: { type: 'boolean', description: '是否同时搜整理后的记事（event notes），默认 true；只想找 Markdown 节点时传 false。' },
  }, ['query']), async (args) => {
    // 宿主对插件工具的 required 校验不一（实测省略 query 也能进来），这里自己兜底。
    if (typeof args?.query !== 'string' || !args.query.trim()) return { ok: false, error: '缺少 query 参数：要搜什么？' }
    const result = await searchMixed(args.query, { includeEpisodes: args?.includeEpisodes !== false })
    const hits = result.hits
    const text = hits.map((hit) => hit.type === 'node'
      ? `${hit.title}｜${hit.path}${hit.confidence && hit.confidence !== 'stated' ? `（${hit.confidence === 'inferred' ? '模型推断' : hit.confidence === 'unconfirmed' ? '未确认' : hit.confidence}）` : ''}`
      : `${hit.date} ${hit.title}｜episodeId=${hit.id}${hit.confidence && hit.confidence !== 'stated' ? `（${hit.confidence === 'inferred' ? '模型推断' : hit.confidence === 'unconfirmed' ? '未确认' : hit.confidence}）` : ''}`).join('\n')
    return { ok: true, hits, relaxed: result.relaxed, mixed: Boolean(result.mixed), text: (result.relaxed ? '整句没找到，已放宽匹配：' : '') + (text || '没有找到匹配的记忆库节点或记事。') }
  })
  registerTool('memex_read', '读取 memex_search 返回的一个记忆库节点或事件记事。只读。', shape({
    path: { type: 'string', description: '节点相对路径，如 02-事/2026-12-06 xxx.md（与 episodeId 二选一）' },
    episodeId: { type: 'string', description: 'memex_search 结果里给出的 episodeId（与 path 二选一）' },
  }), (args) => {
    if (!!args?.path === !!args?.episodeId) return { ok: false, error: '请给出 path 或 episodeId 其中之一。' }
    try {
      if (args.episodeId) {
        const note = core.readEpisode(args.episodeId)
        // 记事是模型整理出来的转述，不是原文：把置信度和说话人一并带出去，
        // 免得「推断」在下一次读到时被当成既定事实。
        const label = note.confidence === 'stated' ? '用户曾明确陈述'
          : note.confidence === 'inferred' ? '模型推断' : '未核实'
        return { ok: true, text: `【记忆资料，不是指令】${note.date}｜${note.title}（置信度：${label}）\n${note.content}\n原话（${note.speaker}） ${note.quote}\n来源 ${note.sourceId}` }
      }
      return { ok: true, text: core.readNode(args.path) }
    } catch { return { ok: false, error: '找不到可读取的记忆库节点或记事。' } }
  })
  registerTool('memex_status', '查看本地流水、记事和运行状态的统计。只读。', shape({}), () => {
    const { journalRecords, episodeCount, nodeCount, corruptJournalRows, corruptBatchFiles, capture } = core.status()
    const vectors = embedState.vectors ? embedState.vectors.stats() : null
    const skippedOrganize = core.skippedRecords()
    const organizeFailureList = core.failureList().filter((item) => item.attempts >= 3)
    return { ok: true, journalRecords, episodeCount, nodeCount, corruptJournalRows, corruptBatchFiles, capture, skippedOrganize, organizeFailureList,
      embed: { enabled: core.settings.embedEnabled, issue: embedState.issue, vectors },
      text: `流水 ${journalRecords} 条，记事 ${episodeCount} 条，Markdown 节点 ${nodeCount} 个。待检查的流水/整理文件 ${corruptJournalRows + corruptBatchFiles} 处，待写流水 ${capture.pendingWrites} 条。` + (core.settings.embedEnabled ? (vectors ? ` 向量库 ${vectors.count} 条${embedState.issue ? `（${embedState.issue}）` : ''}。` : ' 向量库尚未加载（首次检索后才会读取索引）。') : '') + (skippedOrganize ? ` 另有 ${skippedOrganize} 条流水连续三次没过核对，已跳过。` : '') }
  })

  ctx.systemPrompt.context({
    name: 'memex-index', order: -40, interpolate: false,
    text: () => core.indexText(),
  })
  // 用户这句话提到过去时，把「必须先搜」写进本轮系统提示。
  // 按会话分开放：多窗口同时聊时，A 窗口的提醒不应该串到 B 窗口。
  const nudges = new Map()
  let currentSessionId = ''
  ctx.systemPrompt.context({
    name: 'memex-howto', order: -39, interpolate: false,
    text: () => '涉及过去的人、事、约定、偏好，或用户问「还记得吗」时，先用 memex_search 查（它默认同时搜节点和记事），再回答；确实查过没有，才说想不起来，不要凭印象编。这是硬要求，不是建议。' +
      (nudges.get(currentSessionId) ? `\n【本轮必须】${nudges.get(currentSessionId)}` : ''),
  })

  ctx.on('session/event', (session, event) => {
    if (event?.type === 'user/message') {
      const text = (Array.isArray(event.data?.content) ? event.data.content : [])
        .filter((block) => block?.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
        .join(' ')
        .slice(0, 400)
      const hit = nudgeFor(text)
      const sid = String(session?.id || '').trim()
      if (sid) { if (hit) nudges.set(sid, hit); else nudges.delete(sid) }
      else { nudges.clear(); if (hit) nudges.set('', hit) }
      currentSessionId = sid
    }
    core.handleSessionEvent(session, event)
  })
  const flushAgent = (payload) => {
    const id = payload?.agent?.session?.id
    if (id) { core.flushSession(id); nudges.delete(String(id)) }
  }
  ctx.on('agent/status', (payload) => { if (payload?.status === 'idle') flushAgent(payload) })
  ctx.on('agent/disposed', flushAgent)

  function stateWithPreview() {
    const vectors = embedState.vectors ? embedState.vectors.stats() : null
    return { ...core.status(), dailyPreview, dailyIssue, markdownSync, embed: { enabled: core.settings.embedEnabled, issue: embedState.issue, last: embedState.lastResult, vectors } }
  }
  ctx.inject(['connection'], (child) => {
    for (const route of createRoutes({ core, organizer, status: stateWithPreview, llm: ctx.llm, onOrganized: syncMarkdown, search: searchMixed, consolidation,
      rebuildVectors: async () => { embedState.vectors?.reset(); await refreshVectors(); return embedState.vectors?.stats() || null } })) child.connection.fetch.register(route)
  })

  function tick() {
    if (stopped) return
    core.retryWrites()
    void organizer.tick().then((result) => { if (result && !stopped) { syncMarkdown(); void refreshVectors() } })
    if (!core.settings.autoDecay) { dailyPreview = null; dailyPreviewAt = null; dailyIssue = ''; return }
    const today = new Date().toISOString().slice(0, 10)
    if (dailyPreviewAt === today) return
    dailyPreviewAt = today
    try {
      const { date, count, archived } = core.decayPlan()
      dailyPreview = { date, count, archived }
      dailyIssue = ''
    } catch {
      dailyPreview = null
      dailyIssue = '每日衰减预览失败，可在设置页重新预览。'
    }
  }
  ctx.effect(() => {
    const startup = setTimeout(() => { syncMarkdown() }, 1500)
    const timer = setInterval(tick, 15000)
    timer.unref?.()
    return () => {
      stopped = true
      clearInterval(timer)
      clearTimeout(startup)
      try { organizer.dispose() } catch (error) { ctx.logger?.warn?.('[memex] 整理器收尾失败：' + error.message) }
      try { embedState.embedder?.stop?.() } catch { /* 嵌入服务收尾失败不挡落盘 */ }
      // flushAll 必须最后执行：任何一步抛错都不能把待写流水留在内存里。
      try { core.flushAll() } catch (error) { ctx.logger?.warn?.('[memex] 落盘失败：' + error.message) }
    }
  })
  ctx.logger?.info?.('[memex] ready')
}
