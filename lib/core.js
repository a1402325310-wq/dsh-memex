import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { atomicWrite, checkedPath, instancePaths, safeAppend } from './paths.js'
import { createCapture, redactSecrets } from './capture.js'
import { createNodes } from './nodes.js'
import { episodeBranch } from './episode-markdown.js'
import { publishFormalNote } from './formal-nodes.js'

export { textContent, redactSecrets } from './capture.js'

const SOURCE_ID = /^[a-f0-9]{64}$/
const UUID = /^[a-f0-9-]{36}$/
const DAY_FILE = /^\d{4}-\d{2}-\d{2}\.jsonl$/
const options = ['captureEnabled', 'organizeEnabled', 'autoDecay', 'dailySummary', 'embedEnabled', 'embedPython', 'embedModel', 'embedProvider', 'embedKeyEnv', 'embedRemoteModel', 'embedBaseUrl', 'embedKeyFile', 'memoryProvider', 'memoryModel']
const defaults = Object.freeze({
  captureEnabled: false, organizeEnabled: false, autoDecay: false, dailySummary: true,
  embedEnabled: false, embedPython: '', embedModel: '',
  embedProvider: 'local', embedKeyEnv: 'BAILIAN_API_KEY', embedRemoteModel: 'text-embedding-v4',
  embedBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', embedKeyFile: '',
  memoryProvider: '', memoryModel: '', organizeEpoch: null,
  organizeFromTs: null, updatedAt: null,
})

function isObject(value) { return value !== null && typeof value === 'object' && !Array.isArray(value) }
const SHANGHAI_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' })
function dateKey(ts) {
  const parts = SHANGHAI_DAY.formatToParts(new Date(ts))
  const get = (type) => parts.find((part) => part.type === type)?.value || '00'
  return `${get('year')}-${get('month')}-${get('day')}`
}
function readOptional(file) {
  try { return readFileSync(checkedPath(file, { kind: 'file' }), 'utf8') }
  catch (error) { if (error.code === 'ENOENT') return null; throw error }
}
function readObject(file) {
  const raw = readOptional(file)
  if (raw === null) return null
  let value
  try { value = JSON.parse(raw) } catch { throw new Error(`无法解析 ${path.basename(file)}`) }
  if (!isObject(value)) throw new Error(`格式不正确：${path.basename(file)}`)
  return value
}
function writeObject(file, value) { atomicWrite(file, `${JSON.stringify(value, null, 2)}\n`) }
function normalizeOptions(patch) {
  if (!isObject(patch)) throw new TypeError('设置必须是对象')
  const clean = {}
  for (const key of options) {
    if (!Object.hasOwn(patch, key)) continue
    const value = patch[key]
    if (key === 'memoryProvider' || key === 'memoryModel' || key === 'embedPython' || key === 'embedModel' || key === 'embedProvider' || key === 'embedKeyEnv' || key === 'embedRemoteModel' || key === 'embedBaseUrl' || key === 'embedKeyFile') {
      const limit = key === 'embedPython' || key === 'embedModel' ? 400 : 200
      if (typeof value !== 'string' || value.length > limit || /[\x00-\x1f\x7f]/.test(value)) throw new TypeError(`${key} 格式不正确`)
      clean[key] = value.trim()
    } else {
      if (typeof value !== 'boolean') throw new TypeError(`${key} 必须是布尔值`)
      clean[key] = value
    }
  }
  return clean
}
function checkRoute(settings) {
  if (settings.organizeEnabled && !(settings.memoryProvider && settings.memoryModel)) {
    throw new TypeError('启用逐件整理需要指定 provider 和 model')
  }
}
function journalRecord(value) {
  return isObject(value) && (value.v === 1 || value.v === 2) && typeof value.id === 'string' && !!value.id &&
    typeof value.session === 'string' && Number.isSafeInteger(value.ts) && value.ts >= 0 && value.ts <= 8640000000000000 &&
    typeof value.user === 'string' && typeof value.assistant === 'string'
}
function listedFiles(dir, pattern) {
  try {
    return readdirSync(checkedPath(dir, { kind: 'dir' }), { withFileTypes: true })
      .filter((entry) => pattern.test(entry.name)).sort((a, b) => a.name.localeCompare(b.name))
  } catch (error) { if (error.code === 'ENOENT') return []; throw error }
}

export function createCore({ root, dataDir, seed = {}, now = Date.now } = {}) {
  const { memory, data } = instancePaths(root, dataDir)
  const journalDir = path.join(memory, 'journal')
  let journalReady = false
  const settingsFile = path.join(data, 'settings-v2.json')
  const stateFile = path.join(data, 'state-v2.json')
  const batchesDir = path.join(data, 'organized')
  let routeRevision = 0
  let identity = readObject(settingsFile)
  let settings
  if (identity) {
    if (identity.version !== 2 || !UUID.test(identity.captureId ?? '') || !isObject(identity.settings) ||
        typeof identity.root !== 'string' || path.relative(memory, identity.root) !== '') throw new Error('插件数据目录绑定到了其他记忆库，或设置版本不匹配')
    const stored = identity.settings
    const validEpoch = UUID.test(stored.organizeEpoch ?? '') && Number.isSafeInteger(stored.organizeFromTs)
    settings = { ...defaults, ...normalizeOptions(stored),
      organizeEpoch: validEpoch ? stored.organizeEpoch : null,
      organizeFromTs: validEpoch ? stored.organizeFromTs : null,
      updatedAt: typeof stored.updatedAt === 'string' ? stored.updatedAt : null,
    }
    if (settings.organizeEnabled && !validEpoch) throw new Error('整理授权记录有误，需要重新配置此实例')
    checkRoute(settings)
  } else {
    const options = normalizeOptions(seed)
    checkRoute(options)
    settings = { ...defaults, ...options, updatedAt: new Date(now()).toISOString() }
    if (settings.organizeEnabled) {
      settings.organizeEpoch = randomUUID()
      settings.organizeFromTs = now()
    }
    identity = { version: 2, root: memory, captureId: randomUUID(), settings }
    writeObject(settingsFile, identity)
  }
  const nodes = createNodes({ root: memory, dataDir: data, now })
  let state = readObject(stateFile) || { lastOrganizeAt: null, lastScheduledSlot: null, lastOrganizeCount: null, lastDecayAt: null, organizeFailures: 0, lastOrganizeFailureAt: null, lastOrganizeFailure: null }
  if (state.lastScheduledSlot !== null && !Number.isSafeInteger(state.lastScheduledSlot)) throw new Error('整理时段记录格式无效')
  function updateState(patch) {
    const next = { ...state, ...patch }
    writeObject(stateFile, next)
    state = next
  }
  function storeSettings(patch) {
    const clean = normalizeOptions(patch)
    const next = { ...settings, ...clean, updatedAt: new Date(now()).toISOString() }
    checkRoute(next)
    const routeChanged = next.memoryProvider !== settings.memoryProvider || next.memoryModel !== settings.memoryModel
    if (routeChanged) {
      next.organizeEpoch = null
      next.organizeFromTs = null
    }
    if (next.organizeEnabled && !next.organizeEpoch) {
      next.organizeEpoch = randomUUID()
      next.organizeFromTs = now()
    }
    const identityNext = { ...identity, settings: next }
    writeObject(settingsFile, identityNext)
    if (routeChanged || next.organizeEnabled !== settings.organizeEnabled) routeRevision++
    settings = next
    identity = identityNext
    return { ...settings }
  }

  // 流水只追加：整天文件重写改成尾部 append，进程内缓存当天已有的 id 做去重。
  const journalIdIndex = new Map()
  function journalIds(file) {
    let size = 0
    try { size = lstatSync(file).size } catch { size = 0 }
    const cached = journalIdIndex.get(file)
    if (cached && cached.size === size) return cached.ids
    const ids = new Set()
    const raw = size ? (readOptional(file) ?? '') : ''
    for (const line of raw.split(/\r?\n/)) {
      if (!line) continue
      try { const value = JSON.parse(line); if (value?.id) ids.add(value.id) } catch { /* 坏行留给扫描报 */ }
    }
    const entry = { size, ids }
    journalIdIndex.set(file, entry)
    return ids
  }
  function endsWithNewline(file) {
    try {
      const fd = openSync(file, 'r')
      try {
        const size = fstatSync(fd).size
        if (!size) return true
        const buffer = Buffer.alloc(1)
        readSync(fd, buffer, 0, 1, size - 1)
        return buffer[0] === 10
      } finally { closeSync(fd) }
    } catch { return false }
  }
  function persistJournal(record, retried) {
    const file = path.join(journalDir, `${dateKey(record.ts)}.jsonl`)
    // 全新记忆库第一次采集时 journal/ 还不存在：追加写入不会建目录，
    // 少了这一步 tick() 每 15 秒重试一次，永远 ENOENT。
    // 建目录之后仍要逐次复核路径链：目录可能在这之后被换成指向外部的链接。
    if (!journalReady) { mkdirSync(journalDir, { recursive: true }); journalReady = true }
    const ids = journalIds(file)
    if (ids.has(record.id)) return
    const needsNewline = existsSync(file) && !endsWithNewline(file)
    const line = `${needsNewline ? '\n' : ''}${JSON.stringify(record)}\n`
    safeAppend(file, line)
    ids.add(record.id)
    // 缓存 size 按实际写入的字节数累加（含补的换行），与 lstatSync().size 保持一致。
    const cached = journalIdIndex.get(file)
    if (cached) cached.size += Buffer.byteLength(line)
    else journalIdIndex.set(file, { size: Buffer.byteLength(line), ids })
  }
  const capture = createCapture({
    now, persist: persistJournal,
    currentPolicy: () => ({ captureEnabled: settings.captureEnabled, captureId: identity.captureId,
      organizeEpoch: settings.organizeEnabled ? settings.organizeEpoch : null }),
  })

  function scanJournal({ fromTs = 0 } = {}) {
    const records = []
    const issues = []
    const ids = new Set()
    const firstDay = dateKey(fromTs)
    for (const entry of listedFiles(journalDir, DAY_FILE)) {
      if (fromTs && entry.name.slice(0, 10) < firstDay) continue
      const file = path.join(journalDir, entry.name)
      let raw
      try { raw = readOptional(file) } catch { issues.push({ file: entry.name, line: null }); continue }
      if (raw === null) continue
      for (const [index, line] of raw.split(/\r?\n/).entries()) {
        if (!line.trim()) continue
        let value
        try { value = JSON.parse(line) } catch { /* invalid row */ }
        if (!journalRecord(value)) { issues.push({ file: entry.name, line: index + 1 }); continue }
        if (value.ts < fromTs || ids.has(value.id)) continue
        ids.add(value.id)
        records.push(value)
      }
    }
    records.sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id))
    return { records, issues }
  }

  function batchPath(sourceId) {
    if (!SOURCE_ID.test(sourceId)) throw new TypeError('流水 ID 格式无效')
    return path.join(batchesDir, `${sourceId}.json`)
  }
  function validEpisode(item) {
    return isObject(item) && typeof item.id === 'string' && typeof item.sourceId === 'string' &&
      typeof item.title === 'string' && typeof item.content === 'string' && typeof item.quote === 'string' &&
      (item.speaker === 'user' || item.speaker === 'assistant')
  }
  function readBatch(sourceId) {
    const batch = readObject(batchPath(sourceId))
    if (batch === null) return null
    if (batch.version !== 1 || batch.sourceId !== sourceId || batch.captureId !== identity.captureId ||
        !Array.isArray(batch.items) || !batch.items.every((item) => validEpisode(item) && item.sourceId === sourceId)) {
      throw new Error(`整理批次格式无效：${sourceId}`)
    }
    return batch
  }
  // 记事缓存：385+ 个批次文件不必每次状态/检索/提交都重读一遍。
  let episodesCache = null
  let episodesCacheAt = 0
  function invalidateEpisodes() { episodesCache = null }
  function listEpisodes() {
    const stamp = now()
    if (episodesCache && stamp - episodesCacheAt < 30000) return episodesCache
    const episodes = []
    const issues = []
    for (const entry of listedFiles(batchesDir, /^[a-f0-9]{64}\.json$/)) {
      const sourceId = entry.name.slice(0, -5)
      try { episodes.push(...(readBatch(sourceId)?.items ?? [])) } catch { issues.push(entry.name) }
    }
    episodesCache = { episodes, issues }
    episodesCacheAt = stamp
    return episodesCache
  }
  // 去重候选：近 N 天整理出来的记事，供向量比对用。
  function episodeCandidates(days = 7, limit = 400) {
    const cutoff = now() - Math.max(1, days) * 86400000
    const { episodes } = listEpisodes()
    return episodes.filter((episode) => (episode.ts || 0) >= cutoff).slice(-Math.max(1, limit))
  }
  // 2026-12-06 起只写正式节点：旧的 02-事/自动记事/*.markdown 当作历史档案，不再新增也不再同步。
  // 增量发布：只处理清单里没记过的批次，不再每 5 分钟全量重扫。
  const markdownManifestFile = path.join(data, 'markdown-published-v1.json')
  function readMarkdownManifest() {
    try {
      const raw = readObject(markdownManifestFile)
      if (raw && raw.version === 1 && isObject(raw.items)) return raw
    } catch { /* 清单坏了就当空表，重建一次 */ }
    return { version: 1, items: Object.create(null) }
  }
  function syncEpisodeMarkdown({ all = false } = {}) {
    const result = { published: 0, skipped: 0, issues: 0 }
    if (!identity.captureId) return result
    const manifest = readMarkdownManifest()
    let touched = false
    for (const entry of listedFiles(batchesDir, /^[a-f0-9]{64}\.json$/)) {
      const sourceId = entry.name.slice(0, -5)
      try {
        const batch = readBatch(sourceId)
        if (!batch) continue
        const known = Number(manifest.items[sourceId]) || 0
        if (!all && batch.items.length && known >= batch.items.length) continue
        // 只有整批都写完才推进 manifest。否则「已处理」会把没发出去的记事永久挡住：
        // 下次同步看到 known >= items.length 就跳过，那条记事再也补不上。
        let complete = true
        for (const note of batch.items) {
          try {
            const outcome = publishFormalNote(memory, note)
            if (outcome === 'published') result.published++
            else result.skipped++
          } catch (error) {
            result.issues++
            complete = false
            result.failed = (result.failed || 0) + 1
            result.lastIssue = String(error?.message || error).slice(0, 200)
          }
        }
        if (complete && (!all || batch.items.length)) {
          manifest.items[sourceId] = batch.items.length
          touched = true
        }
      } catch { result.issues++ }
    }
    if (touched) {
      nodes.invalidate?.()
      const entries = Object.entries(manifest.items).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).slice(-5000)
      writeObject(markdownManifestFile, { version: 1, items: Object.fromEntries(entries) })
    }
    return result
  }
  function belongsToRoute(record, route) {
    return journalRecord(record) && record.v === 2 && SOURCE_ID.test(record.id) && record.captureId === identity.captureId &&
      route.organizeEnabled && route.organizeEpoch && record.organizeEpoch === route.organizeEpoch && record.ts >= route.organizeFromTs
  }
  function pendingJournal(cutoff) {
    const route = settings
    if (!route.organizeEnabled) return { records: [], issues: [] }
    const { records, issues } = scanJournal({ fromTs: route.organizeFromTs })
    const failures = organizeFailures()
    const pending = []
    let skipped = 0
    for (const record of records) {
      if (record.ts > cutoff || !belongsToRoute(record, route)) continue
      try {
        if (readBatch(record.id) !== null) continue
        if ((Number(failures[record.id]?.attempts) || 0) >= MAX_ORGANIZE_ATTEMPTS) { skipped++; continue }
        pending.push(record)
      } catch { issues.push({ file: `${record.id}.json`, line: null }) }
    }
    return { records: pending, issues, skipped }
  }
  // 可信度只有三档：用户明确说过 / 模型推断 / 未确认。
  const CONFIDENCE = new Set(['stated', 'inferred', 'unconfirmed'])
  function confidenceOf(value) {
    return CONFIDENCE.has(value) ? value : 'unconfirmed'
  }

  // 近义判定：把标题+正文拆成二字片段集合，交集占并集七成以上就算同一件事。
  function wordShape(text) {
    const shape = new Set()
    for (const part of String(text).toLocaleLowerCase().replace(/[^\u4e00-\u9fffa-z0-9]+/gu, ' ').split(' ')) {
      if (part.length >= 2) for (let i = 0; i + 2 <= part.length; i++) shape.add(part.slice(i, i + 2))
      else if (part) shape.add(part)
    }
    return shape
  }

  function similarShape(left, right) {
    const small = Math.min(left.size, right.size)
    if (small < 5) return false
    let hit = 0
    for (const word of left) if (right.has(word)) hit++
    // 用包含度而不是交并比：短句里改一两个词，交并比会掉得太快。
    return hit >= 5 && hit / small >= 0.65
  }

  // 重复的事不另开一条，把新原话追到已有记事的 merged 里，保留出处。
  function mergeInto(episode, note) {
    const batch = readBatch(episode.sourceId)
    if (!batch) return 'miss'
    const target = batch.items.find((item) => item.id === episode.id)
    if (!target) return 'miss'
    const merged = Array.isArray(target.merged) ? target.merged : []
    if (merged.some((entry) => entry.quote === note.quote)) return 'duplicate'
    target.merged = [...merged, { date: note.date, ts: note.ts, speaker: note.speaker, quote: note.quote, sourceId: note.sourceId }].slice(-3)
    // 后一次讲得更完整时正文跟着更新，旧说法留在 merged 里可追溯。
    const nextContent = String(note.content || '').trim()
    const oldContent = String(target.content || '').trim()
    if (nextContent && nextContent !== oldContent && nextContent.length >= oldContent.length * 1.15) {
      target.content = nextContent
      if (note.title && nextContent.length >= oldContent.length * 1.5) target.title = note.title
      target.updated = note.date
    }
    writeObject(batchPath(episode.sourceId), batch)
    return 'merged'
  }

  // 模型偶尔漏掉 importance：按内容给一个保守的分，不让所有事件都落回同一个默认值。
  function importanceScore(item) {
    const raw = Number(item.importance)
    if (Number.isFinite(raw)) return Math.max(0, Math.min(100, raw))
    const title = String(item.title || '')
    const text = `${title}\n${item.content || ''}`
    let score = 50
    const strong = /决定|修好|改成|约定|答应|记住|不许|以后|根因|事故|崩溃|超时|第一次|定了/u.test(text)
    if (strong) score += 15
    if (/原话（用户）|用户说|用户要求/u.test(text)) score += 5
    if (text.length > 900) score += 5
    if (text.length < 260 && !strong) score -= 8
    if (/晚安|早安|抱抱|哈哈|收到|好的|谢谢|路过/u.test(title)) score -= 10
    return Math.max(5, Math.min(95, score))
  }

  // 引文核对：完全一致优先；模型多打空格、换引号或拿「…」跳过中间时，按放宽后仍要在原文里按顺序找到。
  // 只证明「这句话在原文里出现过」不等于内容属实，所以另加两条硬约束：
  //   1. 引文太短就不算证据（「收」「嗯」这类能配上任何结论）；
  //   2. 省略号跨度不能太大，否则等于拿两段无关原文拼出一句话。
  const QUOTE_MIN_CHARS = 3
  const QUOTE_WEAK_CHARS = 8
  const QUOTE_MAX_SPAN = 200
  const flatten = (text) => String(text).replace(/[\s\u3000]+/gu, '').replace(/[“”]/gu, '"').replace(/[‘’]/gu, "'").replace(/…/gu, '...')
  function quoteMatches(source, quote) {
    if (source.includes(quote)) return true
    const flatSource = flatten(source)
    const flatQuote = flatten(quote)
    if (flatQuote && flatSource.includes(flatQuote)) return true
    const parts = String(quote).split(/…|\.\.\./u).map((part) => flatten(part)).filter(Boolean)
    if (parts.length > 1) {
      let cursor = 0
      for (const part of parts) {
        const found = flatSource.indexOf(part, cursor)
        if (found < 0) return false
        cursor = found + part.length
      }
      return true
    }
    return false
  }
  // 引文强度的可判定检查：长度、省略跨度。quoteMatches 只管「找得到」。
  // 返回 null 表示通过；返回对象表示「能收，但要降级」。
  function quoteIsEvidence(source, quote) {
    if (!quoteMatches(source, quote)) return { reject: '引用无法在原始发言中核对' }
    const flatQuote = flatten(quote)
    if (flatQuote.length < QUOTE_MIN_CHARS) return { reject: `引文太短（至少 ${QUOTE_MIN_CHARS} 字才算引用）` }
    const parts = String(quote).split(/…|\.\.\./u).map((part) => flatten(part)).filter(Boolean)
    if (parts.length > 1) {
      const flatSource = flatten(source)
      let cursor = 0
      let span = 0
      for (const part of parts) {
        const found = flatSource.indexOf(part, cursor)
        if (found < 0) return { reject: '引用无法在原始发言中核对' }
        span += found - cursor + part.length
        cursor = found + part.length
      }
      if (span > QUOTE_MAX_SPAN) return { reject: '引文跨度太大，等于拼句' }
    }
    // 短引文能配上任何结论（「收」「嗯」），所以它不能支撑「用户明确说过」这种强断言。
    if (flatQuote.length < QUOTE_WEAK_CHARS) return { weak: true }
    return null
  }

  function commitOrganized(record, items, expectedRouteRevision = routeRevision) {
    if (expectedRouteRevision !== routeRevision || !belongsToRoute(record, settings)) throw new Error('整理授权已变更')
    const file = batchPath(record.id)
    if (readBatch(record.id) !== null) return []
    if (!Array.isArray(items)) throw new TypeError('整理结果必须为数组')
    // Redact before validating and committing so the same outbound source text is used for citations.
    const sources = { user: redactSecrets(record.user), assistant: redactSecrets(record.assistant) }
    const seen = new Set()
    const notes = []
    // 近义去重只看最近三天，避免把同一件事拆成好几条。
    const allEpisodes = listEpisodes().episodes
    const nearby = allEpisodes.filter((episode) => Math.abs((episode.ts || 0) - record.ts) <= 3 * 86400000).slice(0, 150)
    const byId = new Map(allEpisodes.map((episode) => [episode.id, episode]))
    for (const item of items) {
      if (!isObject(item) || !['user', 'assistant'].includes(item.speaker) ||
          !['title', 'content', 'quote'].every((key) => typeof item[key] === 'string')) throw new Error('记事字段不完整')
      const title = redactSecrets(item.title.trim())
      const content = redactSecrets(item.content.trim())
      const quote = redactSecrets(item.quote.trim())
      if (!title || title.length > 200 || !content || content.length > 5000 || !quote || quote.length > 1000) {
        throw new Error('记事字段超长或为空')
      }
      const quoteProblem = quoteIsEvidence(sources[item.speaker], quote)
      if (quoteProblem?.reject) throw new Error(`记事引用不足以支撑正文：${quoteProblem.reject}`)
      // stated 是「用户本人明确说过」，模型不能替用户背书：助手来源一律降级，
      // 引文过短时也不足以支撑强断言，一并降成 inferred。
      const claimed = confidenceOf(item.confidence)
      const confidence = claimed === 'stated' && (item.speaker !== 'user' || quoteProblem?.weak) ? 'inferred' : claimed
      const id = createHash('sha256').update(JSON.stringify([record.id, item.speaker, quote, title])).digest('hex')
      if (seen.has(id)) continue
      seen.add(id)
      const branch = episodeBranch(item.branch) && (item.branch !== 'said' || item.speaker === 'user') ? item.branch : null
      const target = typeof item.nodeTitle === 'string' ? redactSecrets(item.nodeTitle.trim()) : ''
      // An ungrounded entity/method name is not allowed to create a branch node.
      const formal = branch && target && sources[item.speaker].includes(target)
        ? { title: target } : { title }
      const groundedBranch = branch && formal.title === target && target !== '' && sources[item.speaker].includes(target) ? branch : null
      const score = importanceScore(item)
      const note = { id, sourceId: record.id, date: dateKey(record.ts), ts: record.ts, session: record.session, turn: record.turn,
        speaker: item.speaker, title, content, quote, confidence,
        importance: Math.round((0.35 + 0.6 * (score / 100)) * 1000) / 1000, formal, ...(groundedBranch ? { branch: groundedBranch } : {}) }
      if (typeof item.duplicateOf === 'string' && byId.has(item.duplicateOf) && mergeInto(byId.get(item.duplicateOf), note) !== 'miss') continue
      const signature = wordShape(content)
      const twin = nearby.find((episode) => similarShape(signature, wordShape(episode.content)))
      if (twin && mergeInto(twin, note) !== 'miss') continue
      notes.push(note)
    }
    // An empty result is saved too. This file is both the result and the completion marker.
    writeObject(file, { version: 1, sourceId: record.id, captureId: identity.captureId, organizeEpoch: record.organizeEpoch, items: notes })
    invalidateEpisodes()
    return notes
  }

  function episodeTerms(query) {
    const q = String(query).toLocaleLowerCase().slice(0, 200)
    const pieces = q.split(/[ ,，。、；：！？!?.;:]+/).filter(Boolean)
    if (pieces.length > 1) return pieces.slice(0, 12)
    const grams = []
    for (let i = 0; i + 2 <= q.length; i++) grams.push(q.slice(i, i + 2))
    // 长句会产生上百个二字片段，每个都要把全部记事扫一遍：留前 10 个就够。
    return grams.length ? [...new Set(grams)].slice(0, 10) : [q]
  }
  // 记事按覆盖率排序：至少对上两个词、且覆盖三成才算，避免一个字眼把整库拉出来。
  function matchEpisodes(query) {
    const q = String(query).toLocaleLowerCase()
    if (!q) return []
    const terms = episodeTerms(q)
    const scored = []
    for (const note of listEpisodes().episodes) {
      const hay = `${note.title} ${note.content} ${note.quote}`.toLocaleLowerCase()
      const matched = terms.filter((term) => hay.includes(term)).length
      const whole = hay.includes(q)
      const titleHit = terms.some((term) => note.title.toLocaleLowerCase().includes(term))
      const coverage = matched / terms.length
      if (!whole && !titleHit && !((matched >= 2 && coverage >= 0.34) || (terms.length === 1 && matched === 1))) continue
      const titleBonus = terms.some((term) => note.title.toLocaleLowerCase().includes(term)) ? 0.2 : 0
      scored.push({ type: 'episode', id: note.id, title: note.title, date: note.date, confidence: note.confidence,
        excerpt: note.content.slice(0, 500), ts: note.ts, score: (whole ? 1 : coverage) + titleBonus })
    }
    scored.sort((a, b) => b.score - a.score || b.ts - a.ts || a.id.localeCompare(b.id))
    const best = scored.length ? scored[0].score : 0
    return scored.filter((note) => note.score >= best * 0.5).slice(0, 3)
      .map(({ score, ...note }) => ({ ...note, strength: score }))
  }
  // 把口语里的时间词和虚词拔掉，只留内容词，再按内容搜；时间词另外变成日期窗。
  const FILLER = ['还记得吗', '还记得', '记得', '说的是', '说的', '说过', '说了', '聊过', '聊了', '什么', '怎么', '那个', '这个', '哪些', '哪个', '那次', '上次', '之前', '以前', '当时', '真的', '事情', '东西', '吗', '呢', '啊', '吧', '呀', '嘛', '哦', '的', '了', '是', '在', '和', '与', '我', '你', '他', '她', '它', '们', '就', '都', '也', '还', '又', '很', '太', '把', '被', '跟', '给', '让', '但', '然后', '现在', '时候', '可以', '能不能', '告诉', '说', '聊', '事']

  function localDay(offset = 0) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' })
      .format(new Date(now() - offset * 86400000))
  }

  function parseQuery(raw) {
    let text = raw
    let from = ''
    let to = ''
    let label = ''
    const set = (first, last, name) => { from = first; to = last; label = name }
    let match
    if ((match = /(\d{4})-(\d{1,2})-(\d{1,2})/u.exec(text))) {
      const day = `${match[1]}-${String(match[2]).padStart(2, '0')}-${String(match[3]).padStart(2, '0')}`
      set(day, day, day)
    } else if ((match = /(\d{1,2})月(\d{1,2})日?/u.exec(text))) {
      const day = `${localDay(0).slice(0, 4)}-${String(match[1]).padStart(2, '0')}-${String(match[2]).padStart(2, '0')}`
      set(day, day, day)
    } else if (/大前天/u.test(text)) {
      set(localDay(3), localDay(3), '大前天')
    } else if (/前天/u.test(text)) {
      set(localDay(2), localDay(2), '前天')
    } else if (/昨天|昨日|昨晚|昨夜/u.test(text)) {
      set(localDay(1), localDay(1), '昨天')
    } else if (/今天|今日|今晚|今早|今儿|刚才|刚刚/u.test(text)) {
      set(localDay(0), localDay(0), '今天')
    } else if ((match = /最近\s*(\d+)\s*天/u.exec(text))) {
      set(localDay(Number(match[1]) - 1), localDay(0), `最近${match[1]}天`)
    } else if (/这周|本周|这个星期/u.test(text)) {
      set(localDay(6), localDay(0), '这周')
    } else if (/上周|上个星期/u.test(text)) {
      set(localDay(13), localDay(7), '上周')
    } else if (/最近|这几天|这两天|近期/u.test(text)) {
      set(localDay(6), localDay(0), '最近几天')
    }
    text = text.replace(/大前天|前天|昨天|昨日|昨晚|昨夜|今天|今日|今晚|今早|今儿|刚才|刚刚|这周|本周|这个星期|上周|上个星期|最近\s*\d+\s*天|最近|这几天|这两天|近期|\d{4}-\d{1,2}-\d{1,2}|\d{1,2}月\d{1,2}日?/gu, ' ')
    for (const word of FILLER) text = text.split(word).join(' ')
    text = text.replace(/[，。！？、；：,.!?;:\s]+/gu, ' ').trim()
    return { clean: text.slice(0, 100), window: from ? { from, to, label } : null }
  }

  const hitDay = (hit) => hit.occurredAt || hit.date || hit.titleDate || hit.created || ''
  function applyWindow(hits, window) {
    if (!window) return hits
    const inside = hits.filter((hit) => { const day = hitDay(hit); return day && day >= window.from && day <= window.to })
    if (inside.length) return inside
    return hits.filter((hit) => !hitDay(hit)) // 日期不明的留着，日期确定的窗内没有就不硬塞
  }

  function recentEpisodes(window, includeEpisodes) {
    if (!includeEpisodes || !window) return []
    return listEpisodes().episodes
      .filter((note) => note.date >= window.from && note.date <= window.to)
      .sort((a, b) => (b.ts || 0) - (a.ts || 0))
      .slice(0, 8)
      .map((note) => ({ type: 'episode', id: note.id, title: note.title, date: note.date, confidence: note.confidence, excerpt: note.content.slice(0, 500), ts: note.ts }))
  }

  // 逐层放宽：先清口语词再整句搜 → 按空格/标点拆词 → 相邻两字（要求同时命中两个片段）。
  function searchDetailed(query, { includeEpisodes = true } = {}) {
    const raw = typeof query === 'string' ? query.trim().slice(0, 200) : ''
    if (!raw) return { hits: [], relaxed: false, tried: [] }
    const { clean, window } = parseQuery(raw)
    const tried = [raw]
    if (clean && clean !== raw) tried.push(clean)
    // 节点分数是 BM25 原值，记事是 0～1 的覆盖率；先各自归一，再放在同一张榜上排。
    const collect = (term) => {
      const found = nodes.search(term)
      const episodes = includeEpisodes ? matchEpisodes(term) : []
      const bestNode = found.reduce((top, hit) => Math.max(top, hit.score), 0) || 1
      const merged = [
        ...episodes.map(({ strength, ...note }) => ({ ...note, rank: Number(strength) || 0 })),
        ...found.map((hit) => {
          const pieces = String(term).split(/[ ,，。、；：！？!?.;:]+/).filter(Boolean)
          const titleAll = pieces.length > 1 && pieces.every((piece) => hit.title.includes(piece))
          const exact = hit.title === term || hit.title.includes(term) || term.includes(hit.title) || titleAll
          // 短查询（两个字上下）里标题命中通常就是用户要的那条，压过零散记事。
          return { ...hit, rank: exact ? (String(term).length <= 6 ? 1.6 : 1.3) : (hit.score / bestNode) * 0.9 }
        }),
      ]
      const sorted = merged.sort((a, b) => b.rank - a.rank || (b.ts || 0) - (a.ts || 0))
      // 短查询里标题直接命中的节点先站队，不跟记事比分。
      // 短查询先看「短标题」节点（常青概念/技能），再看日期开头的事件和记事。
      const titleFirst = String(term).length <= 6 ? sorted.filter((hit) => hit.type !== 'episode' && String(hit.title).includes(term) && String(hit.title).length <= String(term).length + 8) : []
      const ordered = titleFirst.length ? [...titleFirst, ...sorted.filter((hit) => !titleFirst.includes(hit))] : sorted
      const exactNode = ordered.some((hit) => hit.type !== 'episode' && hit.rank >= 1.2)
      const strong = exactNode ? [] : ordered.filter((hit) => hit.type === 'episode' && hit.rank >= 0.9)
      if (strong.length) {
        const notes = ordered.filter((hit) => hit.type === 'episode')
        const nodes = ordered.filter((hit) => hit.type !== 'episode').slice(0, strong.length >= 2 ? 1 : 2)
        return [...notes, ...nodes].map(({ rank, ...hit }) => hit)
      }
      return ordered.slice(0, 8).map(({ rank, ...hit }) => hit)
    }
    const finish = (hits, relaxed) => ({ hits: applyWindow(hits, window), relaxed, tried, window: window ? window.label : '' })
    const base = clean || raw
    let hits = collect(base)
    if (hits.length) return finish(hits, false)
    const pieces = base.split(/[ ,，。、；：！？!?.;:]+/).map((part) => part.trim()).filter((part) => part && part !== base)
    for (const piece of pieces) {
      tried.push(piece)
      hits = collect(piece)
      if (hits.length) return finish(hits, true)
    }
    if (base.length > 2) {
      // 回退最多试 10 个二字片段，避免长句没命中时把全库扫十几遍。
      const grams = [...new Set(Array.from({ length: base.length - 1 }, (_, index) => base.slice(index, index + 2)))].slice(0, 10)
      const tally = new Map()
      for (const gram of grams) {
        tried.push(gram)
        for (const hit of collect(gram)) {
          const key = `${hit.type}:${hit.id || hit.path || hit.title}`
          const seat = tally.get(key) || { hit, grams: new Set(), inTitle: false }
          seat.grams.add(gram)
          if (String(hit.title).toLocaleLowerCase().includes(gram)) seat.inTitle = true
          tally.set(key, seat)
        }
      }
      // 二字片段必须至少有一个落在标题上，否则「总结发现」里的「结发」也会把无关节点拖出来。
      const strong = [...tally.values()].filter((seat) => seat.grams.size >= 2 && seat.inTitle)
        .sort((a, b) => b.grams.size - a.grams.size)
      if (strong.length) return finish(strong.slice(0, 8).map(({ hit }) => hit), true)
    }
    if (window) {
      const recent = recentEpisodes(window, includeEpisodes)
      if (!recent.length) recordMiss(raw, window, tried)
      return finish(recent, true)
    }
    recordMiss(raw, window, tried)
    return finish([], false)
  }
  function search(query, options = {}) { return searchDetailed(query, options).hits }
  function readEpisode(id) {
    if (!SOURCE_ID.test(id)) throw new TypeError('记事 ID 格式无效')
    const found = listEpisodes().episodes.find((episode) => episode.id === id)
    if (!found) throw new Error('没有找到该记事')
    return found
  }
  // 搜不到时留一条痕迹，隔几天回看就知道哪段经历当初没记全。
  function recordMiss(raw, window, tried) {
    try {
      const file = path.join(data, 'misses.jsonl')
      // tried 里是检索时试过的词，同样可能带着凭据，逐项脱敏后再落盘。
      const cleaned = (Array.isArray(tried) ? tried : []).slice(0, 8).map((item) => redactSecrets(String(item)).slice(0, 120))
      safeAppend(file, JSON.stringify({ ts: Date.now(), query: redactSecrets(raw).slice(0, 200), window: window ? window.label : '', tried: cleaned }) + '\n')
      const text = readFileSync(file, 'utf8')
      if (text.length > 400000) atomicWrite(file, text.split('\n').filter(Boolean).slice(-1500).join('\n') + '\n')
    } catch { /* 留痕失败不影响检索本身 */ }
  }

  function missCount() {
    try { return readFileSync(path.join(data, 'misses.jsonl'), 'utf8').split('\n').filter(Boolean).length } catch { return 0 }
  }

  // 访问热度：检索命中的节点只记一份热度账，不改节点文件本身。
  const accessFile = () => path.join(data, 'access-v1.json')
  function accessStats() {
    try {
      const raw = readObject(accessFile())
      if (!raw || raw.version !== 1 || !isObject(raw.nodes)) return {}
      const out = {}
      for (const [relative, value] of Object.entries(raw.nodes)) {
        if (!isObject(value) || !Number.isFinite(value.at)) continue
        out[relative] = { at: value.at, count: Math.max(1, Number(value.count) || 1) }
      }
      return out
    } catch { return {} }
  }
  function noteAccess(hits) {
    try {
      const list = Array.isArray(hits) ? hits : []
      const stamp = now()
      const nodes = {}
      const existing = readObject(accessFile())
      if (existing && existing.version === 1 && isObject(existing.nodes)) {
        for (const [relative, value] of Object.entries(existing.nodes)) {
          if (isObject(value) && Number.isFinite(value.at) && stamp - value.at < 200 * 86400000) nodes[relative] = value
        }
      }
      let touched = false
      for (const hit of list) {
        if (!hit || hit.type !== 'node' || typeof hit.path !== 'string') continue
        const previous = isObject(nodes[hit.path]) ? nodes[hit.path] : {}
        nodes[hit.path] = { at: stamp, count: Math.min(9999, (Number(previous.count) || 0) + 1) }
        touched = true
      }
      if (touched) writeObject(accessFile(), { version: 1, nodes })
    } catch { /* 热度记录失败不影响检索 */ }
  }

  // 放弃的流水：同一条连续三次对不上就跳过，避免每天重复花钱撞同一句。
  const MAX_ORGANIZE_ATTEMPTS = 3
  const failuresFile = () => path.join(data, 'organize-failures-v1.json')
  function organizeFailures() {
    try {
      const raw = readObject(failuresFile())
      if (!raw || raw.version !== 1 || !isObject(raw.records)) return {}
      return raw.records
    } catch { return {} }
  }
  function noteOrganizeFailure(id, reason) {
    if (typeof id !== 'string') return
    try {
      const records = organizeFailures()
      const previous = isObject(records[id]) ? records[id] : {}
      records[id] = {
        attempts: Math.min(99, (Number(previous.attempts) || 0) + 1),
        at: now(),
        reason: String(reason || '').slice(0, 160),
      }
      writeObject(failuresFile(), { version: 1, records })
    } catch { /* 记账失败不影响下一批 */ }
  }
  function clearOrganizeFailure(id) {
    try {
      const records = organizeFailures()
      if (!(id in records)) return
      delete records[id]
      writeObject(failuresFile(), { version: 1, records })
    } catch { /* 清理失败只影响重试计数 */ }
  }
  function failureList() {
    const records = organizeFailures()
    return Object.entries(records).map(([id, value]) => ({ id, attempts: Number(value?.attempts) || 0,
      at: value?.at ? new Date(value.at).toISOString() : null, reason: String(value?.reason || '') }))
  }
  function resetFailures(id) {
    const records = organizeFailures()
    if (typeof id === 'string') delete records[id]
    else for (const key of Object.keys(records)) delete records[key]
    writeObject(failuresFile(), { version: 1, records })
    return Object.keys(records).length
  }
  function skippedRecords() {
    const records = organizeFailures()
    return Object.entries(records).filter(([, value]) => (Number(value?.attempts) || 0) >= MAX_ORGANIZE_ATTEMPTS).length
  }

  function status() {
    const journal = scanJournal()
    const ledger = listEpisodes()
    const previousRouteCount = journal.records.filter((record) => record.captureId === identity.captureId &&
      record.organizeEpoch && record.organizeEpoch !== settings.organizeEpoch).length
    return { root: memory, dataDir: data, settings: { ...settings }, capture: capture.status(),
      journalRecords: journal.records.length, episodeCount: ledger.episodes.length, nodeCount: nodes.count(),
      missCount: missCount(),
      corruptJournalRows: journal.issues.length, corruptBatchFiles: ledger.issues.length,
      previousRouteRecords: previousRouteCount, ...state }
  }
  function markOrganizeFailure(message) {
    updateState({ organizeFailures: (state.organizeFailures || 0) + 1,
      lastOrganizeFailureAt: new Date(now()).toISOString(), lastOrganizeFailure: String(message || '整理失败').slice(0, 300) })
  }
  function markOrganizeRun({ slot, processed, episodes, failed = 0 }) {
    const patch = { lastOrganizeAt: new Date(now()).toISOString(), lastOrganizeCount: { processed, episodes, failed },
      organizeFailures: failed, lastOrganizeFailure: failed ? `有 ${failed} 条流水未通过核对，下次重试` : null }
    if (Number.isSafeInteger(slot)) patch.lastScheduledSlot = slot
    updateState(patch)
  }
// 小结统一发布：每日/每周/每月都落在 04-我，不覆盖已有同名文件。
  function publishSummary({ date, title, content, origin = 'memex-auto-daily', kind = 'reflection', tags = '我', importance = '0.65' }) {
    const branch = '04-我'
    const clean = String(title || '记录').replace(/[\\/:*?"<>|]/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, 40) || '记录'
    const name = `${date} ${clean}`
    const file = path.join(memory, branch, `${name}.md`)
    if (existsSync(file)) return 'exists'
    const body = `---\ntitle: ${name}\nkind: ${kind}\ntags: [${tags}]\nimportance: ${importance}\ncreated: ${date}\noccurred_at: ${date}\nupdated_at: ${date}\nconfidence: inferred\norigin: ${origin}\nstatus: active\nlinks: [记忆库]\n---\n\n# ${name}\n\n${String(content).trim()}\n\n## 连到\n\n- [记忆库](../02-事/记忆库.md)\n`
    atomicWrite(checkedPath(file, { missing: true, kind: 'file' }), body)
    // 同一篇小结，在 04-我 目录里是同级链接，在 02-事/记忆库 里要带 ../04-我/ 前缀。
    const rows = [
      [path.join(memory, branch, '_目录.md'), `- [${name}](${name}.md)`],
      [path.join(memory, '02-事', '记忆库.md'), `- [${name}](../04-我/${name}.md)`],
    ]
    for (const [target, line] of rows) {
      const text = readOptional(target)
      if (text === null) continue
      if (text.split(/\r?\n/u).includes(line)) continue
      atomicWrite(target, `${text}${text.endsWith('\n') ? '' : '\n'}${line}\n`)
    }
    return 'published'
  }
  // 每日小结固定文件名；同一天再写就并进同一篇，避免一天三篇把周记输入撑爆。
  function publishDailySummary({ date, title, content }) {
    const name = `${date} 日小结`
    const file = path.join(memory, '04-我', `${name}.md`)
    const body = String(content || '').trim()
    if (!body) return 'exists'
    if (existsSync(file)) {
      const text = readOptional(file) ?? ''
      if (text.includes(body)) return 'exists'
      const next = `${text.replace(/\s+$/u, '')}\n\n${body}\n`
      atomicWrite(file, next.replace(/^updated_at: .*$/mu, `updated_at: ${date}`))
      return 'merged'
    }
    return publishSummary({ date, title: '日小结', content: body })
  }

  // 取某段时间内的小结节点（每日或每周），供周记、月记汇总。
  function recentSummaries(origin, fromDate, toDate) {
    const branch = path.join(memory, '04-我')
    let names = []
    try { names = readdirSync(branch).filter((name) => name.endsWith('.md') && !name.startsWith('_')) } catch { return [] }
    const wanted = `origin: ${origin}`
    const out = []
    for (const name of names.sort()) {
      const date = (/^(\d{4}-\d{2}-\d{2})/u.exec(name) || [])[1]
      if (!date || date < fromDate || date > toDate) continue
      let text
      try { text = readFileSync(path.join(branch, name), 'utf8') } catch { continue }
      if (!text.split(/\r?\n/u).includes(wanted)) continue
      const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/u, '').trim()
      out.push({ date, title: name.replace(/\.md$/, ''), content: body })
    }
    return out
  }
  function applyDecay(planId) {
    const result = nodes.applyDecay(planId)
    if (result.count) { updateState({ lastDecayAt: new Date(now()).toISOString() }); nodes.invalidate?.() }
    return result
  }

  return { root: memory, dataDir: data, journalDir,
    get settings() { return { ...settings } }, get routeRevision() { return routeRevision },
    get lastScheduledSlot() { return state.lastScheduledSlot },
    storeSettings, ...capture, scanJournal, pendingJournal, commitOrganized, markOrganizeRun, markOrganizeFailure,
    status, search, searchDetailed, readNode: nodes.read, readEpisode, indexText: nodes.indexText, syncEpisodeMarkdown,
    decayPlan: nodes.decayPlan, applyDecay, publishDailySummary, publishSummary, recentSummaries,
    accessStats, noteAccess, organizeFailures, noteOrganizeFailure, clearOrganizeFailure, failureList, resetFailures,
    episodeCandidates, skippedRecords,
    corpus: nodes.corpus, nodeCount: nodes.count, nodeInfo: nodes.info, listNodes: nodes.list, listEpisodes,
  }
}
