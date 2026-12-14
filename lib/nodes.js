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

function parseMarkdown(raw) {
  const match = /^(\uFEFF?---(\r?\n))([\s\S]*?)(\r?\n---)(?=\r?\n|$)([\s\S]*)$/.exec(raw)
  const fields = Object.create(null)
  if (!match) return { fields, body: raw, match }
  for (const line of match[3].split(/\r?\n/)) {
    const field = /^(\w+):[ \t]*(.*)$/.exec(line)
    if (field) {
      const value = field[2].trim()
      const quoted = /^(['"])(.*)\1(?:\s+#.*)?$/.exec(value)
      fields[field[1]] = quoted ? quoted[2] : value.replace(/\s+#.*$/, '')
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

  function read(relative) { return snapshot(relative).raw.slice(0, READ_MAX) }

  /** 给向量检索用的语料：标题 + 摘要 + 关键词 + 正文前 1600 字。 */
  function corpus() {
    const out = []
    for (const relative of nodePaths()) {
      let node
      try { node = snapshot(relative) } catch { continue }
      const { fields, body } = node
      if (fields.status === 'archived') continue
      const title = fields.title || path.basename(relative, '.md')
      const text = [title, fields.summary || '', fields.keywords || '', body].join(String.fromCharCode(10)).slice(0, 1600)
      // 远程嵌入会把这段文字发到第三方接口，所以先按和流水同一套规则脱敏。
      // 本地嵌入时多这一步只是浪费几次正则，不影响结果。
      out.push({ rel: relative, text: redactSecrets(text) })
    }
    return out
  }

  /** 向量检索命中后要补标题等信息。 */
  function info(relative) {
    try {
      const { fields } = snapshot(relative)
      return { type: 'node', path: relative, title: fields.title || path.basename(relative, '.md'), created: fields.created || '', occurredAt: fields.occurred_at || '', confidence: fields.confidence || '' }
    } catch { return null }
  }
  function count() { return cachedPaths().length }

  // 节点表缓存：检索一次只读一遍盘；目录 mtime 变了（新增/删除节点）就重建。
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

  function branchStamp() {
    const parts = []
    for (const branch of BRANCHES) {
      try {
        const st = statSync(path.join(base, branch))
        parts.push(branch + ':' + st.mtimeMs)
      } catch { parts.push(branch + ':-') }
    }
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
  function buildDocs() {
    const docs = []
    for (const relative of nodePaths()) {
      let node
      try { node = snapshot(relative) } catch { continue }
      const { fields, body } = node
      if (fields.status === 'archived') continue
      const title = fields.title || path.basename(relative, '.md')
      const tags = /^\[.*\]$/.test(fields.tags || '') ? fields.tags.slice(1, -1).split(',').join(' ') : ''
      const tokens = tokenize(`${title} ${title} ${tags} ${tags} ${fields.summary || ''} ${fields.keywords || ''} ${body}`)
      docs.push({
        type: 'node', path: relative, title, terms: frequencies(tokens), titleTerms: new Set(tokenize(title)),
        created: fields.created || '', occurredAt: fields.occurred_at || '', titleDate: (/^(\d{4}-\d{2}-\d{2})/u.exec(title) || [])[1] || '',
        length: tokens.length, importance: importance(fields.importance), pinned: truth(fields.pinned), verified: truth(fields.verified),
        confidence: fields.confidence || '',
      })
    }
    return docs
  }
  function invalidate() {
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
    if (docsCache && stamp === docsCacheStamp && stampNow - docsCacheAt < 30000) docs = docsCache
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
    const key = branchStamp()
    if (indexCache && key === indexCacheKey && nowMs - indexCacheAt < INDEX_TTL) return indexCache
    const counts = []
    const recent = []
    const perBranch = new Map(BRANCHES.map((branch) => [branch, 0]))
    for (const relative of cachedPaths()) {
      const parts = relative.split('/')
      if (parts.length !== 2 || !perBranch.has(parts[0])) continue
      perBranch.set(parts[0], perBranch.get(parts[0]) + 1)
      const title = parts[0] === '02-事' ? parts[1].slice(0, -3).replace(/^\d{4}-\d{2}-\d{2}[ ·]+/u, '') : parts[1].slice(0, -3)
      let mtime = 0
      try { mtime = statSync(path.join(base, relative)).mtimeMs } catch { /* keep 0 */ }
      recent.push({ title, branch: parts[0].slice(3), mtime })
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
      atomicWrite(path.join(backupDir, backup), entry.raw)
      return { path: entry.change.relative, backup, revision: entry.change.revision }
    })
    atomicWrite(path.join(backupDir, 'manifest.json'), JSON.stringify({ planId, date, files }, null, 2) + '\n')
    for (const entry of entries) requireRevision(entry)
    const written = []
    try {
      for (const entry of entries) {
        requireRevision(entry)
        atomicWrite(entry.file, entry.updated)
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

  return { search, read, indexText, count, decayPlan, applyDecay, corpus, info, list, invalidate }
}
