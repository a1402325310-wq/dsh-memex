import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { safeAppend } from '../paths.js'

const FILE = 'queue-v1.jsonl'
const KINDS = new Set(['merge_duplicates', 'supersede', 'refresh_synthesis'])

const digest = (text) => createHash('sha256').update(text).digest('hex')
const keyOf = (entry) => digest(`${entry.kind}\n${entry.target}\n${entry.reason}`)

/**
 * 整合任务队列：只追加、按 (kind,target,reason) 去重。
 * 第一期它只负责"记下有哪些事值得处理"，不执行、不改任何记忆。
 */
export function createQueue({ dataDir, now = Date.now } = {}) {
  if (typeof dataDir !== 'string' || !dataDir) throw new Error('队列缺少 dataDir')
  const dir = path.join(dataDir, 'consolidation')
  const file = path.join(dir, FILE)
  const seen = new Set()

  function load() {
    seen.clear()
    if (!existsSync(file)) return
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        const entry = JSON.parse(line)
        if (entry && typeof entry.key === 'string') seen.add(entry.key)
      } catch { /* 坏行跳过，不让它挡住后续入队 */ }
    }
  }
  load()

  function enqueue(entry) {
    if (!entry || typeof entry !== 'object') throw new Error('队列条目必须是对象')
    const kind = String(entry.kind || '')
    const target = String(entry.target || '')
    const reason = String(entry.reason || '')
    if (!KINDS.has(kind)) throw new Error(`未知的整合任务类型：${kind || '空'}`)
    if (!target) throw new Error('整合任务缺少 target')
    if (!reason) throw new Error('整合任务缺少 reason')
    const key = keyOf({ kind, target, reason })
    if (seen.has(key)) return { ok: true, added: false, key }
    mkdirSync(dir, { recursive: true })
    const record = { key, at: now(), kind, target, targets: Array.isArray(entry.targets) ? entry.targets : [target], reason, source: entry.source || 'scan' }
    safeAppend(file, `${JSON.stringify(record)}\n`)
    seen.add(key)
    return { ok: true, added: true, key, record }
  }

  function list() {
    if (!existsSync(file)) return []
    const out = []
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue
      try { out.push(JSON.parse(line)) } catch { /* 跳过坏行 */ }
    }
    return out
  }

  return { file, enqueue, list, size: () => list().length, reload: load }
}