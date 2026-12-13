import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

/**
 * 对 memory 目录做字节级树哈希：路径 + 每个文件的 sha256，按路径排序后整体再哈希。
 * 用来证明"跑了一轮整合，正式记忆一个字节都没变"。
 */
export function hashTree(root) {
  const entries = []
  const visit = (dir, prefix) => {
    let list = []
    try { list = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of list.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const absolute = path.join(dir, entry.name)
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name
      let stat
      try { stat = lstatSync(absolute) } catch { continue }
      if (stat.isSymbolicLink()) { entries.push(`link:${relative}`); continue }
      if (stat.isDirectory()) { visit(absolute, relative); continue }
      if (!stat.isFile()) continue
      const content = readFileSync(absolute)
      entries.push(`${relative}\u0000${createHash('sha256').update(content).digest('hex')}`)
    }
  }
  visit(root, '')
  return createHash('sha256').update(entries.join('\n')).digest('hex')
}