import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'

const CHANGES = 'changes-v1.jsonl'
const digest = (text) => createHash('sha256').update(text).digest('hex')
const safeName = (relative) => String(relative).replaceAll('\\', '/').replaceAll('/', '__')

/**
 * 整合操作账本：追加快照 + 哈希链变更日志。
 * 第一期只记"提案"和"被提案节点的快照"，不写任何一个正式记忆文件。
 *
 * 哈希链：每条记上一条整行的 sha256，日志被截断或改动就能验出来。
 */
export function createLedger({ dataDir, now = Date.now } = {}) {
  if (typeof dataDir !== 'string' || !dataDir) throw new Error('账本缺少 dataDir')
  const dir = path.join(dataDir, 'consolidation')
  const changesFile = path.join(dir, CHANGES)
  const headFile = path.join(dir, 'changes-v1.head')
  const snapshotsDir = path.join(dir, 'snapshots')
  const reportsDir = path.join(dir, 'reports')

  function lines() {
    if (!existsSync(changesFile)) return []
    return readFileSync(changesFile, 'utf8').split('\n').filter((line) => line.trim())
  }

  function lastHash() {
    const all = lines()
    return all.length ? digest(all.at(-1)) : ''
  }

  function plans() {
    return lines().map((line) => { try { return JSON.parse(line) } catch { return null } }).filter(Boolean)
  }

  function hasPlan(planId) {
    return plans().some((record) => record && record.planId === planId)
  }

  function append(record) {
    if (!record || typeof record !== 'object') throw new Error('账本条目必须是对象')
    if (!record.planId) throw new Error('账本条目缺少 planId')
    if (hasPlan(record.planId)) return { ok: true, added: false, planId: record.planId }
    mkdirSync(dir, { recursive: true })
    const all = lines()
    const entry = { seq: all.length + 1, at: now(), ...record, prev: lastHash() }
    const line = JSON.stringify(entry)
    appendFileSync(changesFile, `${line}\n`)
    // 尾哈希：只有一条日志时，单靠链是验不出被改的，另存一份末行摘要兜底。
    writeFileSync(headFile, digest(line), 'utf8')
    return { ok: true, added: true, planId: record.planId }
  }

  function verify() {
    const all = lines()
    const issues = []
    let prev = ''
    all.forEach((line, index) => {
      let entry = null
      try { entry = JSON.parse(line) } catch { issues.push(`第 ${index + 1} 行不是合法 JSON`); return }
      if (entry.seq !== index + 1) issues.push(`第 ${index + 1} 行序号是 ${entry.seq}，应为 ${index + 1}`)
      if ((entry.prev || '') !== prev) issues.push(`第 ${index + 1} 行哈希链断开`)
      prev = digest(line)
    })
    if (all.length) {
      let head = ''
      try { head = readFileSync(headFile, 'utf8').trim() } catch { head = '' }
      if (!head) issues.push('缺少末行摘要 changes-v1.head')
      else if (head !== digest(all.at(-1))) issues.push('末行摘要对不上，日志尾部被改过')
    }
    return { ok: issues.length === 0, count: all.length, issues }
  }

  /** 把提案目标的原文快照存到 dataDir 下（不是记忆目录），并记录校验和。 */
  function snapshot(planId, relative, raw) {
    if (!planId) throw new Error('快照缺少 planId')
    if (typeof raw !== 'string') throw new Error('快照缺少原文')
    const target = path.join(snapshotsDir, planId)
    mkdirSync(target, { recursive: true })
    const base = safeName(relative).replace(/\.md$/i, '')
    const file = path.join(target, `${base}.md`)
    writeFileSync(file, raw, 'utf8')
    return { file, sha256: digest(raw) }
  }

  function listSnapshots(planId) {
    const target = path.join(snapshotsDir, planId)
    if (!existsSync(target)) return []
    return readdirSync(target).filter((name) => name.endsWith('.md')).map((name) => path.join(target, name))
  }

  /** 诊断报告：只写 dataDir/consolidation/reports，不碰队列与账本。 */
  function saveReport(name, data) {
    mkdirSync(reportsDir, { recursive: true })
    const file = path.join(reportsDir, name.endsWith('.json') ? name : `${name}.json`)
    const text = `${JSON.stringify(data, null, 2)}\n`
    writeFileSync(file, text, 'utf8')
    const latest = path.join(reportsDir, 'latest.json')
    writeFileSync(latest, text, 'utf8')
    return { file, latest }
  }

  return { dir, changesFile, snapshotsDir, reportsDir, append, plans, hasPlan, verify, snapshot, listSnapshots, saveReport }
}