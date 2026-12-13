/**
 * 整合候选扫描（v0.7.0 第一期）。
 *
 * 只用文件系统和 frontmatter 做确定性判断，不调模型、不改记忆。
 * 扫出来的每一条都会进队列，等第二期（有了模型和权限）再处理。
 */

const parseList = (value) => {
  if (typeof value !== 'string') return []
  const text = value.trim()
  if (!text) return []
  const inner = text.startsWith('[') && text.endsWith(']') ? text.slice(1, -1) : text
  return inner.split(',').map((item) => item.trim().replace(/^["']|["']$/g, '')).filter(Boolean)
}

const day = (value) => (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : '')

export function scanCandidates(reader) {
  const nodes = reader.list()
  const live = nodes.filter((node) => node.fields && node.fields.status !== 'archived')
  const candidates = []

  // 1) 同枝同名节点：两次整理把同一件事写成了两个文件。
  const byTitle = new Map()
  for (const node of live) {
    const branch = node.path.split('/')[0]
    const title = String(node.fields.title || '').trim()
    if (!title) continue
    const key = `${branch}|${title}`
    if (!byTitle.has(key)) byTitle.set(key, [])
    byTitle.get(key).push(node)
  }
  for (const [key, group] of byTitle) {
    if (group.length < 2) continue
    const [first, ...rest] = group.map((node) => node.path).sort()
    const title = key.split('|').slice(1).join('|')
    candidates.push({
      kind: 'merge_duplicates',
      target: first,
      targets: [first, ...rest],
      reason: `同枝同名「${title}」有 ${group.length} 个节点`,
    })
  }

  // 2) 04-我 / 05-话 里标题互相包住的节点：可能是同一条规则的旧版与新版。
  for (const branch of ['04-我', '05-话']) {
    const group = live.filter((node) => node.path.startsWith(`${branch}/`))
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const a = group[i]
        const b = group[j]
        const ta = String(a.fields.title || '')
        const tb = String(b.fields.title || '')
        if (ta.length < 4 || tb.length < 4) continue
        if (!(ta.includes(tb) || tb.includes(ta))) continue
        const [older, newer] = ta.length <= tb.length ? [a, b] : [b, a]
        candidates.push({
          kind: 'supersede',
          target: newer.path,
          targets: [older.path, newer.path],
          reason: `标题互相包住：「${ta}」/「${tb}」，可能该走修订`,
        })
      }
    }
  }

  // 3) 综合记忆过期：kind=synthesis 且来源节点比它更新。
  const byPath = new Map(live.map((node) => [node.path, node]))
  for (const node of live) {
    if (String(node.fields.kind || '') !== 'synthesis') continue
    const sources = parseList(node.fields.sources)
    const mine = day(node.fields.updated_at || node.fields.created)
    if (!sources.length || !mine) continue
    const stale = sources.filter((source) => {
      const target = byPath.get(source) || byPath.get(`${source}.md`)
      const updated = target ? day(target.fields.updated_at || target.fields.created) : ''
      return updated && updated > mine
    })
    if (!stale.length) continue
    candidates.push({
      kind: 'refresh_synthesis',
      target: node.path,
      targets: [node.path, ...stale],
      reason: `来源 ${stale.join('、')} 比综合记忆新`,
    })
  }

  return candidates
}