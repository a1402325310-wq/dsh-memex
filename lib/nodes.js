import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { atomicWrite, checkedPath, contains, privateDirectory } from './paths.js'
import { redactSecrets } from './capture.js'

export const BRANCHES = ['01-人', '02-事', '03-物', '04-我', '05-话', '06-梗', '07-技能']
const ROOT_NODES = new Set(['纠正.md'])
const EXCLUDED = new Set(['tools', 'journal', '_deleted', '_目录.md', 'README.md'])
const INDEX_HEAD = '【记忆库目录】看内容用 memex_search 搜索，再用 memex_read 读取节点'
const INDEX_MAX = 2000
// 一个枝最多列这么多标题，其余用计数收尾，避免某一枝把别的枝挤掉。
const INDEX_RECENT = 5
const READ_MAX = 12000
const DAY = 86400000
const STOPWORDS = new Set([
  'the', 'a', 'an', 'of', 'to', 'and', 'or', 'in', 'on', 'for', 'with', 'is',
  'are', 'was', 'were', 'be', 'been', 'it', 'this', 'that', 'as', 'by', 'at',
  '的', '了', '和', '与', '是', '在', '有', '对', '把', '被', '为', '从', '就',
  '都', '也', '而', '及', '或', '一个', '我们', '可以', '这个', '那个',
])

function sha256(value) { return createHash('sha256').update(value).digest('hex') }
function clip(text, max) { return text.length > max ? `${text.slice(0, max - 1)}…` : text }
function compare(a, b) { return a < b ? -1 : a > b ? 1 : 0 }
function truth(value) { return value === 'true' }

function safeSegment(name) {
  return name !== '' && !name.startsWith('.') && !EXCLUDED.has(name) &&
    !/[<>:"|?*\x00-\x1f]/.test(name) && !/[. ]$/.test(name) &&
    !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name)
}

const YAML_RESERVED = /^(?:true|false|null|yes|no|on|off|~)$/iu
const YAML_NUMERIC = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/iu
const YAML_DATE = /^\d{4}-\d{2}-\d{2}(?:[tT ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/u

export function yamlScalar(text) {
  const raw = String(text ?? '')
  const clean = raw.replace(/[\x00-\x1f\x7f\r\n\t]+/gu, ' ').trim()
  if (!clean || clean !== raw.trim() || /[:#"'\\[\]{}&*!|>%@`,]/u.test(clean) || /^[-?]/u.test(clean) ||
      YAML_RESERVED.test(clean) || YAML_NUMERIC.test(clean) || YAML_DATE.test(clean)) {
    return JSON.stringify(clean)
  }
  return clean
}

// 关键词只拿来帮检索，取标题+正文里出现最多的二字片段和英文词，去重后取前六个。
export function keywordsOf(text) {
  const stop = new Set([
    '什么', '怎么', '一个', '这个', '那个', '可以', '没有', '不要',
    '就是', '还是', '只是', '这样', '那样', '时候', '现在', '然后',
    '如果', '因为', '所以', '但是', '而且', '不过', '虽然', '已经',
    '一些', '一下', '一起', '一直', '可能', '觉得', '知道', '看到',
  ])
  // 二字滑窗会切出「把青」「了把」这种跨词碎片：含虚词的字直接丢掉，别让它进倒排索引。
  const stopChar = new Set('的了是在和与也就都还又很太把被跟给让但有我你他她它们吗呢啊吧呀嘛哦嗯呃诶哎呀哇')
  const counts = new Map()
  const add = (word) => {
    if (word.length < 2 || stop.has(word)) return
    if ([...word].some((ch) => stopChar.has(ch))) return
    counts.set(word, (counts.get(word) || 0) + 1)
  }
  for (const match of String(text).toLowerCase().matchAll(/[a-z0-9_+#.]{2,}/gu)) add(match[0])
  for (const match of String(text).matchAll(/[\u4e00-\u9fff]{2,}/gu)) {
    const run = match[0]
    for (let i = 0; i < run.length - 1; i++) add(run.slice(i, i + 2))
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 6).map(([word]) => word)
}

function parseMarkdown(raw) {
  const match = /^(\uFEFF?---(\r?\n))([\s\S]*?)(\r?\n---)(?=\r?\n|$)([\s\S]*)$/.exec(raw)
  const fields = Object.create(null)
  if (!match) return { fields, body: raw, match }
  for (const line of match[3].split(/\r?\n/)) {
    const field = /^(\w+):[ \t]*(.*)$/.exec(line)
    if (field) {
      const value = field[2].trim()
      const doubleQuoted = /^"((?:\\.|[^"\\])*)"(?:\s+#.*)?$/.exec(value)
      const singleQuoted = !doubleQuoted && /^'((?:''|[^'])*)'(?:\s+#.*)?$/.exec(value)
      if (doubleQuoted) {
        try { fields[field[1]] = JSON.parse(`"${doubleQuoted[1]}"`) } catch { fields[field[1]] = doubleQuoted[1] }
      } else if (singleQuoted) {
        fields[field[1]] = singleQuoted[1].replace(/''/g, "'")
      } else {
        fields[field[1]] = value.replace(/\s+#.*$/, '')
      }
    }
  }
  return { fields, body: match[5], match }
}

function replaceFields(match, patch) {
  const [, opening, newline, header, closing, suffix] = match
  // Keep original line terminators and every unrelated line verbatim.
  const lines = header.split(/(\r?\n)/)
  const seen = new Set()
  for (let i = 0; i < lines.length; i += 2) {
    const key = /^(\w+):/.exec(lines[i])?.[1]
    if (!key || !Object.hasOwn(patch, key)) continue
    if (seen.has(key)) throw new Error(`节点元数据重复，无法安全更新：${key}`)
    seen.add(key)
    const tail = /[ \t]+#.*$/.exec(lines[i])?.[0] || ''
    lines[i] = `${key}: ${patch[key]}${tail}`
  }
  for (const [key, value] of Object.entries(patch)) {
    if (!seen.has(key)) lines.push(newline, `${key}: ${value}`)
  }
  return opening + lines.join('') + closing + suffix
}

function tokenize(text) {
  const tokens = []
  const add = (term) => { if (!STOPWORDS.has(term)) tokens.push(term) }
  for (const match of text.toLowerCase().matchAll(/[a-z0-9_+#./—-]+/g)) {
    const word = match[0].replace(/^[._\-/]+|[._\-/]+$/g, '')
    if (word.length >= 2) add(word)
  }
  for (const match of text.matchAll(/[\u4e00-\u9fff]+/g)) {
    const run = match[0]
    if (run.length === 1) add(run)
    else for (let i = 0; i < run.length - 1; i++) add(run.slice(i, i + 2))
  }
  return tokens
}

function frequencies(terms) {
  const counts = new Map()
  for (const term of terms) counts.set(term, (counts.get(term) || 0) + 1)
  return counts
}

function importance(value) {
  return typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value) && Number.isFinite(Number(value)) ? Number(value) : 0.5
}

function dayStart(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return NaN
  const time = Date.parse(`${date}T00:00:00.000Z`)
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === date ? time : NaN
}

export function createNodes({ root, dataDir, now = Date.now }) {
  const base = checkedPath(root, { kind: 'dir' })
  const data = checkedPath(dataDir, { missing: true, kind: 'dir' })
  if (contains(base, data) || contains(data, base)) throw new Error('节点与备份目录须分开')

  function nodePath(relative) {
    if (typeof relative !== 'string') throw new Error('缺少记忆库节点路径')
    const parts = relative.replaceAll('\\', '/').split('/')
    const permitted = parts.length === 1 ? ROOT_NODES.has(parts[0]) : BRANCHES.includes(parts[0])
    if (!permitted || !parts.every(safeSegment) || !parts.at(-1).endsWith('.md')) throw new Error('无效的记忆库节点路径')
    const absolute = path.resolve(base, ...parts)
    if (!contains(base, absolute)) throw new Error('记忆库节点路径越界')
    const file = checkedPath(absolute, { kind: 'file' })
    if (lstatSync(file).nlink > 1) throw new Error('不读取带硬链接的记忆库节点')
    return file
  }

  function entries(relative) {
    try {
      return readdirSync(checkedPath(path.join(base, relative), { kind: 'dir' }), { withFileTypes: true })
        .sort((a, b) => compare(a.name, b.name))
    } catch { return [] }
  }

  function nodePaths() {
    const rels = []
    function add(relative) {
      try { nodePath(relative); rels.push(relative) } catch { /* unreadable or not a regular node */ }
    }
    function walk(relative) {
      for (const entry of entries(relative)) {
        if (!safeSegment(entry.name)) continue
        const next = `${relative}/${entry.name}`
        if (entry.isDirectory() && !entry.isSymbolicLink()) walk(next)
        else if (entry.isFile() && entry.name.endsWith('.md')) add(next)
      }
    }
    for (const branch of BRANCHES) walk(branch)
    for (const relative of ROOT_NODES) add(relative)
    return rels.sort(compare)
  }

  function snapshot(relative) {
    const file = nodePath(relative)
    const bytes = readFileSync(file)
    const raw = bytes.toString('utf8')
    if (!Buffer.from(raw, 'utf8').equals(bytes)) throw new Error('记忆库节点不是有效 UTF-8')
    return { file, raw, ...parseMarkdown(raw) }
  }

  function read(relative) {
    const snap = snapshot(relative)
    const clipped = snap.raw.slice(0, READ_MAX)
    return snap.fields.status === 'archived' ? `[已归档节点 status=archived]\n${clipped}` : clipped
  }

  function readMeta(relative, { forForget = false } = {}) {
    const norm = String(relative ?? '').replaceAll('\\', '/').trim()
    const snap = snapshot(norm)
    if (forForget) assertForgettable(norm, snap.fields)
    return {
      path: norm,
      title: snap.fields.title || path.basename(norm, '.md'),
      archived: snap.fields.status === 'archived',
      canForget: !isProtectedNode(norm, snap.fields) && snap.fields.status !== 'archived',
      confidence: snap.fields.confidence || 'stated',
      text: snap.raw.slice(0, READ_MAX),
      ...(forForget ? { episodeIds: episodeIdsIn(snap.body) } : {}),
    }
  }

  /** 向量检索命中后要补标题等信息；已归档节点一律拦截不召回。 */
  function info(relative) {
    try {
      const { fields } = snapshot(relative)
      if (fields.status === 'archived') return null
      return { type: 'node', path: relative, title: fields.title || path.basename(relative, '.md'), created: fields.created || '', occurredAt: fields.occurred_at || '', confidence: fields.confidence || '' }
    } catch { return null }
  }
  function count() { return cachedPaths().length }

  // 单文件增量缓存：同时缓存分词词频、归档标志与脱敏后的向量语料，避免 corpus/indexText/search 重复全量读盘。
  const docEntryCache = new Map()
  let docsCache = null
  let docsCacheStamp = ''
  let docsCacheAt = 0
  // 路径表与索引文本缓存：indexText 每轮都会被系统提示调一次，
  // 3015 个节点时全量 lstat + realpath 要 2.5～3.5 秒，不能每轮都算。
  let pathsCache = null
  let pathsCacheKey = ''
  let pathsCacheAt = 0
  let indexCache = null
  let indexCacheKey = ''
  let indexCacheAt = 0
  const INDEX_TTL = 30000
  // 同一次查询放宽拆词会连调十几次 search()，2 秒短缓存既消除同轮重复 stat，又让外部编辑器改文件秒级可见。
  const DOCS_TTL = 2000

  function branchStamp() {
    const parts = []
    const walkDir = (rel) => {
      const full = path.join(base, ...rel.split('/'))
      try {
        const st = lstatSync(full)
        if (st.isSymbolicLink() || !st.isDirectory()) { parts.push(rel + ':!'); return }
        parts.push(rel + ':' + st.mtimeMs)
        for (const entry of readdirSync(full, { withFileTypes: true })) {
          if (entry.isDirectory() && !entry.isSymbolicLink() && safeSegment(entry.name)) walkDir(`${rel}/${entry.name}`)
        }
      } catch { parts.push(rel + ':-') }
    }
    for (const branch of BRANCHES) walkDir(branch)
    for (const rootNode of ROOT_NODES) {
      try {
        const rs = lstatSync(path.join(base, rootNode))
        parts.push(`${rootNode}:${rs.ino}:${rs.size}:${rs.mtimeMs}`)
      } catch { parts.push(rootNode + ':-') }
    }
    try {
      const ts = lstatSync(path.join(base, '_tombstones.json'))
      parts.push(`tombs:${ts.ino}:${ts.size}:${ts.mtimeMs}`)
    } catch { parts.push('tombs:-') }
    return parts.join('|')
  }

  function cachedPaths() {
    const nowMs = now()
    const key = branchStamp()
    if (pathsCache && key === pathsCacheKey && nowMs - pathsCacheAt < INDEX_TTL) return pathsCache
    pathsCache = nodePaths()
    pathsCacheKey = key
    pathsCacheAt = nowMs
    return pathsCache
  }

  function searchStamp() {
    return branchStamp()
  }
  function parseEntry(relative) {
    const { fields, body } = snapshot(relative)
    const title = fields.title || path.basename(relative, '.md')
    if (fields.status === 'archived') {
      return { archived: true, title, doc: null, corpusText: '' }
    }
    const tags = /^\[.*\]$/.test(fields.tags || '') ? fields.tags.slice(1, -1).split(',').join(' ') : ''
    const tokens = tokenize(`${title} ${title} ${tags} ${tags} ${fields.summary || ''} ${fields.keywords || ''} ${body}`)
    const fullText = [title, fields.summary || '', fields.keywords || '', body].join('\n')
    const corpusText = redactSecrets(fullText).slice(0, 1600)
    const doc = {
      type: 'node', path: relative, title, terms: frequencies(tokens), titleTerms: new Set(tokenize(title)),
      created: fields.created || '', occurredAt: fields.occurred_at || '', titleDate: (/^(\d{4}-\d{2}-\d{2})/u.exec(title) || [])[1] || '',
      length: tokens.length, importance: importance(fields.importance), pinned: truth(fields.pinned), verified: truth(fields.verified),
      confidence: fields.confidence || '',
    }
    return { archived: false, title, doc, corpusText }
  }
  function syncEntryCache() {
    const rels = cachedPaths()
    const live = new Set(rels)
    for (const key of docEntryCache.keys()) if (!live.has(key)) docEntryCache.delete(key)
    const active = []
    for (const relative of rels) {
      let st
      try {
        st = lstatSync(path.join(base, ...relative.split('/')))
        if (st.isSymbolicLink() || !st.isFile() || st.nlink > 1) { docEntryCache.delete(relative); continue }
      } catch { docEntryCache.delete(relative); continue }
      let cached = docEntryCache.get(relative)
      if (!cached || cached.mtimeMs !== st.mtimeMs || cached.size !== st.size || cached.ino !== st.ino) {
        let parsed
        try { parsed = parseEntry(relative) } catch { docEntryCache.delete(relative); continue }
        cached = { ino: st.ino, mtimeMs: st.mtimeMs, size: st.size, ...parsed }
        docEntryCache.set(relative, cached)
      }
      if (!cached.archived) active.push({ relative, ino: cached.ino, mtimeMs: cached.mtimeMs, size: cached.size, doc: cached.doc, corpusText: cached.corpusText })
    }
    return active
  }
  function buildDocs() {
    return syncEntryCache().map((item) => item.doc).filter(Boolean)
  }
  /** 给向量检索用的语料：复用单文件缓存，先全文脱敏再截断至 1600 字，自动排除 archived。 */
  function corpus() {
    return syncEntryCache().map((item) => ({ rel: item.relative, text: item.corpusText }))
  }
  function activePaths() {
    return new Set(syncEntryCache().map((item) => item.relative))
  }
  function corpusStamp() {
    return syncEntryCache().map((item) => `${item.relative}:${item.ino}:${item.mtimeMs}:${item.size}`).join('|')
  }
  function invalidate() {
    docEntryCache.clear()
    docsCache = null; docsCacheStamp = ''; docsCacheAt = 0
    pathsCache = null; pathsCacheKey = ''; pathsCacheAt = 0
    indexCache = null; indexCacheKey = ''; indexCacheAt = 0
  }

  function search(query, limit = 8) {
    const terms = [...new Set(tokenize(String(query ?? '').trim().slice(0, 200)))]
    if (!terms.length) return []
    const stamp = searchStamp()
    const stampNow = now()
    let docs
    if (docsCache && stamp === docsCacheStamp && stampNow - docsCacheAt < DOCS_TTL) docs = docsCache
    else {
      docs = buildDocs()
      docsCache = docs
      docsCacheStamp = stamp
      docsCacheAt = stampNow
    }
    const average = docs.reduce((sum, doc) => sum + doc.length, 0) / docs.length || 1
    const idf = new Map(terms.map((term) => {
      const df = docs.filter((doc) => doc.terms.has(term)).length
      return [term, Math.log(1 + (docs.length - df + 0.5) / (df + 0.5))]
    }))
    const hits = []
    for (const { terms: freqs, titleTerms, length, ...hit } of docs) {
      let score = 0
      let matched = 0
      for (const term of terms) {
        const tf = freqs.get(term) || 0
        if (!tf) continue
        matched++
        score += (idf.get(term) * tf * 2.5) / (tf + 1.5 * (0.25 + 0.75 * length / average))
      }
      if (!score) continue
      // 只沾到一个词命中的弱相关结果降权；全句都沾上的不惩罚。
      const coverage = matched / terms.length
      // 长查询里只对上小半的词、标题也不沾的直接丢掉，别让常用字带出无关节点。
      if (terms.length >= 3 && coverage < 0.6 && !terms.some((term) => titleTerms.has(term))) continue
      score *= 0.5 + 0.5 * coverage
      if (terms.some((term) => titleTerms.has(term))) score *= 1.35
      const weighted = score * (0.5 + hit.importance) * (hit.pinned ? 1.15 : 1)
      hits.push({ ...hit, score, coverage, weighted })
    }
    const size = Number.isFinite(limit) ? Math.max(0, Math.min(8, Math.floor(limit))) : 8
    const best = hits.reduce((top, hit) => Math.max(top, hit.weighted), 0)
    // 低于最高分 40% 的不算命中，免得一个常用词带出一串无关节点。
    return hits.filter((hit) => hit.weighted >= best * 0.4)
      .sort((a, b) => b.weighted - a.weighted || Number(b.pinned) - Number(a.pinned) || compare(a.path, b.path))
      .slice(0, size).map(({ weighted, coverage, ...hit }) => ({ ...hit, score: Number(hit.score.toFixed(3)) }))
  }

  function indexText() {
    const nowMs = now()
    const activeEntries = syncEntryCache()
    const key = activeEntries.map((item) => `${item.relative}:${item.mtimeMs}`).join('|')
    if (indexCache && key === indexCacheKey && nowMs - indexCacheAt < INDEX_TTL) return indexCache
    const counts = []
    const recent = []
    const perBranch = new Map(BRANCHES.map((branch) => [branch, 0]))
    for (const { relative, mtimeMs } of activeEntries) {
      const parts = relative.split('/')
      if (parts.length !== 2 || !perBranch.has(parts[0])) continue
      perBranch.set(parts[0], perBranch.get(parts[0]) + 1)
      const title = parts[0] === '02-事' ? parts[1].slice(0, -3).replace(/^\d{4}-\d{2}-\d{2}[ ·]+/u, '') : parts[1].slice(0, -3)
      recent.push({ title, branch: parts[0].slice(3), mtime: mtimeMs })
    }
    for (const branch of BRANCHES) {
      const total = perBranch.get(branch) || 0
      if (total) counts.push(`${branch.slice(3)}（${total}）`)
    }
    if (!counts.length) return ''
    recent.sort((a, b) => b.mtime - a.mtime)
    const fresh = recent.slice(0, INDEX_RECENT).map((item) => `${item.title}（${item.branch}）`)
    const skeleton = `${INDEX_HEAD}\n${counts.join('、')}` +
      (fresh.length ? `\n最近记的：${fresh.join('、')}` : '')
    const text = clip(skeleton, INDEX_MAX)
    indexCache = text
    indexCacheKey = key
    indexCacheAt = nowMs
    return text
  }

  // 访问热度账：由插件检索时写入 data/access-v1.json，衰减按「最后被用到」重算天数。
  function accessMap() {
    try {
      const raw = JSON.parse(readFileSync(path.join(data, 'access-v1.json'), 'utf8'))
      if (raw && raw.version === 1 && raw.nodes && typeof raw.nodes === 'object') return raw.nodes
    } catch { /* 没有热度账就按节点自身日期算 */ }
    return {}
  }

  function buildPlan(nowDate) {
    // Freeze to a UTC calendar day: no per-second preview drift or repeated
    // same-day decay. Existing date-only metadata keeps its original UTC basis.
    const date = new Date(nowDate).toISOString().slice(0, 10)
    const time = dayStart(date)
    const entries = []
    const access = accessMap()
    for (const relative of nodePaths()) {
      const { file, fields, match, raw } = snapshot(relative)
      if (!match || fields.status === 'archived' || truth(fields.pinned)) continue
      // 索引节点（02-事/记忆库.md、各枝 _目录.md）是目录入口，不是事件：
      // 它们没有 importance 会被当成 0.5 一路衰减，30 天后归档，索引就断了。
      if (fields.kind === 'index' || relative === '02-事/记忆库.md' || /\/_目录\.md$/.test(relative)) continue
      const seen = access[relative] && Number.isFinite(access[relative].at) ? access[relative] : null
      const seenDate = seen ? new Date(seen.at).toISOString().slice(0, 10) : null
      const candidates = [fields.last_decay, fields.last_access, seenDate, fields.created].filter(Boolean)
      const last = candidates.sort().at(-1)
      const days = (time - dayStart(last)) / DAY
      if (!Number.isFinite(days) || days < 1) continue
      const oldImportance = importance(fields.importance)
      const decayed = Math.max(0.01, oldImportance * 0.99 ** days)
      const updateImportance = Math.abs(decayed - oldImportance) > 0.001
      const newImportance = updateImportance ? Number(decayed.toFixed(3)) : oldImportance
      const age = (time - dayStart(fields.created || last)) / DAY
      const archive = newImportance < 0.3 && age > 30
      if (!updateImportance && !archive) continue
      const patch = { last_decay: date }
      if (seen && (!fields.last_access || seenDate > fields.last_access)) {
        patch.last_access = seenDate
        patch.access_count = String(seen.count)
      }
      if (updateImportance || fields.importance === undefined) patch.importance = newImportance.toFixed(3)
      if (archive) { patch.status = 'archived'; patch.archived_at = date }
      entries.push({
        file, raw, updated: replaceFields(match, patch),
        change: { relative, oldImportance, newImportance, days, archive, revision: sha256(raw) },
      })
    }
    const changes = entries.map((entry) => entry.change)
    const planId = sha256(JSON.stringify({ version: 1, root: base, date, changes }))
    return { entries, preview: { planId, date, expiresAt: new Date(time + DAY).toISOString(), count: changes.length, archived: changes.filter((change) => change.archive).length, changes } }
  }

  function decayPlan(nowDate = now()) { return buildPlan(nowDate).preview }

  function requireRevision(entry, revision = entry.change.revision) {
    if (sha256(readFileSync(nodePath(entry.change.relative))) !== revision) {
      throw new Error(`节点已改变，请重新预览：${entry.change.relative}`)
    }
  }

  function applyDecay(planId, nowDate = now()) {
    if (typeof planId !== 'string' || !/^[a-f0-9]{64}$/.test(planId)) throw new Error('缺少有效衰减预览，请重新预览')
    const { entries, preview } = buildPlan(nowDate)
    if (planId !== preview.planId) throw new Error('衰减预览已变化或已过期，请重新预览')
    const { count, archived, date } = preview
    if (!count) return { planId, count, archived, backupDir: null }
    for (const entry of entries) requireRevision(entry)
    const backupDir = path.join(data, 'backups', `${date}-${randomUUID()}`)
    privateDirectory(backupDir)
    const files = entries.map((entry, index) => {
      const backup = `${String(index + 1).padStart(4, '0')}.md`
      atomicWrite(path.join(backupDir, backup), entry.raw, { sync: entries.length <= 16 })
      return { path: entry.change.relative, backup, revision: entry.change.revision }
    })
    atomicWrite(path.join(backupDir, 'manifest.json'), JSON.stringify({ planId, date, files }, null, 2) + '\n', { sync: true })
    for (const entry of entries) requireRevision(entry)
    const written = []
    try {
      for (const [idx, entry] of entries.entries()) {
        requireRevision(entry)
        const shouldSync = entries.length <= 16 || idx === entries.length - 1 || (idx + 1) % 16 === 0
        atomicWrite(entry.file, entry.updated, { sync: shouldSync })
        written.push(entry)
      }
    } catch (error) {
      const notRolledBack = []
      for (const entry of written.reverse()) {
        try {
          requireRevision(entry, sha256(entry.updated))
          atomicWrite(entry.file, entry.raw)
        } catch { notRolledBack.push(entry.change.relative) }
      }
      if (notRolledBack.length) throw new Error(`衰减未全部回滚（未覆盖已变动节点），备份保存在 ${backupDir}；请核对：${notRolledBack.join('、')}`, { cause: error })
      throw error
    }
    return { planId, count, archived, backupDir }
  }

  /** 只读清单：路径 + frontmatter，给整合器做候选扫描用，不碰正文。 */
  function list() {
    const out = []
    for (const relative of nodePaths()) {
      try {
        const { fields } = snapshot(relative)
        out.push({ path: relative, fields })
      } catch { /* 读不了就跳过，不让一个坏节点挡住整轮扫描 */ }
    }
    return out
  }

  const tombKey = (s) => String(s).replace(/[\s，。、；：！？"'（）()\[\]【】\-—_*#`]/gu, '').toLowerCase()
  const shanghaiDate = (ts) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ts))

  function episodeIdsIn(body) {
    return [...new Set([...body.matchAll(/^<!--\s*memex-episode:([a-f0-9]{64})\s*-->[ \t]*\r?$/gmu)].map((match) => match[1]))]
  }

  function isProtectedNode(norm, fields) {
    return ROOT_NODES.has(norm) || fields.kind === 'index' || norm === '02-事/记忆库.md' || /\/_目录\.md$/.test(norm)
  }

  function assertForgettable(norm, fields) {
    if (isProtectedNode(norm, fields)) throw new Error('索引或纠错节点不支持直接遗忘')
  }

  function readTombstones() {
    const tombFile = path.join(base, '_tombstones.json')
    let existing
    try { existing = readFileSync(checkedPath(tombFile, { kind: 'file' }), 'utf8') }
    catch (error) { if (error.code === 'ENOENT') return {}; throw error }
    let parsed
    try { parsed = JSON.parse(existing) } catch { throw new Error('记忆库墓碑文件损坏，拒绝修改以免覆盖历史记录') }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('记忆库墓碑格式异常')
    return parsed
  }

  function writeTombstones(tombs) {
    atomicWrite(path.join(base, '_tombstones.json'), JSON.stringify(tombs, null, 2) + '\n')
  }

  function tombstoneEpisode(episodeId, meta = {}, nowDate = now()) {
    if (typeof episodeId !== 'string' || !/^[a-f0-9]{64}$/.test(episodeId)) throw new Error('记事 ID 格式无效')
    const tombs = readTombstones()
    tombs[`episode:${episodeId}`] = {
      episodeId,
      title: String(meta.title || '').slice(0, 120),
      at: new Date(nowDate).toISOString(),
    }
    writeTombstones(tombs)
  }

  function removeIndexLinks(norm) {
    const parts = norm.split('/')
    if (parts.length !== 2 || !BRANCHES.includes(parts[0])) return
    const branch = parts[0]
    const fileTitle = path.basename(norm, '.md')
    const cleanLinks = [
      [path.join(base, branch, '_目录.md'), `- [${fileTitle}](${fileTitle}.md)`],
      [path.join(base, '02-事', '记忆库.md'), `- [${fileTitle}](${branch === '02-事' ? '' : `../${branch}/`}${fileTitle}.md)`],
    ]
    for (const [indexFile, linkLine] of cleanLinks) {
      try {
        const indexRaw = readFileSync(checkedPath(indexFile, { kind: 'file' }), 'utf8')
        const lines = indexRaw.split(/\r?\n/u)
        if (!lines.includes(linkLine)) continue
        const filtered = lines.filter((line) => line !== linkLine).join('\n')
        atomicWrite(indexFile, filtered.endsWith('\n') ? filtered : `${filtered}\n`)
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
    }
  }

  /** 遗忘指定节点：先校验墓碑完整性（fail-closed）并备份原文，再归档节点、写入带枝作用域的精确墓碑并清理索引。 */
  function forget(relative, nowDate = now()) {
    const norm = String(relative ?? '').replaceAll('\\', '/').trim()
    const { file, raw, body, fields, match } = snapshot(norm)
    assertForgettable(norm, fields)
    // 先校验墓碑可读，避免节点已改写却因墓碑损坏而留下半完成状态。
    const tombs = readTombstones()
    const date = shanghaiDate(nowDate)
    const title = fields.title || path.basename(norm, '.md')
    const backupDir = path.join(data, 'backups', `forget-${date}-${randomUUID()}`)
    privateDirectory(backupDir)
    atomicWrite(path.join(backupDir, '0001.md'), raw)
    atomicWrite(path.join(backupDir, 'manifest.json'), JSON.stringify({ action: 'forget-node', date, path: norm, title, revision: sha256(raw) }, null, 2) + '\n')

    if (fields.status !== 'archived') {
      const updated = match
        ? replaceFields(match, { status: 'archived', archived_at: date })
        : `---\ntitle: ${yamlScalar(title)}\nstatus: archived\narchived_at: ${date}\n---\n\n${raw}`
      atomicWrite(file, updated)
    }

    const branch = norm.split('/')[0]
    const fileTitle = path.basename(norm, '.md')
    const record = { title, path: norm, at: new Date(nowDate).toISOString() }
    const bk1 = tombKey(fileTitle)
    const bk2 = tombKey(title)
    if (bk1) tombs[`branch:${branch}:${bk1}`] = record
    if (bk2) tombs[`branch:${branch}:${bk2}`] = record
    const episodeIds = episodeIdsIn(body)
    for (const id of episodeIds) tombs[`episode:${id}`] = { episodeId: id, path: norm, title, at: record.at }
    writeTombstones(tombs)
    removeIndexLinks(norm)
    invalidate()
    return { path: norm, title, backupDir, episodeIds }
  }

  /**
   * 从所有节点中摘除单条已遗忘记事片段（支持枝节点与多记事共用节点）：
   * - 若摘除后节点仍剩其他记事片段或用户手写正文，只做片段级删除并保留节点；
   * - 若摘除后已无任何有效正文，则自动整节点归档并立精确墓碑。
   */
  function purgeEpisode(episodeId, nowDate = now()) {
    if (typeof episodeId !== 'string' || !/^[a-f0-9]{64}$/.test(episodeId)) throw new Error('记事 ID 格式无效')
    // Fail-closed 预检墓碑
    readTombstones()
    const markerProbe = `memex-episode:${episodeId}`
    const fragmentPattern = new RegExp(
      `(?:\\r?\\n## \\d{4}-\\d{2}-\\d{2} · 补记\\r?\\n\\r?\\n)?<!--\\s*memex-episode:${episodeId}\\s*-->[\\s\\S]*?流水来源：\`[a-f0-9]{64}\`。\\r?\\n?`,
      'gu',
    )
    const date = shanghaiDate(nowDate)
    const cleanedNodes = []
    const archivedNodes = []
    for (const relative of nodePaths()) {
      let snap
      try { snap = snapshot(relative) } catch { continue }
      if (snap.fields.status === 'archived' || !snap.raw.includes(markerProbe)) continue
      if (isProtectedNode(relative, snap.fields)) continue
      const nextBody = snap.body.replace(fragmentPattern, '\n').replace(/\n{3,}/gu, '\n\n')
      if (nextBody === snap.body) continue
      const remainingMarkers = episodeIdsIn(nextBody)
      // 只移除自动生成的索引链接；正式节点的后续补记可以位于链接之后。
      const residual = nextBody
        .replace(/^\s*#\s+[^\r\n]+\r?\n?/u, '')
        .replace(/\r?\n修订了原节点：\[[^\]]*\]\([^)]*\)\r?\n?/gu, '')
        .replace(/^##[ \t]+连到[ \t]*\r?\n(?:[ \t]*\r?\n)*- \[记忆库\]\((?:\.\.\/02-事\/)?记忆库\.md\)[ \t]*(?:\r?\n|$)/gmu, '')
        .trim()
      if (remainingMarkers.length === 0 && !residual) {
        forget(relative, nowDate)
        archivedNodes.push(relative)
      } else {
        const backupDir = path.join(data, 'backups', `forget-fragment-${date}-${randomUUID()}`)
        privateDirectory(backupDir)
        atomicWrite(path.join(backupDir, '0001.md'), snap.raw)
        atomicWrite(path.join(backupDir, 'manifest.json'), JSON.stringify({ action: 'forget-fragment', date, path: relative, episodeId, revision: sha256(snap.raw) }, null, 2) + '\n')
        const patch = { updated_at: date }
        if (snap.fields.origin === 'memex-auto' || Object.hasOwn(snap.fields, 'summary') || Object.hasOwn(snap.fields, 'keywords')) {
          const cleanProse = residual
            .replace(/<!--[\s\S]*?-->/gu, ' ')
            .replace(/^##\s+\d{4}-\d{2}-\d{2}\s*·\s*补记\s*$/gmu, ' ')
            .replace(/原话（(?:用户|助手)）：[\s\S]*?流水来源：`[a-f0-9]{64}`。/gu, ' ')
            .replace(/^流水来源：`[a-f0-9]{64}`。\s*$/gmu, ' ')
            .split(/\r?\n/u)
            .map((line) => line.replace(/^\s*>\s?/u, '').trim())
            .filter(Boolean)
            .join(' ')
            .replace(/\s+/gu, ' ')
            .trim()
          const nodeTitle = snap.fields.title || path.basename(relative, '.md')
          if (snap.fields.origin === 'memex-auto' || Object.hasOwn(snap.fields, 'summary')) {
            patch.summary = yamlScalar(cleanProse.slice(0, 80))
          }
          if (snap.fields.origin === 'memex-auto' || Object.hasOwn(snap.fields, 'keywords')) {
            patch.keywords = `[${keywordsOf(`${nodeTitle} ${cleanProse}`).map(yamlScalar).join(', ')}]`
          }
        }
        const updatedRaw = snap.match
          ? (() => {
            const withMeta = replaceFields(snap.match, patch)
            const parsedMeta = parseMarkdown(withMeta)
            const headerEnd = withMeta.length - parsedMeta.body.length
            return `${withMeta.slice(0, headerEnd)}${nextBody.startsWith('\n') ? '' : '\n'}${nextBody}`
          })()
          : nextBody
        atomicWrite(snap.file, updatedRaw)
        cleanedNodes.push(relative)
      }
    }
    if (cleanedNodes.length || archivedNodes.length) invalidate()
    return { cleanedNodes, archivedNodes }
  }

  return {
    search, read, readMeta, indexText, count, decayPlan, applyDecay, corpus, activePaths, corpusStamp,
    info, list, invalidate, forget, purgeEpisode, checkTombstones: readTombstones, tombstoneEpisode,
  }
}
