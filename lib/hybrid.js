/**
 * 关键词命中与向量命中合成一张榜。
 * 关键词负责准（字面、专名、短词），向量负责「换个说法」。
 * 返回 [{ key, hit, rel, score }]，hit 可能为空（向量独有，由调用方补信息）。
 */
export function mergeHybrid(kwHits, vecHits, { limit = 8, kwWeight = 0.55 } = {}) {
  const MIN_SIM = 0.35
  const keyOf = (hit) => (hit.type === 'episode' ? `episode:${hit.id}` : `node:${hit.path}`)
  const seats = new Map()
  kwHits.forEach((hit, index) => {
    const base = kwHits.length > 1 ? 1 - index / (kwHits.length - 1) : 1
    seats.set(keyOf(hit), { key: keyOf(hit), hit, rel: hit.type === 'episode' ? null : hit.path, kw: base, vec: Math.max(0, 0), kwHit: true })
  })
  for (const [rel, sim] of vecHits) {
    const key = `node:${rel}`
    const seat = seats.get(key)
    if (seat) seat.vec = Math.max(seat.vec, Number(sim) || 0)
    else seats.set(key, { key, hit: null, rel, kw: 0, vec: Number(sim) || 0 })
  }
  const scored = [...seats.values()].map((seat) => ({
    ...seat,
    score: seat.kw * kwWeight + Math.max(seat.vec, 0) * (1 - kwWeight),
  }))
  // 向量弱命中不进榜：相似度太低或负相关时，「换个说法」只会变成噪声源。
  // 关键词命中过的座位不受这条限制。
  const kept = scored.filter((seat) => seat.kwHit || seat.vec >= MIN_SIM)
  kept.sort((a, b) => b.score - a.score || a.key.localeCompare(b.key))
  return kept.slice(0, limit)
}