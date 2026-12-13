import { createHash } from 'node:crypto'
import { createReader } from './readonly.js'
import { createQueue } from './queue.js'
import { createLedger } from './ledger.js'
import { createRelations } from './relations.js'
import { scanCandidates } from './signals.js'
import { diagnoseEpisodes, RULES_VERSION } from './episode-scan.js'
import { hashTree } from '../tree-hash.js'

const digest = (text) => createHash('sha256').update(text).digest('hex')

/**
 * 记忆整合系统（v0.7.0 第一期：只读 + 队列 + 账本 + 快照）。
 *
 * 硬边界：
 *   - 只通过 createReader 读记忆，接口上没有写方法
 *   - 自己只写 dataDir/consolidation 下的队列、日志、快照
 *   - 不调用模型，不删除任何内容
 *   - run() 只记录"提案"，正式记忆一个字节都不动
 */
export function createConsolidation({ core, now = Date.now, limit = 20 } = {}) {
  if (!core || typeof core !== 'object') throw new Error('缺少 core')
  const reader = createReader(core)
  const queue = createQueue({ dataDir: core.dataDir, now })
  const ledger = createLedger({ dataDir: core.dataDir, now })
  const relations = createRelations()

  /** 扫一遍记忆，把确定的候选写进队列（幂等，重复扫不会重复入队）。 */
  function scan() {
    const candidates = scanCandidates(reader)
    let added = 0
    for (const candidate of candidates.slice(0, limit)) {
      const result = queue.enqueue({ ...candidate, source: 'scan' })
      if (result.added) added++
    }
    return { found: candidates.length, added }
  }

  /**
   * 跑一轮：先扫描入队，再把队列里的任务变成"提案"写进账本。
   * 全程只读记忆；快照和日志落在 dataDir，不碰 memory 目录。
   */
  function run({ max = limit } = {}) {
    const scanned = scan()
    const items = queue.list().slice(0, Math.max(1, Math.min(200, Number(max) || limit)))
    const before = hashTree(reader.root)
    const plans = []
    for (const item of items) {
      const planId = digest(`${item.key}|${item.at}`)
      if (ledger.hasPlan(planId)) continue
      const targets = Array.isArray(item.targets) && item.targets.length ? item.targets : [item.target]
      const snapshots = []
      for (const relative of targets) {
        try {
          const raw = reader.read(relative)
          if (typeof raw === 'string' && raw) snapshots.push({ path: relative, ...ledger.snapshot(planId, relative, raw) })
        } catch { /* 目标读不到就不快照，提案照记 */ }
      }
      ledger.append({
        planId,
        kind: item.kind,
        targets,
        reason: item.reason,
        action: 'proposed',
        snapshots: snapshots.map((item) => ({ path: item.path, sha256: item.sha256 })),
        note: '第一期只记录提案与快照，不修改正式记忆',
      })
      plans.push({ planId, kind: item.kind, targets, action: 'proposed' })
    }
    const after = hashTree(reader.root)
    return {
      ok: true,
      dryRun: true,
      scanned,
      queued: queue.size(),
      planned: plans.length,
      plans,
      memoryUnchanged: before === after,
      memoryHash: before,
      ledger: ledger.verify(),
    }
  }

  /**
   * 记事层重复诊断（只读）：读全部记事，分组分类，报告写到 dataDir/consolidation/reports。
   * 不写队列、不进提案、不合并、不改任何记忆；也可以传 episodes 做纯函数测试。
   */
  function diagnose({ episodes = null, write = true } = {}) {
    const source = Array.isArray(episodes) ? { episodes, issues: [] } : reader.listEpisodes()
    const at = now()
    const report = diagnoseEpisodes(source.episodes, { now: () => at })
    let saved = null
    if (write) {
      const stamp = new Date(at).toISOString().replace(/[:.]/g, '-')
      saved = ledger.saveReport(`episodes-v1-${stamp}.json`, report)
    }
    return { ok: true, rulesVersion: RULES_VERSION, report, file: saved?.file || null, latest: saved?.latest || null, issues: source.issues || [] }
  }

  function status() {
    return {
      phase: 1,
      mode: 'read-only',
      queue: queue.size(),
      ledger: ledger.verify(),
      relations: { enabled: relations.enabled, types: relations.types },
      episodesRules: RULES_VERSION,
    }
  }

  return { reader, queue, ledger, relations, scan, run, diagnose, status }
}