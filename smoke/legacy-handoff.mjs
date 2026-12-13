import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { checkedPath } from '../lib/paths.js'

const DAY_FILE = /^\d{4}-\d{2}-\d{2}\.jsonl$/
const hash = (content) => createHash('sha256').update(content).digest('hex')
const validTimestamp = (ts) => Number.isSafeInteger(ts) && ts >= 0 && ts <= 8640000000000000
const date = (ts) => ts === null ? null : new Date(ts).toISOString()
const utf8 = new TextDecoder('utf-8', { fatal: true })

export function summarizeLegacyJournal(lastTs, files) {
  if (!validTimestamp(lastTs)) throw new Error('旧整理水位 lastTs 缺失或无效')
  const legacy = { total: 0, atWatermark: 0, pending: 0, earliestPendingAt: null, latestPendingAt: null }
  const unified = { total: 0, afterLegacyWatermark: 0 }
  const seen = new Map()
  const issues = []
  let identicalDuplicates = 0
  let earliest = null
  let latest = null
  for (const { name, text } of files) {
    for (const [index, line] of text.split(/\r?\n/).entries()) {
      if (!line.trim()) continue
      let row
      try { row = JSON.parse(line) } catch { /* accounted for below */ }
      if (!row || (row.v !== 1 && row.v !== 2) || typeof row.id !== 'string' || !row.id ||
          !validTimestamp(row.ts) || typeof row.session !== 'string' ||
          typeof row.user !== 'string' || typeof row.assistant !== 'string') {
        issues.push({ file: name, line: index + 1, issue: 'invalid-journal-row' })
        continue
      }
      const revision = hash(line.trim())
      if (seen.has(row.id)) {
        if (seen.get(row.id) === revision) identicalDuplicates++
        else issues.push({ file: name, line: index + 1, issue: 'conflicting-id' })
        continue
      }
      seen.set(row.id, revision)
      if (row.v === 2) {
        unified.total++
        if (row.ts > lastTs) unified.afterLegacyWatermark++
        continue
      }
      legacy.total++
      if (row.ts === lastTs) legacy.atWatermark++
      if (row.ts > lastTs) {
        legacy.pending++
        earliest = earliest === null ? row.ts : Math.min(earliest, row.ts)
        latest = latest === null ? row.ts : Math.max(latest, row.ts)
      }
    }
  }
  legacy.earliestPendingAt = date(earliest)
  legacy.latestPendingAt = date(latest)
  return { watermark: { ts: lastTs, at: date(lastTs) }, legacy, unified, identicalDuplicates,
    issueCount: issues.length, firstIssues: issues.slice(0, 8) }
}

const dayNames = (directory) => readdirSync(directory).filter((name) => DAY_FILE.test(name)).sort()
const stamp = (stat) => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
const readStable = (file) => {
  checkedPath(file, { kind: 'file' })
  const metadata = stamp(statSync(file, { bigint: true }))
  const bytes = readFileSync(file)
  if (stamp(statSync(file, { bigint: true })) !== metadata) throw new Error('读取时文件发生变化，请在写入空闲时重新取样')
  let text
  try { text = utf8.decode(bytes) }
  catch { throw new Error(`文件不是有效的 UTF-8：${path.basename(file)}`) }
  return { file, metadata, text, digest: hash(bytes) }
}

export function inspectLegacyHandoff(root) {
  const memory = checkedPath(root, { kind: 'dir' })
  const directory = checkedPath(path.join(memory, 'journal'), { kind: 'dir' })
  const checkpoint = readStable(path.join(directory, '.pick_state.json'))
  let lastTs
  try { lastTs = JSON.parse(checkpoint.text)?.lastTs } catch { throw new Error('旧整理水位文件不是有效 JSON') }
  const names = dayNames(directory)
  const files = names.map((name) => ({ name, ...readStable(path.join(directory, name)) }))
  const summary = summarizeLegacyJournal(lastTs, files)
  if (JSON.stringify(names) !== JSON.stringify(dayNames(directory)) ||
      [checkpoint, ...files].some(({ file, metadata }) => stamp(statSync(file, { bigint: true })) !== metadata)) {
    throw new Error('取样期间流水或水位发生变化，请在写入空闲时重新取样')
  }
  const snapshotSha256 = hash(JSON.stringify([checkpoint.digest, files.map(({ name, digest }) => [name, digest])]))
  const watermarkNeedsReview = summary.legacy.atWatermark > 1 ||
    (lastTs !== 0 && summary.legacy.atWatermark === 0)
  return { sampledAt: new Date().toISOString(), files: files.length, snapshotSha256, ...summary, watermarkNeedsReview,
    legacyQueueDrained: summary.legacy.pending === 0 && summary.issueCount === 0 && !watermarkNeedsReview }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [root, option, ...rest] = process.argv.slice(2)
  try {
    if (!root || rest.length || option && option !== '--require-drained') {
      throw new Error('用法：node smoke/legacy-handoff.mjs <记忆库绝对路径> [--require-drained]')
    }
    const result = inspectLegacyHandoff(root)
    console.log(JSON.stringify(result, null, 2))
    if (option === '--require-drained' && !result.legacyQueueDrained) process.exitCode = 2
  } catch (error) {
    console.error(error instanceof SyntaxError ? '旧流水交接检查失败：格式错误' : error.message)
    process.exitCode = 1
  }
}
