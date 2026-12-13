/**
 * 记事层重复诊断（v1，只读，规则见同目录 README 与设计稿）。
 *
 * 只按「引文折叠空白后完全相同」分组；不做同义、不做向量相似度、不调用模型。
 * 分类只用真实字段：sourceId / session / turn / ts / speaker / content / confidence。
 * confidence 缺失记作 unknown，不推测、不补全。
 */
export const RULES_VERSION = 'episodes-v1'
export const CLASSIFICATIONS = Object.freeze([
  'same_source_exact',
  'same_source_supplement',
  'same_session_repetition',
  'cross_source_repeat',
])

const normalize = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()
const SAME_SESSION_TURN_SPAN = 3
const SAME_SESSION_TS_SPAN = 10 * 60 * 1000

function classify(quote, list) {
  const sources = [...new Set(list.map((item) => String(item.sourceId || '')))].filter(Boolean)
  const speakers = [...new Set(list.map((item) => String(item.speaker || '')))].filter(Boolean)
  const sessions = [...new Set(list.map((item) => String(item.session || '')).filter(Boolean))]
  const turns = list.map((item) => Number(item.turn)).filter(Number.isFinite)
  const stamps = list.map((item) => Number(item.ts)).filter(Number.isFinite)
  const turnSpan = turns.length ? Math.max(...turns) - Math.min(...turns) : null
  const tsSpanMs = stamps.length ? Math.max(...stamps) - Math.min(...stamps) : null
  const sameSession = sessions.length === 1 && Boolean(sessions[0])
  const contents = new Set(list.map((item) => normalize(item.content)))
  const contentIdentical = contents.size === 1
  const confidence = { stated: 0, inferred: 0, unconfirmed: 0, unknown: 0 }
  for (const item of list) {
    const value = String(item.confidence || '')
    if (value === 'stated' || value === 'inferred' || value === 'unconfirmed') confidence[value] += 1
    else confidence.unknown += 1
  }

  let classification
  let reason
  if (sources.length === 1) {
    if (contentIdentical) {
      classification = 'same_source_exact'
      reason = `同一 sourceId（${sources[0].slice(0, 8)}）下 ${list.length} 条记事引文与结论都相同，判为真重复。`
    } else {
      classification = 'same_source_supplement'
      reason = `同一 sourceId（${sources[0].slice(0, 8)}）下 ${list.length} 条记事引文相同但结论不同，判为同源补充，不是重复。`
    }
  } else if (sameSession && turnSpan !== null && turnSpan <= SAME_SESSION_TURN_SPAN && tsSpanMs !== null && tsSpanMs <= SAME_SESSION_TS_SPAN) {
    classification = 'same_session_repetition'
    reason = `跨 ${sources.length} 条流水但同一会话，轮次跨度 ${turnSpan}、时间跨度 ${Math.round(tsSpanMs / 1000)} 秒，判为同一会话内的重复出现；仍需人工确认是否合并。`
  } else {
    const minutes = tsSpanMs === null ? '未知' : `${Math.round(tsSpanMs / 60000)} 分钟`
    classification = 'cross_source_repeat'
    reason = `跨 ${sources.length} 条流水${sameSession ? '（同一会话）' : '（不同会话或跨天）'}，轮次跨度 ${turnSpan ?? '未知'}、时间跨度 ${minutes}；仅凭引文相同不足以认定为重复，可能是重申或复述。`
  }

  return {
    quote,
    classification,
    reason,
    signals: { sourceCount: sources.length, sources, speakerCount: speakers.length, speakers, sessionCount: sessions.length, sameSession, turnSpan, tsSpanMs, contentIdentical, confidence },
    episodes: list.map((item) => ({
      id: item.id ?? null,
      sourceId: item.sourceId ?? null,
      session: item.session ?? null,
      turn: item.turn ?? null,
      ts: item.ts ?? null,
      speaker: item.speaker ?? null,
      confidence: item.confidence ?? null,
      title: item.title ?? null,
      content: item.content ?? null,
      quote: item.quote ?? null,
    })),
  }
}

/**
 * 纯函数：给一批记事，返回诊断报告（不含 IO）。
 * @param {Array} episodes
 * @param {{ now?: () => number, minQuoteLength?: number }} [options]
 */
export function diagnoseEpisodes(episodes, { now = Date.now, minQuoteLength = 8 } = {}) {
  if (!Array.isArray(episodes)) throw new TypeError('episodes 必须是数组')
  const groups = new Map()
  for (const item of episodes) {
    if (!item || typeof item.quote !== 'string') continue
    const quote = normalize(item.quote)
    if (quote.length < minQuoteLength) continue
    if (!groups.has(quote)) groups.set(quote, [])
    groups.get(quote).push(item)
  }
  const groupsOut = []
  for (const [quote, list] of groups) {
    if (list.length < 2) continue
    groupsOut.push(classify(quote, list))
  }
  groupsOut.sort((a, b) => b.episodes.length - a.episodes.length || a.quote.localeCompare(b.quote))
  const byClassification = {}
  for (const group of groupsOut) byClassification[group.classification] = (byClassification[group.classification] || 0) + 1
  return {
    version: 1,
    rulesVersion: RULES_VERSION,
    generatedAt: new Date(now()).toISOString(),
    totals: { episodes: episodes.length, groups: groupsOut.length, byClassification },
    groups: groupsOut,
  }
}