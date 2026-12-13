import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { atomicWrite, checkedPath } from './paths.js'
import { episodeBranch, publishNewFile } from './episode-markdown.js'

const ID = /^[a-f0-9]{64}$/
const DAY = /^\d{4}-\d{2}-\d{2}$/
const key = (s) => String(s).replace(/[\s，。、；：！？"'（）()\[\]【】\-—_*#`]/gu, '').toLowerCase()
const safe = (s) => typeof s === 'string' && s.length > 0 && s.length <= 120 && s === s.trim() && !s.startsWith('.') && !/[\\/<>:"|?*()[\]\x00-\x1f\x7f]|[. ]$/u.test(s) && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(s)
const quoteLines = (s) => s.replace(/\r\n?/g, '\n').split('\n').map((line) => `> ${line.replace(/[\\\[\]<>`]/gu, '\\$&')}`).join('\n')

// 关键词只拿来帮检索，取标题+正文里出现最多的二字片段和英文词，去重后取前六个。
function keywordsOf(text) {
  const stop = new Set(['的了是在和与也就都还又很太把被跟给让但有我你他她它们吗呢啊吧呀嘛哦什么怎么一个这个那个可以没有不要就是还是只是这样那样时候现在然后如果因为所以但是而且不过'])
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

function localDay() {
  const now = new Date()
  return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10)
}

// 补记时把 updated_at 推到今天；老节点没有这个字段就插在 occurred_at 后面。
function touchUpdated(text, day) {
  const meta = text.split(/\r?\n---(?:\r?\n|$)/u, 1)[0] || ''
  if (/^updated_at:/mu.test(meta)) return text.replace(/^updated_at:.*$/mu, `updated_at: ${day}`)
  return text.replace(/^(occurred_at:.*\r?\n)/mu, `$1updated_at: ${day}\n`)
}

function optional(file) {
  try { return readFileSync(checkedPath(file, { kind: 'file' }), 'utf8') }
  catch (error) { if (error.code === 'ENOENT') return null; throw error }
}
function appendOnce(file, old, marker, text, transform = (value) => value) {
  if (old?.split(/\r?\n/u).includes(marker)) return false
  if (old === null) { publishNewFile(file, text); return true }
  if (optional(file) !== old) throw new Error('记忆库文件已变化，等待下次重试')
  const base = transform(old)
  atomicWrite(file, `${base}${base.endsWith('\n') ? '' : '\n'}${text}`)
  return true
}

export function publishFormalNote(root, note) {
  // Metadata is only present on new batches prepared for formal publication.
  if (!note.formal || !ID.test(note.id) || !ID.test(note.sourceId) || !DAY.test(note.date)) return 'skipped'
  const wanted = episodeBranch(note.branch) || '02-事'
  // 归枝节点名必须是中文可读名；英文标识、临时目录名一律退回 02-事，不给它立对象节点。
  const branch = wanted !== '02-事' && /[\u4e00-\u9fff]/u.test(String(note.formal?.title || '')) ? wanted : '02-事'
  const title = branch === '02-事' ? `${note.date} ${note.title}` : note.formal.title
  if (!safe(title)) return 'skipped'
  const kind = branch === '02-事' ? 'episode' : branch === '07-技能' ? 'skill' : branch === '04-我' ? 'reflection' : 'fact'
  const file = path.join(root, branch, `${title}.md`)
  const anchor = path.join(root, '02-事', '记忆库.md')
  const anchorText = optional(anchor)
  if (anchorText === null) throw new Error('缺少记忆库索引节点')
  const tombText = optional(path.join(root, '_tombstones.json'))
  const tombs = tombText === null ? {} : JSON.parse(tombText)
  if (!tombs || typeof tombs !== 'object' || Array.isArray(tombs)) throw new Error('记忆库墓碑格式异常')
  if (Object.hasOwn(tombs, key(title)) || Object.hasOwn(tombs, key(note.title))) return 'skipped'
  if (file === anchor) return 'skipped'
  const old = optional(file)
  const marker = `<!-- memex-episode:${note.id} -->`
  const fragment = `${marker}\n\n${quoteLines(note.content)}\n\n原话（${note.speaker === 'user' ? '用户' : '助手'}）：\n\n${quoteLines(note.quote)}\n\n流水来源：\`${note.sourceId}\`。\n`
  const metadata = old?.split(/\r?\n---(?:\r?\n|$)/u, 1)[0] || ''
  const isManaged = metadata.split(/\r?\n/u).includes('origin: memex-auto')
  const matchesExisting = branch !== '02-事' && metadata.startsWith('---') &&
    metadata.split(/\r?\n/u).includes(`title: ${title}`) &&
    metadata.split(/\r?\n/u).includes(`kind: ${kind}`) && /^status: active\s*$/m.test(metadata)
  if (old !== null && (/^status:\s*archived\s*$/m.test(metadata) || (!isManaged && !matchesExisting))) return 'skipped'
  if (old?.includes(`流水来源：\`${note.sourceId}\`。`) && !old.split(/\r?\n/u).includes(marker) && branch === '02-事') return 'skipped'
  const index = path.join(root, branch, '_目录.md')
  const indexText = optional(index)
  const indexLine = `- [${title}](${title}.md)`
  const anchorLink = `- [${title}](${branch === '02-事' ? '' : `../${branch}/`}${title}.md)`
  const back = branch === '02-事' ? '记忆库.md' : '../02-事/记忆库.md'
  const summary = note.content.replace(/\s+/gu, ' ').trim().slice(0, 80)
  const summaryLine = /[:#"'\\]/u.test(summary) ? `summary: ${JSON.stringify(summary)}` : `summary: ${summary}`
  const keywords = keywordsOf(`${note.title} ${note.content}`)
  // 修订链：同一枝里标题互相包住的旧节点算被这次改写，记下 supersedes 并链回去。
  let supersedesTitle = note.formal && safe(note.formal.supersedes) ? note.formal.supersedes : ''
  if (!supersedesTitle && (branch === '04-我' || branch === '05-话')) {
    for (const entry of readdirSync(path.join(root, branch))) {
      if (!entry.endsWith('.md') || entry.startsWith('_')) continue
      const oldTitle = entry.slice(0, -3)
      if (oldTitle !== title && oldTitle.length >= 4 && (title.includes(oldTitle) || oldTitle.includes(title))) { supersedesTitle = oldTitle; break }
    }
  }
  const supersedes = supersedesTitle ? `supersedes: ${supersedesTitle}\n` : ''
  const revision = supersedesTitle ? `\n修订了原节点：[${supersedesTitle}](./${supersedesTitle}.md)\n` : ''
  const updated = localDay()
  const head = `---\ntitle: ${title}\nkind: ${kind}\ntags: [${branch.slice(3)}]\nimportance: ${Number(note.importance) > 0 ? Number(note.importance).toFixed(3) : '0.600'}\ncreated: ${note.date}\noccurred_at: ${note.date}\nupdated_at: ${updated}\nconfidence: ${note.confidence || 'unconfirmed'}\n${summaryLine}\nkeywords: [${keywords.join(', ')}]\n${supersedes}last_access: ${note.date}\naccess_count: 0\nstatus: active\nlinks: [记忆库]\norigin: memex-auto\n---\n\n# ${title}\n\n`
  const written = old === null
    ? (publishNewFile(file, `${head}${fragment}${revision}\n## 连到\n\n- [记忆库](${back})\n`), true)
    : appendOnce(file, old, marker, `\n## ${note.date} · 补记\n\n${fragment}`, (value) => touchUpdated(value, updated))
  appendOnce(index, indexText, indexLine, `${indexText === null ? `# ${branch}\n\n` : ''}${indexLine}\n`)
  appendOnce(anchor, anchorText, anchorLink, `${anchorText.includes('## 自动记录索引') ? '' : '\n## 自动记录索引\n\n'}${anchorLink}\n`)
  return written ? 'published' : 'skipped'
}
